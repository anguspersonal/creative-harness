// Tiny concurrency limiter. fal caps concurrent requests per account
// (starts at 2), so every fal call goes through one shared limiter
// instead of failing with 429s.

export type LimitOptions = {
  /** Epoch ms. A task not started by then is rejected and never runs. */
  deadlineAt?: number
  /** Hard cap from the moment the task starts. On expiry the slot is freed. */
  timeoutMs?: number
}

export type LimiterOptions = {
  /** Cap for a task that passes no timeoutMs of its own. */
  defaultTimeoutMs?: number
}

export type Limiter = <T>(
  fn: () => Promise<T>,
  opts?: LimitOptions,
) => Promise<T>

export class LimitTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`limiter task did not settle within ${timeoutMs}ms`)
    this.name = 'LimitTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

type Waiter = {
  expire: () => void
  start: () => void
}

export function createLimiter(
  max: number,
  limiterOpts: LimiterOptions = {},
): Limiter {
  let active = 0
  const queue: Waiter[] = []

  const next = () => {
    if (active >= max) return
    const waiter = queue.shift()
    if (waiter) waiter.start()
  }

  return <T>(fn: () => Promise<T>, opts: LimitOptions = {}) =>
    new Promise<T>((resolve, reject) => {
      let queueTimer: ReturnType<typeof setTimeout> | undefined
      const start = () => {
        clearTimeout(queueTimer)
        const capMs = runCap(opts, limiterOpts)
        if (capMs !== undefined && capMs <= 0) {
          reject(new LimitTimeoutError(0))
          next()
          return
        }
        active++
        let done = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = () => {
          if (done) return false
          done = true
          clearTimeout(timer)
          active--
          next()
          return true
        }
        if (capMs !== undefined) {
          timer = setTimeout(() => {
            if (finish()) reject(new LimitTimeoutError(capMs))
          }, capMs)
        }
        let running: Promise<T>
        try {
          running = fn()
        } catch (err) {
          running = Promise.reject(err)
        }
        running.then(
          (value) => {
            if (finish()) resolve(value)
          },
          (err: unknown) => {
            if (finish()) reject(err)
          },
        )
      }
      const waiter: Waiter = {
        expire: () => {
          const at = queue.indexOf(waiter)
          if (at >= 0) queue.splice(at, 1)
          reject(new LimitTimeoutError(0))
        },
        start,
      }
      queue.push(waiter)
      if (opts.deadlineAt !== undefined) {
        const wait = Math.max(0, opts.deadlineAt - Date.now())
        queueTimer = setTimeout(waiter.expire, wait)
      }
      next()
    })
}

function runCap(
  opts: LimitOptions,
  limiterOpts: LimiterOptions,
): number | undefined {
  const own = opts.timeoutMs ?? limiterOpts.defaultTimeoutMs
  if (opts.deadlineAt === undefined) return own
  const left = opts.deadlineAt - Date.now()
  return own === undefined ? left : Math.min(own, left)
}
