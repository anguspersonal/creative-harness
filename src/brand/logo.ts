import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Resvg } from '@resvg/resvg-js'
import { config } from '../config.ts'
import { falLimit } from '../fal.ts'
import { type HostBudget, aliases, normalise } from './polite.ts'
import { downloadImage, uploadBytes } from './rehost.ts'
import { resolve } from './scrape.ts'
import { commonsSearch } from './search.ts'

export type Logo = {
  hex?: string
  mono: boolean
  path?: string
  source: 'commons' | 'simple-icons' | 'site' | 'typeset'
  url?: string
}

export type LogoInput = {
  budget: HostBudget
  commonsApi?: string
  html?: string | undefined
  name: string
  outDir: string
  siteName?: string | undefined
  url?: string | undefined
}

export type LogoResult = {
  from?: string
  logo: Logo
  ms: number
  tried: string[]
  why: string
}

type Good = {
  hex: string
  mono: boolean
  ok: true
  png: Uint8Array<ArrayBuffer>
}
type Raster = Good | { ok: false; reason: string }
type Found = { from?: string; raster: Good; why: string }

export type SiteCandidate =
  | { kind: 'img'; url: string; why: string }
  | { kind: 'svg'; svg: string; why: string }

const WIDTH = 1024
const MIN_PNG_WIDTH = 256
const MIN_COVER = 0.01
const MAX_COVER = 0.9
const MAX_SITE_TRIES = 6
const SHAPES = /<(?:path|rect|circle|polygon|polyline|ellipse|line|text)\b/i

function attr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = tag.match(re)
  return m ? (m[1] ?? m[2]) : undefined
}

function hexOf(r: number, g: number, b: number): string {
  const part = (n: number) => n.toString(16).padStart(2, '0')
  return `#${part(r)}${part(g)}${part(b)}`
}

export function rasterise(svg: string): Raster {
  try {
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: WIDTH },
      font: { loadSystemFonts: true },
    })
    const image = resvg.render()
    const px = image.pixels
    const total = image.width * image.height
    const counts = new Map<number, number>()
    let opaque = 0
    let solid = 0
    for (let i = 0; i < px.length; i += 4) {
      const alpha = px[i + 3]!
      if (alpha >= 32) opaque++
      if (alpha < 200) continue
      solid++
      const key = (px[i]! << 16) | (px[i + 1]! << 8) | px[i + 2]!
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const cover = opaque / total
    if (cover < MIN_COVER) {
      return { ok: false, reason: `covers ${(cover * 100).toFixed(1)}%` }
    }
    if (cover > MAX_COVER) {
      return { ok: false, reason: `covers ${(cover * 100).toFixed(0)}%` }
    }
    let top = 0
    let topCount = 0
    for (const [key, n] of counts) {
      if (n > topCount) {
        top = key
        topCount = n
      }
    }
    const [tr, tg, tb] = [(top >> 16) & 255, (top >> 8) & 255, top & 255]
    let near = 0
    for (const [key, n] of counts) {
      const d =
        (((key >> 16) & 255) - tr) ** 2 +
        (((key >> 8) & 255) - tg) ** 2 +
        ((key & 255) - tb) ** 2
      if (d <= 40 * 40) near += n
    }
    return {
      hex: hexOf(tr, tg, tb),
      mono: solid > 0 && near / solid >= 0.97,
      ok: true,
      png: new Uint8Array(image.asPng()),
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `unrenderable: ${why.slice(0, 80)}` }
  }
}

function pngSize(
  bytes: Uint8Array,
): { height: number; width: number } | undefined {
  const sig = [0x89, 0x50, 0x4e, 0x47]
  if (bytes.length < 24 || !sig.every((b, i) => bytes[i] === b)) {
    return undefined
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset)
  return { height: view.getUint32(20), width: view.getUint32(16) }
}

function rasterisePng(bytes: Uint8Array): Raster {
  const size = pngSize(bytes)
  if (!size) return { ok: false, reason: 'not a PNG' }
  if (size.width < MIN_PNG_WIDTH) {
    return { ok: false, reason: `PNG only ${size.width} px wide` }
  }
  const b64 = Buffer.from(bytes).toString('base64')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" ` +
    `height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">` +
    `<image width="${size.width}" height="${size.height}" ` +
    `href="data:image/png;base64,${b64}"/></svg>`
  return rasterise(svg)
}

function withNamespace(svg: string): string {
  if (/<svg\b[^>]*\bxmlns\s*=/i.test(svg)) return svg
  return svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
}

function span(html: string, re: RegExp): [number, number][] {
  return [...html.matchAll(re)].map((m) => [m.index!, m.index! + m[0].length])
}

function isHomeHref(href: string | undefined, page: string): boolean {
  if (!href) return false
  const url = resolve(href, page)
  if (!url) return false
  const parsed = new URL(url)
  if (parsed.origin !== new URL(page).origin) return false
  return /^\/?(?:[a-z]{2}(?:[-_][a-z]{2})?\/?)?$/i.test(parsed.pathname)
}

function findLogoKeys(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(findLogoKeys)
  if (!node || typeof node !== 'object') return []
  const out: string[] = []
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'logo') {
      out.push(...findLogoKeys(value))
      continue
    }
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v === 'string') out.push(v)
      else if (v && typeof v === 'object') {
        const { contentUrl, url } = v as Record<string, unknown>
        if (typeof url === 'string') out.push(url)
        else if (typeof contentUrl === 'string') out.push(contentUrl)
      }
    }
  }
  return out
}

export function siteLogoCandidates(
  html: string,
  pageUrl: string,
  names: string[],
): SiteCandidate[] {
  const named = (text: string) => {
    if (/logo/i.test(text)) return true
    const flat = normalise(text)
    return names.some((n) => flat.includes(n))
  }
  const headers = span(html, /<header\b[\s\S]*?<\/header>/gi)
  const homes = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
    .filter((m) => isHomeHref(attr(m[1]!, 'href'), pageUrl))
    .map((m) => ({
      attrs: [
        attr(m[1]!, 'aria-label'),
        attr(m[1]!, 'title'),
        attr(m[1]!, 'class'),
        attr(m[1]!, 'id'),
      ].join(' '),
      end: m.index! + m[0].length,
      inner: m[2]!,
      start: m.index!,
    }))
  const inside = (at: number) =>
    headers.some(([s, e]) => at >= s && at < e) ||
    homes.some((h) => at >= h.start && at < h.end)
  const homeAttrs = (at: number) =>
    homes.find((h) => at >= h.start && at < h.end)?.attrs ?? ''

  const out: SiteCandidate[] = []

  for (const m of html.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)) {
    if (!inside(m.index!) || !SHAPES.test(m[0])) continue
    const tag = m[0].match(/<svg\b[^>]*>/i)![0]
    const title = m[0].match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? ''
    const text = [
      attr(tag, 'aria-label'),
      attr(tag, 'title'),
      attr(tag, 'class'),
      attr(tag, 'id'),
      title,
      homeAttrs(m.index!),
    ].join(' ')
    const alone = homes.some(
      (h) =>
        m.index! >= h.start &&
        m.index! < h.end &&
        h.inner.replace(/<svg\b[\s\S]*?<\/svg>/i, '').replace(/<[^>]*>/g, '')
          .trim() === '',
    )
    if (named(text) || alone) {
      out.push({ kind: 'svg', svg: withNamespace(m[0]), why: 'inline svg' })
    }
  }

  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    if (!inside(m.index!)) continue
    const src = attr(m[0], 'src') ?? attr(m[0], 'data-src')
    const url = src ? resolve(src, pageUrl) : undefined
    if (!url) continue
    const text = [
      attr(m[0], 'alt'),
      attr(m[0], 'title'),
      attr(m[0], 'class'),
      attr(m[0], 'id'),
      url.split('/').pop(),
      homeAttrs(m.index!),
    ].join(' ')
    if (named(text)) out.push({ kind: 'img', url, why: 'header image' })
  }

  const ld = /<script\b[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/gi
  for (const m of html.matchAll(ld)) {
    try {
      for (const raw of findLogoKeys(JSON.parse(m[1]!))) {
        const url = resolve(raw, pageUrl)
        if (url) out.push({ kind: 'img', url, why: 'JSON-LD logo' })
      }
    } catch {
      continue
    }
  }

  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/mask-icon/i.test(attr(tag, 'rel') ?? '')) continue
    const href = attr(tag, 'href')
    const url = href ? resolve(href, pageUrl) : undefined
    if (url) out.push({ kind: 'img', url, why: 'mask-icon' })
  }
  return out
}

function fromBytes(bytes: Uint8Array<ArrayBuffer>, type: string): Raster {
  const head = new TextDecoder().decode(bytes.subarray(0, 300))
  if (/svg/i.test(type) || /<svg\b/i.test(head)) {
    return rasterise(withNamespace(new TextDecoder().decode(bytes)))
  }
  return rasterisePng(bytes)
}

async function trySite(
  input: LogoInput,
  names: string[],
  tried: string[],
): Promise<Found | undefined> {
  if (!input.html || !input.url) return undefined
  const found = siteLogoCandidates(input.html, input.url, names)
  for (const c of found.slice(0, MAX_SITE_TRIES)) {
    if (c.kind === 'svg') {
      const raster = rasterise(c.svg)
      if (raster.ok) return { raster, why: c.why }
      tried.push(`site ${c.why}: ${raster.reason}`)
      continue
    }
    const got = await downloadImage(c.url)
    if (!got.ok) {
      tried.push(`site ${c.why}: ${got.error}`)
      continue
    }
    const raster = fromBytes(got.bytes, got.type)
    if (raster.ok) return { from: c.url, raster, why: c.why }
    tried.push(`site ${c.why}: ${raster.reason}`)
  }
  return undefined
}

type IconRecord = { hex: string; path: string; slug: string; title: string }

let iconIndex: Map<string, IconRecord> | undefined

function isIcon(v: unknown): v is IconRecord {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    typeof o.slug === 'string' &&
    typeof o.title === 'string' &&
    typeof o.hex === 'string' &&
    typeof o.path === 'string'
  )
}

async function icons(): Promise<Map<string, IconRecord>> {
  if (iconIndex) return iconIndex
  const mod = await import('simple-icons')
  const index = new Map<string, IconRecord>()
  for (const value of Object.values(mod)) {
    if (!isIcon(value)) continue
    index.set(normalise(value.slug), value)
    if (!index.has(normalise(value.title))) {
      index.set(normalise(value.title), value)
    }
  }
  iconIndex = index
  return index
}

async function trySimpleIcons(
  keys: string[],
  tried: string[],
): Promise<Found | undefined> {
  const index = await icons()
  for (const key of keys) {
    const icon = index.get(normalise(key))
    if (!icon) continue
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
      `<path fill="#${icon.hex}" d="${icon.path}"/></svg>`
    const raster = rasterise(svg)
    if (raster.ok) {
      return {
        raster: { ...raster, hex: `#${icon.hex.toLowerCase()}`, mono: true },
        why: `simple-icons "${icon.title}"`,
      }
    }
    tried.push(`simple-icons ${icon.slug}: ${raster.reason}`)
  }
  return undefined
}

async function tryCommons(
  input: LogoInput,
  names: string[],
  tried: string[],
): Promise<Found | undefined> {
  if (config.mock && !input.commonsApi) return undefined
  const opts: Parameters<typeof commonsSearch>[1] = {
    budget: input.budget,
    limit: 10,
    width: WIDTH,
  }
  if (input.commonsApi) opts.api = input.commonsApi
  const files = await commonsSearch(`${input.name} logo`, opts)
  const matching = files.filter((f) => {
    const flat = normalise(f.title)
    return names.some((n) => flat.includes(n))
  })
  const svgFirst = [
    ...matching.filter((f) => /svg/.test(f.mime)),
    ...matching.filter((f) => !/svg/.test(f.mime)),
  ]
  for (const file of svgFirst.slice(0, 3)) {
    const got = await downloadImage(file.thumbUrl)
    if (!got.ok) {
      tried.push(`commons ${file.title}: ${got.error}`)
      continue
    }
    const raster = rasterisePng(got.bytes)
    if (raster.ok) {
      return { from: file.url, raster, why: `Commons ${file.title}` }
    }
    tried.push(`commons ${file.title}: ${raster.reason}`)
  }
  return undefined
}

async function save(
  found: Found,
  source: Logo['source'],
  outDir: string,
): Promise<Logo> {
  await mkdir(outDir, { recursive: true })
  const path = join(outDir, 'logo.png')
  await writeFile(path, found.raster.png)
  const logo: Logo = {
    hex: found.raster.hex,
    mono: found.raster.mono,
    path,
    source,
  }
  if (!config.mock) {
    try {
      const bytes = found.raster.png
      logo.url = await falLimit(() => uploadBytes(bytes, 'image/png'))
    } catch {
      // Without a URL the logo still has its file.
    }
  }
  return logo
}

function hostLabel(url: string | undefined): string[] {
  if (!url) return []
  try {
    return [new URL(url).hostname.replace(/^www\./, '').split('.')[0]!]
  } catch {
    return []
  }
}

export async function findLogo(input: LogoInput): Promise<LogoResult> {
  const started = performance.now()
  const names = aliases(input.name, input.url, input.siteName)
  const tried: string[] = []
  const done = async (
    found: Found | undefined,
    source: Logo['source'],
  ): Promise<LogoResult | undefined> => {
    if (!found) return undefined
    const result: LogoResult = {
      logo: await save(found, source, input.outDir),
      ms: Math.round(performance.now() - started),
      tried,
      why: found.why,
    }
    if (found.from) result.from = found.from
    return result
  }

  const site = await done(await trySite(input, names, tried), 'site')
  if (site) return site
  const keys = [input.name, input.siteName ?? '', ...hostLabel(input.url)]
  const icon = await done(await trySimpleIcons(keys, tried), 'simple-icons')
  if (icon) return icon
  const commons = await done(await tryCommons(input, names, tried), 'commons')
  if (commons) return commons
  return {
    logo: { mono: true, source: 'typeset' },
    ms: Math.round(performance.now() - started),
    tried,
    why: 'no deterministic source found; the brand name is typeset later',
  }
}
