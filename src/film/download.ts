import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export type DownloadOptions = { retries?: number; timeoutMs?: number }

// Live runs 28/11/2026: a stalled body kept fetch waiting past its signal,
// three tries at 120 s each. The first try is boxed by a timer; later tries
// go through curl, which times the whole transfer on a new connection.
const FETCH_BOX_MS = 25_000
const CURL_BOX_MS = 45_000

function boxed<T>(p: Promise<T>, ms: number, url: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`download ${url}: stalled after ${ms} ms`)),
      ms,
    )
  })
  return Promise.race([p, guard]).finally(() => clearTimeout(timer))
}

async function viaFetch(url: string, part: string, ms: number) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) })
  if (!res.ok) throw new Error(`download ${url}: HTTP ${res.status}`)
  await Bun.write(part, res)
}

async function viaCurl(url: string, part: string, ms: number) {
  const secs = String(Math.ceil(ms / 1000))
  const proc = Bun.spawn(
    ['curl', '-fsSL', '--max-time', secs, '-o', part, url],
    { stderr: 'ignore', stdout: 'ignore' },
  )
  const code = await proc.exited
  if (code !== 0) throw new Error(`download ${url}: curl exit ${code}`)
}

async function attempt(
  url: string,
  destPath: string,
  timeoutMs: number,
  take: number,
): Promise<number> {
  const part = `${destPath}.${take}.part`
  const curl = take > 0 && /^https?:/.test(url)
  const ms = Math.min(timeoutMs, curl ? CURL_BOX_MS : FETCH_BOX_MS)
  try {
    const work = curl ? viaCurl(url, part, ms) : viaFetch(url, part, ms)
    await boxed(work, ms + 2000, url)
    const bytes = Bun.file(part).size
    if (bytes === 0) throw new Error(`download ${url}: empty file`)
    await rename(part, destPath)
    return bytes
  } catch (err) {
    await rm(part, { force: true })
    throw err
  }
}

export async function download(
  url: string,
  destPath: string,
  opts: DownloadOptions = {},
): Promise<{ bytes: number; path: string }> {
  await mkdir(dirname(destPath), { recursive: true })
  if (url.startsWith('file:')) {
    const srcPath = fileURLToPath(url)
    await copyFile(srcPath, destPath)
    const bytes = Bun.file(destPath).size
    if (bytes === 0) throw new Error(`download ${url}: empty file`)
    return { bytes, path: destPath }
  }
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',')
    if (comma < 0) throw new Error('download data URI: missing payload')
    const header = url.slice(5, comma)
    const payload = url.slice(comma + 1)
    const buf = header.includes(';base64')
      ? Buffer.from(payload, 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8')
    if (buf.length === 0) throw new Error('download data URI: empty file')
    await writeFile(destPath, buf)
    return { bytes: buf.length, path: destPath }
  }
  const retries = opts.retries ?? 2
  const timeoutMs = opts.timeoutMs ?? 60_000
  let last: unknown
  for (let i = 0; i <= retries; i++) {
    try {
      const bytes = await attempt(url, destPath, timeoutMs, i)
      return { bytes, path: destPath }
    } catch (err) {
      last = err
      if (i < retries) await Bun.sleep(250 * (i + 1))
    }
  }
  throw last instanceof Error ? last : new Error(String(last))
}
