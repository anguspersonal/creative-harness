import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test'

import { parseBrief } from '../src/brand/brief.ts'
import { extractClaims, normaliseText, pageText } from '../src/brand/claims.ts'
import { deepScan } from '../src/brand/deep.ts'
import { buildBrandKit } from '../src/brand/kit.ts'
import { HostBudget } from '../src/brand/polite.ts'
import { Run } from '../src/trace.ts'

const PAGE_URL = 'https://example.test/about'
const PAGE_TEXT =
  'Our oat milk was voted Britain’s best oat milk in 2023. ' +
  'We are a certified B Corp. Founded in 1994 in Leeds.'

const BRIEF = parseBrief(
  '# Acme\n\nSince 2001 Acme has served 10,000 cafes across the UK.',
)

type Raw = Record<string, string>

const claim = (over: Raw = {}): Raw => ({
  kind: 'award',
  quote: "voted Britain's best oat milk in 2023",
  text: "Voted Britain's best oat milk",
  url: PAGE_URL,
  ...over,
})

function fixture(claims: Raw[]): void {
  process.env.MOCK_CLAIMS = JSON.stringify(claims)
}

const pages = [{ text: PAGE_TEXT, url: PAGE_URL }]

afterEach(() => {
  delete process.env.MOCK_CLAIMS
  delete process.env.MOCK_FAIL
})

describe('extractClaims', () => {
  describe('WHEN the quote is on the page', () => {
    test('keeps the claim with its url', async () => {
      // Business rule: a claim stands only if the page says it.
      fixture([claim()])
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toHaveLength(1)
      expect(out.claims[0]?.url).toBe(PAGE_URL)
      expect(out.claims[0]?.kind).toBe('award')
      expect(out.dropped).toBe(0)
    })
  })

  describe('WHEN the quote is not on the page', () => {
    test('drops the claim and counts it', async () => {
      fixture([claim({ quote: 'voted the best oat milk in Europe' })])
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toEqual([])
      expect(out.dropped).toBe(1)
    })
  })

  describe('WHEN the page has curly quotes and the quote straight ones', () => {
    test('still matches', async () => {
      fixture([claim()])
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toHaveLength(1)
    })

    test('matches the other way round too', async () => {
      fixture([claim({ quote: 'voted Britain’s best oat milk' })])
      const straight = [
        { text: "Voted Britain's  BEST oat\nmilk in 2023", url: PAGE_URL },
      ]
      const out = await extractClaims({ brief: BRIEF, pages: straight })
      expect(out.claims).toHaveLength(1)
    })
  })

  describe('WHEN the claim comes from the brief', () => {
    test('keeps it with url brief', async () => {
      fixture([
        claim({
          kind: 'heritage',
          quote: 'Since 2001 Acme has served',
          text: 'Serving cafes since 2001',
          url: 'brief',
        }),
      ])
      const out = await extractClaims({ brief: BRIEF, pages: [] })
      expect(out.claims.map((c) => c.url)).toEqual(['brief'])
    })
  })

  describe('WHEN the url is not a page the kit fetched', () => {
    test('drops the claim', async () => {
      fixture([claim({ url: 'https://elsewhere.test/page' })])
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toEqual([])
      expect(out.dropped).toBe(1)
    })
  })

  describe('WHEN the model returns 7 verifiable claims', () => {
    test('keeps 6', async () => {
      const quotes = [
        "voted Britain's best oat milk",
        'certified B Corp',
        'Founded in 1994',
        'in Leeds',
        'We are a certified',
        'oat milk was voted',
        'best oat milk in 2023',
      ]
      fixture(quotes.map((quote, i) => claim({ quote, text: `Claim ${i}` })))
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toHaveLength(6)
    })
  })

  describe('WHEN text runs to 9 words', () => {
    test('drops the claim', async () => {
      const nine = 'one two three four five six seven eight nine'
      fixture([claim({ text: nine })])
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toEqual([])
      expect(out.dropped).toBe(1)
    })

    test('keeps a text of exactly 8 words', async () => {
      const eight = 'one two three four five six seven eight'
      fixture([claim({ text: eight })])
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toHaveLength(1)
    })
  })

  describe('WITHOUT pages and with nothing citable in the brief', () => {
    test('gives no claims', async () => {
      fixture([claim()])
      const out = await extractClaims({ brief: BRIEF, pages: [] })
      expect(out.claims).toEqual([])
    })
  })

  describe('WHEN the LLM call throws', () => {
    test('gives no claims and records why', async () => {
      process.env.MOCK_FAIL = 'brand.claims'
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toEqual([])
      expect(out.error).toMatch(/mock failure/)
    })
  })

  describe('WITHOUT a fixture in mock mode', () => {
    test('gives no claims', async () => {
      const out = await extractClaims({ brief: BRIEF, pages })
      expect(out.claims).toEqual([])
    })
  })
})

describe('text helpers', () => {
  test('normaliseText folds case, space and curly quotes', () => {
    expect(normaliseText('  It’s  “A”\n\tTest ')).toBe(
      'it\'s "a" test',
    )
  })

  test('pageText drops scripts and tags and decodes entities', () => {
    const html =
      '<html><head><style>p{}</style><script>var a="x"</script></head>' +
      '<body><p>Tom &amp; Jerry&#39;s</p><p>Est.&nbsp;1994</p></body></html>'
    const text = normaliseText(pageText(html))
    expect(text).toBe("tom & jerry's est. 1994")
  })
})

describe('buildBrandKit claims', () => {
  let server: ReturnType<typeof Bun.serve>
  let base: string

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url)
        if (pathname !== '/home') return new Response('no', { status: 404 })
        const body =
          '<html><head><title>Acme</title></head><body>' +
          '<p>Founded in 1994 in Leeds.</p></body></html>'
        const headers = { 'content-type': 'text/html' }
        return new Response(body, { headers })
      },
    })
    base = `http://localhost:${server.port}`
  })

  afterAll(() => {
    server.stop(true)
  })

  test('a verified claim lands on the kit with the page url', async () => {
    fixture([
      claim({
        kind: 'heritage',
        quote: 'Founded in 1994 in Leeds.',
        text: 'Founded in Leeds, 1994',
        url: `${base}/home`,
      }),
      claim({ quote: 'invented award text' }),
    ])
    const run = new Run('c', {})
    const kit = await buildBrandKit(
      `# Acme\nURL: ${base}/home\n\nSells things.`,
      run,
    )
    expect(kit.claims).toHaveLength(1)
    expect(kit.claims?.[0]?.url).toBe(`${base}/home`)
    const event = run.state.events.find((e) => e.stage === 'brief')
    const data = event?.data as Record<string, any>
    expect(data.claims.kept).toBe(1)
    expect(data.claims.dropped).toBe(1)
  })

  test('a failing claims step never fails the kit', async () => {
    process.env.MOCK_FAIL = 'brand.claims'
    const kit = await buildBrandKit(`# Acme\nURL: ${base}/home\n\nSells.`)
    expect(kit.claims).toEqual([])
    expect(kit.name).toBe('Acme')
    expect(kit.notes.join(' ')).toMatch(/claims/i)
  })
})

describe('more pages for the claims step', () => {
  let server: ReturnType<typeof Bun.serve>
  let base: string
  const pagesByPath: Record<string, string> = {
    '/about': '<html><body><p>Founded in 1994 in Leeds.</p></body></html>',
    '/home-about':
      '<html><body><a href="/about">About us</a>' +
      '<p>Oat milk for cafes.</p></body></html>',
    '/home-gone':
      '<html><body><a href="/gone">Our story</a>' +
      '<p>Certified B Corp since 2021.</p></body></html>',
    '/home-shop': '<html><body><a href="/products/p1">Shop</a></body></html>',
    '/products/p1':
      '<html><body><p>Hand made in Leeds since 1994.</p></body></html>',
  }

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url)
        const body = pagesByPath[pathname]
        if (body === undefined) return new Response('no', { status: 404 })
        const headers = { 'content-type': 'text/html' }
        return new Response(body, { headers })
      },
    })
    base = `http://localhost:${server.port}`
  })

  afterAll(() => {
    server.stop(true)
  })

  const brief = (path: string) => `# Acme\nURL: ${base}${path}\n\nSells.`

  test('deepScan returns the text of the pages it fetched', async () => {
    const out = await deepScan(
      { html: pagesByPath['/home-shop']!, url: `${base}/home-shop` },
      { budget: new HostBudget(6) },
    )
    expect(out.pages).toHaveLength(1)
    expect(out.pages[0]?.url).toBe(`${base}/products/p1`)
    expect(out.pages[0]?.text).toContain('Hand made in Leeds since 1994.')
  })

  test('a claim from the about page keeps the about page url', async () => {
    // Business rule: a claim is backed by the page it came from.
    fixture([
      claim({
        kind: 'heritage',
        quote: 'Founded in 1994 in Leeds.',
        text: 'Founded in Leeds, 1994',
        url: `${base}/about`,
      }),
    ])
    const kit = await buildBrandKit(brief('/home-about'))
    expect(kit.claims?.map((c) => c.url)).toEqual([`${base}/about`])
  })

  test('a claim from a fetched product page is kept', async () => {
    fixture([
      claim({
        kind: 'heritage',
        quote: 'Hand made in Leeds since 1994.',
        text: 'Hand made in Leeds since 1994',
        url: `${base}/products/p1`,
      }),
    ])
    const kit = await buildBrandKit(brief('/home-shop'))
    expect(kit.claims?.map((c) => c.url)).toEqual([`${base}/products/p1`])
  })

  test('a failed about fetch leaves the home claims as they were', async () => {
    fixture([
      claim({
        kind: 'certification',
        quote: 'Certified B Corp since 2021.',
        text: 'Certified B Corp since 2021',
        url: `${base}/home-gone`,
      }),
    ])
    const kit = await buildBrandKit(brief('/home-gone'))
    expect(kit.claims?.map((c) => c.text)).toEqual([
      'Certified B Corp since 2021',
    ])
  })

  test('the step is skipped when under 15 s of budget remain', async () => {
    fixture([
      claim({ quote: 'Oat milk for cafes.', url: `${base}/home-about` }),
    ])
    const kit = await buildBrandKit(brief('/home-about'), undefined, {
      timeBudgetMs: 10_000,
    })
    expect(kit.claims).toEqual([])
    expect(kit.notes.join(' ')).toMatch(/under 15 s/)
  })
})
