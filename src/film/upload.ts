import { fal } from '@fal-ai/client'
import { join } from 'node:path'

import { config } from '../config.ts'
import { download } from './download.ts'

const cache = new Map<string, string>()
let configured = false

export function isUrl(src: string): boolean {
  return /^(https?:|data:)/i.test(src)
}

export async function toUrl(src: string): Promise<string> {
  if (isUrl(src) || config.mock) return src
  const hit = cache.get(src)
  if (hit) return hit
  if (!configured) {
    if (!config.falKey) throw new Error('FAL_KEY is not set')
    fal.config({ credentials: config.falKey })
    configured = true
  }
  const url = await fal.storage.upload(Bun.file(src))
  cache.set(src, url)
  return url
}

export async function toLocal(src: string, dir: string): Promise<string> {
  if (!isUrl(src)) return src
  const name = new URL(src).pathname.split('/').pop() || 'media'
  const { path } = await download(src, join(dir, name))
  return path
}
