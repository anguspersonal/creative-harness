import { FILM_ROLES } from '../models.ts'
import { castSheetPrompt, locationSheetPrompt } from './prompts.ts'
import {
  errText,
  falMedia,
  FRAME_CAP_MS,
  timeBox,
  withStep,
} from './steps.ts'
import { productAllowed } from './treatment.ts'
import type { FilmCtx, Pack, Treatment } from './types.ts'

const MAX_PLATES = 2
const PLATE_MS = 45_000
const PLATE_MIN_LEFT_MS = 120_000

function topPlaces(t: Treatment): string[] {
  const counts = new Map<string, number>()
  for (const s of t.shots) {
    counts.set(s.location, (counts.get(s.location) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([place, n], order) => ({ n, order, place }))
    .sort((a, b) => b.n - a.n || a.order - b.order)
    .slice(0, MAX_PLATES)
    .map((p) => p.place)
}

async function drawPlate(
  ctx: FilmCtx,
  conceptId: string,
  t: Treatment,
  place: string,
  i: number,
): Promise<string> {
  const settings = t.shots
    .filter((s) => s.location === place)
    .map((s) => s.setting)
  const prompt = locationSheetPrompt(place, settings, t.look)
  return withStep(
    ctx.rec,
    `location:${conceptId}:${i}`,
    { inputs: { place }, model: FILM_ROLES.cast.endpoint, prompt },
    async () => {
      const r = await falMedia(
        FILM_ROLES.cast,
        { aspectRatio: '9:16', prompt },
        { run: ctx.run, tag: `${ctx.slug}/location:${conceptId}:${i}` },
      )
      ctx.run.state.renders.push({
        conceptId,
        endpoint: FILM_ROLES.cast.endpoint,
        estUsd: r.estUsd,
        id: `location-${conceptId}-${i}`,
        kind: 'image',
        ms: r.ms,
        prompt,
        url: r.url,
        version: 0,
      })
      ctx.run.emit('storyboard', `${conceptId}: location plate ${i} ready`)
      return r.url
    },
    (url) => ({ url }),
  )
}

async function drawPlates(
  ctx: FilmCtx,
  conceptId: string,
  t: Treatment,
): Promise<Record<string, string> | undefined> {
  if (ctx.opts.locationSheet === false) return undefined
  if (ctx.deadline - Date.now() < PLATE_MIN_LEFT_MS) return undefined
  const places = topPlaces(t)
  if (!places.length) return undefined
  const drawn = await Promise.all(
    places.map((place, i) =>
      timeBox(PLATE_MS, () => drawPlate(ctx, conceptId, t, place, i)),
    ),
  )
  const urls: Record<string, string> = {}
  for (const [i, box] of drawn.entries()) {
    const place = places[i]!
    if (box.ok) {
      urls[place] = box.value
      continue
    }
    ctx.decide({
      decision: 'SKIPPED',
      reasons: [`No location plate for "${place}": ${box.why}`],
      stage: 'storyboard',
      subject: `${conceptId}/location`,
    })
  }
  return Object.keys(urls).length ? urls : undefined
}

async function drawCast(
  ctx: FilmCtx,
  conceptId: string,
  t: Treatment,
): Promise<string | undefined> {
  const cast = t.cast
  if (!cast) return undefined
  const prompt = castSheetPrompt(cast)
  try {
    return await withStep(
      ctx.rec,
      `cast:${conceptId}`,
      { inputs: { cast }, model: FILM_ROLES.cast.endpoint, prompt },
      async () => {
        const r = await falMedia(
          FILM_ROLES.cast,
          { aspectRatio: '16:9', prompt },
          {
            capMs: FRAME_CAP_MS,
            run: ctx.run,
            tag: `${ctx.slug}/cast:${conceptId}`,
          },
        )
        ctx.run.state.renders.push({
          conceptId,
          endpoint: FILM_ROLES.cast.endpoint,
          estUsd: r.estUsd,
          id: `cast-${conceptId}`,
          kind: 'image',
          ms: r.ms,
          prompt,
          url: r.url,
          version: 0,
        })
        ctx.run.emit('storyboard', `${conceptId}: cast sheet ready`)
        return r.url
      },
      (url) => ({ url }),
    )
  } catch (err) {
    const why =
      `cast:${conceptId} failed, frames use text only: ` +
      errText(err).slice(0, 160)
    ctx.dropped.push(why)
    ctx.run.emit('error', why)
    return undefined
  }
}

/** Cast sheet, location plates and the first product photo. */
export async function buildPack(
  ctx: FilmCtx,
  conceptId: string,
  t: Treatment,
): Promise<Pack> {
  const pack: Pack = {}
  const product = ctx.kit.productRefs[0]
  if (productAllowed(ctx) && product) pack.productUrl = product
  const [castUrl, locationUrls] = await Promise.all([
    drawCast(ctx, conceptId, t),
    drawPlates(ctx, conceptId, t).catch(() => undefined),
  ])
  if (castUrl) pack.castUrl = castUrl
  if (locationUrls) pack.locationUrls = locationUrls
  return pack
}
