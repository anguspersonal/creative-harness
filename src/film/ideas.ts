import { z } from 'zod'

import { config } from '../config.ts'
import { diverge } from '../harness/director.ts'
import { completeJson } from '../llm.ts'
import type { Run } from '../trace.ts'
import type { Concept, ConceptDraft } from '../types.ts'
import { FILM_IDEAS_SYSTEM, filmIdeasPrompt } from './ideas-prompts.ts'

export const FilmIdeaSchema = z.object({
  axis: z.string().min(1),
  brandOnly: z.string().min(1),
  hook: z.string().min(1),
  needsReadableText: z.boolean().default(false),
  payOff: z.string().min(12),
  premise: z.string().min(1),
  rivalCouldRunIt: z.boolean().default(false),
  setUp: z.string().min(12),
  sound: z.string().default(''),
  title: z.string().min(1),
  turn: z.string().min(12),
})
export type FilmIdea = z.output<typeof FilmIdeaSchema>

export const FilmIdeasSchema = z.object({
  cliches: z.array(z.string()).default([]),
  ideas: z.array(FilmIdeaSchema).min(1),
})
export type FilmIdeas = z.output<typeof FilmIdeasSchema>

const IDEAS_CALL_MS = 90_000

export function toConcept(idea: FilmIdea): ConceptDraft {
  const sound = idea.sound.trim()
  const why = idea.brandOnly.trim()
  return {
    axis: idea.axis.trim(),
    hook: idea.hook.trim(),
    idea:
      `${idea.premise.trim()} SET-UP: ${idea.setUp.trim()} ` +
      `TURN: ${idea.turn.trim()} PAY-OFF: ${idea.payOff.trim()}`,
    medium: 'video',
    moment: idea.turn.trim(),
    title: idea.title.trim(),
    visualPrompt: idea.setUp.trim(),
    whyItWorks: sound ? `${why} Sound: ${sound}` : why,
  }
}

export function decideIdeas(
  answers: FilmIdeas,
  n: number,
): { concepts: Concept[]; dropped: string[] } {
  const dropped: string[] = []

  const seen = new Set<string>()
  const fresh: FilmIdea[] = []
  for (const idea of answers.ideas) {
    const key = idea.title.trim().toLowerCase()
    if (seen.has(key)) {
      dropped.push(`${idea.title.trim()}: duplicate title`)
      continue
    }
    seen.add(key)
    fresh.push(idea)
  }

  const flagged = (idea: FilmIdea) =>
    idea.needsReadableText || idea.rivalCouldRunIt
  let kept = fresh
  if (fresh.filter((idea) => !flagged(idea)).length >= 2) {
    kept = []
    for (const idea of fresh) {
      if (!flagged(idea)) {
        kept.push(idea)
        continue
      }
      const title = idea.title.trim()
      if (idea.needsReadableText) {
        dropped.push(`${title}: hinges on readable text`)
      }
      if (idea.rivalCouldRunIt) dropped.push(`${title}: a rival could run it`)
    }
  }

  const concepts = kept.slice(0, n).map(
    (idea, i): Concept => ({
      ...toConcept(idea),
      id: `c${i + 1}`,
      status: 'pending',
    }),
  )
  return { concepts, dropped }
}

export async function askIdeas(
  input: { brief: string; n: number },
  run?: Run,
): Promise<FilmIdeas> {
  const { brief, n } = input
  if (config.mock) {
    const ideas = Array.from({ length: n }, (_, i) => ({
      axis: `mock axis ${i + 1}`,
      brandOnly: 'It could only be this brand.',
      hook: `Mock hook ${i + 1}`,
      needsReadableText: false,
      payOff: 'The last picture before the end card.',
      premise: `Mock premise ${i + 1}.`,
      rivalCouldRunIt: false,
      setUp: 'One place, one person, one action.',
      sound: 'One clear sound',
      title: `Mock idea ${i + 1}`,
      turn: 'Something visible changes in the frame.',
    }))
    return { cliches: [], ideas }
  }
  return completeJson(
    {
      maxTokens: Math.min(16000, 1000 + 700 * n),
      prompt: filmIdeasPrompt(brief, n),
      system: FILM_IDEAS_SYSTEM,
      task: 'film.ideas',
      temperature: 1,
      timeoutMs: IDEAS_CALL_MS,
    },
    FilmIdeasSchema,
    run,
  )
}

export type AskIdeas = typeof askIdeas

export async function filmIdeas(
  brief: string,
  n: number,
  run?: Run,
  ask: AskIdeas = askIdeas,
): Promise<Concept[]> {
  const answers = await ask({ brief, n }, run)
  const { concepts, dropped } = decideIdeas(answers, n)
  if (answers.cliches.length) {
    run?.emit('diverge', `Refused the obvious: ${answers.cliches.join('; ')}`)
  }
  if (dropped.length) run?.emit('diverge', `Dropped: ${dropped.join('; ')}`)
  if (!concepts.length) throw new Error('no film idea survived the rules')
  return concepts
}

export async function filmIdeasOrDiverge(
  brief: string,
  n: number,
  run?: Run,
  ask: AskIdeas = askIdeas,
): Promise<Concept[]> {
  try {
    return await filmIdeas(brief, n, run, ask)
  } catch (error) {
    const first = (error instanceof Error ? error.message : String(error))
      .split('\n')[0]
    run?.emit(
      'error',
      `film ideas failed, poster director used: ${first}`,
    )
    return diverge(brief, n, true, run)
  }
}
