import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_TIMING,
  FAST_FLAGS,
  allOk,
  checkOutputs,
  formatTable,
  keyFor,
  parseKeys,
  planBatch,
  runBatch,
  type Timing,
} from '../src/film/batch.ts'

const HARNESS = join(import.meta.dir, '..')
const KEY_A = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const KEY_B = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const KEY_C = 'cccccccccccccccccccccccc'

const FAKE = `
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const brief = args[0] ?? ''
const slug = (brief.split('/').pop() ?? '').replace(/\\.[^.]+$/, '')
const fast = args.includes('--concepts')
console.log('keylen=' + (process.env.FAL_KEY ?? '').length)
console.log('args=' + args.slice(1).join(' '))

function write() {
  const dir = join(process.env.FAKE_OUT ?? '', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'final.mp4'), Buffer.alloc(60_000, 1))
  writeFileSync(join(dir, 'traces.json'), '{"steps":[]}')
}

if (slug.startsWith('rungkill')) {
  const dir = join(process.env.FAKE_OUT ?? '', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'final.mp4'), Buffer.alloc(60_000, 1))
  writeFileSync(join(dir, 'traces.json'), '{"film":{"rung":2}}')
  process.on('SIGTERM', () => console.log('ignored term'))
  setInterval(() => {}, 1000)
} else if (slug.startsWith('stubborn') && !fast) {
  process.on('SIGTERM', () => console.log('ignored term'))
  setInterval(() => {}, 1000)
} else if (slug.startsWith('hang') && !fast) {
  setInterval(() => {}, 1000)
} else if (slug.startsWith('empty')) {
  console.log('wrote nothing')
} else if (slug.startsWith('partial')) {
  const dir = join(process.env.FAKE_OUT ?? '', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'final.mp4'), Buffer.alloc(60_000, 1))
  writeFileSync(join(dir, 'traces.json'), 'not json {')
} else {
  write()
}
`

const TINY: Timing = {
  fastBelowS: 0,
  killSlackS: 0.25,
  marginS: 10,
  minBudgetS: 1,
  minRetryS: 1,
  termGraceS: 0.25,
}

let root = ''
let fakePath = ''
let cmd: string[] = []
let seq = 0

function brief(name: string): string {
  const path = join(root, 'briefs', `${name}.md`)
  writeFileSync(path, `# ${name}\n`)
  return path
}

function setup(): { out: string; logs: string } {
  const dir = join(root, `run-${++seq}`)
  const out = join(dir, 'outputs')
  const logs = join(dir, 'logs')
  mkdirSync(out, { recursive: true })
  return { logs, out }
}

function readAll(dir: string): string {
  return readdirSync(dir)
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n')
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'batch-test-'))
  mkdirSync(join(root, 'briefs'))
  fakePath = join(root, 'fake.ts')
  writeFileSync(fakePath, FAKE)
  cmd = [process.execPath, fakePath]
})

afterAll(() => {
  rmSync(root, { force: true, recursive: true })
})

describe('parseKeys', () => {
  describe('WITH FAL_KEYS set', () => {
    it('splits on commas and trims blanks', () => {
      const env = { FAL_KEY: 'single', FAL_KEYS: ' a1 , b2,,c3 ' }
      expect(parseKeys(env)).toEqual(['a1', 'b2', 'c3'])
    })
  })

  describe('WITHOUT FAL_KEYS', () => {
    it('falls back to FAL_KEY', () => {
      expect(parseKeys({ FAL_KEY: 'single' })).toEqual(['single'])
    })

    it('returns no keys when neither is set', () => {
      expect(parseKeys({ FAL_KEY: '' })).toEqual([])
    })
  })
})

describe('planBatch', () => {
  const four = (keyCount: number) =>
    planBatch({ briefCount: 4, keyCount, totalS: 900 })

  describe('WITH 4 briefs and 1 key', () => {
    it('runs 4 rounds on the fast flags', () => {
      // Business rule: the batch ends inside the window, fast if tight.
      expect(four(1)).toEqual({
        budgetS: 195,
        fast: true,
        parallel: 1,
        rounds: 4,
      })
    })
  })

  describe('WITH 4 briefs and 2 keys', () => {
    it('runs 2 rounds at full quality', () => {
      expect(four(2)).toEqual({
        budgetS: 420,
        fast: false,
        parallel: 2,
        rounds: 2,
      })
    })
  })

  describe('WITH 4 briefs and 3 keys', () => {
    it('runs 3 at once, so 2 rounds', () => {
      expect(four(3)).toEqual({
        budgetS: 420,
        fast: false,
        parallel: 3,
        rounds: 2,
      })
    })
  })

  describe('WITH an explicit parallel count', () => {
    it('overrides the key count', () => {
      const plan = planBatch({
        briefCount: 4,
        keyCount: 3,
        parallel: 4,
        totalS: 900,
      })
      expect(plan.rounds).toBe(1)
      expect(plan.budgetS).toBe(870)
    })
  })

  describe('WITH a floor that fits the window', () => {
    it('lifts the budget to 150 seconds', () => {
      const plan = planBatch({ briefCount: 2, keyCount: 1, totalS: 355 })
      expect(plan.budgetS).toBe(150)
      expect(plan.fast).toBe(true)
      expect(plan.warning).toBeUndefined()
    })
  })

  describe('WITH a floor that does not fit the window', () => {
    it('shrinks the budget, goes fast and warns', () => {
      // Business rule: the window wins over the floor.
      const plan = planBatch({ briefCount: 4, keyCount: 1, totalS: 600 })
      expect(plan.budgetS).toBe(120)
      expect(plan.fast).toBe(true)
      expect(plan.warning).toBe(
        'window too small: 4 briefs, 1 keys, 120 s each',
      )
    })
  })

  describe('WITH any briefs, keys and window', () => {
    it('keeps rounds * (budget + kill slack) inside the window', () => {
      for (const briefCount of [1, 2, 3, 4, 5, 6]) {
        for (const keyCount of [1, 2, 3]) {
          for (const totalS of [300, 600, 900, 1100]) {
            const plan = planBatch({ briefCount, keyCount, totalS })
            const used =
              plan.rounds * (plan.budgetS + DEFAULT_TIMING.killSlackS)
            const label = `${briefCount}b ${keyCount}k ${totalS}s`
            expect([label, used <= totalS]).toEqual([label, true])
            if (plan.budgetS < DEFAULT_TIMING.minBudgetS) {
              expect([label, plan.fast, typeof plan.warning]).toEqual([
                label,
                true,
                'string',
              ])
            }
          }
        }
      }
    })
  })

  describe('WITH B exactly 240', () => {
    it('keeps the full flags', () => {
      const plan = planBatch({ briefCount: 1, keyCount: 1, totalS: 270 })
      expect(plan.budgetS).toBe(240)
      expect(plan.fast).toBe(false)
    })
  })
})

describe('keyFor', () => {
  it('hands keys out round-robin', () => {
    const keys = ['k0', 'k1', 'k2']
    expect([0, 1, 2, 3, 4].map((i) => keyFor(keys, i))).toEqual([
      'k0',
      'k1',
      'k2',
      'k0',
      'k1',
    ])
  })
})

describe('checkOutputs', () => {
  const put = (dir: string, mp4Bytes: number, traces: string) => {
    mkdirSync(join(dir, 'x'), { recursive: true })
    writeFileSync(join(dir, 'x', 'final.mp4'), Buffer.alloc(mp4Bytes, 1))
    writeFileSync(join(dir, 'x', 'traces.json'), traces)
  }

  describe('WITH both files good', () => {
    it('passes and reports the size', () => {
      const { out } = setup()
      put(out, 60_000, '{}')
      const check = checkOutputs(out, 'x', 0)
      expect(check.ok).toBe(true)
      expect(check.bytes).toBe(60_000)
    })
  })

  describe('WITH a video under 50 kB', () => {
    it('fails', () => {
      const { out } = setup()
      put(out, 1000, '{}')
      expect(checkOutputs(out, 'x', 0).ok).toBe(false)
    })
  })

  describe('WITH traces that are not JSON', () => {
    it('fails', () => {
      const { out } = setup()
      put(out, 60_000, 'oops {')
      expect(checkOutputs(out, 'x', 0).ok).toBe(false)
    })
  })

  describe('WITHOUT the files', () => {
    it('fails', () => {
      const { out } = setup()
      expect(checkOutputs(out, 'x', 0).ok).toBe(false)
    })
  })

  describe('WITH files older than the attempt', () => {
    it('fails, so a stale film never passes for a new one', () => {
      const { out } = setup()
      put(out, 60_000, '{}')
      const old = new Date(Date.now() - 3_600_000)
      for (const f of ['final.mp4', 'traces.json']) {
        utimesSync(join(out, 'x', f), old, old)
      }
      expect(checkOutputs(out, 'x', Date.now() - 1000).ok).toBe(false)
    })
  })
})

describe('runBatch', () => {
  const base = (dirs: { logs: string; out: string }, keys = [KEY_A]) => ({
    command: cmd,
    cwd: root,
    env: { ...process.env, FAKE_OUT: dirs.out },
    keys,
    logDir: dirs.logs,
    log: () => {},
    outDir: dirs.out,
    timing: TINY,
    totalS: 6,
  })

  describe('WITH a child that writes both files', () => {
    it('is OK in one attempt and logs to the batch log dir', async () => {
      const dirs = setup()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('ok-one')],
      })
      expect(results[0]?.state).toBe('OK')
      expect(results[0]?.attempts).toBe(1)
      expect(results[0]?.bytes).toBe(60_000)
      expect(allOk(results)).toBe(true)
      expect(readAll(dirs.logs)).toContain('keylen=24')
    })
  })

  describe('WITH a child that hangs the first time', () => {
    it('kills it, retries on the fast flags and succeeds', async () => {
      const dirs = setup()
      const t0 = performance.now()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('hang-once')],
      })
      const took = (performance.now() - t0) / 1000
      expect(results[0]?.state).toBe('RETRIED')
      expect(results[0]?.attempts).toBe(2)
      expect(took).toBeLessThan(5)
      const log = readAll(dirs.logs)
      expect(log).toContain(`args=--budget-s`)
      expect(log).toContain(FAST_FLAGS.join(' '))
    })
  })

  describe('WITH a child that ignores SIGTERM', () => {
    it('is killed with SIGKILL after the grace period', async () => {
      const dirs = setup()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('stubborn-once')],
      })
      expect(results[0]?.state).toBe('RETRIED')
      expect(readAll(dirs.logs)).toContain('ignored term')
    })
  })

  describe('WITH a child that writes nothing', () => {
    it('retries once, then FAILED', async () => {
      const dirs = setup()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('empty-one')],
      })
      expect(results[0]?.state).toBe('FAILED')
      expect(results[0]?.attempts).toBe(2)
      expect(allOk(results)).toBe(false)
    })
  })

  describe('WITH traces that do not parse', () => {
    it('counts the brief as failed', async () => {
      const dirs = setup()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('partial-one')],
      })
      expect(results[0]?.state).toBe('FAILED')
    })
  })

  describe('WITH stale files from an earlier run', () => {
    it('does not accept them from a child that writes nothing', async () => {
      const dirs = setup()
      const dir = join(dirs.out, 'empty-stale')
      mkdirSync(dir)
      writeFileSync(join(dir, 'final.mp4'), Buffer.alloc(60_000, 1))
      writeFileSync(join(dir, 'traces.json'), '{}')
      const old = new Date(Date.now() - 3_600_000)
      for (const f of ['final.mp4', 'traces.json']) {
        utimesSync(join(dir, f), old, old)
      }
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('empty-stale')],
      })
      expect(results[0]?.state).toBe('FAILED')
    })
  })

  describe('WITHOUT time left for a retry', () => {
    it('marks FAILED after one attempt', async () => {
      const dirs = setup()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('empty-late')],
        timing: { ...TINY, minRetryS: 100 },
        totalS: 6,
      })
      expect(results[0]?.state).toBe('FAILED')
      expect(results[0]?.attempts).toBe(1)
    })
  })

  describe('WITH a child that writes its files then ignores SIGTERM', () => {
    it('is killed at the limit and still passes, with its rung', async () => {
      // Business rule: an early rung written to disk survives the kill.
      const dirs = setup()
      const lines: string[] = []
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('rungkill-one')],
        log: (line) => lines.push(line),
      })
      expect(results[0]?.state).toBe('OK')
      expect(results[0]?.attempts).toBe(1)
      expect(results[0]?.killed).toBe(true)
      expect(results[0]?.rung).toBe(2)
      expect(lines.join('\n')).toContain('rung 2')
      expect(lines.join('\n')).toContain('killed at limit')
    })
  })

  describe('WITH a child that writes nothing and overruns', () => {
    it('fails without a retry when the window has no room', async () => {
      const dirs = setup()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('hang-noroom')],
        timing: { ...TINY, minRetryS: 100 },
      })
      expect(results[0]?.state).toBe('FAILED')
      expect(results[0]?.attempts).toBe(1)
      expect(results[0]?.killed).toBe(true)
    })
  })

  describe('WITH more briefs than parallel slots', () => {
    it('never runs more children than parallel, and finishes all', async () => {
      const dirs = setup()
      const results = await runBatch({
        ...base(dirs),
        briefs: [brief('ok-a'), brief('ok-b'), brief('ok-c')],
        parallel: 2,
        totalS: 30,
      })
      expect(results.map((r) => r.state)).toEqual(['OK', 'OK', 'OK'])
    })
  })

  describe('WITH several keys', () => {
    it('gives each child its own key by length only', async () => {
      const dirs = setup()
      const keys = ['k'.repeat(5), 'k'.repeat(6), 'k'.repeat(7)]
      await runBatch({
        ...base(dirs, keys),
        briefs: [brief('ok-k1'), brief('ok-k2'), brief('ok-k3')],
        totalS: 30,
      })
      const lens = ['ok-k1', 'ok-k2', 'ok-k3'].map((slug) =>
        readFileSync(join(dirs.logs, `${slug}.log`), 'utf8'),
      )
      expect(lens[0]).toContain('keylen=5')
      expect(lens[1]).toContain('keylen=6')
      expect(lens[2]).toContain('keylen=7')
    })
  })

  describe('WITH a .env file in the child working directory', () => {
    it('hands the child its assigned key over the .env value', async () => {
      // Business rule: bun loads .env, so the child env must win over it.
      const dirs = setup()
      const cwd = join(root, `cwd-${seq}`)
      mkdirSync(cwd)
      writeFileSync(join(cwd, '.env'), `FAL_KEY=${'z'.repeat(40)}\n`)
      await runBatch({
        ...base(dirs, ['q'.repeat(9)]),
        briefs: [brief('ok-env')],
        cwd,
      })
      const log = readAll(dirs.logs)
      expect(log).toContain('keylen=9')
      expect(log).not.toContain('keylen=40')
    })
  })

  describe('WITH FAL_KEYS in the parent environment', () => {
    it('does not pass the key list on to the child', async () => {
      const dirs = setup()
      const probe = join(root, 'probe.ts')
      writeFileSync(
        probe,
        "console.log('keys=' + (process.env.FAL_KEYS ?? 'unset'))\n",
      )
      await runBatch({
        ...base(dirs),
        briefs: [brief('empty-probe')],
        command: [process.execPath, probe],
        env: { ...process.env, FAL_KEYS: `${KEY_A},${KEY_B}` },
      })
      expect(readAll(dirs.logs)).toContain('keys=unset')
    })
  })
})

describe('formatTable', () => {
  it('lists brief, state, seconds, size and attempts', () => {
    const table = formatTable([
      {
        attempts: 2,
        brief: '/x/briefs/a.md',
        bytes: 123_456,
        killed: true,
        rung: 3,
        seconds: 12.34,
        slug: 'a',
        state: 'RETRIED',
      },
    ])
    expect(table).toContain('brief')
    expect(table).toContain('RETRIED')
    expect(table).toContain('rung 3')
    expect(table).toContain('killed at limit')
    expect(table).toContain('12')
    expect(table).toContain('2')
  })
})

describe('scripts/batch.ts', () => {
  const run = async (names: string[], keys: string) => {
    const dirs = setup()
    const proc = Bun.spawn(
      [
        process.execPath,
        'scripts/batch.ts',
        ...names.map(brief),
        '--total-s',
        '900',
        '--cmd',
        cmd.join(' '),
        '--out-dir',
        dirs.out,
        '--log-dir',
        dirs.logs,
      ],
      {
        cwd: HARNESS,
        env: {
          ...process.env,
          FAKE_OUT: dirs.out,
          FAL_KEY: '',
          FAL_KEYS: keys,
        },
        stderr: 'pipe',
        stdout: 'pipe',
      },
    )
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const code = await proc.exited
    return { code, dirs, stderr, stdout }
  }

  describe('WITH every brief producing both files', () => {
    it('exits 0, prints the plan and table, never shows a key', async () => {
      const { code, dirs, stderr, stdout } = await run(
        ['ok-cli-a', 'ok-cli-b'],
        `${KEY_A},${KEY_B}`,
      )
      expect(code).toBe(0)
      expect(stdout).toContain('rounds')
      expect(stdout).toContain('ok-cli-a')
      const everything = [stdout, stderr, readAll(dirs.logs)].join('\n')
      for (const key of [KEY_A, KEY_B, KEY_C]) {
        expect(everything).not.toContain(key)
      }
    })
  })

  describe('WITH a brief that never produces files', () => {
    it('exits 1', async () => {
      const { code, stdout } = await run(['ok-cli-c', 'empty-cli'], KEY_A)
      expect(code).toBe(1)
      expect(stdout).toContain('FAILED')
    })
  })

  describe('WITH a window too small for the briefs', () => {
    it('prints the plan warning', async () => {
      const dirs = setup()
      const proc = Bun.spawn(
        [
          process.execPath,
          'scripts/batch.ts',
          ...['ok-w1', 'ok-w2', 'ok-w3', 'ok-w4'].map(brief),
          '--total-s',
          '600',
          '--cmd',
          cmd.join(' '),
          '--out-dir',
          dirs.out,
          '--log-dir',
          dirs.logs,
        ],
        {
          cwd: HARNESS,
          env: { ...process.env, FAKE_OUT: dirs.out, FAL_KEYS: KEY_A },
          stderr: 'pipe',
          stdout: 'pipe',
        },
      )
      const stdout = await new Response(proc.stdout).text()
      await proc.exited
      expect(stdout).toContain('window too small: 4 briefs, 1 keys, 120 s each')
    })
  })

  describe('WITHOUT any key', () => {
    it('exits 2 and says so', async () => {
      const { code, stderr } = await run(['ok-cli-d'], '')
      expect(code).toBe(2)
      expect(stderr.toLowerCase()).toContain('key')
    })
  })
})

describe('DEFAULT_TIMING', () => {
  it('holds the production numbers', () => {
    expect(DEFAULT_TIMING).toEqual({
      fastBelowS: 240,
      killSlackS: 25,
      marginS: 30,
      minBudgetS: 150,
      minRetryS: 120,
      termGraceS: 5,
    })
  })
})
