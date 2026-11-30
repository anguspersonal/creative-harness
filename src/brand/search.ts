import { z } from 'zod'
import { config } from '../config.ts'
import { callFal } from '../fal.ts'
import { callGoogleLlm } from '../google.ts'
import { BRAND_LLM, LLM } from '../models.ts'
import type { Run } from '../trace.ts'
import { extractJson } from '../util/json.ts'
import { minePage } from './deep.ts'
import { type HostBudget, normalise } from './polite.ts'
import type { ImageCandidate } from './scrape.ts'

export const COMMONS_API = 'https://commons.wikimedia.org/w/api.php'
const SEARCH_TIMEOUT_MS = 60_000
const MAX_PAGES = 5
const COMMONS_TIMEOUT_MS = 8_000
const NOT_A_PRODUCT = /logo|icon|flag|map|stadium|store|shop front|crowd/i

export type CommonsFile = {
  height?: number
  mime: string
  thumbUrl: string
  title: string
  url: string
  width?: number
}

type CommonsOpts = {
  api?: string
  budget: HostBudget
  limit?: number
  width: number
}

export async function commonsSearch(
  query: string,
  opts: CommonsOpts,
): Promise<CommonsFile[]> {
  const api = opts.api ?? COMMONS_API
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrlimit: String(opts.limit ?? 10),
    gsrnamespace: '6',
    gsrsearch: query,
    iiprop: 'url|mime|size',
    iiurlwidth: String(opts.width),
    prop: 'imageinfo',
  })
  const url = `${api}${api.includes('?') ? '&' : '?'}${params}`
  if (!opts.budget.take(url)) return []
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(COMMONS_TIMEOUT_MS),
    })
    if (!res.ok) return []
    const body = (await res.json()) as {
      query?: { pages?: Record<string, Record<string, any>> }
    }
    const pages = Object.values(body.query?.pages ?? {})
    pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    const out: CommonsFile[] = []
    for (const page of pages) {
      const info = page.imageinfo?.[0]
      const thumbUrl = info?.thumburl ?? info?.url
      if (typeof page.title !== 'string' || typeof thumbUrl !== 'string') {
        continue
      }
      const file: CommonsFile = {
        mime: String(info?.mime ?? ''),
        thumbUrl,
        title: page.title,
        url: String(info?.url ?? thumbUrl),
      }
      if (typeof info?.width === 'number') file.width = info.width
      if (typeof info?.height === 'number') file.height = info.height
      out.push(file)
    }
    return out
  } catch {
    return []
  }
}

export async function commonsProducts(input: {
  aliases: string[]
  api?: string
  budget: HostBudget
  name: string
  namedProduct: string | null
}): Promise<ImageCandidate[]> {
  const query = `${input.name} ${input.namedProduct ?? ''}`.trim()
  const opts: CommonsOpts = { budget: input.budget, limit: 12, width: 1600 }
  if (input.api) opts.api = input.api
  const files = await commonsSearch(query, opts)
  const out: ImageCandidate[] = []
  for (const file of files) {
    if (!/^image\/(?:jpeg|png|webp)$/.test(file.mime)) continue
    if (NOT_A_PRODUCT.test(file.title)) continue
    const flat = normalise(file.title)
    if (!input.aliases.some((a) => flat.includes(a))) continue
    out.push({ alt: file.title, source: 'commons', url: file.thumbUrl })
  }
  return out
}

const PagesSchema = z.object({
  pages: z.array(z.object({ url: z.string(), why: z.string().optional() })),
})

export type WebHit = { url: string; why: string }

function searchPrompt(input: {
  description: string
  name: string
  namedProduct: string | null
  wantsNewProduct: boolean
}): string {
  const product = input.namedProduct
    ? `The product in question is: ${input.namedProduct}.`
    : 'No single product is named, so the brand’s flagship product counts.'
  return [
    `Brand: ${input.name}`,
    `Brief: ${input.description}`,
    product,
    input.wantsNewProduct
      ? 'The brief is about a new product that may not exist yet, so any ' +
        'current product from the same brand is a fair style reference.'
      : '',
    '',
    `Search the web. Return up to ${MAX_PAGES} page URLs that show ` +
      'official studio photographs of this brand’s product on its ' +
      'own, on a plain background: product detail pages and press ' +
      '"official images" pages, not pages full of people or events. ' +
      'Prefer the brand’s own regional pages and newsroom or press ' +
      'pages. ' +
      'Skip shops that resell it, social media, video sites and ' +
      'search result pages. Return only URLs you actually found.',
    '',
    'Schema: {"pages": [{"url": string, "why": string}]}',
  ]
    .filter((l, i, all) => l !== '' || all[i - 1] !== '')
    .join('\n')
}

type SearchInput = Parameters<typeof searchPrompt>[0]
type SearchOut = { hits: WebHit[]; note?: string }

export async function askWeb(
  input: SearchInput,
  run?: Run,
): Promise<SearchOut> {
  if (config.mock) return { hits: [], note: 'web search skipped in mock mode' }
  const first = await askModel(input, BRAND_LLM.searchModel, false, run)
  if (first.hits.length) return first
  const second = await askModel(
    input,
    BRAND_LLM.searchFallbackModel,
    true,
    run,
  )
  return second.hits.length ? second : { ...second, note: first.note }
}

async function askModel(
  input: SearchInput,
  model: string,
  enableSearchTool: boolean,
  run?: Run,
): Promise<SearchOut> {
  try {
    let text: string | undefined
    if (config.provider === 'google') {
      const g = await callGoogleLlm({
        enableWebSearch: enableSearchTool,
        maxTokens: 1500,
        model,
        prompt: searchPrompt(input),
        system:
          'You find official brand photo pages on the web. You never ' +
          'invent URLs. Reply with JSON only.',
        task: 'brand.search',
        temperature: 0.2,
        timeoutMs: SEARCH_TIMEOUT_MS,
      })
      run?.addSpend(g.usd)
      text = g.text
    } else {
      const res = await callFal(
        LLM.textEndpoint,
        {
          enable_web_search: enableSearchTool,
          max_tokens: 1500,
          model,
          prompt: searchPrompt(input),
          system_prompt:
            'You find official brand photo pages on the web. You never ' +
            'invent URLs. Reply with JSON only.',
          temperature: 0.2,
        },
        { timeoutMs: SEARCH_TIMEOUT_MS },
      )
      const usd = Number(res.data?.usage?.cost ?? 0)
      run?.addSpend(Number.isFinite(usd) ? usd : 0)
      text = res.data?.output
    }
    if (typeof text !== 'string') return { hits: [], note: 'no search output' }
    const parsed = PagesSchema.parse(extractJson(text))
    const seen = new Set<string>()
    const hits: WebHit[] = []
    for (const p of parsed.pages) {
      let url: URL
      try {
        url = new URL(p.url)
      } catch {
        continue
      }
      if (!/^https?:$/.test(url.protocol) || seen.has(url.href)) continue
      seen.add(url.href)
      hits.push({ url: url.href, why: p.why ?? '' })
    }
    return { hits: hits.slice(0, MAX_PAGES) }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    return { hits: [], note: `web search failed: ${why.slice(0, 160)}` }
  }
}

export async function webPhotoCandidates(
  hits: WebHit[],
  budget: HostBudget,
): Promise<{ images: ImageCandidate[]; notes: string[] }> {
  const notes: string[] = []
  const pages = await Promise.all(
    hits.map(async (hit) => {
      const got = await minePage(hit.url, { budget, perPage: 8 })
      if (got && !got.ok) notes.push(`${hit.url}: ${got.error}`)
      return got?.images ?? []
    }),
  )
  const images: ImageCandidate[] = []
  const longest = Math.max(0, ...pages.map((p) => p.length))
  for (let i = 0; i < longest; i++) {
    for (const page of pages) {
      if (page[i]) images.push(page[i]!)
    }
  }
  return { images, notes }
}
