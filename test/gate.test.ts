import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  type Audit,
  AuditSchema,
  checkClip,
  checkFinalCut,
  checkFrame,
  checkTreatment,
  extractFrames,
  factDefects,
  fixRoute,
  MIN_TEXT_HEIGHT_PCT,
  motionRaws,
  proofText,
  type SeenText,
  textClash,
  ticketsFrom,
  type Treatment,
} from '../src/film/gate.ts'
import { probe } from '../src/film/probe.ts'
import { Run } from '../src/trace.ts'

const FFMPEG = Bun.which('ffmpeg') ?? '/opt/homebrew/bin/ffmpeg'
const ALLOWED = ['MINOR FIGURES', 'BARISTA OAT', '1 Litre']
const CTX = { allowedText: ALLOWED, brandName: 'Minor Figures' }

let dir = ''

function ffmpeg(...args: string[]) {
  const r = Bun.spawnSync([FFMPEG, '-y', '-loglevel', 'error', ...args])
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}

function seen(text: string, more: Partial<SeenText> = {}): SeenText {
  return {
    heightPct: 3,
    legible: true,
    onProduct: true,
    text,
    where: 'carton front',
    ...more,
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gate-test-'))
  ffmpeg(
    ...['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=24:duration=2'],
    ...['-pix_fmt', 'yuv420p', join(dir, 'clip.mp4')],
  )
  ffmpeg(
    ...['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=24:duration=2'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2'],
    ...['-pix_fmt', 'yuv420p', '-shortest', join(dir, 'voiced.mp4')],
  )
  ffmpeg(
    ...['-f', 'lavfi', '-i', 'testsrc2=size=360x640'],
    ...['-frames:v', '1', join(dir, 'frame.png')],
  )
})

afterAll(async () => {
  await rm(dir, { force: true, recursive: true })
})

describe('proofText', () => {
  test('WHEN every word is allowed, it passes', () => {
    expect(proofText([seen('MINOR FIGURES'), seen('1 Litre')], ALLOWED))
      .toEqual([])
  })

  test('WHEN one letter is wrong, it fails as text', () => {
    const d = proofText([seen('MNOR FIGURES')], ALLOWED)
    expect(d).toHaveLength(1)
    expect(d[0]?.kind).toBe('text')
    expect(d[0]?.what).toContain('MNOR')
  })

  test('WHEN the text is mirrored, it fails', () => {
    expect(proofText([seen('SERUGIF RONIM')], ALLOWED)).toHaveLength(1)
  })

  test('WHEN the text is illegible, it gives no defect', () => {
    expect(proofText([seen('MNR FGRS', { legible: false })], ALLOWED))
      .toEqual([])
  })

  test('WHEN legible text is too small for a phone, no defect', () => {
    const tiny = seen('1 Lirte', { heightPct: MIN_TEXT_HEIGHT_PCT / 2 })
    expect(proofText([tiny], ALLOWED)).toEqual([])
  })

  test('WHEN an unrelated legible word appears, it fails', () => {
    const d = proofText([seen('ESPRESSO', { onProduct: false })], ALLOWED)
    expect(d).toHaveLength(1)
  })

  test('WITH different case and punctuation, it passes', () => {
    const ok = [seen('minor figures!'), seen('Barista-Oat'), seen('1 LITRE.')]
    expect(proofText(ok, ALLOWED)).toEqual([])
  })

  test('WITH a symbol read as a lone letter, it passes', () => {
    expect(proofText([seen('1 Litre e')], ALLOWED)).toEqual([])
    expect(proofText([seen('1 Litre ex')], ALLOWED)).toHaveLength(1)
  })

  test('WITH allowed words run together, it passes', () => {
    expect(proofText([seen('1Litre')], ALLOWED)).toEqual([])
    expect(proofText([seen('1Litrex')], ALLOWED)).toHaveLength(1)
  })

  test('AND product text is numbered ahead of background text', () => {
    const d = proofText(
      [seen('CAFE', { onProduct: false }), seen('BARISTA GAT')],
      ALLOWED,
    )
    expect(d.map((x) => x.n)).toEqual([1, 2])
    expect(d[0]?.what).toContain('GAT')
  })
})

describe('fixRoute', () => {
  test('WHEN a frame fails on render kinds, first try rerolls', () => {
    for (const k of ['text', 'product', 'identity', 'anatomy'] as const) {
      expect(fixRoute(k)).toBe('reroll')
      expect(fixRoute(k, 2)).toBe('restage')
    }
  })

  test('WITH clip, cut and mix kinds, the route is fixed', () => {
    expect(fixRoute('motion')).toBe('reshoot')
    expect(fixRoute('continuity')).toBe('cut')
    expect(fixRoute('cliche', 3)).toBe('cut')
    expect(fixRoute('sound')).toBe('remix')
  })
})

describe('extractFrames', () => {
  test('WITH a real clip, it pulls start, middle and end', async () => {
    const frames = await extractFrames(join(dir, 'clip.mp4'), dir)
    expect(frames).toHaveLength(3)
    for (const f of frames) {
      const p = await probe(f)
      expect(p.width).toBe(360)
      expect(p.height).toBe(640)
    }
  })
})

describe('AuditSchema', () => {
  test('WHEN the model JSON is malformed, it is rejected', () => {
    const bad = { defects: [{ kind: 'vibes', where: 1 }], impression: 3 }
    expect(AuditSchema.safeParse(bad).success).toBe(false)
  })

  test('WHEN the mock audit returns junk, checkFrame throws', async () => {
    process.env.MOCK_GATE_BAD = '1'
    try {
      await expect(checkFrame(join(dir, 'frame.png'), CTX)).rejects.toThrow()
    } finally {
      delete process.env.MOCK_GATE_BAD
    }
  })
})

describe('checkFrame in mock mode', () => {
  test('WITHOUT faults, it signs off with a well-formed verdict', async () => {
    const run = new Run('gate test', {})
    const v = await checkFrame(join(dir, 'frame.png'), CTX, run)
    expect(v.verdict).toBe('SIGN-OFF')
    expect(v.defects).toEqual([])
    expect(v.textSeen.length).toBeGreaterThan(0)
    expect(typeof v.impression).toBe('string')
    expect(v.ms).toBeGreaterThanOrEqual(0)
    const ev = run.state.events.filter((e) => e.stage === 'critique')
    expect(ev).toHaveLength(1)
  })

  test('WITH garbled carton text, it rejects with a text defect', async () => {
    process.env.MOCK_GATE_TEXT = 'MNOR FIOURES'
    try {
      const v = await checkFrame(join(dir, 'frame.png'), CTX)
      expect(v.verdict).toBe('REJECTED')
      expect(v.defects[0]?.kind).toBe('text')
      expect(v.defects[0]?.fix).toBe('reroll')
    } finally {
      delete process.env.MOCK_GATE_TEXT
    }
  })
})

describe('checkClip in mock mode', () => {
  test('WITH a real clip, it emits one critique event', async () => {
    const run = new Run('gate clip test', {})
    const v = await checkClip(
      join(dir, 'clip.mp4'),
      join(dir, 'frame.png'),
      CTX,
      run,
    )
    expect(v.verdict).toBe('SIGN-OFF')
    const ev = run.state.events.filter((e) => e.stage === 'critique')
    expect(ev).toHaveLength(1)
  })
})

const SCAN: Audit = {
  advisories: [],
  background: [],
  checks: [],
  defects: [],
  impression: 'made advert',
  light: { consistent: true, note: '' },
  looseParts: [],
  people: [],
  product: null,
  productState: null,
  story: {
    cause: 'she is thirsty',
    causeVisible: true,
    coveredByConceit: false,
    happening: 'drinking coffee',
    realLife: true,
    why: 'morning',
  },
  supports: [],
}

function hand(where: string, fingers = 5, arm: 'left' | 'none' = 'left') {
  return {
    arm,
    box: null,
    entersFrom: 'right edge',
    fingers,
    gripCarries: true,
    holds: 'carton',
    where,
  }
}

describe('factDefects', () => {
  test('WITHOUT faults, it gives no defects', () => {
    const people = [{ hands: [hand('a'), hand('b')], head: null, who: 'w' }]
    const scan = { ...SCAN, people }
    expect(factDefects(scan).raws).toEqual([])
  })

  test('WHEN one person shows three hands, it is anatomy', () => {
    const hands = [hand('mug'), hand('carton top'), hand('under carton')]
    const people = [{ hands, head: null, who: 'woman' }]
    const f = factDefects({ ...SCAN, people })
    expect(f.raws.map((r) => r.kind)).toEqual(['anatomy'])
    expect(f.raws[0]?.what).toContain('3 hands')
  })

  test('WITH six fingers or a hand on no arm, each is a defect', () => {
    const hands = [hand('a', 6), hand('b', 5, 'none')]
    const people = [{ hands, head: null, who: 'w' }]
    const f = factDefects({ ...SCAN, people })
    expect(f.raws).toHaveLength(2)
  })

  test('WITH a loose part or a floating object, each is a defect', () => {
    const f = factDefects({
      ...SCAN,
      looseParts: [{ what: 'finger', where: 'under carton' }],
      supports: [{
        floats: true,
        heldBy: 'nothing',
        mergesWithHand: false,
        object: 'mug',
        sinks: false,
      }],
    })
    expect(f.raws.map((r) => r.kind)).toEqual(['anatomy', 'anatomy'])
  })

  test('WHEN it would not happen in real life, it is plausibility', () => {
    const story = { ...SCAN.story, realLife: false }
    const f = factDefects({ ...SCAN, story })
    expect(f.raws[0]?.kind).toBe('plausibility')
    expect(fixRoute('plausibility')).toBe('restage')
  })

  test('AND the conceit covers it, it passes', () => {
    const story = { ...SCAN.story, coveredByConceit: true, realLife: false }
    expect(factDefects({ ...SCAN, story }).raws).toEqual([])
  })

  test('WHEN a must-show is not seen, code sets an intent defect', () => {
    const checks = [
      { item: 'milk pours', seen: true, where: 'centre' },
      { item: 'oily hands', seen: false, where: '' },
    ]
    const f = factDefects({ ...SCAN, checks }, ['milk pours', 'oily hands'])
    expect(f.delivered.map((d) => d.seen)).toEqual([true, false])
    expect(f.raws.map((r) => r.kind)).toEqual(['intent'])
    expect(fixRoute('intent')).toBe('reroll')
  })
})

describe('checkFrame facts in mock mode', () => {
  test('WITH three hands listed, it rejects as anatomy', async () => {
    process.env.MOCK_GATE_HANDS = '3'
    try {
      const v = await checkFrame(join(dir, 'frame.png'), CTX)
      expect(v.verdict).toBe('REJECTED')
      expect(v.defects.map((d) => d.kind)).toContain('anatomy')
    } finally {
      delete process.env.MOCK_GATE_HANDS
    }
  })

  test('WITH must-show items, it reports delivered', async () => {
    const v = await checkFrame(join(dir, 'frame.png'), {
      ...CTX,
      mustShow: ['milk pours into coffee', 'a MISSING pigeon'],
    })
    expect(v.delivered.map((d) => d.seen)).toEqual([true, false])
    expect(v.defects.map((d) => d.kind)).toEqual(['intent'])
  })
})

const TREATMENT: Treatment = {
  conceit: null,
  shots: [
    { action: 'wipes oil off', id: 's1', product: 'none', setting: 'depot' },
    { action: 'pours oat milk', id: 's2', product: 'carton', setting: 'flat' },
  ],
}

describe('checkTreatment in mock mode', () => {
  test('WITH sound answers, every ticket is approved', async () => {
    const v = await checkTreatment(TREATMENT, { brandName: 'Minor Figures' })
    expect(v.verdict).toBe('SIGN-OFF')
    expect(v.tickets.map((t) => t.decision)).toEqual(['APPROVED', 'APPROVED'])
    expect(v.tickets[0]?.because).toHaveLength(2)
  })

  test('WITH a weak shot, it is REWRITE and the verdict rejects', async () => {
    process.env.MOCK_TREATMENT_WEAK = 's2'
    try {
      const v = await checkTreatment(TREATMENT)
      expect(v.tickets[1]?.decision).toBe('REWRITE')
      expect(v.defects[0]).toMatchObject({
        fix: 'restage',
        kind: 'plausibility',
        where: 's2',
      })
    } finally {
      delete process.env.MOCK_TREATMENT_WEAK
    }
  })
})

describe('ticketsFrom', () => {
  const answer = (id: string, more = {}) => ({
    brandReason: 'shows foam',
    change: 'cut it',
    coveredByConceit: false,
    followNote: '',
    followsFromPrevious: true,
    id,
    ifCut: 'loses the turn',
    job: 'proof',
    mustShow: ['a', 'b'],
    productUsed: true,
    realLife: true,
    realLifeWhy: 'normal',
    storyReason: 'thirsty',
    strength: 3,
    ...more,
  })

  test('WHEN two shots share a job, the weaker is CUT', () => {
    const t = ticketsFrom(TREATMENT, [
      answer('s1', { strength: 2 }),
      answer('s2', { strength: 4 }),
    ])
    expect(t.map((x) => x.decision)).toEqual(['CUT', 'APPROVED'])
  })

  test('WHEN nothing is lost without it, it is CUT', () => {
    const t = ticketsFrom(TREATMENT, [
      answer('s1', { job: 'a' }),
      answer('s2', { ifCut: 'nothing', job: 'b' }),
    ])
    expect(t[1]?.decision).toBe('CUT')
  })

  test('WITHOUT the product in the shot, unused is no fault', () => {
    const t = ticketsFrom(TREATMENT, [
      answer('s1', { job: 'a', productUsed: false }),
      answer('s2', { job: 'b', productUsed: false }),
    ])
    expect(t.map((x) => x.decision)).toEqual(['APPROVED', 'REWRITE'])
  })

  test('WITH two reasons of any kind and no brand one, it passes', () => {
    const otherReasons = [{ kind: 'character', text: 'shows she is tired' }]
    const t = ticketsFrom(TREATMENT, [
      answer('s1', { brandReason: '', job: 'a', otherReasons }),
      answer('s2', { job: 'b' }),
    ])
    expect(t.map((x) => x.decision)).toEqual(['APPROVED', 'APPROVED'])
    expect(t[0]?.because).toHaveLength(2)
  })

  test('WHEN two reasons say the same thing, they count as one', () => {
    const otherReasons = [{ kind: 'story', text: 'She is thirsty.' }]
    const t = ticketsFrom(TREATMENT, [
      answer('s1', { brandReason: '', job: 'a', otherReasons }),
      answer('s2', { job: 'b' }),
    ])
    expect(t[0]?.decision).toBe('REWRITE')
  })

  test('WHEN no shot gives a brand reason, the last shot is REWRITE', () => {
    const otherReasons = [{ kind: 'rhythm', text: 'a beat of rest' }]
    const t = ticketsFrom(TREATMENT, [
      answer('s1', { brandReason: '', job: 'a', otherReasons }),
      answer('s2', { brandReason: '', job: 'b', otherReasons }),
    ])
    expect(t.map((x) => x.decision)).toEqual(['APPROVED', 'REWRITE'])
    expect(t[1]?.note).toContain(
      'no shot gives the brand a reason to be in this film')
  })

  test('WHEN no shot gives a brand reason, the hero shot is REWRITE', () => {
    const hero: Treatment = {
      shots: [
        { ...TREATMENT.shots[0]!, product: 'hero' },
        TREATMENT.shots[1]!,
      ],
    }
    const otherReasons = [{ kind: 'rhythm', text: 'a beat of rest' }]
    const t = ticketsFrom(hero, [
      answer('s1', { brandReason: '', job: 'a', otherReasons }),
      answer('s2', { brandReason: '', job: 'b', otherReasons }),
    ])
    expect(t.map((x) => x.decision)).toEqual(['REWRITE', 'APPROVED'])
  })
})

describe('checkFinalCut in mock mode', () => {
  test('WHEN a super cannot be read, it is text with fix remix', async () => {
    const v = await checkFinalCut(join(dir, 'clip.mp4'), {
      ...CTX,
      shots: [],
      supers: ['Made for this moment'],
    })
    const d = v.defects.find((x) => x.kind === 'text')
    expect(d?.fix).toBe('remix')
  })

  test('WITHOUT an audio track, it is a sound defect', async () => {
    const silent = await checkFinalCut(join(dir, 'clip.mp4'), {
      ...CTX,
      shots: [],
    })
    expect(silent.defects.map((x) => x.kind)).toEqual(['sound'])
    const voiced = await checkFinalCut(join(dir, 'voiced.mp4'), {
      ...CTX,
      shots: [],
    })
    expect(voiced.defects).toEqual([])
  })
})

describe('textClash', () => {
  const head = { kind: 'head' as const, box: { x0: 300, x1: 500, y0: 300,
    y1: 520 } }
  const hand = { kind: 'hand' as const, box: { x0: 100, x1: 180, y0: 900,
    y1: 980 } }

  test('WHEN text covers a head THEN it returns that head', () => {
    const text = { x0: 68, x1: 672, y0: 235, y1: 377 }
    expect(textClash(text, [head, hand], 768)).toEqual([head])
  })

  test('WHEN text sits clear THEN it returns nothing', () => {
    const text = { x0: 68, x1: 672, y0: 100, y1: 250 }
    expect(textClash(text, [head, hand], 768)).toEqual([])
  })

  test('WHEN text is within the pad THEN it clashes', () => {
    const text = { x0: 68, x1: 672, y0: 100, y1: 290 }
    expect(textClash(text, [head], 768)).toEqual([head])
    expect(textClash(text, [head], 768, 0)).toEqual([])
  })
})

describe('checkFrame layout in mock mode', () => {
  test('WHEN textBox covers a hand THEN layout defect, restage', async () => {
    const v = await checkFrame(join(dir, 'frame.png'), {
      ...CTX,
      textBox: { x0: 0, x1: 100, y0: 390, y1: 450 },
    })
    expect(v.keepClear.length).toBeGreaterThan(0)
    expect(v.frameSize.width).toBeGreaterThan(0)
    const d = v.defects.find((x) => x.kind === 'layout')
    expect(d?.fix).toBe('restage')
  })
})

describe('motionRaws', () => {
  test('WHEN the model writes a sentence, each what is one sentence', () => {
    const raws = motionRaws({
      actionCompletes: true,
      advisories: [],
      appears: [{ what: 'Tattoos on hands vanish and hands become clean.',
        where: 'hands' }],
      decays: [{ what: 'carton text', where: 'carton' }],
      frozen: false,
      impression: '',
      morphs: [{ what: 'Her face changes shape', where: 'face' }],
      passesThrough: [],
      reverses: false,
      vanishes: [{ what: 'the mug', where: 'counter' }],
    })
    for (const r of raws) {
      expect(r.what).toMatch(/^[A-Z][^.]*\.$/)
      expect(r.what).not.toMatch(/clean appears|shape morphs/i)
    }
    expect(raws[0]?.what).toBe(
      'Appears from nowhere: tattoos on hands vanish and hands become clean.')
  })
})
