import {
  checkScript,
  rewriteNote,
  type ScriptInput,
  type ScriptShot,
} from '../src/film/script.ts'
import { Run } from '../src/trace.ts'

const FIXTURE_CLAIM = {
  kind: 'award',
  quote: "FIXTURE: Minor Figures was voted Britain's best oat milk.",
  text: "Voted Britain's best oat milk",
  url: 'https://fixture.invalid/not-a-real-source',
}

const brand = {
  claims: [FIXTURE_CLAIM],
  description: 'oat milk made for coffee',
  mustNotInvent: ['awards', 'health claims', 'prices'],
  name: 'Minor Figures',
  tone: 'dry, warm, a bit odd',
}
const briefText =
  'Minor Figures makes oat milk for coffee. Barista-grade, plant-based.'

const SHOTS: Omit<ScriptShot, 'line'>[] = [
  {
    action:
      'At a bus depot at dawn a woman mechanic shuts a bus engine cover, ' +
      'her hands black with oil.',
    durationS: 4,
    id: 's1',
    why: 'sets up who she is and how long her night was',
  },
  {
    action:
      'In her kitchen she pours oat milk into black coffee, hands still ' +
      'black with oil.',
    durationS: 4,
    id: 's2',
    why: 'the product meets her, still in her work',
  },
  {
    action: 'She takes the first sip with her eyes shut.',
    durationS: 3.5,
    id: 's3',
    why: 'the pay-off of the pour',
  },
  {
    action: 'On the roof with the mug as the sun comes up.',
    durationS: 4,
    id: 's4',
    why: 'the night is over',
  },
]

function script(
  lines: Record<string, string>,
  endLine: string,
): ScriptInput {
  const shots = SHOTS.map((s) => {
    const line = lines[s.id]
    return line ? { ...s, line } : { ...s }
  })
  return { brand, briefText, conceit: null, endLine, shots }
}

const GOOD = script(
  { s1: 'Twelve hours under a bus.', s3: 'Mags has had worse nights.' },
  "For whoever's still up.",
)
const PLANTED = script(
  {
    s1: 'A mechanic closes the engine cover.',
    s2: 'Elevate your morning ritual.',
    s3: "Voted Britain's best oat milk.",
    s4:
      'Twelve hours under a bus, and the long night is finally over ' +
      'for Mags now.',
  },
  'Taste the difference.',
)

for (const [name, input] of [
  ['GOOD', GOOD],
  ['PLANTED', PLANTED],
] as const) {
  const run = new Run(`script-check-${name.toLowerCase()}`, {})
  const t0 = performance.now()
  const v = await checkScript(input, run)
  const s = ((performance.now() - t0) / 1000).toFixed(1)
  const usd = run.state.spend.usd.toFixed(4)
  console.log(`\n=== ${name}: ${v.verdict} (${s} s, $${usd})`)
  console.log(`wholeRead: ${v.wholeRead}`)
  for (const t of v.tickets) {
    console.log(
      `${t.ref.padEnd(4)}${t.kind.padEnd(6)}${t.decision.padEnd(8)}` +
        `"${t.text}"\n    adds: ${t.adds || '(nothing)'}` +
        `\n    reasons: ${t.reasons.join('; ') || '-'}` +
        (t.source ? `\n    source: ${t.source.url}` : ''),
    )
  }
  for (const d of v.defects) console.log(`defect: ${d}`)
  const note = rewriteNote(v.tickets, brand.claims)
  if (note) console.log(`\nrewrite note:\n${note}`)
}
