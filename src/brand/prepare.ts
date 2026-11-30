import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type Prepared =
  | {
      ok: true
      bytes: Uint8Array<ArrayBuffer>
      type: 'image/jpeg' | 'image/png' | 'image/webp'
      width: number
      height: number
    }
  | { ok: false; reason: string }

export const MIN_SHORT_SIDE = 400
const MAX_LONG_SIDE = 2048
const TOOL_TIMEOUT_MS = 15_000
const REJECTED_TYPES = /svg|icon|\bico\b/i
// Without ffmpeg an image cannot be shrunk, and the vision model refuses
// files much over this.
const MAX_BYTES_UNCONVERTED = 4 * 1024 * 1024
// Every Mac has sips. It reads AVIF, GIF and HEIC and can shrink a big file,
// which covers the common cases when ffmpeg is missing.
const SIPS = '/usr/bin/sips'

/**
 * True when ffprobe and ffmpeg are both on PATH. BRAND_NO_FFMPEG=1 forces
 * the header-only path, so it can be tested on a machine that has them.
 */
export function hasImageTools(): boolean {
  if (process.env.BRAND_NO_FFMPEG === '1') return false
  return Boolean(Bun.which('ffprobe') && Bun.which('ffmpeg'))
}

export type HeaderSize = {
  height: number
  kind: 'jpeg' | 'png' | 'webp'
  width: number
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8)
const u24le = (b: Uint8Array, i: number) => u16le(b, i) | (b[i + 2]! << 16)
const u32be = (b: Uint8Array, i: number) =>
  b[i]! * 0x1000000 + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!)
const ascii = (b: Uint8Array, i: number, n: number) =>
  String.fromCharCode(...b.subarray(i, i + n))

function jpegSize(b: Uint8Array): { height: number; width: number } | undefined {
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return undefined
    const marker = b[i + 1]!
    if (marker === 0xff) {
      i++
      continue
    }
    // Markers with no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return undefined
    const isFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    if (isFrame) return { height: u16be(b, i + 5), width: u16be(b, i + 7) }
    const length = u16be(b, i + 2)
    if (length < 2) return undefined
    i += 2 + length
  }
  return undefined
}

function webpSize(b: Uint8Array): { height: number; width: number } | undefined {
  if (b.length < 30) return undefined
  const chunk = ascii(b, 12, 4)
  if (chunk === 'VP8X') {
    return { height: 1 + u24le(b, 27), width: 1 + u24le(b, 24) }
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return undefined
    const [b0, b1, b2, b3] = [b[21]!, b[22]!, b[23]!, b[24]!]
    return {
      height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
      width: 1 + (((b1 & 0x3f) << 8) | b0),
    }
  }
  if (chunk === 'VP8 ') {
    return { height: u16le(b, 28) & 0x3fff, width: u16le(b, 26) & 0x3fff }
  }
  return undefined
}

/**
 * Width and height read straight from a JPEG, PNG or WebP header, for
 * machines without ffprobe. EXIF rotation is ignored.
 */
export function readHeaderSize(bytes: Uint8Array): HeaderSize | undefined {
  let found: { height: number; width: number } | undefined
  let kind: HeaderSize['kind']
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47]) && bytes.length >= 24) {
    kind = 'png'
    found = { height: u32be(bytes, 20), width: u32be(bytes, 16) }
  } else if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    kind = 'jpeg'
    found = jpegSize(bytes)
  } else if (
    bytes.length >= 16 &&
    ascii(bytes, 0, 4) === 'RIFF' &&
    ascii(bytes, 8, 4) === 'WEBP'
  ) {
    kind = 'webp'
    found = webpSize(bytes)
  } else return undefined
  if (!found || !(found.width > 0) || !(found.height > 0)) return undefined
  return { ...found, kind }
}

// ffmpeg is not installed: the image is checked from its header and sent as
// it is. JPEG, PNG and WebP are all accepted by the models that read them.
// Anything else, and any file too big to send, is given to sips if it exists.
async function prepareFromHeader(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Prepared> {
  const size = readHeaderSize(bytes)
  if (size && Math.min(size.width, size.height) < MIN_SHORT_SIDE) {
    return { ok: false, reason: `too small (${size.width}x${size.height})` }
  }
  if (size && bytes.length <= MAX_BYTES_UNCONVERTED) {
    return {
      bytes,
      height: size.height,
      ok: true,
      type: `image/${size.kind}`,
      width: size.width,
    }
  }
  const converted = await convertWithSips(bytes)
  if (converted) return converted
  return {
    ok: false,
    reason: size
      ? 'too large to send without ffmpeg'
      : 'unreadable without ffmpeg (not a JPEG, PNG or WebP)',
  }
}

/**
 * A JPEG made by sips, no longer than MAX_LONG_SIDE, or a rejection if the
 * picture is too small. Undefined when sips is missing or cannot read it.
 */
async function convertWithSips(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Prepared | undefined> {
  let dir: string | undefined
  try {
    if (!(await Bun.file(SIPS).exists())) return undefined
    dir = await mkdtemp(join(tmpdir(), 'brand-sips-'))
    const input = join(dir, 'in.bin')
    const output = join(dir, 'out.jpg')
    await writeFile(input, bytes)
    const sizes = ['-g', 'pixelWidth', '-g', 'pixelHeight']
    const info = await run([SIPS, ...sizes, input])
    const width = Number(info?.match(/pixelWidth:\s*(\d+)/)?.[1])
    const height = Number(info?.match(/pixelHeight:\s*(\d+)/)?.[1])
    if (!(width > 0) || !(height > 0)) return undefined
    if (Math.min(width, height) < MIN_SHORT_SIDE) {
      return { ok: false, reason: `too small (${width}x${height})` }
    }
    const args = [SIPS, '-s', 'format', 'jpeg', '-s', 'formatOptions', '85']
    // -Z also enlarges a smaller picture, so it is only passed to shrink one.
    if (Math.max(width, height) > MAX_LONG_SIDE) {
      args.push('-Z', String(MAX_LONG_SIDE))
    }
    args.push(input, '--out', output)
    if ((await run(args)) === undefined) return undefined
    const jpeg = new Uint8Array(await readFile(output))
    const done = readHeaderSize(jpeg)
    if (done?.kind !== 'jpeg' || jpeg.length > MAX_BYTES_UNCONVERTED) {
      return undefined
    }
    return {
      bytes: jpeg,
      height: done.height,
      ok: true,
      type: 'image/jpeg',
      width: done.width,
    }
  } catch {
    return undefined
  } finally {
    if (dir) await rm(dir, { force: true, recursive: true }).catch(() => {})
  }
}

const startsWith = (bytes: Uint8Array, magic: number[]) =>
  magic.every((b, i) => bytes[i] === b)

function sniff(bytes: Uint8Array): 'jpeg' | 'png' | 'ico' | 'other' {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'png'
  if (startsWith(bytes, [0, 0, 1, 0])) return 'ico'
  return 'other'
}

async function run(cmd: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(cmd, {
      stderr: 'ignore',
      stdout: 'pipe',
      timeout: TOOL_TIMEOUT_MS,
    })
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ])
    return code === 0 ? out : undefined
  } catch {
    return undefined
  }
}

async function probe(
  file: string,
): Promise<{ width: number; height: number } | undefined> {
  const out = await run([
    'ffprobe',
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height',
    '-of',
    'csv=p=0',
    file,
  ])
  const m = out?.trim().match(/^(\d+),(\d+)$/)
  if (!m) return undefined
  return { width: Number(m[1]), height: Number(m[2]) }
}

/** Never throws: a failure of any kind comes back as a rejection. */
export async function prepareImage(
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
): Promise<Prepared> {
  try {
    return await prepare(bytes, contentType)
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `could not be prepared: ${why.slice(0, 120)}` }
  }
}

async function prepare(
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
): Promise<Prepared> {
  if (REJECTED_TYPES.test(contentType)) {
    return { ok: false, reason: `unsupported type ${contentType}` }
  }
  const kind = sniff(bytes)
  if (kind === 'ico') return { ok: false, reason: 'unsupported type ico' }
  if (!hasImageTools()) return prepareFromHeader(bytes)

  const dir = await mkdtemp(join(tmpdir(), 'brand-prep-'))
  try {
    const input = join(dir, 'in.bin')
    await writeFile(input, bytes)
    const size = await probe(input)
    if (!size) return { ok: false, reason: 'unreadable image' }
    const short = Math.min(size.width, size.height)
    if (short < MIN_SHORT_SIDE) {
      return {
        ok: false,
        reason: `too small (${size.width}x${size.height})`,
      }
    }

    const long = Math.max(size.width, size.height)
    const keepsFormat = kind === 'jpeg' || kind === 'png'
    if (keepsFormat && long <= MAX_LONG_SIDE) {
      return {
        bytes,
        height: size.height,
        ok: true,
        type: kind === 'png' ? 'image/png' : 'image/jpeg',
        width: size.width,
      }
    }

    const type = kind === 'png' ? 'image/png' : 'image/jpeg'
    const output = join(dir, kind === 'png' ? 'out.png' : 'out.jpg')
    const args = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y']
    args.push('-i', input, '-frames:v', '1')
    if (long > MAX_LONG_SIDE) {
      const box = `${MAX_LONG_SIDE}:${MAX_LONG_SIDE}`
      args.push('-vf', `scale=${box}:force_original_aspect_ratio=decrease`)
    }
    if (type === 'image/jpeg') args.push('-q:v', '3', '-pix_fmt', 'yuvj420p')
    args.push(output)
    if ((await run(args)) === undefined) {
      return { ok: false, reason: 'conversion failed' }
    }
    const done = await probe(output)
    if (!done) return { ok: false, reason: 'converted file unreadable' }
    return {
      bytes: new Uint8Array(await readFile(output)),
      height: done.height,
      ok: true,
      type,
      width: done.width,
    }
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
}
