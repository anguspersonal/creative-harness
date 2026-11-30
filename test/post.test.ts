import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrandKit } from '../src/brand/kit.ts'
import type { Rect } from '../src/film/titles.ts'
import { postHooks, scaleBox } from '../src/film/post.ts'
import type { PostCard, PostCtx, PostPlan } from '../src/film/post.ts'
import type { Shot, Treatment, VoicePlan } from '../src/film/types.ts'
import { probe } from '../src/film/probe.ts'
import { Run } from '../src/trace.ts'

const FFMPEG = Bun.which('ffmpeg') ?? '/opt/homebrew/bin/ffmpeg'
const CHECKER =
  "geq=lum='if(mod(floor(X/9)+floor(Y/9),2),235,16)':cb=128:cr=128"

let dir = ''
const f = (name: string) => join(dir, name)
const hooks = postHooks()

function ffmpeg(...args: string[]) {
  const r = Bun.spawnSync([FFMPEG, '-y', '-loglevel', 'error', ...args])
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}

function clip(out: string, filter?: string) {
  const src = 'color=c=#1A1A1A:s=540x960:d=4:r=10'
  ffmpeg('-f', 'lavfi', '-i', src, ...(filter ? ['-vf', filter] : []), out)
}

function pixel(png: string, x: number, y: number): string {
  const r = Bun.spawnSync([
    FFMPEG,
    ...['-loglevel', 'error', '-i', png],
    ...['-vf', `crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24'],
    '-',
  ])
  return Buffer.from(r.stdout).toString('hex')
}

function inkBox(png: string, hex: string) {
  const r = Bun.spawnSync([
    FFMPEG,
    ...['-loglevel', 'error', '-i', png],
    ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
  ])
  const px = new Uint8Array(r.stdout)
  const want = [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
  let box: { x0: number; x1: number; y0: number; y1: number } | undefined
  for (let y = 1500; y < 1920; y++) {
    for (let x = 0; x < 1080; x++) {
      const i = (y * 1080 + x) * 3
      if (want.some((v, c) => px[i + c] !== v)) continue
      box = box ?? { x0: x, x1: x, y0: y, y1: y }
      box.x0 = Math.min(box.x0, x)
      box.x1 = Math.max(box.x1, x)
      box.y0 = Math.min(box.y0, y)
      box.y1 = Math.max(box.y1, y)
    }
  }
  return box
}

function shot(id: string, extra: Partial<Shot> = {}): Shot {
  return {
    action: 'a pigeon looks at a carton',
    durationS: 4,
    id,
    location: 'cafe table',
    motion: 'static',
    product: 'absent',
    setting: 'pavement cafe',
    size: 'medium',
    state: '',
    why: 'it sets up the standoff',
    ...extra,
  }
}

function treatment(
  shots: Shot[],
  mode: 'narrator' | 'none' | 'supers' = 'narrator',
): Treatment {
  return {
    cast: null,
    conceit: null,
    endLine: 'For whoever is still up.',
    locked: false,
    look: 'overcast',
    shots,
    sound: { mode, musicStyles: ['lo-fi beat'], voice: '' },
    words: { system: mode === 'supers' ? 'space' : 'voice', why: '' },
  }
}

function kit(extra: Partial<BrandKit>): BrandKit {
  return {
    description: '',
    isPhysical: true,
    lifestyleRefs: [],
    mustNotInvent: [],
    name: 'Test Brand',
    notes: [],
    palette: ['#111111', '#FFFFFF'],
    productDescription: '',
    productRefs: [],
    tone: 'modern',
    ...extra,
  }
}

type Rec = { decision: string; stage: string; subject: string }

function ctx(k: BrandKit, decisions: Rec[] = []): PostCtx {
  return {
    deadline: Date.now() + 600_000,
    decide: (d: Rec) => decisions.push(d),
    kit: k,
    run: new Run('post test', {}),
    runDir: dir,
  } as unknown as PostCtx
}

function plan(
  t: Treatment,
  k: BrandKit,
  extra: Partial<PostPlan> = {},
): PostPlan {
  return {
    clips: [],
    endLine: t.endLine,
    frames: [],
    spans: [],
    kit: k,
    runDir: dir,
    treatment: t,
    ...extra,
  } as PostPlan
}

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'post-test-'))
  clip(f('calm.mp4'))
  clip(f('busy.mp4'), CHECKER)
})

afterAll(async () => {
  await rm(dir, { force: true, recursive: true })
})

describe('voice', () => {
  test('WITHOUT any line THEN it returns undefined', async () => {
    const t = treatment([shot('s1'), shot('s2'), shot('s3')])
    expect(await hooks.voice?.(t, ctx(kit({})))).toBeUndefined()
  })

  test('WHEN the mode is not narrator THEN it returns undefined', async () => {
    const t = treatment([shot('s1', { line: 'Hello there.' })], 'supers')
    expect(await hooks.voice?.(t, ctx(kit({})))).toBeUndefined()
  })

  test('WITH lines THEN each shot is long enough for its line', async () => {
    const t = treatment([
      shot('s1', { line: 'Twelve hours under a bus.' }),
      shot('s2'),
      shot('s3', { line: 'Mags has had worse nights than this one.' }),
    ])
    const v = (await hooks.voice?.(t, ctx(kit({})))) as VoicePlan
    expect(v.voiced.map((l) => l.shotId)).toEqual(['s1', 's3'])
    for (const line of v.voiced) {
      const s = v.timeline.shots.find((x) => x.id === line.shotId)
      expect(s?.durationS).toBeGreaterThan(line.durationS)
      expect(existsSync(line.path)).toBe(true)
    }
    expect(v.timeline.voice).toHaveLength(2)
  })
})

describe('sound', () => {
  test('WITH a voice plan THEN voices sit at their shot starts', async () => {
    const t = treatment([
      shot('s1', { line: 'Twelve hours under a bus.' }),
      shot('s2'),
    ])
    const c = ctx(kit({}))
    const voice = (await hooks.voice?.(t, c)) as VoicePlan
    const spans = [
      { durationS: 3, shotId: 's1', startS: 0 },
      { durationS: 4, shotId: 's2', startS: 3 },
    ]
    const tracks = await hooks.sound?.(plan(t, c.kit, { spans, voice }), c)
    const voices = [tracks?.voice].flat()
    expect(voices).toHaveLength(1)
    expect(voices[0]?.startAt).toBeCloseTo(0.25, 6)
    expect(existsSync(tracks?.music?.path ?? '')).toBe(true)
  })

  test('WITH a hero shot THEN one foley is mixed into the music', async () => {
    const decisions: Rec[] = []
    const t = treatment([shot('s1'), shot('s2', { product: 'hero' })])
    const k = kit({})
    const spans = [
      { durationS: 3, shotId: 's1', startS: 0 },
      { durationS: 4, shotId: 's2', startS: 3 },
    ]
    const clips = [
      { durationS: 3, path: f('calm.mp4'), shot: t.shots[0]! },
      { durationS: 4, path: f('calm.mp4'), shot: t.shots[1]! },
    ]
    const tracks = await hooks.sound?.(
      plan(t, k, { clips, spans }),
      ctx(k, decisions),
    )
    const path = tracks?.music?.path ?? ''
    expect(path).toMatch(/foley/)
    expect((await probe(path)).durationS).toBeCloseTo(9, 1)
    const foley = decisions.filter((d) => d.subject === 'foley')
    expect(foley.map((d) => d.decision)).toEqual(['FOLEY on s2'])
  }, 30_000)
})

describe('titles', () => {
  test('two brand kits give cards with different ground and face', async () => {
    const a = kit({
      name: 'Oat Co',
      palette: ['#1B4D2E', '#F4EEDC'],
      tone: 'warm, playful, quirky',
    })
    const b = kit({
      name: 'Bolt',
      palette: ['#0A0A0A', '#E53935', '#FFFFFF'],
      tone: 'clinical, precise, technical',
    })
    const t = treatment([shot('s1'), shot('s2'), shot('s3')])
    const ca = (await hooks.titles?.(plan(t, a), ctx(a))) as PostCard
    expect(pixel(ca?.cardPath ?? '', 4, 4)).toBe('1b4d2e')
    const cb = (await hooks.titles?.(plan(t, b), ctx(b))) as PostCard
    expect(ca?.bg).not.toBe(cb?.bg)
    expect(ca?.type?.face).not.toBe(cb?.type?.face)
    expect(pixel(cb?.cardPath ?? '', 4, 4)).toBe('e53935')
  })

  const oat = (logo: BrandKit['logo']) =>
    kit({ logo, name: 'Oat Co', palette: ['#1B4D2E', '#F4EEDC'] })

  test('WITH a mono mark on white THEN it is keyed: no box', async () => {
    const src = f('mono.png')
    ffmpeg(
      ...['-f', 'lavfi', '-i', 'color=c=white:s=400x200'],
      ...['-vf', 'drawbox=x=100:y=40:w=200:h=120:c=black:t=fill'],
      ...['-frames:v', '1', src],
    )
    const k = oat({ mono: true, path: src, source: 'site' })
    const t = treatment([shot('s1'), shot('s2'), shot('s3')])
    const card = (await hooks.titles?.(plan(t, k), ctx(k))) as PostCard
    const png = card.cardPath ?? ''
    const box = inkBox(png, 'f4eedc')
    expect(box).toBeDefined()
    const b = box as { x0: number; x1: number; y0: number; y1: number }
    const midX = Math.round((b.x0 + b.x1) / 2)
    const midY = Math.round((b.y0 + b.y1) / 2)
    expect(pixel(png, midX, midY)).toBe('f4eedc')
    expect(pixel(png, b.x0 - 30, midY)).toBe('1b4d2e')
    expect(pixel(png, b.x1 + 30, midY)).toBe('1b4d2e')
    expect(pixel(png, 1075, 1915)).toBe('1b4d2e')
  }, 30_000)

  test('WITH a colour mark on white THEN the card takes white', async () => {
    const src = f('colour.png')
    ffmpeg(
      ...['-f', 'lavfi', '-i', 'color=c=white:s=400x200'],
      ...['-vf', 'drawbox=x=100:y=40:w=200:h=120:c=#D02020:t=fill'],
      ...['-frames:v', '1', src],
    )
    const k = oat({ mono: false, path: src, source: 'site' })
    const t = treatment([shot('s1'), shot('s2'), shot('s3')])
    const card = (await hooks.titles?.(plan(t, k), ctx(k))) as PostCard
    const png = card.cardPath ?? ''
    expect(card.bg).toBe('#FFFFFF')
    expect(pixel(png, 4, 4)).toBe('ffffff')
    expect(pixel(png, 1075, 1915)).toBe('ffffff')
    expect(card.logoPath).toBe(src)
  }, 30_000)

  test('WITH the deadline past THEN the card is still made', async () => {
    const k = kit({ name: 'Oat Co', palette: ['#1B4D2E', '#F4EEDC'] })
    const t = treatment([shot('s1'), shot('s2'), shot('s3')])
    const decisions: Rec[] = []
    const late = { ...ctx(k, decisions), deadline: Date.now() - 78_000 }
    const card = (await hooks.titles?.(plan(t, k), late)) as PostCard
    expect(card?.cardPath).toBeDefined()
    expect(existsSync(card?.cardPath ?? '')).toBe(true)
    expect(decisions.map((d) => d.decision)).not.toContain('SKIPPED titles')
  }, 30_000)
})

describe('supers', () => {
  const t = treatment(
    [
      shot('s1', { super: 'Twelve hours', textZone: 'lower' }),
      shot('s2', { super: 'Still standing', textZone: 'lower' }),
    ],
    'supers',
  )
  const head = { height: 960, width: 540 }
  const lowerHead = { box: { x0: 0, x1: 540, y0: 560, y1: 960 } }

  test('scaleBox applies the cover crop', () => {
    const r = scaleBox({ x0: 0, x1: 768, y0: 0, y1: 1376 }, 768, 1376)
    expect(r.w).toBeCloseTo(1080, 0)
    expect(r.y).toBeLessThan(0)
  })

  test('WITH a head box THEN the super avoids it', async () => {
    const decisions: Rec[] = []
    const k = kit({})
    const p = plan(t, k, {
      clips: [{ durationS: 4, path: f('calm.mp4'), shot: t.shots[0]! }],
      frames: [
        {
          conceptId: 'c1',
          frameSize: head,
          keepClear: [{ kind: 'head', ...lowerHead }],
          path: '',
          prompt: '',
          shot: t.shots[0]!,
          url: '',
        },
      ],
      spans: [{ durationS: 4, shotId: 's1', startS: 0 }],
    })
    const out = (await hooks.supers?.(p, ctx(k, decisions))) ?? []
    expect(out).toHaveLength(1)
    const placed = decisions.find((d) => d.stage === 'titles')
    expect(placed?.decision).toMatch(/^PLACED/)
    const rect = (placed as unknown as { detail: { rect: Rect } }).detail.rect
    const box = scaleBox(lowerHead.box, head.width, head.height)
    expect(overlaps(rect, box)).toBe(false)
  }, 30_000)

  test('WHEN no slot is clean THEN no overlay and one REFUSED', async () => {
    const decisions: Rec[] = []
    const k = kit({})
    const p = plan(t, k, {
      clips: [{ durationS: 4, path: f('busy.mp4'), shot: t.shots[0]! }],
      spans: [{ durationS: 4, shotId: 's1', startS: 0 }],
    })
    const out = await hooks.supers?.(p, ctx(k, decisions))
    expect(out ?? []).toHaveLength(0)
    const refused = decisions.filter((d) => d.decision.startsWith('REFUSED'))
    expect(refused).toHaveLength(1)
  }, 30_000)

  test('an overlay sits inside its clip span in film time', async () => {
    const k = kit({})
    const p = plan(t, k, {
      clips: [
        { durationS: 4, path: f('busy.mp4'), shot: t.shots[0]! },
        { durationS: 4, path: f('calm.mp4'), shot: t.shots[1]! },
      ],
      spans: [
        { durationS: 3.5, shotId: 's1', startS: 0 },
        { durationS: 4, shotId: 's2', startS: 3.5 },
      ],
    })
    const out = (await hooks.supers?.(p, ctx(k))) ?? []
    expect(out).toHaveLength(1)
    expect(out[0]?.startS).toBeCloseTo(3.9, 6)
    expect(out[0]?.endS).toBeCloseTo(7.2, 6)
    expect(existsSync(out[0]?.imagePath ?? '')).toBe(true)
  }, 30_000)
})
