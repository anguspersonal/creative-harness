import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { FFMPEG, probe, runCmd, tail } from './probe.ts'
import { layoutSuper, renderSuper } from './titles.ts'
import type { Rect } from './titles.ts'
import type { TypeSystem } from './type.ts'

export type Dims = { height: number; width: number }

export type VersusLayout = {
  labelY: number
  left: Rect
  right: Rect
}

export const VERSUS = {
  fps: 30,
  ground: '0x0E0E10',
  height: 1080,
  labelBand: 88,
  labelHeight: 240,
  margin: 48,
  width: 1920,
} as const

export const DEFAULT_LABELS = {
  left: 'One prompt, one model',
  right: 'Directed, checked, cut',
}

const LABEL_TYPE: TypeSystem = {
  accent: '#F2F2F2',
  align: 'centre',
  caps: false,
  face: 'grotesk',
  ground: '#0E0E10',
  ink: { dark: '#0E0E10', light: '#F2F2F2' },
  leading: 1.1,
  scale: { card: 0.1, super: 0.05 },
  tracking: -0.02,
  weight: 700,
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)

function fit(src: Dims, box: Dims, cx: number): Rect {
  const scale = Math.min(box.width / src.width, box.height / src.height)
  const w = even(src.width * scale)
  const h = even(src.height * scale)
  const top = VERSUS.margin + (box.height - h) / 2
  return { h, w, x: Math.round(cx - w / 2), y: Math.round(top) }
}

export function versusLayout(left: Dims, right: Dims): VersusLayout {
  const half = VERSUS.width / 2
  const box = {
    height: VERSUS.height - 2 * VERSUS.margin - VERSUS.labelBand,
    width: half - 2 * VERSUS.margin,
  }
  const labelTop = VERSUS.margin + box.height
  return {
    labelY: Math.round(labelTop + VERSUS.labelBand / 2),
    left: fit(left, box, half / 2),
    right: fit(right, box, half + half / 2),
  }
}

export type VersusArgs = {
  durationS: number
  hasRightAudio: boolean
  labelLeft: { x: number; y: number }
  labelRight: { x: number; y: number }
  layout: VersusLayout
  out: string
  paths: { labelLeft: string; labelRight: string; left: string; right: string }
}

function scaleChain(index: number, r: Rect, tag: string): string {
  return (
    `[${index}:v]fps=${VERSUS.fps},` +
    `scale=${r.w}:${r.h}:flags=lanczos,setsar=1,` +
    `tpad=stop=-1:stop_mode=clone[${tag}]`
  )
}

export function versusArgs(a: VersusArgs): string[] {
  const { layout: l } = a
  const filter = [
    `color=c=${VERSUS.ground}:s=${VERSUS.width}x${VERSUS.height}` +
      `:r=${VERSUS.fps}[bg]`,
    scaleChain(0, l.left, 'l'),
    scaleChain(1, l.right, 'r'),
    `[bg][l]overlay=${l.left.x}:${l.left.y}[b1]`,
    `[b1][r]overlay=${l.right.x}:${l.right.y}[b2]`,
    `[b2][2:v]overlay=${a.labelLeft.x}:${a.labelLeft.y}:format=auto[b3]`,
    `[b3][3:v]overlay=${a.labelRight.x}:${a.labelRight.y}:format=auto,` +
      'format=yuv420p[v]',
    a.hasRightAudio
      ? '[1:a]aformat=sample_rates=48000:channel_layouts=stereo,apad[a]'
      : '[4:a]anull[a]',
  ].join(';')
  const loop = ['-loop', '1', '-framerate', String(VERSUS.fps)]
  return [
    FFMPEG,
    ...['-y', '-hide_banner', '-loglevel', 'error'],
    ...['-i', a.paths.left, '-i', a.paths.right],
    ...[...loop, '-i', a.paths.labelLeft],
    ...[...loop, '-i', a.paths.labelRight],
    ...(a.hasRightAudio
      ? []
      : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
    ...['-filter_complex', filter, '-map', '[v]', '-map', '[a]'],
    ...['-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast'],
    ...['-pix_fmt', 'yuv420p', '-r', String(VERSUS.fps)],
    ...['-c:a', 'aac', '-b:a', '192k', '-ar', '48000'],
    ...['-t', a.durationS.toFixed(3), '-movflags', '+faststart', a.out],
  ]
}

export type VersusOpts = {
  left: string
  leftLabel?: string
  out: string
  right: string
  rightLabel?: string
}

async function placeLabel(
  text: string,
  cx: number,
  cy: number,
  png: string,
): Promise<{ x: number; y: number }> {
  const opts = {
    height: VERSUS.labelHeight,
    position: 'centre' as const,
    type: LABEL_TYPE,
    width: VERSUS.width / 2,
  }
  const { rect } = await layoutSuper(text, opts)
  await renderSuper(text, opts, png)
  return {
    x: Math.round(cx - (rect.x + rect.w / 2)),
    y: Math.round(cy - (rect.y + rect.h / 2)),
  }
}

export async function makeVersus(opts: VersusOpts): Promise<string> {
  const [lp, rp] = await Promise.all([probe(opts.left), probe(opts.right)])
  if (!lp.width || !rp.width) throw new Error('versus: an input has no video')
  const layout = versusLayout(lp, rp)
  const half = VERSUS.width / 2
  const work = await mkdtemp(join(tmpdir(), 'versus-labels-'))
  try {
    const paths = {
      labelLeft: join(work, 'left.png'),
      labelRight: join(work, 'right.png'),
      left: opts.left,
      right: opts.right,
    }
    const labelLeft = await placeLabel(
      opts.leftLabel ?? DEFAULT_LABELS.left,
      half / 2,
      layout.labelY,
      paths.labelLeft,
    )
    const labelRight = await placeLabel(
      opts.rightLabel ?? DEFAULT_LABELS.right,
      half + half / 2,
      layout.labelY,
      paths.labelRight,
    )
    await mkdir(dirname(opts.out), { recursive: true })
    const args = versusArgs({
      durationS: Math.max(lp.durationS, rp.durationS),
      hasRightAudio: rp.hasAudio,
      labelLeft,
      labelRight,
      layout,
      out: opts.out,
      paths,
    })
    const r = await runCmd(args, 300_000)
    if (r.code !== 0) throw new Error(`versus failed:\n${tail(r.stderr)}`)
    return opts.out
  } finally {
    await rm(work, { force: true, recursive: true })
  }
}
