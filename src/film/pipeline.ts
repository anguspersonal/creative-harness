import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'

import { parseBrief } from '../brand/brief.ts'
import { type BrandKit, buildBrandKit } from '../brand/kit.ts'
import { config } from '../config.ts'
import { diverge } from '../harness/director.ts'
import { tournament } from '../harness/selector.ts'
import { LLM } from '../models.ts'
import { Run } from '../trace.ts'
import type { Concept, Match } from '../types.ts'
import {
  type CallSheet,
  callSheetDigest,
  kitFor,
  startCallSheet,
} from './callsheet.ts'
import { assemble, type EndCard, type Overlay } from './assemble.ts'
import {
  boardShowdown,
  composeBoard,
  gateContext,
  gateFrames,
  type Showdown,
} from './board.ts'
import { filmIdeasOrDiverge } from './ideas.ts'
import { buildPack } from './pack.ts'
import { probe } from './probe.ts'
import { briefForLlm } from './prompts.ts'
import { materialise } from './sheet.ts'
import { fromStills, shootFilm } from './shoot.ts'
import { realCheckers, type Signed, signOff } from './signoff.ts'
import { errText, recordTool, timeBox, withStep } from './steps.ts'
import { stillToClip } from './still.ts'
import { pickTextColour, renderCard } from './titles.ts'
import { buildTrace, slugFromBriefPath, StepRecorder } from './traces.ts'
import { writeTreatment } from './treatment.ts'
import {
  type Checkers,
  type Clip,
  type CutPlan,
  type Decision,
  defaultFilmOptions,
  type FilmCtx,
  type FilmHooks,
  type FilmOptions,
  type Finalist,
  type Shot,
  type SoundTracks,
  type Span,
  type Treatment,
  type VoicePlan,
} from './types.ts'

export type { Span } from './types.ts'

export const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const END_CARD_SECONDS = 2
const FINAL_CHECK_MS = 40_000
const STORYBOARD_SHARE = 0.7
const SAFETY_MS = 20_000
const SAFETY_S = 5.5
const SAFETY_BG = '#0E0E10'

export type FilmDeps = {
  buildKit?: (briefText: string, run?: Run) => Promise<BrandKit>
  checkers?: Partial<Checkers>
  hooks?: FilmHooks
  outputsDir?: string
}

export type FilmResult = {
  castUrl?: string
  decisions: Decision[]
  decisionsPath: string
  rung: number
  runDir: string
  runId: string
  slug: string
  spans: Span[]
  spendUsd: number
  stageSeconds: Record<string, number>
  /** The playing treatment: shots carry why, textZone, line and super. */
  treatment: Treatment
  tracePath: string
  videoPath: string
  wallS: number
}

/** Films in flight; a signal handler flushes each one's last rung. */
const live = new Map<string, () => boolean>()

/** Rewrites traces and decisions for each film's rung; false if none. */
export function flushLive(): boolean {
  let any = false
  for (const flush of live.values()) any = flush() || any
  return any
}

function log(slug: string, message: string) {
  if (!process.env.QUIET) console.log(`[${slug}] ${message}`)
}

function atomicWrite(path: string, data: string) {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

function atomicCopy(from: string, to: string) {
  const tmp = `${to}.tmp-${process.pid}`
  copyFileSync(from, tmp)
  renameSync(tmp, to)
}

function writeDecisions(ctx: FilmCtx): string {
  const path = join(ctx.runDir, 'decisions.json')
  atomicWrite(path, `${JSON.stringify(ctx.decisions, null, 2)}\n`)
  return path
}

function makeTimer(
  slug: string,
  stageSeconds: Record<string, number>,
  stageUsd: Record<string, number>,
  spend: () => number,
  after: () => void,
) {
  return async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now()
    const usd0 = spend()
    try {
      return await fn()
    } finally {
      const s = Math.round((performance.now() - t0) / 100) / 10
      stageSeconds[name] = s
      stageUsd[name] = Math.round((spend() - usd0) * 1000) / 1000
      log(slug, `stage ${name.padEnd(11)} ${s.toFixed(1)}s`)
      after()
    }
  }
}

async function pickConcepts(ctx: FilmCtx): Promise<Concept[]> {
  const concepts = await withStep(
    ctx.rec,
    'concepts',
    { inputs: { n: ctx.opts.concepts }, model: LLM.textModel },
    () =>
      ctx.opts.posterIdeas
        ? diverge(ctx.briefForLlm, ctx.opts.concepts, true, ctx.run)
        : filmIdeasOrDiverge(ctx.briefForLlm, ctx.opts.concepts, ctx.run),
    (cs) => ({ concepts: cs.map((c) => ({ id: c.id, title: c.title })) }),
  )
  ctx.run.state.concepts = concepts
  return concepts
}

async function selectFinalists(
  ctx: FilmCtx,
  concepts: Concept[],
): Promise<{ finalists: Concept[]; matches: Match[] }> {
  return withStep(
    ctx.rec,
    'select',
    { inputs: { field: concepts.length }, model: LLM.textModel },
    async () => {
      const field = concepts.map((concept) => ({ concept }))
      const { matches, ranked } = await tournament(
        ctx.briefForLlm,
        field,
        'Concepts',
        ctx.run,
      )
      const finalists = ranked
        .slice(0, ctx.opts.finalists)
        .map((c) => c.concept)
      for (const c of concepts) {
        c.status = finalists.includes(c) ? 'finalist' : 'eliminated'
      }
      ctx.run.emit(
        'select',
        `Finalists: ${finalists.map((c) => c.title).join(' | ')}`,
      )
      return { finalists, matches }
    },
    (r) => ({ finalists: r.finalists.map((c) => c.id) }),
  )
}

/** With under 70% of the budget left, only the top concept is boarded. */
function trimFinalists<T extends { concept: Concept }>(
  ctx: FilmCtx,
  finalists: T[],
): T[] {
  const left = ctx.deadline - Date.now()
  if (finalists.length < 2) return finalists
  if (left >= ctx.opts.budgetS * 1000 * STORYBOARD_SHARE) return finalists
  const why = `time is short: boarding only ${finalists[0]!.concept.id}`
  ctx.dropped.push(why)
  ctx.run.emit('storyboard', why)
  return finalists.slice(0, 1)
}

async function treatments(
  ctx: FilmCtx,
  concepts: Concept[],
): Promise<{ concept: Concept; treatment: Treatment }[]> {
  const out = await Promise.all(
    concepts.map(async (concept) => {
      try {
        return { concept, treatment: await writeTreatment(ctx, concept) }
      } catch (err) {
        const why = `finalist ${concept.id} dropped: ${errText(err)}`
        ctx.dropped.push(why.slice(0, 300))
        ctx.run.emit('error', why.slice(0, 300))
        return undefined
      }
    }),
  )
  const ok = out.filter((x) => x !== undefined)
  if (!ok.length) throw new Error('no finalist produced a treatment')
  return ok
}

/** 'cards' plays as 'voice' until post-production draws cards. */
function settleWords(ctx: FilmCtx, s: Signed): Signed {
  if (s.treatment.words.system !== 'cards') return s
  ctx.decide({
    decision: 'SKIPPED',
    reasons: ['cards are not drawn yet: the film plays as voice'],
    stage: 'titles',
    subject: s.concept.id,
  })
  const shots = s.treatment.shots.map(
    ({ super: _s, textZone: _z, ...x }) => x,
  )
  return { ...s, treatment: { ...s.treatment, shots } }
}

async function developFinalist(
  ctx: FilmCtx,
  s: Signed,
): Promise<Finalist | undefined> {
  const { concept, treatment } = s
  try {
    const pack = await buildPack(ctx, concept.id, treatment)
    const frames = await composeBoard(ctx, concept, treatment, pack)
    if (!frames.length) throw new Error('no frame survived')
    return { concept, frames, pack, tickets: s.tickets, treatment }
  } catch (err) {
    const why = `finalist ${concept.id} dropped: ${errText(err)}`
    ctx.dropped.push(why.slice(0, 300))
    ctx.run.emit('error', why.slice(0, 300))
    return undefined
  }
}

async function effectiveSeconds(clip: Clip): Promise<number> {
  const p = await probe(clip.path)
  return Math.min(clip.durationS, p.durationS || clip.durationS)
}

async function safeHook<T>(
  ctx: FilmCtx,
  name: string,
  stage: Decision['stage'],
  fn: (() => Promise<T>) | undefined,
): Promise<T | undefined> {
  if (!fn) return undefined
  try {
    return await fn()
  } catch (err) {
    ctx.run.emit('error', `${name} hook failed, skipped: ${errText(err)}`)
    ctx.decide({
      decision: 'SKIPPED',
      reasons: [`${name} hook failed: ${errText(err).slice(0, 300)}`],
      stage,
      subject: name,
    })
    return undefined
  }
}

export async function defaultCard(
  ctx: FilmCtx,
  endLine: string,
): Promise<EndCard> {
  const card: EndCard = {
    seconds: END_CARD_SECONDS,
    subtext: endLine,
    text: ctx.kit.name,
  }
  const bg = ctx.kit.palette[0]
  if (bg) card.bg = bg
  const logo = ctx.kit.logo
  if (logo?.path && logo.source !== 'typeset' && existsSync(logo.path)) {
    card.logoPath = logo.path
  }
  const product = ctx.kit.productRefs[0]
  if (!product || !ctx.kit.isPhysical) return card
  try {
    const path = join(ctx.runDir, 'card-product.png')
    await materialise(product, path)
    card.imagePath = path
  } catch (err) {
    ctx.run.emit('error', `end card product image skipped: ${errText(err)}`)
  }
  return card
}

function firstSentence(text: string): string {
  const line = text.trim().split(/(?<=[.!?])\s/)[0] ?? ''
  return line.length > 90 ? `${line.slice(0, 87).trimEnd()}...` : line
}

/** A local brand card film, written before any model is called. */
async function safetyFilm(ctx: FilmCtx): Promise<string> {
  const { kit } = ctx
  const bg = /^#[0-9a-f]{6}$/i.test(kit.palette[0] ?? '')
    ? kit.palette[0]!
    : SAFETY_BG
  const logo = kit.logo?.source === 'typeset' ? undefined : kit.logo?.path
  const product = kit.productRefs[0]
  const sub = firstSentence(kit.description || ctx.brief.description)
  const png = await renderCard(
    {
      bg,
      fg: pickTextColour(bg),
      height: 1920,
      title: kit.name,
      width: 1080,
      ...(sub ? { sub } : {}),
      ...(logo && existsSync(logo) ? { logoPath: logo } : {}),
      ...(product && existsSync(product) ? { imagePath: product } : {}),
    },
    join(ctx.runDir, 'safety.png'),
  )
  return stillToClip(png, join(ctx.runDir, 'safety.mp4'), {
    move: 'push',
    seconds: SAFETY_S,
  })
}

function spansOf(clips: { durationS: number; shotId: string }[]): Span[] {
  let at = 0
  return clips.map((c) => {
    const span = { durationS: c.durationS, shotId: c.shotId, startS: at }
    at += c.durationS
    return span
  })
}

/** A plain cut: clips and the default end card, no post-production. */
async function plainCut(
  ctx: FilmCtx,
  clips: Clip[],
  spans: Span[],
  card: Promise<EndCard | undefined>,
  endLine: string,
  name: string,
) {
  const outPath = join(ctx.runDir, `${name}.mp4`)
  const endCard = (await card) ?? (await defaultCard(ctx, endLine))
  const input = spans.map((s, i) => ({
    duration: s.durationS,
    path: clips[i]!.path,
  }))
  const result = await assemble({ clips: input, endCard, outPath })
  return { endCard, result }
}

async function cut(
  ctx: FilmCtx,
  plan: CutPlan,
  early: {
    overlays?: Overlay[] | undefined
    sound: Promise<SoundTracks | undefined>
    titles: Promise<EndCard | undefined>
  },
) {
  const outPath = join(ctx.runDir, 'final.mp4')
  const overlays = early.overlays
  const titled = await early.titles
  const sound: SoundTracks = { ...(await early.sound) }
  if (!sound.voice && plan.voice) sound.voice = plan.voice.timeline.voice
  const endCard = titled ?? (await defaultCard(ctx, plan.endLine))
  const clips = plan.spans.map((s, i) => ({
    duration: s.durationS,
    path: plan.clips[i]!.path,
  }))
  const base = {
    clips,
    outPath,
    ...sound,
    ...(overlays?.length ? { overlays } : {}),
  }
  try {
    const r = await assemble({ ...base, endCard })
    return { endCard, result: r }
  } catch (err) {
    ctx.run.emit('error', `assemble failed, retrying plain: ${errText(err)}`)
    ctx.decide({
      decision: 'FALLBACK',
      reasons: [`assemble failed: ${errText(err).slice(0, 300)}`, 'plain'],
      stage: 'final',
      subject: 'film',
    })
    const r = await assemble({ clips, outPath })
    return { endCard: undefined, result: r }
  }
}

async function finalCheck(
  ctx: FilmCtx,
  winner: Finalist,
  plan: CutPlan,
  videoPath: string,
) {
  const left = ctx.deadline - Date.now()
  const skip = (why: string) =>
    ctx.decide({
      decision: 'SKIPPED',
      reasons: [why],
      stage: 'final',
      subject: 'film',
    })
  if (!ctx.opts.gate) return skip('gate off')
  if (left < FINAL_CHECK_MS) {
    return skip(`final check: ${Math.round(left / 1000)}s left, needs 40s`)
  }
  const shots = plan.clips.map((c) => c.shot)
  const first = shots[0] ?? winner.treatment.shots[0]!
  const narration = shots.flatMap((s) => (s.line ? [s.line] : []))
  const supers = shots.flatMap((s) => (s.super ? [s.super] : []))
  const gctx = {
    ...gateContext(ctx, winner, first),
    shots: shots.map((s) => `${s.id}: ${s.action}`),
    ...(narration.length ? { narration } : {}),
    ...(supers.length ? { supers } : {}),
  }
  const box = await timeBox(left, () =>
    ctx.checkers.checkFinalCut(videoPath, gctx, ctx.run),
  )
  if (!box.ok) return skip(`final check: ${box.why}`)
  const v = box.value
  ctx.decide({
    decision: v.verdict,
    detail: v,
    reasons: [
      'advice only: the film ships either way',
      ...v.defects.map((d) => `${d.kind}: ${d.what}`),
    ],
    stage: 'final',
    subject: 'film',
  })
}

function counts(decisions: Decision[]) {
  const n = (stage: string, decision: string) =>
    decisions.filter((d) => d.stage === stage && d.decision === decision)
      .length
  const tickets = decisions.filter(
    (d) =>
      (d.stage === 'treatment' || d.stage === 'script') &&
      d.subject.includes('/'),
  ).length
  return {
    rejects: n('storyboard', 'REJECTED'),
    rerolls: n('storyboard', 'REROLL'),
    restages: n('storyboard', 'RESTAGE'),
    rewrites: n('treatment', 'REWRITE'),
    tickets,
  }
}

/** What a rung put on screen, for traces.json. */
type Cut = {
  cardS: number
  fromStills: boolean
  shotCap: number
  shots: Shot[]
  spans: Span[]
}

async function film(
  briefPath: string,
  opts: FilmOptions,
  deps: FilmDeps,
): Promise<FilmResult> {
  const startedAt = Date.now()
  const slug = slugFromBriefPath(briefPath)
  const briefText = readFileSync(briefPath, 'utf8')
  const brief = parseBrief(briefText)
  if (opts.transcript?.length) brief.transcript = opts.transcript
  const run = new Run(briefText, { ...opts, mode: 'film' })
  const runDir = resolve(config.runsDir, run.id)
  mkdirSync(runDir, { recursive: true })
  const outDir = join(deps.outputsDir ?? join(REPO_ROOT, 'outputs'), slug)
  const paths = {
    decisions: join(outDir, 'decisions.json'),
    trace: join(outDir, 'traces.json'),
    video: join(outDir, 'final.mp4'),
  }
  const rec = new StepRecorder()
  const stageSeconds: Record<string, number> = {}
  const stageUsd: Record<string, number> = {}
  const decisions: Decision[] = []
  let ctxRef: FilmCtx | undefined
  const spend = () => run.state.spend.usd
  const stage = makeTimer(slug, stageSeconds, stageUsd, spend, () => {
    if (ctxRef) writeDecisions(ctxRef)
  })
  log(slug, `run ${run.id}, budget ${opts.budgetS}s`)

  let concepts: Concept[] = []
  let picked: { finalists: Concept[]; matches: Match[] } | undefined
  let boards: Finalist[] = []
  let show: Showdown | undefined
  let rung = -1
  let shown: Cut | undefined
  let sheet: CallSheet | undefined

  const traceNow = () => {
    const winner = show?.winner
    return buildTrace({
      brief: relative(REPO_ROOT, resolve(briefPath)),
      extra: {
        concepts: concepts.map((c) => ({
          axis: c.axis,
          hook: c.hook,
          id: c.id,
          status: c.status,
          title: c.title,
        })),
        ...(sheet ? { callSheet: sheet } : {}),
        conceit: winner?.treatment.conceit ?? null,
        decision_counts: counts(decisions),
        decisions,
        dropped: ctxRef?.dropped ?? [],
        film: shown && {
          fromStills: shown.fromStills,
          plannedS:
            Math.round(
              (shown.spans.reduce((a, s) => a + s.durationS, 0) +
                shown.cardS) *
                100,
            ) / 100,
          rung,
          shotCap: shown.shotCap,
          shots: shown.spans.map((s, i) => {
            const shot = shown!.shots[i]!
            return {
              durationS: s.durationS,
              id: s.shotId,
              line: shot.line ?? null,
              lineWhy: shot.lineWhy ?? null,
              startS: s.startS,
              super: shot.super ?? null,
              textZone: shot.textZone ?? null,
              why: shot.why,
            }
          }),
          words: winner?.treatment.words,
        },
        finalists: boards.map((b) => ({
          frames: b.frames.map((f) => f.url),
          id: b.concept.id,
          title: b.concept.title,
        })),
        matches: { boards: show?.matches ?? [], concepts: picked?.matches },
        run_id: run.id,
        spend_usd: Math.round(run.state.spend.usd * 1000) / 1000,
        stage_seconds: stageSeconds,
        stage_usd: stageUsd,
        treatment: winner?.treatment ?? null,
        winner: winner
          ? {
              id: winner.concept.id,
              reason: show!.reason,
              title: winner.concept.title,
            }
          : null,
      },
      finishedAt: Date.now(),
      outputVideo: `outputs/${slug}/final.mp4`,
      startedAt,
      steps: rec.steps(),
    })
  }
  const flush = (): boolean => {
    mkdirSync(outDir, { recursive: true })
    atomicWrite(paths.trace, `${JSON.stringify(traceNow(), null, 2)}\n`)
    atomicWrite(paths.decisions, `${JSON.stringify(decisions, null, 2)}\n`)
    return rung >= 0
  }
  live.set(run.id, flush)

  const settleSheet = opts.callsheet
    ? startCallSheet(briefText, run)
    : undefined
  const rawKit = await stage('brand-kit', () =>
    withStep(
      rec,
      'brand-kit',
      { inputs: { brief: briefText } },
      () => (deps.buildKit ?? buildBrandKit)(briefText, run),
      (k) => ({ kit: k }),
    ),
  )
  if (settleSheet) {
    const t = brief.transcript
    sheet = await settleSheet({ kit: rawKit, ...(t ? { transcript: t } : {}) })
  }
  const kit = sheet ? kitFor(sheet, rawKit) : rawKit
  const digest = sheet ? '\n\n' + callSheetDigest(sheet) : ''
  const ctx: FilmCtx = {
    brief,
    briefForLlm: briefForLlm(briefText, kit) + digest,
    checkers: { ...realCheckers, ...deps.checkers },
    deadline: startedAt + opts.budgetS * 1000,
    decide: (d) => {
      const full: Decision = { at: new Date().toISOString(), ...d }
      decisions.push(full)
      recordTool(`decision:${d.stage}`, { subject: d.subject }, full)
    },
    decisions,
    dropped: [],
    hooks: deps.hooks ?? {},
    kit,
    opts,
    rec,
    run,
    runDir,
    slug,
    startedAt,
  }
  ctxRef = ctx
  if (sheet) {
    ctx.decide({
      decision: 'PLANNED',
      detail: sheet,
      reasons: [`lead ${sheet.lead}`, `product ${sheet.product}`,
        ...sheet.notes],
      stage: 'brand',
      subject: 'call sheet',
    })
  }

  void timeBox(SAFETY_MS, () => safetyFilm(ctx))
    .then((box) => {
      if (!box.ok) {
        run.emit('error', `safety film skipped: ${box.why}`)
        return
      }
      if (rung >= 0) return
      try {
        mkdirSync(outDir, { recursive: true })
        atomicCopy(box.value, paths.video)
        shown = {
          cardS: SAFETY_S,
          fromStills: true,
          shotCap: 0,
          shots: [],
          spans: [],
        }
        flush()
      } catch (err) {
        run.emit('error', `safety film not written: ${errText(err)}`)
      }
    })
    .catch(() => {})

  /** Each rung replaces the last; a later rung that fails keeps it. */
  const writeRung = (n: number, video: string, c: Cut) => {
    if (n <= rung) return
    mkdirSync(outDir, { recursive: true })
    atomicCopy(video, paths.video)
    rung = n
    shown = c
    const s = Math.round((Date.now() - startedAt) / 100) / 10
    ctx.decide({
      decision: 'RUNG',
      reasons: [`rung ${n} written at ${s} s`],
      stage: 'final',
      subject: 'film',
    })
    log(slug, `rung ${n} written at ${s}s`)
    flush()
  }
  const tryRung = async (n: number, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (err) {
      ctx.decide({
        decision: 'FALLBACK',
        reasons: [
          `rung ${n} failed: ${errText(err).slice(0, 300)}`,
          `rung ${rung} stays`,
        ],
        stage: 'final',
        subject: 'film',
      })
    }
  }

  try {
    concepts = await stage('concepts', () => pickConcepts(ctx))
    picked = await stage('select', () => selectFinalists(ctx, concepts))
    const written = await stage('treatment', () =>
      treatments(ctx, picked!.finalists),
    )
    let signed: Signed[]
    if (opts.signoff) {
      signed = await stage('signoff', () => signOff(ctx, written))
    } else {
      signed = written.map((w) => ({ ...w, signed: false, tickets: {} }))
      ctx.decide({
        decision: 'SKIPPED',
        reasons: ['sign-off off by flag'],
        stage: 'treatment',
        subject: 'film',
      })
    }
    const boarded = trimFinalists(ctx, signed).map((s) => settleWords(ctx, s))
    const developed = await stage('storyboard', () =>
      Promise.all(boarded.map((s) => developFinalist(ctx, s))),
    )
    boards = developed.filter((f): f is Finalist => f !== undefined)
    if (!boards.length) throw new Error('no finalist produced a storyboard')
    try {
      show = await stage('showdown', () => boardShowdown(ctx, boards))
    } catch (err) {
      const first = boards[0]!
      ctx.decide({
        decision: 'FALLBACK',
        reasons: [
          'showdown failed, kept first board',
          errText(err).slice(0, 300),
        ],
        stage: 'storyboard',
        subject: first.concept.id,
      })
      show = { matches: [], reason: 'showdown failed', winner: first }
    }
  } catch (err) {
    flush()
    live.delete(run.id)
    throw err
  }
  const winner = show.winner
  winner.concept.status = 'winner'
  const early: CutPlan = {
    clips: [],
    endLine: winner.treatment.endLine,
    frames: winner.frames,
    kit,
    runDir,
    spans: [],
    treatment: winner.treatment,
  }
  const titlesP = safeHook(
    ctx,
    'titles',
    'titles',
    ctx.hooks.titles && (() => ctx.hooks.titles!(early, ctx)),
  )

  const rung0 = tryRung(0, async () => {
    const stills = await fromStills(ctx, winner.frames, undefined, 'rung0')
    const spans = spansOf(
      stills.map((c) => ({ durationS: c.durationS, shotId: c.shot.id })),
    )
    const r = await plainCut(ctx, stills, spans, titlesP,
      winner.treatment.endLine, 'rung0')
    writeRung(0, r.result.outPath, {
      cardS: r.endCard.seconds ?? END_CARD_SECONDS,
      fromStills: true,
      shotCap: stills.length,
      shots: stills.map((c) => c.shot),
      spans,
    })
  })

  try {
    if (opts.gate) {
      const gated = await stage('gate', () => gateFrames(ctx, winner))
      if (gated.length) {
        winner.frames = gated
      } else {
        ctx.decide({
          decision: 'FALLBACK',
          reasons: ['the gate cut every still; the ungated stills go ahead'],
          stage: 'storyboard',
          subject: 'film',
        })
      }
    }

    const keptIds = new Set(winner.frames.map((f) => f.shot.id))
    const playing: Treatment = {
      ...winner.treatment,
      shots: winner.treatment.shots.filter((s) => keptIds.has(s.id)),
    }
    const voice: VoicePlan | undefined = await stage('voice', () =>
      safeHook(
        ctx,
        'voice',
        'sound',
        ctx.hooks.voice && (() => ctx.hooks.voice!(playing, ctx)),
      ),
    )
    const lengths = voice
      ? new Map(voice.timeline.shots.map((s) => [s.id, s.durationS]))
      : undefined
    const planned = spansOf(
      winner.frames.map((f) => ({
        durationS: lengths?.get(f.shot.id) ?? f.shot.durationS,
        shotId: f.shot.id,
      })),
    )
    const soundPlan: CutPlan = {
      ...early,
      frames: winner.frames,
      spans: planned,
      treatment: playing,
      ...(voice ? { voice } : {}),
    }
    const soundP = safeHook(
      ctx,
      'sound',
      'sound',
      ctx.hooks.sound && (() => ctx.hooks.sound!(soundPlan, ctx)),
    )
    const shoot = await stage('shoot', () =>
      shootFilm(ctx, winner.frames, {
        gateFor: (f) => gateContext(ctx, winner, f.shot),
        ...(lengths ? { lengths } : {}),
      }),
    )

    const seconds = await Promise.all(shoot.clips.map(effectiveSeconds))
    const spans = spansOf(
      shoot.clips.map((c, i) => ({
        durationS: seconds[i]!,
        shotId: c.shot.id,
      })),
    )
    const shotsOnScreen = shoot.clips.map((c) => c.shot)
    const plan: CutPlan = {
      clips: shoot.clips,
      endLine: winner.treatment.endLine,
      frames: winner.frames,
      kit,
      runDir,
      spans,
      treatment: playing,
      ...(voice ? { voice } : {}),
    }
    const base = {
      fromStills: shoot.fromStills,
      shotCap: shoot.shotCap,
      shots: shotsOnScreen,
      spans,
    }
    const rung1 = tryRung(1, async () => {
      const r = await plainCut(ctx, shoot.clips, spans, titlesP,
        plan.endLine, 'rung1')
      await rung0
      writeRung(1, r.result.outPath, {
        ...base,
        cardS: r.endCard.seconds ?? END_CARD_SECONDS,
      })
    })
    const overlays = await safeHook(
      ctx,
      'supers',
      'titles',
      ctx.hooks.supers && (() => ctx.hooks.supers!(plan, ctx)),
    )
    await stage('assemble', () =>
      tryRung(2, async () => {
        const a = await withStep(
          rec,
          'assemble',
          { inputs: { clips: plan.clips.map((c) => c.path) } },
          () =>
            cut(ctx, plan, {
              overlays,
              sound: soundP,
              titles: titlesP,
            }),
          (x) => ({
            durationS: x.result.probe.durationS,
            endCard: x.endCard ?? null,
            notes: x.result.notes,
          }),
        )
        await rung1
        writeRung(2, a.result.outPath, {
          ...base,
          cardS: a.endCard ? a.endCard.seconds ?? END_CARD_SECONDS : 0,
        })
      }),
    )
    await rung1
    if (rung === 2) {
      await stage('final-check', () =>
        withStep(
          rec,
          'final-check',
          { inputs: { video: paths.video } },
          () => finalCheck(ctx, winner, plan, join(runDir, 'final.mp4')),
        ),
      )
    }
  } catch (err) {
    await rung0
    ctx.decide({
      decision: 'FALLBACK',
      reasons: [`stopped: ${errText(err).slice(0, 300)}`, `rung ${rung}`],
      stage: 'final',
      subject: 'film',
    })
    flush()
    live.delete(run.id)
    throw err
  }
  await rung0
  live.delete(run.id)
  if (rung < 0) throw new Error('no rung of the film was written')

  run.state.final = { conceptId: winner.concept.id, reason: show.reason }
  writeDecisions(ctx)
  flush()
  run.emit('done', `Film written to ${paths.video}`)
  run.finish('done')
  const wallS = Math.round((Date.now() - startedAt) / 100) / 10
  log(slug, `done in ${wallS}s at rung ${rung}, ` +
    `est spend $${run.state.spend.usd.toFixed(3)}`)
  const keptIds = new Set(shown!.shots.map((s) => s.id))
  return {
    ...(winner.pack.castUrl ? { castUrl: winner.pack.castUrl } : {}),
    decisions,
    decisionsPath: paths.decisions,
    rung,
    runDir,
    runId: run.id,
    slug,
    spans: shown!.spans,
    spendUsd: run.state.spend.usd,
    stageSeconds,
    tracePath: paths.trace,
    treatment: {
      ...winner.treatment,
      shots: winner.treatment.shots.filter((s) => keptIds.has(s.id)),
    },
    videoPath: paths.video,
    wallS,
  }
}

export async function runFilm(
  briefPath: string,
  opts: Partial<FilmOptions> = {},
  deps: FilmDeps = {},
): Promise<FilmResult> {
  const slug = slugFromBriefPath(briefPath)
  try {
    return await film(briefPath, { ...defaultFilmOptions, ...opts }, deps)
  } catch (err) {
    throw new Error(`${slug}: ${errText(err).split('\n')[0]}`)
  }
}

/** Several briefs at once; they share the one fal limiter. */
export function runFilms(
  briefPaths: string[],
  opts: Partial<FilmOptions> = {},
  deps: FilmDeps = {},
): Promise<PromiseSettledResult<FilmResult>[]> {
  return Promise.allSettled(briefPaths.map((p) => runFilm(p, opts, deps)))
}
