import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildMakingOf } from '../src/film/makingof.ts'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    repo: { type: 'string' },
    slug: { type: 'string' },
  },
})

const runArg = positionals[0]
if (!runArg) {
  console.error(
    'usage: bun scripts/makingof.ts <runDir> [--out <dir>] '
      + '[--slug <slug>] [--repo <root>]',
  )
  process.exit(2)
}

const runDir = resolve(runArg)
const repoRoot = resolve(values.repo ?? join(import.meta.dir, '..', '..'))
const slug = values.slug ?? slugForRun(basename(runDir))

function slugForRun(runId: string): string {
  const outputs = join(repoRoot, 'outputs')
  if (!existsSync(outputs)) return runId
  for (const dir of readdirSync(outputs)) {
    const path = join(outputs, dir, 'traces.json')
    if (!existsSync(path)) continue
    try {
      const traces: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const id = typeof traces === 'object' && traces !== null
        ? Reflect.get(traces, 'run_id')
        : undefined
      if (id === runId) return dir
    } catch {
      continue
    }
  }
  return runId
}
const outDir = resolve(values.out ?? join(repoRoot, 'outputs', slug))
const result = buildMakingOf({ outDir, repoRoot, runDir, slug })
console.log(`${result.htmlPath} (${result.assets.length} assets)`)
