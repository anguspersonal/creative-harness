import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

import { completeJson } from '../llm.ts'
import { GATE_LLM } from '../models.ts'
import type { Run } from '../trace.ts'
import {
  AUDIT_SYSTEM,
  auditPrompt,
  CUT_SYSTEM,
  cropReaderPrompt,
  cutPrompt,
  HANDS_SYSTEM,
  handsPrompt,
  MOTION_SYSTEM,
  motionPrompt,
  READER_SYSTEM,
  readerPrompt,
  type Size,
  TREATMENT_SYSTEM,
  treatmentPrompt,
} from './gate-prompts.ts'
import { FFMPEG, probe, runCmd, tail } from './probe.ts'
import { toLocal, toUrl } from './upload.ts'

export type DefectKind =
  | 'anatomy'
  | 'cliche'
  | 'composition'
  | 'continuity'
  | 'identity'
  | 'intent'
  | 'layout'
  | 'motion'
  | 'plausibility'
  | 'product'
  | 'sound'
  | 'text'
export type FixRoute = 'cut' | 'remix' | 'reroll' | 'reshoot' | 'restage'
export type Defect = {
  n: number
  kind: DefectKind
  where: string
  what: string
  why: string
  fix: FixRoute
}
export type SeenText = {
  text: string
  where: string
  onProduct: boolean
  legible: boolean
  heightPct: number
}
export type PxBox = { x0: number; x1: number; y0: number; y1: number }
export type KeepClear = { kind: 'hand' | 'head' | 'product'; box: PxBox }
export type Delivered = { item: string; seen: boolean; where: string }
export type Verdict = {
  verdict: 'SIGN-OFF' | 'REJECTED'
  impression: string
  defects: Defect[]
  advisories: string[]
  textSeen: SeenText[]
  delivered: Delivered[]
  keepClear: KeepClear[]
  frameSize: { height: number; width: number }
  model: string
  ms: number
}
export type GateContext = {
  brandName: string
  allowedText: string[]
  productRef?: string
  productDescription?: string
  castSheet?: string
  castDescription?: string
  shotIntent?: string
  shotWhy?: string
  conceit?: string | null
  mustShow?: string[]
  textBox?: PxBox
}
export type TreatmentShot = {
  id: string
  size?: string
  setting: string
  action: string
  product: string
  motion?: string
  why?: string
  line?: string
  super?: string
}
export type Treatment = {
  title?: string
  conceit?: string | null
  look?: string
  endLine?: string
  shots: TreatmentShot[]
}
export type ShotTicket = {
  shotId: string
  decision: 'APPROVED' | 'REWRITE' | 'CUT'
  job: string
  because: string[]
  realLife: string
  ifCut: string
  mustShow: string[]
  note?: string
}
type Medium = 'clip' | 'cut' | 'frame'

// Line-box height as a share of frame height. Calibrated 28/11/2026 on the
// refpack fixtures: wide-shot carton wordmarks measured 0.31 to 0.55 and must
// block; the garbled "1 Litre" lines measured 0.19 to 0.28 and are mush.
export const MIN_TEXT_HEIGHT_PCT = 0.3
// Only severity 3 ("a client sees it at once") blocks; the model's 2s were
// mostly styling choices on the fixtures (dirt on a mechanic's hands).
const BLOCKS = 3
const CROP_PAD = 0.15
const CROP_HEIGHT_PX = 1024
const HAND_PAD = 0.4
const HAND_HEIGHT_PX = 512
const MAX_HAND_CROPS = 4
const CALL_TIMEOUT_MS = 240_000

const KINDS = [
  'anatomy',
  'cliche',
  'composition',
  'continuity',
  'identity',
  'intent',
  'layout',
  'motion',
  'plausibility',
  'product',
  'sound',
  'text',
] as const

const num = z.coerce.number()
const str = z.string().default('')
const flag = (d: boolean) => z.boolean().default(d)
const Place = z.object({ what: str, where: str })

const PxBoxSchema = z.object({ x0: num, x1: num, y0: num, y1: num })

const TextSchema = z.object({
  bottom: num.min(0),
  garbled: flag(false),
  legible: z.boolean(),
  mirrored: flag(false),
  onProduct: z.boolean(),
  text: z.string(),
  top: num.min(0),
  where: str,
})

export const ReadSchema = z.object({
  productBox: PxBoxSchema.nullable().default(null),
  texts: z.array(TextSchema),
})

const RawDefectSchema = z.object({
  kind: z.enum(KINDS),
  severity: num.int().min(1).max(3),
  what: z.string(),
  where: z.string(),
  why: z.string(),
})

const HandSchema = z.object({
  arm: z.enum(['left', 'right', 'none', 'unclear']),
  box: PxBoxSchema.nullable().default(null),
  entersFrom: str,
  fingers: num.int().min(0),
  gripCarries: flag(true),
  holds: str,
  where: str,
})

export const AuditSchema = z.object({
  advisories: z.array(z.string()).default([]),
  background: z.array(Place).default([]),
  checks: z
    .array(z.object({ item: str, seen: z.boolean(), where: str }))
    .default([]),
  defects: z.array(RawDefectSchema),
  impression: z.string(),
  light: z.object({ consistent: flag(true), note: str }).default({}),
  looseParts: z.array(Place),
  people: z.array(
    z.object({
      hands: z.array(HandSchema),
      head: PxBoxSchema.nullable().default(null),
      who: str,
    }),
  ),
  product: PxBoxSchema.nullable().default(null),
  productState: z
    .object({
      note: str,
      problem: str,
      scaleOk: flag(true),
      works: flag(true),
    })
    .nullable()
    .default(null),
  story: z.object({
    cause: str,
    causeVisible: flag(true),
    coveredByConceit: flag(false),
    happening: str,
    realLife: z.boolean(),
    why: str,
  }),
  supports: z
    .array(
      z.object({
        floats: flag(false),
        heldBy: str,
        mergesWithHand: flag(false),
        object: str,
        sinks: flag(false),
      }),
    )
    .default([]),
})
export type Audit = z.infer<typeof AuditSchema>

const HandsSchema = z.object({
  crops: z.array(
    z.object({
      fingers: z.array(num.int()).default([]),
      hands: num.int().min(0),
      joinsArm: z.array(z.boolean()).default([]),
      loose: flag(false),
      note: str,
    }),
  ),
})

const MotionSchema = z.object({
  actionCompletes: flag(true),
  advisories: z.array(z.string()).default([]),
  appears: z.array(Place).default([]),
  decays: z.array(Place).default([]),
  frozen: flag(false),
  impression: str,
  morphs: z.array(Place).default([]),
  passesThrough: z.array(Place).default([]),
  reverses: flag(false),
  vanishes: z.array(Place).default([]),
})

export const CutSchema = z.object({
  advisories: z.array(z.string()).default([]),
  defects: z.array(RawDefectSchema),
  heard: z.object({
    music: str,
    sound: str,
    speech: z.array(z.string()).default([]),
  }),
  impression: z.string(),
  saw: str,
  texts: z.array(TextSchema).default([]),
})

const TreatmentAnswerSchema = z.object({
  advisories: z.array(z.string()).default([]),
  impression: str,
  payoffNote: str,
  paysOff: flag(true),
  shots: z.array(
    z.object({
      brandReason: str,
      change: str,
      coveredByConceit: flag(false),
      followNote: str,
      followsFromPrevious: flag(true),
      id: z.string(),
      ifCut: str,
      job: str,
      mustShow: z.array(z.string()).default([]),
      otherReasons: z
        .array(z.object({ kind: str, text: str }))
        .default([]),
      productUsed: flag(true),
      realLife: z.boolean(),
      realLifeWhy: str,
      storyReason: str,
      strength: num.min(1).max(5).default(3),
    }),
  ),
})

type Raw = z.infer<typeof RawDefectSchema> & { fix?: FixRoute }
type Read = z.infer<typeof ReadSchema>
type Facts = { advisories: string[]; delivered: Delivered[]; raws: Raw[] }

const RENDER_KINDS = new Set<DefectKind>([
  'anatomy',
  'composition',
  'identity',
  'intent',
  'product',
  'text',
])

export function fixRoute(
  kind: DefectKind,
  attempt = 1,
  medium: Medium = 'frame',
): FixRoute {
  if (kind === 'continuity' || kind === 'cliche') return 'cut'
  if (kind === 'sound') return 'remix'
  if (kind === 'motion') return 'reshoot'
  if (kind === 'plausibility' || kind === 'layout') return 'restage'
  if (medium === 'clip' && RENDER_KINDS.has(kind)) return 'reshoot'
  return attempt >= 2 ? 'restage' : 'reroll'
}

function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean)
}

// A run-together word passes when it splits into allowed words ("1Litre").
function splits(word: string, allowed: Set<string>): boolean {
  const ok = [true]
  for (let end = 1; end <= word.length; end++) {
    ok[end] = false
    for (let start = 0; start < end; start++) {
      if (ok[start] && allowed.has(word.slice(start, end))) {
        ok[end] = true
        break
      }
    }
  }
  return ok[word.length] === true
}

function wrongText(s: SeenText, allowed: Set<string>): boolean {
  const w = words(s.text)
  return w.some((x) => !isSymbol(x) && !splits(x, allowed))
}

// Readers write pack symbols (the EU estimated-quantity mark, a registered
// mark) as a lone letter, so single letters are not proof-read.
function isSymbol(token: string): boolean {
  return token.length === 1 && /\p{L}/u.test(token)
}

function blocking(s: SeenText): boolean {
  return s.legible && s.heightPct >= MIN_TEXT_HEIGHT_PCT
}

function byWeight(a: SeenText, b: SeenText): number {
  if (a.onProduct !== b.onProduct) return a.onProduct ? -1 : 1
  return b.heightPct - a.heightPct
}

function textRaws(seen: SeenText[], allowed: string[]): Raw[] {
  const ok = new Set(allowed.flatMap(words))
  const done = new Set<string>()
  const out: Raw[] = []
  for (const s of [...seen].sort(byWeight)) {
    if (!blocking(s) || !wrongText(s, ok)) continue
    const key = words(s.text).join(' ')
    if (done.has(key)) continue
    done.add(key)
    out.push({
      kind: 'text',
      severity: 3,
      what: `Text reads "${s.text}", which is not on the allowed list.`,
      where: s.where,
      why: s.onProduct
        ? 'Garbled or invented lettering on the product; a client sees it.'
        : 'Invented text in frame reads as AI output.',
    })
  }
  return out.sort((a, b) => Number(isProduct(b)) - Number(isProduct(a)))
}

function isProduct(r: Raw): boolean {
  return r.why.startsWith('Garbled')
}

function number(raws: Raw[], attempt: number, medium: Medium): Defect[] {
  return [...raws]
    .sort((a, b) => b.severity - a.severity)
    .map((r, i) => ({
      fix: r.fix ?? fixRoute(r.kind, attempt, medium),
      kind: r.kind,
      n: i + 1,
      what: r.what,
      where: r.where,
      why: r.why,
    }))
}

export function proofText(seen: SeenText[], allowed: string[]): Defect[] {
  return number(textRaws(seen, allowed), 1, 'frame')
}

function smallTextNotes(seen: SeenText[], allowed: string[]): string[] {
  const ok = new Set(allowed.flatMap(words))
  return seen
    .filter((s) => s.legible && !blocking(s) && wrongText(s, ok))
    .map((s) => `Small text at ${s.where} reads "${s.text}" ` +
      `(${s.heightPct}% of frame height, below the phone-size threshold).`)
}

function toSeen(
  t: z.infer<typeof TextSchema>,
  frameRows: number,
  scale = 1,
): SeenText {
  const rows = Math.max(0, t.bottom - t.top)
  return {
    heightPct: Math.round((rows / frameRows) * scale * 10_000) / 100,
    legible: t.legible || t.garbled || t.mirrored,
    onProduct: t.onProduct,
    text: t.mirrored ? `${t.text} [mirrored]` : t.text,
    where: t.where,
  }
}

const anatomy = (where: string, what: string, why: string): Raw => ({
  kind: 'anatomy',
  severity: 3,
  what,
  where,
  why,
})

/** Turn the model's literal fact list into defects. The rules live here. */
export function factDefects(scan: Audit, mustShow: string[] = []): Facts {
  const raws: Raw[] = []
  const advisories: string[] = []
  for (const p of scan.people) {
    if (p.hands.length > 2) {
      raws.push(anatomy(
        p.who || 'person',
        `${p.who || 'One person'} shows ${p.hands.length} hands: ` +
          p.hands.map((h) => h.where).join('; '),
        'A person with more than two hands; a client sees it at once.',
      ))
    }
    for (const h of p.hands) {
      if (h.fingers > 5) {
        raws.push(anatomy(h.where, `Hand shows ${h.fingers} fingers.`,
          'More than five fingers.'))
      }
      if (h.arm === 'none') {
        raws.push(anatomy(h.where, 'Hand joins no arm.',
          'A hand with no arm is a render fault.'))
      }
      if (!h.gripCarries) {
        advisories.push(`${h.where}: grip may not carry ${h.holds}.`)
      }
    }
  }
  for (const l of scan.looseParts) {
    raws.push(anatomy(l.where, `Loose ${l.what} joins no body.`,
      'A body part with no body; a client sees it at once.'))
  }
  for (const s of scan.supports) {
    const fault = [
      s.floats && 'floats',
      s.sinks && 'sinks into the surface',
      s.mergesWithHand && 'merges with a hand',
    ].filter(Boolean)
    if (fault.length) {
      raws.push(anatomy(s.object, `${s.object} ${fault.join(', ')}.`,
        'An object that defies physics.'))
    }
  }
  const ps = scan.productState
  if (ps && !ps.works) {
    raws.push({
      kind: 'product',
      severity: 3,
      what: ps.problem || 'The product does not work as a buyer expects.',
      where: 'product',
      why: 'A buyer would not trust a product shown failing.',
    })
  }
  if (ps && !ps.scaleOk) {
    raws.push({
      kind: 'product',
      severity: 3,
      what: `Product size is wrong: ${ps.note}`,
      where: 'product',
      why: 'Wrong scale against a hand reads as fake.',
    })
  }
  if (!scan.light.consistent) advisories.push(`Light: ${scan.light.note}`)
  for (const b of scan.background) {
    advisories.push(`Background: ${b.what} (${b.where})`)
  }
  const st = scan.story
  if (!st.realLife && !st.coveredByConceit) {
    raws.push({
      kind: 'plausibility',
      severity: 3,
      what: `${st.happening}: would not happen this way in real life ` +
        `(cause: ${st.cause || 'none visible'}; why now: ${st.why || 'none'}).`,
      where: 'whole frame',
      why: 'A producer would not pay for an action with no real cause.',
    })
  }
  if (!st.causeVisible) {
    advisories.push(`No visible cause for: ${st.happening}`)
  }
  for (const d of scan.defects) {
    if (d.severity >= BLOCKS && d.kind !== 'text') raws.push(d)
    else advisories.push(`${d.where}: ${d.what}`)
  }
  const delivered = mustShow.map((item, i) => {
    const c = scan.checks[i]
    return { item, seen: c?.seen ?? false, where: c?.where ?? '' }
  })
  for (const d of delivered.filter((x) => !x.seen)) {
    raws.push({
      kind: 'intent',
      severity: 3,
      what: `Not visible: ${d.item}`,
      where: 'whole frame',
      why: 'The shot does not deliver what its sign-off asked for.',
    })
  }
  return { advisories, delivered, raws }
}

async function ffmpeg(args: string[]): Promise<void> {
  const r = await runCmd([FFMPEG, '-y', '-loglevel', 'error', ...args], 60_000)
  if (r.code !== 0) throw new Error(`ffmpeg failed:\n${tail(r.stderr)}`)
}

type Crop = { heightFrac: number; path: string; size: Size }

async function crop(
  local: string,
  frame: Size,
  box: PxBox,
  pad: number,
  rows: number,
  dir: string,
): Promise<Crop> {
  const bw = Math.max(1, box.x1 - box.x0)
  const bh = Math.max(1, box.y1 - box.y0)
  const clamp = (v: number, max: number) =>
    Math.round(Math.min(max, Math.max(0, v)))
  const x0 = clamp(box.x0 - bw * pad, frame.width)
  const y0 = clamp(box.y0 - bh * pad, frame.height)
  const x1 = clamp(box.x1 + bw * pad, frame.width)
  const y1 = clamp(box.y1 + bh * pad, frame.height)
  const w = Math.max(16, x1 - x0)
  const h = Math.max(16, y1 - y0)
  const path = join(dir, `crop-${crypto.randomUUID()}.png`)
  await ffmpeg([
    ...['-i', local],
    '-vf',
    `crop=${w}:${h}:${x0}:${y0},scale=-2:${rows}:flags=lanczos`,
    ...['-frames:v', '1', path],
  ])
  const p = await probe(path)
  return {
    heightFrac: h / frame.height,
    path,
    size: { height: p.height || rows, width: p.width || rows },
  }
}

export async function extractFrames(
  clipPath: string,
  dir: string,
): Promise<string[]> {
  const { durationS } = await probe(clipPath)
  const times = [
    Math.min(0.1, durationS / 2),
    durationS / 2,
    Math.max(0, durationS - 0.1),
  ]
  const tag = crypto.randomUUID()
  const out: string[] = []
  for (const [i, t] of times.entries()) {
    const path = join(dir, `frame-${tag}-${i}.png`)
    await ffmpeg([
      ...['-ss', t.toFixed(3), '-i', clipPath],
      ...['-frames:v', '1', path],
    ])
    if (!existsSync(path)) {
      await ffmpeg([
        ...['-sseof', '-0.3', '-i', clipPath],
        ...['-frames:v', '1', path],
      ])
    }
    out.push(path)
  }
  return out
}

const needsReasoning = (model: string) => /gemini-3/.test(model)

function pick(model: string) {
  return needsReasoning(model) ? { model, reasoning: true } : { model }
}

function vision<S extends z.ZodTypeAny>(
  task: string,
  system: string,
  prompt: string,
  imageUrls: string[],
  schema: S,
  run?: Run,
): Promise<z.infer<S>> {
  return completeJson(
    {
      imageUrls,
      maxTokens: 8000,
      ...pick(GATE_LLM.frameModel),
      prompt,
      system,
      task,
      temperature: 0,
      timeoutMs: CALL_TIMEOUT_MS,
    },
    schema,
    run,
  )
}

function debug(label: string, data: unknown): void {
  if (process.env.GATE_DEBUG) {
    console.error(`[gate] ${label} ${JSON.stringify(data)}`)
  }
}

type Refs = { cast?: string | undefined; product?: string | undefined }

async function refUrls(ctx: GateContext): Promise<Refs> {
  const [product, cast] = await Promise.all([
    ctx.productRef ? toUrl(ctx.productRef) : undefined,
    ctx.castSheet ? toUrl(ctx.castSheet) : undefined,
  ])
  return { cast, product }
}

type Shot = {
  local: string
  size: Size
  url: string
}

async function readFrame(
  shot: Shot,
  dir: string,
  run?: Run,
): Promise<SeenText[]> {
  const full: Read = await vision('gate.read', READER_SYSTEM,
    readerPrompt(shot.size), [shot.url], ReadSchema, run)
  debug('read', full)
  const rows = shot.size.height
  const seen = full.texts.map((t) => toSeen(t, rows))
  if (!full.productBox) return seen
  const c = await crop(shot.local, shot.size, full.productBox, CROP_PAD,
    CROP_HEIGHT_PX, dir)
  const zoom: Read = await vision('gate.read', READER_SYSTEM,
    cropReaderPrompt(c.size), [await toUrl(c.path)], ReadSchema, run)
  debug('crop read', zoom)
  if (zoom.texts.length === 0) return seen
  const onCrop = zoom.texts.map((t) =>
    toSeen({ ...t, onProduct: true, where: `product: ${t.where}` },
      c.size.height, c.heightFrac))
  return [...seen.filter((s) => !s.onProduct), ...onCrop]
}

function overlaps(hands: { box: PxBox | null }[], pad: number): boolean {
  const grown = hands.map(({ box }) => {
    const b = box!
    const w = (b.x1 - b.x0) * pad
    const h = (b.y1 - b.y0) * pad
    return { x0: b.x0 - w, x1: b.x1 + w, y0: b.y0 - h, y1: b.y1 + h }
  })
  return grown.some((a, i) =>
    grown.slice(i + 1).some((b) =>
      a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1))
}

async function checkHands(
  shot: Shot,
  scan: Audit,
  dir: string,
  run?: Run,
): Promise<Raw[]> {
  const hands = scan.people
    .flatMap((p) => p.hands)
    .filter((h) => h.box && h.box.x1 > h.box.x0 && h.box.y1 > h.box.y0)
    .slice(0, MAX_HAND_CROPS)
  if (hands.length === 0) return []
  const crops = await Promise.all(hands.map((h) =>
    crop(shot.local, shot.size, h.box!, HAND_PAD, HAND_HEIGHT_PX, dir)))
  const urls = await Promise.all(crops.map((c) => toUrl(c.path)))
  const res = await vision('gate.hands', HANDS_SYSTEM,
    handsPrompt(urls.length), urls, HandsSchema, run)
  debug('hands', res)
  const raws: Raw[] = []
  const counted = res.crops.reduce((n, c) => n + c.hands, 0)
  if (counted > 2 && counted > hands.length && !overlaps(hands, HAND_PAD)) {
    raws.push(anatomy('hand close-ups',
      `Close-ups count ${counted} hands where the frame shows ` +
        `${hands.length}: ${res.crops.map((c) => c.note).join(' ')}`,
      'An extra hand; a client sees it at once.'))
  }
  res.crops.forEach((c, i) => {
    const where = `${hands[i]?.where ?? `hand ${i + 1}`} (close-up)`
    const extra = c.fingers.find((f) => f > 5)
    if (extra) {
      raws.push(anatomy(where, `Close-up shows a hand with ${extra} fingers.`,
        'More than five fingers.'))
    }
    if (c.joinsArm.some((j) => !j)) {
      raws.push(anatomy(where, 'Close-up shows a hand that joins no arm.',
        'A hand with no arm is a render fault.'))
    }
    if (c.loose) {
      raws.push(anatomy(where, `Close-up shows a loose part: ${c.note}`,
        'A body part with no body.'))
    }
  })
  return raws
}

type Judged = {
  advisories: string[]
  delivered: Delivered[]
  frameSize?: { height: number; width: number }
  keepClear?: KeepClear[]
  impression: string
  raws: Raw[]
  textSeen: SeenText[]
}

export function textClash(
  text: PxBox,
  keepClear: KeepClear[],
  frameWidth: number,
  padPct = 0.03,
): KeepClear[] {
  const pad = frameWidth * padPct
  return keepClear.filter(
    ({ box: b }) =>
      text.x0 < b.x1 + pad &&
      text.x1 > b.x0 - pad &&
      text.y0 < b.y1 + pad &&
      text.y1 > b.y0 - pad,
  )
}

function keepClearOf(scan: Audit): KeepClear[] {
  const out: KeepClear[] = []
  for (const p of scan.people) {
    if (p.head) out.push({ box: p.head, kind: 'head' })
    for (const h of p.hands) if (h.box) out.push({ box: h.box, kind: 'hand' })
  }
  if (scan.product) out.push({ box: scan.product, kind: 'product' })
  return out
}

function layoutRaws(
  text: PxBox | undefined,
  keep: KeepClear[],
  width: number,
): Raw[] {
  if (!text) return []
  return textClash(text, keep, width).map(({ box: b, kind }) => ({
    kind: 'layout',
    severity: 3,
    what: `The text box covers or crowds the ${kind} at x ${b.x0}..${b.x1}, ` +
      `y ${b.y0}..${b.y1}.`,
    where: `text box x ${text.x0}..${text.x1}, y ${text.y0}..${text.y1}`,
    why: `Type over a ${kind} hides what the shot exists to show.`,
  }))
}

async function judgeFrame(
  frame: string,
  ctx: GateContext,
  refs: Refs,
  dir: string,
  run?: Run,
): Promise<Judged> {
  const [url, local] = await Promise.all([toUrl(frame), toLocal(frame, dir)])
  const p = await probe(local)
  const shot: Shot = {
    local,
    size: { height: p.height || 1920, width: p.width || 1080 },
    url,
  }
  const scanned = async () => {
    const images = [url, refs.product, refs.cast].filter(
      (u): u is string => Boolean(u),
    )
    const prompt = auditPrompt(shot.size, {
      cast: Boolean(refs.cast),
      castDescription: ctx.castDescription,
      checks: ctx.mustShow,
      conceit: ctx.conceit,
      product: Boolean(refs.product),
      productDescription: ctx.productDescription,
      shotIntent: ctx.shotIntent,
      shotWhy: ctx.shotWhy,
    })
    const scan: Audit = await vision('gate.audit', AUDIT_SYSTEM, prompt,
      images, AuditSchema, run)
    debug('scan', scan)
    return { hands: await checkHands(shot, scan, dir, run), scan }
  }
  const [textSeen, { hands, scan }] = await Promise.all([
    readFrame(shot, dir, run),
    scanned(),
  ])
  const facts = factDefects(scan, ctx.mustShow)
  const keepClear = keepClearOf(scan)
  return {
    advisories: [
      ...scan.advisories,
      ...facts.advisories,
      ...smallTextNotes(textSeen, ctx.allowedText),
    ],
    delivered: facts.delivered,
    frameSize: shot.size,
    impression: scan.impression,
    keepClear,
    raws: [
      ...textRaws(textSeen, ctx.allowedText),
      ...facts.raws,
      ...hands,
      ...layoutRaws(ctx.textBox, keepClear, shot.size.width),
    ],
    textSeen,
  }
}

function finish(
  p: Judged,
  t0: number,
  model: string,
  attempt: number,
  medium: Medium,
): Verdict {
  const defects = number(dedupe(p.raws), attempt, medium)
  return {
    advisories: p.advisories,
    defects,
    delivered: p.delivered,
    frameSize: p.frameSize ?? { height: 0, width: 0 },
    impression: p.impression,
    keepClear: p.keepClear ?? [],
    model,
    ms: Math.round(performance.now() - t0),
    textSeen: p.textSeen,
    verdict: defects.length ? 'REJECTED' : 'SIGN-OFF',
  }
}

function emit(run: Run | undefined, label: string, v: Verdict): void {
  const kinds = [...new Set(v.defects.map((d) => d.kind))]
  const tailText = kinds.length ? ` (${kinds.join(', ')})` : ''
  run?.emit('critique', `gate ${label}: ${v.verdict}${tailText}`, {
    defects: v.defects,
    kinds,
    ms: v.ms,
    verdict: v.verdict,
  })
}

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'gate-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
}

export async function checkFrame(
  frame: string,
  ctx: GateContext,
  run?: Run,
  attempt = 1,
): Promise<Verdict> {
  const t0 = performance.now()
  const v = await withDir(async (dir) => {
    const p = await judgeFrame(frame, ctx, await refUrls(ctx), dir, run)
    return finish(p, t0, GATE_LLM.frameModel, attempt, 'frame')
  })
  emit(run, 'frame', v)
  return v
}

function dedupe(raws: Raw[]): Raw[] {
  const seen = new Set<string>()
  return raws.filter((r) => {
    const key = `${r.kind}:${words(r.what).join(' ')}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const AT = ['start', 'middle', 'end']

// The model may write a fragment or a full sentence, so the label leads.
function labelled(label: string, what: string): string {
  const body = what.trim().replace(/[.!;,\s]+$/, '')
  const lower = /^[A-Z][a-z]/.test(body)
    ? body[0]!.toLowerCase() + body.slice(1)
    : body
  return `${label}: ${lower}.`
}

export function motionRaws(m: z.infer<typeof MotionSchema>): Raw[] {
  const raw = (where: string, what: string): Raw => ({
    kind: 'motion',
    severity: 3,
    what,
    where,
    why: 'Visible motion fault; a client sees it on first play.',
  })
  return [
    ...m.appears.map((x) =>
      raw(x.where, labelled('Appears from nowhere', x.what))),
    ...m.vanishes.map((x) => raw(x.where, labelled('Vanishes', x.what))),
    ...m.morphs.map((x) => raw(x.where, labelled('Morphs', x.what))),
    ...m.passesThrough.map((x) =>
      raw(x.where, labelled('Passes through', x.what))),
    ...m.decays.map((x) => raw(x.where, labelled('Decays by the end', x.what))),
    ...(m.reverses ? [raw('whole clip', 'Motion reverses.')] : []),
    ...(m.actionCompletes ? [] : [raw('end', 'The action never completes.')]),
    ...(m.frozen ? [raw('whole clip', 'The clip is a frozen frame.')] : []),
  ]
}

function mergeDelivered(parts: Judged[]): Delivered[] {
  const first = parts[0]?.delivered ?? []
  return first.map((d, i) => {
    const hit = parts.findIndex((p) => p.delivered[i]?.seen)
    if (hit < 0) return d
    return { ...d, seen: true, where: `${AT[hit]}: ${parts[hit]!
      .delivered[i]!.where}` }
  })
}

export async function checkClip(
  clipPath: string,
  keyframe: string,
  ctx: GateContext,
  run?: Run,
): Promise<Verdict> {
  const t0 = performance.now()
  const v = await withDir(async (dir) => {
    const local = await toLocal(clipPath, dir)
    const frames = await extractFrames(local, dir)
    const refs = await refUrls(ctx)
    const motionCall = async () => {
      const urls = await Promise.all([keyframe, ...frames].map(toUrl))
      return vision('gate.motion', MOTION_SYSTEM, motionPrompt(), urls,
        MotionSchema, run)
    }
    const [motion, ...parts] = await Promise.all([
      motionCall(),
      ...frames.map((f) => judgeFrame(f, ctx, refs, dir, run)),
    ])
    debug('motion', motion)
    const at = (i: number, s: string) => `${AT[i]} of clip: ${s}`
    const delivered = mergeDelivered(parts)
    const raws = parts.flatMap((p, i) =>
      p.raws
        .filter((r) => r.kind !== 'intent')
        .map((r) => ({ ...r, where: at(i, r.where) })))
    const missing: Raw[] = delivered
      .filter((d) => !d.seen)
      .map((d) => ({
        kind: 'intent',
        severity: 3,
        what: `Not visible in any of start, middle or end: ${d.item}`,
        where: 'whole clip',
        why: 'The shot does not deliver what its sign-off asked for.',
      }))
    return finish(
      {
        advisories: [
          ...motion.advisories,
          ...parts.flatMap((p, i) => p.advisories.map((a) => at(i, a))),
        ],
        delivered,
        frameSize: parts[0]?.frameSize,
        impression: motion.impression || parts[0]?.impression || '',
        keepClear: parts.flatMap((p) => p.keepClear ?? []),
        raws: [...motionRaws(motion), ...missing, ...raws],
        textSeen: parts.flatMap((p, i) =>
          p.textSeen.map((s) => ({ ...s, where: at(i, s.where) }))),
      },
      t0,
      GATE_LLM.frameModel,
      1,
      'clip',
    )
  })
  emit(run, 'clip', v)
  return v
}

// Share of spoken words that may be missing from the script before the voice
// counts as gibberish; transcription noise alone stays under this.
const SPEECH_DRIFT = 0.4

function speechRaws(heard: string[], narration?: string[]): Raw[] {
  if (!narration?.length) return []
  const spoken = heard.flatMap(words)
  if (spoken.length === 0) {
    return [{
      kind: 'sound',
      severity: 3,
      what: 'No speech heard, but the cut has a narration script.',
      where: 'whole cut',
      why: 'The voice-over is missing or inaudible.',
    }]
  }
  const script = new Set(narration.flatMap(words))
  const off = spoken.filter((w) => !script.has(w)).length / spoken.length
  if (off <= SPEECH_DRIFT) return []
  return [{
    kind: 'sound',
    severity: 3,
    what: `Speech heard as "${heard.join(' / ')}" does not match the script ` +
      `(${Math.round(off * 100)}% of words off-script).`,
    where: 'voice-over',
    why: 'Gibberish or wrong speech; a client hears it at once.',
  }]
}

function superRaws(seen: SeenText[], supers: string[] = []): Raw[] {
  const read = seen.filter((s) => s.legible).map((s) => words(s.text).join(' '))
  return supers
    .filter((sup) => {
      const want = words(sup).join(' ')
      return want && !read.some((r) => r.includes(want))
    })
    .map((sup) => ({
      fix: 'remix' as const,
      kind: 'text' as const,
      severity: 3,
      what: `Super "${sup}" cannot be read exactly in the cut.`,
      where: 'supers',
      why: 'An unreadable or misspelt super; a client sees it at once.',
    }))
}

const SILENT: Raw = {
  kind: 'sound',
  severity: 3,
  what: 'The cut has no audio track.',
  where: 'whole cut',
  why: 'A finished advert ships with sound; a silent file is unfinished.',
}

export async function checkFinalCut(
  videoPath: string,
  ctx: GateContext & {
    shots: string[]
    narration?: string[]
    supers?: string[]
  },
  run?: Run,
): Promise<Verdict> {
  const t0 = performance.now()
  const audible = withDir(async (dir) =>
    (await probe(await toLocal(videoPath, dir))).hasAudio).catch(() => true)
  const url = await toUrl(videoPath)
  const c = await completeJson(
    {
      maxTokens: 12000,
      prompt: cutPrompt(ctx.shots),
      system: CUT_SYSTEM,
      task: 'gate.cut',
      ...pick(GATE_LLM.videoModel),
      temperature: 0,
      timeoutMs: 360_000,
      videoUrls: [url],
    },
    CutSchema,
    run,
  )
  debug('cut', c)
  const textSeen = c.texts.map((t) => toSeen(t, 1920))
  const heard = [
    `Heard speech: ${c.heard.speech.join(' / ') || '(none)'}`,
    `Heard music: ${c.heard.music || '(none)'}`,
    `Heard sound: ${c.heard.sound || '(none)'}`,
    `Saw: ${c.saw}`,
  ]
  const v = finish(
    {
      advisories: [
        ...heard,
        ...c.advisories,
        ...c.defects
          .filter((d) => d.severity < BLOCKS)
          .map((d) => `${d.where}: ${d.what}`),
        ...smallTextNotes(textSeen, ctx.allowedText),
      ],
      delivered: [],
      impression: c.impression,
      raws: [
        ...((await audible) ? [] : [SILENT]),
        ...speechRaws(c.heard.speech, ctx.narration),
        ...superRaws(textSeen, ctx.supers),
        ...textRaws(textSeen, [...ctx.allowedText, ...(ctx.supers ?? [])]),
        ...c.defects.filter((d) => d.severity >= BLOCKS),
      ],
      textSeen,
    },
    t0,
    GATE_LLM.videoModel,
    1,
    'cut',
  )
  emit(run, 'final cut', v)
  return v
}

const EMPTY = /^(|none|n\/a|-|nothing|nothing is lost|no loss)\.?$/i

type ParsedAnswer = z.infer<typeof TreatmentAnswerSchema>['shots'][number]
type Answer = Omit<ParsedAnswer, 'otherReasons'> &
  Partial<Pick<ParsedAnswer, 'otherReasons'>>

const STOP = new Set(
  ('a an and are as at be by for from her his in is it its of on or she ' +
    'that the their they this to was with').split(' '),
)

function gist(s: string): Set<string> {
  return new Set(words(s).filter((w) => !STOP.has(w)))
}

// Two reasons that share most of their words say the same thing.
function sameReason(a: string, b: string): boolean {
  const [x, y] = [gist(a), gist(b)]
  const small = Math.min(x.size, y.size)
  if (!small) return true
  return [...x].filter((w) => y.has(w)).length / small >= 0.6
}

function distinct(reasons: string[]): string[] {
  const out: string[] = []
  for (const r of reasons.map((s) => s.trim())) {
    if (EMPTY.test(r) || out.some((o) => sameReason(o, r))) continue
    out.push(r)
  }
  return out
}

type Draft = ShotTicket & { brand: boolean; strength: number }

function ticketFor(
  shot: TreatmentShot,
  a: Answer | undefined,
  first: boolean,
): Draft {
  if (!a) {
    return {
      because: [],
      decision: 'REWRITE',
      ifCut: '',
      job: '',
      mustShow: [],
      note: 'The producer gave no answer for this shot.',
      realLife: '',
      brand: false,
      shotId: shot.id,
      strength: 0,
    }
  }
  const others = a.otherReasons ?? []
  const brands = [
    a.brandReason,
    ...others.filter((r) => /brand/i.test(r.kind)).map((r) => r.text),
  ]
  const because = distinct([
    a.storyReason,
    a.brandReason,
    ...others.map((r) => r.text),
  ])
  const inShot = !EMPTY.test(shot.product.trim()) &&
    !/^absent$/i.test(shot.product.trim())
  const problems = [
    inShot && !a.productUsed && 'the product is placed and not used',
    because.length < 2 && 'it needs two distinct reasons',
    !a.realLife && !a.coveredByConceit &&
      'it would not happen this way in real life',
    !first && !a.followsFromPrevious &&
      `it does not follow from the shot before (${a.followNote})`,
  ].filter((p): p is string => Boolean(p))
  const lostNothing = EMPTY.test(a.ifCut.trim())
  let decision: ShotTicket['decision'] = 'APPROVED'
  if (problems.length) decision = 'REWRITE'
  if (lostNothing) decision = 'CUT'
  const note = [
    ...(lostNothing ? ['nothing is lost without it'] : []),
    ...problems,
  ].join('; ')
  return {
    because,
    brand: brands.some((b) => !EMPTY.test(b.trim())),
    decision,
    ifCut: a.ifCut,
    job: a.job,
    mustShow: a.mustShow.slice(0, 4),
    ...(decision === 'APPROVED'
      ? {}
      : { note: `${a.change || 'Rework the shot'} (${note})` }),
    realLife: a.realLifeWhy,
    shotId: shot.id,
    strength: a.strength,
  }
}

/** Tickets from the producer's answers; every decision rule lives here. */
export function ticketsFrom(t: Treatment, answers: Answer[]): ShotTicket[] {
  const byId = new Map(answers.map((a) => [a.id, a]))
  const tickets = t.shots.map((s, i) => ticketFor(s, byId.get(s.id), i === 0))
  const best = new Map<string, number>()
  tickets.forEach((tk, i) => {
    const job = words(tk.job).join(' ')
    if (!job || tk.decision === 'CUT') return
    const j = best.get(job)
    if (j === undefined) {
      best.set(job, i)
      return
    }
    const [keep, drop] = tickets[j]!.strength >= tk.strength ? [j, i] : [i, j]
    best.set(job, keep)
    tickets[drop] = {
      ...tickets[drop]!,
      decision: 'CUT',
      note: `Same job as ${tickets[keep]!.shotId} ("${tk.job}"), ` +
        'which does it better.',
    }
  })
if (!tickets.some((tk) => tk.brand) && tickets.length) {
  const hero = t.shots.findIndex((s) => /^hero$/i.test(s.product.trim()))
  const i = hero >= 0 ? hero : tickets.length - 1
  const tk = tickets[i]!
  const why = 'no shot gives the brand a reason to be in this film'
  tickets[i] = {
    ...tk,
    decision: tk.decision === 'CUT' ? 'CUT' : 'REWRITE',
    note: tk.note ? `${tk.note}; ${why}` : why,
  }
}
return tickets.map(({ brand: _b, strength: _s, ...tk }) => tk)
}

export async function checkTreatment(
  treatment: Treatment,
  ctx: Partial<GateContext> = {},
  run?: Run,
): Promise<Verdict & { tickets: ShotTicket[] }> {
  const t0 = performance.now()
  const doc = {
    ...treatment,
    brand: ctx.brandName,
    conceit: treatment.conceit ?? ctx.conceit ?? 'none',
  }
  const a = await completeJson(
    {
      maxTokens: 12000,
      ...pick(GATE_LLM.textModel),
      prompt: treatmentPrompt(JSON.stringify(doc, null, 2)),
      system: TREATMENT_SYSTEM,
      task: 'gate.treatment',
      temperature: 0,
      timeoutMs: CALL_TIMEOUT_MS,
    },
    TreatmentAnswerSchema,
    run,
  )
  debug('treatment', a)
  const tickets = ticketsFrom(treatment, a.shots)
  const raws: Raw[] = tickets
    .filter((tk) => tk.decision !== 'APPROVED')
    .map((tk) => ({
      fix: tk.decision === 'CUT' ? 'cut' : 'restage',
      kind: 'plausibility',
      severity: 3,
      what: tk.note ?? 'Rework the shot.',
      where: tk.shotId,
      why: `${tk.decision}: a producer would not pay for it as written.`,
    }))
  if (!a.paysOff) {
    raws.push({
      kind: 'plausibility',
      severity: 3,
      what: `The last shot does not pay off the first. ${a.payoffNote}`,
      where: treatment.shots.at(-1)?.id ?? 'last shot',
      why: 'A film with no payoff ends instead of landing.',
    })
  }
  const v = finish(
    {
      advisories: a.advisories,
      delivered: [],
      impression: a.impression,
      raws,
      textSeen: [],
    },
    t0,
    GATE_LLM.textModel,
    1,
    'frame',
  )
  emit(run, 'treatment', v)
  return { ...v, tickets }
}
