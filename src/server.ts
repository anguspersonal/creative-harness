import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { config, defaultOptions, sanitiseOptions } from './config.ts'
import { REPO_ROOT } from './film/pipeline.ts'
import { postHooks } from './film/post.ts'
import { createFilmWeb } from './film/web.ts'
import { startRun } from './harness/loop.ts'
import { getRun, listRuns, reconcileOrphanedRuns } from './trace.ts'

// Minimal API + static UI. The UI polls /api/runs/:id, which is the whole trace.
// For the live demo use `bun run start` (no --watch): a file save would restart the
// server and cut off any run in progress.

const json = (data: unknown, status = 200) => Response.json(data, { status })

const orphaned = reconcileOrphanedRuns()
if (orphaned) console.log(`marked ${orphaned} interrupted run(s) as error`)

const film = createFilmWeb({
  archiveRunsDir: resolve(import.meta.dir, '..', 'runs'),
  briefsDir: join(REPO_ROOT, 'briefs'),
  hooks: postHooks(),
  outputsDir: join(REPO_ROOT, 'outputs'),
  runsDir: config.runsDir,
})

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: config.port,
  routes: {
    ...film.routes,
    // Served per request so UI edits show on refresh without a restart.
    '/': () => new Response(Bun.file('public/index.html')),
    '/api/health': () => json({ mock: config.mock, concurrency: config.concurrency, defaults: defaultOptions }),
    '/api/briefs': () => {
      const files = safeList('briefs').filter((f) => f.endsWith('.md'))
      return json(files.map((f) => ({ name: f, text: readFileSync(`briefs/${f}`, 'utf8') })))
    },
    '/api/runs': {
      GET: () =>
        json(
          listRuns().map((r) => ({
            ...r,
            mode: getRun(r.id)?.options.mode,
          })),
        ),
      POST: async (req) => {
        const body: unknown = await req.json().catch(() => null)
        const { brief, options } = (body && typeof body === 'object' ? body : {}) as { brief?: unknown; options?: unknown }
        if (typeof brief !== 'string' || !brief.trim()) return json({ error: 'brief is required' }, 400)
        if (brief.length > 8000) return json({ error: 'brief is too long (8000 chars max)' }, 400)
        const opts = options && typeof options === 'object' ? (options as Record<string, unknown>) : {}
        const run = startRun(brief.trim(), sanitiseOptions(opts))
        return json({ id: run.id }, 201)
      },
    },
    '/api/runs/:id': (req) => {
      const run = getRun(req.params.id)
      return run ? json(run) : json({ error: 'not found' }, 404)
    },
  },
  fetch: () => json({ error: 'not found' }, 404),
  error: (err) => json({ error: err.message }, 500),
})

console.log(`creative-harness on http://127.0.0.1:${server.port} (${config.mock ? 'MOCK mode' : 'live fal'}, concurrency ${config.concurrency})`)

function safeList(dir: string) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
