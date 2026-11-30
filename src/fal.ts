import { ApiError, fal } from '@fal-ai/client'
import { config } from './config.ts'
import { createLimiter } from './util/limit.ts'

// The only file that talks to fal directly. Everything goes through one limiter
// sized to your account's concurrency, so fan-out never trips 429s.

let configured = false
export const falLimit = createLimiter(config.concurrency, {
  defaultTimeoutMs: 120_000,
})
const FAL_GRACE_MS = 15_000

export type FalResult = { data: any; requestId: string; ms: number }

export type CallOptions = {
  /** Aborts the call; its limiter slot frees once the client stops. */
  abortSignal?: AbortSignal
  /** Total client-side timeout in ms. On expiry the client also cancels the job so it stops billing. */
  timeoutMs?: number
  /** Fail if fal hasn't started the job within this many seconds (queue backlog). */
  startTimeoutS?: number
  /** Internal: set once the observer has seen this call. */
  observed?: boolean
}

export type FalOutcome = { data?: unknown; error?: string; ms?: number }
/** Called in the caller's async context; the returned settle runs on finish. */
export type FalObserver = (
  endpoint: string,
  input: Record<string, unknown>,
) => ((outcome: FalOutcome) => void) | undefined

let falObserver: FalObserver | undefined

export function observeFal(fn: FalObserver | undefined): void {
  falObserver = fn
}

export function startObservedCall(
  endpoint: string,
  input: Record<string, unknown>,
): ((outcome: FalOutcome) => void) | undefined {
  return falObserver?.(endpoint, input)
}

export async function callFal(endpoint: string, input: Record<string, unknown>, opts: CallOptions = {}): Promise<FalResult> {
  if (!configured) {
    if (!config.falKey) throw new Error('FAL_KEY is not set. Add it to .env or run with MOCK=1.')
    fal.config({ credentials: config.falKey })
    configured = true
  }
  const settle = opts.observed ? undefined : falObserver?.(endpoint, input)
  if (settle) {
    return callFal(endpoint, input, { ...opts, observed: true }).then(
      (res) => {
        settle({ data: res.data, ms: res.ms })
        return res
      },
      (err: unknown) => {
        settle({ error: err instanceof Error ? err.message : String(err) })
        throw err
      },
    )
  }
  const clientTimeoutMs = opts.timeoutMs ?? 90_000
  return falLimit(async () => {
    const t0 = performance.now()
    opts.abortSignal?.throwIfAborted()
    try {
      const res = await fal.subscribe(endpoint, {
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        input,
        logs: false,
        timeout: clientTimeoutMs,
        startTimeout: opts.startTimeoutS ?? 120,
      })
      return { data: res.data, requestId: res.requestId, ms: Math.round(performance.now() - t0) }
    } catch (err) {
      throw describeFalError(endpoint, err, Math.round(performance.now() - t0))
    }
  }, { timeoutMs: clientTimeoutMs + FAL_GRACE_MS })
}

function describeFalError(endpoint: string, err: unknown, ms: number): Error {
  if (err instanceof ApiError) {
    const body = typeof err.body === 'string' ? err.body : JSON.stringify(err.body)
    const why = err.status === 504 ? 'timed out' : `status ${err.status}`
    return new Error(`fal ${endpoint} failed after ${ms}ms (${why}): ${body?.slice(0, 500)}`)
  }
  return new Error(`fal ${endpoint} failed after ${ms}ms: ${err instanceof Error ? err.message : String(err)}`)
}
