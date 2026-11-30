import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { uploadBytes } from '../brand/rehost.ts'
import { config } from '../config.ts'
import { falLimit } from '../fal.ts'
import { download } from './download.ts'
import { FFMPEG, runCmd, tail } from './probe.ts'

const FF_TIMEOUT_MS = 120_000
const MOCK_SIZE = '576x1024'

async function ff(out: string, ...args: string[]): Promise<string> {
  await mkdir(dirname(out), { recursive: true })
  const r = await runCmd(
    [FFMPEG, '-y', '-hide_banner', '-loglevel', 'error', ...args, out],
    FF_TIMEOUT_MS,
  )
  if (r.code !== 0) throw new Error(`ffmpeg: ${tail(r.stderr, 5)}`)
  return out
}

function colourFor(label: string): string {
  let h = 0
  for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return `0x${(h & 0x7f7f7f).toString(16).padStart(6, '0')}`
}

const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p']

/** Brings a media URL to a local file; mock:// URLs become placeholders. */
export async function materialise(url: string, path: string) {
  if (!url.startsWith('mock://')) {
    await download(url, path, { timeoutMs: 120_000 })
    return path
  }
  const c = colourFor(url)
  if (url.startsWith('mock://video/')) {
    const s = Number(new URL(url).searchParams.get('s') ?? 4)
    return ff(
      path,
      ...['-f', 'lavfi', '-i', `color=c=${c}:s=${MOCK_SIZE}:r=24:d=${s}`],
      ...H264,
    )
  }
  return ff(
    path,
    ...['-f', 'lavfi', '-i', `color=c=${c}:s=${MOCK_SIZE}`],
    ...['-frames:v', '1'],
  )
}

export function stillClip(png: string, seconds: number, out: string) {
  return ff(
    out,
    ...['-loop', '1', '-framerate', '24', '-i', png, '-t', String(seconds)],
    ...['-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,' +
      'crop=1080:1920,setsar=1'],
    ...H264,
  )
}

/** Tiles images left to right, each scaled to w x h. */
export function tileRow(pngs: string[], out: string, w = 360, h = 640) {
  const inputs = pngs.flatMap((p) => ['-i', p])
  const scaled = pngs.map(
    (_, i) =>
      `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=increase,` +
      `crop=${w}:${h},setsar=1[v${i}]`,
  )
  const labels = pngs.map((_, i) => `[v${i}]`).join('')
  const join_ =
    pngs.length > 1 ? `${labels}hstack=inputs=${pngs.length}[out]` : ''
  const graph = [...scaled, join_].filter(Boolean).join(';')
  const map = pngs.length > 1 ? '[out]' : '[v0]'
  return ff(
    out,
    ...inputs,
    ...['-filter_complex', graph, '-map', map, '-frames:v', '1'],
  )
}

export function stackRows(rows: string[], out: string) {
  if (rows.length === 1) return ff(out, '-i', rows[0]!, '-frames:v', '1')
  const inputs = rows.flatMap((p) => ['-i', p])
  const labels = rows.map((_, i) => `[${i}:v]`).join('')
  return ff(
    out,
    ...inputs,
    ...['-filter_complex', `${labels}vstack=inputs=${rows.length}[out]`],
    ...['-map', '[out]', '-frames:v', '1'],
  )
}

/** Start, middle and end frame of each shot span, one row per shot. */
export async function filmContact(
  video: string,
  spans: Array<{ durationS: number; startS: number }>,
  out: string,
): Promise<string> {
  const dir = join(dirname(out), 'contact-parts')
  const rows: string[] = []
  for (const [i, s] of spans.entries()) {
    const times = [
      s.startS + 0.1,
      s.startS + s.durationS / 2,
      s.startS + Math.max(0.2, s.durationS - 0.2),
    ]
    const cells: string[] = []
    for (const [j, t] of times.entries()) {
      cells.push(
        await ff(
          join(dir, `s${i}-${j}.png`),
          ...['-ss', t.toFixed(2), '-i', video, '-frames:v', '1'],
        ),
      )
    }
    rows.push(await tileRow(cells, join(dir, `row${i}.png`), 270, 480))
  }
  return stackRows(rows, out)
}

/** Uploads a local image to fal storage (mock: a mock URL). */
export async function uploadImage(path: string, tag: string) {
  if (config.mock) return `mock://image/${encodeURIComponent(tag)}`
  const bytes = new Uint8Array(await readFile(path))
  return falLimit(() => uploadBytes(bytes, 'image/png'))
}
