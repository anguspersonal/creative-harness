import { z } from 'zod'

import type { BrandKit } from '../brand/kit.ts'
import { config } from '../config.ts'
import { completeJson } from '../llm.ts'
import type { Run } from '../trace.ts'
import {
  CALLSHEET_SYSTEM,
  callSheetPrompt,
  type KitFacts,
  LEAD_ORDERS,
  PRODUCT_ORDERS,
  RISK_ORDERS,
  TEMPO_ORDERS,
} from './callsheet-prompts.ts'
import { timeBox } from './steps.ts'

export type Lead = 'performance' | 'product' | 'sound' | 'type'
export type ProductPolicy =
  'absent' | 'designed' | 'real-photo' | 'type' | 'worn-unbranded'
export type Risk =
  | 'dense-legends'
  | 'garment-logos'
  | 'hands'
  | 'likeness'
  | 'liquids'
  | 'screens'
export type Sells =
  'consumable' | 'object' | 'service' | 'software' | 'wearable'
export type Tempo = 'build' | 'cut-to-beat' | 'slow'
export type Words = 'narrator' | 'none' | 'supers'
export type Source = 'fallback' | 'mock' | 'model'

export type CallSheet = {
  action: string
  audience: string
  lead: Lead
  notes: string[]
  product: ProductPolicy
  proof: string
  proposition: string
  risks: Risk[]
  signOff: string | null
  sonicIdea: string
  source: Source
  subject: string
  tempo: Tempo
  words: Words
}

export type SheetFacts = {
  briefText: string
  kit: KitFacts
  transcript?: string[]
}

const RISKS: readonly Risk[] = [
  'dense-legends',
  'garment-logos',
  'hands',
  'likeness',
  'liquids',
  'screens',
]

function isRisk(value: unknown): value is Risk {
  return RISKS.some((risk) => risk === value)
}

export const CallSheetAnswersSchema = z.object({
  action: z.string().default(''),
  asksForNewProduct: z.boolean(),
  audience: z.string().min(1),
  makesSound: z.boolean(),
  namesOneProduct: z.boolean(),
  proof: z.string().min(1),
  proposition: z.string().min(1),
  risks: z
    .unknown()
    .transform((v): Risk[] => (Array.isArray(v) ? v.filter(isRisk) : [])),
  sells: z.enum(['consumable', 'object', 'service', 'software', 'wearable']),
  signOff: z
    .unknown()
    .transform((v): string | null =>
      typeof v === 'string' && v.trim() !== '' ? v : null,
    ),
  sonicIdea: z.string().default(''),
  subject: z.string().min(1),
  tempo: z.enum(['build', 'cut-to-beat', 'slow']).catch('build'),
  words: z.enum(['narrator', 'none', 'supers']).catch('supers'),
})
export type CallSheetAnswers = z.output<typeof CallSheetAnswersSchema>

export const TEMPO_SHOTS = {
  build: 4,
  'cut-to-beat': 5,
  slow: 3,
} satisfies Record<Tempo, number>

const PLANNER_BOX_MS = 45_000
const PLANNER_CALL_MS = 40_000

const MOCK_ANSWERS: CallSheetAnswers = {
  action: 'Try it',
  asksForNewProduct: false,
  audience: 'A person in a hurry',
  makesSound: false,
  namesOneProduct: true,
  proof: 'The thing being used.',
  proposition: 'It does the one thing well.',
  risks: [],
  sells: 'object',
  signOff: null,
  sonicIdea: 'Room tone and one clear sound',
  subject: 'Mock subject',
  tempo: 'build',
  words: 'supers',
}

function hasRealPhoto(kit: KitFacts): boolean {
  return (
    kit.productRefs.length > 0 &&
    kit.productSource !== 'designed' &&
    kit.productSource !== 'none'
  )
}

function policyFor(a: CallSheetAnswers, kit: KitFacts): ProductPolicy {
  if (a.sells === 'software' || a.sells === 'service') return 'type'
  if (a.asksForNewProduct) return 'designed'
  if (hasRealPhoto(kit)) return 'real-photo'
  if (a.sells === 'wearable') return 'worn-unbranded'
  return 'absent'
}

function leadFor(a: CallSheetAnswers, product: ProductPolicy): Lead {
  if (product === 'type') return 'type'
  if (a.makesSound) return 'sound'
  const worn = product === 'absent' || product === 'worn-unbranded'
  if (worn || a.sells === 'wearable') return 'performance'
  return 'product'
}

function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function decideCallSheet(
  answers: CallSheetAnswers,
  facts: SheetFacts,
  source: Source = 'model',
): CallSheet {
  const { briefText, kit } = facts
  const notes: string[] = []
  const product = policyFor(answers, kit)
  const lead = leadFor(answers, product)

  let words = answers.words
  if (facts.transcript?.some((line) => line.trim())) {
    words = 'narrator'
    notes.push('Supplied words are spoken.')
  } else if (lead === 'sound' && answers.words === 'narrator') {
    words = 'supers'
    notes.push("Sound leads: a narrator would cover the product's own sound.")
  }

  const line = (answers.signOff ?? '').trim()
  const evidence = plain(
    [briefText, kit.description, kit.productDescription, ...kit.notes].join(
      ' ',
    ),
  )
  const wanted = plain(line)
  const signOff = wanted && evidence.includes(wanted) ? line : null
  if (line && !signOff) {
    notes.push(`Sign-off "${line}" is not in the brief or the kit; dropped.`)
  }

  if (kit.productSource === 'designed' && product !== 'designed') {
    notes.push(
      'The kit holds an invented product; it is not shown for a real brand.',
    )
  }

  const risks = new Set<Risk>(answers.risks)
  if (product === 'worn-unbranded' || answers.sells === 'wearable') {
    risks.add('garment-logos')
  }
  if (product === 'type') {
    risks.add('screens')
    risks.delete('dense-legends')
  }

  return {
    action: answers.action.trim(),
    audience: answers.audience.trim(),
    lead,
    notes,
    product,
    proof: answers.proof.trim(),
    proposition: answers.proposition.trim(),
    risks: [...risks].sort(),
    signOff,
    sonicIdea: answers.sonicIdea.trim(),
    source,
    subject: answers.subject.trim() || kit.name,
    tempo: answers.tempo,
    words,
  }
}

export function allowsProduct(
  sheet: CallSheet,
  kit: Pick<BrandKit, 'productRefs'>,
): boolean {
  const shown = sheet.product === 'real-photo' || sheet.product === 'designed'
  return shown && kit.productRefs.length > 0
}

export function kitFor(sheet: CallSheet, kit: BrandKit): BrandKit {
  if (allowsProduct(sheet, kit)) return { ...kit, isPhysical: true }
  return { ...kit, productRefs: [] }
}

export function callSheetDigest(sheet: CallSheet): string {
  const lines = ['CALL SHEET (binding on every department):']
  const add = (label: string, value: string) => {
    if (value.trim()) lines.push(`${label}: ${value}`)
  }
  add('SUBJECT', sheet.subject)
  add('AUDIENCE', sheet.audience)
  add('PROPOSITION', sheet.proposition)
  add('PROOF TO SHOW', sheet.proof)
  add('ACTION', sheet.action)
  lines.push(`LEAD: ${sheet.lead}. ${LEAD_ORDERS[sheet.lead]}`)
  lines.push(`PRODUCT: ${sheet.product}. ${PRODUCT_ORDERS[sheet.product]}`)
  lines.push(`WORDS: ${sheet.words}.`)
  add('SONIC IDEA', sheet.sonicIdea)
  lines.push(`TEMPO: ${sheet.tempo}. ${TEMPO_ORDERS[sheet.tempo]}`)
  lines.push(
    sheet.signOff
      ? `SIGN-OFF: "${sheet.signOff}"`
      : "SIGN-OFF: none on record. Write no line as the brand's own.",
  )
  if (sheet.risks.length) {
    lines.push('RISKS:')
    for (const risk of sheet.risks) {
      lines.push(`- ${risk}: ${RISK_ORDERS[risk]}`)
    }
  }
  return lines.join('\n')
}

export function fallbackAnswers(facts: SheetFacts): CallSheetAnswers {
  return {
    action: '',
    asksForNewProduct: false,
    audience: '',
    makesSound: false,
    namesOneProduct: false,
    proof: '',
    proposition: '',
    risks: [],
    sells: facts.kit.isPhysical ? 'object' : 'software',
    signOff: null,
    sonicIdea: '',
    subject: facts.kit.name,
    tempo: 'build',
    words: 'supers',
  }
}

export async function askCallSheet(
  input: { briefText: string },
  run?: Run,
): Promise<CallSheetAnswers> {
  if (config.mock) return MOCK_ANSWERS
  return completeJson(
    {
      maxTokens: 1500,
      prompt: callSheetPrompt(input.briefText),
      system: CALLSHEET_SYSTEM,
      task: 'film.callsheet',
      temperature: 0,
      timeoutMs: PLANNER_CALL_MS,
    },
    CallSheetAnswersSchema,
    run,
  )
}

export type Ask = typeof askCallSheet

export function startCallSheet(
  briefText: string,
  run?: Run,
  ask: Ask = askCallSheet,
): (facts: { kit: BrandKit; transcript?: string[] }) => Promise<CallSheet> {
  const pending = timeBox(PLANNER_BOX_MS, () => ask({ briefText }, run))
  let settled: Promise<CallSheet> | undefined
  return (later) => {
    settled ??= (async () => {
      const boxed = await pending
      const facts: SheetFacts = {
        briefText,
        kit: later.kit,
        transcript: later.transcript,
      }
      let sheet: CallSheet
      if (boxed.ok) {
        const source = config.mock && ask === askCallSheet ? 'mock' : 'model'
        sheet = decideCallSheet(boxed.value, facts, source)
      } else {
        sheet = decideCallSheet(fallbackAnswers(facts), facts, 'fallback')
        sheet.notes.push(`Planner unavailable: ${boxed.why}`)
      }
      run?.emit(
        'brief',
        `call sheet: lead ${sheet.lead}, product ${sheet.product}, ` +
          `words ${sheet.words}`,
        sheet,
      )
      return sheet
    })()
    return settled
  }
}

export async function writeCallSheet(
  input: { briefText: string; kit: BrandKit; transcript?: string[] },
  run?: Run,
  ask: Ask = askCallSheet,
): Promise<CallSheet> {
  return startCallSheet(input.briefText, run, ask)({
    kit: input.kit,
    transcript: input.transcript,
  })
}
