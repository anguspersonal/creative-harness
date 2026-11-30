import { z } from 'zod'

import { completeJson, type LlmCall } from '../llm.ts'
import { GATE_LLM, LLM } from '../models.ts'
import type { Run } from '../trace.ts'
import { createLimiter } from '../util/limit.ts'
import {
  JUDGE_SYSTEM,
  judgePrompt,
  READER_SYSTEM,
  readerPrompt,
  storyNote,
} from './story-prompts.ts'
import {
  type BeatSchema,
  beatAt,
  type Decision,
  type Shot,
  type Spine,
  type Treatment,
} from './types.ts'

export { SpineSchema } from './types.ts'
export type Beat = z.infer<typeof BeatSchema>
export type { Spine }
export type StoryView = {
  brand: string
  endLine: string
  shots: { action: string; line?: string; setting: string; super?: string }[]
}
export type ColdRead = {
  brand: string
  cause: string
  change: string
  confusions: string[]
  retell: string
  want: string
  who: string
}
type Element = 'brand' | 'payoff' | 'turn' | 'want' | 'who'
type Mark = 'missing' | 'seen' | 'wrong'
export type StoryVerdict = {
  decision: 'CLEAR' | 'REWRITE' | 'SKIPPED'
  gaps: string[]
  note: string
  read?: ColdRead
  score?: Record<Element, Mark>
}

const ELEMENTS: Element[] = ['brand', 'payoff', 'turn', 'want', 'who']
const LOGLINE_WORDS = 25
const ORDER: Record<Beat, number> = { payoff: 3, problem: 1, setup: 0, turn: 2 }
const TIMEOUT_MS = 20_000

const text = z.preprocess(
  (v) => (typeof v === 'string' ? v : ''),
  z.string(),
)
const ColdReadSchema = z.object({
  brand: text,
  cause: text,
  change: text,
  confusions: z
    .array(z.string())
    .catch([])
    .transform((a) => a.map((s) => s.trim()).filter(Boolean)),
  retell: text,
  want: text,
  who: text,
})
const MarkSchema = z.enum(['missing', 'seen', 'wrong']).catch('missing')
const JudgeSchema = z.object({
  confusions: z
    .array(z.object({ blocking: z.boolean().catch(true), text: z.string() }))
    .catch([]),
  gaps: z.array(z.string()).catch([]),
  score: z.object({
    brand: MarkSchema,
    payoff: MarkSchema,
    turn: MarkSchema,
    want: MarkSchema,
    who: MarkSchema,
  }),
})
type JudgeAnswer = z.infer<typeof JudgeSchema>

const storyLimit = createLimiter(4)

function beatsOf(shots: Pick<Shot, 'beat'>[]): Beat[] {
  return shots.map((s, i) => s.beat ?? beatAt(i, shots.length))
}

export function storyView(t: Treatment, brand: string): StoryView {
  return {
    brand,
    endLine: t.endLine,
    shots: t.shots.map((s) => ({
      action: s.action,
      ...(s.line ? { line: s.line } : {}),
      setting: s.setting,
      ...(s.super ? { super: s.super } : {}),
    })),
  }
}

export function spineIssues(t: Treatment): string[] {
  const out: string[] = []
  if (!t.spine) out.push('The treatment has no story spine.')
  const words = t.spine?.logline.trim().split(/\s+/).length ?? 0
  if (words > LOGLINE_WORDS) {
    out.push(`The logline runs ${words} words; keep it to 25 words.`)
  }
  const beats = beatsOf(t.shots)
  const turns = beats.filter((b) => b === 'turn').length
  if (turns !== 1) {
    out.push(`The film needs exactly one turn; it has ${turns}.`)
  }
  if (beats[0] !== 'setup') out.push('The first shot is not the setup.')
  if (beats.at(-1) !== 'payoff') out.push('The last shot is not the payoff.')
  const sorted = beats.every(
    (b, i) => i === 0 || ORDER[beats[i - 1]!] <= ORDER[b],
  )
  if (!sorted) {
    out.push('The beats run out of order: setup, problem, turn, payoff.')
  }
  return out
}

export function keepForCap<T extends { shot: Shot }>(
  frames: T[],
  cap: number,
): T[] {
  if (frames.length <= cap) return frames
  const beats = beatsOf(frames.map((f) => f.shot))
  const mid = (frames.length - 1) / 2
  const edgesFirst = (a: number, b: number) =>
    Math.abs(b - mid) - Math.abs(a - mid)
  const all = (b: Beat) =>
    beats.flatMap((x, i) => (x === b ? [i] : [])).sort(edgesFirst)
  const ranked = [
    beats.lastIndexOf('payoff'),
    beats.lastIndexOf('turn'),
    beats.indexOf('setup'),
    ...all('setup'),
    ...all('problem'),
    ...all('turn'),
    ...all('payoff'),
  ].filter((i) => i >= 0)
  const keep = new Set<number>()
  for (const i of ranked) {
    if (keep.size >= cap) break
    keep.add(i)
  }
  return frames.filter((_, i) => keep.has(i))
}

function readerCall(
  t: Treatment,
  brand: string,
  frameUrls?: string[],
): LlmCall {
  const stills = (frameUrls?.length ?? 0) > 0
  const model = GATE_LLM.textModel
  return {
    maxTokens: 3000,
    model,
    prompt: readerPrompt(storyView(t, brand), stills),
    // The router refuses this family without reasoning switched on.
    ...(/gemini-3/.test(model) ? { reasoning: true } : {}),
    ...(stills ? { imageUrls: frameUrls } : {}),
    system: READER_SYSTEM,
    task: 'story.read',
    temperature: 0,
  }
}

function judged(
  t: Treatment,
  read: ColdRead,
  answer: JudgeAnswer,
): StoryVerdict {
  const unseen = ELEMENTS.filter((e) => answer.score[e] !== 'seen')
  const gaps: string[] = []
  if (unseen.length) {
    const said = answer.gaps.map((g) => g.trim()).filter(Boolean)
    gaps.push(...said)
    for (const e of unseen) {
      if (!said.some((g) => g.toLowerCase().includes(e))) {
        gaps.push(`The viewer cannot tell the ${e} of the story.`)
      }
    }
  }
  for (const c of answer.confusions) {
    if (c.blocking) gaps.push(`The viewer cannot explain ${c.text.trim()}`)
  }
  gaps.push(...spineIssues(t))
  const rewrite = gaps.length > 0
  return {
    decision: rewrite ? 'REWRITE' : 'CLEAR',
    gaps,
    note: rewrite ? storyNote(gaps) : '',
    read,
    score: answer.score,
  }
}

export async function checkStory(
  t: Treatment,
  o: {
    brand: string
    deadlineAt?: number
    frameUrls?: string[]
    timeoutMs?: number
  },
  run?: Run,
): Promise<StoryVerdict> {
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS
  const cap = { deadlineAt: o.deadlineAt, timeoutMs }
  const ask = <S extends z.ZodTypeAny>(call: LlmCall, schema: S) =>
    storyLimit(() => completeJson({ ...call, timeoutMs }, schema, run), cap)
  let v: StoryVerdict
  try {
    const read: ColdRead = await ask(
      readerCall(t, o.brand, o.frameUrls),
      ColdReadSchema,
    )
    // The reader and the writer are different model families.
    const answer = await ask(
      {
        maxTokens: 2000,
        model: LLM.textModel,
        prompt: judgePrompt(t.spine, read),
        system: JUDGE_SYSTEM,
        task: 'story.judge',
        temperature: 0,
      },
      JudgeSchema,
    )
    v = judged(t, read, answer)
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    v = { decision: 'SKIPPED', gaps: [`Story check skipped: ${why}`], note: '' }
  }
  run?.emit('critique', `story check: ${v.decision}`, v)
  return v
}

export function storyDecision(
  v: StoryVerdict,
  o: {
    at: 'final' | 'storyboard' | 'treatment'
    conceptId: string
    spine?: Spine
  },
): Omit<Decision, 'at'> {
  return {
    decision: v.decision,
    detail: { at: o.at, read: v.read, score: v.score, spine: o.spine },
    reasons: v.gaps,
    stage: o.at,
    subject: `${o.conceptId}/story`,
  }
}
