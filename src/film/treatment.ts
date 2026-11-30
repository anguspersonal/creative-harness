import { completeJson } from '../llm.ts'
import { LLM } from '../models.ts'
import type { Concept } from '../types.ts'
import { TREATMENT_SYSTEM, treatmentPrompt } from './prompts.ts'
import { normaliseWords } from './sound.ts'
import { withStep } from './steps.ts'
import { type FilmCtx, type Treatment, treatmentSchema } from './types.ts'

const WORDS_PER_SECOND = 2.6
const SECONDS_PER_SHOT = 4.5

export function productAllowed(ctx: FilmCtx): boolean {
  return ctx.kit.isPhysical && ctx.kit.productRefs.length > 0
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

export function lockedShotCount(lines: string[]): number {
  const words = lines.reduce((a, l) => a + wordCount(l), 0)
  const n = Math.ceil(words / WORDS_PER_SECOND / SECONDS_PER_SHOT)
  return Math.min(8, Math.max(3, n))
}

export function linesMatch(t: Treatment, lines: string[]): boolean {
  const said = normaliseWords(t.shots.map((s) => s.line ?? '').join(' '))
  const want = normaliseWords(lines.join(' '))
  return said.join(' ') === want.join(' ')
}

/** Whole lines go to shots in order, balanced by word count. */
export function spreadLines(t: Treatment, lines: string[]): Treatment {
  const n = t.shots.length
  const total = lines.reduce((a, l) => a + wordCount(l), 0)
  const target = total / n
  const buckets: string[][] = Array.from({ length: n }, () => [])
  let shot = 0
  let filled = 0
  for (const [i, line] of lines.entries()) {
    const mustMove = lines.length - i <= n - 1 - shot
    const isFull = filled >= target
    if (filled > 0 && shot < n - 1 && (mustMove || isFull)) {
      shot++
      filled = 0
    }
    buckets[shot]!.push(line)
    filled += wordCount(line)
  }
  const shots = t.shots.map((s, i) => {
    const { line: _l, lineWhy: _w, ...rest } = s
    const said = buckets[i]!.join(' ')
    return said ? { ...rest, line: said, lineWhy: 'supplied words' } : rest
  })
  return { ...t, shots }
}

export function writeTreatment(
  ctx: FilmCtx,
  concept: Concept,
  redo?: { note: string; previous: Treatment },
): Promise<Treatment> {
  const allowed = productAllowed(ctx)
  const lines = ctx.brief.transcript?.length ? ctx.brief.transcript : undefined
  const locked = Boolean(lines)
  const shots = lines
    ? lockedShotCount(lines)
    : Math.min(5, Math.max(3, ctx.opts.shots))
  const prompt = treatmentPrompt({
    brief: ctx.briefForLlm,
    concept,
    ...(redo ? { note: redo.note, previous: redo.previous } : {}),
    productAllowed: allowed,
    shots,
    ...(lines ? { transcript: lines } : {}),
  })
  const ask = () =>
    completeJson(
      {
        maxTokens: 4000,
        prompt,
        system: TREATMENT_SYSTEM,
        task: 'film.treatment',
        temperature: 0.7,
      },
      treatmentSchema({ locked, productAllowed: allowed }),
      ctx.run,
      2,
    )
  const name = `treatment:${concept.id}${redo ? ':rewrite' : ''}`
  const inputs = {
    concept: concept.title,
    locked,
    productAllowed: allowed,
    shots,
  }
  return withStep(
    ctx.rec,
    name,
    { inputs, model: LLM.textModel, prompt },
    async () => {
      let t = await ask()
      if (lines && !linesMatch(t, lines)) t = await ask()
      if (lines && !linesMatch(t, lines)) {
        t = spreadLines(t, lines)
        ctx.decide({
          decision: 'FALLBACK',
          reasons: [
            'the writer changed the supplied words twice; code spread ' +
              'them across the shots by word count',
          ],
          stage: 'script',
          subject: concept.id,
        })
      }
      const total = t.shots.reduce((a, s) => a + s.durationS, 0)
      ctx.run.emit(
        'treatment',
        `${concept.id}: ${t.shots.length} shots, ${total}s, ` +
          `words ${t.words.system}`,
        t,
      )
      return t
    },
    (t) => ({ treatment: t }),
  )
}
