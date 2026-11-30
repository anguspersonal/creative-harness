import { z } from 'zod'

import { config } from '../config.ts'
import { completeJson } from '../llm.ts'
import type { Contender, Judged } from '../harness/selector.ts'
import { judgePair, tournament } from '../harness/selector.ts'
import type { Run } from '../trace.ts'
import type { Concept, Match } from '../types.ts'
import { FILM_JUDGE_SYSTEM, filmComparePrompt } from './judge-prompts.ts'

const JUDGE_CALL_MS = 45_000
const RULE_CONFIDENCE = 0.8

function callSheetLine(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || ['none', 'null'].includes(text.toLowerCase())) return null
  return text
}

const FactsShape = z.object({
  breaksCallSheet: z.unknown().transform(callSheetLine),
  needsReadableText: z.boolean().catch(false),
  needsSound: z.boolean().catch(false),
  retell: z.string().catch(''),
  shootable: z.boolean().catch(true),
  strangerGetsIt: z.boolean().catch(true),
  turnVisible: z.boolean().catch(true),
})

export const FilmFactsSchema = z.preprocess(
  (value) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value
      : {},
  FactsShape,
)
export type FilmFacts = z.output<typeof FilmFactsSchema>

export const FilmCompareSchema = z.object({
  a: FilmFactsSchema,
  b: FilmFactsSchema,
  confidence: z.number().min(0).max(1).catch(0.5),
  reason: z.string().catch(''),
  winner: z.enum(['A', 'B']),
})
export type FilmCompare = z.output<typeof FilmCompareSchema>

export function faultsOf(f: FilmFacts): string[] {
  const faults: string[] = []
  if (!f.strangerGetsIt) faults.push('a stranger could not retell it')
  if (!f.turnVisible) faults.push('its turn cannot be seen')
  if (f.needsReadableText) faults.push('it hinges on readable text')
  if (f.needsSound) faults.push('it fails with the sound off')
  if (!f.shootable) faults.push('it cannot be shot in 3 to 5 simple shots')
  if (f.breaksCallSheet) {
    faults.push(`it breaks the call sheet (${f.breaksCallSheet})`)
  }
  return faults
}

export type RuledPass = {
  byRule: boolean
  confidence: number
  loserFaults: string[]
  reason: string
  winner: 'A' | 'B'
}

export function rulePass(pass: FilmCompare): RuledPass {
  const faultsA = faultsOf(pass.a)
  const faultsB = faultsOf(pass.b)
  const reason = pass.reason.trim()
  const clean = (winner: 'A' | 'B', loserFaults: string[]): RuledPass => ({
    byRule: true,
    confidence: Math.max(pass.confidence, RULE_CONFIDENCE),
    loserFaults,
    reason,
    winner,
  })
  if (!faultsA.length && faultsB.length) return clean('A', faultsB)
  if (!faultsB.length && faultsA.length) return clean('B', faultsA)
  return {
    byRule: false,
    confidence: pass.confidence,
    loserFaults: [],
    reason,
    winner: pass.winner,
  }
}

type Settled = {
  confidence: number
  loser: Concept
  reason: string
  winner: Concept
}

function settle(pass: FilmCompare, first: Concept, second: Concept): Settled {
  const ruled = rulePass(pass)
  const firstWins = ruled.winner === 'A'
  const winner = firstWins ? first : second
  const loser = firstWins ? second : first
  const retell = (firstWins ? pass.a : pass.b).retell.trim()
  const base = ruled.byRule
    ? `"${loser.title}" is out: ${ruled.loserFaults.join('; ')}.`
    : ruled.reason || 'No reason given.'
  return {
    confidence: ruled.confidence,
    loser,
    reason: retell ? `${base} A stranger would say: "${retell}"` : base,
    winner,
  }
}

export function decideFilmMatch(input: {
  a: Concept
  b: Concept
  fwd?: FilmCompare
  rev?: FilmCompare
  round: string
}): Judged {
  const { a, b, fwd, rev, round } = input
  if (!fwd && !rev) throw new Error('film judge: no pass to decide on')

  const f = fwd ? settle(fwd, a, b) : undefined
  const r = rev ? settle(rev, b, a) : undefined
  const base = { a: a.id, b: b.id, round }

  if (!f || !r) {
    const only = (f ?? r)!
    return {
      ...base,
      confidence: only.confidence / 2,
      consistent: false,
      reason: only.reason,
      winner: only.winner.id,
    }
  }

  const consistent = f.winner.id === r.winner.id
  const used = consistent || f.confidence >= r.confidence ? f : r
  return {
    ...base,
    confidence: consistent
      ? (f.confidence + r.confidence) / 2
      : Math.max(f.confidence, r.confidence) / 2,
    consistent,
    reason: used.reason,
    winner: used.winner.id,
  }
}

export async function askFilmCompare(
  input: { a: Concept; b: Concept; brief: string },
  run?: Run,
): Promise<FilmCompare> {
  const { a, b, brief } = input
  if (config.mock) {
    const winner = a.title.localeCompare(b.title) <= 0 ? 'A' : 'B'
    const preferred = winner === 'A' ? a : b
    return {
      a: FilmFactsSchema.parse({ retell: `Mock retell of ${a.title}.` }),
      b: FilmFactsSchema.parse({ retell: `Mock retell of ${b.title}.` }),
      confidence: 0.7,
      reason: `Mock film judge prefers ${preferred.title}.`,
      winner,
    }
  }
  return completeJson(
    {
      maxTokens: 700,
      prompt: filmComparePrompt(brief, a, b),
      system: FILM_JUDGE_SYSTEM,
      task: 'film.judge',
      temperature: 0.2,
      timeoutMs: JUDGE_CALL_MS,
    },
    FilmCompareSchema,
    run,
  )
}

export type AskFilmCompare = typeof askFilmCompare

export async function filmJudgePair(
  brief: string,
  a: Contender,
  b: Contender,
  round: string,
  run?: Run,
  ask: AskFilmCompare = askFilmCompare,
): Promise<Judged> {
  if (a.imageUrl && b.imageUrl) return judgePair(brief, a, b, round, run)

  const [fwdR, revR] = await Promise.allSettled([
    ask({ a: a.concept, b: b.concept, brief }, run),
    ask({ a: b.concept, b: a.concept, brief }, run),
  ])
  if (fwdR.status === 'rejected' && revR.status === 'rejected') {
    const reason: unknown = fwdR.reason
    const first = (reason instanceof Error ? reason.message : String(reason))
      .split('\n')[0]
    run?.emit('error', `film judge failed, poster judge used: ${first}`)
    return judgePair(brief, a, b, round, run)
  }
  return decideFilmMatch({
    a: a.concept,
    b: b.concept,
    fwd: fwdR.status === 'fulfilled' ? fwdR.value : undefined,
    rev: revR.status === 'fulfilled' ? revR.value : undefined,
    round,
  })
}

export function filmTournament(
  brief: string,
  field: Contender[],
  label: string,
  run?: Run,
  ask: AskFilmCompare = askFilmCompare,
): Promise<{ ranked: Contender[]; matches: Match[] }> {
  return tournament(brief, field, label, run, (b, x, y, round, r) =>
    filmJudgePair(b, x, y, round, r, ask),
  )
}
