import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BUSYNESS_MAX,
  MIN_CONTRAST,
  measureZone,
  planSuper,
  previewSuper,
  sampleFrames,
} from '../src/film/legibility.ts'
import type { Frames } from '../src/film/legibility.ts'
import { probe } from '../src/film/probe.ts'
import { boxPlate, scrimBand } from '../src/film/titles.ts'
import type { Rect } from '../src/film/titles.ts'
import { typeSystemFor } from '../src/film/type.ts'

const FFMPEG = Bun.which('ffmpeg') ?? '/opt/homebrew/bin/ffmpeg'
const TEXT = 'Twelve hours under a bus.'
const SIZE = { height: 1920, width: 1080 }
const ONE = ['-frames:v', '1']
const CHECKER =
  "geq=lum='if(mod(floor(X/9)+floor(Y/9),2),235,16)':cb=128:cr=128"

setDefaultTimeout(30_000)

let dir = ''
const f = (name: string) => join(dir, name)

function ffmpeg(...args: string[]) {
  const r = Bun.spawnSync([FFMPEG, '-y', '-loglevel', 'error', ...args])
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}

function colour(hex: string, out: string) {
  ffmpeg('-f', 'lavfi', '-i', `color=c=${hex}:s=540x960`, ...ONE, out)
}

const only = (s: Frames, i: number): Frames => ({
  ...s,
  frames: [s.frames[i] as Uint8Array],
})

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'legibility-test-'))
  colour('0x101820', f('dark.png'))
  colour('0xF0EAD8', f('light.png'))
  ffmpeg(
    ...['-f', 'lavfi', '-i', 'color=c=gray:s=540x960'],
    ...['-vf', CHECKER],
    ...[...ONE, f('busy.png')],
  )
  ffmpeg(
    ...['-f', 'lavfi', '-i', 'color=c=0x808080:s=540x960,noise=alls=80'],
    ...[...ONE, f('noise.png')],
  )
  ffmpeg(
    ...['-f', 'lavfi', '-i', 'color=c=0x203040:s=540x960'],
    ...['-f', 'lavfi', '-i', 'testsrc2=s=540x432'],
    ...['-filter_complex', 'overlay=y=528', ...ONE, f('top-calm.png')],
  )
  ffmpeg(
    ...['-filter_complex'],
    ...[
      'color=c=0x203040:s=540x960:r=25:d=1[a];' +
        'color=c=0x808080:s=540x960:r=25:d=1,noise=alls=80:allf=t[b];' +
        '[a][b]concat=n=2:v=1:a=0',
    ],
    ...['-pix_fmt', 'yuv420p', f('calm-then-busy.mp4')],
  )
})

afterAll(async () => {
  await rm(dir, { force: true, recursive: true })
})

describe('sampleFrames', () => {
  test('an image gives one 270x480 frame', async () => {
    const s = await sampleFrames(f('dark.png'))
    expect([s.w, s.h, s.frames.length]).toEqual([270, 480, 1])
    expect(s.frames[0]?.length).toBe(270 * 480 * 3)
  })

  test('a video gives start, middle and end frames', async () => {
    const s = await sampleFrames(f('calm-then-busy.mp4'), {
      endS: 2,
      startS: 0,
    })
    expect(s.frames.length).toBe(3)
    const rect = { h: 100, w: 200, x: 20, y: 200 }
    expect(measureZone(only(s, 0), rect).busyness).toBeLessThan(0.5)
    expect(measureZone(only(s, 2), rect).busyness).toBeGreaterThan(
      BUSYNESS_MAX,
    )
  })
})

describe('measureZone', () => {
  test('a flat dark zone is dark and calm', async () => {
    const s = await sampleFrames(f('dark.png'))
    const z = measureZone(s, { h: 100, w: 200, x: 20, y: 300 })
    expect(z.meanL).toBeLessThan(0.05)
    expect(z.busyness).toBe(0)
    expect(z.p95).toBeLessThan(0.05)
  })
})

describe('planSuper', () => {
  test('a calm dark frame gives white text and no plate', async () => {
    const p = await planSuper(TEXT, { ...SIZE, imagePath: f('dark.png') })
    expect(p.fg).toBe('#FFFFFF')
    expect(p.plate).toBe('none')
    expect(p.plateOpacity).toBe(0)
    expect(p.contrast).toBeGreaterThanOrEqual(MIN_CONTRAST)
    expect(p.position).toBe('lower')
  })

  test('a calm light frame gives dark text and no plate', async () => {
    const p = await planSuper(TEXT, { ...SIZE, imagePath: f('light.png') })
    expect(p.fg).toBe('#111111')
    expect(p.plate).toBe('none')
    expect(p.contrast).toBeGreaterThanOrEqual(MIN_CONTRAST)
  })

  test('a busy frame gets a plate and a contrast of 4.5 or more', async () => {
    const p = await planSuper(TEXT, {
      ...SIZE,
      allowPlate: true,
      imagePath: f('busy.png'),
    })
    expect(p.plate).not.toBe('none')
    expect(p.plateOpacity).toBeGreaterThanOrEqual(0.35)
    expect(p.contrast).toBeGreaterThanOrEqual(MIN_CONTRAST)
    expect(p.reason.length).toBeGreaterThan(0)
  })

  test('a textured frame gets a plate whatever its contrast', async () => {
    const p = await planSuper(TEXT, {
      ...SIZE,
      allowPlate: true,
      imagePath: f('noise.png'),
    })
    expect(p.busyness).toBeGreaterThan(BUSYNESS_MAX)
    expect(p.plate).not.toBe('none')
    expect(p.contrast).toBeGreaterThanOrEqual(MIN_CONTRAST)
  })

  test('calm top and busy bottom moves the text up', async () => {
    const p = await planSuper(TEXT, {
      ...SIZE,
      imagePath: f('top-calm.png'),
      prefer: 'lower',
    })
    expect(['upper', 'centre']).toContain(p.position)
    expect(p.reason).toContain('moved')
  })

  test('the preferred zone stays when nothing is calmer', async () => {
    const p = await planSuper(TEXT, {
      ...SIZE,
      allowPlate: true,
      imagePath: f('busy.png'),
      prefer: 'upper',
    })
    expect(p.position).toBe('upper')
  })

  test('a span whose last frame is busy uses that frame', async () => {
    const calm = await planSuper(TEXT, {
      ...SIZE,
      clipPath: f('calm-then-busy.mp4'),
      endS: 0.8,
      startS: 0,
    })
    expect(calm.plate).toBe('none')
    const whole = await planSuper(TEXT, {
      ...SIZE,
      allowPlate: true,
      clipPath: f('calm-then-busy.mp4'),
      endS: 2,
      startS: 0,
    })
    expect(whole.plate).not.toBe('none')
    expect(whole.busyness).toBeGreaterThan(BUSYNESS_MAX)
    expect(whole.contrast).toBeGreaterThanOrEqual(MIN_CONTRAST)
  })

  test('no source throws', async () => {
    await expect(planSuper(TEXT, SIZE)).rejects.toThrow(/clipPath/)
  })
})

const GROW = 1080 * 0.03

function touches(a: Rect, b: Rect, grow = 0): boolean {
  return (
    a.x - grow < b.x + b.w &&
    a.x + a.w + grow > b.x &&
    a.y - grow < b.y + b.h &&
    a.y + a.h + grow > b.y
  )
}

const MINOR = typeSystemFor({
  name: 'Minor Figures',
  palette: ['#F4EFE6', '#1F5B3A', '#111111'],
  tone: 'dry, warm, a bit odd',
})

describe('planSuper slots and avoid rects', () => {
  test('a busy frame without plates is refused, never plated', async () => {
    const p = await planSuper(TEXT, { ...SIZE, imagePath: f('busy.png') })
    expect(p.ok).toBe(false)
    expect(p.plate).toBe('none')
    expect(p.plateOpacity).toBe(0)
    expect(p.reason).toContain('lower-wide')
    expect(p.reason).toContain('upper-right')
  })

  test('a head in the lower half sends the words up', async () => {
    const head = { h: 960, w: 1080, x: 0, y: 960 }
    const p = await planSuper(TEXT, {
      ...SIZE,
      avoid: [head],
      imagePath: f('dark.png'),
    })
    expect(p.ok).toBe(true)
    expect(p.plate).toBe('none')
    expect(p.position).toBe('upper')
    expect(touches(p.rect, head, GROW)).toBe(false)
  })

  test('a subject on the left puts a narrow block on the right', async () => {
    const body = { h: 1920, w: 420, x: 0, y: 0 }
    const p = await planSuper(TEXT, {
      ...SIZE,
      avoid: [body],
      imagePath: f('dark.png'),
      type: MINOR,
    })
    expect(p.ok).toBe(true)
    expect(p.slot.col).toBe('right')
    expect(p.align).toBe('left')
    expect(touches(p.rect, body, GROW)).toBe(false)
  })

  test('nowhere clear of the subject is refused', async () => {
    const all = { h: 1920, w: 1080, x: 0, y: 0 }
    const p = await planSuper(TEXT, {
      ...SIZE,
      avoid: [all],
      imagePath: f('dark.png'),
    })
    expect(p.ok).toBe(false)
    expect(p.plate).toBe('none')
    expect(p.reason).toContain('avoid')
  })

  test('plates allowed still never cover the subject', async () => {
    const all = { h: 1920, w: 1080, x: 0, y: 0 }
    const refused = await planSuper(TEXT, {
      ...SIZE,
      allowPlate: true,
      avoid: [all],
      imagePath: f('busy.png'),
    })
    expect(refused.ok).toBe(false)
    const head = { h: 700, w: 1080, x: 0, y: 0 }
    const p = await planSuper(TEXT, {
      ...SIZE,
      allowPlate: true,
      avoid: [head],
      imagePath: f('busy.png'),
    })
    expect(p.ok).toBe(true)
    expect(p.plate).not.toBe('none')
    const plate =
      p.plate === 'box'
        ? boxPlate(p.rect, p.fontSize)
        : scrimBand(p.rect, 1080, 1920)
    expect(touches(plate, head)).toBe(false)
  })

  test('the slot the last shot used wins when it is clean', async () => {
    const first = await planSuper(TEXT, {
      ...SIZE,
      imagePath: f('dark.png'),
      prefer: 'upper',
      type: MINOR,
    })
    const forced = { ...first, slot: { band: 'lower', col: 'right' } as const }
    const next = await planSuper(TEXT, {
      ...SIZE,
      imagePath: f('dark.png'),
      sameAs: forced,
      type: MINOR,
    })
    expect(next.slot).toEqual({ band: 'lower', col: 'right' })
  })

  test('a type system sets the inks the planner chooses', async () => {
    const dark = await planSuper(TEXT, {
      ...SIZE,
      imagePath: f('dark.png'),
      type: MINOR,
    })
    const light = await planSuper(TEXT, {
      ...SIZE,
      imagePath: f('light.png'),
      type: MINOR,
    })
    expect(dark.fg).toBe('#F4EFE6')
    expect(light.fg).toBe('#111111')
  })
})

describe('previewSuper', () => {
  test('draws the planned words on the still at full size', async () => {
    const plan = await planSuper(TEXT, {
      ...SIZE,
      imagePath: f('dark.png'),
      type: MINOR,
    })
    const out = await previewSuper(
      f('dark.png'),
      TEXT,
      plan,
      f('preview.png'),
      MINOR,
    )
    const s = await sampleFrames(out, {}, { h: 1920, w: 1080 })
    const inside = measureZone(s, plan.rect)
    const outside = measureZone(s, { h: 100, w: 1080, x: 0, y: 40 })
    expect(inside.p95).toBeGreaterThan(0.5)
    expect(outside.p95).toBeLessThan(0.05)
  })

  test('a 720x1280 plan previews at 720x1280', async () => {
    const small = { height: 1280, width: 720 }
    const plan = await planSuper(TEXT, {
      ...small,
      imagePath: f('dark.png'),
      type: MINOR,
    })
    const out = await previewSuper(
      f('dark.png'),
      TEXT,
      plan,
      f('preview-small.png'),
      MINOR,
    )
    const p = await probe(out)
    expect([p.width, p.height]).toEqual([720, 1280])
  })
})
