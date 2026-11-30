import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'

import { FFMPEG, probe, tail } from './probe.ts'
import { boxPlate, layoutSuper, renderSuper, scrimBand } from './titles.ts'
import type { Rect, Slot, SuperOpts, SuperScale } from './titles.ts'
import type { TypeSystem } from './type.ts'

export type Frames = { frames: Uint8Array[]; h: number; w: number }

export type ZoneStats = {
  busyness: number
  meanL: number
  p5: number
  p95: number
}

export type Position = 'centre' | 'lower' | 'upper'

export type SuperPlan = {
  align: 'centre' | 'left'
  busyness: number
  contrast: number
  fg: string
  fontSize: number
  frame: { height: number; width: number }
  ok: boolean
  plate: 'box' | 'none' | 'scrim'
  plateOpacity: number
  position: Position
  reason: string
  rect: Rect
  scale: SuperScale
  slot: Slot
}

export type PlanOpts = {
  allowPlate?: boolean
  avoid?: Rect[]
  clipPath?: string
  endS?: number
  height: number
  imagePath?: string
  prefer?: Position
  sameAs?: SuperPlan
  startS?: number
  type?: TypeSystem
  width: number
}

export const MIN_CONTRAST = 4.5
export const BUSYNESS_MAX = 5
const SCRIM_STEPS = [0.35, 0.45, 0.55, 0.65, 0.75]
const BOX_OPACITY = 0.85
const AVOID_GROW = 0.03
const EDGE_Q = 0.02
const SAMPLE_W = 270
const IMAGE_EXT = new Set(['.gif', '.jpeg', '.jpg', '.png', '.webp'])
const WHITE = '#FFFFFF'
const NEAR_BLACK = '#111111'
const COLS: Slot['col'][] = ['wide', 'left', 'right']

const LUM = Float64Array.from({ length: 256 }, (_, v) => {
  const s = v / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
})

type Px = [number, number, number]

const byte = (frame: Uint8Array, i: number) => frame[i] as number

function relLum([r, g, b]: Px): number {
  return (
    0.2126 * (LUM[r] as number) +
    0.7152 * (LUM[g] as number) +
    0.0722 * (LUM[b] as number)
  )
}

function pixel(frame: Uint8Array, w: number, x: number, y: number): Px {
  const i = (y * w + x) * 3
  return [byte(frame, i), byte(frame, i + 1), byte(frame, i + 2)]
}

async function grab(
  args: string[],
  size: { h: number; w: number },
): Promise<Uint8Array> {
  const proc = Bun.spawn([FFMPEG, '-v', 'error', '-nostdin', ...args], {
    stderr: 'pipe',
    stdin: 'ignore',
    stdout: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0 || out.byteLength !== size.w * size.h * 3) {
    throw new Error(`legibility: frame grab failed:\n${tail(err)}`)
  }
  return new Uint8Array(out)
}

export async function sampleFrames(
  path: string,
  span: { endS?: number; startS?: number } = {},
  size: { h: number; w: number } = { h: 480, w: SAMPLE_W },
): Promise<Frames> {
  const { h, w } = size
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=increase`
  const one = ['-frames:v', '1', '-vf', `${fit},crop=${w}:${h}`]
  const raw = ['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
  if (IMAGE_EXT.has(extname(path).toLowerCase())) {
    return { frames: [await grab(['-i', path, ...one, ...raw], size)], h, w }
  }
  const dur = (await probe(path)).durationS
  const start = Math.max(0, span.startS ?? 0)
  const end = Math.max(start, Math.min(span.endS ?? dur, dur) - 0.05)
  const times = [start, (start + end) / 2, end]
  const frames = await Promise.all(
    times.map((t) =>
      grab(['-ss', t.toFixed(3), '-i', path, ...one, ...raw], size),
    ),
  )
  return { frames, h, w }
}

function clampRect(rect: Rect, w: number, h: number): Rect {
  const x = Math.max(0, Math.floor(rect.x))
  const y = Math.max(0, Math.floor(rect.y))
  const x1 = Math.min(w, Math.ceil(rect.x + rect.w))
  const y1 = Math.min(h, Math.ceil(rect.y + rect.h))
  return { h: Math.max(1, y1 - y), w: Math.max(1, x1 - x), x, y }
}

function percentile(sorted: number[], q: number): number {
  const i = Math.min(sorted.length - 1, Math.floor(q * sorted.length))
  return sorted[i] as number
}

const encodedLuma = ([r, g, b]: Px) => 0.2126 * r + 0.7152 * g + 0.0722 * b

function zoneOf(frame: Uint8Array, w: number, rect: Rect) {
  const lum: number[] = []
  let grad = 0
  let n = 0
  const x1 = rect.x + rect.w
  const y1 = rect.y + rect.h
  for (let y = rect.y; y < y1; y++) {
    for (let x = rect.x; x < x1; x++) {
      const here = pixel(frame, w, x, y)
      lum.push(relLum(here))
      if (x + 1 >= x1 || y + 1 >= y1) continue
      const l = encodedLuma(here)
      const dx = Math.abs(encodedLuma(pixel(frame, w, x + 1, y)) - l)
      const dy = Math.abs(encodedLuma(pixel(frame, w, x, y + 1)) - l)
      grad += (dx + dy) / 2
      n++
    }
  }
  lum.sort((a, b) => a - b)
  return {
    busyness: n ? grad / n : 0,
    meanL: lum.reduce((a, b) => a + b, 0) / lum.length,
    p5: percentile(lum, 0.05),
    p95: percentile(lum, 0.95),
  }
}

export function measureZone(frames: Frames, rect: Rect): ZoneStats {
  const r = clampRect(rect, frames.w, frames.h)
  const per = frames.frames.map((f) => zoneOf(f, frames.w, r))
  return {
    busyness: Math.max(...per.map((z) => z.busyness)),
    meanL: per.reduce((a, z) => a + z.meanL, 0) / per.length,
    p5: Math.min(...per.map((z) => z.p5)),
    p95: Math.max(...per.map((z) => z.p95)),
  }
}

type Plate = { colour: number; opacity: number }

function blend(px: Px, plate?: Plate): Px {
  if (!plate) return px
  const mix = (v: number) =>
    Math.round(v * (1 - plate.opacity) + plate.colour * plate.opacity)
  return [mix(px[0]), mix(px[1]), mix(px[2])]
}

function hexLum(hex: string): number {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h
  const n = Number.parseInt(full, 16)
  return relLum([(n >> 16) & 255, (n >> 8) & 255, n & 255])
}

function worstContrast(
  frames: Frames,
  rect: Rect,
  fg: string,
  plate?: Plate,
): number {
  const r = clampRect(rect, frames.w, frames.h)
  const fgL = hexLum(fg)
  const light = fgL > 0.5
  let worst = Infinity
  for (const frame of frames.frames) {
    const lum: number[] = []
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) {
        lum.push(relLum(blend(pixel(frame, frames.w, x, y), plate)))
      }
    }
    lum.sort((a, b) => a - b)
    const bad = light ? percentile(lum, 1 - EDGE_Q) : percentile(lum, EDGE_Q)
    const ratio = light
      ? (fgL + 0.05) / (bad + 0.05)
      : (bad + 0.05) / (fgL + 0.05)
    worst = Math.min(worst, ratio)
  }
  return worst
}

type Candidate = {
  bare: number
  blockers: string[]
  busyness: number
  fg: string
  fontSize: number
  name: string
  rect: Rect
  sampled: Rect
  scale: SuperScale
  slot: Slot
  touches: (r: Rect, grow: number) => boolean
}

function overlaps(a: Rect, b: Rect, grow: number): boolean {
  return (
    a.x - grow < b.x + b.w &&
    a.x + a.w + grow > b.x &&
    a.y - grow < b.y + b.h &&
    a.y + a.h + grow > b.y
  )
}

const slotName = (slot: Slot) => `${slot.band}-${slot.col}`

const sameSlot = (a: Slot, b: Slot) => a.band === b.band && a.col === b.col

function slotOrder(prefer: Position): Slot[] {
  const first = prefer === 'upper' ? 'upper' : 'lower'
  const second = first === 'upper' ? 'lower' : 'upper'
  return [first, second].flatMap((band) =>
    COLS.map((col) => ({ band, col }) as Slot),
  )
}

async function inspectSlot(
  text: string,
  slot: Slot,
  scale: SuperScale,
  opts: PlanOpts,
  frames: Frames,
): Promise<Candidate> {
  const layout = await layoutSuper(text, {
    height: opts.height,
    scale,
    slot,
    type: opts.type,
    width: opts.width,
  })
  const k = frames.w / opts.width
  const pad = layout.fontSize * 0.3
  const sampled = {
    h: (layout.rect.h + 2 * pad) * k,
    w: (layout.rect.w + 2 * pad) * k,
    x: (layout.rect.x - pad) * k,
    y: (layout.rect.y - pad) * k,
  }
  const inks = opts.type?.ink ?? { dark: NEAR_BLACK, light: WHITE }
  const onLight = worstContrast(frames, sampled, inks.light)
  const onDark = worstContrast(frames, sampled, inks.dark)
  const fg = onLight >= onDark ? inks.light : inks.dark
  const bare = Math.max(onLight, onDark)
  const busyness = measureZone(frames, sampled).busyness
  const avoid = opts.avoid ?? []
  const touches = (r: Rect, grow: number) =>
    avoid.some((a) => overlaps(r, a, grow))
  const blockers: string[] = []
  if (touches(layout.rect, opts.width * AVOID_GROW)) {
    blockers.push('touches avoid')
  }
  if (bare < MIN_CONTRAST) blockers.push(`contrast ${bare.toFixed(1)}`)
  if (busyness > BUSYNESS_MAX) blockers.push(`busy ${busyness.toFixed(1)}`)
  return {
    bare,
    blockers,
    busyness,
    fg,
    fontSize: layout.fontSize,
    name: scale === 'super' ? `${slotName(slot)} small` : slotName(slot),
    rect: layout.rect,
    sampled,
    scale,
    slot,
    touches,
  }
}

const round2 = (v: number) => Math.round(v * 100) / 100

function alignOf(slot: Slot, type?: TypeSystem): 'centre' | 'left' {
  if (type) return type.align
  return slot.col === 'wide' ? 'centre' : 'left'
}

type PlateTry = { contrast: number; opacity: number; plate: 'box' | 'scrim' }

function tryPlates(
  c: Candidate,
  frames: Frames,
  size: { height: number; width: number },
): PlateTry | undefined {
  const colour = hexLum(c.fg) > 0.5 ? 0 : 255
  const band = scrimBand(c.rect, size.width, size.height)
  if (!c.touches(band, 0)) {
    for (const opacity of SCRIM_STEPS) {
      const k = { colour, opacity }
      const contrast = worstContrast(frames, c.sampled, c.fg, k)
      if (contrast >= MIN_CONTRAST) return { contrast, opacity, plate: 'scrim' }
    }
  }
  if (c.touches(boxPlate(c.rect, c.fontSize), 0)) return undefined
  const opacity = BOX_OPACITY
  const contrast = worstContrast(frames, c.sampled, c.fg, { colour, opacity })
  return { contrast, opacity, plate: 'box' }
}

export async function planSuper(
  text: string,
  opts: PlanOpts,
): Promise<SuperPlan> {
  const source = opts.clipPath ?? opts.imagePath
  if (!source) throw new Error('legibility: give clipPath or imagePath')
  const size = {
    h: Math.round((SAMPLE_W * opts.height) / opts.width / 2) * 2,
    w: SAMPLE_W,
  }
  const frames = await sampleFrames(source, opts, size)
  const prefer = opts.prefer ?? 'lower'
  const order = slotOrder(prefer)
  const inspect = (scale: SuperScale) =>
    Promise.all(
      order.map((slot) => inspectSlot(text, slot, scale, opts, frames)),
    )
  const kept = opts.sameAs?.slot
  const choose = (cs: Candidate[]) => {
    const clean = cs.filter((c) => c.blockers.length === 0)
    return (kept && clean.find((c) => sameSlot(c.slot, kept))) ?? clean[0]
  }
  let all = await inspect('card')
  let pick = choose(all)
  if (!pick && opts.type) {
    all = await inspect('super')
    pick = choose(all)
  }
  const plan = (
    c: Candidate,
    extra: Partial<SuperPlan> & { reason: string },
  ): SuperPlan => ({
    align: alignOf(c.slot, opts.type),
    busyness: round2(c.busyness),
    contrast: round2(c.bare),
    fg: c.fg,
    fontSize: c.fontSize,
    frame: { height: opts.height, width: opts.width },
    ok: true,
    plate: 'none',
    plateOpacity: 0,
    position: c.slot.band,
    rect: c.rect,
    scale: c.scale,
    slot: c.slot,
    ...extra,
  })
  const moved = (c: Candidate) =>
    c.slot.band === order[0]?.band ? [] : [`${prefer} blocked: moved`]
  const blocked = all
    .map((c) => `${c.name} ${c.blockers.join(', ')}`)
    .join('; ')

  if (pick) {
    const ink = `${pick.fg} ${pick.bare.toFixed(1)}:1`
    const reason = [...moved(pick), `${pick.name} clean, ${ink}`]
    return plan(pick, { reason: reason.join('; ') })
  }
  const first = all[0] as Candidate
  if (!opts.allowPlate) {
    return plan(first, { ok: false, reason: `no clear space: ${blocked}` })
  }
  for (const c of all) {
    if (c.blockers.includes('touches avoid')) continue
    const tried = tryPlates(c, frames, opts)
    if (!tried) continue
    const why = `${c.name} ${tried.plate} ${tried.opacity}`
    return plan(c, {
      contrast: round2(tried.contrast),
      plate: tried.plate,
      plateOpacity: tried.opacity,
      reason: [...moved(c), why].join('; '),
    })
  }
  return plan(first, {
    ok: false,
    reason: `no clear space even with a plate: ${blocked}`,
  })
}

export function planToOpts(
  plan: SuperPlan,
  size: { height: number; width: number },
  type?: TypeSystem,
): SuperOpts {
  return {
    fg: plan.fg,
    height: size.height,
    plate: plan.plate,
    plateOpacity: plan.plateOpacity,
    position: plan.position,
    scale: plan.scale,
    slot: plan.slot,
    width: size.width,
    ...(type ? { type } : {}),
  }
}

export async function previewSuper(
  imagePath: string,
  text: string,
  plan: SuperPlan,
  outPath: string,
  type?: TypeSystem,
): Promise<string> {
  const size = plan.frame
  const dir = await mkdtemp(join(tmpdir(), 'preview-super-'))
  try {
    const layer = join(dir, 'super.png')
    await mkdir(dirname(outPath), { recursive: true })
    await renderSuper(text, planToOpts(plan, size, type), layer)
    const wh = `${size.width}:${size.height}`
    const fit =
      `scale=${wh}:force_original_aspect_ratio=increase,` +
      `crop=${wh},setsar=1[bg];[bg][1:v]overlay=0:0`
    const proc = Bun.spawn(
      [
        FFMPEG,
        ...['-v', 'error', '-nostdin', '-y'],
        ...['-i', imagePath, '-i', layer],
        ...['-filter_complex', fit, '-frames:v', '1', outPath],
      ],
      { stderr: 'pipe', stdin: 'ignore', stdout: 'ignore' },
    )
    const [err, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code !== 0) throw new Error(`legibility: preview failed:\n${tail(err)}`)
    return outPath
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
}
