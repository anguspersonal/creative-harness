import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { parseBrief } from '../src/brand/brief.ts'
import { buildBrandKit, pickSchema } from '../src/brand/kit.ts'
import { prepareImage, readHeaderSize } from '../src/brand/prepare.ts'
import { downloadImage } from '../src/brand/rehost.ts'
import { scrapePage } from '../src/brand/scrape.ts'
import { completeJson } from '../src/llm.ts'
import { type CallRecord, Run } from '../src/trace.ts'

// The brand kit against the things real sites do: entity-encoded image URLs,
// lazy loading, pages full of icons, small files, duplicates, untyped
// downloads and briefs with the link in the prose.
// Mock mode, no ffmpeg assumed: BRAND_NO_FFMPEG=1 forces the header-only path.

const SIPS = '/usr/bin/sips'
const hasSips = existsSync(SIPS)

// ---- image fixtures, made in code so no ffmpeg is needed

const u32 = (n: number) =>
  Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])

/**
 * A real PNG. The first `noisyRows` rows are random (about 3 x width bytes
 * each in the file) and the rest are flat, so the file size can be chosen.
 * Different seeds give different bytes.
 */
function png(
  width: number,
  height: number,
  seed = 1,
  noisyRows = 12,
): Uint8Array<ArrayBuffer> {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  let x = (seed * 2654435761) >>> 0 || 1
  for (let i = 0; i < stride * Math.min(noisyRows, height); i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    raw[i] = i % stride === 0 ? 0 : x & 255
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    return Buffer.concat([u32(data.length), body, u32(Bun.hash.crc32(body))])
  }
  const ihdr = Buffer.concat([
    u32(width),
    u32(height),
    Buffer.from([8, 2, 0, 0, 0]),
  ])
  const file = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return new Uint8Array(file)
}

const made = new Map<string, Uint8Array<ArrayBuffer>>()
function cached(
  key: string,
  make: () => Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const have = made.get(key)
  if (have) return have
  const fresh = make()
  made.set(key, fresh)
  return fresh
}

/** A number from any text, to seed a picture that is different per name. */
const seedOf = (text: string) => Number(Bun.hash.crc32(text)) || 1

// ---- fixture site

const DATA_GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='
const DATA_SVG =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' " +
  "viewBox='0 0 3 2'%3E%3C/svg%3E"

const imgs = (n: number, src: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => `<img src="${src(i)}">`).join('')

const pages: Record<string, (base: string) => string> = {
  '/entities': () => `<html><head><title>Entities</title>
<meta property="og:image"
  content="/next/image?url=%2Fog.png&#38;w=1200&#x26;q=75">
</head><body>
<img src="/next/image?url=%2Fhero.png&amp;w=1200&amp;q=75" alt="next">
<img alt="next set" srcset="/next/image?url=%2Fset.png&amp;w=640&amp;q=75 640w,
  /next/image?url=%2Fset.png&amp;w=1200&amp;q=75 1200w">
</body></html>`,

  '/lazy': (base) => `<html><head><title>Lazy</title></head><body>
<img src="${DATA_GIF}" data-src="/photo/1.png" alt="data uri src">
<img src="/tiny/placeholder.png" data-src="/photo/2.png" alt="placeholder">
<img srcset="${DATA_SVG}" alt="data uri srcset"
  data-srcset="/photo/3.png?w=400 400w, /photo/3.png?w=1200 1200w">
<img src="${DATA_SVG}" data-lazy-src="/photo/4.png" alt="lazy-src">
<img data-original="/photo/5.png" alt="original">
<img class="zoom" data-id="77" data-href="/products/can"
  data-zoom-image="/photo/6.png?v=3" alt="any data attribute">
<img data-src="${base.replace('http:', '')}/photo/7_{width}x.png"
  data-widths="[360,720]" alt="width template">
<img data-id="78" data-href="/products/can" alt="nothing usable">
<img src="${DATA_GIF}" alt="only a data uri">
</body></html>`,

  '/vectors': () => `<html><head><title>Vectors</title>
<link rel="icon" href="/vec/favicon.ico">
<link rel="icon" type="image/svg+xml" href="/vec/icon.svg">
<link rel="apple-touch-icon" href="/photo/touch.png" sizes="180x180">
</head><body>
${imgs(45, (i) => `/vec/nav${i}.svg`)}
<img src="/vec/sprite.SVG?v=2"><img src="/vec/old.ico#x">
${imgs(3, (i) => `/photo/${i + 1}.png`)}
</body></html>`,

  '/fifty': () =>
    `<html><body>${imgs(50, (i) => `/photo/${i + 1}.png`)}</body></html>`,

  '/srcsets': () => `<html><body>
<img alt="mixed" srcset="/a.png 400w, /b.png 1200w, /c.png 800w">
<img alt="all too wide" srcset="/d.png 3200w, /e.png 2400w">
<img alt="thumbs and one big" srcset="/f.png 320w, /g.png 480w, /h.png 2400w">
<img alt="thumbs only" srcset="/i.png 320w, /j.png 480w">
</body></html>`,

  '/light': () => `<html><head><title>Light</title>
<meta property="og:image" content="/light/1.png">
</head><body>
<img src="/tiny/1.png"><img src="/missing/gone.png">
</body></html>`,

  '/icons-then-photos': () => `<html><body>
${imgs(20, (i) => `/small/${i + 1}.png`)}
<img src="/photo/1.png"><img src="/photo/2.png">
</body></html>`,

  '/too-many': () => `<html><body>
${imgs(45, (i) => `/small/${i + 1}.png`)}<img src="/photo/1.png">
</body></html>`,

  '/dupes': () => `<html><head>
<meta property="og:image" content="/same/a.png">
<meta name="twitter:image" content="/same/a.png?width=1201">
</head><body>
<img src="/same/b.png"><img src="/photo/9.png">
</body></html>`,

  '/plenty': () =>
    `<html><body>${imgs(14, (i) => `/photo/${i + 1}.png`)}</body></html>`,

  '/untyped': () => `<html><body>
<img src="/octet/1.png"><img src="/octet/page.png"><img src="/s3/2.png">
<img src="/text/3.png">
</body></html>`,

  '/ref': () => '<html><body><img src="/photo/1.png"></body></html>',
}

const hits = new Map<string, number>()
const referers = new Map<string, string | null>()
let server: ReturnType<typeof Bun.serve>
let base = ''

const typed = (body: Uint8Array<ArrayBuffer> | string, type: string) =>
  new Response(body, { headers: { 'content-type': type } })

beforeAll(() => {
  process.env.BRAND_NO_FFMPEG = '1'
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      hits.set(path, (hits.get(path) ?? 0) + 1)
      referers.set(path, req.headers.get('referer'))
      const page = pages[path]
      if (page) return typed(page(base), 'text/html; charset=utf-8')
      if (path === '/go') return Response.redirect('/ref', 302)
      const [, kind, name = ''] = path.split('/')
      const seed = seedOf(name)
      switch (kind) {
        case 'photo':
          return typed(
            cached(path, () => png(480, 480, seed)),
            'image/png',
          )
        // Big enough in bytes, too small in pixels.
        case 'small':
          return typed(
            cached(path, () => png(100, 100, seed, 100)),
            'image/png',
          )
        // A real photo of about 6 KB.
        case 'light':
          return typed(
            cached(path, () => png(480, 480, seed, 4)),
            'image/png',
          )
        // Under 4 KB.
        case 'tiny':
          return typed(
            cached(path, () => png(480, 480, seed, 0)),
            'image/png',
          )
        // The same bytes whatever the name or query.
        case 'same':
          return typed(
            cached('same', () => png(480, 480, 777)),
            'image/png',
          )
        // As Next.js does: a query with "&amp;" left in it is a bad request.
        case 'next': {
          const ok =
            !req.url.includes('amp;') &&
            url.searchParams.has('w') &&
            url.searchParams.has('q')
          if (!ok) return new Response('bad request', { status: 400 })
          const of = seedOf(url.searchParams.get('url') ?? '')
          return typed(
            cached(`next-${of}`, () => png(480, 480, of)),
            'image/png',
          )
        }
        case 'octet': {
          const body =
            name === 'page.png'
              ? `<html><body>Access denied${' '.repeat(5000)}</body></html>`
              : cached(path, () => png(480, 480, seed))
          return typed(body, 'application/octet-stream')
        }
        case 's3':
          return typed(
            cached(path, () => png(480, 480, seed)),
            'binary/octet-stream',
          )
        case 'text':
          return typed(
            cached(path, () => png(480, 480, seed)),
            'text/plain',
          )
        case 'vec':
          return typed(
            '<svg xmlns="http://www.w3.org/2000/svg"/>',
            'image/svg+xml',
          )
        default:
          return new Response('nope', { status: 404 })
      }
    },
  })
  base = `http://localhost:${server.port}`
})

afterAll(() => {
  delete process.env.BRAND_NO_FFMPEG
  server?.stop(true)
})

const brief = (path: string) =>
  `# Fixture Co\n\nURL: ${base}${path}\n\nSells fixtures.`
const pathOf = (url: string) => {
  const u = new URL(url)
  return u.pathname + u.search
}
const shownTo = (run: Run): string[] => {
  const call = run.calls.find((c: CallRecord) => c.task === 'brand.pick')
  const urls = (call?.inputs as { image_urls?: string[] }).image_urls ?? []
  return urls.map(pathOf)
}
const briefData = (run: Run) =>
  run.state.events.find((e) => e.stage === 'brief')?.data as {
    rejected: { count: number; reasons: string[] }
    skipped: number
  }
const refs = (kit: Awaited<ReturnType<typeof buildBrandKit>>) =>
  [...kit.productRefs, ...kit.lifestyleRefs, kit.logoRef]
    .filter((u): u is string => Boolean(u))
    .map(pathOf)
const scrape = async (path: string) => {
  const facts = await scrapePage(`${base}${path}`)
  if (!facts.ok) throw new Error(facts.error)
  return facts
}

describe('scrapePage on real-world markup', () => {
  test('entities in attribute URLs are decoded (item 1)', async () => {
    const facts = await scrape('/entities')
    expect(facts.images.map((i) => `${i.source} ${pathOf(i.url)}`)).toEqual([
      'og /next/image?url=%2Fog.png&w=1200&q=75',
      'img /next/image?url=%2Fhero.png&w=1200&q=75',
      'img /next/image?url=%2Fset.png&w=1200&q=75',
    ])
  })

  test('the decoded URLs download, where the raw ones were a 400', async () => {
    const raw = `${base}/next/image?url=%2Fhero.png&amp;w=1200&amp;q=75`
    expect(await downloadImage(raw)).toMatchObject({
      error: 'HTTP 400',
      ok: false,
    })
    const kit = await buildBrandKit(brief('/entities'))
    expect(kit.productRefs.map(pathOf)).toEqual([
      '/next/image?url=%2Fog.png&w=1200&q=75',
      '/next/image?url=%2Fhero.png&w=1200&q=75',
      '/next/image?url=%2Fset.png&w=1200&q=75',
    ])
  })

  test('lazy-loaded images give their real URL (item 2)', async () => {
    const facts = await scrape('/lazy')
    const byAlt = Object.fromEntries(
      facts.images.map((i) => [i.alt, pathOf(i.url)]),
    )
    expect(byAlt).toEqual({
      'any data attribute': '/photo/6.png?v=3',
      'data uri src': '/photo/1.png',
      'data uri srcset': '/photo/3.png?w=1200',
      'lazy-src': '/photo/4.png',
      original: '/photo/5.png',
      placeholder: '/photo/2.png',
      'width template': '/photo/7_1200x.png',
    })
    for (const i of facts.images) expect(i.url.startsWith(base)).toBe(true)
  })

  test('vector art does not use up the candidate list (item 3)', async () => {
    const facts = await scrape('/vectors')
    expect(facts.images.map((i) => `${i.source} ${pathOf(i.url)}`)).toEqual([
      'img /photo/1.png',
      'img /photo/2.png',
      'img /photo/3.png',
      'icon /photo/touch.png',
    ])
  })

  test('the candidate list is capped at 30, and vector art does not count', async () => {
    const facts = await scrape('/fifty')
    expect(facts.images).toHaveLength(30)
    expect(pathOf(facts.images[29]!.url)).toBe('/photo/30.png')
  })

  test('srcset: wide enough first, then not too wide (item 4)', async () => {
    const facts = await scrape('/srcsets')
    const byAlt = Object.fromEntries(
      facts.images.map((i) => [i.alt, `${pathOf(i.url)} ${i.width}`]),
    )
    expect(byAlt).toEqual({
      'all too wide': '/e.png 2400',
      mixed: '/b.png 1200',
      'thumbs and one big': '/h.png 2400',
      'thumbs only': '/j.png 480',
    })
  })
})

describe('buildBrandKit on awkward pages', () => {
  test('a 6 KB photo is kept and a 404 is reported (item 5)', async () => {
    const run = new Run('t', {})
    const kit = await buildBrandKit(brief('/light'), run)
    const light = made.get('/light/1.png')!
    expect(light.length).toBeGreaterThan(4 * 1024)
    expect(light.length).toBeLessThan(15 * 1024)
    expect(kit.productRefs.map(pathOf)).toEqual(['/light/1.png'])
    const data = briefData(run)
    expect(data.rejected.reasons).toEqual(['download failed: HTTP 404'])
    // The file under 4 KB is still skipped without a reason.
    expect(data.skipped).toBe(1)
  })

  test('photos after 20 unusable images are found (item 6)', async () => {
    const run = new Run('t', {})
    const kit = await buildBrandKit(brief('/icons-then-photos'), run)
    expect(kit.productRefs.map(pathOf)).toEqual([
      '/photo/1.png',
      '/photo/2.png',
    ])
    const data = briefData(run)
    expect(data.rejected.count).toBe(20)
    expect(data.rejected.reasons[0]).toBe('too small (100x100)')
  })

  test('every listed candidate is tried, not just the first 16 (item 6)', async () => {
    hits.clear()
    const kit = await buildBrandKit(brief('/too-many'))
    const fetched = [...hits.keys()].filter((p) => p !== '/too-many')
    // The scraper lists at most 30; the kit used to stop after 16 of them.
    expect(fetched).toHaveLength(30)
    expect(fetched.every((p) => p.startsWith('/small/'))).toBe(true)
    expect(refs(kit)).toEqual([])
    expect(kit.notes.join(' ')).toContain('No usable image (4 KB or more')
  })

  test('one file under two query strings is sent once (item 6)', async () => {
    const run = new Run('t', {})
    const kit = await buildBrandKit(brief('/dupes'), run)
    // /same/a.png and /same/a.png?width=1201 are one picture. /same/b.png has
    // the same bytes at another path and is left alone.
    const sent = ['/same/a.png', '/same/b.png', '/photo/9.png']
    expect(shownTo(run)).toEqual(sent)
    expect(kit.productRefs.map(pathOf)).toEqual(sent)
    expect(briefData(run)).toMatchObject({
      rejected: { count: 0 },
      skipped: 1,
    })
  })

  test('the first 8 usable images are sent, in page order', async () => {
    const run = new Run('t', {})
    await buildBrandKit(brief('/plenty'), run)
    expect(shownTo(run)).toEqual(
      Array.from({ length: 8 }, (_, i) => `/photo/${i + 1}.png`),
    )
  })

  test('a failed pick is a note, never a throw (item 10)', async () => {
    process.env.MOCK_FAIL = '^brand\\.pick'
    try {
      const kit = await buildBrandKit(brief('/plenty'))
      expect(refs(kit)).toEqual([])
      expect(kit.notes.join(' ')).toContain('Reference pick failed')
      expect(kit.productDescription).toBe('Sells fixtures.')
    } finally {
      delete process.env.MOCK_FAIL
    }
  })
})

describe('pick indexes (item 9)', () => {
  const reply = (...indexes: number[]) => ({
    isPhysical: true,
    mustNotInvent: [],
    palette: [],
    picks: indexes.map((index) => ({ index, role: 'product', why: 'w' })),
    productDescription: 'p',
    tone: 't',
  })

  test('an index is an integer from 0 to the last image shown', () => {
    expect(pickSchema(3).safeParse(reply(0, 1, 2)).success).toBe(true)
    expect(pickSchema(3).safeParse(reply()).success).toBe(true)
    for (const bad of [3, -1, 1.5, 99]) {
      expect(pickSchema(3).safeParse(reply(0, bad)).success).toBe(false)
    }
    expect(pickSchema(1).safeParse(reply(0)).success).toBe(true)
    expect(pickSchema(1).safeParse(reply(1)).success).toBe(false)
  })

  test('an index past the end makes completeJson ask again', async () => {
    const run = new Run('t', {})
    const call = {
      imageUrls: ['a', 'b', 'c', 'd', 'e'],
      prompt: 'p',
      system: 's',
      task: 'brand.pick',
    }
    // The mock picks every image it is sent: indexes 0 to 4. Told that only
    // 3 were shown, indexes 3 and 4 are out of range.
    await expect(completeJson(call, pickSchema(3), run)).rejects.toThrow(
      /invalid JSON after 2 attempts/,
    )
    const asked = run.calls.filter((c) => c.task === 'brand.pick')
    expect(asked).toHaveLength(2)
    expect(asked[1]!.prompt).toContain('Your previous reply was invalid')
    expect(asked[1]!.prompt).toContain('index must be 0 to 2')

    const fine = await completeJson(call, pickSchema(5), run)
    expect(fine.picks.map((p) => p.index)).toEqual([0, 1, 2, 3, 4])
  })
})

describe('downloads (item 11)', () => {
  test('octet-stream is let through and the bytes decide', async () => {
    const got = await downloadImage(`${base}/octet/1.png`)
    expect(got).toMatchObject({ ok: true, type: 'application/octet-stream' })
    if (!got.ok) return
    expect(await prepareImage(got.bytes, got.type)).toMatchObject({
      height: 480,
      ok: true,
      type: 'image/png',
      width: 480,
    })
    expect(await downloadImage(`${base}/s3/2.png`)).toMatchObject({ ok: true })
  })

  test('a typed non-image is still refused', async () => {
    expect(await downloadImage(`${base}/text/3.png`)).toEqual({
      error: 'not an image (text/plain)',
      ok: false,
    })
    expect(await downloadImage(`${base}/lazy`)).toMatchObject({ ok: false })
  })

  test('the kit keeps untyped photos and rejects untyped junk', async () => {
    const run = new Run('t', {})
    const kit = await buildBrandKit(brief('/untyped'), run)
    expect(kit.productRefs.map(pathOf)).toEqual(['/octet/1.png', '/s3/2.png'])
    const { reasons } = briefData(run).rejected
    expect(reasons).toHaveLength(2)
    expect(reasons.some((r) => r.includes('not an image (text/plain)'))).toBe(
      true,
    )
    expect(reasons.some((r) => r.startsWith('unreadable'))).toBe(true)
  })

  test('a response with no content type at all is accepted', async () => {
    const body = png(480, 480, 5, 4)
    const raw = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(socket) {
          const head =
            `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n` +
            'Connection: close\r\n\r\n'
          socket.write(head)
          socket.write(body)
          socket.end()
        },
      },
    })
    try {
      const got = await downloadImage(`http://127.0.0.1:${raw.port}/x.png`)
      expect(got).toMatchObject({ ok: true, type: '' })
      if (!got.ok) return
      expect(got.bytes).toEqual(body)
      expect(await prepareImage(got.bytes, got.type)).toMatchObject({
        ok: true,
        type: 'image/png',
      })
    } finally {
      raw.stop(true)
    }
  })

  test('the referer is sent when given, and only then', async () => {
    await downloadImage(`${base}/photo/1.png`)
    expect(referers.get('/photo/1.png')).toBeNull()
    await downloadImage(`${base}/photo/1.png`, undefined, 'https://a.test/p')
    expect(referers.get('/photo/1.png')).toBe('https://a.test/p')
  })

  test('the kit sends the final page URL as the referer', async () => {
    referers.clear()
    const text = `# Fixture Co\n\nURL: ${base}/go\n\nSells fixtures.`
    const kit = await buildBrandKit(text)
    expect(kit.productRefs.map(pathOf)).toEqual(['/photo/1.png'])
    expect(referers.get('/photo/1.png')).toBe(`${base}/ref`)
  })
})

describe('parseBrief (item 13)', () => {
  const url = (text: string) => parseBrief(text).url

  test('a link anywhere in the text is used when there is no URL line', () => {
    expect(url('# Acme\n\nSells anvils. See https://acme.test/shop.')).toBe(
      'https://acme.test/shop',
    )
    expect(url('# Acme\n\n**URL:** https://acme.test\n\nAnvils.')).toBe(
      'https://acme.test/',
    )
    expect(url('# Acme\n\n- Website: http://acme.test/a?b=1\n\nAnvils.')).toBe(
      'http://acme.test/a?b=1',
    )
    expect(url('# Acme\n\nAnvils (https://acme.test/x), and more.')).toBe(
      'https://acme.test/x',
    )
    expect(url('# Acme\n\nhttps://acme.test/late\n\nAnvils.')).toBe(
      'https://acme.test/late',
    )
  })

  test('Markdown and angle-bracket links', () => {
    expect(url('# Acme\n\nURL: [site](https://acme.test/md)\n\nx')).toBe(
      'https://acme.test/md',
    )
    expect(url('# Acme\n\nURL: <https://acme.test/angle>\n\nx')).toBe(
      'https://acme.test/angle',
    )
  })

  test('trailing punctuation is not part of the URL', () => {
    expect(url('# Acme\nURL: https://acme.test/shop.\n\nx')).toBe(
      'https://acme.test/shop',
    )
    expect(url('# Acme\nURL: https://acme.test/shop),\n\nx')).toBe(
      'https://acme.test/shop',
    )
    expect(url('https://acme.test/first!\n\nAcme sells anvils.')).toBe(
      'https://acme.test/first',
    )
    expect(url('# Acme\nURL: www.acme.test;\n\nx')).toBe(
      'https://www.acme.test/',
    )
  })

  test('the URL line still wins over a link in the prose', () => {
    const text = '# Acme\nSee https://other.test.\nURL: https://acme.test\n'
    expect(url(text)).toBe('https://acme.test/')
  })

  test('the name and description are untouched by the fallback', () => {
    const got = parseBrief('# Acme\n\nSells anvils. See https://acme.test.')
    expect(got.name).toBe('Acme')
    expect(got.description).toBe('Sells anvils. See https://acme.test.')
  })

  test('no link at all is still no URL', () => {
    expect(url('# Acme\n\nRockets for everyone.')).toBeUndefined()
    expect(url('# A\nURL: not a url\n\nx')).toBeUndefined()
    expect(url('   ')).toBeUndefined()
  })
})

describe('prepareImage without ffmpeg (item 14)', () => {
  test('junk is rejected and nothing throws, sips or not', async () => {
    const junk = new Uint8Array(30_000).map((_, i) => (i * 31) % 251)
    expect(await prepareImage(junk, 'image/avif')).toEqual({
      ok: false,
      reason: 'unreadable without ffmpeg (not a JPEG, PNG or WebP)',
    })
    expect(await prepareImage(new Uint8Array(0), '')).toMatchObject({
      ok: false,
    })
    // A readable header on a broken file over 4 MB: sips cannot save it.
    const broken = new Uint8Array(4 * 1024 * 1024 + 1)
    broken.set(png(600, 600).subarray(0, 40))
    expect(await prepareImage(broken, 'image/png')).toEqual({
      ok: false,
      reason: 'too large to send without ffmpeg',
    })
  })

  test('a small PNG is rejected from its header alone', async () => {
    expect(await prepareImage(png(300, 300), 'image/png')).toEqual({
      ok: false,
      reason: 'too small (300x300)',
    })
  })

  describe.skipIf(!hasSips)('with sips (macOS)', () => {
    let dir = ''
    const gif = (width: number, height: number) => {
      const from = join(dir, `${width}x${height}.png`)
      const to = join(dir, `${width}x${height}.gif`)
      writeFileSync(from, png(width, height))
      const args = ['-s', 'format', 'gif', from, '--out', to]
      const done = Bun.spawnSync([SIPS, ...args])
      if (done.exitCode !== 0) throw new Error(done.stderr.toString())
      return new Uint8Array(readFileSync(to))
    }
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'brand-harden-'))
    })
    afterAll(() => rmSync(dir, { force: true, recursive: true }))

    test('a GIF becomes a JPEG of the same size', async () => {
      const bytes = gif(640, 480)
      expect(readHeaderSize(bytes)).toBeUndefined()
      const out = await prepareImage(bytes, 'image/gif')
      if (!out.ok) throw new Error(out.reason)
      expect(out.type).toBe('image/jpeg')
      expect([out.width, out.height]).toEqual([640, 480])
      expect(readHeaderSize(out.bytes)?.kind).toBe('jpeg')
    })

    test('a small GIF is rejected, not enlarged', async () => {
      expect(await prepareImage(gif(200, 150), 'image/gif')).toEqual({
        ok: false,
        reason: 'too small (200x150)',
      })
    })

    test('a PNG over 4 MB is converted instead of refused', async () => {
      const big = png(1400, 1100, 3, 1100)
      expect(big.length).toBeGreaterThan(4 * 1024 * 1024)
      const out = await prepareImage(big, 'image/png')
      if (!out.ok) throw new Error(out.reason)
      expect(out.type).toBe('image/jpeg')
      expect([out.width, out.height]).toEqual([1400, 1100])
      expect(out.bytes.length).toBeLessThan(4 * 1024 * 1024)
    })

    test('a picture longer than 2048 comes back at 2048', async () => {
      const out = await prepareImage(gif(2600, 1300), 'image/gif')
      if (!out.ok) throw new Error(out.reason)
      expect([out.width, out.height]).toEqual([2048, 1024])
    })
  })
})
