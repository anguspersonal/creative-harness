import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { config } from '../src/config.ts'
import { download } from '../src/film/download.ts'
import { flushLive, runFilms } from '../src/film/pipeline.ts'
import { postHooks } from '../src/film/post.ts'
import { filmContact } from '../src/film/sheet.ts'
import type { FilmHooks, FilmOptions } from '../src/film/types.ts'

type NumberKey = 'budgetS' | 'concepts' | 'finalists' | 'shots'

const NUMBERS: Record<string, NumberKey> = {
  '--budget-s': 'budgetS',
  '--concepts': 'concepts',
  '--finalists': 'finalists',
  '--shots': 'shots',
}

const SWITCHES: Record<string, Partial<FilmOptions>> = {
  '--callsheet': { callsheet: true },
  '--gate-clips': { gateClips: true },
  '--no-gate': { gate: false },
  '--no-location-sheet': { locationSheet: false },
  '--no-post': { post: false },
  '--no-signoff': { signoff: false },
  '--poster-ideas': { posterIdeas: true },
}

function transcriptLines(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
}

function parse(argv: string[]) {
  const opts: Partial<FilmOptions> = {}
  const briefs: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const flip = SWITCHES[arg]
    if (flip) {
      Object.assign(opts, flip)
      continue
    }
    if (arg === '--transcript') {
      opts.transcript = transcriptLines(argv[++i] ?? '')
      continue
    }
    const key = NUMBERS[arg]
    if (!key) {
      briefs.push(arg)
      continue
    }
    const n = Number(argv[++i])
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`${arg} needs a positive number`)
    }
    opts[key] = n
  }
  return { briefs, opts }
}

const { briefs, opts } = parse(process.argv.slice(2))
if (!briefs.length) {
  console.error(
    'usage: bun scripts/film.ts <brief.md> [...] [--shots 4] [--no-gate] ' +
      '[--no-signoff] [--no-post] [--gate-clips] [--transcript file.txt]',
  )
  process.exit(2)
}

if (config.mock && process.env.MOCK !== '1') {
  console.error('no FAL key loaded: run from harness/ or set MOCK=1')
  process.exit(2)
}

const EXIT_MS = 2000

function onSignal(name: string) {
  setTimeout(() => process.exit(1), EXIT_MS).unref()
  let wrote = false
  try {
    wrote = flushLive()
  } catch (err) {
    console.error(`flush on ${name} failed: ${String(err)}`)
  }
  console.error(`${name}: ${wrote ? 'last rung kept' : 'no rung written'}`)
  process.exit(wrote ? 0 : 1)
}
process.on('SIGTERM', () => onSignal('SIGTERM'))
process.on('SIGINT', () => onSignal('SIGINT'))

const hooks: FilmHooks = opts.post === false ? {} : { ...postHooks() }
const results = await runFilms(briefs, opts, { hooks })
let failed = 0
for (const r of results) {
  if (r.status === 'rejected') {
    failed++
    const msg = r.reason instanceof Error ? r.reason.message : r.reason
    console.error(`FAILED ${msg}`)
    continue
  }
  const f = r.value
  try {
    const contact = await filmContact(
      f.videoPath,
      f.spans,
      join(f.runDir, 'contact.png'),
    )
    if (f.castUrl) await download(f.castUrl, join(f.runDir, 'cast.png'))
    console.log(`[${f.slug}] contact ${contact}`)
  } catch (err) {
    console.log(`[${f.slug}] contact sheet skipped: ${String(err)}`)
  }
  console.log(
    `OK ${f.slug} ${f.wallS}s $${f.spendUsd.toFixed(3)} ${f.videoPath}`,
  )
}
process.exit(failed ? 1 : 0)
