import { parseArgs } from 'node:util'

import {
  checkClip,
  checkFinalCut,
  checkFrame,
  type GateContext,
} from '../src/film/gate.ts'
import { Run } from '../src/trace.ts'

const USAGE = `usage: bun scripts/gate.ts <image-or-video> [--allow "WORDS"]...
  [--product photo] [--cast sheet] [--keyframe image] (a clip)
  [--cut] (judge a finished cut) [--narration "LINE"]...`

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    allow: { multiple: true, short: 'a', type: 'string' },
    brand: { default: '', type: 'string' },
    cast: { type: 'string' },
    cut: { default: false, type: 'boolean' },
    keyframe: { type: 'string' },
    narration: { multiple: true, type: 'string' },
    product: { type: 'string' },
  },
})

const media = positionals[0]
if (!media) {
  console.error(USAGE)
  process.exit(2)
}

const ctx: GateContext = {
  allowedText: values.allow ?? [],
  brandName: values.brand ?? '',
}
if (values.product) ctx.productRef = values.product
if (values.cast) ctx.castSheet = values.cast

const run = new Run(`gate ${media}`, {})
const video = /\.(mp4|mov|webm|mpeg)$/i.test(media)

async function judge() {
  if (video && values.cut) {
    const narration = values.narration
    return checkFinalCut(
      media!,
      { ...ctx, shots: [], ...(narration ? { narration } : {}) },
      run,
    )
  }
  if (video) {
    if (!values.keyframe) throw new Error('a clip needs --keyframe')
    return checkClip(media!, values.keyframe, ctx, run)
  }
  return checkFrame(media!, ctx, run)
}

const v = await judge()
console.log(JSON.stringify(v, null, 2))
console.log(
  `${v.verdict} in ${(v.ms / 1000).toFixed(1)}s, ` +
    `$${run.state.spend.usd.toFixed(4)} over ${run.state.spend.calls} calls`,
)
