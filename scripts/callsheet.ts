import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

import { parseBrief } from '../src/brand/brief.ts'
import { type BrandKit, buildBrandKit } from '../src/brand/kit.ts'
import {
  allowsProduct,
  callSheetDigest,
  startCallSheet,
} from '../src/film/callsheet.ts'
import { Run } from '../src/trace.ts'

const args = process.argv.slice(2)
const bare = args.includes('--no-kit')
const files = args.filter((arg) => arg !== '--no-kit')
if (!files.length) {
  console.error(
    'usage: bun scripts/callsheet.ts <brief.md> [more.md ...] [--no-kit]',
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

function seconds(from: number): string {
  return ((performance.now() - from) / 1000).toFixed(1)
}

for (const file of files) {
  const text = readFileSync(resolve(file), 'utf8')
  const run = new Run(text.slice(0, 80), {})

  const start = performance.now()
  const settle = startCallSheet(text, run)
  const kit = bare ? bareKit(text) : await buildBrandKit(text, run)
  const kitSeconds = seconds(start)
  const sheet = await settle({
    kit,
    transcript: parseBrief(text).transcript,
  })
  const totalSeconds = seconds(start)

  console.log(`== ${basename(file)}`)
  console.log(JSON.stringify(sheet, null, 2))
  console.log('')
  console.log(callSheetDigest(sheet))
  console.log(
    `kit ${kitSeconds}s | total ${totalSeconds}s | ` +
      `product source ${kit.productSource ?? 'unknown'} | ` +
      `refs ${kit.productRefs.length} | ` +
      `product allowed ${allowsProduct(sheet, kit) ? 'yes' : 'no'} | ` +
      `spend $${run.state.spend.usd.toFixed(4)}`,
  )
}
