import type { Concept } from '../types.ts'
import {
  checkClip,
  checkFinalCut,
  checkFrame,
  checkTreatment,
  type ShotTicket,
  type Treatment as GateTreatment,
} from './gate.ts'
import {
  checkScript,
  type LineTicket,
  rewriteNote,
  type ScriptInput,
} from './script.ts'
import { claimsOf } from './prompts.ts'
import { timeBox, withStep } from './steps.ts'
import { writeTreatment } from './treatment.ts'
import type { Checkers, FilmCtx, Shot, Treatment } from './types.ts'

export const realCheckers: Checkers = {
  checkClip,
  checkFinalCut,
  checkFrame,
  checkScript,
  checkTreatment,
}

const SIGNOFF_MS = 60_000
const MIN_SHOTS = 3
const MIN_SHOT_S = 2.5
const MAX_SHOT_S = 6
const MIN_TOTAL_S = 12
const MAX_TOTAL_S = 20

export type Signed = {
  concept: Concept
  signed: boolean
  tickets: Record<string, ShotTicket>
  treatment: Treatment
}

type Checked = { lines: LineTicket[]; shots: ShotTicket[] }

export function toGateTreatment(t: Treatment): GateTreatment {
  return {
    conceit: t.conceit,
    endLine: t.endLine,
    look: t.look,
    shots: t.shots.map((s) => ({
      action: s.action,
      id: s.id,
      motion: s.motion,
      product: s.product,
      setting: s.setting,
      size: s.size,
      why: s.why,
      ...(s.line ? { line: s.line } : {}),
      ...(s.super ? { super: s.super } : {}),
    })),
  }
}

export function toScriptInput(ctx: FilmCtx, t: Treatment): ScriptInput {
  const claims = claimsOf(ctx.kit)
  const brand = {
    description: ctx.kit.description,
    mustNotInvent: ctx.kit.mustNotInvent,
    name: ctx.kit.name,
    tone: ctx.kit.tone,
    ...(claims.length ? { claims } : {}),
  }
  return {
    brand,
    briefText: ctx.brief.raw,
    conceit: t.conceit,
    endLine: t.endLine,
    shots: t.shots.map((s) => ({
      action: s.action,
      durationS: s.durationS,
      id: s.id,
      why: s.why,
      ...(s.line ? { line: s.line } : {}),
      ...(s.super ? { super: s.super } : {}),
    })),
  }
}

function needsWork(c: Checked): boolean {
  return (
    c.shots.some((t) => t.decision !== 'APPROVED') ||
    c.lines.some((t) => t.decision !== 'KEEP')
  )
}

function noteFor(ctx: FilmCtx, c: Checked): string {
  const shots = c.shots
    .filter((t) => t.decision !== 'APPROVED')
    .map(
      (t) =>
        `- ${t.shotId}: ${t.decision}. ` +
        `${t.note ?? t.because.join('; ')}`.trim(),
    )
  const lines = rewriteNote(c.lines, claimsOf(ctx.kit))
  return [...shots, lines].filter(Boolean).join('\n')
}

/** Stretches shots inside 2.5 to 6 s until the total is 12 to 20 s. */
export function stretch(shots: Shot[]): Shot[] {
  const total = shots.reduce((a, s) => a + s.durationS, 0)
  const goal = Math.min(MAX_TOTAL_S, Math.max(MIN_TOTAL_S, total))
  if (goal === total || !total) return shots
  let out = shots
  for (let i = 0; i < 4; i++) {
    const now = out.reduce((a, s) => a + s.durationS, 0)
    if (Math.abs(now - goal) < 0.01) break
    const k = goal / now
    out = out.map((s) => ({
      ...s,
      durationS:
        Math.round(
          Math.min(MAX_SHOT_S, Math.max(MIN_SHOT_S, s.durationS * k)) * 10,
        ) / 10,
    }))
  }
  return out
}

function record(
  ctx: FilmCtx,
  cid: string,
  c: Checked,
  round: number,
  locked: boolean,
) {
  for (const t of c.shots) {
    ctx.decide({
      decision: t.decision,
      detail: { round, ticket: t },
      reasons: [...t.because, ...(t.note ? [t.note] : [])],
      stage: 'treatment',
      subject: `${cid}/${t.shotId}`,
    })
  }
  for (const t of c.lines) {
    const advice = locked && t.decision !== 'KEEP'
    ctx.decide({
      decision: t.decision,
      detail: { advice, round, ticket: t },
      reasons: advice
        ? ['supplied words are locked', ...t.reasons]
        : t.reasons,
      stage: 'script',
      subject: `${cid}/${t.ref}/${t.kind}`,
    })
  }
}

/** Code's last word: unsigned shots go, unsigned lines fall silent. */
export function applyTickets(t: Treatment, c: Checked): Treatment {
  const shotOk = new Map(c.shots.map((x) => [x.shotId, x.decision]))
  const dropLine = new Set(
    c.lines
      .filter((x) => x.decision !== 'KEEP' && x.kind !== 'end')
      .map((x) => `${x.ref}/${x.kind}`),
  )
  const shots = t.shots
    .filter((s) => (shotOk.get(s.id) ?? 'APPROVED') === 'APPROVED')
    .map((s) => {
      const out: Shot = { ...s }
      if (dropLine.has(`${s.id}/line`)) {
        delete out.line
        delete out.lineWhy
      }
      if (dropLine.has(`${s.id}/super`)) {
        delete out.super
        delete out.textZone
      }
      return out
    })
  return { ...t, shots: stretch(shots) }
}

async function check(
  ctx: FilmCtx,
  t: Treatment,
  leftMs: () => number,
): Promise<Checked | string> {
  const gate = { brandName: ctx.kit.name, conceit: t.conceit }
  const [shots, lines] = await Promise.all([
    timeBox(leftMs(), () =>
      ctx.checkers.checkTreatment(toGateTreatment(t), gate, ctx.run),
    ),
    timeBox(leftMs(), () =>
      ctx.checkers.checkScript(toScriptInput(ctx, t), ctx.run),
    ),
  ])
  if (!shots.ok) return `treatment check: ${shots.why}`
  if (!lines.ok) return `script check: ${lines.why}`
  return { lines: lines.value.tickets, shots: shots.value.tickets }
}

async function signOne(
  ctx: FilmCtx,
  concept: Concept,
  first: Treatment,
  leftMs: () => number,
): Promise<Signed | undefined> {
  const cid = concept.id
  const skipped = (why: string, t: Treatment): Signed => {
    ctx.decide({
      decision: 'SKIPPED',
      reasons: [why, 'went ahead unsigned'],
      stage: 'treatment',
      subject: cid,
    })
    return { concept, signed: false, tickets: {}, treatment: t }
  }
  const one = await check(ctx, first, leftMs)
  if (typeof one === 'string') return skipped(one, first)
  record(ctx, cid, one, 1, first.locked)
  let t = first
  let last = one
  if (first.locked || !needsWork(one)) {
    if (first.locked) {
      ctx.decide({
        decision: 'KEEP',
        reasons: ['supplied words are locked: tickets are advice only'],
        stage: 'script',
        subject: cid,
      })
    }
    return { concept, signed: true, tickets: byShot(one), treatment: first }
  }
  const redo = await timeBox(leftMs(), () =>
    writeTreatment(ctx, concept, {
      note: noteFor(ctx, one),
      previous: first,
    }),
  )
  if (!redo.ok) return skipped(`rewrite: ${redo.why}`, first)
  ctx.decide({
    decision: 'REWRITE',
    reasons: [noteFor(ctx, one)],
    stage: 'treatment',
    subject: cid,
  })
  t = redo.value
  const two = await check(ctx, t, leftMs)
  if (typeof two === 'string') return skipped(two, t)
  record(ctx, cid, two, 2, false)
  last = two
  const end = two.lines.find((x) => x.kind === 'end')
  if (end && end.decision !== 'KEEP') {
    ctx.decide({
      decision: 'KEEP',
      reasons: ['kept unsigned: the end line is never removed'],
      stage: 'script',
      subject: `${cid}/end`,
    })
  }
  const cut = applyTickets(t, two)
  if (cut.shots.length < MIN_SHOTS) {
    ctx.decide({
      decision: 'REJECTED',
      reasons: [`only ${cut.shots.length} shot(s) signed: finalist is out`],
      stage: 'treatment',
      subject: cid,
    })
    return undefined
  }
  ctx.decide({
    decision: 'SIGN-OFF',
    detail: { shots: cut.shots.map((s) => s.id) },
    reasons: [`${cut.shots.length} of ${t.shots.length} shots signed`],
    stage: 'treatment',
    subject: cid,
  })
  return { concept, signed: true, tickets: byShot(last), treatment: cut }
}

function byShot(c: Checked): Record<string, ShotTicket> {
  return Object.fromEntries(c.shots.map((t) => [t.shotId, t]))
}

/** The producer reads every finalist before any still is paid for. */
export function signOff(
  ctx: FilmCtx,
  finalists: { concept: Concept; treatment: Treatment }[],
): Promise<Signed[]> {
  const until = Date.now() + SIGNOFF_MS
  const leftMs = () => until - Date.now()
  return withStep(
    ctx.rec,
    'signoff',
    { inputs: { finalists: finalists.map((f) => f.concept.id) } },
    async () => {
      const signed = await Promise.all(
        finalists.map((f) => signOne(ctx, f.concept, f.treatment, leftMs)),
      )
      const kept = signed.filter((s): s is Signed => s !== undefined)
      if (kept.length) return kept
      const best = finalists[0]!
      ctx.decide({
        decision: 'FALLBACK',
        reasons: ['every finalist failed sign-off; the best goes unsigned'],
        stage: 'treatment',
        subject: best.concept.id,
      })
      return [{ ...best, signed: false, tickets: {} }]
    },
    (s) => ({
      kept: s.map((x) => ({ id: x.concept.id, signed: x.signed })),
    }),
  )
}
