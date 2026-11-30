import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrandKit } from '../src/brand/kit.ts'
import { composeBoard } from '../src/film/board.ts'
import { shootFilm } from '../src/film/shoot.ts'
import { clipCapMs, falMedia } from '../src/film/steps.ts'
import { StepRecorder } from '../src/film/traces.ts'
import {
  defaultFilmOptions,
  type Decision,
  type FilmCtx,
  type Frame,
  type Shot,
  type Treatment,
} from '../src/film/types.ts'
import { FILM_ROLES } from '../src/models.ts'
import type { Concept } from '../src/types.ts'
import { Run } from '../src/trace.ts'

afterEach(() => {
  delete process.env.MOCK_CAP_MS
  delete process.env.MOCK_HANG
})

const kit = {
  description: 'A test brand.',
  isPhysical: false,
  lifestyleRefs: [],
  mustNotInvent: [],
  name: 'Alpha',
  notes: [],
  palette: [],
  productDescription: 'A tall carton.',
  productRefs: [],
  tone: 'plain',
} as unknown as BrandKit

function makeCtx() {
  const decisions: Decision[] = []
  const ctx = {
    decide: (d: Omit<Decision, 'at'>) => decisions.push({ ...d, at: '' }),
    deadline: Date.now() + 300_000,
    decisions,
    dropped: [],
    hooks: {},
    kit,
    opts: { ...defaultFilmOptions, gate: false },
    rec: new StepRecorder(),
    run: new Run('brief', { mode: 'film' }),
    runDir: mkdtempSync(join(tmpdir(), 'cap-')),
    slug: 'alpha',
  } as unknown as FilmCtx
  return { ctx, decisions }
}

function shot(id: string, location: string): Shot {
  return {
    action: 'A hand lifts a cup.',
    durationS: 3,
    id,
    location,
    product: 'absent',
    setting: `A quiet ${location} in morning light.`,
    size: 'wide',
  } as unknown as Shot
}

const treatment = {
  look: 'Warm 35mm film, soft grain.',
  shots: [shot('s1', 'cafe'), shot('s2', 'park'), shot('s3', 'pier')],
} as unknown as Treatment
const concept = { id: 'c1' } as unknown as Concept

describe('capped fal call', () => {
  test('WHEN a call never settles THEN it rejects at the cap', async () => {
    process.env.MOCK_HANG = 'slow-one'
    const t0 = Date.now()
    const call = falMedia(
      FILM_ROLES.textFrame,
      { aspectRatio: '9:16', prompt: 'x' },
      { capMs: 300, run: new Run('b', { mode: 'film' }), tag: 'slow-one' },
    )
    await expect(call).rejects.toThrow('slow-one')
    expect(Date.now() - t0).toBeLessThan(2_000)
  })

  test('WHEN near the deadline THEN the clip cap shrinks to 60 s', () => {
    const now = 1_000_000
    expect(clipCapMs(now + 600_000, now)).toBe(240_000)
    expect(clipCapMs(now + 130_000, now)).toBe(100_000)
    expect(clipCapMs(now + 40_000, now)).toBe(60_000)
  })
})

describe('board with a hung frame', () => {
  test('WHEN one frame hangs THEN the rest land, one DROPPED', async () => {
    process.env.MOCK_CAP_MS = '300'
    process.env.MOCK_HANG = 'frame:c1:s2$'
    const { ctx, decisions } = makeCtx()
    const frames = await composeBoard(ctx, concept, treatment, {})
    expect(frames.map((f) => f.shot.id)).toEqual(['s1', 's3'])
    const dropped = decisions.filter((d) => d.decision === 'DROPPED')
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toMatchObject({ stage: 'storyboard', subject: 'c1/s2' })
  })

  test('WHEN every frame hangs THEN no frame survives', async () => {
    process.env.MOCK_CAP_MS = '300'
    process.env.MOCK_HANG = 'frame:c1:'
    const { ctx, decisions } = makeCtx()
    const frames = await composeBoard(ctx, concept, treatment, {})
    expect(frames).toHaveLength(0)
    expect(decisions.filter((d) => d.decision === 'DROPPED')).toHaveLength(3)
  })
})

describe('shoot with a hung clip', () => {
  test('WHEN one clip never settles THEN the cut uses the others', async () => {
    process.env.MOCK_CAP_MS = '300'
    process.env.MOCK_HANG = 'shoot:s2$'
    const { ctx } = makeCtx()
    const frames = treatment.shots.map(
      (s) =>
        ({
          conceptId: 'c1',
          path: '',
          prompt: '',
          shot: s,
          url: `mock://image/${s.id}`,
        }) as Frame,
    )
    const out = await shootFilm(ctx, frames)
    expect(out.fromStills).toBe(false)
    expect(out.clips.map((c) => c.shot.id)).toEqual(['s1', 's3'])
  })
})
