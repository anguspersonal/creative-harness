import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { BrandKit } from '../brand/kit.ts'
import type { EndCard, Overlay, Voice } from './assemble.ts'
import type { PxBox } from './gate.ts'
import { planSuper, planToOpts } from './legibility.ts'
import type { SuperPlan } from './legibility.ts'
import { FFMPEG, probe, runCmd, tail } from './probe.ts'
import {
  checkVoice,
  makeFoley,
  makeMusic,
  musicSections,
  planTimeline,
  voiceLines,
} from './sound.ts'
import type { ScriptLine, Timeline, VoicedLine } from './sound.ts'
import { renderEndCard, renderSuper } from './titles.ts'
import type { Rect } from './titles.ts'
import { relLuminance, typeSystemFor } from './type.ts'
import type { TypeSystem } from './type.ts'
import type {
  CutPlan,
  Decision,
  FilmCtx,
  FilmHooks,
  Frame,
  SoundTracks,
  Span,
  Treatment,
  VoicePlan,
} from './types.ts'

export type { VoicePlan }

type Stage = Decision['stage']

export type PostDecision = Omit<Decision, 'at'>

export type PostCtx = FilmCtx

export type PostPlan = CutPlan

export type PostCard = EndCard & { cardPath?: string; type?: TypeSystem }

export type PostHooks = {
  sound: (plan: PostPlan, ctx: PostCtx) => Promise<SoundTracks | undefined>
  supers: (plan: PostPlan, ctx: PostCtx) => Promise<Overlay[] | undefined>
  titles: (plan: PostPlan, ctx: PostCtx) => Promise<PostCard | undefined>
  voice: (t: Treatment, ctx: PostCtx) => Promise<VoicePlan | undefined>
}

const W = 1080
const H = 1920
const SHARE_S = { sound: 75, supers: 20, titles: 15, voice: 45 }
const MIN_SHOT_S = 2.5
const MAX_SHOT_S = 6
const LEAD_S = 0.25
const END_CARD_S = 2
const SUPER_IN_S = 0.4
const SUPER_OUT_S = 0.3
const MARK_CONTRAST = 3
const LARGE_TEXT_CONTRAST = 3
const FOLEY_DB = -12
const FOLEY_LEFT_S = 30
const OPAQUE = 250
const NEAR_WHITE = 0.8
const VOICE_NAME = /^[A-Za-z][A-Za-z _-]{1,30}$/

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function decide(ctx: PostCtx, d: PostDecision): void {
  if (typeof ctx.decide === 'function') ctx.decide(d)
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [relLuminance(a), relLuminance(b)].sort((x, y) => y - x)
  return ((hi as number) + 0.05) / ((lo as number) + 0.05)
}

function inkOn(ground: string, type: TypeSystem): string {
  return contrast(type.ink.dark, ground) >= contrast(type.ink.light, ground)
    ? type.ink.dark
    : type.ink.light
}

class OutOfTime extends Error {}

// The end card is local and quick, and it is the frame the audience keeps,
// so a late film still gets it; the share timer still caps a hang.
const ALWAYS_RUN = new Set<keyof typeof SHARE_S>(['titles'])

async function within<T>(
  ctx: PostCtx,
  hook: keyof typeof SHARE_S,
  stage: Stage,
  fn: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const shareMs = SHARE_S[hook] * 1000
  const left = ctx.deadline - Date.now()
  if (!ALWAYS_RUN.has(hook) && left < shareMs) {
    decide(ctx, {
      decision: `SKIPPED ${hook}`,
      reasons: [`${Math.round(left / 1000)}s left, share is ${SHARE_S[hook]}s`],
      stage,
      subject: hook,
    })
    return undefined
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OutOfTime()), shareMs)
  })
  try {
    return await Promise.race([fn(), late])
  } catch (err) {
    const why = err instanceof OutOfTime ? 'ran past its share' : errText(err)
    decide(ctx, {
      decision: `SKIPPED ${hook}`,
      reasons: [why],
      stage,
      subject: hook,
    })
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

async function voiceTreatment(
  t: Treatment,
  ctx: PostCtx,
): Promise<VoicePlan | undefined> {
  const lines: ScriptLine[] = t.shots.flatMap((s) =>
    s.line ? [{ shotId: s.id, text: s.line }] : [],
  )
  const named = VOICE_NAME.test(t.sound.voice.trim())
  const opts = {
    outDir: join(ctx.runDir, 'voice'),
    ...(named ? { voice: t.sound.voice.trim() } : {}),
  }
  const kept = new Map<string, VoicedLine>()
  let todo = lines
  for (let attempt = 1; attempt <= 2 && todo.length; attempt++) {
    const voiced = await voiceLines(todo, opts, ctx.run)
    const heard = await checkVoice(voiced, ctx.run)
    for (const h of heard) {
      const v = voiced.find((x) => x.shotId === h.line.shotId)
      if (h.ok && v) kept.set(v.shotId, v)
      else if (attempt === 1) continue
      else {
        decide(ctx, {
          decision: `DROPPED line for ${h.line.shotId}`,
          reasons: [`heard "${h.heard}" twice, not "${h.line.text}"`],
          stage: 'sound',
          subject: h.line.shotId,
        })
      }
    }
    todo = todo.filter((l) => !kept.has(l.shotId))
  }
  const voiced = lines.flatMap((l) => kept.get(l.shotId) ?? [])
  if (!voiced.length) return undefined
  const shots = t.shots.map((s) =>
    kept.has(s.id)
      ? { id: s.id, maxS: MAX_SHOT_S, minS: MIN_SHOT_S }
      : { id: s.id, maxS: MAX_SHOT_S, minS: s.durationS },
  )
  const timeline = planTimeline(shots, voiced, { leadS: LEAD_S })
  decide(ctx, {
    decision: `VOICED ${voiced.length} of ${lines.length} lines`,
    detail: { timeline },
    reasons: [
      `film runs ${timeline.totalS.toFixed(2)}s before the end card`,
      ...(named ? [] : ['voice description is not a voice name: default']),
      ...(timeline.overlong?.length
        ? [`lines longer than ${MAX_SHOT_S}s: ${timeline.overlong.join(', ')}`]
        : []),
    ],
    stage: 'sound',
    subject: 'narration',
  })
  return { timeline, voiced }
}

function spansOf(plan: PostPlan): Span[] {
  if (plan.spans?.length) return plan.spans
  let at = 0
  return plan.clips.map((c) => {
    const span = { durationS: c.durationS, shotId: c.shot.id, startS: at }
    at += c.durationS
    return span
  })
}

function voiceTracks(plan: PostPlan): Voice[] {
  const v = plan.voice
  if (!v) return []
  if (!plan.spans?.length && !plan.clips.length) return v.timeline.voice
  const spans = spansOf(plan)
  return v.voiced.flatMap((line) => {
    const span = spans.find((s) => s.shotId === line.shotId)
    return span ? [{ path: line.path, startAt: span.startS + LEAD_S }] : []
  })
}

async function withFoley(
  plan: PostPlan,
  ctx: PostCtx,
  musicPath: string,
  outDir: string,
): Promise<string> {
  const hero = plan.clips.find((c) => c.shot.product === 'hero')
  const span = hero && spansOf(plan).find((s) => s.shotId === hero.shot.id)
  if (!hero || !span) return musicPath
  if (ctx.deadline - Date.now() < FOLEY_LEFT_S * 1000) {
    decide(ctx, {
      decision: 'SKIPPED foley',
      reasons: ['too little time left'],
      stage: 'sound',
      subject: 'foley',
    })
    return musicPath
  }
  const fx = await makeFoley(hero.path, hero.shot.action, outDir, ctx.run)
  if (!fx) {
    decide(ctx, {
      decision: 'SKIPPED foley',
      reasons: ['the sound model gave nothing back'],
      stage: 'sound',
      subject: 'foley',
    })
    return musicPath
  }
  const out = join(outDir, 'music-foley.wav')
  const ms = Math.round(span.startS * 1000)
  const mix =
    `[1:a]atrim=0:${span.durationS.toFixed(3)},volume=${FOLEY_DB}dB,` +
    `adelay=${ms}:all=1[f];` +
    '[0:a][f]amix=inputs=2:duration=first:normalize=0'
  await ffmpeg(
    [
      ...['-i', musicPath, '-i', fx.path, '-filter_complex', mix],
      ...['-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', out],
    ],
    'mix foley',
  )
  decide(ctx, {
    decision: `FOLEY on ${hero.shot.id}`,
    detail: { at: span.startS, db: FOLEY_DB, path: fx.path },
    reasons: [`hero shot, "${hero.shot.action}", mixed ${FOLEY_DB} dB`],
    stage: 'sound',
    subject: 'foley',
  })
  return out
}

async function soundFor(
  plan: PostPlan,
  ctx: PostCtx,
): Promise<SoundTracks | undefined> {
  const voices = voiceTracks(plan)
  const spans = spansOf(plan)
  const bodyS = spans.reduce((a, s) => a + s.durationS, 0)
  const voiceOnly = (why: string): SoundTracks | undefined => {
    decide(ctx, {
      decision: voices.length ? 'VOICE ONLY' : 'NO SOUND',
      reasons: [why],
      stage: 'sound',
      subject: 'music',
    })
    return voices.length ? { voice: voices } : undefined
  }
  const leftMs = ctx.deadline - Date.now()
  if (leftMs < SHARE_S.sound * 1000) return voiceOnly('too little time')
  if (bodyS <= 0) return voiceOnly('no clips to score')
  const timeline: Timeline = {
    shots: spans.map((s) => ({
      durationS: s.durationS,
      id: s.shotId,
      startS: s.startS,
    })),
    totalS: bodyS,
    voice: [],
  }
  const styles = plan.treatment.sound.musicStyles
  const sections = musicSections(timeline, { endS: END_CARD_S, styles })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new OutOfTime('music ran past its share')),
        SHARE_S.sound * 1000 - 5000,
      )
    })
    const outDir = join(ctx.runDir, 'music')
    const music = await Promise.race([
      makeMusic({ outDir, sections }, ctx.run),
      late,
    ])
    decide(ctx, {
      decision: `SCORED ${music.durationS.toFixed(2)}s by ${music.route}`,
      detail: { sections },
      reasons: [
        `body ${bodyS.toFixed(2)}s plus ${END_CARD_S}s end card`,
        `styles: ${styles.join(', ') || 'none given'}`,
      ],
      stage: 'sound',
      subject: 'music',
    })
    const musicPath = await withFoley(plan, ctx, music.path, outDir)
    const tracks: SoundTracks = { music: { path: musicPath } }
    if (voices.length) {
      Object.assign(tracks, { voice: voices })
    }
    return tracks
  } catch (err) {
    return voiceOnly(`music failed: ${errText(err)}`)
  } finally {
    clearTimeout(timer)
  }
}

async function ffmpeg(args: string[], what: string): Promise<void> {
  const r = await runCmd(
    [FFMPEG, '-y', '-hide_banner', '-loglevel', 'error', '-nostdin', ...args],
    60_000,
  )
  if (r.timedOut || r.code !== 0) {
    throw new Error(`${what}: ffmpeg failed\n${tail(r.stderr)}`)
  }
}

function hexRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.replace('#', ''), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

const toHex = (v: number[]) =>
  `#${v.map((c) => c.toString(16).padStart(2, '0')).join('')}`.toUpperCase()

type Corner = { alpha: number; hex: string }

async function cornerOf(path: string): Promise<Corner> {
  const proc = Bun.spawn(
    [
      FFMPEG,
      ...['-v', 'error', '-nostdin', '-i', path, '-frames:v', '1'],
      ...['-vf', 'crop=1:1:0:0,format=rgba', '-f', 'rawvideo', '-'],
    ],
    { stderr: 'ignore', stdin: 'ignore', stdout: 'pipe' },
  )
  const px = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  if ((await proc.exited) !== 0 || px.length < 4) {
    throw new Error(`cannot read the corner of ${path}`)
  }
  return { alpha: px[3] as number, hex: toHex([...px.slice(0, 3)]) }
}

async function keyMark(
  src: string,
  corner: Corner,
  ink: string,
  out: string,
): Promise<void> {
  const [r, g, b] = hexRgb(ink)
  const luma = '(0.299*r(X,Y)+0.587*g(X,Y)+0.114*b(X,Y))'
  const back = Math.round(relLuminance(corner.hex) ** (1 / 2.2) * 255)
  let cover = 'alpha(X,Y)'
  if (corner.alpha >= OPAQUE) {
    cover =
      back >= 128
        ? `clip((${back}-${luma})*255/max(${back}-20\\,1)\\,0\\,255)`
        : `clip((${luma}-${back})*255/max(235-${back}\\,1)\\,0\\,255)`
  }
  await ffmpeg(
    [
      ...['-i', src, '-vf'],
      `format=rgba,geq=r=${r}:g=${g}:b=${b}:a='${cover}'`,
      ...['-frames:v', '1', out],
    ],
    'key mark',
  )
}

type Mark = { ground?: string; logoPath?: string; reasons: string[] }

async function markFor(
  kit: BrandKit,
  type: TypeSystem,
  ground: string,
  dir: string,
): Promise<Mark> {
  const logo = kit.logo
  if (!logo?.path || logo.source === 'typeset') {
    return { reasons: ['no drawn mark: the name is set in the face'] }
  }
  const corner = await cornerOf(logo.path)
  const opaque = corner.alpha >= OPAQUE
  if (logo.mono) {
    const ink = inkOn(ground, type)
    const out = join(dir, 'mark.png')
    await keyMark(logo.path, corner, ink, out)
    const how = opaque ? `keyed off its ${corner.hex} ground` : 'recoloured'
    return { logoPath: out, reasons: [`mono mark ${how}, painted ${ink}`] }
  }
  if (opaque && relLuminance(corner.hex) >= NEAR_WHITE) {
    return {
      ground: corner.hex,
      logoPath: logo.path,
      reasons: [`colour mark on ${corner.hex}: the card takes that ground`],
    }
  }
  if (opaque) {
    return {
      reasons: [`colour mark sits on a ${corner.hex} box: name set instead`],
    }
  }
  const hex = logo.hex && /^#[0-9a-f]{6}$/i.test(logo.hex) ? logo.hex : ''
  const seen = hex ? contrast(hex, ground) : MARK_CONTRAST
  if (seen >= MARK_CONTRAST) {
    return {
      logoPath: logo.path,
      reasons: [`colour mark reads ${seen.toFixed(1)}:1`],
    }
  }
  return {
    reasons: [`colour mark reads ${seen.toFixed(1)}:1: name set instead`],
  }
}

function hostOf(url?: string): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return undefined
  }
}

async function titlesFor(
  plan: PostPlan,
  ctx: PostCtx,
): Promise<PostCard | undefined> {
  const kit = plan.kit
  const type = typeSystemFor(kit)
  const dir = join(ctx.runDir, 'card')
  await mkdir(dir, { recursive: true })
  const mark = await markFor(kit, type, type.ground, dir)
  const ground = mark.ground ?? type.ground
  const ink = inkOn(ground, type)
  const accent =
    contrast(type.accent, ground) >= MARK_CONTRAST ? type.accent : undefined
  const line = plan.endLine.trim() || kit.name
  const host = hostOf(kit.url)
  const cardPath = join(dir, 'end-card.png')
  await renderEndCard(
    {
      ...(accent ? { accent } : {}),
      bg: ground,
      brand: kit.name,
      fg: ink,
      height: H,
      ...(host ? { host } : {}),
      line,
      ...(mark.logoPath ? { logoPath: mark.logoPath } : {}),
      type,
      width: W,
    },
    cardPath,
  )
  decide(ctx, {
    decision: `END CARD ${type.face} on ${ground}`,
    detail: { accent, face: type.face, ground, ink },
    image: cardPath,
    reasons: [`face from tone "${kit.tone}"`, ...mark.reasons],
    stage: 'titles',
    subject: 'end card',
  })
  return {
    ...(accent ? { accent } : {}),
    bg: ground,
    cardPath,
    fg: ink,
    ...(mark.logoPath ? { logoPath: mark.logoPath } : {}),
    seconds: END_CARD_S,
    subtext: kit.name,
    text: line,
    type,
  }
}

export function scaleBox(box: PxBox, fw: number, fh: number): Rect {
  const s = Math.max(W / fw, H / fh)
  const ox = (fw * s - W) / 2
  const oy = (fh * s - H) / 2
  return {
    h: (box.y1 - box.y0) * s,
    w: (box.x1 - box.x0) * s,
    x: box.x0 * s - ox,
    y: box.y0 * s - oy,
  }
}

function avoidFor(frame: Frame | undefined): Rect[] {
  const size = frame?.frameSize
  if (!frame?.keepClear?.length || !size?.width || !size.height) return []
  return frame.keepClear.map((k) =>
    scaleBox(k.box, size.width, size.height),
  )
}

async function supersFor(
  plan: PostPlan,
  ctx: PostCtx,
): Promise<Overlay[] | undefined> {
  if (plan.treatment.words.system !== 'space') return undefined
  const type = typeSystemFor(plan.kit)
  const spans = spansOf(plan)
  const dir = join(ctx.runDir, 'supers')
  await mkdir(dir, { recursive: true })
  const out: Overlay[] = []
  let previous: SuperPlan | undefined
  for (const clip of plan.clips) {
    const text = clip.shot.super
    const span = spans.find((s) => s.shotId === clip.shot.id)
    if (!text || !span) continue
    const fileS = (await probe(clip.path)).durationS
    const playS = Math.min(span.durationS, fileS || span.durationS)
    const startS = SUPER_IN_S
    const endS = playS - SUPER_OUT_S
    if (endS - startS < 1) continue
    const frame = plan.frames?.find((f) => f.shot.id === clip.shot.id)
    const sp = await planSuper(text, {
      allowPlate: false,
      avoid: avoidFor(frame),
      clipPath: clip.path,
      endS,
      height: H,
      ...(clip.shot.textZone ? { prefer: clip.shot.textZone } : {}),
      ...(previous ? { sameAs: previous } : {}),
      startS,
      type,
      width: W,
    })
    if (!sp.ok) {
      decide(ctx, {
        decision: `REFUSED super on ${clip.shot.id}`,
        detail: { text },
        reasons: [sp.reason],
        stage: 'titles',
        subject: clip.shot.id,
      })
      continue
    }
    const imagePath = join(dir, `${clip.shot.id}.png`)
    const look = planToOpts(sp, { height: H, width: W }, type)
    await renderSuper(text, look, imagePath)
    previous = sp
    out.push({
      endS: span.startS + endS,
      imagePath,
      startS: span.startS + startS,
    })
    decide(ctx, {
      decision: `PLACED super on ${clip.shot.id} ${sp.slot.band}`,
      detail: { rect: sp.rect, slot: sp.slot, text },
      image: imagePath,
      reasons: [sp.reason],
      stage: 'titles',
      subject: clip.shot.id,
    })
  }
  return out
}

export function postHooks(): Partial<FilmHooks> & PostHooks {
  return {
    sound: (plan, ctx) =>
      soundFor(plan, ctx).catch((err: unknown) => {
        decide(ctx, {
          decision: 'SKIPPED sound',
          reasons: [errText(err)],
          stage: 'sound',
          subject: 'sound',
        })
        return undefined
      }),
    supers: (plan, ctx) =>
      within(ctx, 'supers', 'titles', () => supersFor(plan, ctx)),
    titles: (plan, ctx) =>
      within(ctx, 'titles', 'titles', () => titlesFor(plan, ctx)),
    voice: (t, ctx) => {
      if (t.sound.mode !== 'narrator' || !t.shots.some((s) => s.line)) {
        return Promise.resolve(undefined)
      }
      return within(ctx, 'voice', 'sound', () => voiceTreatment(t, ctx))
    },
  }
}

export async function endCardClip(
  png: string,
  seconds: number,
  out: string,
): Promise<string> {
  await ffmpeg(
    [
      ...['-loop', '1', '-framerate', '30', '-t', seconds.toFixed(3)],
      ...['-i', png, '-vf', `scale=${W}:${H},format=yuv420p`],
      ...['-c:v', 'libx264', '-preset', 'veryfast', '-r', '30', out],
    ],
    'end card clip',
  )
  return out
}
