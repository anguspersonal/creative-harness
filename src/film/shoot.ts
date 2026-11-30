import { join } from 'node:path'

import { FILM_ROLES } from '../models.ts'
import type { GateContext } from './gate.ts'
import { motionPrompt } from './prompts.ts'
import { keepForCap } from './story.ts'
import { materialise, stillClip } from './sheet.ts'
import {
  clipCapMs,
  errText,
  falMedia,
  MEDIA_TIMEOUT_MS,
  timeBox,
  withStep,
} from './steps.ts'
import type { Clip, FilmCtx, Frame } from './types.ts'

export const ASSEMBLY_RESERVE_MS = 30_000
const LOW_BUDGET_SHARE = 0.4
const LOW_BUDGET_SHOTS = 3
const MIN_CLIP_WINDOW_MS = 20_000
export const STILL_SECONDS = 2.5
const OVERTIME_SHOTS = 2
const OVERTIME_CLIP_MS = 90_000
const MIN_VIDEO_S = 3
const MAX_VIDEO_S = 6
const CLIP_CHECK_MS = 60_000
const RESHOOT_MIN_MS = 150_000

export type Shoot = { clips: Clip[]; fromStills: boolean; shotCap: number }

function remainingMs(ctx: FilmCtx): number {
  return ctx.deadline - Date.now()
}

function overtime(ctx: FilmCtx): boolean {
  return remainingMs(ctx) - ASSEMBLY_RESERVE_MS < MIN_CLIP_WINDOW_MS
}

/** Shots to animate given the wall clock: fewer when time is short. */
export function shotCap(ctx: FilmCtx, frames: number): number {
  if (overtime(ctx)) return Math.min(frames, OVERTIME_SHOTS)
  const budgetMs = ctx.opts.budgetS * 1000
  const low = remainingMs(ctx) < budgetMs * LOW_BUDGET_SHARE
  return low ? Math.min(frames, LOW_BUDGET_SHOTS) : frames
}

/** The video model makes whole seconds; the assembler trims to length. */
export function videoSeconds(lengthS: number): number {
  return Math.ceil(Math.min(MAX_VIDEO_S, Math.max(MIN_VIDEO_S, lengthS)))
}

async function shootOne(
  ctx: FilmCtx,
  frame: Frame,
  lengthS?: number,
  take = 1,
): Promise<Clip> {
  const shot = frame.shot
  const prompt = motionPrompt(shot)
  const base = `shoot:${shot.id}`
  const name = take > 1 ? `${base}:take${take}` : base
  const seconds =
    lengthS === undefined ? shot.durationS : videoSeconds(lengthS)
  const durationS = lengthS ?? shot.durationS
  const window = overtime(ctx)
    ? OVERTIME_CLIP_MS
    : remainingMs(ctx) - ASSEMBLY_RESERVE_MS
  return withStep(
    ctx.rec,
    name,
    {
      inputs: { durationS, frame: frame.url, seconds },
      model: FILM_ROLES.motion.endpoint,
      prompt,
    },
    async () => {
      const r = await falMedia(
        FILM_ROLES.motion,
        { imageUrl: frame.url, prompt, seconds },
        {
          capMs: clipCapMs(ctx.deadline),
          run: ctx.run,
          tag: `${ctx.slug}/${name}`,
          timeoutMs: Math.min(MEDIA_TIMEOUT_MS, window),
        },
      )
      const file = take > 1 ? `${shot.id}-take${take}` : shot.id
      const path = join(ctx.runDir, 'clips', `${file}.mp4`)
      await materialise(r.url, path)
      ctx.run.state.renders.push({
        conceptId: frame.conceptId,
        endpoint: FILM_ROLES.motion.endpoint,
        estUsd: r.estUsd,
        id: `clip-${shot.id}`,
        kind: 'video',
        ms: r.ms,
        prompt,
        url: r.url,
        version: 2,
      })
      ctx.run.emit('shoot', `${shot.id}: clip ready`)
      return { durationS, path, shot, url: r.url }
    },
    (c) => ({ path: c.path, url: c.url }),
  )
}

async function passesGate(ctx: FilmCtx, clip: Clip): Promise<boolean> {
  const gate = ctx.hooks.gateClip
  if (!gate) return true
  try {
    return await gate(clip, ctx)
  } catch (err) {
    ctx.run.emit('error', `clip gate threw, kept: ${errText(err)}`)
    return true
  }
}

async function stillFor(
  ctx: FilmCtx,
  f: Frame,
  seconds: number,
  dir = 'stills',
): Promise<Clip> {
  const path = join(ctx.runDir, dir, `${f.shot.id}.mp4`)
  await stillClip(f.path, seconds, path)
  return { durationS: seconds, path, shot: f.shot }
}

/** Each frame held as a still clip: the film that needs no fal slot. */
export async function fromStills(
  ctx: FilmCtx,
  frames: Frame[],
  lengths?: Map<string, number>,
  dir = 'stills',
): Promise<Clip[]> {
  const clips: Clip[] = []
  for (const f of frames) {
    const s = lengths?.get(f.shot.id) ?? STILL_SECONDS
    clips.push(await stillFor(ctx, f, s, dir))
  }
  return clips
}

function heroIndex(frames: Frame[]): number {
  const i = frames.findIndex((f) => f.shot.product === 'hero')
  return i < 0 ? 0 : i
}

/** Hero clip only, by flag: on reshoot, one more take or the still. */
async function gateHero(
  ctx: FilmCtx,
  frame: Frame,
  clip: Clip,
  gctx: GateContext,
): Promise<Clip | undefined> {
  const subject = clip.shot.id
  const box = await timeBox(
    Math.min(CLIP_CHECK_MS, remainingMs(ctx)),
    () => ctx.checkers.checkClip(clip.path, frame.path, gctx, ctx.run),
  )
  if (!box.ok) {
    ctx.decide({
      decision: 'SKIPPED',
      reasons: [`clip check: ${box.why}`, 'clip passed unchecked'],
      stage: 'shoot',
      subject,
    })
    return clip
  }
  const v = box.value
  const reasons = v.defects.map((d) => `${d.kind}: ${d.what}`)
  if (v.verdict === 'SIGN-OFF') {
    ctx.decide({
      decision: 'APPROVED',
      detail: v,
      reasons: [v.impression],
      stage: 'shoot',
      subject,
    })
    return clip
  }
  ctx.decide({ decision: 'REJECTED', detail: v, reasons, stage: 'shoot',
    subject })
  const fix = v.defects[0]?.fix
  if (fix === 'cut') {
    ctx.decide({ decision: 'CUT', reasons, stage: 'shoot', subject })
    return undefined
  }
  if (fix === 'reshoot' && remainingMs(ctx) >= RESHOOT_MIN_MS) {
    try {
      const again = await shootOne(ctx, frame, clip.durationS, 2)
      ctx.decide({
        decision: 'RESHOOT',
        reasons: ['one more take'],
        stage: 'shoot',
        subject,
      })
      return again
    } catch (err) {
      ctx.run.emit('error', `reshoot ${subject} failed: ${errText(err)}`)
    }
  }
  ctx.decide({
    decision: 'FALLBACK',
    reasons: ['the still plays for this shot'],
    stage: 'shoot',
    subject,
  })
  return stillFor(ctx, frame, clip.durationS)
}

/** Animates each frame; failed clips drop out, no clips falls to stills. */
export async function shootFilm(
  ctx: FilmCtx,
  frames: Frame[],
  o: {
    gateFor?: (f: Frame) => GateContext
    lengths?: Map<string, number>
  } = {},
): Promise<Shoot> {
  const cap = shotCap(ctx, frames.length)
  const chosen = keepForCap(frames, cap)
  if (overtime(ctx)) {
    ctx.dropped.push(`over budget: shooting ${cap} shot(s) in overtime`)
  }
  if (cap < frames.length) {
    ctx.run.emit('shoot', `Time is short: shooting ${cap} of ${frames.length}`)
  }
  const settled = await Promise.allSettled(
    chosen.map((f) => shootOne(ctx, f, o.lengths?.get(f.shot.id))),
  )
  const hero = heroIndex(chosen)
  const gateFor = ctx.opts.gate && ctx.opts.gateClips ? o.gateFor : undefined
  if (!gateFor) {
    ctx.decide({
      decision: 'SKIPPED',
      reasons: ['clip check off: 47 to 90 s a clip'],
      stage: 'shoot',
      subject: 'clips',
    })
  }
  const clips: Clip[] = []
  for (const [i, s] of settled.entries()) {
    const frame = chosen[i]!
    const id = frame.shot.id
    if (s.status === 'rejected') {
      const why = `shoot:${id} dropped: ${errText(s.reason).slice(0, 160)}`
      ctx.dropped.push(why)
      ctx.run.emit('error', why)
    } else if (await passesGate(ctx, s.value)) {
      const kept =
        gateFor && i === hero
          ? await gateHero(ctx, frame, s.value, gateFor(frame))
          : s.value
      if (kept) clips.push(kept)
    } else {
      ctx.dropped.push(`shoot:${id} dropped by the clip gate`)
    }
  }
  if (clips.length) return { clips, fromStills: false, shotCap: cap }
  ctx.run.emit('shoot', 'No clip survived: building the film from stills')
  ctx.dropped.push('every clip failed: film built from stills')
  const stills = await fromStills(ctx, chosen, o.lengths)
  return { clips: stills, fromStills: true, shotCap: cap }
}
