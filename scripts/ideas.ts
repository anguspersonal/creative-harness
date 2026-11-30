import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { parseBrief } from '../src/brand/brief.ts'
import type { BrandKit } from '../src/brand/kit.ts'
import { callSheetDigest, writeCallSheet } from '../src/film/callsheet.ts'
import { filmIdeas } from '../src/film/ideas.ts'
import { Run } from '../src/trace.ts'

const args = process.argv.slice(2)
const sheetWanted = args.includes('--sheet')
const nAt = args.indexOf('--n')
const n = nAt >= 0 ? Number(args[nAt + 1]) : 4
const file = args.find(
  (arg, i) => !arg.startsWith('--') && args[i - 1] !== '--n',
)
if (!file || !Number.isInteger(n) || n < 1) {
  console.error('usage: bun scripts/ideas.ts <brief.md> [--n 4] [--sheet]')
  process.exit(1)
}

function bareKit(text: string): BrandKit {
  const brief = parseBrief(text)
  return {
    description: brief.description,
    isPhysical: false,
    lifestyleRefs: [],
    mustNotInvent: [],
    name: brief.name,
    notes: [],
    palette: [],
    productDescription: '',
    productRefs: [],
    tone: '',
  }
}

const text = readFileSync(resolve(file), 'utf8')
const run = new Run(text.slice(0, 80), {})
const start = performance.now()

let brief = text
if (sheetWanted) {
  const sheet = await writeCallSheet(
    { briefText: text, kit: bareKit(text) },
    run,
  )
  const digest = callSheetDigest(sheet)
  console.log(digest)
  console.log('')
  brief = `${text.trim()}\n\n${digest}`
}

const concepts = await filmIdeas(brief, n, run)
for (const concept of concepts) {
  console.log(`${concept.id} ${concept.title} [${concept.axis}]`)
  console.log(`  hook: ${concept.hook}`)
  console.log(`  idea: ${concept.idea}`)
  console.log(`  why: ${concept.whyItWorks}`)
  console.log('')
}
for (const event of run.state.events) {
  if (event.stage === 'diverge' || event.stage === 'error') {
    console.log(event.message)
  }
}
const seconds = ((performance.now() - start) / 1000).toFixed(1)
console.log(
  `ideas ${seconds}s | spend $${run.state.spend.usd.toFixed(4)}`,
)
