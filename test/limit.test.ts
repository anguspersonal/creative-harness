import { describe, expect, it } from 'bun:test'
import { createLimiter, LimitTimeoutError } from '../src/util/limit.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function never(): Promise<never> {
  return new Promise(() => {})
}

describe('createLimiter', () => {
  describe('WHEN more tasks queue than the maximum', () => {
    it('never runs more than the maximum at once', async () => {
      // Business rule: fal caps concurrent requests per account.
      const limit = createLimiter(2)
      let active = 0
      let peak = 0
      const task = async () => {
        active++
        peak = Math.max(peak, active)
        await sleep(10)
        active--
      }
      await Promise.all(Array.from({ length: 8 }, () => limit(task)))
      expect(peak).toBe(2)
    })

    it('starts tasks in the order they arrived', async () => {
      const limit = createLimiter(1)
      const started: number[] = []
      const jobs = [0, 1, 2, 3].map((i) =>
        limit(async () => {
          started.push(i)
          await sleep(5)
        }),
      )
      await Promise.all(jobs)
      expect(started).toEqual([0, 1, 2, 3])
    })
  })

  describe('WHEN a task rejects', () => {
    it('frees its slot for the next waiter', async () => {
      const limit = createLimiter(1)
      const failing = limit(async () => {
        throw new Error('boom')
      })
      const next = limit(async () => 'ran')
      await expect(failing).rejects.toThrow('boom')
      expect(await next).toBe('ran')
    })
  })

  describe('WITH a timeout', () => {
    it('rejects a task that never settles and starts the next', async () => {
      // Business rule: a stuck call must not block every later call.
      const limit = createLimiter(1)
      const stuck = limit(never, { timeoutMs: 30 })
      const next = limit(async () => 'ran', { timeoutMs: 30 })
      const t0 = performance.now()
      await expect(stuck).rejects.toBeInstanceOf(LimitTimeoutError)
      expect(await next).toBe('ran')
      expect(performance.now() - t0).toBeLessThan(500)
    })

    it('starts the clock when the task starts, not while it queues', async () => {
      const limit = createLimiter(1)
      const first = limit(() => sleep(80).then(() => 'a'))
      const second = limit(() => sleep(40).then(() => 'b'), { timeoutMs: 60 })
      expect(await first).toBe('a')
      expect(await second).toBe('b')
    })

    it('swallows the late result of a task that timed out', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (e: unknown) => unhandled.push(e)
      process.on('unhandledRejection', onUnhandled)
      try {
        const limit = createLimiter(1)
        const late = limit(
          () => sleep(60).then(() => Promise.reject(new Error('late'))),
          { timeoutMs: 20 },
        )
        await expect(late).rejects.toBeInstanceOf(LimitTimeoutError)
        await sleep(120)
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('frees the slot once when the timed-out task settles', async () => {
      const limit = createLimiter(1)
      let active = 0
      let peak = 0
      const track = async () => {
        active++
        peak = Math.max(peak, active)
        await sleep(40)
        active--
      }
      const slow = limit(() => sleep(60), { timeoutMs: 20 })
      const rest = [limit(track), limit(track), limit(track)]
      await expect(slow).rejects.toBeInstanceOf(LimitTimeoutError)
      await Promise.all(rest)
      expect(peak).toBe(1)
    })
  })

  describe('WITHOUT a timeout', () => {
    it('lets a slow task finish', async () => {
      const limit = createLimiter(1)
      expect(await limit(() => sleep(60).then(() => 'slow'))).toBe('slow')
    })
  })

  describe('WITH a default timeout', () => {
    it('applies it to a call that passes none', async () => {
      // Business rule: no call may hold a slot for ever.
      const limit = createLimiter(1, { defaultTimeoutMs: 30 })
      const stuck = limit(never)
      const next = limit(async () => 'ran')
      await expect(stuck).rejects.toBeInstanceOf(LimitTimeoutError)
      expect(await next).toBe('ran')
    })

    it('lets a call keep its own longer timeout', async () => {
      const limit = createLimiter(1, { defaultTimeoutMs: 20 })
      const slow = limit(() => sleep(60).then(() => 'slow'), {
        timeoutMs: 500,
      })
      expect(await slow).toBe('slow')
    })
  })

  describe('WITH a deadline', () => {
    it('rejects a queued task at the deadline and never runs it', async () => {
      // Business rule: queue time counts against the batch window.
      const limit = createLimiter(1)
      const blocker = limit(() => sleep(120))
      let ran = false
      const t0 = performance.now()
      const late = limit(
        async () => {
          ran = true
        },
        { deadlineAt: Date.now() + 30 },
      )
      const after = limit(async () => 'after')
      await expect(late).rejects.toBeInstanceOf(LimitTimeoutError)
      expect(performance.now() - t0).toBeLessThan(100)
      await blocker
      expect(await after).toBe('after')
      expect(ran).toBe(false)
    })

    it('rejects a task that would only start after the deadline', async () => {
      const limit = createLimiter(1)
      const blocker = limit(() => sleep(50))
      let ran = false
      const late = limit(
        async () => {
          ran = true
        },
        { deadlineAt: Date.now() - 1 },
      )
      await expect(late).rejects.toBeInstanceOf(LimitTimeoutError)
      await blocker
      expect(ran).toBe(false)
    })

    it('caps the run time of a started task at the deadline', async () => {
      const limit = createLimiter(1)
      const t0 = performance.now()
      const stuck = limit(never, {
        deadlineAt: Date.now() + 40,
        timeoutMs: 5000,
      })
      await expect(stuck).rejects.toBeInstanceOf(LimitTimeoutError)
      expect(performance.now() - t0).toBeLessThan(500)
    })

    it('does not slow a task that finishes before the deadline', async () => {
      const limit = createLimiter(1)
      const quick = limit(async () => 'quick', {
        deadlineAt: Date.now() + 1000,
      })
      expect(await quick).toBe('quick')
    })
  })
})
