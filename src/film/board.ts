import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import { tournament } from '../harness/selector.ts'
import { FILM_ROLES, LLM } from '../models.ts'
import type { Concept, Match } from '../types.ts'
import type { GateContext, Verdict } from './gate.ts'
import { framePrompt } from './prompts.ts'
import { materialise, tileRow, uploadImage } from './sheet.ts'
import {
  errText,
  falMedia,
  FRAME_CAP_MS,
  timeBox,
  withStep,
} from './steps.ts'
import type {
  Decision,
  FilmCtx,
  Finalist,
  Frame,
  Pack,
  Shot,
  Treatment,
} from './types.ts'

function hasOwnRefs(shot: Shot, pack: Pack): boolean {
  return Boolean(pack.castUrl || (pack.productUrl && shot.product !== 'absent'))
}

export function refsFor(shot: Shot, pack: Pack, continuity?: Frame) {
  const imageUrls: string[] = []
  let castIndex: number | undefined
  let continuityIndex: number | undefined
  let locationIndex: number | undefined
  let productIndex: number | undefined
  if (pack.castUrl) {
    imageUrls.push(pack.castUrl)
    castIndex = imageUrls.length
  }
  if (pack.productUrl && shot.product !== 'absent') {
    imageUrls.push(pack.productUrl)
    productIndex = imageUrls.length
  }
  const plate = pack.locationUrls?.[shot.location]
  if (plate && continuity?.shot.location !== shot.location) {
    imageUrls.push(plate)
    locationIndex = imageUrls.length
  }
  if (continuity) {
    imageUrls.push(continuity.url)
    continuityIndex = imageUrls.length
  }
  return { castIndex, continuityIndex, imageUrls, locationIndex, productIndex }
}

async function earlierFrame(
  frames: Promise<Frame>[],
  before: number,
): Promise<Frame | undefined> {
  for (let j = before - 1; j >= 0; j--) {
    try {
      return await frames[j]!
    } catch {
      // that shot failed; try the one before it
    }
  }
  return undefined
}

async function composeFrame(
  ctx: FilmCtx,
  concept: Concept,
  t: Treatment,
  pack: Pack,
  shot: Shot,
  continuity?: Frame,
): Promise<Frame> {
  const refs = refsFor(shot, pack, continuity)
  const prompt = framePrompt({
    ...(refs.castIndex ? { castIndex: refs.castIndex } : {}),
    ...(refs.continuityIndex
      ? { continuityIndex: refs.continuityIndex }
      : {}),
    ...(refs.locationIndex ? { locationIndex: refs.locationIndex } : {}),
    ...(refs.productIndex ? { productIndex: refs.productIndex } : {}),
    look: t.look,
    productDescription: ctx.kit.productDescription,
    shot,
  })
  const name = `frame:${concept.id}:${shot.id}`
  const spec = refs.imageUrls.length ? FILM_ROLES.frame : FILM_ROLES.textFrame
  return withStep(
    ctx.rec,
    name,
    {
      inputs: { imageUrls: refs.imageUrls, shot },
      model: spec.endpoint,
      prompt,
    },
    async () => {
      const r = await falMedia(
        spec,
        { aspectRatio: '9:16', imageUrls: refs.imageUrls, prompt },
        { capMs: FRAME_CAP_MS, run: ctx.run, tag: `${ctx.slug}/${name}` },
      )
      const path = join(ctx.runDir, 'frames', `${concept.id}-${shot.id}.png`)
      await materialise(r.url, path)
      ctx.run.state.renders.push({
        conceptId: concept.id,
        endpoint: spec.endpoint,
        estUsd: r.estUsd,
        id: `${concept.id}-${shot.id}`,
        kind: 'image',
        ms: r.ms,
        prompt,
        url: r.url,
        version: 1,
      })
      ctx.run.emit('storyboard', `${concept.id} ${shot.id}: frame ready`)
      return {
        conceptId: concept.id,
        imageUrls: refs.imageUrls,
        path,
        prompt,
        shot,
        url: r.url,
      }
    },
    (f) => ({ path: f.path, url: f.url }),
  )
}

async function passesGate(ctx: FilmCtx, frame: Frame): Promise<boolean> {
  const gate = ctx.hooks.gateFrame
  if (!gate) return true
  try {
    return await gate(frame, ctx)
  } catch (err) {
    ctx.run.emit('error', `frame gate threw, kept: ${errText(err)}`)
    return true
  }
}

/** Composes every shot; a failed shot is dropped, the rest carry on. */
export async function composeBoard(
  ctx: FilmCtx,
  concept: Concept,
  t: Treatment,
  pack: Pack,
): Promise<Frame[]> {
  const pending: Promise<Frame>[] = []
  for (const [i, shot] of t.shots.entries()) {
    const prev = t.shots[i - 1]
    const chained =
      i > 0 &&
      (!hasOwnRefs(shot, pack) || prev?.location === shot.location)
    pending.push(
      (async () => {
        const continuity = chained
          ? await earlierFrame(pending, i)
          : undefined
        return composeFrame(ctx, concept, t, pack, shot, continuity)
      })(),
    )
  }
  const settled = await Promise.allSettled(pending)
  const frames: Frame[] = []
  for (const [i, s] of settled.entries()) {
    const id = `${concept.id}:${t.shots[i]!.id}`
    if (s.status === 'rejected') {
      const reason = errText(s.reason).slice(0, 160)
      const why = `frame:${id} dropped: ${reason}`
      ctx.dropped.push(why)
      ctx.run.emit('error', why)
      ctx.decide({
        decision: 'DROPPED',
        reasons: [reason],
        stage: 'storyboard',
        subject: `${concept.id}/${t.shots[i]!.id}`,
      })
    } else if (await passesGate(ctx, s.value)) {
      frames.push(s.value)
    } else {
      ctx.dropped.push(`frame:${id} dropped by the frame gate`)
    }
  }
  return frames
}

export type Showdown = { matches: Match[]; reason: string; winner: Finalist }

/** Tiles each board into one image and lets the judge pick a winner. */
export async function boardShowdown(
  ctx: FilmCtx,
  finalists: Finalist[],
): Promise<Showdown> {
  const first = finalists[0]
  if (!first) throw new Error('no finalist has a storyboard')
  if (finalists.length === 1) {
    return { matches: [], reason: 'only storyboard left', winner: first }
  }
  return withStep(
    ctx.rec,
    'showdown',
    {
      inputs: { finalists: finalists.map((f) => f.concept.id) },
      model: LLM.visionModel,
    },
    async () => {
      const field = await Promise.all(
        finalists.map(async (f) => {
          const out = join(ctx.runDir, `board-${f.concept.id}.png`)
          await tileRow(
            f.frames.map((x) => x.path),
            out,
          )
          const imageUrl = await uploadImage(out, `board-${f.concept.id}`)
          return { concept: f.concept, imageUrl }
        }),
      )
      const { matches, ranked } = await tournament(
        ctx.briefForLlm,
        field,
        'Board showdown',
        ctx.run,
      )
      const top = ranked[0]
      const winner =
        finalists.find((f) => f.concept.id === top?.concept.id) ?? first
      const won = matches.filter((m) => m.winner === winner.concept.id)
      const reason = won[0]?.reason ?? 'ranked first on the boards'
      ctx.run.emit('showdown', `${winner.concept.id} wins: ${reason}`)
      return { matches, reason, winner }
    },
    (s) => ({
      boards: s.winner.frames.length,
      matches: s.matches,
      winner: s.winner.concept.id,
    }),
  )
}

const FRAME_CHECK_MS = 45_000
const HARD_LIMIT = 'anatomy'

type Attempt = { frame: Frame; verdict: Verdict }

export function gateContext(
  ctx: FilmCtx,
  f: Finalist,
  shot: Shot,
): GateContext {
  const supers = f.treatment.shots.flatMap((s) => (s.super ? [s.super] : []))
  const ticket = f.tickets?.[shot.id]
  const product = shot.product !== 'absent' ? f.pack.productUrl : undefined
  return {
    allowedText: [ctx.kit.name, ...supers, f.treatment.endLine],
    brandName: ctx.kit.name,
    conceit: f.treatment.conceit,
    mustShow: ticket?.mustShow ?? [],
    productDescription: ctx.kit.productDescription,
    shotIntent: shot.action,
    shotWhy: shot.why,
    ...(product ? { productRef: product } : {}),
    ...(f.pack.castUrl ? { castSheet: f.pack.castUrl } : {}),
    ...(f.treatment.cast
      ? { castDescription: f.treatment.cast.description }
      : {}),
  }
}

async function regenerate(
  ctx: FilmCtx,
  frame: Frame,
  prompt: string,
  n: number,
): Promise<Frame> {
  const sid = frame.shot.id
  const urls = frame.imageUrls ?? []
  const spec = urls.length ? FILM_ROLES.frame : FILM_ROLES.textFrame
  const r = await falMedia(
    spec,
    { aspectRatio: '9:16', imageUrls: urls, prompt },
    { run: ctx.run, tag: `${ctx.slug}/regen:${sid}:${n}` },
  )
  const path = join(ctx.runDir, 'frames', `${frame.conceptId}-${sid}-${n}.png`)
  await materialise(r.url, path)
  ctx.run.state.renders.push({
    conceptId: frame.conceptId,
    endpoint: spec.endpoint,
    estUsd: r.estUsd,
    id: `${frame.conceptId}-${sid}-${n}`,
    kind: 'image',
    ms: r.ms,
    prompt,
    url: r.url,
    version: n + 1,
  })
  return { ...frame, path, prompt, url: r.url }
}

function lastDecision(ctx: FilmCtx) {
  return ctx.decisions[ctx.decisions.length - 1]
}

function signed(frame: Frame, v: Verdict, f: Finalist): Frame {
  const ticket = f.tickets?.[frame.shot.id]
  return {
    ...frame,
    frameSize: v.frameSize,
    keepClear: v.keepClear,
    ...(ticket ? { ticket } : {}),
  }
}

/** Gates one still: reroll once, restage once, then cut. */
async function gateOne(
  ctx: FilmCtx,
  f: Finalist,
  first: Frame,
): Promise<Frame | undefined> {
  const sid = first.shot.id
  const subject = sid
  const gctx = gateContext(ctx, f, first.shot)
  const rel = (p: string) => relative(ctx.runDir, p)
  const tried: Attempt[] = []
  const pending: Decision[] = []
  let cur = first
  let rerolled = false
  let restaged = false
  for (let n = 1; ; n++) {
    const left = Math.min(FRAME_CHECK_MS, ctx.deadline - Date.now())
    const box = await timeBox(left, () =>
      ctx.checkers.checkFrame(cur.path, gctx, ctx.run, n),
    )
    if (!box.ok) {
      ctx.decide({
        decision: 'SKIPPED',
        reasons: [`frame check: ${box.why}`, 'still passed unchecked'],
        stage: 'storyboard',
        subject,
      })
      return cur
    }
    const v = box.value
    if (v.verdict === 'SIGN-OFF') {
      for (const d of pending) d.replacedBy = rel(cur.path)
      ctx.decide({
        decision: 'APPROVED',
        detail: v,
        image: rel(cur.path),
        reasons: [v.impression],
        stage: 'storyboard',
        subject,
      })
      return signed(cur, v, f)
    }
    const reject = join(ctx.runDir, 'rejects', `${sid}-${n}.png`)
    mkdirSync(dirname(reject), { recursive: true })
    copyFileSync(cur.path, reject)
    ctx.decide({
      decision: 'REJECTED',
      detail: v,
      image: rel(reject),
      reasons: v.defects.map((d) => `${d.kind}: ${d.what}`),
      stage: 'storyboard',
      subject,
    })
    pending.push(lastDecision(ctx)!)
    tried.push({ frame: cur, verdict: v })
    const hard = v.defects.filter((d) => d.kind !== HARD_LIMIT)
    const fix = hard[0]?.fix ?? 'reroll'
    if (!hard.length && rerolled) {
      const best = [...tried].sort(
        (a, b) => a.verdict.defects.length - b.verdict.defects.length,
      )[0]!
      for (const d of pending) d.replacedBy = rel(best.frame.path)
      ctx.decide({
        decision: 'KEPT',
        detail: tried.map((t) => t.verdict),
        image: rel(best.frame.path),
        reasons: ['hands check unsure: refused twice'],
        stage: 'storyboard',
        subject,
      })
      return signed(best.frame, best.verdict, f)
    }
    const wantsRestage = fix === 'restage' || fix === 'remix'
    let route: 'cut' | 'reroll' | 'restage' = 'cut'
    if (fix !== 'cut') {
      if (wantsRestage && !restaged) route = 'restage'
      else if (!rerolled) route = 'reroll'
      else if (!restaged) route = 'restage'
    }
    if (route === 'cut') {
      ctx.decide({
        decision: 'CUT',
        reasons: [`refused after ${n} still(s): ${fix}`],
        stage: 'storyboard',
        subject,
      })
      return undefined
    }
    const avoid = hard[0]?.what ?? v.defects[0]?.what ?? ''
    const prompt =
      route === 'restage' ? `${first.prompt} Avoid: ${avoid}` : first.prompt
    if (route === 'restage') restaged = true
    else rerolled = true
    ctx.decide({
      decision: route.toUpperCase(),
      reasons: route === 'restage' ? [`Avoid: ${avoid}`] : ['same prompt'],
      stage: 'storyboard',
      subject,
    })
    try {
      cur = await regenerate(ctx, first, prompt, n)
    } catch (err) {
      ctx.decide({
        decision: 'CUT',
        reasons: [`${route} failed: ${errText(err).slice(0, 200)}`],
        stage: 'storyboard',
        subject,
      })
      return undefined
    }
  }
}

/** The winner's stills meet the gate; a cut shot leaves the film. */
export async function gateFrames(
  ctx: FilmCtx,
  f: Finalist,
): Promise<Frame[]> {
  const out = await Promise.all(
    f.frames.map((frame) =>
      withStep(
        ctx.rec,
        `gate:frame:${frame.shot.id}`,
        { inputs: { path: frame.path, shot: frame.shot.id } },
        () => gateOne(ctx, f, frame),
        (g) => ({ kept: Boolean(g), path: g?.path ?? null }),
      ),
    ),
  )
  return out.filter((x): x is Frame => x !== undefined)
}
