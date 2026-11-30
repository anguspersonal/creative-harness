import { afterEach, describe, expect, test } from 'bun:test'

import type { BrandKit } from '../src/brand/kit.ts'
import { refsFor } from '../src/film/board.ts'
import { buildPack } from '../src/film/pack.ts'
import { StepRecorder } from '../src/film/traces.ts'
import {
  defaultFilmOptions,
  type Decision,
  type FilmCtx,
  type Frame,
  type Shot,
  type Treatment,
} from '../src/film/types.ts'
import { Run } from '../src/trace.ts'

afterEach(() => {
  delete process.env.MOCK_FAIL
})

const kit = {
  description: 'A test brand.',
  isPhysical: true,
  lifestyleRefs: [],
  mustNotInvent: [],
  name: 'Alpha',
  notes: [],
  palette: [],
  productDescription: 'A tall carton.',
  productRefs: ['mock://image/product'],
  tone: 'plain',
} as BrandKit

function makeCtx(over: Partial<FilmCtx['opts']> = {}) {
  const decisions: Decision[] = []
  const ctx = {
    decide: (d: Omit<Decision, 'at'>) =>
      decisions.push({ ...d, at: '' }),
    deadline: Date.now() + 300_000,
    decisions,
    dropped: [],
    kit,
    opts: { ...defaultFilmOptions, ...over },
    rec: new StepRecorder(),
    run: new Run('brief', { mode: 'film' }),
    slug: 'alpha',
  } as unknown as FilmCtx
  return ctx
}

function shot(id: string, location: string): Shot {
  return {
    action: 'A hand lifts a cup.',
    id,
    location,
    product: 'absent',
    setting: `A quiet ${location} in morning light.`,
    size: 'wide',
  } as Shot
}

function treatment(locations: string[], cast = true): Treatment {
  return {
    ...(cast ? { cast: { description: 'A woman in a red coat.' } } : {}),
    look: 'Warm 35mm film, soft grain.',
    shots: locations.map((l, i) => shot(`s${i + 1}`, l)),
  } as unknown as Treatment
}

describe('location sheet', () => {
  test('WHEN a treatment has two places THEN two plates', async () => {
    const pack = await buildPack(makeCtx(), 'c1', treatment(['cafe', 'park']))
    expect(Object.keys(pack.locationUrls ?? {}).sort()).toEqual([
      'cafe',
      'park',
    ])
    expect(pack.castUrl).toBeDefined()
  })

  test('WHEN three places THEN the two with most shots', async () => {
    const t = treatment(['cafe', 'park', 'park', 'street', 'street'])
    const pack = await buildPack(makeCtx(), 'c1', t)
    expect(Object.keys(pack.locationUrls ?? {}).sort()).toEqual([
      'park',
      'street',
    ])
  })

  test('WHEN locationSheet is false THEN no plates', async () => {
    const ctx = makeCtx({ locationSheet: false })
    const pack = await buildPack(ctx, 'c1', treatment(['cafe', 'park']))
    expect(pack.locationUrls).toBeUndefined()
  })

  test('WHEN under 120 s remain THEN no plates', async () => {
    const ctx = makeCtx()
    ctx.deadline = Date.now() + 60_000
    const pack = await buildPack(ctx, 'c1', treatment(['cafe']))
    expect(pack.locationUrls).toBeUndefined()
  })

  test('WHEN a plate fails THEN the cast sheet stays', async () => {
    process.env.MOCK_FAIL = 'location:c1:0'
    const ctx = makeCtx()
    const pack = await buildPack(ctx, 'c1', treatment(['cafe', 'park']))
    expect(pack.castUrl).toBeDefined()
    expect(Object.keys(pack.locationUrls ?? {})).toEqual(['park'])
    const skipped = ctx.decisions.filter(
      (d) => d.decision === 'SKIPPED' && d.subject === 'c1/location',
    )
    expect(skipped).toHaveLength(1)
  })

  test('WHEN the film has no cast THEN plates still drawn', async () => {
    const t = treatment(['cafe'], false)
    const pack = await buildPack(makeCtx(), 'c1', t)
    expect(pack.castUrl).toBeUndefined()
    expect(pack.locationUrls?.cafe).toBeDefined()
  })
})

describe('refsFor with a plate', () => {
  const pack = {
    castUrl: 'u:cast',
    locationUrls: { cafe: 'u:cafe', park: 'u:park' },
    productUrl: 'u:product',
  }

  function frame(location: string): Frame {
    return { shot: shot('s0', location), url: `u:frame-${location}` } as Frame
  }

  test('WHEN first shot of a place THEN it gets the plate', () => {
    const r = refsFor(shot('s1', 'cafe'), pack)
    expect(r.imageUrls[r.locationIndex! - 1]).toBe('u:cafe')
  })

  test('WHEN continuity is from the same place THEN no plate', () => {
    const r = refsFor(shot('s2', 'cafe'), pack, frame('cafe'))
    expect(r.locationIndex).toBeUndefined()
    expect(r.imageUrls).not.toContain('u:cafe')
  })

  test('WHEN continuity is from another place THEN plate', () => {
    const r = refsFor(shot('s2', 'park'), pack, frame('cafe'))
    expect(r.imageUrls[r.locationIndex! - 1]).toBe('u:park')
  })

  test('WHEN cast, product and plate THEN every index is right', () => {
    const s = { ...shot('s1', 'cafe'), product: 'hero' } as Shot
    const r = refsFor(s, pack)
    expect(r.imageUrls[r.castIndex! - 1]).toBe('u:cast')
    expect(r.imageUrls[r.productIndex! - 1]).toBe('u:product')
    expect(r.imageUrls[r.locationIndex! - 1]).toBe('u:cafe')
    expect(r.imageUrls).toHaveLength(3)
  })
})
