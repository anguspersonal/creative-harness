import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { BrandKit } from '../src/brand/kit.ts'
import { config } from '../src/config.ts'
import { download } from '../src/film/download.ts'
import { type FilmDeps, flushLive, runFilms } from '../src/film/pipeline.ts'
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

function loadBrandKit(path: string): BrandKit {
  if (!path) throw new Error('--brand-kit needs a JSON file path')
  return JSON.parse(readFileSync(path, 'utf8')) as BrandKit
}

export function parseFilmArgs(argv: string[]) {
  const opts: Partial<FilmOptions> = {}
  const briefs: string[] = []
  let brandKitPath: string | undefined
  let outputDir: string | undefined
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
    if (arg === '--brand-kit') {
      brandKitPath = argv[++i] ?? ''
      if (!brandKitPath) throw new Error('--brand-kit needs a JSON file path')
      continue
    }
    if (arg === '--output-dir') {
      outputDir = argv[++i] ?? ''
      if (!outputDir) throw new Error('--output-dir needs a directory path')
      continue
    }
    if (arg === '--rubric') {
      const p = argv[++i] ?? ''
      if (!p) throw new Error('--rubric needs a file path')
      process.env.RUBRIC_PATH = p
      continue
    }
    if (arg === '--rubric-film') {
      const p = argv[++i] ?? ''
      if (!p) throw new Error('--rubric-film needs a file path')
      process.env.RUBRIC_FILM_PATH = p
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
  return { brandKitPath, briefs, opts, outputDir }
}

if (import.meta.main) {
  const { brandKitPath, briefs, opts, outputDir } = parseFilmArgs(
    process.argv.slice(2),
  )
  if (!briefs.length) {
    console.error(
      'usage: bun scripts/film.ts <brief.md> [...] [--shots 4] [--brand-kit kit.json] ' +
        '[--output-dir dir] [--rubric file.md] [--rubric-film file.md] [--no-gate] ' +
        '[--no-signoff] [--no-post] [--gate-clips] [--transcript file.txt]',
    )
    process.exit(2)
  }

  if (config.mock && process.env.MOCK !== '1') {
    console.error(
      'no Google/Vertex or FAL credentials loaded: set GEMINI_API_KEY, ' +
        'GOOGLE_GENAI_USE_VERTEXAI=1 + GOOGLE_CLOUD_PROJECT, FAL_KEY, or MOCK=1',
    )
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
  const deps: FilmDeps = { hooks }
  if (brandKitPath) {
    const kit = loadBrandKit(brandKitPath)
    deps.buildKit = async () => kit
  }
  if (outputDir) {
    deps.outputsDir = outputDir
  }

  const results = await runFilms(briefs, opts, deps)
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
}
