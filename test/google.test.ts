import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { config } from '../src/config.ts'
import { download } from '../src/film/download.ts'
import { isUrl, toLocal, toUrl } from '../src/film/upload.ts'
import { readMediaInline, saveGoogleMediaBytes } from '../src/google.ts'

describe('google provider media helpers', () => {
  test('defaults to google provider when no FAL_KEY is set', () => {
    expect(config.provider).toBe('google')
  })

  test('saves bytes to file:// URL, reads inline base64, and downloads via copy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'google-test-'))
    try {
      const sample = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
      const saved = await saveGoogleMediaBytes(sample, 'image/png', 'unit')
      expect(saved.url.startsWith('file://')).toBe(true)
      expect(isUrl(saved.url)).toBe(true)

      const inline = await readMediaInline(saved.url)
      expect(inline.mimeType).toBe('image/png')
      expect(Buffer.from(inline.data, 'base64')).toEqual(Buffer.from(sample))

      const dest = join(dir, 'copied.png')
      const dl = await download(saved.url, dest)
      expect(dl.bytes).toBe(sample.length)
      expect(new Uint8Array(await readFile(dest))).toEqual(sample)

      const localResolved = await toLocal(saved.url, dir)
      expect(localResolved).toBe(saved.filePath)

      const asUrl = await toUrl(dest)
      expect(isUrl(asUrl) || asUrl === dest).toBe(true)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  })

  test('downloads data URIs directly without network fetch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'google-data-'))
    try {
      const payload = Buffer.from('hello-omni', 'utf8').toString('base64')
      const dest = join(dir, 'hello.bin')
      const dl = await download(`data:application/octet-stream;base64,${payload}`, dest)
      expect(dl.bytes).toBe(10)
      expect(await readFile(dest, 'utf8')).toBe('hello-omni')
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  })
})
