import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

import type { BrandKit } from '../src/brand/kit.ts'
import { assemble } from '../src/film/assemble.ts'
import { endCardClip, postHooks } from '../src/film/post.ts'
import type { PostCard, PostCtx, PostPlan } from '../src/film/post.ts'
import { probe } from '../src/film/probe.ts'
import type {
  Clip,
  Decision,
  Frame,
  Shot,
  Span,
  Treatment,
} from '../src/film/types.ts'
import { Run } from '../src/trace.ts'

const LINES: Record<string, string> = {
  s1: 'Twelve hours under a bus.',
  s3: 'Mags has had worse nights.',
}
const SUPERS: Record<string, string> = { s4: 'Still standing.' }
const END_LINE = "For whoever's still up."
const KIT_TRACE = '../outputs/03-minor-figures/traces.json'

type Json = Record<string, unknown>

function findKit(o: unknown): BrandKit | undefined {
  if (Array.isArray(o)) {
    for (const v of o) {
      const k = findKit(v)
      if (k) return k
    }
  } else if (o && typeof o === 'object') {
    const rec = o as Json
    if ('palette' in rec && 'tone' in rec && 'name' in rec) {
      return rec as unknown as BrandKit
    }
    for (const v of Object.values(rec)) {
      const k = findKit(v)
      if (k) return k
    }
  }
  return undefined
}

function treatmentOf(runJson: Json): Treatment {
  const events = runJson.events as { data?: Json; stage: string }[]
  const ev = events.find((e) => e.stage === 'treatment' && e.data?.shots)
  if (!ev?.data) throw new Error('run has no treatment event')
  const t = ev.data as unknown as Treatment
  const shots = t.shots.map((s): Shot => {
    const out: Shot = { ...s, location: s.location ?? s.setting }
    const line = LINES[s.id]
    const sup = SUPERS[s.id]
    if (line) out.line = line
    if (sup) {
      out.super = sup
      out.textZone = 'lower'
    }
    return out
  })
  return {
    ...t,
    conceit: t.conceit ?? null,
    endLine: END_LINE,
    locked: false,
    shots,
    sound: { ...t.sound, mode: 'narrator', voice: '' },
    words: { system: 'space', why: 'demo: voice and supers together' },
  }
}

const runDir = resolve(process.argv[2] ?? 'runs/1216-dfwu')
const outDir = resolve('runs/demo')
await mkdir(outDir, { recursive: true })
const runJson = JSON.parse(
  readFileSync(`${runDir}.json`, 'utf8'),
) as Json
const kit = findKit(JSON.parse(readFileSync(KIT_TRACE, 'utf8')))
if (!kit) throw new Error('no brand kit in the saved trace')
const treatment = treatmentOf(runJson)

const decisions: Decision[] = []
const run = new Run(String(runJson.brief ?? ''), { mode: 'post-demo' })
const ctx = {
  deadline: Date.now() + 400_000,
  decide: (d: Omit<Decision, 'at'>) => {
    const full = { ...d, at: new Date().toISOString() }
    decisions.push(full)
    console.log(`  ${d.stage} ${d.subject}: ${d.decision}`)
    for (const r of d.reasons) console.log(`    - ${r}`)
  },
  decisions,
  kit,
  run,
  runDir: outDir,
} as unknown as PostCtx

const hooks = postHooks()
const seconds: Record<string, number> = {}
async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now()
  try {
    return await fn()
  } finally {
    seconds[name] = Math.round((performance.now() - t0) / 100) / 10
  }
}

console.log('voice')
const voice = await timed('voice', () => hooks.voice(treatment, ctx))

const clips: Clip[] = []
const frames: Frame[] = []
const spans: Span[] = []
let at = 0
for (const shot of treatment.shots) {
  const path = join(runDir, 'clips', `${shot.id}.mp4`)
  if (!existsSync(path)) continue
  const fileS = (await probe(path)).durationS
  const want = voice?.timeline.shots.find((s) => s.id === shot.id)?.durationS
  const durationS = Math.min(fileS, want ?? shot.durationS)
  clips.push({ durationS, path, shot })
  spans.push({ durationS, shotId: shot.id, startS: at })
  at += durationS
  const still = join(runDir, 'frames', `c1-${shot.id}.png`)
  if (existsSync(still)) {
    const p = await probe(still)
    frames.push({
      conceptId: 'c1',
      frameSize: { height: p.height, width: p.width },
      keepClear: [],
      path: still,
      prompt: '',
      shot,
      url: '',
    })
  }
}

const plan: PostPlan = {
  clips,
  endLine: END_LINE,
  frames,
  kit,
  runDir: outDir,
  spans,
  treatment,
  ...(voice ? { voice } : {}),
}

console.log('sound')
const sound = await timed('sound', () => hooks.sound(plan, ctx))
console.log('titles')
const card = (await timed('titles', () =>
  hooks.titles(plan, ctx),
)) as PostCard | undefined
console.log('supers')
const overlays = (await timed('supers', () => hooks.supers(plan, ctx))) ?? []

const cut = clips.map((c) => ({ duration: c.durationS, path: c.path }))
if (card?.cardPath) {
  const cardMp4 = join(outDir, 'end-card.mp4')
  await endCardClip(card.cardPath, card.seconds ?? 2, cardMp4)
  cut.push({ duration: card.seconds ?? 2, path: cardMp4 })
}
const outPath = join(outDir, 'post-demo.mp4')
const result = await timed('assemble', () =>
  assemble({ clips: cut, outPath, overlays, ...(sound ?? {}) }),
)

console.log(`\nwrote ${outPath}`)
console.log(`spend $${run.state.spend.usd.toFixed(3)}`)
console.log(`seconds ${JSON.stringify(seconds)}`)
console.log(`duration ${result.probe.durationS.toFixed(2)}s`)
console.log(`card ${card?.cardPath ? basename(card.cardPath) : 'none'}`)
for (const n of result.notes) console.log(`note: ${n}`)
