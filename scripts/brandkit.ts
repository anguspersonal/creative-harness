import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildBrandKit } from '../src/brand/kit.ts'
import { parseBrief } from '../src/brand/brief.ts'
import { scrapePage } from '../src/brand/scrape.ts'
import { Run } from '../src/trace.ts'

const file = process.argv[2]
if (!file) {
  console.error('usage: bun scripts/brandkit.ts <brief-file-anywhere>')
  process.exit(1)
}

const text = readFileSync(resolve(file), 'utf8')
const run = new Run(text.slice(0, 80), {})
const started = performance.now()
const kit = await buildBrandKit(text, run)
const seconds = ((performance.now() - started) / 1000).toFixed(1)
console.log(JSON.stringify(kit, null, 2))

const brief = parseBrief(text)
const facts = brief.url ? await scrapePage(brief.url) : undefined
const refs =
  kit.productRefs.length + kit.lifestyleRefs.length + (kit.logoRef ? 1 : 0)
const scrape = !facts ? 'no url' : facts.ok ? 'ok' : `blocked (${facts.error})`
const count = facts?.ok ? facts.images.length : 0
console.log(`scrape ${scrape} | ${count} candidates | ${refs} refs kept`)
console.log(`kit built in ${seconds}s`)
if (facts?.ok) {
  for (const img of facts.images.slice(0, 3)) console.log(`  ${img.url}`)
}

const event = run.state.events.find((e) => e.stage === 'brief')
const data = (event?.data ?? {}) as Record<string, any>
const logo = kit.logo
console.log(`product source: ${kit.productSource}`)
console.log(`brand mark: ${logo?.source} mono=${logo?.mono} hex=${logo?.hex}`)
console.log(`  file: ${logo?.path ?? '(typeset, no file)'}`)
console.log(`  url: ${logo?.url ?? '(none)'}`)
console.log(`seconds per rung: ${JSON.stringify(data.rungMs)}`)
console.log(`rung detail: ${JSON.stringify(data.rungInfo, null, 1)}`)
console.log(`rejected: ${JSON.stringify(data.rejected)}`)
const stages = ['scrapeMs', 'prepareMs', 'uploadMs', 'pickMs']
console.log(`stage ms: ${stages.map((k) => `${k}=${data[k]}`).join(' ')}`)
const claims = kit.claims ?? []
const dropped = data.claims?.dropped ?? 0
console.log(`claims: ${claims.length} kept, ${dropped} dropped`)
for (const c of claims) {
  console.log(`  claim [${c.kind}] ${c.text} | ${c.url}`)
  console.log(`    quote: ${c.quote}`)
}
console.log(`fal spend: $${run.state.spend.usd.toFixed(4)}`)
for (const s of kit.sources ?? []) {
  console.log(`  source [${s.rung}] ${s.url.slice(0, 100)} | ${s.why}`)
}
