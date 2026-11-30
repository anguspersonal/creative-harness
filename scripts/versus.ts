import { parseArgs } from 'node:util'

import { makeVersus } from '../src/film/versus.ts'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  args: Bun.argv.slice(2),
  options: {
    'left-label': { type: 'string' },
    out: { type: 'string' },
    'right-label': { type: 'string' },
  },
})
const [left, right] = positionals
if (!left || !right || !values.out) {
  console.error(
    'usage: bun scripts/versus.ts <left.mp4> <right.mp4> --out <file>' +
      ' [--left-label "..."] [--right-label "..."]',
  )
  process.exit(2)
}

const opts = { left, out: values.out, right }
const labels = {
  ...(values['left-label'] ? { leftLabel: values['left-label'] } : {}),
  ...(values['right-label'] ? { rightLabel: values['right-label'] } : {}),
}
console.log(await makeVersus({ ...opts, ...labels }))
