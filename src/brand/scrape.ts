export type ImageCandidate = {
  url: string
  source:
    | 'commons'
    | 'icon'
    | 'img'
    | 'json'
    | 'jsonld'
    | 'og'
    | 'picture'
    | 'shopify'
    | 'twitter'
  alt?: string
  page?: string
  width?: number
  height?: number
}

export type PageFacts =
  | {
      ok: true
      finalUrl: string
      title?: string
      description?: string
      siteName?: string
      themeColor?: string
      jsonLd: { type: string; name?: string; description?: string }[]
      images: ImageCandidate[]
      truncated?: boolean
    }
  | { ok: false; url: string; error: string }

type Opts = { timeoutMs?: number; maxBytes?: number }

const MAX_IMAGES = 30
const MIN_SIDE = 64
const JSONLD_TYPES = ['Product', 'Organization', 'WebSite']
// A reference photo needs no more than this. Responsive pages offer the same
// picture up to 4096 px wide, which is megabytes for no gain.
const MAX_USEFUL_WIDTH = 2048
// A narrower picture usually fails the kit's short-side check, so a wider
// entry is taken whenever the srcset offers one.
const MIN_USEFUL_WIDTH = 600
// Vector art and icons can never be a reference photo, so they must not use
// up the candidate list.
export const NEVER_A_PHOTO = /\.(svg|ico)(?:[?#]|$)/i
// A lazy loader's own attribute name is not known in advance, so any data-*
// attribute holding an absolute or root-relative image URL is accepted.
const IMAGE_URL = /^(?:https?:\/\/|\/\/?)\S+\.(?:jpe?g|png|webp)(?:\?\S*)?$/i

export const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,' +
    'image/webp,*/*;q=0.8',
  'Accept-Language': 'en-GB,en;q=0.9',
}

export async function scrapePage(
  url: string,
  opts: Opts = {},
): Promise<PageFacts> {
  return (await scrapePageRaw(url, opts)).facts
}

export async function scrapePageRaw(
  url: string,
  opts: Opts = {},
): Promise<{ facts: PageFacts; html?: string }> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024
  try {
    const res = await fetch(url, {
      headers: BROWSER_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      return { facts: { ok: false, url, error: `HTTP ${res.status}` } }
    }
    const type = res.headers.get('content-type') ?? ''
    if (type && !/html/i.test(type)) {
      const error = `not HTML (${type.split(';')[0]})`
      return { facts: { ok: false, url, error } }
    }
    const { text, truncated } = await readCapped(res, maxBytes)
    const facts = await extract(text, res.url || url)
    if (facts.ok && truncated) facts.truncated = true
    return { facts, html: text }
  } catch (err) {
    return { facts: { ok: false, url, error: describe(err) } }
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return 'timed out'
    }
    return err.message
  }
  return String(err)
}

async function readCapped(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: '', truncated: false }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const room = maxBytes - total
    if (value.length > room) {
      chunks.push(value.subarray(0, room))
      truncated = true
      await reader.cancel()
      break
    }
    total += value.length
    chunks.push(value)
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated }
}

type Raw = { url: string; alt?: string; width?: number; height?: number }

function dimension(value: string | null | undefined): number | undefined {
  const m = value?.trim().match(/^(\d+)(?:px)?$/)
  return m ? Number(m[1]) : undefined
}

export function largestSrcset(srcset: string): Raw | undefined {
  const entries: { url: string; w?: number; x?: number }[] = []
  const re = /(\S+)(?:\s+(\d+(?:\.\d+)?)([wx]))?\s*(?:,|$)/g
  for (const m of srcset.matchAll(re)) {
    const entry: { url: string; w?: number; x?: number } = { url: m[1]! }
    if (m[3] === 'w') entry.w = Number(m[2])
    else entry.x = m[3] === 'x' ? Number(m[2]) : 1
    entries.push(entry)
  }
  const byWidth = entries.filter((e) => e.w !== undefined)
  // Entries of MIN_USEFUL_WIDTH or more are preferred when there are any. Of
  // those, the largest up to MAX_USEFUL_WIDTH; if all are wider, the smallest.
  const wide = byWidth.filter((e) => (e.w as number) >= MIN_USEFUL_WIDTH)
  const sized = wide.length ? wide : byWidth
  const fits = sized.filter((e) => (e.w as number) <= MAX_USEFUL_WIDTH)
  const wider = [...sized].sort((a, b) => (a.w as number) - (b.w as number))
  const pool = fits.length ? fits : sized.length ? wider.slice(0, 1) : entries
  let best: (typeof entries)[number] | undefined
  for (const e of pool) {
    if (!best || (e.w ?? e.x ?? 0) > (best.w ?? best.x ?? 0)) best = e
  }
  if (!best) return undefined
  const out: Raw = { url: best.url }
  if (best.w !== undefined) out.width = best.w
  return out
}

function firstDataImage(
  attributes: Iterable<[string, string]>,
): string | undefined {
  for (const [name, value] of attributes) {
    if (name.startsWith('data-') && IMAGE_URL.test(value.trim())) {
      return value.trim()
    }
  }
  return undefined
}

function asList<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function imageUrls(value: unknown): string[] {
  return asList(value).flatMap((v): string[] => {
    if (typeof v === 'string') return [v]
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      const inner = o.url ?? o.contentUrl
      return typeof inner === 'string' ? [inner] : []
    }
    return []
  })
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function jsonLdNodes(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data.flatMap(jsonLdNodes)
  if (!data || typeof data !== 'object') return []
  const o = data as Record<string, unknown>
  const graph = Array.isArray(o['@graph']) ? jsonLdNodes(o['@graph']) : []
  return [o, ...graph]
}

async function extract(html: string, finalUrl: string): Promise<PageFacts> {
  const meta = new Map<string, string[]>()
  let titleText = ''
  let themeColor: string | undefined
  const jsonBlocks: string[] = []
  let jsonBuf = ''
  const imgs: Raw[] = []
  const icons: Raw[] = []
  // <picture><source srcset=...><img src=tiny></picture>: the real sizes are
  // on the sources, and the img inside only carries a small placeholder.
  let fromSources: Raw | undefined

  const rewriter = new HTMLRewriter()
    .on('meta', {
      element(el) {
        const content = el.getAttribute('content')
        if (content === null) return
        const key = (el.getAttribute('property') ?? el.getAttribute('name'))
          ?.toLowerCase()
          .trim()
        if (!key) return
        if (key === 'theme-color') themeColor ??= content.trim()
        meta.set(key, [...(meta.get(key) ?? []), content.trim()])
      },
    })
    .on('title', {
      text(t) {
        titleText += t.text
      },
    })
    .on('link', {
      element(el) {
        const rel = (el.getAttribute('rel') ?? '').toLowerCase()
        const href = el.getAttribute('href')
        if (!href || !/\bicon\b|apple-touch-icon/.test(rel)) return
        const size = el.getAttribute('sizes')?.match(/^(\d+)x(\d+)/)
        const raw: Raw = { url: href }
        if (size) {
          raw.width = Number(size[1])
          raw.height = Number(size[2])
        }
        icons.push(raw)
      },
    })
    .on('picture', {
      element(el) {
        fromSources = undefined
        el.onEndTag(() => {
          fromSources = undefined
        })
      },
    })
    .on('picture source', {
      element(el) {
        const type = el.getAttribute('type') ?? ''
        if (/avif|svg/i.test(type)) return
        const srcset =
          el.getAttribute('srcset') ?? el.getAttribute('data-srcset')
        const best = srcset ? largestSrcset(srcset) : undefined
        if (!best) return
        if (!fromSources || (best.width ?? 0) > (fromSources.width ?? 0)) {
          fromSources = best
        }
      },
    })
    .on('img', {
      element(el) {
        // A lazy-loaded img carries a data: URI or a tiny file in src and
        // srcset and the real picture in a data-* attribute, so those are
        // read first and data: values never count.
        const attr = (...names: string[]) => {
          for (const name of names) {
            const value = el.getAttribute(name)?.trim()
            if (value && !/^data:/i.test(value)) return value
          }
          return undefined
        }
        const srcset = attr('data-srcset', 'srcset')
        const src = attr('data-src', 'data-lazy-src', 'data-original', 'src')
        const raw: Raw = { url: '' }
        const biggest = srcset ? largestSrcset(srcset) : fromSources
        fromSources = undefined
        if (biggest) Object.assign(raw, biggest)
        else if (src) raw.url = src
        if (!raw.url) raw.url = firstDataImage(el.attributes) ?? ''
        if (!raw.url) return
        // Shopify themes leave the width for a script to fill in.
        raw.url = raw.url.replace(/\{width\}|%7Bwidth%7D/gi, '1200')
        const alt = el.getAttribute('alt')?.trim()
        if (alt) raw.alt = alt
        const width = dimension(el.getAttribute('width'))
        const height = dimension(el.getAttribute('height'))
        if (width !== undefined && raw.width === undefined) raw.width = width
        if (height !== undefined) raw.height = height
        imgs.push(raw)
      },
    })
    .on('script[type="application/ld+json"]', {
      text(t) {
        jsonBuf += t.text
        if (t.lastInTextNode) {
          jsonBlocks.push(jsonBuf)
          jsonBuf = ''
        }
      },
    })

  await rewriter.transform(new Response(html)).text()

  const jsonLd: { type: string; name?: string; description?: string }[] = []
  const productImages: Raw[] = []
  const otherLdImages: Raw[] = []
  for (const block of jsonBlocks) {
    let data: unknown
    try {
      data = JSON.parse(block)
    } catch {
      continue
    }
    for (const node of jsonLdNodes(data)) {
      const type = asList(node['@type'] as string | string[] | undefined).find(
        (t) => JSONLD_TYPES.includes(t),
      )
      if (!type) continue
      const entry: { type: string; name?: string; description?: string } = {
        type,
      }
      const name = str(node.name)
      const description = str(node.description)
      if (name) entry.name = name
      if (description) entry.description = description
      jsonLd.push(entry)
      const target = type === 'Product' ? productImages : otherLdImages
      for (const u of [...imageUrls(node.image), ...imageUrls(node.logo)]) {
        const raw: Raw = { url: u }
        if (name) raw.alt = name
        target.push(raw)
      }
    }
  }

  const first = (key: string) => meta.get(key)?.[0]
  const tagged: { source: ImageCandidate['source']; raw: Raw }[] = [
    ...productImages.map((raw) => ({ source: 'jsonld' as const, raw })),
    ...otherLdImages.map((raw) => ({ source: 'jsonld' as const, raw })),
    ...(meta.get('og:image') ?? []).map((url) => ({
      source: 'og' as const,
      raw: { url },
    })),
    ...(meta.get('twitter:image') ?? []).map((url) => ({
      source: 'twitter' as const,
      raw: { url },
    })),
    ...imgs.map((raw) => ({ source: 'img' as const, raw })),
    ...icons.map((raw) => ({ source: 'icon' as const, raw })),
  ]

  const seen = new Set<string>()
  const images: ImageCandidate[] = []
  for (const { source, raw } of tagged) {
    const resolved = resolve(raw.url, finalUrl)
    if (!resolved || seen.has(resolved)) continue
    if (NEVER_A_PHOTO.test(resolved)) continue
    if (raw.width !== undefined && raw.width < MIN_SIDE) continue
    if (raw.height !== undefined && raw.height < MIN_SIDE) continue
    seen.add(resolved)
    const candidate: ImageCandidate = { url: resolved, source }
    if (raw.alt) candidate.alt = raw.alt
    if (raw.width !== undefined) candidate.width = raw.width
    if (raw.height !== undefined) candidate.height = raw.height
    images.push(candidate)
    if (images.length >= MAX_IMAGES) break
  }

  const facts: PageFacts = { ok: true, finalUrl, jsonLd, images }
  const title = first('og:title') ?? (titleText.trim() || undefined)
  const description = first('description') ?? first('og:description')
  const siteName = first('og:site_name')
  if (title) facts.title = title.replace(/\s+/g, ' ')
  if (description) facts.description = description
  if (siteName) facts.siteName = siteName
  if (themeColor) facts.themeColor = themeColor
  return facts
}

export function resolve(raw: string, base: string): string | undefined {
  // getAttribute returns the text as written in the page, so an "&amp;" in a
  // query string has to be decoded here or the image server answers 400.
  const trimmed = raw.trim().replace(/&(?:amp|#0*38|#x0*26);/gi, '&')
  if (!trimmed || /^data:/i.test(trimmed)) return undefined
  try {
    const url = new URL(trimmed, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.href
  } catch {
    return undefined
  }
}
