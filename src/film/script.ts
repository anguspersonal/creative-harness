import { z } from 'zod'

import { completeJson } from '../llm.ts'
import { GATE_LLM } from '../models.ts'
import type { Run } from '../trace.ts'
import { SCRIPT_SYSTEM, scriptPrompt } from './script-prompts.ts'

export type ScriptShot = {
  action: string
  durationS: number
  id: string
  line?: string
  super?: string
  why: string
}
export type Claim = { kind?: string; quote: string; text: string; url: string }
export type ScriptInput = {
  brand: {
    claims?: Claim[]
    description: string
    mustNotInvent: string[]
    name: string
    tone: string
  }
  briefText: string
  conceit: string | null
  endLine: string
  shots: ScriptShot[]
}
export type LineKind = 'end' | 'line' | 'super'
export type LineTicket = {
  adds: string
  decision: 'CUT' | 'KEEP' | 'REWRITE'
  kind: LineKind
  note?: string
  reasons: string[]
  ref: string
  source?: { quote: string; url: string }
  text: string
}
export type ScriptVerdict = {
  defects: string[]
  tickets: LineTicket[]
  verdict: 'REJECTED' | 'SIGN-OFF'
  wholeRead: string
}

export const LineAnswerSchema = z.object({
  adds: z.string().default(''),
  claim: z.string().nullable().default(null),
  claimForbidden: z.string().nullable().default(null),
  claimInBrief: z.boolean().default(true),
  claimIndex: z.number().int().nullable().default(null),
  conceitQuote: z.string().default(''),
  intended: z.boolean().default(false),
  inVoice: z.boolean(),
  key: z.string(),
  misread: z.string().default(''),
  misreadKind: z
    .enum(['crime', 'death', 'illness', 'injury', 'insult', 'none', 'sex'])
    .catch('none'),
  showsAlready: z.boolean(),
})
export const ScriptAnswersSchema = z.object({
  endEarned: z.boolean(),
  flows: z.boolean(),
  lines: z.array(LineAnswerSchema),
  wholeRead: z.string(),
})
export type LineAnswer = z.infer<typeof LineAnswerSchema>
export type ScriptAnswers = z.infer<typeof ScriptAnswersSchema>

export const FILLER = [
  'artisanal',
  'best-kept secret',
  'crafted',
  'curated',
  'cutting-edge',
  'daily ritual',
  'discover the',
  'effortless',
  'elevate',
  'embrace',
  'experience the',
  'fuel your',
  'game changer',
  'game-changer',
  'game-changing',
  'goodness',
  'indulge',
  'innovative',
  'introducing',
  'irresistible',
  'level up',
  'like never before',
  'like no other',
  'made with love',
  'meet the',
  'more than just',
  'morning ritual',
  'next level',
  'next-level',
  'perfect blend',
  'premium',
  'redefine',
  'reimagine',
  'revolutionary',
  'revolutionise',
  'say hello to',
  'seamless',
  'taste the difference',
  'transform',
  'treat yourself',
  'ultimate',
  'unforgettable',
  'unleash',
  'unlock',
  'unparalleled',
  'world-class',
  'you deserve',
  'your new favourite',
]

export const MAX_WORDS_PER_SECOND = 3
export const WORD_CAP: Record<LineKind, number> = { end: 6, line: 12, super: 5 }

const AWARD_WORDS = [
  'awards?',
  'award-winning',
  'champions?',
  'medals?',
  'no\\.? ?1',
  'number one',
  'prizes?',
  'voted',
  'winners?',
  'winning',
]
const HEALTH_WORDS = [
  'calcium',
  'calories',
  'good for you',
  'gut',
  'health',
  'healthier',
  'healthy',
  'immune',
  'low[- ]fat',
  'nutritious',
  'protein',
  'sugar[- ]free',
  'vitamins?',
]
const PRICE_WORDS = [
  '\\d+% off',
  'cheap',
  'cheaper',
  'half-price',
  'only \\d',
  'pence',
  'price[sd]?',
]

const wordsRe = (words: string[], extra = '') =>
  new RegExp(`\\b(?:${words.join('|')})\\b${extra}`, 'i')

const TOPICS: [RegExp, RegExp][] = [
  [/award|prize/i, wordsRe(AWARD_WORDS, '|#1')],
  [/health/i, wordsRe(HEALTH_WORDS)],
  [/price|cost/i, wordsRe(PRICE_WORDS, '|[£$€]')],
]

const STRONG_CLAIM = new RegExp(
  [
    '\\b(?:awards?|award-winning|voted|winners?|certified|certification',
    'accredited|official|no\\.? ?1|number one|first|only|most|best',
    '[a-z]{3,}est|(?:19|20)\\d\\d|since|\\d[\\d,.]*)\\b|#1',
  ].join('|'),
  'i',
)

const STOP = new Set([
  'and',
  'are',
  'for',
  'from',
  'has',
  'its',
  'our',
  'that',
  'the',
  'this',
  'was',
  'with',
  'you',
  'your',
])

function contentWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/['’]s\b/g, '')
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3 && !STOP.has(w))
      .map((w) => w.replace(/s$/, '')),
  )
}

export const MIN_SHARED_WORDS = 2
export const MIN_SHARED_SHARE = 0.5

export function claimOverlap(text: string, claim: Claim): boolean {
  const line = contentWords(text)
  const source = contentWords(`${claim.text} ${claim.quote}`)
  const shared = [...line].filter((w) => source.has(w)).length
  const need = Math.min(MIN_SHARED_WORDS, line.size)
  return (
    line.size > 0 &&
    shared >= need &&
    shared / line.size >= MIN_SHARED_SHARE
  )
}

const escape =(s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function fillerIn(text: string): string[] {
  return FILLER.filter((f) =>
    new RegExp(`\\b${escape(f)}(?:s|d|ed|es|ing)?\\b`, 'i').test(text),
  )
}

export function wordCount(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
}

function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function forbiddenIn(text: string, terms: string[]): string[] {
  return terms.filter((term) => {
    const topic = TOPICS.find(([t]) => t.test(term))
    if (topic) return topic[1].test(text)
    const stems = term
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 4)
      .map((w) => w.replace(/s$/, ''))
    return stems.some((s) => new RegExp(`\\b${escape(s)}`, 'i').test(text))
  })
}

type Item = {
  action: string
  durationS?: number
  key: string
  kind: LineKind
  ref: string
  text: string
}

export function itemsOf(input: ScriptInput): Item[] {
  const items: Item[] = []
  for (const s of input.shots) {
    for (const kind of ['line', 'super'] as const) {
      const text = s[kind]?.trim()
      if (!text) continue
      items.push({
        action: s.action,
        durationS: s.durationS,
        key: `${s.id}/${kind}`,
        kind,
        ref: s.id,
        text,
      })
    }
  }
  items.push({
    action: 'the end card, after the last shot',
    key: 'end/end',
    kind: 'end',
    ref: 'end',
    text: input.endLine.trim(),
  })
  return items
}

type Fired = { cut: boolean; note: string; reason: string }

const SILENT = 'Say something the picture cannot, or let the shot play silent.'
const END_EMPTY = 'Give the end line something the film has not said yet.'

function forbiddenTopics(
  item: Item,
  a: LineAnswer,
  terms: string[],
): string[] {
  const named =
    a.claimForbidden && terms.includes(a.claimForbidden)
      ? [a.claimForbidden]
      : []
  return [...new Set([...forbiddenIn(item.text, terms), ...named])]
}

function sourceFor(
  item: Item,
  a: LineAnswer,
  claims: Claim[],
): Claim | undefined {
  if (a.claimIndex === null) return undefined
  const claim = claims[a.claimIndex - 1]
  if (!claim || !claimOverlap(item.text, claim)) return undefined
  return claim
}

function intendedPun(a: LineAnswer, conceit: string | null): boolean {
  const quote = normalise(a.conceitQuote)
  if (!a.intended || !conceit || !quote) return false
  return normalise(conceit).includes(quote)
}

function rulesFor(
  item: Item,
  a: LineAnswer | undefined,
  input: ScriptInput,
): Fired[] {
  if (!a) {
    return [
      {
        cut: false,
        note: 'Make it short, specific and in the brand voice.',
        reason: 'the check returned no answer for this line',
      },
    ]
  }
  const fired: Fired[] = []
  const cut = item.kind !== 'end'
  const empty = cut ? SILENT : END_EMPTY
  if (a.showsAlready) {
    fired.push({
      cut,
      note: empty,
      reason: 'it says what the picture already shows',
    })
  } else if (!a.adds.trim()) {
    fired.push({
      cut,
      note: empty,
      reason: 'it adds nothing the picture does not already give',
    })
  }
  const filler = fillerIn(item.text)
  if (filler.length) {
    const words = filler.map((f) => `"${f}"`).join(', ')
    fired.push({
      cut: false,
      note: `Drop ${words}; say one specific thing in the brand's own words.`,
      reason: `advert filler: ${words}`,
    })
  }
  const n = wordCount(item.text)
  const cap = WORD_CAP[item.kind]
  const budget = item.durationS
    ? Math.min(cap, Math.floor(item.durationS * MAX_WORDS_PER_SECOND))
    : cap
  if (n > budget) {
    fired.push({
      cut: false,
      note: `Use ${budget} words or fewer.`,
      reason: item.durationS
        ? `${n} words in ${item.durationS} s is too many to take in`
        : `${n} words is over the ${cap}-word cap`,
    })
  }
  const source = sourceFor(item, a, input.brand.claims ?? [])
  const forbidden = source
    ? []
    : forbiddenTopics(item, a, input.brand.mustNotInvent)
  const asserts = a.claim !== null && STRONG_CLAIM.test(item.text)
  const unsourced = !source && (a.claimIndex !== null || asserts)
  if (unsourced) {
    fired.push({
      cut: false,
      note: 'Use a sourced claim word for word, or drop the claim.',
      reason: 'claim has no source',
    })
  }
  if (forbidden.length) {
    const topics = forbidden.map((f) => `"${f}"`).join(', ')
    fired.push({
      cut: false,
      note: `Drop the claim; the brand must not invent ${topics}.`,
      reason: `it claims ${topics}, which the brand must not invent`,
    })
  } else if (a.claim && !a.claimInBrief && !source && !unsourced) {
    fired.push({
      cut: false,
      note: `Drop "${a.claim}" or say only what the brief states.`,
      reason: `the brief does not support the claim "${a.claim}"`,
    })
  }
  if (a.misreadKind !== 'none' && !intendedPun(a, input.conceit)) {
    fired.push({
      cut: false,
      note: 'Reword it so it cannot be heard that way.',
      reason: `can be misread: ${a.misread || a.misreadKind}`,
    })
  }
  if (!a.inVoice) {
    fired.push({
      cut: false,
      note: `Rewrite it in the brand's tone: ${input.brand.tone}.`,
      reason: 'it does not sound like the brand',
    })
  }
  return fired
}

function decide(item: Item, fired: Fired[], adds: string): LineTicket {
  const ticket: LineTicket = {
    adds,
    decision: 'KEEP',
    kind: item.kind,
    reasons: fired.map((f) => f.reason),
    ref: item.ref,
    text: item.text,
  }
  if (!fired.length) return ticket
  const cut = fired.some((f) => f.cut)
  ticket.decision = cut ? 'CUT' : 'REWRITE'
  ticket.note = cut
    ? 'Cut it; the shot plays silent.'
    : [...new Set(fired.map((f) => f.note))].join(' ')
  return ticket
}

export function decideScript(
  input: ScriptInput,
  answers: ScriptAnswers,
): ScriptVerdict {
  const byKey = new Map(answers.lines.map((a) => [a.key, a]))
  const items = itemsOf(input)
  const seen = new Map<string, string>()
  const end = items.at(-1)
  if (end) seen.set(normalise(end.text), 'the end line')

  const tickets = items.map((item) => {
    const a = byKey.get(item.key)
    const fired = rulesFor(item, a, input)
    if (item.kind === 'end') {
      if (!answers.endEarned) {
        fired.push({
          cut: false,
          note: 'Make the end line answer what the shots set up.',
          reason: 'the film does not set up the end line',
        })
      }
    } else {
      const norm = normalise(item.text)
      const first = seen.get(norm)
      if (first) {
        fired.push({
          cut: true,
          note: 'Cut it; say it once.',
          reason: `it repeats ${first}`,
        })
      } else {
        seen.set(norm, `the ${item.kind} on ${item.ref}`)
      }
    }
    const ticket = decide(item, fired, a?.adds ?? '')
    const source = a && sourceFor(item, a, input.brand.claims ?? [])
    if (source) ticket.source = { quote: source.quote, url: source.url }
    return ticket
  })
  const claims = input.brand.claims ?? []
  const unused = claims.length > 0 && !tickets.some((t) => t.source)
  const wholeRead = unused
    ? `${answers.wholeRead} (a true claim is unused: "${claims[0]?.text}")`
    : answers.wholeRead

  const defects = tickets
    .filter((t) => t.decision !== 'KEEP')
    .map(
      (t) =>
        `${t.ref} ${t.kind} "${t.text}": ${t.decision}, ` +
        t.reasons.join('; '),
    )
  if (!answers.flows) {
    defects.push(
      'The lines do not read as one thought. Eyes shut, a listener gets: ' +
        `"${answers.wholeRead}"`,
    )
  }
  return {
    defects,
    tickets,
    verdict: defects.length ? 'REJECTED' : 'SIGN-OFF',
    wholeRead,
  }
}

export function rewriteNote(
  tickets: LineTicket[],
  claims: Claim[] = [],
): string {
  const failing = tickets.filter((t) => t.decision !== 'KEEP')
  if (!failing.length) return ''
  const rows = failing.map((t) =>
    `- ${t.ref} ${t.kind} "${t.text}": ${t.decision}. ` +
    `${t.reasons.join('; ')}. ${t.note ?? ''}`.trim(),
  )
  return [
    'Fix only these lines. Keep every other line as it is.',
    'A shot with no words is allowed.',
    ...rows,
    ...(claims.length
      ? [
          'True claims you may use, word for word:',
          ...claims.map((c, i) => `${i + 1}. "${c.text}"`),
        ]
      : []),
  ].join('\n')
}

function scriptDoc(input: ScriptInput): string {
  const items = itemsOf(input).map((i) => ({
    key: i.key,
    action: i.action,
    ...(i.durationS ? { durationS: i.durationS } : {}),
    text: i.text,
  }))
  const shots = input.shots.map((s) => ({
    action: s.action,
    id: s.id,
    why: s.why,
  }))
  const { claims = [], ...brand } = input.brand
  return JSON.stringify(
    {
      brand,
      claims: claims.map((c, i) => ({ n: i + 1, text: c.text })),
      briefText: input.briefText,
      conceit: input.conceit ?? 'none',
      items,
      shots,
    },
    null,
    2,
  )
}

export async function checkScript(
  input: ScriptInput,
  run?: Run,
): Promise<ScriptVerdict> {
  const model = GATE_LLM.textModel
  const answers = await completeJson(
    {
      maxTokens: 6000,
      model,
      prompt: scriptPrompt(scriptDoc(input)),
      // The router refuses this family without reasoning switched on.
      ...(/gemini-3/.test(model) ? { reasoning: true } : {}),
      system: SCRIPT_SYSTEM,
      task: 'script.check',
      temperature: 0,
      timeoutMs: 240_000,
    },
    ScriptAnswersSchema,
    run,
  )
  const v = decideScript(input, answers)
  run?.emit('critique', `script check: ${v.verdict}`, v)
  return v
}
