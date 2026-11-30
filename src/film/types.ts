import { z } from 'zod'

import type { Brief } from '../brand/brief.ts'
import type { BrandKit } from '../brand/kit.ts'
import type { Run } from '../trace.ts'
import type { Concept } from '../types.ts'
import type { EndCard, Overlay, Voice } from './assemble.ts'
import type {
  checkClip,
  checkFinalCut,
  checkFrame,
  checkTreatment,
  KeepClear,
  ShotTicket,
} from './gate.ts'
import type { checkScript } from './script.ts'
import type { Timeline, VoicedLine } from './sound.ts'
import type { StepRecorder } from './traces.ts'

const MIN_TOTAL_S = 12
const MAX_TOTAL_S = 20
const MAX_SUPERS = 2
const LINE_WORDS = 12

function capWords(max: number) {
  return z.string().transform((s) => {
    const words = s.trim().split(/\s+/).filter(Boolean)
    return words.slice(0, max).join(' ')
  })
}

function optionalWords(max: number) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v : undefined),
    capWords(max).optional(),
  )
}

function optionalText(min = 1) {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
    z.string().min(min).optional(),
  )
}

const TextZone = z.enum(['centre', 'lower', 'upper'])

export const BeatSchema = z.enum(['payoff', 'problem', 'setup', 'turn'])
type BeatName = z.infer<typeof BeatSchema>

export const SpineSchema = z.object({
  brandRole: z.enum(['cause', 'contrast', 'prize', 'tool']),
  logline: z.string().min(1),
  obstacle: z.string().min(1),
  payoff: z.string().min(1),
  turn: z.string().min(1),
  want: z.string().min(1),
  who: z.string().min(1),
})
export type Spine = z.infer<typeof SpineSchema>

export const ShotSchema = z
  .object({
    action: z.string().min(1),
    beat: BeatSchema.optional().catch(undefined),
    durationS: z.number().min(2.5).max(6),
    id: z.string().min(1),
    line: optionalText(),
    lineWhy: optionalText(8),
    location: z.string().min(1),
    motion: z.string().min(1),
    product: z.enum(['absent', 'hero', 'present']),
    setting: z.string().min(1),
    size: z.enum(['close', 'insert', 'medium', 'wide']),
    state: z.string().default(''),
    super: optionalWords(5),
    textZone: z.preprocess(
      (v) => (typeof v === 'string' && !v.trim() ? undefined : v ?? undefined),
      TextZone.optional(),
    ),
    why: z.string().min(12),
  })
  .transform(({ textZone, ...s }) => {
    const out: typeof s & { textZone?: z.infer<typeof TextZone> } = s
    if (s.super) out.textZone = textZone ?? 'lower'
    return out
  })
export type Shot = z.infer<typeof ShotSchema>

const WordsSystem = z.enum(['cards', 'space', 'voice'])
export type WordsSystem = z.infer<typeof WordsSystem>

const TreatmentBase = z.object({
  cast: z
    .object({ description: z.string().min(1), name: z.string().min(1) })
    .nullable(),
  conceit: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v : null),
    z.string().nullable(),
  ),
  endLine: capWords(6),
  look: z.string().min(1),
  shots: z.array(ShotSchema).min(3).max(8),
  sound: z.object({
    mode: z.enum(['narrator', 'none', 'supers']),
    musicStyles: z.array(z.string()).default([]),
    voice: z.string().default(''),
  }),
  spine: SpineSchema.optional().catch(undefined),
  words: z
    .object({ system: WordsSystem, why: z.string().default('') })
    .optional()
    .catch(undefined),
})
type ParsedTreatment = z.infer<typeof TreatmentBase>
export type Treatment = Omit<ParsedTreatment, 'words'> & {
  locked: boolean
  words: { system: WordsSystem; why: string }
}

/** A beat the writer left out is filled by the shot's position. */
export function beatAt(i: number, n: number): BeatName {
  if (i === 0) return 'setup'
  if (i === n - 1) return 'payoff'
  if (i === n - 2) return 'turn'
  return 'problem'
}

export function fillBeats<S extends { beat?: BeatName }>(
  shots: S[],
): (S & { beat: BeatName })[] {
  return shots.map((s, i) => ({
    ...s,
    beat: s.beat ?? beatAt(i, shots.length),
  }))
}

function capLine(line: string): string {
  return line.split(/\s+/).filter(Boolean).slice(0, LINE_WORDS).join(' ')
}

/** Words are cast at the treatment; code settles what the writer left. */
export function applyWords(
  t: Omit<ParsedTreatment, 'words'> & { words?: ParsedTreatment['words'] },
  locked = false,
): Treatment {
  const fallback: WordsSystem =
    t.sound.mode === 'narrator' ? 'voice' : 'cards'
  let words = t.words ?? {
    system: fallback,
    why: 'The writer named no system; code chose it from the sound mode.',
  }
  if (locked) words = { system: 'voice', why: 'Supplied words are spoken.' }
  if (words.system === 'voice' && t.sound.mode === 'supers' && !locked) {
    words = { ...words, system: 'cards' }
  }
  let supers = 0
  const shots = t.shots.map((s) => {
    const { super: sup, textZone, line, ...rest } = s
    const out: Shot = { ...rest }
    const said = line && !locked ? capLine(line) : line
    if (said) out.line = said
    if (!sup || words.system === 'voice' || supers >= MAX_SUPERS) return out
    supers++
    return { ...out, super: sup, ...(textZone ? { textZone } : {}) }
  })
  const sound = locked ? { ...t.sound, mode: 'narrator' as const } : t.sound
  return { ...t, locked, shots, sound, words }
}

export function treatmentSchema(o: {
  locked?: boolean
  productAllowed: boolean
}) {
  return TreatmentBase.superRefine((t, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message })
    const total = t.shots.reduce((a, s) => a + s.durationS, 0)
    if (!o.locked && t.shots.length > 5) issue('Use 3 to 5 shots.')
    if (!o.locked && (total < MIN_TOTAL_S || total > MAX_TOTAL_S)) {
      issue(
        `S2: shot durations total ${total}s; ` +
          `they must total ${MIN_TOTAL_S} to ${MAX_TOTAL_S}s.`,
      )
    }
    if (t.shots.filter((s) => s.product === 'hero').length > 1) {
      issue('S3: at most one shot may be product "hero".')
    }
    for (const s of t.shots) {
      if (s.line && !s.lineWhy && !o.locked) {
        issue(`S11: shot ${s.id} has a line but no lineWhy.`)
      }
    }
  }).transform((t) =>
    applyWords(
      {
        ...t,
        shots: fillBeats(t.shots).map((s, i) => ({
          ...s,
          id: `s${i + 1}`,
          ...(o.productAllowed ? {} : { product: 'absent' as const }),
        })),
      },
      o.locked,
    ),
  )
}

export type FilmOptions = {
  budgetS: number
  callsheet: boolean
  concepts: number
  finalists: number
  gate: boolean
  /** Clip check on the hero clip only: 47 to 90 s a clip. */
  gateClips: boolean
  locationSheet: boolean
  post: boolean
  posterIdeas: boolean
  shots: number
  signoff: boolean
  /** Supplied words: the film is directed to them, never rewritten. */
  transcript?: string[]
}

export const defaultFilmOptions: FilmOptions = {
  budgetS: 420,
  callsheet: false,
  posterIdeas: false,
  concepts: 4,
  finalists: 2,
  gate: true,
  gateClips: false,
  locationSheet: true,
  post: true,
  shots: 4,
  signoff: true,
}

export type Decision = {
  at: string
  stage:
    | 'brand'
    | 'final'
    | 'script'
    | 'shoot'
    | 'sound'
    | 'storyboard'
    | 'titles'
    | 'treatment'
  subject: string
  decision: string
  reasons: string[]
  detail?: unknown
  image?: string
  replacedBy?: string
}

export type VoicePlan = { timeline: Timeline; voiced: VoicedLine[] }

export type Checkers = {
  checkClip: typeof checkClip
  checkFinalCut: typeof checkFinalCut
  checkFrame: typeof checkFrame
  checkScript: typeof checkScript
  checkTreatment: typeof checkTreatment
}

export type Span = { durationS: number; shotId: string; startS: number }

export type Pack = {
  castUrl?: string
  locationUrls?: Record<string, string>
  productUrl?: string
}

export type Frame = {
  conceptId: string
  frameSize?: { height: number; width: number }
  imageUrls?: string[]
  keepClear?: KeepClear[]
  path: string
  prompt: string
  shot: Shot
  ticket?: ShotTicket
  url: string
}

export type Clip = {
  durationS: number
  path: string
  shot: Shot
  url?: string
}

export type Finalist = {
  concept: Concept
  frames: Frame[]
  pack: Pack
  tickets?: Record<string, ShotTicket>
  treatment: Treatment
}

/** What sound and titles get: the cut as it will play. */
export type CutPlan = {
  clips: Clip[]
  endLine: string
  frames: Frame[]
  kit: BrandKit
  runDir: string
  spans: Span[]
  treatment: Treatment
  voice?: VoicePlan
}

export type SoundTracks = {
  music?: { gainDb?: number; path: string }
  voice?: Voice | Voice[]
}

/** Later stages plug in here. A hook that throws is ignored. */
export type FilmHooks = {
  /** Return false to drop the shot before it is animated. */
  gateFrame?: (frame: Frame, ctx: FilmCtx) => Promise<boolean>
  /** Return false to drop the clip from the cut. */
  gateClip?: (clip: Clip, ctx: FilmCtx) => Promise<boolean>
  sound?: (plan: CutPlan, ctx: FilmCtx) => Promise<SoundTracks | undefined>
  supers?: (plan: CutPlan, ctx: FilmCtx) => Promise<Overlay[] | undefined>
  titles?: (plan: CutPlan, ctx: FilmCtx) => Promise<EndCard | undefined>
  voice?: (t: Treatment, ctx: FilmCtx) => Promise<VoicePlan | undefined>
}

export type FilmCtx = {
  brief: Brief & { transcript?: string[] }
  briefForLlm: string
  checkers: Checkers
  deadline: number
  decide: (d: Omit<Decision, 'at'>) => void
  decisions: Decision[]
  dropped: string[]
  hooks: FilmHooks
  kit: BrandKit
  opts: FilmOptions
  rec: StepRecorder
  run: Run
  runDir: string
  slug: string
  startedAt: number
}
