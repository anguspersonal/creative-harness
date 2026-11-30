import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { parseBrief } from '../src/brand/brief.ts'
import { config } from '../src/config.ts'
import { materialise } from '../src/film/sheet.ts'
import { falMedia } from '../src/film/steps.ts'
import { slugFromBriefPath } from '../src/film/traces.ts'
import { BASELINE_SPECS } from '../src/models.ts'
import { Run } from '../src/trace.ts'

const SECONDS = 10
const TIMEOUT_MS = 300_000

const { positionals, values } = parseArgs({
  allowPositionals: true,
  args: Bun.argv.slice(2),
  options: { out: { type: 'string' } },
})
const briefPath = positionals[0]
if (!briefPath) {
  console.error('usage: bun scripts/baseline.ts <brief.md> [--out <file>]')
  process.exit(2)
}

const brief = parseBrief(await Bun.file(briefPath).text())
const slug = slugFromBriefPath(briefPath)
const out = resolve(
  values.out ??
    join(import.meta.dir, '..', 'runs', 'demo', 'baseline', `${slug}.mp4`),
)
const prompt = `A video advert for ${brief.name}. ${brief.description}`

const run = new Run(`baseline ${slug}`, {})
await mkdir(dirname(out), { recursive: true })
const media = await falMedia(
  BASELINE_SPECS.textToVideo,
  { prompt, seconds: SECONDS },
  { run, tag: `baseline-${slug}`, timeoutMs: TIMEOUT_MS },
)
await materialise(media.url, out)

const meta = {
  endpoint: BASELINE_SPECS.textToVideo.endpoint,
  estUsd: config.mock ? 0 : media.estUsd,
  mock: config.mock,
  prompt,
  seconds: Math.round(media.ms / 100) / 10,
  secondsRequested: SECONDS,
}
const jsonPath = `${out.replace(/\.[^./]+$/, '')}.json`
await Bun.write(jsonPath, `${JSON.stringify(meta, null, 2)}\n`)
console.log(`${out}\n${JSON.stringify(meta)}`)
