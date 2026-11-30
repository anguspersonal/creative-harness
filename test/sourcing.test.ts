import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { deepScan, extraImages } from '../src/brand/deep.ts'
import { designRule } from '../src/brand/design.ts'
import { buildBrandKit } from '../src/brand/kit.ts'
import { findLogo } from '../src/brand/logo.ts'
import { HostBudget } from '../src/brand/polite.ts'
import { Run } from '../src/trace.ts'

const html = (body: string) =>
  new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })

const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40" ' +
  'class="site-logo" aria-label="Acme logo">' +
  '<rect x="5" y="5" width="60" height="30" fill="#e11d48"/></svg>'

const CART_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ' +
  'class="icon icon-cart" aria-label="Cart">' +
  '<path d="M3 3h18v10H3z" fill="#2563eb"/></svg>'

const withHeader = (inner: string) =>
  `<html><body><header>${inner}</header></body></html>`

const homeLink = (inner: string) => `<a href="/">${inner}</a>`

const PAGES: Record<string, string> = {
  '/deep-home': `<html><body>
<a href="/products/widget">Widget</a>
<a href="/about">About</a>
<a href="https://elsewhere.test/products/x">Other</a>
</body></html>`,
  '/empty': '<html><head><title>Empty</title></head><body></body></html>',
  '/inline': `<html><body>
<picture>
  <source srcset="/img/p1.png 400w, /img/p2.png 1200w, /img/p3.png 800w">
  <img src="/img/p0.png">
</picture>
<script id="__NEXT_DATA__" type="application/json">
{"props":{"a":"https:\\/\\/cdn.example.test\\/hero.jpg?w=900",
"b":"/img/json1.png","c":"/not-an-image.txt"}}
</script>
</body></html>`,
  '/linked': `<html><body><a href="/products/gizmo">Gizmo</a></body></html>`,
  '/products/gizmo': `<html><head>
<script type="application/ld+json">
{"@type":"Product","name":"Gizmo","image":["/img/g1.png","/img/g2.png"]}
</script></head><body></body></html>`,
  '/products/widget': `<html><head>
<script type="application/ld+json">
{"@type":"Product","name":"Widget","image":["/img/w1.png","/img/w2.png"]}
</script></head><body></body></html>`,
  '/shop-site': `<html><head>
<link href="https://cdn.shopify.com/s/files/theme.css" rel="stylesheet">
</head><body></body></html>`,
  '/site': `<html><head><title>Site Co</title>
<meta property="og:image" content="/img/s1.png"></head>
<body><img src="/img/s2.png" width="500" height="500"></body></html>`,
}

let picDir: string
let logoPng: Uint8Array<ArrayBuffer>
let bigPng: Uint8Array<ArrayBuffer>
let server: ReturnType<typeof Bun.serve>
let base: string
const hits = new Map<string, number>()

function ffmpeg(name: string, input: string, filter?: string): void {
  const file = join(picDir, name)
  const args = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y']
  args.push('-f', 'lavfi', '-i', input, '-frames:v', '1')
  if (filter) args.push('-vf', filter)
  args.push(file)
  const done = Bun.spawnSync(args)
  if (done.exitCode !== 0) throw new Error(done.stderr.toString())
}

function commonsReply(title: string) {
  return Response.json({
    query: {
      pages: {
        '1': {
          imageinfo: [
            {
              mime: 'image/svg+xml',
              thumburl: `${base}/logo-thumb.png`,
              url: `${base}/x.svg`,
            },
          ],
          title,
        },
      },
    },
  })
}

beforeAll(() => {
  picDir = mkdtempSync(join(tmpdir(), 'sourcing-test-'))
  ffmpeg('big.png', 'testsrc2=size=600x600:rate=1')
  bigPng = new Uint8Array(readFileSync(join(picDir, 'big.png')))
  ffmpeg(
    'logo.png',
    'color=c=0xe11d48:s=500x300,format=rgba',
    'pad=1024:512:100:100:color=black@0',
  )
  logoPng = new Uint8Array(readFileSync(join(picDir, 'logo.png')))

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url)
      hits.set(pathname, (hits.get(pathname) ?? 0) + 1)
      const png = { 'content-type': 'image/png' }
      if (pathname.startsWith('/img/')) {
        return new Response(bigPng, { headers: png })
      }
      if (pathname === '/logo-thumb.png') {
        return new Response(logoPng, { headers: png })
      }
      if (pathname === '/products.json') {
        return Response.json({
          products: [
            { images: [{ src: `${base}/img/m1.png` }], title: 'Mug' },
            { image: { src: `${base}/img/c1.png` }, title: 'Cap' },
          ],
        })
      }
      if (pathname === '/commons') {
        const query = new URL(req.url).searchParams.get('gsrsearch') ?? ''
        const other = query.includes('Other')
        return commonsReply(
          other ? 'File:Different brand logo.svg' : 'File:Acme logo.svg',
        )
      }
      if (pathname === '/empty-commons') return Response.json({})
      if (pathname === '/slow') {
        await Bun.sleep(1500)
        return html('<html></html>')
      }
      const page = PAGES[pathname]
      if (page !== undefined) return html(page)
      return new Response('nope', { status: 404 })
    },
  })
  base = `http://localhost:${server.port}`
})

afterAll(() => {
  server.stop(true)
  rmSync(picDir, { force: true, recursive: true })
})

afterEach(() => {
  hits.clear()
  delete process.env.MOCK_BRIEF_PRODUCT
})

const names = (list: { url: string }[]) =>
  list.map((c) => new URL(c.url).pathname)

describe('deep site mining', () => {
  describe('WHEN a page has picture sources and inline JSON', () => {
    test('finds the largest srcset entry and the JSON URLs', () => {
      // Business rule: product shots hide in markup the first pass skips.
      const found = extraImages(PAGES['/inline']!, `${base}/inline`)
      const urls = found.map((c) => c.url)
      expect(urls).toContain(`${base}/img/p2.png`)
      expect(urls).toContain('https://cdn.example.test/hero.jpg?w=900')
      expect(urls).toContain(`${base}/img/json1.png`)
      expect(urls.some((u) => u.endsWith('.txt'))).toBe(false)
    })
  })

  describe('WHEN a srcset URL carries HTML entities', () => {
    test('decodes them so the image can be fetched', () => {
      const tag = '<source srcset="/img/a.png?w=9&amp;s=ab 900w">'
      const found = extraImages(tag, base)
      expect(found[0]?.url).toBe(`${base}/img/a.png?w=9&s=ab`)
    })
  })

  describe('WHEN the home page links to a product page', () => {
    test('reads the JSON-LD images of that page, same host only', async () => {
      const out = await deepScan(
        { html: PAGES['/deep-home']!, url: `${base}/deep-home` },
        { budget: new HostBudget(6) },
      )
      expect(names(out.images)).toEqual(['/img/w1.png', '/img/w2.png'])
      expect(out.fetched).toBe(1)
    })
  })

  describe('WHEN the site is a Shopify shop', () => {
    test('reads products.json for image URLs', async () => {
      const out = await deepScan(
        { html: PAGES['/shop-site']!, url: `${base}/shop-site` },
        { budget: new HostBudget(6) },
      )
      expect(names(out.images)).toEqual(['/img/m1.png', '/img/c1.png'])
      expect(out.images.every((c) => c.source === 'shopify')).toBe(true)
    })
  })

  describe('WITHOUT a Shopify marker', () => {
    test('does not ask for products.json', async () => {
      await deepScan(
        { html: PAGES['/deep-home']!, url: `${base}/deep-home` },
        { budget: new HostBudget(6) },
      )
      expect(hits.get('/products.json')).toBeUndefined()
    })
  })

  describe('WHEN the per-host budget is spent', () => {
    test('fetches nothing more from that host', async () => {
      const budget = new HostBudget(1)
      budget.take(base)
      const out = await deepScan(
        { html: PAGES['/deep-home']!, url: `${base}/deep-home` },
        { budget },
      )
      expect(out.fetched).toBe(0)
      expect(hits.get('/products/widget')).toBeUndefined()
    })
  })
})

describe('the product ladder', () => {
  const brief = (path: string) =>
    `# Site Co\nURL: ${base}${path}\n\nSells gadgets.`

  describe('WHEN the first page gives a product', () => {
    test('stops there and records the rung', async () => {
      const run = new Run('r1', {})
      const kit = await buildBrandKit(brief('/site'), run)
      expect(kit.productSource).toBe('site')
      expect(kit.productRefs.length).toBeGreaterThan(0)
      expect(hits.get('/products.json')).toBeUndefined()
      expect(hits.get('/products/gizmo')).toBeUndefined()
      const event = run.state.events.find((e) => e.stage === 'brief')
      const data = event?.data as Record<string, any>
      expect(data.product.rung).toBe('site')
      expect(typeof data.rungMs.site).toBe('number')
    })
  })

  describe('WHEN only a linked product page has images', () => {
    test('moves to the deeper rung and records it', async () => {
      const kit = await buildBrandKit(brief('/linked'))
      expect(kit.productSource).toBe('site-deep')
      const paths = kit.productRefs.map((u) => new URL(u).pathname)
      expect(paths).toContain('/img/g1.png')
      expect(kit.sources?.some((s) => s.rung === 'site-deep')).toBe(true)
    })
  })

  describe('WHEN nothing yields a product for software', () => {
    test('records none and designs nothing', async () => {
      const kit = await buildBrandKit(
        `# Notes\nURL: ${base}/empty\n\nAn app for notes.`,
      )
      expect(kit.productSource).toBe('none')
      expect(kit.productRefs).toEqual([])
    })
  })
})

describe('the design rule', () => {
  const flags = (over: Partial<Parameters<typeof designRule>[0]> = {}) => ({
    isPhysical: true,
    namedProduct: null,
    wantsNewProduct: false,
    ...over,
  })

  test('a new product is designed even when photos were found', () => {
    expect(designRule(flags({ wantsNewProduct: true }), true)).toBe('design')
  })

  test('an unnamed product with nothing found is designed', () => {
    expect(designRule(flags(), false)).toBe('design')
  })

  test('a named real product with no photo is not designed', () => {
    const named = flags({ namedProduct: 'Air Max 90' })
    expect(designRule(named, false)).toBe('skip')
  })

  test('a found product that is not new is kept as it is', () => {
    expect(designRule(flags(), true)).toBe('skip')
  })

  test('software is never designed', () => {
    const soft = flags({ isPhysical: false, wantsNewProduct: true })
    expect(designRule(soft, false)).toBe('skip')
  })
})

describe('the design rung in mock mode', () => {
  test('a new physical product gets a placeholder design sheet', async () => {
    const kit = await buildBrandKit(
      '# Kestrel Cycles\n\nA new British maker is launching its first ' +
        'steel gravel bike.',
    )
    expect(kit.productSource).toBe('designed')
    expect(kit.productRefs).toHaveLength(1)
    expect(kit.productRefs[0]).toStartWith('data:image/svg+xml')
    expect(kit.notes.join(' ')).toMatch(/designed the product/i)
    expect(kit.logo?.source).toBe('typeset')
  })

  test('a named real product with no photo is left out of shot', async () => {
    process.env.MOCK_BRIEF_PRODUCT = 'Pegasus 41'
    const kit = await buildBrandKit(
      '# Kestrel Cycles\n\nMakers of a steel gravel bike.',
    )
    expect(kit.productSource).toBe('none')
    expect(kit.productRefs).toEqual([])
  })
})

describe('the design reserve', () => {
  test('a new product still gets its sheet when search runs long', async () => {
    // Business rule: the last 35 s of the budget belong to the design step.
    const started = performance.now()
    const kit = await buildBrandKit(
      `# Slow Cycles\nURL: ${base}/slow\n\nA new bike is launching.`,
      undefined,
      { timeBudgetMs: 35_600 },
    )
    expect(performance.now() - started).toBeLessThan(5_000)
    expect(kit.productSource).toBe('designed')
    expect(kit.notes.join(' ')).toMatch(/stopped early/i)
  })
})

describe('the brand mark ladder', () => {
  const find = (name: string, page?: string, commons = 'empty-commons') =>
    findLogo({
      budget: new HostBudget(6),
      commonsApi: `${base}/${commons}`,
      name,
      outDir: mkdtempSync(join(picDir, 'out-')),
      ...(page ? { html: page, url: `${base}/home` } : {}),
    })

  const header = (path: string) => {
    const bytes = readFileSync(path)
    const view = new DataView(bytes.buffer, bytes.byteOffset)
    return {
      colourType: bytes[25],
      width: view.getUint32(16),
    }
  }

  describe('WHEN the header holds an inline SVG named logo', () => {
    test('rasterises a transparent PNG 1024 px wide', async () => {
      const out = await find('Acme', withHeader(homeLink(LOGO_SVG)))
      expect(out.logo.source).toBe('site')
      expect(out.logo.mono).toBe(true)
      expect(out.logo.hex).toBe('#e11d48')
      const file = out.logo.path!
      expect(existsSync(file)).toBe(true)
      expect(header(file).width).toBe(1024)
      expect(header(file).colourType).toBe(6)
    })
  })

  describe('WHEN an unnamed SVG is all a home link holds', () => {
    test('takes it as the logo', async () => {
      const bare = LOGO_SVG.replace(' aria-label="Acme logo"', '')
        .replace('class="site-logo"', '')
      const out = await find('Zzyzx Flurb', withHeader(homeLink(bare)))
      expect(out.logo.source).toBe('site')
      expect(out.logo.hex).toBe('#e11d48')
    })
  })

  describe('WHEN the header holds a cart icon before the logo', () => {
    test('skips the cart and takes the logo', async () => {
      const page = withHeader(CART_SVG + homeLink(LOGO_SVG))
      const out = await find('Acme', page)
      expect(out.logo.source).toBe('site')
      expect(out.logo.hex).toBe('#e11d48')
    })
  })

  describe('WHEN the header holds only a cart icon', () => {
    test('does not take it as the logo', async () => {
      const out = await find('Zzyzx Flurb', withHeader(CART_SVG))
      expect(out.logo.source).toBe('typeset')
      expect(out.logo.path).toBeUndefined()
    })
  })

  describe('WHEN the page has no logo', () => {
    test('a known brand falls back to simple-icons', async () => {
      const out = await find('Nike', withHeader(''))
      expect(out.logo.source).toBe('simple-icons')
      expect(out.logo.hex).toBe('#111111')
      expect(header(out.logo.path!).width).toBe(1024)
    })

    test('an unknown brand falls back to typeset', async () => {
      const out = await find('Zzyzx Flurb', withHeader(''))
      expect(out.logo.source).toBe('typeset')
      expect(out.logo.path).toBeUndefined()
    })
  })

  describe('WHEN simple-icons and the site have nothing', () => {
    test('Commons gives the mark when the title names the brand', async () => {
      const out = await find('Acme', undefined, 'commons')
      expect(out.logo.source).toBe('commons')
      expect(out.logo.mono).toBe(true)
    })

    test('Commons is ignored when the title names another brand', async () => {
      const out = await find('Other Thing', undefined, 'commons')
      expect(out.logo.source).toBe('typeset')
    })
  })
})

describe('the kit time budget', () => {
  test('returns the partial kit when the budget runs out', async () => {
    const started = performance.now()
    const kit = await buildBrandKit(
      `# Slow Co\nURL: ${base}/slow\n\nSells things.`,
      undefined,
      { timeBudgetMs: 300 },
    )
    expect(performance.now() - started).toBeLessThan(1200)
    expect(kit.name).toBe('Slow Co')
    expect(kit.notes.join(' ')).toMatch(/time budget/i)
  })
})
