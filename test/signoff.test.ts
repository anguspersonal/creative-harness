import { afterAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrandKit } from '../src/brand/kit.ts'
import type {
  Treatment as GateTreatment,
  ShotTicket,
  Verdict,
} from '../src/film/gate.ts'
import { type FilmDeps, runFilm } from '../src/film/pipeline.ts'
import type { LineTicket, ScriptInput } from '../src/film/script.ts'
import { normaliseWords } from '../src/film/sound.ts'
import {
  type Checkers,
  type FilmOptions,
  treatmentSchema,
} from '../src/film/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'signoff-test-'))
const outputsDir = join(dir, 'outputs')

afterAll(() => rmSync(dir, { force: true, recursive: true }))

function brief(slug: string): string {
  const path = join(dir, `${slug}.md`)
  writeFileSync(path, `# ${slug}\n\nSoftware product for testing.\n`)
  return path
}

async function buildKit(): Promise<BrandKit> {
  return {
    description: 'A test brand.',
    isPhysical: false,
    lifestyleRefs: [],
    mustNotInvent: [],
    name: 'Beta',
    notes: [],
    palette: [],
    productDescription: 'An app.',
    productRefs: [],
    tone: 'plain',
  }
}

function verdict(over: Partial<Verdict> = {}): Verdict {
  return {
    advisories: [],
    defects: [],
    delivered: [],
    frameSize: { height: 1920, width: 1080 },
    impression: 'fine',
    keepClear: [],
    model: 'planted',
    ms: 1,
    textSeen: [],
    verdict: 'SIGN-OFF',
    ...over,
  }
}

function rejected(kind: string, fix: string): Verdict {
  return verdict({
    defects: [
      { fix, kind, n: 1, what: `bad ${kind}`, where: 'here', why: 'x' },
    ] as Verdict['defects'],
    verdict: 'REJECTED',
  })
}

function ticket(shotId: string, decision: ShotTicket['decision']) {
  return {
    because: ['planted'],
    decision,
    ifCut: 'nothing',
    job: `job ${shotId}`,
    mustShow: [`must ${shotId}`],
    realLife: 'yes',
    shotId,
    ...(decision === 'APPROVED' ? {} : { note: `fix ${shotId}` }),
  }
}

type Rule = (shotId: string, round: number) => ShotTicket['decision']

function planted(rule: Rule, line?: LineTicket['decision']) {
  let round = 0
  const checkTreatment = async (t: GateTreatment) => {
    round++
    return {
      ...verdict(),
      tickets: t.shots.map((s) => ticket(s.id, rule(s.id, round))),
    }
  }
  const lineTicket = (id: string, text: string): LineTicket => ({
    adds: '',
    decision: line ?? 'KEEP',
    kind: 'line',
    reasons: ['planted'],
    ref: id,
    text,
  })
  const checkScript = async (input: ScriptInput) => ({
    defects: [],
    tickets: input.shots.flatMap((s) =>
      s.line ? [lineTicket(s.id, s.line)] : [],
    ),
    verdict: 'SIGN-OFF' as const,
    wholeRead: '',
  })
  return { checkScript, checkTreatment } as unknown as Partial<Checkers>
}

const base: Partial<FilmOptions> = {
  budgetS: 300,
  concepts: 2,
  finalists: 1,
  gate: false,
  shots: 3,
}

function film(slug: string, opts: Partial<FilmOptions>, deps: FilmDeps) {
  return runFilm(brief(slug), { ...base, ...opts }, {
    buildKit,
    outputsDir,
    ...deps,
  })
}

function stepNames(slug: string): string[] {
  const p = join(outputsDir, slug, 'traces.json')
  return JSON.parse(readFileSync(p, 'utf8')).steps.map((s: any) => s.name)
}

function savedDecisions(slug: string): any[] {
  const p = join(outputsDir, slug, 'decisions.json')
  expect(existsSync(p)).toBe(true)
  return JSON.parse(readFileSync(p, 'utf8'))
}

const SHOT = {
  action: 'A kettle boils over.',
  durationS: 5,
  id: 'x',
  location: 'kitchen',
  motion: 'Push in.',
  product: 'absent',
  setting: 'A plain kitchen wall.',
  size: 'wide',
  why: 'The kettle was left on.',
}

function raw(over: Record<string, unknown>, shots: object[]) {
  return {
    cast: null,
    conceit: null,
    endLine: 'End',
    look: 'Soft.',
    shots,
    sound: { mode: 'narrator' },
    ...over,
  }
}

describe('words are cast at the treatment', () => {
  const parse = (v: unknown) =>
    treatmentSchema({ productAllowed: false }).parse(v)
  const sup = (s: string) => ({ ...SHOT, super: s })
  const words = (system: string) => ({ words: { system, why: 'w' } })

  test('WHEN the system is voice, every super goes', () => {
    const t = parse(raw(words('voice'), [sup('a'), SHOT, SHOT]))
    expect(t.shots.some((s) => s.super)).toBe(false)
  })

  test('WITH three supers, only the first two stay', () => {
    const t = parse(raw(words('space'), [sup('a'), sup('b'), sup('c')]))
    expect(t.shots.map((s) => s.super ?? null)).toEqual(['a', 'b', null])
  })

  test('WHEN sound is supers AND the system is voice, it is cards', () => {
    const over = { ...words('voice'), sound: { mode: 'supers' } }
    const t = parse(raw(over, [SHOT, SHOT, SHOT]))
    expect(t.words.system).toBe('cards')
  })

  test('WITHOUT words, narrator gives voice AND otherwise cards', () => {
    const shots = [SHOT, SHOT, SHOT]
    expect(parse(raw({}, shots)).words.system).toBe('voice')
    const none = parse(raw({ sound: { mode: 'none' } }, shots))
    expect(none.words.system).toBe('cards')
    expect(none.locked).toBe(false)
  })

  test('WITH a line AND no lineWhy, S11 rejects it', () => {
    const line = { ...SHOT, line: 'Six in the morning.' }
    const r = treatmentSchema({ productAllowed: false }).safeParse(
      raw({}, [line, SHOT, SHOT]),
    )
    expect(r.success).toBe(false)
  })
})

describe('producer sign-off (mock)', () => {
  test('WHEN every ticket is APPROVED, no rewrite is asked', async () => {
    const r = await film('approved', {}, {
      checkers: planted(() => 'APPROVED'),
    })
    const names = stepNames('approved')
    expect(names.some((n) => n.endsWith(':rewrite'))).toBe(false)
    expect(r.decisions.some((d) => d.decision === 'REWRITE')).toBe(false)
    expect(r.treatment.shots.length).toBe(3)
    expect(savedDecisions('approved').length).toBe(r.decisions.length)
  }, 90_000)

  test('WITH one REWRITE, one rewrite AND a still-weak shot is cut',
    async () => {
      const rule: Rule = (id, round) =>
        id === 's2' || (round === 1 && id === 's3') ? 'REWRITE' : 'APPROVED'
      const r = await film('rewrite', { shots: 4 }, {
        checkers: planted(rule),
      })
      const rewrites = stepNames('rewrite').filter((n) =>
        n.endsWith(':rewrite'),
      )
      expect(rewrites.length).toBe(1)
      expect(r.treatment.shots.map((s) => s.id)).toEqual(['s1', 's3', 's4'])
      const total = r.treatment.shots.reduce((a, s) => a + s.durationS, 0)
      expect(total).toBeGreaterThanOrEqual(12)
      expect(total).toBeLessThanOrEqual(20)
      const saved = savedDecisions('rewrite')
      const asked = saved.filter(
        (d) => d.decision === 'REWRITE' && !d.subject.includes('/'),
      )
      expect(asked.length).toBe(1)
      expect(saved.some((d) => d.stage === 'script')).toBe(true)
    },
    90_000,
  )

  test('WHEN under three shots survive, the finalist is out AND the film '
    + 'still comes out on FALLBACK', async () => {
    const r = await film('fallback', {}, {
      checkers: planted((id) => (id === 's1' ? 'CUT' : 'APPROVED')),
    })
    expect(existsSync(r.videoPath)).toBe(true)
    const saved = savedDecisions('fallback')
    expect(saved.some((d) => d.decision === 'REJECTED')).toBe(true)
    expect(saved.some((d) => d.decision === 'FALLBACK')).toBe(true)
  }, 90_000)
})

describe('frame gate routes (mock)', () => {
  test('reroll once, restage once, then cut; anatomy is kept', async () => {
    const seen: Record<string, number> = {}
    const checkFrame = async (_p: string, g: { shotIntent?: string }) => {
      const id = `s${g.shotIntent?.match(/shot (\d)/)?.[1]}`
      const n = (seen[id] = (seen[id] ?? 0) + 1)
      if (id === 's1') {
        return rejected(n === 2 ? 'product' : 'text', 'reroll')
      }
      if (id === 's2') return n === 1 ? rejected('text', 'reroll') : verdict()
      return rejected('anatomy', 'reroll')
    }
    const r = await film('gate', { gate: true, signoff: false }, {
      checkers: { checkFrame } as unknown as Partial<Checkers>,
    })
    expect(r.spans.map((s) => s.shotId)).toEqual(['s2', 's3'])
    const saved = savedDecisions('gate')
    const s1 = saved.filter((d) => d.subject === 's1')
    expect(s1.map((d) => d.decision)).toEqual([
      'REJECTED',
      'REROLL',
      'REJECTED',
      'RESTAGE',
      'REJECTED',
      'CUT',
    ])
    expect(existsSync(join(r.runDir, 'rejects', 's1-3.png'))).toBe(true)
    const s2 = saved.find((d) => d.subject === 's2' && d.image)
    expect(s2.image).toBe('rejects/s2-1.png')
    expect(s2.replacedBy).toBeTruthy()
    expect(existsSync(join(r.runDir, s2.replacedBy))).toBe(true)
    const kept = saved.find(
      (d) => d.subject === 's3' && d.decision === 'KEPT',
    )
    expect(kept.reasons).toContain('hands check unsure: refused twice')
    expect(kept.detail.length).toBe(2)
  }, 90_000)
})

describe('supplied transcript (mock)', () => {
  test('every supplied word plays, in order, AND no ticket changes one',
    async () => {
      const transcript = [
        'At six the depot is still dark.',
        'Marta has driven the night route twice this week.',
        'She keeps one thing for the end of the shift.',
        'Barista oat, poured slow.',
      ]
      const r = await film('locked', { transcript }, {
        checkers: planted(() => 'APPROVED', 'REWRITE'),
      })
      const said = r.treatment.shots.map((s) => s.line ?? '').join(' ')
      expect(normaliseWords(said)).toEqual(
        normaliseWords(transcript.join(' ')),
      )
      expect(r.treatment.locked).toBe(true)
      expect(r.treatment.words.system).toBe('voice')
      const saved = savedDecisions('locked')
      const advice = saved.filter(
        (d) => d.stage === 'script' && d.decision === 'REWRITE',
      )
      expect(advice.length).toBeGreaterThan(0)
      expect(advice[0].reasons).toContain('supplied words are locked')
      const rewrote = saved.some(
        (d) => d.decision === 'REWRITE' && d.stage === 'treatment',
      )
      expect(rewrote).toBe(false)
    },
    90_000,
  )
})

describe('post hooks (mock)', () => {
  test('voice runs before the shoot AND clip lengths follow it', async () => {
    const order: string[] = []
    const r = await film('hooks', { signoff: false }, {
      hooks: {
        gateClip: async () => {
          order.push('clip')
          return true
        },
        voice: async (t) => {
          order.push('voice')
          let at = 0
          const shots = t.shots.map((s) => {
            const x = { durationS: 3.3, id: s.id, startS: at }
            at += 3.3
            return x
          })
          return {
            timeline: { shots, totalS: at, voice: [] },
            voiced: [],
          }
        },
      },
    })
    expect(order[0]).toBe('voice')
    expect(order).toContain('clip')
    for (const s of r.spans) expect(s.durationS).toBeCloseTo(3.3, 1)
  }, 90_000)
})

async function waitFor(path: string, ms = 60_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (existsSync(path)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

function tmpLeft(slug: string): string[] {
  return readdirSync(join(outputsDir, slug)).filter((f) =>
    f.includes('.tmp'),
  )
}

describe('rungs (mock)', () => {
  test('rung 0 is written before the shoot starts', async () => {
    const video = join(outputsDir, 'rung0', 'final.mp4')
    let seen = false
    await film('rung0', { signoff: false }, {
      hooks: {
        voice: async () => {
          seen = await waitFor(video)
          return undefined as never
        },
      },
    })
    expect(seen).toBe(true)
    expect(existsSync(join(outputsDir, 'rung0', 'traces.json'))).toBe(true)
  }, 120_000)

  test('WHEN the shoot throws, rung 0 stays AND film.rung is 0',
    async () => {
      const video = join(outputsDir, 'broke', 'final.mp4')
      const run = film('broke', { signoff: false }, {
        hooks: {
          voice: async () => {
            await waitFor(video)
            return { timeline: { shots: null } } as never
          },
        },
      })
      await expect(run).rejects.toThrow()
      expect(existsSync(video)).toBe(true)
      const p = join(outputsDir, 'broke', 'traces.json')
      const trace = JSON.parse(readFileSync(p, 'utf8'))
      expect(trace.film.rung).toBe(0)
      const rungs = savedDecisions('broke').filter(
        (d) => d.decision === 'RUNG',
      )
      expect(rungs.length).toBe(1)
      expect(tmpLeft('broke')).toEqual([])
    }, 120_000)

  test('a full run ends at rung 2 AND leaves no temp file', async () => {
    const r = await film('full', { signoff: false }, {})
    expect(r.rung).toBe(2)
    const p = join(outputsDir, 'full', 'traces.json')
    expect(JSON.parse(readFileSync(p, 'utf8')).film.rung).toBe(2)
    const reasons = savedDecisions('full')
      .filter((d) => d.decision === 'RUNG')
      .map((d) => d.reasons[0])
    expect(reasons.at(-1)).toMatch(/^rung 2 written at [\d.]+ s$/)
    expect(tmpLeft('full')).toEqual([])
  }, 120_000)
})

describe('early failures (mock)', () => {
  test('WHEN every storyboard fails, traces.json is still written',
    async () => {
      process.env.MOCK_FAIL = '^nostory/'
      try {
        await expect(film('nostory', { signoff: false }, {})).rejects
          .toThrow()
      } finally {
        delete process.env.MOCK_FAIL
      }
      const p = join(outputsDir, 'nostory', 'traces.json')
      expect(existsSync(p)).toBe(true)
      expect(existsSync(join(outputsDir, 'nostory', 'final.mp4')))
        .toBe(false)
    }, 120_000)
})
