import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { type BrandKit, buildBrandKit } from '../src/brand/kit.ts'
import { prepareImage, readHeaderSize } from '../src/brand/prepare.ts'
import { scrapePage } from '../src/brand/scrape.ts'
import { config, defaultOptions, sanitiseOptions } from '../src/config.ts'
import { gatherBrand, hasProductRefs } from '../src/harness/brand.ts'
import { productMismatch } from '../src/harness/critic.ts'
import { runHarness } from '../src/harness/loop.ts'
import { ROLES } from '../src/models.ts'
import { criticPrompt, directorPrompt, heroRefPrompt, storyboardPrompt } from '../src/prompts.ts'
import { type CallRecord, Run } from '../src/trace.ts'

// The brand kit wired into the run: real product photos reach the hero render and the critic.
// Everything here runs in mock mode with no ffmpeg assumed (BRAND_NO_FFMPEG=1 forces the header-only path).

const withEnv = async (vars: Record<string, string>, fn: () => Promise<void>) => {
  Object.assign(process.env, vars)
  try {
    await fn()
  } finally {
    for (const k of Object.keys(vars)) delete process.env[k]
  }
}
const small = { ...defaultOptions, concepts: 2, finalists: 1, maxIters: 1 }

const REFS = ['https://refs.test/product-front.png', 'https://refs.test/product-side.png']
const kit = (over: Partial<BrandKit> = {}): BrandKit => ({
  name: 'Pocket Sampler',
  url: 'https://brand.test/',
  description: 'A portable sampler.',
  productDescription: 'A grey calculator-sized sampler with a 4x3 grid of square pads and an orange knob.',
  isPhysical: true,
  productRefs: REFS,
  lifestyleRefs: [],
  palette: ['#d9d9d9', '#ff5a00'],
  tone: 'dry and playful',
  mustNotInvent: ['pad layout', 'wordmark'],
  notes: [],
  ...over,
})
const calls = (run: Run, task: string) => run.calls.filter((c) => c.task === task)
const images = (c: CallRecord) => (c.inputs as { image_urls?: string[] }).image_urls ?? []
const heroes = (run: Run) => run.state.renders.filter((r) => /-final(-t\d+)?$/.test(r.id))

// ---- image fixtures, made in code so no ffmpeg is needed
const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])
function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  // Noise, so the file is well over the kit's 15 KB minimum.
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let i = 0; i < raw.length; i++) raw[i] = i % (width * 3 + 1) === 0 ? 0 : (i * 2654435761) >>> 24
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    return Buffer.concat([u32(data.length), body, u32(Bun.hash.crc32(body))])
  }
  const ihdr = Buffer.concat([u32(width), u32(height), Buffer.from([8, 2, 0, 0, 0])])
  const file = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  return new Uint8Array(file)
}
const jpegHeader = (width: number, height: number) =>
  new Uint8Array([
    ...[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00],
    ...[0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01],
  ])
function webpVp8x(width: number, height: number) {
  const b = new Uint8Array(30)
  b.set(Buffer.from('RIFF'), 0)
  b.set(Buffer.from('WEBPVP8X'), 8)
  const w = width - 1
  const h = height - 1
  b.set([w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255], 24)
  return b
}

describe('reading image sizes without ffprobe', () => {
  test('PNG, JPEG and WebP headers give the real width and height', () => {
    expect(readHeaderSize(png(640, 480))).toEqual({ width: 640, height: 480, kind: 'png' })
    expect(readHeaderSize(jpegHeader(1200, 900))).toEqual({ width: 1200, height: 900, kind: 'jpeg' })
    expect(readHeaderSize(webpVp8x(1080, 1350))).toEqual({ width: 1080, height: 1350, kind: 'webp' })
  })
  test('anything else is unreadable rather than guessed', () => {
    expect(readHeaderSize(new Uint8Array([0, 0, 1, 0, 1, 2, 3]))).toBeUndefined()
    expect(readHeaderSize(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined()
    expect(readHeaderSize(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeUndefined()
  })
  test('without ffmpeg a usable image is kept as it is, and a small or huge one is refused', () =>
    withEnv({ BRAND_NO_FFMPEG: '1' }, async () => {
      const ok = await prepareImage(png(500, 420), 'image/png')
      expect(ok).toMatchObject({ ok: true, type: 'image/png', width: 500, height: 420 })
      expect(await prepareImage(png(200, 200), 'image/png')).toMatchObject({ ok: false, reason: 'too small (200x200)' })
      const huge = new Uint8Array(4 * 1024 * 1024 + 1)
      huge.set(png(600, 600).subarray(0, 40))
      expect(await prepareImage(huge, 'image/png')).toMatchObject({ ok: false, reason: 'too large to send without ffmpeg' })
      expect(await prepareImage(new Uint8Array(new TextEncoder().encode('not an image at all')), 'image/avif')).toMatchObject({ ok: false })
    }))
})

describe('brand stage', () => {
  let server: ReturnType<typeof Bun.serve>
  let base = ''
  beforeAll(() => {
    const photo = png(480, 480)
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/') {
          return new Response(
            `<html><head><title>Pocket Sampler</title><meta property="og:image" content="/img/hero.png"></head>
             <body><img src="/img/front.png" width="480" height="480" alt="Pocket Sampler front"><img src="/img/side.png" width="480" height="480" alt="side"></body></html>`,
            { headers: { 'content-type': 'text/html' } },
          )
        }
        // A responsive page as React renders it: real sizes on <source srcSet>, a 128 px placeholder on the <img>.
        if (path === '/picture') {
          const set = (id: string) => [128, 512, 1024, 2048, 4096].map((w) => `/img/${id}_${w}.png ${w}w`).join(', ')
          return new Response(
            `<html><body><picture><source media="(max-width: 800px)" srcSet="${set('front')}"><source media="(min-width: 801px)" srcSet="${set('front')}">
             <img src="/img/front_128.png" width="4096" height="4096" alt="front"></picture>
             <picture><source type="image/avif" srcset="/img/side.avif 1024w"><img src="/img/side_128.png" alt="avif only"></picture>
             <img src="/img/plain.png" alt="plain"></body></html>`,
            { headers: { 'content-type': 'text/html' } },
          )
        }
        // Twenty vector icons before the only photo: they must not use up the kit's download slots.
        if (path === '/icons-first') {
          const icons = Array.from({ length: 20 }, (_, i) => `<img src="/svg/icon${i}.svg" alt="">`).join('')
          return new Response(`<html><body>${icons}<img src="/img/front.png" alt="front"></body></html>`, { headers: { 'content-type': 'text/html' } })
        }
        if (path.startsWith('/svg/')) return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } })
        if (path.startsWith('/img/')) return new Response(photo, { headers: { 'content-type': 'image/png' } })
        if (path === '/slow') return new Promise<Response>(() => {})
        // The page itself arrives late: by then gatherBrand has given up on the kit.
        if (path === '/late') {
          return Bun.sleep(400).then(() => new Response('<html><body><img src="/img/front.png" alt="front"></body></html>', { headers: { 'content-type': 'text/html' } }))
        }
        return new Response('nope', { status: 404 })
      },
    })
    base = `http://localhost:${server.port}`
  })
  afterAll(() => server?.stop(true))

  test('a brief with no URL skips the kit and says so', async () => {
    const run = new Run('Pocket Sampler\n\nA portable sampler.', small)
    expect(await gatherBrand(run)).toBeUndefined()
    expect(run.state.events.some((e) => e.message.includes('No URL in the brief'))).toBe(true)
    expect(run.calls).toHaveLength(0)
  })

  test('mock mode never fetches a real site', async () => {
    const run = new Run('# Pocket Sampler\n\nURL: https://example.com/\n\nA portable sampler.', small)
    expect(await gatherBrand(run)).toBeUndefined()
    expect(run.state.events.some((e) => e.message.includes('Mock mode: not fetching'))).toBe(true)
    expect(run.calls).toHaveLength(0)
  })

  test('scrapes the page, keeps real photos without ffmpeg, and records the step', () =>
    withEnv({ BRAND_NO_FFMPEG: '1' }, async () => {
      const run = new Run(`# Pocket Sampler\n\nURL: ${base}/\n\nA portable sampler.`, small)
      const brand = await gatherBrand(run)
      expect(hasProductRefs(brand)).toBe(true)
      expect(brand!.productRefs.length).toBeGreaterThan(0)
      expect(run.state.brand).toBe(brand!)
      expect(calls(run, 'brand.pick')).toHaveLength(1)
      const step = calls(run, 'brand.kit')[0]!
      expect((step.output as { productRefs: string[] }).productRefs).toEqual(brand!.productRefs)
      expect(run.state.events.some((e) => e.message.includes('ffmpeg not found'))).toBe(true)
    }))

  test('picture sources give the real photo, at a sensible size, not the 128 px placeholder', async () => {
    const facts = await scrapePage(`${base}/picture`)
    if (!facts.ok) throw new Error(facts.error)
    const byAlt = (alt: string) => facts.images.find((i) => i.alt === alt)
    expect(byAlt('front')).toMatchObject({ url: `${base}/img/front_2048.png`, width: 2048 })
    // An AVIF-only source is no use to the kit, so the img's own src stands.
    expect(byAlt('avif only')?.url).toBe(`${base}/img/side_128.png`)
    // A source's choice never leaks onto the next img outside its picture.
    expect(byAlt('plain')?.url).toBe(`${base}/img/plain.png`)
  })

  test('vector icons ahead of the photo do not crowd it out', () =>
    withEnv({ BRAND_NO_FFMPEG: '1' }, async () => {
      const brand = await buildBrandKit(`# Pocket Sampler\n\nURL: ${base}/icons-first\n\nA portable sampler.`)
      expect(brand.productRefs).toEqual([`${base}/img/front.png`])
    }))

  test('a site that fails is not fatal: the run carries on without photos', async () => {
    const run = new Run(`# Pocket Sampler\n\nURL: ${base}/missing\n\nA portable sampler.`, small)
    const brand = await gatherBrand(run)
    expect(hasProductRefs(brand)).toBe(false)
    expect(brand?.notes.join(' ')).toContain('HTTP 404')
    await runHarness(run, small)
    expect(run.state.status).toBe('done')
    expect(heroes(run)[0]!.endpoint).toBe(`mock:${ROLES.final.endpoint}`)
  })

  test('the whole run on a brief with a URL composes the hero from the scraped photos', () =>
    withEnv({ BRAND_NO_FFMPEG: '1' }, async () => {
      const run = new Run(`# Pocket Sampler\n\nURL: ${base}/\n\nA portable sampler.`, small)
      await runHarness(run, small)
      expect(run.state.status).toBe('done')
      const hero = calls(run, 'media.image').find((c) => c.ref?.endsWith('-final'))!
      expect(hero.model).toBe(ROLES.finalFromRefs.endpoint)
      expect(images(hero)).toEqual(run.state.brand!.productRefs)
      // traces.json lists the brand steps first, in the order they started.
      const t = JSON.parse(readFileSync(join(config.outputDir, '_mock', run.id, 'traces.json'), 'utf8'))
      const names: string[] = t.steps.map((s: { name: string }) => s.name)
      expect(names[0]).toMatch(/^brand\./)
      expect(names.findIndex((n) => n.startsWith('brand.pick'))).toBeGreaterThan(-1)
      expect(names.findIndex((n) => n.startsWith('brand.pick'))).toBeLessThan(names.findIndex((n) => n.startsWith('director.diverge')))
      expect(t.steps.find((s: { name: string }) => /^media\.image \(c\d+-final\)$/.test(s.name)).model).toBe('google/nano-banana-2.1/edit')
    }))

  test('a kit abandoned at the timeout stops writing to the run', () =>
    withEnv({ BRAND_NO_FFMPEG: '1', BRAND_TIMEOUT_MS: '100' }, async () => {
      const run = new Run(`# Pocket Sampler\n\nURL: ${base}/late\n\nA portable sampler.`, small)
      expect(await gatherBrand(run)).toBeUndefined()
      expect(run.state.events.some((e) => e.stage === 'error' && e.message.includes('timed out'))).toBe(true)
      // The failed step is in the trace, with its reason.
      expect((calls(run, 'brand.kit')[0]!.output as { error: string }).error).toMatch(/timed out/)
      const events = run.state.events.length
      // Let the abandoned kit finish its scrape and its pick.
      await Bun.sleep(1200)
      expect(run.state.events).toHaveLength(events)
      expect(calls(run, 'brand.pick')).toHaveLength(0)
      expect(run.state.brand).toBeUndefined()
      // And the run carries on to a finished result without the photos.
      await runHarness(run, { ...small, video: false })
      expect(run.state.status).toBe('done')
      expect(heroes(run)[0]!.endpoint).toBe(`mock:${ROLES.final.endpoint}`)
    }))

  test('brand: false leaves the site alone', async () => {
    const run = new Run(`# Pocket Sampler\n\nURL: ${base}/\n\nA portable sampler.`, { ...small, brand: false })
    await runHarness(run, { ...small, brand: false })
    expect(run.state.brand).toBeUndefined()
    expect(calls(run, 'brand.kit')).toHaveLength(0)
    expect(heroes(run)[0]!.endpoint).toBe(`mock:${ROLES.final.endpoint}`)
  })

  test('the brand option survives sanitising, and is on by default', () => {
    expect(defaultOptions.brand).toBe(true)
    expect(sanitiseOptions({ brand: false })).toEqual({ brand: false })
    expect(sanitiseOptions({ brand: 'no' as unknown as boolean })).toEqual({})
  })
})

describe('a run with real product photos (mock)', () => {
  test('the photos reach the director, the hero render, both critics and traces.json', async () => {
    const run = new Run('brief', small)
    run.state.brand = kit()
    await runHarness(run, small)
    expect(run.state.status).toBe('done')

    expect(calls(run, 'director.diverge')[0]!.prompt).toContain('THE REAL PRODUCT')
    expect(calls(run, 'director.diverge')[0]!.prompt).toContain('4x3 grid of square pads')

    const hero = calls(run, 'media.image').find((c) => c.ref?.endsWith('-final'))!
    expect(hero.model).toBe('google/nano-banana-2.1/edit')
    expect(images(hero)).toEqual(REFS)
    const heroInput = hero.inputs as { prompt: string; aspect_ratio: string }
    expect(heroInput.aspect_ratio).toBe('9:16')
    expect(heroInput.prompt).toContain('The 2 attached reference photos are real photos of the product')
    // The hero prompt never numbers its images: the critic's "Image 2" is this model's first input.
    expect(heroInput.prompt).not.toMatch(/\bImage \d/)
    expect(heroInput.prompt).toContain('never make up: pad layout; wordmark')

    const critics = calls(run, 'critic.critique')
    const finalCritic = critics.find((c) => c.ref?.endsWith('-final'))!
    expect(images(finalCritic)).toHaveLength(2)
    expect(images(finalCritic)[1]).toBe(REFS[0]!)
    expect(finalCritic.prompt).toContain('PRODUCT CHECK: Image 1 is the piece to critique')
    expect(finalCritic.prompt).toContain('Critique Image 1.')
    expect(finalCritic.prompt).toContain('"productMatches":true|false|null')

    const drafts = critics.filter((c) => /-v\d+$/.test(c.ref ?? ''))
    expect(drafts.length).toBeGreaterThan(0)
    for (const d of drafts) {
      expect(images(d)).toHaveLength(1)
      expect(d.prompt).toContain('drawn from a description')
      expect(d.prompt).not.toContain('PRODUCT CHECK')
    }

    const videoCritic = critics.find((c) => c.ref?.includes('video take'))!
    expect(images(videoCritic)).toHaveLength(4)
    expect(images(videoCritic)[3]).toBe(REFS[0]!)
    expect(videoCritic.prompt).toContain('Images 1 to 3 are the frames to critique')
    expect(calls(run, 'video.storyboard')[0]!.prompt).toContain('THE PRODUCT:')

    const t = JSON.parse(readFileSync(join(config.outputDir, '_mock', run.id, 'traces.json'), 'utf8'))
    expect(t.brand.productRefs).toEqual(REFS)
    // A finished run must not be recorded as still running.
    expect(t.status).toBe('done')
  })

  test('when the critic says the product is wrong, the hero is rendered once more with that note and the better one is kept', () =>
    withEnv({ MOCK_PRODUCT_FLAG: '-final$' }, async () => {
      const run = new Run('brief', { ...small, video: false })
      run.state.brand = kit()
      await runHarness(run, { ...small, video: false })
      const h = heroes(run)
      expect(h.map((r) => r.id.replace(/^c\d+/, ''))).toEqual(['-final', '-final-t2'])
      expect(productMismatch(h[0]!.critique!)).toContain('3x3 grid')
      const second = calls(run, 'media.image').find((c) => c.ref?.endsWith('-final-t2'))!
      expect((second.inputs as { prompt: string }).prompt).toContain('The last attempt (not attached) got the product wrong: The pads are drawn as a 3x3 grid')
      expect(run.state.final?.image?.id).toBe(h[1]!.id)
    }))

  test('a second attempt that scores worse does not replace the first', () =>
    // Mock scores by version: both drafts 7, hero 1 scores 7 (6 after its product flag), hero 2 scores 4.
    withEnv({ MOCK_PRODUCT_FLAG: '-final$', MOCK_SCORES: '7,7,4' }, async () => {
      const run = new Run('brief', { ...small, video: false })
      run.state.brand = kit()
      await runHarness(run, { ...small, video: false })
      const h = heroes(run)
      expect(h).toHaveLength(2)
      expect(run.state.final?.image?.id).toBe(h[0]!.id)
    }))

  test('a flag that is not about the product does not earn a second hero', () =>
    withEnv({ MOCK_TEXT_FLAG: '1' }, async () => {
      const run = new Run('brief', { ...small, video: false })
      run.state.brand = kit()
      await runHarness(run, { ...small, video: false })
      expect(heroes(run)).toHaveLength(1)
      expect(heroes(run)[0]!.critique!.slop.length).toBeGreaterThan(0)
    }))

  test('a product that matches is not rendered twice', async () => {
    const run = new Run('brief', { ...small, video: false })
    run.state.brand = kit()
    await runHarness(run, { ...small, video: false })
    expect(heroes(run)).toHaveLength(1)
  })

  test('if the reference model is down, the hero is drawn from the description and the run still finishes', () =>
    withEnv({ MOCK_FAIL: '^media:google/nano-banana-2' }, async () => {
      const run = new Run('brief', { ...small, video: false })
      run.state.brand = kit()
      await runHarness(run, { ...small, video: false })
      expect(run.state.status).toBe('done')
      expect(heroes(run)).toHaveLength(1)
      expect(run.state.final?.image?.endpoint).toBe(`mock:${ROLES.final.endpoint}`)
      expect(run.state.events.some((e) => e.stage === 'error' && e.message.includes('drawing the product from the description'))).toBe(true)
      // A hero drawn from words cannot match the photo, so it is not checked against it.
      const fallback = calls(run, 'critic.critique').find((c) => c.ref?.endsWith('-final'))!
      expect(images(fallback)).toHaveLength(1)
      expect(fallback.prompt).not.toContain('PRODUCT CHECK')
    }))

  test('a second attempt that fixes the product wins a tie on score', () =>
    // Hero 1 scores 7 with the product flag (6 after slop); hero 2 scores 6 clean. Equal, and the product is now right.
    withEnv({ MOCK_PRODUCT_FLAG: '-final$', MOCK_SCORES: '7,7,6' }, async () => {
      const run = new Run('brief', { ...small, video: false })
      run.state.brand = kit()
      await runHarness(run, { ...small, video: false })
      const h = heroes(run)
      expect(h).toHaveLength(2)
      expect(run.state.final?.image?.id).toBe(h[1]!.id)
      expect(run.state.events.some((e) => e.message.includes('the product now matches'))).toBe(true)
    }))

  test('a mismatch reported only in the productMatches field still costs a flag and earns the second attempt', () =>
    withEnv({ MOCK_PRODUCT_FIELD: '-final$' }, async () => {
      const run = new Run('brief', { ...small, video: false })
      run.state.brand = kit()
      await runHarness(run, { ...small, video: false })
      const h = heroes(run)
      expect(h).toHaveLength(2)
      expect(h[0]!.critique!.slop.map((s) => s.flag)).toContain('Product does not match the real product')
      const second = calls(run, 'media.image').find((c) => c.ref?.endsWith('-final-t2'))!
      expect((second.inputs as { prompt: string }).prompt).toContain('the render shows a round dial; the real product has a square pad grid')
    }))

  test('if the kept hero still has the wrong product, the video is not compared with the photo', () =>
    withEnv({ MOCK_PRODUCT_FLAG: '-final' }, async () => {
      const run = new Run('brief', { ...small, videoTakes: 1 })
      run.state.brand = kit()
      await runHarness(run, { ...small, videoTakes: 1 })
      expect(heroes(run)).toHaveLength(2)
      const videoCritic = calls(run, 'critic.critique').find((c) => c.ref?.includes('video take'))!
      expect(images(videoCritic)).toHaveLength(3)
      expect(videoCritic.prompt).not.toContain('PRODUCT CHECK')
      // The storyboard is still told what the product is.
      expect(calls(run, 'video.storyboard')[0]!.prompt).toContain('THE PRODUCT:')
    }))

  test('if the critic cannot load the real photo, the piece is critiqued without it rather than not at all', () =>
    withEnv({ MOCK_FAIL_COMPARE: '1' }, async () => {
      const run = new Run('brief', { ...small, videoTakes: 1 })
      run.state.brand = kit()
      await runHarness(run, { ...small, videoTakes: 1 })
      expect(run.state.status).toBe('done')
      expect(run.state.final?.image?.critique).toBeDefined()
      expect(heroes(run)).toHaveLength(1)
      expect(run.state.events.some((e) => e.stage === 'error' && e.message.includes('Product check failed'))).toBe(true)
    }))

  test('software is not composed from screenshots, but the director still learns what it is', async () => {
    const run = new Run('brief', { ...small, video: false })
    run.state.brand = kit({ isPhysical: false })
    await runHarness(run, { ...small, video: false })
    expect(heroes(run)[0]!.endpoint).toBe(`mock:${ROLES.final.endpoint}`)
    expect(calls(run, 'director.diverge')[0]!.prompt).toContain('THE REAL PRODUCT')
    expect(calls(run, 'director.diverge')[0]!.prompt).not.toContain('composed from real photos')
    // No photo to copy from, so the director is told not to lean on the product being readable.
    expect(calls(run, 'director.diverge')[0]!.prompt).toContain('do not make the idea depend on its screen, label or wordmark')
    expect(calls(run, 'director.diverge')[0]!.prompt).not.toContain('give it enough of the frame')
    expect(run.state.events.some((e) => e.message.includes('found but not used'))).toBe(true)
    for (const c of calls(run, 'critic.critique')) expect(images(c)).toHaveLength(1)
  })
})

describe('prompts', () => {
  test('a run without a kit never mentions the product check or the copied-in product', async () => {
    const run = new Run('brief', { ...small, videoTakes: 1 })
    await runHarness(run, { ...small, videoTakes: 1 })
    const prompts = run.calls.map((c) => c.prompt ?? '').join('\n')
    for (const phrase of ['PRODUCT CHECK', 'drawn from a description', 'THE REAL PRODUCT', 'THE PRODUCT:', 'productMatches']) expect(prompts).not.toContain(phrase)
    for (const c of calls(run, 'critic.critique')) expect(images(c).length).toBe(c.ref?.includes('video take') ? 3 : 1)
  })

  test('without a kit every prompt is exactly what it was before', () => {
    expect(directorPrompt('b', 3, true)).not.toContain('REAL PRODUCT')
    expect(criticPrompt('b', { title: 't', hook: 'h', idea: 'i', moment: 'm', axis: 'a', medium: 'image', visualPrompt: 'v', whyItWorks: 'w', id: 'c1', status: 'pending' }, 1, 'final')).toContain('Critique the attached image.')
  })
  test('a kit that never saw the page (description copied from the brief) adds nothing', () => {
    const blind = kit({ productDescription: 'A portable sampler.', productRefs: [] })
    expect(directorPrompt('b', 3, true, blind)).not.toContain('REAL PRODUCT')
    expect(storyboardPrompt('b', { title: 't', hook: 'h', idea: 'i', moment: 'm', axis: 'a', medium: 'video', visualPrompt: 'v', whyItWorks: 'w', id: 'c1', status: 'pending' }, 8, undefined, undefined, blind)).not.toContain('THE PRODUCT')
  })
  test('the critic is understood however it words a product mismatch', () => {
    const c = (flag: string, extra: Record<string, unknown> = {}) => ({ score: 6, slop: flag ? [{ flag, evidence: 'pads differ' }] : [], strengths: [], fixes: [], verdict: 'revise' as const, ...extra })
    for (const flag of ['Product does not match the real product', "Product doesn't match the real product", 'Product mismatch: pad grid differs', 'Product differs from the real product', 'Product is not recognisably the same as the real one']) {
      expect(productMismatch(c(flag))).toBe('pads differ')
    }
    expect(productMismatch(c('Stock-photo composition'))).toBeUndefined()
    expect(productMismatch(c('Generic product shot'))).toBeUndefined()
    expect(productMismatch(c('', { productMatches: false, productDiff: 'wrong knob colour' }))).toBe('wrong knob colour')
    // An explicit "it matches" wins over a stray flag.
    expect(productMismatch(c('Product differs from the real product', { productMatches: true }))).toBeUndefined()
  })

  test("the critic's image numbers are taken out of the note passed back to the hero render", () => {
    const p = heroRefPrompt('a scene', kit(), 2, 'Image 1 shows a 3x3 pad grid; Image 2 has 4x3')
    expect(p).toContain('got the product wrong: the last attempt shows a 3x3 pad grid; the real product has 4x3.')
    expect(p).not.toMatch(/\bImage \d/)
  })

  test('one reference photo is named in the singular', () => {
    const p = heroRefPrompt('a hand slides it across a bar', kit(), 1)
    expect(p).toContain('The attached reference photo is a real photo of the product')
    expect(p).toContain('a hand slides it across a bar')
    expect(p).not.toContain('last attempt')
  })
})
