import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  allOk,
  formatTable,
  killLiveChildren,
  parseKeys,
  planBatch,
  repoRoot,
  runBatch,
} from '../src/film/batch.ts'

const USAGE =
  'usage: bun scripts/batch.ts <brief.md>... ' +
  '[--total-s 900] [--parallel N] [--cmd "<command>"]'
const HARNESS = resolve(import.meta.dir, '..')

interface Args {
  briefs: string[]
  cmd: string
  logDir: string
  outDir: string
  parallel: number | undefined
  totalS: number
}

function positive(flag: string, raw: string | undefined): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${flag} needs a positive number`)
    process.exit(2)
  }
  return n
}

function parse(argv: string[]): Args {
  const args: Args = {
    briefs: [],
    cmd: `${process.execPath} scripts/film.ts`,
    logDir: join(HARNESS, 'runs', 'batch'),
    outDir: join(repoRoot(), 'outputs'),
    parallel: undefined,
    totalS: 900,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    const value = argv[i + 1]
    switch (arg) {
      case '--cmd':
        args.cmd = value ?? ''
        i++
        break
      case '--log-dir':
        args.logDir = resolve(value ?? '')
        i++
        break
      case '--out-dir':
        args.outDir = resolve(value ?? '')
        i++
        break
      case '--parallel':
        args.parallel = Math.floor(positive(arg, value))
        i++
        break
      case '--total-s':
        args.totalS = positive(arg, value)
        i++
        break
      default:
        args.briefs.push(resolve(arg))
    }
  }
  return args
}

const args = parse(process.argv.slice(2))
if (args.briefs.length === 0) {
  console.error(USAGE)
  process.exit(2)
}
const missing = args.briefs.filter((b) => !existsSync(b))
if (missing.length > 0) {
  console.error(`brief not found: ${missing.join(', ')}`)
  process.exit(2)
}
const keys = parseKeys(process.env)
if (keys.length === 0) {
  console.error('no fal key: set FAL_KEYS (comma-separated) or FAL_KEY')
  process.exit(2)
}

const plan = planBatch({
  briefCount: args.briefs.length,
  keyCount: keys.length,
  totalS: args.totalS,
  ...(args.parallel === undefined ? {} : { parallel: args.parallel }),
})
console.log(
  `plan: ${args.briefs.length} briefs, ${keys.length} keys, ` +
    `parallel ${plan.parallel}, rounds ${plan.rounds}, ` +
    `budget ${plan.budgetS}s per film, ` +
    `${plan.fast ? 'fast flags' : 'full flags'}, window ${args.totalS}s`,
)

if (plan.warning) console.log(`warning: ${plan.warning}`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    killLiveChildren()
    process.exit(130)
  })
}

const results = await runBatch({
  briefs: args.briefs,
  command: args.cmd.split(/\s+/).filter((part) => part !== ''),
  cwd: HARNESS,
  keys,
  log: (line) => console.log(line),
  logDir: args.logDir,
  outDir: args.outDir,
  totalS: args.totalS,
  ...(args.parallel === undefined ? {} : { parallel: args.parallel }),
})

console.log(`\n${formatTable(results)}`)
process.exit(allOk(results) ? 0 : 1)
