import { pageText } from './claims.ts'
import { HostBudget, normalise, sameHost } from './polite.ts'
import {
  type ImageCandidate,
  largestSrcset,
  resolve,
  scrapePageRaw,
} from './scrape.ts'

const PAGE_TIMEOUT_MS = 8_000
const ABOUT_TIMEOUT_MS = 6_000
const MAX_LINKS = 4
const PER_PAGE = 6
const JSON_CAP = 12
const SHOPIFY_CAP = 20
const IMAGE_EXT = '(?:jpe?g|png|webp)'
const PRODUCT_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:products|p|t|shop)\//i
const SHOPIFY_MARK = /cdn\.shopify\.com|Shopify\.(?:theme|shop)|myshopify/i

export type DeepStart = { url: string; html?: string | undefined }
export type DeepContext = {
  budget: HostBudget
  hints?: string[]
  perPage?: number
  timeoutMs?: number
}
export type DeepResult = {
  fetched: number
  images: ImageCandidate[]
  notes: string[]
  pages: { text: string; url: string }[]
}

function attr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = tag.match(re)
  return m ? (m[1] ?? m[2]) : undefined
}

function unescapeJson(text: string): string {
  return text
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
}

function productish(url: string): number {
  return /product|\/p\/|\/t\/|shoe|hero/i.test(url) ? 0 : 1
}

export function extraImages(html: string, base: string): ImageCandidate[] {
  const out: ImageCandidate[] = []
  const seen = new Set<string>()
  const add = (raw: string, source: ImageCandidate['source'], extra = {}) => {
    const url = resolve(raw, base)
    if (!url || seen.has(url)) return
    seen.add(url)
    out.push({ source, url, ...extra })
  }

  for (const tag of html.match(/<source\b[^>]*>/gi) ?? []) {
    const srcset = attr(tag, 'srcset') ?? attr(tag, 'data-srcset')
    const best = srcset ? largestSrcset(srcset) : undefined
    if (best) add(best.url, 'picture', best.width ? { width: best.width } : {})
  }

  const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)
  const found: string[] = []
  for (const [, attrs = '', body = ''] of scripts) {
    const isJson = /application\/json|__NEXT_DATA__|__NUXT/i.test(attrs)
    if (!isJson) continue
    const text = unescapeJson(body)
    const absolute = new RegExp(
      `https?:\\/\\/[^\\s"'\\\\<>]+?\\.${IMAGE_EXT}(?:\\?[^\\s"'\\\\<>]*)?`,
      'gi',
    )
    const relative = new RegExp(
      `"(\\/[^"\\s\\\\]+?\\.${IMAGE_EXT}(?:\\?[^"\\s\\\\]*)?)"`,
      'gi',
    )
    for (const m of text.matchAll(absolute)) found.push(m[0])
    for (const m of text.matchAll(relative)) found.push(m[1]!)
  }
  found
    .sort((a, b) => productish(a) - productish(b))
    .slice(0, JSON_CAP * 2)
    .forEach((raw) => {
      if (out.filter((c) => c.source === 'json').length < JSON_CAP) {
        add(raw, 'json')
      }
    })
  return out
}

export function isShopify(html: string): boolean {
  return SHOPIFY_MARK.test(html)
}

export function productLinks(
  html: string,
  base: string,
  hints: string[] = [],
): string[] {
  const links = new Map<string, number>()
  const wanted = hints.map(normalise).filter((h) => h.length >= 3)
  for (const tag of html.match(/<a\b[^>]*>/gi) ?? []) {
    const raw = attr(tag, 'href')
    if (!raw) continue
    const url = resolve(raw, base)
    if (!url || !sameHost(url, base)) continue
    const parsed = new URL(url)
    if (!PRODUCT_PATH.test(parsed.pathname)) continue
    parsed.hash = ''
    const key = parsed.href
    const flat = normalise(parsed.pathname)
    const score = wanted.filter((h) => flat.includes(h)).length
    links.set(key, Math.max(score, links.get(key) ?? 0))
  }
  return [...links.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_LINKS)
    .map(([url]) => url)
}

type Fetched = {
  error?: string
  images: ImageCandidate[]
  ok: boolean
  text?: string
  url?: string
}

export async function minePage(
  url: string,
  ctx: DeepContext,
): Promise<Fetched | undefined> {
  if (!ctx.budget.take(url)) return undefined
  const timeoutMs = ctx.timeoutMs ?? PAGE_TIMEOUT_MS
  const { facts, html } = await scrapePageRaw(url, { timeoutMs })
  if (!facts.ok) return { error: facts.error, images: [], ok: false }
  const own = facts.images.filter((c) => c.source !== 'icon')
  const extra = html ? extraImages(html, facts.finalUrl) : []
  const images = [...own, ...extra]
    .slice(0, ctx.perPage ?? PER_PAGE)
    .map((c) => ({ ...c, page: url }))
  return {
    images,
    ok: true,
    text: html ? pageText(html) : '',
    url: facts.finalUrl,
  }
}

async function shopifyImages(
  origin: string,
  ctx: DeepContext,
): Promise<ImageCandidate[] | undefined> {
  const url = `${origin}/products.json?limit=10`
  if (!ctx.budget.take(url)) return undefined
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(ctx.timeoutMs ?? PAGE_TIMEOUT_MS),
    })
    if (!res.ok) return []
    const body: unknown = await res.json()
    const products = (body as { products?: unknown }).products
    if (!Array.isArray(products)) return []
    const out: ImageCandidate[] = []
    for (const p of products as Record<string, unknown>[]) {
      const title = typeof p.title === 'string' ? p.title : undefined
      const srcs: string[] = []
      const images = Array.isArray(p.images) ? p.images : []
      for (const img of images.slice(0, 2) as { src?: unknown }[]) {
        if (typeof img?.src === 'string') srcs.push(img.src)
      }
      const single = (p.image as { src?: unknown } | undefined)?.src
      if (!srcs.length && typeof single === 'string') srcs.push(single)
      for (const src of srcs) {
        const resolved = resolve(src, origin)
        if (!resolved) continue
        const candidate: ImageCandidate = {
          page: url,
          source: 'shopify',
          url: resolved,
        }
        if (title) candidate.alt = title
        out.push(candidate)
      }
    }
    return out.slice(0, SHOPIFY_CAP)
  } catch {
    return []
  }
}

export async function deepScan(
  start: DeepStart,
  ctx: DeepContext,
): Promise<DeepResult> {
  const notes: string[] = []
  const html = start.html
  if (!html) {
    return {
      fetched: 0,
      images: [],
      notes: ['No page HTML to go deeper on.'],
      pages: [],
    }
  }
  const origin = new URL(start.url).origin
  let fetched = 0

  const shop = isShopify(html)
    ? shopifyImages(origin, ctx).then((r) => {
        if (r !== undefined) fetched++
        return r ?? []
      })
    : Promise.resolve([] as ImageCandidate[])

  const links = productLinks(html, start.url, ctx.hints)
  const texts: { text: string; url: string }[] = []
  const pages = Promise.all(
    links.map(async (link) => {
      const got = await minePage(link, ctx)
      if (got) fetched++
      if (got && !got.ok) notes.push(`${link}: ${got.error}`)
      if (got?.ok && got.text && got.url) {
        texts.push({ text: got.text, url: got.url })
      }
      return got?.images ?? []
    }),
  )

  const [shopped, linked] = await Promise.all([shop, pages])
  const root = extraImages(html, start.url).map((c) => ({
    ...c,
    page: start.url,
  }))
  const seen = new Set<string>()
  const images: ImageCandidate[] = []
  for (const c of [...shopped, ...linked.flat(), ...root]) {
    if (seen.has(c.url)) continue
    seen.add(c.url)
    images.push(c)
  }
  return { fetched, images, notes, pages: texts }
}

const ABOUT_PATH = /\/(?:about|about-us|our-story|story|who-we-are)\/?$/i
const ABOUT_TEXT = /^(?:about(?: us)?|our story|story|who we are)$/i

export function aboutLink(html: string, base: string): string | undefined {
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const raw = attr(m[1]!, 'href')
    const url = raw ? resolve(raw, base) : undefined
    if (!url || !sameHost(url, base)) continue
    const parsed = new URL(url)
    const label = m[2]!.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    const same = parsed.pathname === new URL(base).pathname
    if (same) continue
    if (ABOUT_PATH.test(parsed.pathname) || ABOUT_TEXT.test(label)) {
      parsed.hash = ''
      return parsed.href
    }
  }
  return undefined
}

export async function fetchAboutPage(
  html: string,
  base: string,
  budget: HostBudget,
): Promise<{ text: string; url: string } | undefined> {
  const link = aboutLink(html, base)
  if (!link || !budget.take(link)) return undefined
  const { facts, html: body } = await scrapePageRaw(link, {
    timeoutMs: ABOUT_TIMEOUT_MS,
  })
  if (!facts.ok || !body) return undefined
  const text = pageText(body)
  return text ? { text, url: facts.finalUrl } : undefined
}
