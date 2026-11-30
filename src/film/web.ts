import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { BunRequest } from 'bun'

import { parseBrief } from '../brand/brief.ts'
import { type BrandKit, buildBrandKit } from '../brand/kit.ts'
import type { Run } from '../trace.ts'
import type { Render, RunState } from '../types.ts'
import { type FilmDeps, runFilm } from './pipeline.ts'
import { type Decision, defaultFilmOptions, type FilmHooks } from './types.ts'

export const STAGES = [
  'brand-kit',
  'concepts',
  'select',
  'treatment',
  'signoff',
  'storyboard',
  'showdown',
  'gate',
  'voice',
  'shoot',
  'assemble',
  'final-check',
] as const

const HARNESS = resolve(import.meta.dir, '..', '..')
const LOG_LINES = 14
const MAX_BRIEF = 8000
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const VERDICT = /^[A-Z][A-Z0-9-]*(?: [A-Z][A-Z0-9-]*)*(?=\s|$)/
const WALL_OFFSET_S = 180
const WALL_ERROR = 'stopped: the film ran past its time limit'

const FONTS: Record<string, string> = {
  'condensed-600.woff2': 'barlow-condensed/files/' +
    'barlow-condensed-latin-600-normal.woff2',
  'mono-400.woff2': 'ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2',
  'mono-600.woff2': 'ibm-plex-mono/files/ibm-plex-mono-latin-600-normal.woff2',
}

const FAMILIES: Record<string, Family> = {
  APPROVED: 'approved',
  CUT: 'cut',
  DROPPED: 'cut',
  FALLBACK: 'fallback',
  KEEP: 'approved',
  KEPT: 'approved',
  'NO SOUND': 'skipped',
  REFUSED: 'rejected',
  REJECTED: 'rejected',
  REROLL: 'reshoot',
  RESHOOT: 'reshoot',
  RESTAGE: 'reshoot',
  REWRITE: 'reshoot',
  RUNG: 'fallback',
  'SIGN-OFF': 'approved',
  SKIPPED: 'skipped',
}

const EVENT_STAGES: Record<string, Stage> = {
  assemble: 'assemble',
  brief: 'brand-kit',
  diverge: 'concepts',
  select: 'select',
  shoot: 'shoot',
  showdown: 'showdown',
  storyboard: 'storyboard',
  treatment: 'treatment',
}

const CRITIQUE_STAGES: [string, Stage][] = [
  ['gate clip', 'shoot'],
  ['gate final cut', 'final-check'],
  ['gate frame', 'gate'],
  ['gate treatment', 'signoff'],
  ['script check', 'signoff'],
]

type Stage = (typeof STAGES)[number]
type Status = 'done' | 'error' | 'running'
type Family =
  | 'approved'
  | 'cut'
  | 'fallback'
  | 'planned'
  | 'rejected'
  | 'reshoot'
  | 'skipped'
type Root = 'out' | 'run'

export type FilmRunner = (
  briefPath: string,
  deps: FilmDeps,
) => Promise<unknown>

export interface FilmWebOptions {
  archiveRunsDir?: string
  briefsDir: string
  budgetS?: number
  buildKit?: (briefText: string, run?: Run) => Promise<BrandKit>
  hooks?: FilmHooks
  outputsDir: string
  pagePath?: string
  runner?: FilmRunner
  runsDir: string
  wallOffsetS?: number
}

export interface StageView {
  name: string
  seconds: number | null
  state: 'done' | 'live' | 'pending' | 'skipped' | 'stopped'
  timing: 'log' | 'trace' | null
}

export interface DecisionView {
  at: string
  decision: string
  family: Family
  image: string | null
  reasons: string[]
  replacedBy: string | null
  stage: string
  subject: string
  verdict: string
}

export interface MediaView {
  id: string
  kind: 'image' | 'video'
  label: string
  remote: string | null
  src: string | null
}

export interface FilmView {
  brand: string
  brief: string
  budgetS: number | null
  callSheet: { fields: Record<string, unknown>; reasons: string[] } | null
  counts: Record<string, number>
  decisions: DecisionView[]
  elapsedS: number
  error: string | null
  finishedAt: string | null
  id: string
  links: { decisions: string; traces: string; video: string } | null
  log: { message: string; stage: string; t: number }[]
  media: MediaView[]
  runId: string | null
  slug: string
  source: 'repo' | 'web'
  spendUsd: number
  stage: string | null
  stages: StageView[]
  startedAt: string | null
  status: Status
}

export interface FilmSummary {
  brand: string
  id: string
  slug: string
  source: 'repo' | 'web'
  startedAt?: string
  status: Status
}

interface Job {
  error: string | null
  finishedAt: number | null
  id: string
  run: Run | null
  startedAt: number
  status: Status
  text: string
}

interface Mark {
  stage: Stage
  t: number | null
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status })
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function round(n: number, places = 1): number {
  const f = 10 ** places
  return Math.round(n * f) / f
}

function stamp(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const day = `${at.getUTCFullYear()}${two(at.getUTCMonth() + 1)}` +
    two(at.getUTCDate())
  const time = two(at.getUTCHours()) + two(at.getUTCMinutes()) +
    two(at.getUTCSeconds())
  return `${day}-${time}`
}

export function slugFor(briefText: string, at = new Date()): string {
  const name = parseBrief(briefText)
    .name.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '')
  return `${name || 'brief'}-${stamp(at)}`
}

/** Real path of `rel` when it is a file inside `base`, else undefined. */
export function guardPath(base: string, rel: string): string | undefined {
  try {
    const root = realpathSync(base)
    const target = realpathSync(resolve(root, rel))
    if (!target.startsWith(root + sep)) return undefined
    return statSync(target).isFile() ? target : undefined
  } catch {
    return undefined
  }
}

export function firstLine(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.split('\n')[0]?.trim() || 'the run failed'
}

export function verdictOf(decision: string): string {
  return decision.match(VERDICT)?.[0] ?? decision.toUpperCase().slice(0, 24)
}

export function familyOf(verdict: string): Family {
  return FAMILIES[verdict] ?? 'planned'
}

function mediaUrl(id: string, root: Root, rel: string): string {
  return `/api/films/${encodeURIComponent(id)}/media` +
    `?root=${root}&path=${encodeURIComponent(rel)}`
}

/** A run-relative path for a pipeline path, which may be absolute. */
function runRel(
  path: string,
  runId: string | null,
  runDir: string | null,
): string | null {
  if (!isAbsolute(path)) return path
  if (runDir) {
    const rel = relative(runDir, path)
    if (!rel.startsWith('..') && !isAbsolute(rel)) return rel
  }
  if (!runId) return null
  const mark = `${sep}${runId}${sep}`
  const at = path.lastIndexOf(mark)
  return at < 0 ? null : path.slice(at + mark.length)
}

function remoteOf(url: unknown): string | null {
  const u = str(url)
  if (!u) return null
  return /^(https?:|data:image\/)/.test(u) ? u : null
}

function decisionsOf(value: unknown): Decision[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (d): d is Decision =>
      isRecord(d) &&
      typeof d.decision === 'string' &&
      typeof d.stage === 'string' &&
      typeof d.subject === 'string',
  )
}

function countsOf(views: DecisionView[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of views) out[d.verdict] = (out[d.verdict] ?? 0) + 1
  return out
}

function callSheetOf(decisions: Decision[]): FilmView['callSheet'] {
  const sheet = decisions.findLast((d) => d.subject === 'call sheet')
  if (!sheet || !isRecord(sheet.detail)) return null
  return { fields: sheet.detail, reasons: sheet.reasons ?? [] }
}

export function stagesFromTrace(stageSeconds: unknown): StageView[] {
  const secs = isRecord(stageSeconds) ? stageSeconds : {}
  const names: string[] = [...STAGES]
  for (const k of Object.keys(secs)) if (!names.includes(k)) names.push(k)
  return names.map((name) => {
    const s = num(secs[name])
    if (s === null) {
      return { name, seconds: null, state: 'skipped', timing: null }
    }
    return { name, seconds: s, state: 'done', timing: 'trace' }
  })
}

export function stagesFromMarks(
  marks: Mark[],
  elapsedS: number,
  status: Status,
): StageView[] {
  const index = (s: Stage) => STAGES.indexOf(s)
  const reached = Math.max(0, ...marks.map((m) => index(m.stage)))
  const starts = STAGES.map((s, i) => {
    if (i === 0) return 0
    const ts = marks.filter((m) => m.stage === s && m.t !== null)
    return ts.length ? Math.min(...ts.map((m) => m.t ?? 0)) / 1000 : null
  })
  const nextStart = (i: number) => {
    for (let j = i + 1; j <= reached; j++) {
      const s = starts[j]
      if (s !== null && s !== undefined) return s
    }
    return elapsedS
  }
  return STAGES.map((name, i): StageView => {
    const start = starts[i] ?? null
    if (i > reached) {
      return { name, seconds: null, state: 'pending', timing: null }
    }
    const seconds =
      start === null ? null : round(Math.max(0, nextStart(i) - start))
    if (i < reached) {
      return { name, seconds, state: 'done', timing: 'log' }
    }
    const state = status === 'error' ? 'stopped' : 'live'
    return { name, seconds, state, timing: 'log' }
  })
}

function eventStage(stage: string, message: string): Stage | null {
  if (stage === 'critique') {
    const hit = CRITIQUE_STAGES.find(([p]) => message.startsWith(p))
    return hit ? hit[1] : null
  }
  return EVENT_STAGES[stage] ?? null
}

function marksOf(
  state: RunState,
  decisions: Decision[],
  runDir: string,
): Mark[] {
  const marks: Mark[] = []
  let shot = false
  for (const e of state.events) {
    let stage = eventStage(e.stage, e.message)
    if (e.stage === 'final') stage = shot ? 'assemble' : 'voice'
    if (!stage) continue
    if (stage === 'shoot') shot = true
    marks.push({ stage, t: e.t })
  }
  for (const r of state.renders) {
    marks.push({ stage: r.kind === 'video' ? 'shoot' : 'storyboard', t: null })
  }
  for (const d of decisions) {
    const t = Date.parse(d.at) - state.startedAt
    if (d.stage === 'final') marks.push({ stage: 'final-check', t })
    if (d.stage === 'shoot') marks.push({ stage: 'shoot', t })
  }
  if (existsSync(join(runDir, 'final.mp4'))) {
    marks.push({ stage: 'assemble', t: null })
  }
  return marks
}

function renderRel(r: Render): string | null {
  if (r.kind === 'image' && !r.id.startsWith('cast-')) {
    return `frames/${r.id}.png`
  }
  if (r.kind === 'video' && r.id.startsWith('clip-')) {
    return `clips/${r.id.slice('clip-'.length)}.mp4`
  }
  return null
}

function renderLabel(r: Render): string {
  if (r.id.startsWith('clip-')) return `${r.id.slice(5)} clip`
  if (r.id.startsWith('cast-')) return `${r.id.slice(5)} cast`
  return r.id.replace(/-/g, ' ')
}

function stepMedia(step: unknown): {
  kind: MediaView['kind']
  label: string
  path: string | null
  url: unknown
} | null {
  if (!isRecord(step) || !isRecord(step.outputs)) return null
  const name = str(step.name) ?? ''
  const kinds: [string, MediaView['kind']][] = [
    ['cast:', 'image'],
    ['frame:', 'image'],
    ['shoot:', 'video'],
  ]
  const hit = kinds.find(([p]) => name.startsWith(p))
  if (!hit) return null
  const parts = name.split(':').slice(1)
  const label = hit[1] === 'video' ? `${parts.join(' ')} clip` : parts.join(' ')
  return {
    kind: hit[1],
    label: name.startsWith('cast:') ? `${label} cast` : label,
    path: str(step.outputs.path),
    url: step.outputs.url,
  }
}

function briefOfSteps(steps: unknown[]): string {
  const first = steps.find((s) => isRecord(s) && s.name === 'brand-kit')
  if (!isRecord(first) || !isRecord(first.inputs)) return ''
  return str(first.inputs.brief) ?? ''
}

export function createFilmWeb(opts: FilmWebOptions) {
  const buildKit = opts.buildKit ?? buildBrandKit
  const hooks = opts.hooks ?? {}
  const pagePath = opts.pagePath ?? join(HARNESS, 'public', 'film.html')
  const budgetS = opts.budgetS ?? defaultFilmOptions.budgetS
  const wallOffsetS = opts.wallOffsetS ?? WALL_OFFSET_S
  const filmOpts = opts.budgetS === undefined ? {} : { budgetS }
  const runner: FilmRunner =
    opts.runner ?? ((path, deps) => runFilm(path, filmOpts, deps))
  const webBriefs = join(opts.runsDir, 'web-briefs')
  const webOutputs = join(opts.runsDir, 'web-outputs')
  let job: Job | null = null

  function runDirFor(runId: string | null): string | null {
    if (!runId || !SAFE_ID.test(runId)) return null
    const dirs = [opts.runsDir, opts.archiveRunsDir ?? opts.runsDir]
    return dirs.map((d) => join(d, runId)).find(isDir) ?? null
  }

  function localSrc(
    id: string,
    runDir: string | null,
    rel: string | null,
  ): string | null {
    if (!runDir || !rel || !guardPath(runDir, rel)) return null
    return mediaUrl(id, 'run', rel)
  }

  function decisionViews(
    id: string,
    decisions: Decision[],
    runId: string | null,
    runDir: string | null,
  ): DecisionView[] {
    const pic = (p: string | undefined) =>
      p ? localSrc(id, runDir, runRel(p, runId, runDir)) : null
    return decisions.map((d) => {
      const verdict = verdictOf(d.decision)
      return {
        at: d.at,
        decision: d.decision,
        family: familyOf(verdict),
        image: pic(d.image),
        reasons: Array.isArray(d.reasons) ? d.reasons.map(String) : [],
        replacedBy: pic(d.replacedBy),
        stage: d.stage,
        subject: d.subject,
        verdict,
      }
    })
  }

  function links(id: string, outDir: string): FilmView['links'] {
    if (!existsSync(join(outDir, 'final.mp4'))) return null
    return {
      decisions: mediaUrl(id, 'out', 'decisions.json'),
      traces: mediaUrl(id, 'out', 'traces.json'),
      video: mediaUrl(id, 'out', 'final.mp4'),
    }
  }

  function finishedView(
    id: string,
    outDir: string,
    source: FilmView['source'],
  ): FilmView | null {
    const trace = readJson(join(outDir, 'traces.json'))
    if (!isRecord(trace)) return null
    const runId = str(trace.run_id)
    const runDir = runDirFor(runId)
    const saved = readJson(join(outDir, 'decisions.json'))
    const decisions = decisionsOf(saved ?? trace.decisions)
    const steps = Array.isArray(trace.steps) ? trace.steps : []
    const webBrief = join(webBriefs, `${id}.md`)
    const brief =
      source === 'web' && existsSync(webBrief)
        ? readFileSync(webBrief, 'utf8')
        : briefOfSteps(steps)
    const started = str(trace.started_at)
    const finished = str(trace.finished_at)
    const span =
      started && finished ? (Date.parse(finished) - Date.parse(started)) : 0
    const views = decisionViews(id, decisions, runId, runDir)
    const media = steps.flatMap((step, i): MediaView[] => {
      const m = stepMedia(step)
      if (!m) return []
      const rel = m.path ? runRel(m.path, runId, runDir) : null
      const src = localSrc(id, runDir, rel)
      const remote = remoteOf(m.url)
      if (!src && !remote) return []
      return [{ id: `m${i}`, kind: m.kind, label: m.label, remote, src }]
    })
    return {
      brand: parseBrief(brief).name || id,
      brief,
      budgetS: null,
      callSheet: callSheetOf(decisions),
      counts: countsOf(views),
      decisions: views,
      elapsedS: round(Math.max(0, span) / 1000),
      error: null,
      finishedAt: finished,
      id,
      links: links(id, outDir),
      log: [],
      media,
      runId,
      slug: id,
      source,
      spendUsd: num(trace.spend_usd) ?? 0,
      stage: null,
      stages: stagesFromTrace(trace.stage_seconds),
      startedAt: started,
      status: 'done',
    }
  }

  function liveView(current: Job): FilmView {
    const outDir = join(webOutputs, current.id)
    if (current.status === 'done') {
      const done = finishedView(current.id, outDir, 'web')
      if (done) return done
    }
    const state = current.run?.state ?? null
    const runId = state?.id ?? null
    const runDir = runId ? join(opts.runsDir, runId) : null
    const decisions = runDir
      ? decisionsOf(readJson(join(runDir, 'decisions.json')))
      : []
    const startedAt = state?.startedAt ?? current.startedAt
    const until = current.finishedAt ?? Date.now()
    const elapsedS = round(Math.max(0, until - startedAt) / 1000)
    const marks = state && runDir ? marksOf(state, decisions, runDir) : []
    const stages = stagesFromMarks(marks, elapsedS, current.status)
    const views = decisionViews(current.id, decisions, runId, runDir)
    const budget = num(state?.options.budgetS) ?? defaultFilmOptions.budgetS
    const media = (state?.renders ?? []).map(
      (r, i): MediaView => ({
        id: `r${i}`,
        kind: r.kind === 'video' ? 'video' : 'image',
        label: renderLabel(r),
        remote: remoteOf(r.url),
        src: localSrc(current.id, runDir, renderRel(r)),
      }),
    )
    const live = stages.find((s) => s.state === 'live')
    return {
      brand: parseBrief(current.text).name || current.id,
      brief: current.text,
      budgetS: budget,
      callSheet: callSheetOf(decisions),
      counts: countsOf(views),
      decisions: views,
      elapsedS,
      error: current.error,
      finishedAt: current.finishedAt ? iso(current.finishedAt) : null,
      id: current.id,
      links: current.status === 'done' ? links(current.id, outDir) : null,
      log: (state?.events ?? []).slice(-LOG_LINES).map((e) => ({
        message: e.message,
        stage: e.stage,
        t: e.t,
      })),
      media: media.filter((m) => m.src || m.remote),
      runId,
      slug: current.id,
      source: 'web',
      spendUsd: round(state?.spend.usd ?? 0, 3),
      stage: live?.name ?? null,
      stages,
      startedAt: iso(startedAt),
      status: current.status,
    }
  }

  function interruptedView(id: string): FilmView | null {
    const path = join(webBriefs, `${id}.md`)
    if (!existsSync(path)) return null
    const text = readFileSync(path, 'utf8')
    return {
      ...liveView({
        error: 'interrupted: the server restarted before the film finished',
        finishedAt: statSync(path).mtimeMs,
        id,
        run: null,
        startedAt: statSync(path).mtimeMs,
        status: 'error',
        text,
      }),
      stages: STAGES.map((name) => ({
        name,
        seconds: null,
        state: 'skipped',
        timing: null,
      })),
    }
  }

  function viewOf(id: string): FilmView | null {
    if (!SAFE_ID.test(id)) return null
    if (job?.id === id) return liveView(job)
    return (
      finishedView(id, join(webOutputs, id), 'web') ??
      finishedView(id, join(opts.outputsDir, id), 'repo') ??
      interruptedView(id)
    )
  }

  function dirsOf(id: string): Record<Root, string | null> | null {
    if (!SAFE_ID.test(id)) return null
    if (job?.id === id) {
      const runId = job.run?.id
      return {
        out: join(webOutputs, id),
        run: runId ? join(opts.runsDir, runId) : null,
      }
    }
    for (const base of [webOutputs, opts.outputsDir]) {
      const out = join(base, id)
      const trace = readJson(join(out, 'traces.json'))
      if (!isRecord(trace)) continue
      return { out, run: runDirFor(str(trace.run_id)) }
    }
    return null
  }

  function summaries(): FilmSummary[] {
    const out: FilmSummary[] = []
    const add = (base: string, source: FilmSummary['source']) => {
      for (const id of listDir(base)) {
        if (id === job?.id || !SAFE_ID.test(id)) continue
        const trace = readJson(join(base, id, 'traces.json'))
        if (!isRecord(trace)) continue
        const steps = Array.isArray(trace.steps) ? trace.steps : []
        const startedAt = str(trace.started_at)
        out.push({
          brand: parseBrief(briefOfSteps(steps)).name || id,
          id,
          slug: id,
          source,
          ...(startedAt ? { startedAt } : {}),
          status: 'done',
        })
      }
    }
    if (job) {
      out.push({
        brand: parseBrief(job.text).name || job.id,
        id: job.id,
        slug: job.id,
        source: 'web',
        startedAt: iso(job.run?.state.startedAt ?? job.startedAt),
        status: job.status,
      })
    }
    add(webOutputs, 'web')
    add(opts.outputsDir, 'repo')
    const time = (f: FilmSummary) => (f.startedAt ? Date.parse(f.startedAt) : 0)
    return out.sort((a, b) => time(b) - time(a))
  }

  function freeId(text: string): string {
    const base = slugFor(text)
    let id = base
    for (let n = 2; existsSync(join(webBriefs, `${id}.md`)); n++) {
      id = `${base}-${n}`
    }
    return id
  }

  function stop(current: Job): void {
    if (current.status !== 'running') return
    current.error = WALL_ERROR
    current.status = 'error'
    current.finishedAt = Date.now()
    current.run?.emit('error', WALL_ERROR)
  }

  async function make(current: Job, path: string): Promise<void> {
    const deps: FilmDeps = {
      buildKit: (text, run) => {
        if (run) current.run = run
        return buildKit(text, run)
      },
      hooks,
      outputsDir: webOutputs,
    }
    const wall = setTimeout(
      () => stop(current),
      (budgetS + wallOffsetS) * 1000,
    )
    wall.unref()
    try {
      await runner(path, deps)
      if (current.status === 'running') current.status = 'done'
    } catch (err) {
      if (current.status !== 'running') return
      current.error = firstLine(err)
      current.status = 'error'
      if (current.run?.state.status === 'running') {
        current.run.finish('error', current.error)
      }
    } finally {
      clearTimeout(wall)
      current.finishedAt ??= Date.now()
    }
  }

  async function postFilm(req: Request): Promise<Response> {
    const body: unknown = await req.json().catch(() => null)
    const brief = isRecord(body) && typeof body.brief === 'string'
      ? body.brief
      : ''
    if (!brief.trim()) return json({ error: 'brief is required' }, 400)
    if (brief.length > MAX_BRIEF) {
      return json({ error: 'brief is too long (8000 characters at most)' }, 400)
    }
    if (job?.status === 'running') {
      return json({ error: 'a film is already being made', id: job.id }, 409)
    }
    mkdirSync(webBriefs, { recursive: true })
    const id = freeId(brief)
    const path = join(webBriefs, `${id}.md`)
    writeFileSync(path, brief)
    const current: Job = {
      error: null,
      finishedAt: null,
      id,
      run: null,
      startedAt: Date.now(),
      status: 'running',
      text: brief,
    }
    job = current
    void make(current, path)
    return json({ id }, 201)
  }

  function media(req: BunRequest<'/api/films/:id/media'>): Response {
    const url = new URL(req.url)
    const root = url.searchParams.get('root')
    const rel = url.searchParams.get('path') ?? ''
    const dirs = dirsOf(req.params.id)
    const base = dirs && (root === 'out' || root === 'run') ? dirs[root] : null
    const file = base ? guardPath(base, rel) : undefined
    if (!file) return json({ error: 'not found' }, 404)
    return new Response(Bun.file(file))
  }

  function font(req: BunRequest<'/film/fonts/:name'>): Response {
    const rel = FONTS[req.params.name]
    const path = rel && join(HARNESS, 'node_modules', '@fontsource', rel)
    if (!path || !existsSync(path)) return json({ error: 'not found' }, 404)
    return new Response(Bun.file(path), {
      headers: { 'cache-control': 'max-age=86400' },
    })
  }

  function briefs(): Response {
    const files = listDir(opts.briefsDir).filter((f) => f.endsWith('.md'))
    return json(
      files.map((name) => ({
        name,
        text: readFileSync(join(opts.briefsDir, name), 'utf8'),
      })),
    )
  }

  const routes = {
    '/api/film-briefs': briefs,
    '/api/films': {
      GET: () => json(summaries()),
      POST: postFilm,
    },
    '/api/films/:id': (req: BunRequest<'/api/films/:id'>) => {
      const v = viewOf(req.params.id)
      return v ? json(v) : json({ error: 'not found' }, 404)
    },
    '/api/films/:id/media': media,
    '/film': () =>
      new Response(Bun.file(pagePath), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    '/film/fonts/:name': font,
  }

  return { routes, viewOf }
}
