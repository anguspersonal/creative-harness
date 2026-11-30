import { spawn } from 'node:child_process'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

import { slugFromBriefPath } from './traces.ts'

export const FAST_FLAGS = [
  '--concepts',
  '2',
  '--finalists',
  '1',
  '--shots',
  '3',
]
export const MIN_VIDEO_BYTES = 50 * 1024

export interface Timing {
  fastBelowS: number
  killSlackS: number
  marginS: number
  minBudgetS: number
  minRetryS: number
  termGraceS: number
}

export const DEFAULT_TIMING: Timing = {
  fastBelowS: 240,
  killSlackS: 25,
  marginS: 30,
  minBudgetS: 150,
  minRetryS: 120,
  termGraceS: 5,
}

export interface Plan {
  budgetS: number
  fast: boolean
  parallel: number
  rounds: number
  warning?: string
}

export interface PlanInput {
  briefCount: number
  keyCount: number
  parallel?: number
  totalS: number
}

export function parseKeys(
  env: Record<string, string | undefined>,
): string[] {
  const raw = env.FAL_KEYS?.trim() ? env.FAL_KEYS : env.FAL_KEY
  return (raw ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k !== '')
}

export function keyFor(keys: string[], index: number): string {
  const key = keys[index % keys.length]
  if (key === undefined) throw new Error('no keys')
  return key
}

export function planBatch(
  input: PlanInput,
  timing: Timing = DEFAULT_TIMING,
): Plan {
  const parallel = Math.max(1, input.parallel ?? input.keyCount)
  const rounds = Math.max(1, Math.ceil(input.briefCount / parallel))
  const fitS = Math.floor(input.totalS / rounds) - timing.marginS
  const floorFits =
    rounds * (timing.minBudgetS + timing.killSlackS) <= input.totalS
  if (fitS < timing.minBudgetS && !floorFits) {
    const budgetS = Math.max(1, fitS)
    const warning =
      `window too small: ${input.briefCount} briefs, ` +
      `${input.keyCount} keys, ${budgetS} s each`
    return { budgetS, fast: true, parallel, rounds, warning }
  }
  const budgetS = Math.max(timing.minBudgetS, fitS)
  return { budgetS, fast: budgetS < timing.fastBelowS, parallel, rounds }
}

export interface Check {
  bytes: number
  ok: boolean
  reason: string
  rung: number | null
}

function fail(bytes: number, reason: string): Check {
  return { bytes, ok: false, reason, rung: null }
}

function rungOf(parsed: unknown): number | null {
  if (typeof parsed !== 'object' || parsed === null) return null
  const film = (parsed as { film?: unknown }).film
  if (typeof film !== 'object' || film === null) return null
  const rung = (film as { rung?: unknown }).rung
  return typeof rung === 'number' ? rung : null
}

export function checkOutputs(
  outDir: string,
  slug: string,
  sinceMs: number,
): Check {
  const dir = join(outDir, slug)
  const video = join(dir, 'final.mp4')
  const traces = join(dir, 'traces.json')
  let bytes = 0
  let parsed: unknown
  try {
    const stat = statSync(video)
    bytes = stat.size
    if (stat.mtimeMs < sinceMs) return fail(bytes, 'final.mp4 is stale')
    if (stat.size <= MIN_VIDEO_BYTES) return fail(bytes, 'final.mp4 too small')
  } catch {
    return fail(0, 'final.mp4 missing')
  }
  try {
    if (statSync(traces).mtimeMs < sinceMs) {
      return fail(bytes, 'traces.json is stale')
    }
    parsed = JSON.parse(readFileSync(traces, 'utf8'))
  } catch {
    return fail(bytes, 'traces.json missing or not JSON')
  }
  return { bytes, ok: true, reason: '', rung: rungOf(parsed) }
}

export type State = 'FAILED' | 'OK' | 'RETRIED'

export interface BriefResult {
  attempts: number
  brief: string
  bytes: number
  killed: boolean
  rung: number | null
  seconds: number
  slug: string
  state: State
}

export interface BatchOptions {
  briefs: string[]
  command: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  keys: string[]
  log?: (line: string) => void
  logDir: string
  outDir: string
  parallel?: number
  timing?: Timing
  totalS: number
}

const liveGroups = new Set<number>()

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return
  try {
    process.kill(-pid, signal)
  } catch {
    // group already gone
  }
}

export function killLiveChildren(): void {
  for (const pid of liveGroups) signalGroup(pid, 'SIGKILL')
}

interface ChildSpec {
  argv: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  hardKillS: number
  logPath: string
  termGraceS: number
}

function appendNote(path: string, note: string): void {
  const fd = openSync(path, 'a')
  writeSync(fd, `${note}\n`)
  closeSync(fd)
}

function runChild(spec: ChildSpec): Promise<boolean> {
  const [bin, ...args] = spec.argv
  const fd = openSync(spec.logPath, 'a')
  return new Promise((done) => {
    if (bin === undefined) {
      closeSync(fd)
      done(false)
      return
    }
    const child = spawn(bin, args, {
      cwd: spec.cwd,
      detached: true,
      env: spec.env,
      stdio: ['ignore', fd, fd],
    })
    closeSync(fd)
    const pid = child.pid
    if (pid !== undefined) liveGroups.add(pid)
    let kill: ReturnType<typeof setTimeout> | undefined
    let killed = false
    const term = setTimeout(() => {
      killed = true
      signalGroup(pid, 'SIGTERM')
      kill = setTimeout(
        () => signalGroup(pid, 'SIGKILL'),
        spec.termGraceS * 1000,
      )
    }, spec.hardKillS * 1000)
    const finish = (note?: string) => {
      clearTimeout(term)
      clearTimeout(kill)
      if (pid !== undefined) {
        signalGroup(pid, 'SIGKILL')
        liveGroups.delete(pid)
      }
      if (note) appendNote(spec.logPath, note)
      done(killed)
    }
    child.on('error', (err) => finish(`spawn failed: ${err.message}`))
    child.on('exit', () => finish())
  })
}

interface Item {
  brief: string
  index: number
  slug: string
}

export async function runBatch(opts: BatchOptions): Promise<BriefResult[]> {
  const timing = opts.timing ?? DEFAULT_TIMING
  const log = opts.log ?? (() => {})
  const plan = planBatch(
    {
      briefCount: opts.briefs.length,
      keyCount: opts.keys.length,
      totalS: opts.totalS,
      ...(opts.parallel === undefined ? {} : { parallel: opts.parallel }),
    },
    timing,
  )
  const tailS = timing.killSlackS + timing.termGraceS
  const startedAt = Date.now()
  const windowLeftS = () => opts.totalS - (Date.now() - startedAt) / 1000
  const queue: Item[] = opts.briefs.map((brief, index) => ({
    brief,
    index,
    slug: slugFromBriefPath(brief),
  }))
  const results: BriefResult[] = []
  mkdirSync(opts.logDir, { recursive: true })

  const env = { ...(opts.env ?? process.env) }
  delete env.FAL_KEYS

  async function attempt(
    item: Item,
    budgetS: number,
    fast: boolean,
    number: number,
  ): Promise<Check & { killed: boolean }> {
    const since = Date.now()
    const keyNo = (item.index % opts.keys.length) + 1
    const mode = fast ? ', fast' : ''
    log(
      `${item.slug}: attempt ${number} start, key #${keyNo}, ` +
        `budget ${budgetS}s${mode}`,
    )
    const killed = await runChild({
      argv: [
        ...opts.command,
        item.brief,
        '--budget-s',
        String(budgetS),
        ...(fast ? FAST_FLAGS : []),
      ],
      cwd: opts.cwd,
      env: { ...env, FAL_KEY: keyFor(opts.keys, item.index) },
      hardKillS: budgetS + timing.killSlackS,
      logPath: join(opts.logDir, `${item.slug}.log`),
      termGraceS: timing.termGraceS,
    })
    const check = checkOutputs(opts.outDir, item.slug, since)
    const verdict = check.ok ? 'ok' : `bad (${check.reason})`
    log(`${item.slug}: attempt ${number} ${verdict}`)
    return { ...check, killed }
  }

  async function runOne(item: Item): Promise<BriefResult> {
    const t0 = Date.now()
    let attempts = 1
    let check = await attempt(item, plan.budgetS, plan.fast, 1)
    let killed = check.killed
    if (!check.ok) {
      const reserveS =
        Math.ceil(queue.length / plan.parallel) * (plan.budgetS + tailS)
      const retryS = Math.floor(windowLeftS() - tailS - reserveS)
      if (retryS >= timing.minRetryS) {
        attempts = 2
        check = await attempt(item, retryS, true, 2)
        killed = killed || check.killed
      } else {
        log(`${item.slug}: no time left for a retry`)
      }
    }
    let state: State = 'FAILED'
    if (check.ok) state = attempts === 1 ? 'OK' : 'RETRIED'
    const notes = summaryNotes({ killed, rung: check.rung })
    log(`${item.slug}: ${state}${notes === '' ? '' : ` (${notes})`}`)
    return {
      attempts,
      brief: item.brief,
      bytes: check.ok ? check.bytes : 0,
      killed,
      rung: check.rung,
      seconds: (Date.now() - t0) / 1000,
      slug: item.slug,
      state,
    }
  }

  async function worker(): Promise<void> {
    for (;;) {
      const item = queue.shift()
      if (!item) return
      results[item.index] = await runOne(item)
    }
  }

  const workers = Math.min(plan.parallel, opts.briefs.length)
  await Promise.all(Array.from({ length: workers }, worker))
  return results
}

export function allOk(results: BriefResult[]): boolean {
  return results.length > 0 && results.every((r) => r.state !== 'FAILED')
}

function summaryNotes(r: { killed: boolean; rung: number | null }): string {
  const notes: string[] = []
  if (r.rung !== null) notes.push(`rung ${r.rung}`)
  if (r.killed) notes.push('killed at limit')
  return notes.join(', ')
}

export function formatTable(results: BriefResult[]): string {
  const rows = results.map((r) => [
    r.slug,
    r.state,
    r.seconds.toFixed(0),
    r.bytes > 0 ? `${(r.bytes / 1_048_576).toFixed(1)} MB` : '-',
    String(r.attempts),
    summaryNotes(r),
  ])
  const head = ['brief', 'state', 'seconds', 'size', 'attempts', 'notes']
  const widths = head.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)),
  )
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd()
  return [line(head), ...rows.map(line)].join('\n')
}

export function repoRoot(): string {
  return resolve(import.meta.dir, '..', '..', '..')
}
