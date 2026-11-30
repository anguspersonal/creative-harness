import { existsSync } from 'node:fs'

// Runtime config from env. Bun loads .env automatically.

const env = process.env

function positiveInt(name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number.parseInt(raw, 10)
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`)
  return n
}

export type Provider = 'google' | 'fal'

const geminiApiKey = (env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '').trim()
const vertexFlag = (env.GOOGLE_GENAI_USE_VERTEXAI || '').trim().toLowerCase()
const googleProject = (env.GOOGLE_CLOUD_PROJECT || env.VERTEX_PROJECT || '').trim()
const vertexAi =
  vertexFlag === '1' ||
  vertexFlag === 'true' ||
  (vertexFlag !== '0' && vertexFlag !== 'false' && Boolean(googleProject) && !geminiApiKey)
const falKey = (env.FAL_KEY ?? '').trim()

function detectProvider(): Provider {
  const explicit = (env.PROVIDER || '').trim().toLowerCase()
  if (explicit === 'fal') return 'fal'
  if (explicit === 'google') return 'google'
  if (geminiApiKey || vertexAi) return 'google'
  if (falKey) return 'fal'
  return 'google'
}

const provider = detectProvider()
const hasCredentials =
  provider === 'google' ? Boolean(geminiApiKey || vertexAi) : Boolean(falKey)

export const config = {
  provider,
  geminiApiKey,
  vertexAi,
  googleProject,
  googleLocation: (env.GOOGLE_CLOUD_LOCATION || env.VERTEX_LOCATION || 'global').trim(),
  lyriaLocation: (env.GOOGLE_LYRIA_LOCATION || 'us-central1').trim(),
  falKey,
  // Mock mode: no network, deterministic fake LLM + placeholder media.
  // On by default when no provider credentials are set, so the UI and tests always run offline.
  mock: env.MOCK === '1' || (!hasCredentials && env.MOCK !== '0'),
  // Google/Vertex handles 4 concurrent calls comfortably; fal starts new accounts at 2.
  concurrency: positiveInt('CONCURRENCY', provider === 'google' ? 4 : 2),
  port: positiveInt('PORT', 3000),
  runsDir: env.RUNS_DIR ?? 'runs',
  // Inside the hackathon repo (harness/ next to briefs/ and outputs/) results go to ../outputs, where judges look.
  outputDir: env.OUTPUT_DIR ?? (existsSync('../briefs') && existsSync('../outputs') ? '../outputs' : 'outputs'),
}

export type HarnessOptions = {
  /** How many concepts the director generates. Wider = more chance of something good. */
  concepts: number
  /** How many concepts survive the text tournament and get rendered. */
  finalists: number
  /** Max critique -> revise rounds per finalist. */
  maxIters: number
  /** Critic score (0-10) at which a finalist ships early. */
  shipScore: number
  /** Stop iterating when a revision improves the score by less than this. */
  plateau: number
  /** How many non-improving versions in a row to allow before stopping. Each retry revises from the best version so far. */
  patience: number
  /** Fetch real product photos from the brief's URL and compose the final image from them. */
  brand: boolean
  /** Turn the winning image into a video with sound. The hackathon deliverable is a video, so this is on by default. */
  video: boolean
  /** Length of the final video in seconds (3 to 15). */
  videoSeconds: number
  /** How many video takes at most: a re-take only happens if the critic rejects the first. */
  videoTakes: number
}

export const defaultOptions: HarnessOptions = {
  concepts: 8,
  finalists: 3,
  maxIters: 3,
  shipScore: 8.5,
  plateau: 0.5,
  patience: 1,
  brand: true,
  video: true,
  videoSeconds: 8,
  videoTakes: 2,
}

/** Clamp user-supplied options (UI or CLI) to sane bounds. Invalid values are dropped. */
export function sanitiseOptions(o: Partial<Record<keyof HarnessOptions, unknown>> = {}): Partial<HarnessOptions> {
  const out: Partial<HarnessOptions> = {}
  const int = (v: unknown, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : undefined
  const concepts = int(o.concepts, 2, 16)
  const finalists = int(o.finalists, 1, 6)
  const maxIters = int(o.maxIters, 0, 6)
  const patience = int(o.patience, 0, 3)
  const videoSeconds = int(o.videoSeconds, 3, 15)
  const videoTakes = int(o.videoTakes, 1, 3)
  if (concepts !== undefined) out.concepts = concepts
  if (finalists !== undefined) out.finalists = finalists
  if (maxIters !== undefined) out.maxIters = maxIters
  if (patience !== undefined) out.patience = patience
  if (videoSeconds !== undefined) out.videoSeconds = videoSeconds
  if (videoTakes !== undefined) out.videoTakes = videoTakes
  if (typeof o.video === 'boolean') out.video = o.video
  if (typeof o.brand === 'boolean') out.brand = o.brand
  return out
}
