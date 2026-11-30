import { afterAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrandKit } from '../src/brand/kit.ts'
import { MIN_VIDEO_BYTES } from '../src/film/batch.ts'
import { defaultCard, runFilms } from '../src/film/pipeline.ts'
import { probe } from '../src/film/probe.ts'
import type { TraceFile } from '../src/film/traces.ts'
import type { FilmCtx } from '../src/film/types.ts'
import { treatmentSchema } from '../src/film/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'film-test-'))
const outputsDir = join(dir, 'outputs')

afterAll(() => {
  rmSync(dir, { force: true, recursive: true })
  delete process.env.MOCK_FAIL
})

function brief(slug: string, physical: boolean): string {
  const path = join(dir, `${slug}.md`)
  const kind = physical ? 'Physical' : 'Software'
  writeFileSync(path, `# ${slug}\n\n${kind} product for testing.\n`)
  return path
}

async function buildKit(text: string): Promise<BrandKit> {
  const physical = text.includes('Physical')
  return {
    description: 'A test brand.',
    isPhysical: physical,
    lifestyleRefs: [],
    mustNotInvent: ['wordmark'],
    name: physical ? 'Alpha' : 'Beta',
    notes: [],
    palette: [],
    productDescription: 'A tall carton with a green wordmark.',
    productRefs: physical ? ['mock://image/product'] : [],
    tone: 'plain',
  }
}

function readTrace(slug: string): TraceFile & Record<string, any> {
  const p = join(outputsDir, slug, 'traces.json')
  return JSON.parse(readFileSync(p, 'utf8'))
}

const opts = {
  budgetS: 300,
  concepts: 4,
  finalists: 2,
  gate: false,
  shots: 3,
  signoff: false,
}

describe('film pipeline (mock)', () => {
  test('WHEN two briefs run together, AND one shot fails', async () => {
    process.env.MOCK_FAIL = 'alpha/shoot:s2'
    const results = await runFilms(
      [brief('alpha', true), brief('beta', false)],
      opts,
      { buildKit, outputsDir },
    )
    delete process.env.MOCK_FAIL
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])

    for (const slug of ['alpha', 'beta']) {
      const video = join(outputsDir, slug, 'final.mp4')
      expect(existsSync(video)).toBe(true)
      const p = await probe(video)
      expect([p.width, p.height]).toEqual([1080, 1920])
      const trace = readTrace(slug)
      for (const key of [
        'brief',
        'finished_at',
        'output_video',
        'started_at',
        'steps',
      ]) {
        expect(trace).toHaveProperty(key)
      }
      expect(trace.output_video).toBe(`outputs/${slug}/final.mp4`)
      expect(trace.film.rung).toBeGreaterThanOrEqual(0)
      expect(Math.abs(p.durationS - trace.film.plannedS)).toBeLessThan(0.4)
      const names = trace.steps.map((s) => s.name)
      for (const n of ['brand-kit', 'concepts', 'select', 'assemble']) {
        expect(names).toContain(n)
      }
      expect(names.some((n) => n.startsWith('frame:'))).toBe(true)
      const frame = trace.steps.find((s) => s.name.startsWith('frame:'))
      expect(frame?.tool_calls.length).toBeGreaterThan(0)
      expect(trace.winner?.id).toBeTruthy()
    }

    const alpha = readTrace('alpha')
    expect(alpha.film.shots.map((s: any) => s.id)).not.toContain('s2')
    expect(alpha.film.shots.length).toBe(2)
    expect(JSON.stringify(alpha.dropped)).toContain('s2')

    const beta = readTrace('beta')
    expect(beta.film.shots.length).toBe(3)
    const products = beta.treatment.shots.map((s: any) => s.product)
    expect(new Set(products)).toEqual(new Set(['absent']))
  }, 90_000)

  test('WITH one finalist AND no references at all', async () => {
    const path = join(dir, 'delta.md')
    writeFileSync(path, '# delta\n\nSoftware product. NOCAST\n')
    const full = {
      ...opts,
      finalists: 1,
      gate: true,
      locationSheet: false,
      signoff: true,
    }
    const [r] = await runFilms([path], full, {
      buildKit,
      outputsDir,
    })
    expect(r?.status).toBe('fulfilled')
    const trace = readTrace('delta')
    const names = trace.steps.map((s) => s.name)
    expect(names).not.toContain('showdown')
    const frames = trace.steps.filter((s) => s.name.startsWith('frame:'))
    expect(frames.length).toBe(3)
    expect(frames[0]?.model).toBe('google/nano-banana-2.1')
    for (const [i, f] of frames.entries()) {
      if (i === 0) continue
      expect(f.model).toBe('google/nano-banana-2.1/edit')
      expect(f.inputs.imageUrls).toEqual([frames[i - 1]?.outputs.url])
    }
    expect(trace.treatment.shots[0].why).toBeTruthy()
    expect(trace.film.shots.length).toBe(3)
  }, 90_000)

  test('WHEN every clip fails, THEN stills make the film', async () => {
    process.env.MOCK_FAIL = 'gamma/shoot:'
    const [r] = await runFilms([brief('gamma', false)], opts, {
      buildKit,
      outputsDir,
    })
    delete process.env.MOCK_FAIL
    expect(r?.status).toBe('fulfilled')
    const trace = readTrace('gamma')
    expect(trace.film.fromStills).toBe(true)
    const p = await probe(join(outputsDir, 'gamma', 'final.mp4'))
    expect(Math.abs(p.durationS - trace.film.plannedS)).toBeLessThan(0.4)
  }, 90_000)
})

describe('safety film', () => {
  test('WHEN no storyboard lands THEN a card film is on disk', async () => {
    process.env.MOCK_FAIL = '.'
    const [r] = await runFilms([brief('epsilon', false)], opts, {
      buildKit,
      outputsDir,
    })
    delete process.env.MOCK_FAIL
    expect(r?.status).toBe('rejected')
    const video = join(outputsDir, 'epsilon', 'final.mp4')
    for (let i = 0; i < 100 && !existsSync(video); i++) await Bun.sleep(200)
    const bytes = statSync(video).size
    expect(bytes).toBeGreaterThan(MIN_VIDEO_BYTES)
    const p = await probe(video)
    expect([p.width, p.height]).toEqual([1080, 1920])
    expect(readTrace('epsilon').film.rung).toBe(-1)
  }, 60_000)
})

describe('default end card', () => {
  const logoKit = (logo: BrandKit['logo']): FilmCtx =>
    ({
      kit: { ...kitBase, logo },
      runDir: dir,
    }) as unknown as FilmCtx
  const kitBase = {
    description: '',
    isPhysical: false,
    lifestyleRefs: [],
    mustNotInvent: [],
    name: 'Oat Co',
    notes: [],
    palette: ['#1B4D2E'],
    productDescription: '',
    productRefs: [],
    tone: 'plain',
  }

  test('WITH a drawn logo on disk THEN the card carries it', async () => {
    const path = join(dir, 'logo.png')
    writeFileSync(path, 'png')
    const card = await defaultCard(
      logoKit({ mono: false, path, source: 'site' }),
      'Drink up',
    )
    expect(card.logoPath).toBe(path)
  })

  test('WITH a typeset logo THEN the card leaves it out', async () => {
    const path = join(dir, 'typeset.png')
    writeFileSync(path, 'png')
    const card = await defaultCard(
      logoKit({ mono: false, path, source: 'typeset' }),
      'Drink up',
    )
    expect(card.logoPath).toBeUndefined()
  })

  test('WITH the logo file missing THEN the card leaves it out', async () => {
    const path = join(dir, 'gone.png')
    const card = await defaultCard(
      logoKit({ mono: false, path, source: 'site' }),
      'Drink up',
    )
    expect(card.logoPath).toBeUndefined()
    expect(card.text).toBe('Oat Co')
  })
})

describe('treatment schema', () => {
  const shot = (over: Record<string, unknown> = {}) => ({
    action: 'She drops a spanner.',
    durationS: 4,
    id: 's1',
    location: 'depot',
    motion: 'Slow push-in. She looks up.',
    why: 'The bus horn startles her as the engine catches.',
    product: 'absent',
    setting: 'A bus depot at dawn.',
    size: 'wide',
    ...over,
  })
  const treatment = (shots: unknown[]) => ({
    cast: null,
    conceit: 'Pigeons queue like regulars.',
    endLine: 'Oat, done properly',
    look: 'Hard window light, 35mm, cool grade.',
    shots,
    sound: { mode: 'none', musicStyles: [], voice: '' },
  })

  test('WITH a valid list, THEN it parses', () => {
    const schema = treatmentSchema({ productAllowed: true })
    const ok = schema.safeParse(
      treatment([shot(), shot({ product: 'hero' }), shot()]),
    )
    expect(ok.success).toBe(true)
  })

  test('WITH a total over 20 seconds, THEN S2 rejects it', () => {
    const schema = treatmentSchema({ productAllowed: true })
    const long = [shot({ durationS: 6 }), shot({ durationS: 6 })]
    long.push(shot({ durationS: 6 }), shot({ durationS: 6 }))
    expect(schema.safeParse(treatment(long)).success).toBe(false)
  })

  test('WITH a super, THEN textZone defaults and why passes', () => {
    const schema = treatmentSchema({ productAllowed: true })
    const t = schema.parse(
      treatment([shot({ super: 'Oat, done right' }), shot(), shot()]),
    )
    expect(t.shots[0]?.textZone).toBe('lower')
    expect(t.shots[1]?.textZone).toBeUndefined()
    expect(t.shots[0]?.why).toContain('horn')
    expect(t.conceit).toBe('Pigeons queue like regulars.')
  })

  test('WITHOUT a why, THEN the shot is rejected', () => {
    const schema = treatmentSchema({ productAllowed: true })
    const shots = [shot({ why: '' }), shot(), shot()]
    expect(schema.safeParse(treatment(shots)).success).toBe(false)
  })

  test('WITH a product shot when none is allowed, THEN it goes absent', () => {
    const schema = treatmentSchema({ productAllowed: false })
    const shots = [shot(), shot({ product: 'present' }), shot()]
    const t = schema.parse(treatment(shots))
    expect(t.shots.map((s) => s.product)).toEqual([
      'absent',
      'absent',
      'absent',
    ])
  })

  test('WITH a blank or null textZone, THEN it parses as if omitted', () => {
    const schema = treatmentSchema({ productAllowed: true })
    const blank = schema.parse(
      treatment([
        shot({ super: 'Oat, done right', textZone: '' }),
        shot({ textZone: '  ' }),
        shot({ textZone: null }),
      ]),
    )
    const omitted = schema.parse(
      treatment([shot({ super: 'Oat, done right' }), shot(), shot()]),
    )
    expect(blank.shots.map((s) => s.textZone)).toEqual(
      omitted.shots.map((s) => s.textZone),
    )
    expect(blank.shots[1]).not.toHaveProperty('textZone')
  })
})
