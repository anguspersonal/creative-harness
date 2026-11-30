import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { parseBrief } from '../src/brand/brief.ts'
import type { BrandKit } from '../src/brand/kit.ts'
import { callSheetDigest, writeCallSheet } from '../src/film/callsheet.ts'
import { filmIdeas } from '../src/film/ideas.ts'
import { filmTournament } from '../src/film/judge.ts'
import type { Contender } from '../src/harness/selector.ts'
import { tournament } from '../src/harness/selector.ts'
import { Run } from '../src/trace.ts'

const args = process.argv.slice(2)
const sheetWanted = args.includes('--sheet')
const bothWanted = args.includes('--both')
const nAt = args.indexOf('--n')
const n = nAt >= 0 ? Number(args[nAt + 1]) : 4
const file = args.find(
  (arg, i) => !arg.startsWith('--') && args[i - 1] !== '--n',
)
if (!file || !Number.isInteger(n) || n < 1) {
  console.error(
    'usage: bun scripts/judge.ts <brief.md> [--n 4] [--sheet] [--both]',
  )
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

function seconds(since: number): string {
  return ((performance.now() - since) / 1000).toFixed(1)
}

function titleOf(field: Contender[], id: string): string {
  return field.find((c) => c.concept.id === id)?.concept.title ?? id
}

const text = readFileSync(resolve(file), 'utf8')
const run = new Run(text.slice(0, 80), {})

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

const ideasStart = performance.now()
const concepts = await filmIdeas(brief, n, run)
const ideasSeconds = seconds(ideasStart)
const field: Contender[] = concepts.map((concept) => ({ concept }))

const filmStart = performance.now()
const film = await filmTournament(brief, field, 'Film', run)
const filmSeconds = seconds(filmStart)

console.log('Film judge ranking')
film.ranked.forEach((c, i) => console.log(`${i + 1}. ${c.concept.title}`))
console.log('')
for (const m of film.matches) {
  const flag = m.consistent ? 'consistent' : 'order-biased'
  console.log(
    `${titleOf(field, m.a)} vs ${titleOf(field, m.b)} -> ` +
      `${titleOf(field, m.winner)} [${flag}]: ${m.reason}`,
  )
}
console.log('')

let posterSeconds = 'n/a'
let posterTop = 'n/a'
if (bothWanted) {
  const posterStart = performance.now()
  const poster = await tournament(brief, field, 'Poster', run)
  posterSeconds = seconds(posterStart)
  posterTop = poster.ranked[0]?.concept.title ?? 'n/a'
  console.log('Poster judge ranking')
  poster.ranked.forEach((c, i) => console.log(`${i + 1}. ${c.concept.title}`))
  console.log('')
}

const filmTop = film.ranked[0]?.concept.title ?? 'n/a'
console.log(
  `ideas ${ideasSeconds}s | film judge ${filmSeconds}s | ` +
    `poster judge ${posterSeconds}s | film top "${filmTop}" | ` +
    `poster top "${posterTop}" | spend $${run.state.spend.usd.toFixed(4)}`,
)
