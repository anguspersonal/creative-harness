import { z } from 'zod'
import { completeJson } from '../llm.ts'
import type { Run } from '../trace.ts'
import type { Brief } from './brief.ts'
import type { Claim } from './kit.ts'

export type ClaimPage = { text: string; url: string }

export type ClaimsOut = {
  claims: Claim[]
  dropped: number
  error?: string
  reasons?: string[]
}

function dropReason(
  url: string,
  source: string | undefined,
  quote: string,
  words: number,
  seen: Set<string>,
): string | undefined {
  if (source === undefined) return `unknown source ${url.slice(0, 40)}`
  if (quote.length < MIN_QUOTE) return 'quote too short'
  if (!source.includes(quote)) return 'quote not in source'
  if (words === 0 || words > MAX_WORDS) return `text has ${words} words`
  if (seen.has(quote)) return 'duplicate quote'
  return undefined
}

const MAX_CLAIMS = 6
const MAX_WORDS = 8
const MIN_QUOTE = 8
const FIRST_PAGE_CHARS = 9_000
const OTHER_PAGE_CHARS = 4_000
const TOTAL_CHARS = 24_000
const KINDS = ['award', 'certification', 'heritage', 'number', 'other'] as const

const asKind = (value: string): Claim['kind'] =>
  KINDS.find((k) => k === value) ?? 'other'

const ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  copy: '©',
  gt: '>',
  hellip: '…',
  ldquo: '“',
  lsquo: '‘',
  lt: '<',
  mdash: '—',
  nbsp: ' ',
  ndash: '–',
  pound: '£',
  quot: '"',
  rdquo: '”',
  rsquo: '’',
}

export function normaliseText(text: string): string {
  return text
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function pageText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(Number(dec)),
    )
    .replace(/&([a-z]+);/gi, (whole, name: string) => {
      return ENTITIES[name.toLowerCase()] ?? whole
    })
    .replace(/\s+/g, ' ')
    .trim()
}

const RawSchema = z.object({
  claims: z.array(
    z.object({
      kind: z.string(),
      quote: z.string(),
      text: z.string(),
      url: z.string(),
    }),
  ),
})

function prompt(brief: Brief, pages: ClaimPage[]): string {
  let room = TOTAL_CHARS
  const shown = pages.map((p, i) => {
    const cap = Math.min(room, i === 0 ? FIRST_PAGE_CHARS : OTHER_PAGE_CHARS)
    room -= Math.max(0, cap)
    return `PAGE ${p.url}\n${p.text.slice(0, Math.max(0, cap))}`
  })
  return [
    'Find checkable factual claims that this brand makes about itself, ' +
      'to use in an advert. Use only the brief and the pages below.',
    '',
    'A claim is a statement a reader could check: an award or a vote, a ' +
      'certification, a founding date, or a count. Examples:',
    '- award: "Voted Britain\'s best oat milk by Which? in 2023"',
    '- certification: "Certified B Corp since 2021"',
    '- heritage: "Founded in 1994 in Leeds"',
    '- number: "Served in over 10,000 cafes" (a count of customers, ' +
      'users, sales, stores or years, never a product specification)',
    'Opinion alone is not a claim: "the best coffee" and "loved by ' +
      'everyone" are not claims. Features, specifications, weights, ' +
      'capacities, prices, integrations and where a product is sold are ' +
      'not claims either. Skip them. Never ' +
      'invent or reword facts. The text must not say more than the quote ' +
      'does: a name and job title alone, or a testimonial author, is ' +
      'not a claim. Use kind other only for a checkable fact that fits no ' +
      'other kind, such as a ranking or a user count.',
    '',
    'For each claim give:',
    `- kind: one of ${KINDS.join(', ')}`,
    '- quote: the exact sentence or phrase, copied character for ' +
      'character from the brief or a page',
    `- text: the claim as an advert could say it, ${MAX_WORDS} words ` +
      'at most',
    '- url: the PAGE url the quote came from, or the word brief',
    `Return at most ${MAX_CLAIMS} claims. Return an empty list if there ` +
      'are none.',
    '',
    `BRIEF\n${brief.raw}`,
    '',
    ...shown,
    '',
    'Schema: {"claims": [{"kind": string, "quote": string, ' +
      '"text": string, "url": string}]}',
  ].join('\n')
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function extractClaims(input: {
  brief: Brief
  pages: ClaimPage[]
  run?: Run
}): Promise<ClaimsOut> {
  const { brief, pages, run } = input
  try {
    const raw = await completeJson(
      {
        maxTokens: 1500,
        prompt: prompt(brief, pages),
        system:
          'You extract verifiable facts from brand copy. You quote ' +
          'exactly and never invent.',
        task: 'brand.claims',
        temperature: 0,
      },
      RawSchema,
      run,
    )
    const sources = new Map<string, string>([
      ['brief', normaliseText(brief.raw)],
    ])
    for (const p of pages) sources.set(p.url, normaliseText(p.text))

    const claims: Claim[] = []
    const seen = new Set<string>()
    let dropped = 0
    const reasons: string[] = []
    for (const c of raw.claims) {
      const quote = normaliseText(c.quote)
      const source = sources.get(c.url)
      const words = c.text.trim().split(/\s+/).filter(Boolean).length
      const why = dropReason(c.url, source, quote, words, seen)
      if (why || claims.length >= MAX_CLAIMS) {
        dropped++
        reasons.push(`${why ?? 'over the limit'}: ${c.text.slice(0, 60)}`)
        continue
      }
      seen.add(quote)
      claims.push({
        kind: asKind(c.kind),
        quote: c.quote.trim(),
        text: c.text.trim(),
        url: c.url,
      })
    }
    return { claims, dropped, reasons }
  } catch (err) {
    return { claims: [], dropped: 0, error: describe(err).slice(0, 200) }
  }
}
