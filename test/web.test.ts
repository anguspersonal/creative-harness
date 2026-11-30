import { afterAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import type { BrandKit } from '../src/brand/kit.ts'
import {
  createFilmWeb,
  type FilmRunner,
  type FilmView,
  type FilmWebOptions,
  guardPath,
  slugFor,
} from '../src/film/web.ts'
import { Run } from '../src/trace.ts'

const root = mkdtempSync(join(tmpdir(), 'film-web-'))
const briefsDir = join(root, 'briefs')
const outputsDir = join(root, 'outputs')
const runsDir = join(root, 'runs')
const STAMP = new Date(Date.UTC(2026, 10, 28, 9, 5, 7))
const BRIEF = '# Test Co\n\nURL: https://test.example\n\nA test brand.\n'

afterAll(() => {
  rmSync(root, { force: true, recursive: true })
})

async function buildKit(text: string): Promise<BrandKit> {
  return {
    description: 'A test brand.',
    isPhysical: false,
    lifestyleRefs: [],
    mustNotInvent: [],
    name: text.includes('Test Co') ? 'Test Co' : 'Other',
    notes: [],
    palette: [],
    productDescription: 'A test product.',
    productRefs: [],
    tone: 'plain',
  }
}

function writeJson(path: string, data: unknown) {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`)
}

function writeFilm(dir: string, runId: string, startedAt: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'final.mp4'), 'not really a film')
  writeJson(join(dir, 'traces.json'), {
    brief: `briefs/${basename(dir)}.md`,
    finished_at: '2026-11-28T09:12:00Z',
    output_video: `outputs/${basename(dir)}/final.mp4`,
    run_id: runId,
    spend_usd: 0.5,
    stage_seconds: { 'brand-kit': 3, concepts: 5 },
    started_at: startedAt,
    steps: [
      {
        inputs: { brief: BRIEF },
        name: 'brand-kit',
        outputs: {},
      },
      {
        inputs: {},
        name: 'frame:c1:s1',
        outputs: {
          path: join(runsDir, runId, 'frames', 'c1-s1.png'),
          url: 'https://media.example/f.png',
        },
      },
    ],
  })
}

function fixtureRepoFilm() {
  const dir = join(outputsDir, '05-test')
  writeFilm(dir, '9999-test', '2026-11-28T09:00:00Z')
  writeJson(join(dir, 'decisions.json'), [
    {
      at: '2026-11-28T09:01:00.000Z',
      decision: 'PLANNED',
      detail: { lead: 'product', proposition: 'It keeps.' },
      reasons: ['the plan every department works to'],
      stage: 'brand',
      subject: 'call sheet',
    },
    {
      at: '2026-11-28T09:05:00.000Z',
      decision: 'APPROVED',
      image: 'frames/c1-s1.png',
      reasons: ['clean frame'],
      stage: 'storyboard',
      subject: 's1',
    },
  ])
  mkdirSync(join(runsDir, '9999-test', 'frames'), { recursive: true })
  writeFileSync(join(runsDir, '9999-test', 'frames', 'c1-s1.png'), 'png')
}

mkdirSync(briefsDir, { recursive: true })
writeFileSync(join(briefsDir, '01-test.md'), BRIEF)
fixtureRepoFilm()

function gatedRunner() {
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  const seen: { outputsDir?: string; path?: string } = {}
  const runner: FilmRunner = async (path, deps) => {
    seen.path = path
    if (deps.outputsDir) seen.outputsDir = deps.outputsDir
    const text = readFileSync(path, 'utf8')
    const run = new Run(text, { budgetS: 60, mode: 'film' })
    await deps.buildKit?.(text, run)
    await gate
    const slug = basename(path, '.md')
    const started = new Date(run.state.startedAt).toISOString()
    writeFilm(join(deps.outputsDir ?? '', slug), run.id, started)
  }
  return { release: () => release(), runner, seen }
}

function failingRunner(message: string): FilmRunner {
  return async () => {
    throw new Error(message)
  }
}

function serve(runner: FilmRunner, wall: Partial<FilmWebOptions> = {}) {
  const web = createFilmWeb({
    briefsDir,
    buildKit,
    outputsDir,
    runner,
    runsDir,
    ...wall,
  })
  const server = Bun.serve({
    fetch: () => new Response('not found', { status: 404 }),
    hostname: '127.0.0.1',
    port: 0,
    routes: web.routes,
  })
  const base = `http://127.0.0.1:${server.port}`
  return {
    base,
    get: (path: string) => fetch(`${base}${path}`),
    post: (body: unknown) =>
      fetch(`${base}/api/films`, {
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
    stop: () => server.stop(true),
  }
}

async function view(get: (p: string) => Promise<Response>, id: string) {
  const res = await get(`/api/films/${id}`)
  return (await res.json()) as FilmView
}

async function settled(get: (p: string) => Promise<Response>, id: string) {
  for (let i = 0; i < 100; i++) {
    const v = await view(get, id)
    if (v.status !== 'running') return v
    await Bun.sleep(20)
  }
  throw new Error(`${id} never settled`)
}

describe('slugFor', () => {
  describe('WITH a brand name', () => {
    it('lower-cases it and stamps the UTC time', () => {
      // Business rule: each web film gets its own folder, named for the brand.
      expect(slugFor('# Minor Figures\n\nOat milk.', STAMP)).toBe(
        'minor-figures-20261128-090507',
      )
    })

    it('turns runs of other characters into one dash', () => {
      expect(slugFor('# Ep-133 / K.O. II!\n\nA sampler.', STAMP)).toBe(
        'ep-133-k-o-ii-20261128-090507',
      )
    })
  })

  describe('WITHOUT a usable name', () => {
    it('falls back to brief', () => {
      expect(slugFor('', STAMP)).toBe('brief-20261128-090507')
      expect(slugFor('# !!!\n\nWords.', STAMP)).toBe('brief-20261128-090507')
    })
  })
})

describe('guardPath', () => {
  const base = join(root, 'guard', 'run')
  const outside = join(root, 'guard', 'secret.txt')
  mkdirSync(join(base, 'frames'), { recursive: true })
  writeFileSync(join(base, 'frames', 'a.png'), 'png')
  writeFileSync(outside, 'secret')
  symlinkSync(outside, join(base, 'frames', 'escape.png'))

  it('serves a file inside the run dir', () => {
    // Business rule: the page can show any frame the run made.
    const direct = guardPath(base, 'frames/a.png')
    expect(direct).toEndWith(join('frames', 'a.png'))
    expect(guardPath(base, './frames/../frames/a.png')).toBe(direct)
  })

  describe('WHEN the path leaves the run dir', () => {
    it('refuses a .. path', () => {
      expect(guardPath(base, '../secret.txt')).toBeUndefined()
    })

    it('refuses an absolute path elsewhere', () => {
      expect(guardPath(base, outside)).toBeUndefined()
    })

    it('refuses a symlink that escapes', () => {
      expect(guardPath(base, 'frames/escape.png')).toBeUndefined()
    })

    it('refuses a missing file and the dir itself', () => {
      expect(guardPath(base, 'frames/none.png')).toBeUndefined()
      expect(guardPath(base, '.')).toBeUndefined()
    })
  })
})

describe('POST /api/films', () => {
  describe('WHEN the brief is unusable', () => {
    const s = serve(gatedRunner().runner)
    afterAll(() => s.stop())

    it('refuses a blank brief', async () => {
      // Business rule: a film needs something to promote.
      expect((await s.post({ brief: '   ' })).status).toBe(400)
      expect((await s.post({})).status).toBe(400)
      expect((await s.post('not json')).status).toBe(400)
    })

    it('refuses a brief over 8000 characters', async () => {
      expect((await s.post({ brief: 'x'.repeat(8001) })).status).toBe(400)
    })
  })

  describe('WHEN a film is already being made', () => {
    it('answers 409 with the running id', async () => {
      // Business rule: one film at a time; the fal limiter is shared.
      const g = gatedRunner()
      const s = serve(g.runner)
      const first = (await (await s.post({ brief: BRIEF })).json()) as {
        id: string
      }
      const second = await s.post({ brief: BRIEF })
      expect(second.status).toBe(409)
      expect(((await second.json()) as { id: string }).id).toBe(first.id)
      g.release()
      await settled(s.get, first.id)
      s.stop()
    })
  })
})

describe('film lifecycle', () => {
  describe('WITH a runner that finishes', () => {
    const g = gatedRunner()
    const s = serve(g.runner)
    afterAll(() => s.stop())
    let id = ''

    it('writes the brief under runs and starts the film', async () => {
      // Business rule: web films never write into the repo outputs dir.
      const res = await s.post({ brief: BRIEF })
      expect(res.status).toBe(201)
      id = ((await res.json()) as { id: string }).id
      expect(id).toMatch(/^test-co-\d{8}-\d{6}(-\d+)?$/)
      expect(g.seen.path).toBe(join(runsDir, 'web-briefs', `${id}.md`))
      expect(readFileSync(g.seen.path ?? '', 'utf8')).toBe(BRIEF)
      expect(g.seen.outputsDir).toBe(join(runsDir, 'web-outputs'))
    })

    it('reports running, then done with the video URL', async () => {
      const running = await view(s.get, id)
      expect(running.status).toBe('running')
      expect(running.runId).toMatch(/\S/)
      expect(running.budgetS).toBe(60)
      expect(running.stage).toBe('brand-kit')
      expect(running.links).toBeNull()
      g.release()
      const done = await settled(s.get, id)
      expect(done.status).toBe('done')
      expect(done.callSheet).toBeNull()
      const video = await s.get(done.links?.video ?? '/missing')
      expect(video.status).toBe(200)
    })

    it('lists the web film beside the repo film, newest first', async () => {
      const list = (await (await s.get('/api/films')).json()) as {
        id: string
        status: string
      }[]
      const ids = list.map((f) => f.id)
      expect(ids.indexOf(id)).toBeLessThan(ids.indexOf('05-test'))
      expect(list.find((f) => f.id === id)?.status).toBe('done')
    })
  })

  describe('WITH a runner that fails', () => {
    it('shows the first error line and takes the next film', async () => {
      // Business rule: a failed run never blocks the next one.
      const s = serve(failingRunner('test-co: kit failed\n  at stack'))
      const res = await s.post({ brief: BRIEF })
      const { id } = (await res.json()) as { id: string }
      const v = await settled(s.get, id)
      expect(v.status).toBe('error')
      expect(v.error).toBe('test-co: kit failed')
      expect((await s.post({ brief: BRIEF })).status).toBe(201)
      s.stop()
    })
  })
})

describe('wall timer', () => {
  const STOPPED = 'stopped: the film ran past its time limit'
  const tiny = { budgetS: 0.05, wallOffsetS: 0 }

  describe('WITH a runner that never finishes', () => {
    it('stops the film and takes the next one', async () => {
      const s = serve(() => new Promise(() => {}), tiny)
      const res = await s.post({ brief: BRIEF })
      const { id } = (await res.json()) as { id: string }
      const v = await settled(s.get, id)
      expect(v.status).toBe('error')
      expect(v.error).toBe(STOPPED)
      expect((await s.post({ brief: BRIEF })).status).toBe(201)
      s.stop()
    })
  })

  describe('WHEN the runner resolves after the wall', () => {
    it('leaves the film stopped', async () => {
      const g = gatedRunner()
      const s = serve(g.runner, tiny)
      const res = await s.post({ brief: BRIEF })
      const { id } = (await res.json()) as { id: string }
      const stopped = await settled(s.get, id)
      expect(stopped.log.map((l) => l.message)).toContain(STOPPED)
      g.release()
      await Bun.sleep(50)
      const v = await view(s.get, id)
      expect(v.status).toBe('error')
      expect(v.error).toBe(STOPPED)
      s.stop()
    })
  })
})

describe('finished films', () => {
  const s = serve(gatedRunner().runner)
  afterAll(() => s.stop())

  it('lists the films in the outputs dir', async () => {
    // Business rule: the submission films are on the record too.
    const list = (await (await s.get('/api/films')).json()) as {
      id: string
      startedAt?: string
      status: string
    }[]
    const film = list.find((f) => f.id === '05-test')
    expect(film?.status).toBe('done')
    expect(film?.startedAt).toBe('2026-11-28T09:00:00Z')
  })

  it('loads the view from traces.json and decisions.json', async () => {
    const v = await view(s.get, '05-test')
    expect(v.status).toBe('done')
    expect(v.spendUsd).toBe(0.5)
    expect(v.brand).toBe('Test Co')
    expect(v.decisions.map((d) => d.verdict)).toEqual(['PLANNED', 'APPROVED'])
    expect(v.callSheet?.fields).toEqual({
      lead: 'product',
      proposition: 'It keeps.',
    })
    expect(v.stages.find((st) => st.name === 'concepts')?.seconds).toBe(5)
    const frame = v.media.find((m) => m.kind === 'image')
    expect((await s.get(frame?.src ?? '/missing')).status).toBe(200)
    const approved = v.decisions[1]
    expect((await s.get(approved?.image ?? '/missing')).status).toBe(200)
    expect((await s.get(v.links?.traces ?? '/missing')).status).toBe(200)
    expect((await s.get(v.links?.decisions ?? '/missing')).status).toBe(200)
  })

  it('refuses media outside the film dirs', async () => {
    const up = encodeURIComponent('../../outputs/05-test/traces.json')
    const res = await s.get(`/api/films/05-test/media?root=run&path=${up}`)
    expect(res.status).toBe(404)
  })

  it('answers 404 for an unknown film', async () => {
    expect((await s.get('/api/films/nope')).status).toBe(404)
    expect((await s.get('/api/films/..')).status).toBe(404)
  })

  it('lists the starter briefs', async () => {
    const briefs = (await (await s.get('/api/film-briefs')).json()) as {
      name: string
      text: string
    }[]
    expect(briefs).toEqual([{ name: '01-test.md', text: BRIEF }])
  })

  it('serves the page', async () => {
    const res = await s.get('/film')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<html')
  })
})

describe('leftovers', () => {
  it('writes nothing under harness/runs', () => {
    const webBriefs = join(import.meta.dir, '..', 'runs', 'web-briefs')
    expect(existsSync(webBriefs)).toBe(false)
  })
})
