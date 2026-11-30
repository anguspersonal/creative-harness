import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { GoogleGenAI } from '@google/genai'
import { GoogleAuth } from 'google-auth-library'

import { config } from './config.ts'
import { startObservedCall } from './fal.ts'
import { FFMPEG, probe, runCmd, tail } from './film/probe.ts'
import type { LlmCall } from './llm.ts'
import type { MediaParams, MediaSpec } from './models.ts'
import { createLimiter } from './util/limit.ts'

export const googleLimit = createLimiter(config.concurrency, {
  defaultTimeoutMs: 600_000,
})

export const GOOGLE_MODELS = {
  draftImage: process.env.GOOGLE_DRAFT_IMAGE_MODEL || 'gemini-3.1-flash-lite-image',
  heroImage: process.env.GOOGLE_IMAGE_MODEL || 'gemini-nano-banana-2.1',
  llm: process.env.GOOGLE_LLM_MODEL || 'gemini-4-argon',
  musicGemini: process.env.GOOGLE_MUSIC_MODEL || 'lyria-3.5',
  musicVertex: process.env.GOOGLE_VERTEX_MUSIC_MODEL || 'lyria-002',
  stt: process.env.GOOGLE_STT_MODEL || 'gemini-3.5-transcribe',
  tts: process.env.GOOGLE_TTS_MODEL || 'gemini-3.8-flash-tts',
  video: process.env.GOOGLE_VIDEO_MODEL || 'gemini-omni-1.2-flash',
} as const

const PRIORITY_OFF = new Set(['0', 'false', 'off'])

const PRIORITY_HEADERS: Record<string, string> = {
  'X-Vertex-AI-LLM-Request-Type': 'shared',
  'X-Vertex-AI-LLM-Shared-Request-Type': 'priority',
}

const GEMINI_VOICES = new Set([
  'Achernar',
  'Achird',
  'Algenib',
  'Algieba',
  'Alnilam',
  'Aoede',
  'Autonoe',
  'Callirrhoe',
  'Charon',
  'Despina',
  'Enceladus',
  'Erinome',
  'Fenrir',
  'Gacrux',
  'Iapetus',
  'Kore',
  'Laomedeia',
  'Leda',
  'Orus',
  'Puck',
  'Pulcherrima',
  'Rasalgethi',
  'Sadachbia',
  'Sadaltager',
  'Schedar',
  'Sulafat',
  'Umbriel',
  'Vindemiatrix',
  'Zephyr',
  'Zubenelgenubi',
])

const EXT_BY_MIME: Record<string, string> = {
  'audio/mp3': '.mp3',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
}

const MIME_BY_EXT: Record<string, string> = {
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
}

let cachedClient: GoogleGenAI | undefined
let cachedProject: string | undefined
let cachedAuth: GoogleAuth | undefined

async function resolveGoogleProject(): Promise<string> {
  if (cachedProject) return cachedProject
  if (config.googleProject) {
    cachedProject = config.googleProject
    return cachedProject
  }
  const gcloudBin = Bun.which('gcloud')
  if (gcloudBin) {
    const res = await runCmd([gcloudBin, 'config', 'get-value', 'project'], 5_000)
    const proj = res.stdout.trim()
    if (res.code === 0 && proj && proj !== '(unset)') {
      cachedProject = proj
      return cachedProject
    }
  }
  throw new Error(
    'GOOGLE_CLOUD_PROJECT (or VERTEX_PROJECT) is required when running on Vertex AI.',
  )
}

export async function getGoogleClient(): Promise<GoogleGenAI> {
  if (cachedClient) return cachedClient
  if (config.vertexAi) {
    const project = await resolveGoogleProject()
    cachedClient = new GoogleGenAI({
      location: config.googleLocation,
      project,
      vertexai: true,
    })
    return cachedClient
  }
  if (!config.geminiApiKey) {
    throw new Error(
      'No Google credentials configured. Set GEMINI_API_KEY or GOOGLE_GENAI_USE_VERTEXAI=1 + GOOGLE_CLOUD_PROJECT.',
    )
  }
  cachedClient = new GoogleGenAI({ apiKey: config.geminiApiKey })
  return cachedClient
}

function priorityHeaders(): Record<string, string> | undefined {
  if (!config.vertexAi) return undefined
  const raw = (process.env.VERTEX_PRIORITY_PAYGO || '').trim().toLowerCase()
  if (raw && PRIORITY_OFF.has(raw)) return undefined
  return PRIORITY_HEADERS
}

async function mediaCacheDir(): Promise<string> {
  const dir = resolve(config.runsDir, '_google_media')
  await mkdir(dir, { recursive: true })
  return dir
}

export async function saveGoogleMediaBytes(
  bytes: Uint8Array,
  mimeType: string,
  prefix = 'media',
): Promise<{ filePath: string; url: string }> {
  const dir = await mediaCacheDir()
  const cleanMime = mimeType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream'
  const ext = EXT_BY_MIME[cleanMime] ?? '.bin'
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 14)
  const filePath = join(dir, `${prefix}-${hash}-${randomUUID().slice(0, 6)}${ext}`)
  await writeFile(filePath, bytes)
  return { filePath, url: pathToFileURL(filePath).href }
}

export async function readMediaInline(
  src: string,
): Promise<{ data: string; localPath?: string; mimeType: string }> {
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',')
    if (comma < 0) throw new Error('Invalid data URI')
    const header = src.slice(5, comma)
    const body = src.slice(comma + 1)
    const mimeType = header.split(';')[0] || 'application/octet-stream'
    if (header.includes(';base64')) {
      return { data: body, mimeType }
    }
    const decoded = decodeURIComponent(body)
    return { data: Buffer.from(decoded, 'utf8').toString('base64'), mimeType }
  }

  if (src.startsWith('file:')) {
    const localPath = fileURLToPath(src)
    const bytes = await readFile(localPath)
    const mimeType =
      MIME_BY_EXT[extname(localPath).toLowerCase()] || 'application/octet-stream'
    return { data: Buffer.from(bytes).toString('base64'), localPath, mimeType }
  }

  if (!/^https?:/i.test(src) && existsSync(src)) {
    const localPath = resolve(src)
    const bytes = await readFile(localPath)
    const mimeType =
      MIME_BY_EXT[extname(localPath).toLowerCase()] || 'application/octet-stream'
    return { data: Buffer.from(bytes).toString('base64'), localPath, mimeType }
  }

  const res = await fetch(src, { signal: AbortSignal.timeout(45_000) })
  if (!res.ok) throw new Error(`fetch ${src}: HTTP ${res.status}`)
  const mimeHeader = (res.headers.get('content-type') || '').split(';')[0]?.trim()
  const guessedMime =
    mimeHeader ||
    MIME_BY_EXT[extname(new URL(src).pathname).toLowerCase()] ||
    'image/png'
  const buf = Buffer.from(await res.arrayBuffer())
  return { data: buf.toString('base64'), mimeType: guessedMime }
}

function resolveGoogleLlmModel(requested?: string): {
  enableSearch: boolean
  model: string
} {
  if (!requested) return { enableSearch: false, model: GOOGLE_MODELS.llm }
  const norm = requested.trim()
  if (norm === 'perplexity/sonar') {
    return { enableSearch: true, model: GOOGLE_MODELS.llm }
  }
  if (
    norm.includes('/') ||
    norm.startsWith('claude-') ||
    norm.startsWith('gemini-2.') ||
    norm.startsWith('gemini-1.')
  ) {
    return { enableSearch: false, model: GOOGLE_MODELS.llm }
  }
  return { enableSearch: false, model: norm }
}

export async function callGoogleLlm(
  call: LlmCall & { enableWebSearch?: boolean },
): Promise<{ model: string; ms: number; text: string; usd: number }> {
  const { enableSearch, model } = resolveGoogleLlmModel(call.model)
  const useSearch = Boolean(call.enableWebSearch || enableSearch)
  const endpointLabel = `google/${model}`
  const settle = startObservedCall(endpointLabel, {
    imageCount: call.imageUrls?.length ?? 0,
    model,
    prompt: call.prompt,
    task: call.task,
    videoCount: call.videoUrls?.length ?? 0,
  })

  const t0 = performance.now()
  try {
    const out = await googleLimit(async () => {
      const ai = await getGoogleClient()
      const parts: Array<Record<string, unknown>> = []

      for (const imgUrl of call.imageUrls ?? []) {
        const img = await readMediaInline(imgUrl)
        parts.push({ inlineData: { data: img.data, mimeType: img.mimeType } })
      }
      for (const vidUrl of call.videoUrls ?? []) {
        const vid = await readMediaInline(vidUrl)
        parts.push({ inlineData: { data: vid.data, mimeType: vid.mimeType } })
      }
      parts.push({ text: call.prompt })

      const headers = priorityHeaders()
      const res = await ai.models.generateContent({
        config: {
          ...(headers ? { httpOptions: { headers, timeout: call.timeoutMs ?? 120_000 } } : call.timeoutMs ? { httpOptions: { timeout: call.timeoutMs } } : {}),
          maxOutputTokens: call.maxTokens ?? 4096,
          systemInstruction: call.system,
          temperature: call.temperature ?? 0.7,
          ...(useSearch ? { tools: [{ googleSearch: {} }] } : {}),
        },
        contents: [{ parts, role: 'user' }],
        model,
      })

      const text = res.text ?? ''
      const inTok = res.usageMetadata?.promptTokenCount ?? 0
      const outTok =
        (res.usageMetadata?.candidatesTokenCount ?? 0) +
        (res.usageMetadata?.thoughtsTokenCount ?? 0)
      const usd = (inTok * 0.5 + outTok * 3.0) / 1_000_000
      return { ms: Math.round(performance.now() - t0), text, usd }
    })

    settle?.({
      data: { output: out.text, usage: { cost: out.usd } },
      ms: out.ms,
    })
    return { model, ...out }
  } catch (err) {
    settle?.({
      error: err instanceof Error ? err.message : String(err),
      ms: Math.round(performance.now() - t0),
    })
    throw err
  }
}

function normalizeAspectRatio(
  spec: MediaSpec,
  params: MediaParams,
): '9:16' | '16:9' | '1:1' {
  if (params.aspectRatio === '16:9' || params.aspectRatio === '1:1') {
    return params.aspectRatio
  }
  if (params.aspectRatio === '9:16') return '9:16'
  const built = spec.build(params)
  if (built.aspect_ratio === '16:9') return '16:9'
  return '9:16'
}

async function extractVideoFrameLocal(
  videoSrc: string,
  which: 'first' | 'middle' | 'last',
): Promise<{ ms: number; url: string }> {
  const t0 = performance.now()
  let localVideo = videoSrc
  if (videoSrc.startsWith('file:')) {
    localVideo = fileURLToPath(videoSrc)
  } else if (/^https?:/i.test(videoSrc)) {
    const media = await readMediaInline(videoSrc)
    const saved = await saveGoogleMediaBytes(
      Buffer.from(media.data, 'base64'),
      media.mimeType,
      'srcvid',
    )
    localVideo = saved.filePath
  }

  const info = await probe(localVideo)
  const seekS =
    which === 'first'
      ? 0.05
      : which === 'last'
        ? Math.max(0, info.durationS - 0.15)
        : Math.max(0, info.durationS / 2)

  const dir = await mediaCacheDir()
  const outFile = join(dir, `frame-${randomUUID().slice(0, 8)}.png`)
  const res = await runCmd(
    [
      FFMPEG,
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      seekS.toFixed(2),
      '-i',
      localVideo,
      '-frames:v',
      '1',
      outFile,
    ],
    60_000,
  )
  if (res.code !== 0) {
    throw new Error(`extractFrame ffmpeg failed: ${tail(res.stderr, 5)}`)
  }
  return { ms: Math.round(performance.now() - t0), url: pathToFileURL(outFile).href }
}

function buildVideoMotionPrompt(params: MediaParams): {
  promptText: string
  seconds: number
} {
  if (params.shots?.length) {
    let cursor = 0
    const lines: string[] = []
    for (const s of params.shots) {
      const len = Math.max(1, Math.round(s.seconds))
      lines.push(`[${cursor}-${cursor + len}s] ${s.prompt}`)
      cursor += len
    }
    const clamped = Math.max(3, Math.min(15, cursor))
    return {
      promptText: `${lines.join('\n')}\nNo subtitles, no watermarks, no spoken dialogue.`,
      seconds: clamped,
    }
  }
  const clamped = Math.max(3, Math.min(15, Math.round(params.seconds ?? 5)))
  return {
    promptText:
      `In a single continuous unbroken shot: ${params.prompt}\n` +
      'Subtle natural ambient sound only. No spoken dialogue, no on-screen text, no watermarks.',
    seconds: clamped,
  }
}

export async function callGoogleMedia(
  spec: MediaSpec,
  params: MediaParams,
  opts: { abortSignal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ endpoint: string; estUsd: number; ms: number; url: string }> {
  if (spec.endpoint === 'fal-ai/ffmpeg-api/extract-frame') {
    if (!params.videoUrl) throw new Error('extractFrame requires videoUrl')
    const extracted = await extractVideoFrameLocal(
      params.videoUrl,
      params.frame ?? 'middle',
    )
    return {
      endpoint: 'local/ffmpeg-extract-frame',
      estUsd: 0,
      ms: extracted.ms,
      url: extracted.url,
    }
  }

  if (spec.kind === 'image') {
    const isDraft = spec.endpoint.includes('schnell')
    const model = isDraft ? GOOGLE_MODELS.draftImage : GOOGLE_MODELS.heroImage
    const endpointLabel = `google/${model}`
    const aspectRatio = normalizeAspectRatio(spec, params)
    const refUrls = [
      ...(params.imageUrl ? [params.imageUrl] : []),
      ...(params.imageUrls ?? []),
    ].slice(0, 6)

    const settle = startObservedCall(endpointLabel, {
      aspectRatio,
      prompt: params.prompt,
      refCount: refUrls.length,
    })

    const t0 = performance.now()
    try {
      const result = await googleLimit(
        async () => {
          opts.abortSignal?.throwIfAborted()
          const ai = await getGoogleClient()
          const parts: Array<Record<string, unknown>> = []
          for (const u of refUrls) {
            const refImg = await readMediaInline(u)
            parts.push({
              inlineData: { data: refImg.data, mimeType: refImg.mimeType },
            })
          }
          parts.push({ text: params.prompt })

          const res = await ai.models.generateContent({
            config: {
              ...(opts.timeoutMs ? { httpOptions: { timeout: opts.timeoutMs } } : {}),
              imageConfig: { aspectRatio },
              responseModalities: ['IMAGE'],
            },
            contents: [{ parts, role: 'user' }],
            model,
          })

          const inline = res.candidates?.[0]?.content?.parts?.find(
            (p) => p.inlineData?.data,
          )?.inlineData
          if (!inline?.data) {
            throw new Error(`${endpointLabel} returned no image bytes`)
          }
          const saved = await saveGoogleMediaBytes(
            Buffer.from(inline.data, 'base64'),
            inline.mimeType || 'image/png',
            'img',
          )
          const estUsd = isDraft ? 0.012 : 0.039
          return {
            estUsd,
            ms: Math.round(performance.now() - t0),
            url: saved.url,
          }
        },
        opts.timeoutMs ? { timeoutMs: opts.timeoutMs + 15_000 } : {},
      )

      settle?.({ data: { images: [{ url: result.url }] }, ms: result.ms })
      return { endpoint: endpointLabel, ...result }
    } catch (err) {
      settle?.({
        error: err instanceof Error ? err.message : String(err),
        ms: Math.round(performance.now() - t0),
      })
      throw err
    }
  }

  if (spec.kind === 'video') {
    const model = GOOGLE_MODELS.video
    const endpointLabel = `google/${model}`
    const aspectRatio = normalizeAspectRatio(spec, params) === '16:9' ? '16:9' : '9:16'
    const { promptText, seconds } = buildVideoMotionPrompt(params)
    const resolution = (process.env.GOOGLE_VIDEO_RESOLUTION || '720p') as
      | '360p'
      | '720p'
      | '1080p'
      | '4k'

    const settle = startObservedCall(endpointLabel, {
      aspectRatio,
      duration: `${seconds}s`,
      hasStartFrame: Boolean(params.imageUrl),
      prompt: promptText,
      resolution,
    })

    const t0 = performance.now()
    try {
      const result = await googleLimit(
        async () => {
          opts.abortSignal?.throwIfAborted()
          const ai = await getGoogleClient()
          let input: unknown = promptText
          if (params.imageUrl) {
            const startImg = await readMediaInline(params.imageUrl)
            input = [
              {
                data: startImg.data,
                mime_type: startImg.mimeType,
                type: 'image',
              },
              {
                text: `Use this image as the starting frame. ${promptText}`,
                type: 'text',
              },
            ]
          }

          const interaction = await ai.interactions.create({
            input: input as any,
            model,
            response_format: {
              aspect_ratio: aspectRatio,
              delivery: 'inline',
              duration: `${seconds}s`,
              resolution,
              type: 'video',
            },
          })

          let b64 = interaction.output_video?.data
          let mimeType = interaction.output_video?.mime_type || 'video/mp4'
          if (!b64 && Array.isArray(interaction.steps)) {
            for (const step of interaction.steps as any[]) {
              for (const item of step?.content ?? []) {
                if (item?.type === 'video' && item?.data) {
                  b64 = item.data
                  mimeType = item.mime_type || mimeType
                }
              }
            }
          }
          if (!b64) {
            throw new Error(`${endpointLabel} returned no inline video bytes`)
          }

          const saved = await saveGoogleMediaBytes(
            Buffer.from(b64, 'base64'),
            mimeType,
            'vid',
          )
          const estUsd = 0.08 * seconds
          return {
            estUsd,
            ms: Math.round(performance.now() - t0),
            url: saved.url,
          }
        },
        opts.timeoutMs ? { timeoutMs: opts.timeoutMs + 30_000 } : {},
      )

      settle?.({ data: { video: { url: result.url } }, ms: result.ms })
      return { endpoint: endpointLabel, ...result }
    } catch (err) {
      settle?.({
        error: err instanceof Error ? err.message : String(err),
        ms: Math.round(performance.now() - t0),
      })
      throw err
    }
  }

  throw new Error(`Unsupported media kind '${spec.kind}' on Google provider`)
}

function resolveGeminiVoice(voice?: string): string {
  if (voice && GEMINI_VOICES.has(voice)) return voice
  return process.env.GOOGLE_TTS_VOICE || 'Kore'
}

export async function callGoogleTts(
  text: string,
  destWavPath: string,
  voice?: string,
): Promise<{ ms: number; usd: number }> {
  const voiceName = resolveGeminiVoice(voice)
  const model = GOOGLE_MODELS.tts
  const endpointLabel = `google/${model}`
  const settle = startObservedCall(endpointLabel, { text, voice: voiceName })
  const t0 = performance.now()

  try {
    const out = await googleLimit(async () => {
      const ai = await getGoogleClient()
      const res = await ai.models.generateContent({
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName } },
          },
        },
        contents: text,
        model,
      })

      const inline = res.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData?.data,
      )?.inlineData
      if (!inline?.data) {
        throw new Error(`${endpointLabel} returned no audio bytes`)
      }
      const bytes = Buffer.from(inline.data, 'base64')
      await writeFile(destWavPath, bytes)
      const usd = (text.length / 1000) * 0.015
      return { ms: Math.round(performance.now() - t0), usd }
    })

    settle?.({ data: { audio: { url: destWavPath } }, ms: out.ms })
    return out
  } catch (err) {
    settle?.({
      error: err instanceof Error ? err.message : String(err),
      ms: Math.round(performance.now() - t0),
    })
    throw err
  }
}

export async function callGoogleTranscribe(
  audioPath: string,
): Promise<{ ms: number; text: string; usd: number }> {
  const model = GOOGLE_MODELS.stt
  const endpointLabel = `google/${model}`
  const settle = startObservedCall(endpointLabel, { audioPath })
  const t0 = performance.now()

  try {
    const out = await googleLimit(async () => {
      const ai = await getGoogleClient()
      const audio = await readMediaInline(audioPath)
      const res = await ai.models.generateContent({
        contents: [
          {
            parts: [
              { inlineData: { data: audio.data, mimeType: audio.mimeType } },
              {
                text: 'Transcribe the spoken words verbatim. Reply with the spoken words only, no extra commentary.',
              },
            ],
            role: 'user',
          },
        ],
        model,
      })
      const text = (res.text ?? '').trim()
      return { ms: Math.round(performance.now() - t0), text, usd: 0.002 }
    })

    settle?.({ data: { output: out.text }, ms: out.ms })
    return out
  } catch (err) {
    settle?.({
      error: err instanceof Error ? err.message : String(err),
      ms: Math.round(performance.now() - t0),
    })
    throw err
  }
}

async function getVertexBearerToken(): Promise<string> {
  if (!cachedAuth) {
    cachedAuth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    })
  }
  const token = await cachedAuth.getAccessToken()
  if (!token) {
    throw new Error('Failed to acquire Google Cloud ADC access token for Lyria.')
  }
  return token
}

export async function callGoogleMusic(
  prompt: string,
  destAudioPath: string,
): Promise<{ ms: number; usd: number }> {
  const endpointLabel = config.vertexAi
    ? `google/${GOOGLE_MODELS.musicVertex}`
    : `google/${GOOGLE_MODELS.musicGemini}`
  const settle = startObservedCall(endpointLabel, { prompt })
  const t0 = performance.now()

  try {
    const out = await googleLimit(async () => {
      if (config.vertexAi) {
        const project = await resolveGoogleProject()
        const loc = config.lyriaLocation
        const model = GOOGLE_MODELS.musicVertex
        const token = await getVertexBearerToken()
        const url =
          `https://${loc}-aiplatform.googleapis.com/v1/projects/${project}` +
          `/locations/${loc}/publishers/google/models/${model}:predict`

        const res = await fetch(url, {
          body: JSON.stringify({
            instances: [{ prompt }],
            parameters: { sample_count: 1 },
          }),
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          method: 'POST',
          signal: AbortSignal.timeout(120_000),
        })
        if (!res.ok) {
          const body = await res.text()
          throw new Error(`Vertex ${model} HTTP ${res.status}: ${body.slice(0, 300)}`)
        }
        const payload = (await res.json()) as {
          predictions?: Array<{ audioContent?: string; bytesBase64Encoded?: string }>
        }
        const pred = payload.predictions?.[0]
        const b64 = pred?.bytesBase64Encoded || pred?.audioContent
        if (!b64) throw new Error(`Vertex ${model} returned no audio bytes`)
        await writeFile(destAudioPath, Buffer.from(b64, 'base64'))
        return { ms: Math.round(performance.now() - t0), usd: 0.06 }
      }

      const ai = await getGoogleClient()
      const interaction = await ai.interactions.create({
        input: prompt,
        model: GOOGLE_MODELS.musicGemini,
      })
      let b64 = interaction.output_audio?.data
      if (!b64 && Array.isArray(interaction.steps)) {
        for (const step of interaction.steps as any[]) {
          for (const item of step?.content ?? []) {
            if (item?.type === 'audio' && item?.data) {
              b64 = item.data
            }
          }
        }
      }
      if (!b64) {
        throw new Error(`${GOOGLE_MODELS.musicGemini} returned no audio bytes`)
      }
      await writeFile(destAudioPath, Buffer.from(b64, 'base64'))
      return { ms: Math.round(performance.now() - t0), usd: 0.08 }
    })

    settle?.({ data: { audio: { url: destAudioPath } }, ms: out.ms })
    return out
  } catch (err) {
    settle?.({
      error: err instanceof Error ? err.message : String(err),
      ms: Math.round(performance.now() - t0),
    })
    throw err
  }
}
