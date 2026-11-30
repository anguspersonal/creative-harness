import { AsyncLocalStorage } from 'node:async_hooks'

import { config } from '../config.ts'
import { callFal, type FalOutcome, observeFal } from '../fal.ts'
import { callGoogleMedia } from '../google.ts'
import type { MediaParams, MediaSpec } from '../models.ts'
import type { Run } from '../trace.ts'
import type { StepHandle, StepInit, StepRecorder } from './traces.ts'

const current = new AsyncLocalStorage<StepHandle>()
const MAX_STRING = 4000
let installed = false

function shorten(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('data:')) return `${value.slice(0, 40)}...`
    return value.length > MAX_STRING
      ? `${value.slice(0, MAX_STRING)}...`
      : value
  }
  if (Array.isArray(value)) return value.map(shorten)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, shorten(v)]),
    )
  }
  return value
}

function summarise(o: FalOutcome): Record<string, unknown> {
  if (o.error) return { error: o.error.slice(0, 500), ms: o.ms }
  const d = (o.data ?? {}) as Record<string, any>
  const url = d.images?.[0]?.url ?? d.video?.url ?? d.audio?.url
  if (url) return { ms: o.ms, url }
  if (typeof d.output === 'string') {
    return { cost: d.usage?.cost, ms: o.ms, text: d.output.slice(0, 600) }
  }
  return { ms: o.ms, ...(shorten(d) as Record<string, unknown>) }
}

function install(): void {
  if (installed) return
  installed = true
  observeFal((endpoint, input) => {
    const step = current.getStore()
    if (!step) return undefined
    return (o) => step.tool(endpoint, shorten(input), summarise(o))
  })
}

export function recordTool(tool: string, args: unknown, result: unknown) {
  current.getStore()?.tool(tool, shorten(args), result)
}

/** Runs fn as one trace step; fal calls inside it are attributed to it. */
export async function withStep<T>(
  rec: StepRecorder,
  name: string,
  init: StepInit,
  fn: () => Promise<T>,
  outputs: (v: T) => Record<string, unknown> = () => ({}),
): Promise<T> {
  install()
  const handle = rec.start(name, init)
  try {
    const value = await current.run(handle, fn)
    handle.end(outputs(value))
    return value
  } catch (err) {
    handle.end({ error: errText(err).slice(0, 500) })
    throw err
  }
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export type MediaResult = { estUsd: number; ms: number; url: string }

export const CLIP_CAP_MS = 240_000
export const FRAME_CAP_MS = 120_000
export const MEDIA_TIMEOUT_MS = 240_000
const MIN_CLIP_CAP_MS = 60_000

/** A clip's whole wait: 240 s, less near the deadline, never under 60 s. */
export function clipCapMs(deadline: number, now = Date.now()): number {
  const left = deadline - now - 30_000
  return Math.max(MIN_CLIP_CAP_MS, Math.min(CLIP_CAP_MS, left))
}
// Live run 28/11/2026: two fal calls never settled past their own timeout,
// so the run hung. Queue wait plus start timeout fit inside this slack.
const HARD_SLACK_MS = 150_000

function hardDeadline<T>(
  p: Promise<T>,
  ms: number,
  tag: string,
  why = `${tag}: no answer after ${ms} ms`,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(why)), ms)
  })
  return Promise.race([p, guard]).finally(() => clearTimeout(timer))
}

export type Boxed<T> = { ok: true; value: T } | { ok: false; why: string }

/** Runs fn inside ms; a throw, a timeout or no time left is a reason. */
export async function timeBox<T>(
  ms: number,
  fn: () => Promise<T>,
): Promise<Boxed<T>> {
  if (ms <= 0) return { ok: false, why: 'no time left' }
  try {
    const value = await hardDeadline(fn(), ms, `over ${Math.round(ms)} ms`)
    return { ok: true, value }
  } catch (err) {
    return { ok: false, why: errText(err).slice(0, 300) }
  }
}

/** One media render through callFal, with mock and failure rehearsal. */
export async function falMedia(
  spec: MediaSpec,
  params: MediaParams,
  o: { capMs?: number; run: Run; tag: string; timeoutMs?: number },
): Promise<MediaResult> {
  install()
  if (o.capMs === undefined) return render(spec, params, o)
  const mockCap = config.mock ? Number(process.env.MOCK_CAP_MS) : NaN
  const capMs = mockCap > 0 ? Math.min(o.capMs, mockCap) : o.capMs
  const abort = new AbortController()
  const why = `${o.tag}: no answer within ${Math.round(capMs / 1000)} s`
  try {
    return await hardDeadline(
      render(spec, params, o, abort.signal),
      capMs,
      o.tag,
      why,
    )
  } catch (err) {
    abort.abort()
    throw err
  }
}

async function render(
  spec: MediaSpec,
  params: MediaParams,
  o: { run: Run; tag: string; timeoutMs?: number },
  abortSignal?: AbortSignal,
): Promise<MediaResult> {
  const input = spec.build(params)
  if (config.mock) {
    await Bun.sleep(20)
    const hang = process.env.MOCK_HANG
    if (hang && new RegExp(hang).test(o.tag)) {
      recordTool(`mock:${spec.endpoint}`, input, { error: 'mock hang' })
      return new Promise<never>(() => {})
    }
    const fail = process.env.MOCK_FAIL
    if (fail && new RegExp(fail).test(o.tag)) {
      recordTool(`mock:${spec.endpoint}`, input, { error: 'mock failure' })
      throw new Error(`mock failure for ${o.tag}`)
    }
    const seconds = params.seconds ? `?s=${params.seconds}` : ''
    const url = `mock://${spec.kind}/${encodeURIComponent(o.tag)}${seconds}`
    recordTool(`mock:${spec.endpoint}`, input, { url })
    return { estUsd: 0, ms: 20, url }
  }
  const timeoutMs = o.timeoutMs ?? MEDIA_TIMEOUT_MS
  if (config.provider === 'google') {
    const g = await hardDeadline(
      callGoogleMedia(spec, params, {
        ...(abortSignal ? { abortSignal } : {}),
        timeoutMs,
      }),
      timeoutMs + HARD_SLACK_MS,
      o.tag,
    )
    o.run.addSpend(g.estUsd)
    return { estUsd: g.estUsd, ms: g.ms, url: g.url }
  }
  const res = await hardDeadline(
    callFal(spec.endpoint, input, {
      ...(abortSignal ? { abortSignal } : {}),
      timeoutMs,
    }),
    timeoutMs + HARD_SLACK_MS,
    o.tag,
  )
  const url = spec.pick(res.data)
  if (!url) {
    throw new Error(`${spec.endpoint} returned no media URL`)
  }
  const estUsd = spec.estUsd(params)
  o.run.addSpend(estUsd)
  return { estUsd, ms: res.ms, url }
}
