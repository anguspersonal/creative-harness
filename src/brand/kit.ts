import { resolve as resolvePath } from 'node:path'
import { z } from 'zod'
import { config } from '../config.ts'
import { completeJson } from '../llm.ts'
import type { Run } from '../trace.ts'
import { type Brief, parseBrief } from './brief.ts'
import { deepScan, fetchAboutPage } from './deep.ts'
import {
  type BriefFlags,
  designProduct,
  designRule,
  readBrief,
  writeDesign,
} from './design.ts'
import {
  type ClaimPage,
  type ClaimsOut,
  extractClaims,
  pageText,
} from './claims.ts'
import { type Logo, findLogo } from './logo.ts'
import { HostBudget, aliases } from './polite.ts'
import { MIN_SHORT_SIDE, type Prepared, prepareImage } from './prepare.ts'
import { downloadImage, uploadBytes } from './rehost.ts'
import { type ImageCandidate, NEVER_A_PHOTO, type PageFacts, scrapePageRaw } from './scrape.ts'
import { askWeb, commonsProducts, webPhotoCandidates } from './search.ts'

export type Claim = {
  kind: 'award' | 'certification' | 'heritage' | 'number' | 'other'
  quote: string
  text: string
  url: string
}

export type ProductSource =
  | 'commons'
  | 'designed'
  | 'none'
  | 'search'
  | 'site'
  | 'site-deep'

export type BrandKit = {
  name: string
  url?: string
  description: string
  productDescription: string
  isPhysical: boolean
  productRefs: string[]
  logoRef?: string
  lifestyleRefs: string[]
  palette: string[]
  tone: string
  mustNotInvent: string[]
  notes: string[]
  logo?: Logo
  productSource?: ProductSource
  sources?: { url: string; rung: string; why: string }[]
  claims?: Claim[]
}

export type KitOptions = {
  commonsApi?: string
  timeBudgetMs?: number
}

// 15 KB skipped real photos (a brand's only og:image was 14.5 KB); the
// 400 px short-side check already rejects icons.
const MIN_BYTES = 4 * 1024
// Every listed candidate may be tried: a cut at 16 let icons crowd out photos.
const TRIED = 30
const FETCH_AT_ONCE = 6
const MAX_SENT = 8
const RETRY_SENT = 4
const MAX_PRODUCT = 3
const MAX_LIFESTYLE = 2
const DEFAULT_BUDGET_MS = 60_000
const DESIGN_RESERVE_MS = 35_000
const CLAIMS_LIMIT_MS = 20_000
const CLAIMS_MIN_LEFT_MS = 15_000
const CLAIMS_WAIT_MS = 25_000

type Ready = Extract<Prepared, { ok: true }>
type Kept = { candidate: ImageCandidate; image: Ready; url: string }
type Slot =
  | { kind: 'kept'; image: Ready; hash: string }
  | { kind: 'rejected'; reason: string }
  | { kind: 'skipped' }

type Gathered = { kept: Kept[]; rejected: string[]; skipped: number }

async function inspect(
  candidate: ImageCandidate,
  referer?: string,
): Promise<Slot> {
  try {
    const got = await downloadImage(candidate.url, undefined, referer)
    if (!got.ok) {
      return { kind: 'rejected', reason: `download failed: ${got.error}` }
    }
    if (got.bytes.length < MIN_BYTES) return { kind: 'skipped' }
    const image = await prepareImage(got.bytes, got.type)
    if (!image.ok) return { kind: 'rejected', reason: image.reason }
    // A duplicate is the same file at the same path under another query
    // string (cache-busters, ?width=). The same bytes at another path are
    // left alone: sites reuse one file for different slots on purpose.
    const where = new URL(candidate.url)
    const bytes = new Bun.CryptoHasher('sha256').update(got.bytes).digest('hex')
    return { hash: `${where.origin}${where.pathname}|${bytes}`, image, kind: 'kept' }
  } catch (err) {
    return { kind: 'rejected', reason: errText(err).slice(0, 120) }
  }
}

async function gather(
  candidates: ImageCandidate[],
  referer?: string,
): Promise<Gathered> {
  const tried = candidates
    .filter((c) => !NEVER_A_PHOTO.test(c.url))
    .slice(0, TRIED)
  const slots: (Slot | undefined)[] = new Array(tried.length).fill(undefined)
  let next = 0
  let kept = 0
  const worker = async () => {
    while (kept < MAX_SENT && next < tried.length) {
      const i = next++
      const slot = await inspect(tried[i]!, referer)
      slots[i] = slot
      if (slot.kind === 'kept') kept++
    }
  }
  const lanes = Math.min(FETCH_AT_ONCE, tried.length)
  await Promise.all(Array.from({ length: lanes }, worker))

  const out: Gathered = { kept: [], rejected: [], skipped: 0 }
  const seen = new Set<string>()
  slots.forEach((slot, i) => {
    if (!slot) return
    if (slot.kind === 'rejected') out.rejected.push(slot.reason)
    else if (slot.kind === 'skipped') out.skipped++
    else if (seen.has(slot.hash)) out.skipped++
    else if (out.kept.length < MAX_SENT) {
      seen.add(slot.hash)
      out.kept.push({ candidate: tried[i]!, image: slot.image, url: '' })
    }
  })
  return out
}

// Indexes are checked against what the model was shown, so an
// out-of-range pick triggers completeJson's retry instead of being dropped.
export const pickSchema = (shown: number) => {
  const why = `index must be 0 to ${shown - 1}: ${shown} shown`
  return PickSchema.extend({
    picks: z.array(
      z.object({
        index: z.number().int().min(0, why).max(shown - 1, why),
        role: z.enum(['product', 'logo', 'lifestyle']),
        why: z.string(),
      }),
    ),
  })
}

const PickSchema = z.object({
  productDescription: z.string(),
  isPhysical: z.boolean(),
  picks: z.array(
    z.object({
      index: z.number().int(),
      role: z.enum(['product', 'logo', 'lifestyle']),
      why: z.string(),
    }),
  ),
  palette: z.array(z.string()),
  tone: z.string(),
  mustNotInvent: z.array(z.string()),
})

type Pick = z.infer<typeof PickSchema>

const SYSTEM =
  'You are a brand researcher preparing reference material for an image ' +
  'model. You look at real images from a brand website and say exactly ' +
  'what the brand sells and how it looks. You never invent details.'

type PageContext = { title?: string; description?: string; siteName?: string }

function pickPrompt(
  name: string,
  description: string,
  shown: Kept[],
  facts: PageContext,
): string {
  const list = shown
    .map(({ candidate: c, image }, i) => {
      const bits = [`source: ${c.source}`, `${image.width}x${image.height}`]
      if (c.alt) bits.push(`alt: ${c.alt}`)
      return `Image ${i}: ${bits.join(', ')}`
    })
    .join('\n')
  return [
    `Brand: ${name}`,
    `Brief: ${description}`,
    facts.siteName ? `Site name: ${facts.siteName}` : '',
    facts.title ? `Page title: ${facts.title}` : '',
    facts.description ? `Page description: ${facts.description}` : '',
    '',
    `The ${shown.length} attached images are numbered in order from 0:`,
    list,
    '',
    'Look at the images and answer:',
    '- productDescription: what is sold and how it looks: shape, ' +
      'materials, colours and the exact wordmark text printed on it.',
    '- isPhysical: true if the brand sells a physical product.',
    "- picks: choose by index. role 'product' is a clean shot of the " +
      'whole product with no people (up to 3). Pick it only if the ' +
      `image shows a real product made by ${name}: never another ` +
      "company's product, a screenshot, an advert with large text or a " +
      'stock photo. Never give role product to an image that shows a ' +
      'person: use lifestyle for it. If no image is a clean shot of ' +
      'the product alone, pick no product at all. Role ' +
      "'logo' is the logo (at most 1). Role 'lifestyle' is a photo that " +
      'shows the product or brand in use (up to 2). Skip images that fit ' +
      'no role. Give a short reason for each pick. For each role, prefer ' +
      'the largest and sharpest image. If the page shows several products, ' +
      'pick the one the brief text names first.',
    '- palette: the brand colours as hex codes.',
    '- tone: the brand voice in a few words.',
    '- mustNotInvent: the things an image model must copy from these ' +
      'references and never make up, such as the wordmark, the pack ' +
      'layout and the product shape.',
    '',
    'Schema: {"productDescription": string, "isPhysical": boolean, ' +
      '"picks": [{"index": number, "role": "product"|"logo"|"lifestyle", ' +
      '"why": string}], "palette": string[], "tone": string, ' +
      '"mustNotInvent": string[]}',
  ]
    .filter((l, i, all) => l !== '' || all[i - 1] !== '')
    .join('\n')
}

const ms = (since: number) => Math.round(performance.now() - since)
const errText = (err: unknown) =>
  err instanceof Error ? err.message : String(err)

async function uploadAll(
  gathered: Kept[],
  note: (text: string) => void,
): Promise<Kept[]> {
  if (config.mock) {
    return gathered.map((k) => ({ ...k, url: k.candidate.url }))
  }
  const sent = await Promise.all(
    gathered.map(async (k) => {
      try {
        const bytes = new Uint8Array(k.image.bytes)
        return { ...k, url: await uploadBytes(bytes, k.image.type) }
      } catch (err) {
        note(
          `Could not upload ${k.candidate.url}: ${errText(err).slice(0, 120)}`,
        )
        return undefined
      }
    }),
  )
  return sent.filter((k): k is Kept => k !== undefined)
}

function slugOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.slice(0, 60) || 'brand'
}

type Choice = { kept: Kept; why: string }

function choose(
  pick: Pick,
  shown: Kept[],
  role: 'product' | 'logo' | 'lifestyle',
  max: number,
  taken: Set<number>,
): Choice[] {
  const out: Choice[] = []
  for (const p of pick.picks) {
    if (p.role !== role || out.length >= max) continue
    const kept = shown[p.index]
    if (!kept || taken.has(p.index)) continue
    taken.add(p.index)
    out.push({ kept, why: p.why })
  }
  return out
}

type RungName = 'commons' | 'search' | 'site' | 'site-deep'
type Outcome = { pick: Pick; shown: Kept[] }

export async function buildBrandKit(
  briefText: string,
  run?: Run,
  opts: KitOptions = {},
): Promise<BrandKit> {
  const brief = parseBrief(briefText)
  const kit: BrandKit = {
    name: brief.name,
    description: brief.description,
    productDescription: brief.description,
    isPhysical: false,
    productRefs: [],
    lifestyleRefs: [],
    palette: [],
    tone: '',
    mustNotInvent: [],
    notes: [],
  }
  if (brief.url) kit.url = brief.url

  const budgetMs = opts.timeBudgetMs ?? DEFAULT_BUDGET_MS
  const timing = { pickMs: 0, prepareMs: 0, scrapeMs: 0, uploadMs: 0 }
  const rungMs: Record<string, number> = {}
  const rungInfo: Record<
    string,
    {
      accepted: boolean
      candidates: number
      picks: string[]
      shown: number
    }
  > = {}
  const sources: NonNullable<BrandKit['sources']> = []
  const budget = new HostBudget(6)
  const outDir = resolvePath(config.runsDir, 'brand', slugOf(brief.name))
  let rejected: string[] = []
  let skipped = 0
  let closed = false
  let where = ''
  let markNote = ''
  let facts: PageFacts | undefined
  let isPhysicalFromPick: boolean | undefined
  let metaTaken = false
  let claimsInfo: {
    dropped: number
    error?: string
    kept: number
    reasons?: string[]
  } = { dropped: 0, kept: 0 }
  let searchOver = false
  let designText: Promise<string> | undefined
  const kitStart = performance.now()

  const flagsPromise = readBrief(brief, run)

  const scrape = async () => {
    if (!brief.url) return undefined
    const started = performance.now()
    budget.take(brief.url)
    const got = await scrapePageRaw(brief.url)
    timing.scrapeMs = ms(started)
    rungMs.site = timing.scrapeMs
    return got
  }
  const scraped = scrape()

  const logoWork = async () => {
    const page = await scraped
    const ok = page?.facts.ok === true ? page.facts : undefined
    const found = await findLogo({
      budget,
      html: page?.html,
      name: brief.name,
      outDir,
      siteName: ok?.siteName,
      url: ok?.finalUrl ?? brief.url,
      ...(opts.commonsApi ? { commonsApi: opts.commonsApi } : {}),
    })
    if (closed) return
    kit.logo = found.logo
    rungMs.logo = found.ms
    markNote = `${found.logo.source} (${found.why})`
    sources.push({
      rung: `logo-${found.logo.source}`,
      url: found.from ?? found.logo.path ?? brief.url ?? brief.name,
      why: found.why,
    })
  }

  let openClaimsGate: () => void = () => undefined
  const claimsGate = new Promise<void>((done) => {
    openClaimsGate = done
  })
  let deepPages: ClaimPage[] = []
  const aboutPage = scraped
    .then((page) => {
      const ok = page?.facts.ok === true ? page.facts : undefined
      if (!ok || !page?.html) return undefined
      return fetchAboutPage(page.html, ok.finalUrl, budget)
    })
    .catch(() => undefined)

  const claimsWork = async () => {
    const page = await scraped
    await Promise.race([claimsGate, Bun.sleep(CLAIMS_WAIT_MS)])
    if (budgetMs - ms(kitStart) < CLAIMS_MIN_LEFT_MS) {
      kit.claims = []
      claimsInfo.error = 'skipped: under 15 s of budget left'
      kit.notes.push('Claims step skipped: under 15 s of budget left.')
      return
    }
    const started = performance.now()
    const ok = page?.facts.ok === true ? page.facts : undefined
    const about = await aboutPage
    const pages: ClaimPage[] = []
    if (ok && page?.html) {
      pages.push({ text: pageText(page.html), url: ok.finalUrl })
    }
    if (about) pages.push(about)
    pages.push(...deepPages)
    const slow = new Promise<ClaimsOut>((done) => {
      setTimeout(
        () =>
          done({
            claims: [],
            dropped: 0,
            error: `timed out after ${CLAIMS_LIMIT_MS / 1000} s`,
          }),
        CLAIMS_LIMIT_MS,
      ).unref()
    })
    const out = await Promise.race([
      extractClaims({ brief, pages, ...(run ? { run } : {}) }),
      slow,
    ])
    rungMs.claims = ms(started)
    if (closed) return
    kit.claims = out.claims
    claimsInfo = {
      dropped: out.dropped,
      kept: out.claims.length,
      reasons: out.reasons ?? [],
    }
    if (out.error) {
      claimsInfo.error = out.error
      kit.notes.push(`Claims step failed: ${out.error}`)
    } else if (out.dropped) {
      kit.notes.push(
        `Dropped ${out.dropped} claim(s) that the source text did not back.`,
      )
    }
  }

  const evaluate = async (
    candidates: ImageCandidate[],
    context: PageContext,
    referer?: string,
  ): Promise<Outcome | undefined> => {
    const prepareStart = performance.now()
    const gathered = await gather(candidates, referer)
    rejected = [...rejected, ...gathered.rejected]
    skipped += gathered.skipped
    timing.prepareMs += ms(prepareStart)
    if (!gathered.kept.length) return undefined

    const uploadStart = performance.now()
    const kept = await uploadAll(gathered.kept, (s) => {
      if (!closed) kit.notes.push(s)
    })
    timing.uploadMs += ms(uploadStart)
    if (!kept.length) return undefined

    const pickStart = performance.now()
    const ask = (shown: Kept[]) =>
      completeJson(
        {
          task: 'brand.pick',
          system: SYSTEM,
          prompt: pickPrompt(brief.name, brief.description, shown, context),
          imageUrls: shown.map((k) => k.url),
          temperature: 0.2,
          maxTokens: 1500,
        },
        pickSchema(shown.length),
        run,
      )
    try {
      try {
        return { pick: await ask(kept), shown: kept }
      } catch {
        const shown = kept.slice(0, RETRY_SENT)
        return { pick: await ask(shown), shown }
      }
    } catch (err) {
      if (!closed) {
        kit.notes.push(`Reference pick failed: ${errText(err).slice(0, 200)}`)
      }
      return undefined
    } finally {
      timing.pickMs += ms(pickStart)
    }
  }

  const apply = (outcome: Outcome, rung: RungName): boolean => {
    if (searchOver) return false
    const { pick, shown } = outcome
    const taken = new Set<number>()
    const products = choose(pick, shown, 'product', MAX_PRODUCT, taken)
    const lifestyle = choose(pick, shown, 'lifestyle', MAX_LIFESTYLE, taken)
    const logo = choose(pick, shown, 'logo', 1, taken)[0]
    const found = products.length > 0
    if (!metaTaken || found) {
      metaTaken = true
      kit.productDescription =
        pick.productDescription.trim() || kit.description
      isPhysicalFromPick = pick.isPhysical
      if (pick.palette.length) kit.palette = pick.palette
      kit.tone = pick.tone
      kit.mustNotInvent = pick.mustNotInvent
    }
    if (!kit.lifestyleRefs.length) {
      kit.lifestyleRefs = lifestyle.map((c) => c.kept.url)
    }
    if (logo && !kit.logoRef) kit.logoRef = logo.kept.url
    if (!found) return false
    kit.productRefs = products.map((c) => c.kept.url)
    kit.productSource = rung
    for (const c of products) {
      sources.push({ rung, url: c.kept.candidate.url, why: c.why })
    }
    return true
  }

  type Rung = {
    name: Exclude<RungName, 'site'>
    candidates: () => Promise<ImageCandidate[]>
  }

  const buildRungs = (flags: BriefFlags): Rung[] => {
    const root = facts?.ok ? facts.finalUrl : undefined
    const siteName = facts?.ok ? facts.siteName : undefined
    const rungs: Rung[] = []
    if (root) {
      rungs.push({
        candidates: async () => {
          const html = (await scraped)?.html
          const hints = [brief.name, flags.namedProduct ?? '']
          const deep = await deepScan(
            { html, url: root },
            { budget, hints },
          )
          deepPages = deep.pages
          openClaimsGate()
          return deep.images
        },
        name: 'site-deep',
      })
    }
    if (!flags.isPhysical) return rungs
    rungs.push({
      candidates: async () => {
        const web = await askWeb(
          {
            description: brief.description,
            name: brief.name,
            namedProduct: flags.namedProduct,
            wantsNewProduct: flags.wantsNewProduct,
          },
          run,
        )
        if (web.note && !closed) kit.notes.push(web.note)
        return (await webPhotoCandidates(web.hits, budget)).images
      },
      name: 'search',
    })
    rungs.push({
      candidates: async () => {
        if (config.mock && !opts.commonsApi) return []
        return commonsProducts({
          aliases: aliases(brief.name, brief.url, siteName),
          budget,
          name: brief.name,
          namedProduct: flags.namedProduct,
          ...(opts.commonsApi ? { api: opts.commonsApi } : {}),
        })
      },
      name: 'commons',
    })
    return rungs
  }

  type RungSet = {
    collect: (i: number) => Promise<ImageCandidate[]> | undefined
    rungs: Rung[]
  }
  let rungSet: RungSet | undefined
  const rungSetFor = (flags: BriefFlags): RungSet => {
    if (rungSet) return rungSet
    const rungs = buildRungs(flags)
    const collected = new Map<number, Promise<ImageCandidate[]>>()
    const collect = (i: number) => {
      const rung = rungs[i]
      if (!rung) return undefined
      if (!collected.has(i)) {
        collected.set(i, rung.candidates().catch(() => []))
      }
      return collected.get(i)
    }
    rungSet = { collect, rungs }
    return rungSet
  }

  const productWork = async () => {
    const page = await scraped
    facts = page?.facts
    flagsPromise
      .then((flags) => {
        if (!brief.url || !flags.isPhysical || !flags.wantsNewProduct) return
        const set = rungSetFor(flags)
        set.rungs.forEach((_, i) => set.collect(i))
      })
      .catch(() => undefined)
    const seen = new Set<string>()
    const fresh = (list: ImageCandidate[]) =>
      list.filter((c) => {
        if (seen.has(c.url)) return false
        seen.add(c.url)
        return true
      })
    const context: PageContext = {}
    const host = brief.url ? new URL(brief.url).hostname : ''

    if (!brief.url) {
      kit.notes.push(
        'No URL in the brief, so no reference images were fetched.',
      )
    } else if (!facts?.ok) {
      const error = facts && !facts.ok ? facts.error : 'no response'
      kit.notes.push(`Scrape of ${brief.url} failed: ${error}.`)
      where = `scrape failed on ${host}`
    } else {
      Object.assign(context, {
        description: facts.description,
        siteName: facts.siteName,
        title: facts.title,
      })
      const first = await evaluate(fresh(facts.images), context, facts.finalUrl)
      if (closed) return
      if (first && apply(first, 'site')) {
        where = `${host}, ${first.shown.length} candidate(s) shown to model`
        return
      }
      if (!first) {
        kit.notes.push(
          `No usable image (${MIN_BYTES / 1024} KB or more, ` +
            `${MIN_SHORT_SIDE} px or more on the short side) among ` +
            `${facts.images.length} candidate(s) on ${host}.`,
        )
        where = `no usable images on ${host}`
      }
    }

    const flags = await flagsPromise
    if (closed) return
    if (!brief.url && flags.wantsNewProduct) return

    const { collect, rungs } = rungSetFor(flags)
    const known = new Set(seen)
    const attempt = async (i: number) => {
      const started = performance.now()
      const raw = (await collect(i)) ?? []
      const found = raw.filter((c) => !known.has(c.url))
      const outcome = found.length ? await evaluate(found, context) : undefined
      rungMs[rungs[i]!.name] = ms(started)
      return { found, outcome }
    }
    const safeAttempt = (i: number) =>
      attempt(i).catch(() => ({ found: [], outcome: undefined }))
    collect(2)
    const early = rungs.slice(0, 2).map((_, i) => safeAttempt(i))
    for (const [i, rung] of rungs.entries()) {
      const { found, outcome } = await (early[i] ?? safeAttempt(i))
      if (closed) return
      for (const c of found) known.add(c.url)
      const accepted = outcome ? apply(outcome, rung.name) : false
      rungInfo[rung.name] = {
        accepted,
        candidates: found.length,
        picks: (outcome?.pick.picks ?? []).map(
          (p) => `${p.role}: ${p.why.slice(0, 90)}`,
        ),
        shown: outcome?.shown.length ?? 0,
      }
      if (accepted) {
        where = `${rung.name}, ${outcome?.shown.length ?? 0} candidate(s) shown`
        return
      }
    }
  }

  const designWork = async (flags: BriefFlags) => {
    const started = performance.now()
    const refs = kit.productRefs
    if (designRule(flags, refs.length > 0) === 'skip') return
    try {
      const designed = await designProduct({
        brief,
        flags,
        mustNotInvent: kit.mustNotInvent,
        outDir,
        productDescription: kit.productDescription,
        refs,
        ...(run ? { run } : {}),
        ...(designText ? { written: designText } : {}),
      })
      rungMs.design = ms(started)
      if (closed) return
      kit.productRefs = [designed.url]
      kit.productSource = 'designed'
      kit.productDescription = designed.description
      const reason = flags.wantsNewProduct
        ? 'the brief asks for a new product.'
        : 'the brief names no product and none was found.'
      const guide = designed.usedRefs
        ? ' Real photos of the brand’s other products guided it.'
        : ''
      kit.notes.push(
        `The system designed the product because no reference existed: ` +
          `${reason}${guide}`,
      )
      sources.push({
        rung: 'designed',
        url: designed.path ?? designed.url,
        why: designed.usedRefs
          ? 'new product in the style of real photos of other products'
          : 'new product designed from the brief alone',
      })
    } catch (err) {
      rungMs.design = ms(started)
      if (closed) return
      kit.notes.push(`Product design failed: ${errText(err).slice(0, 200)}`)
    }
  }

  const safely = async (label: string, work: () => Promise<void>) => {
    try {
      await work()
    } catch (err) {
      if (!closed) kit.notes.push(`${label} failed: ${errText(err)}`)
    }
  }

  const ladders = async () => {
    const product = safely('Product search', productWork).finally(
      openClaimsGate,
    )
    const flags = await flagsPromise
    let cut: Promise<void> | undefined
    let cutTimer: ReturnType<typeof setTimeout> | undefined
    let cutShort = false
    if (flags.isPhysical && flags.wantsNewProduct) {
      designText = writeDesign({ brief, flags, ...(run ? { run } : {}) })
      designText.catch(() => undefined)
      const wait = Math.max(0, budgetMs - DESIGN_RESERVE_MS - ms(kitStart))
      cut = new Promise((done) => {
        cutTimer = setTimeout(done, wait)
      }).then(() => {
        cutShort = true
      })
    }
    await Promise.all([
      safely('Brand mark', logoWork),
      safely('Claims', claimsWork),
      cut ? Promise.race([product, cut]) : product,
    ])
    clearTimeout(cutTimer)
    if (cutShort) {
      searchOver = true
      kit.notes.push(
        'Product search stopped early to leave time for the design step.',
      )
    }
    if (closed) return
    await safely('Design', () => designWork(flags))
    if (closed) return
    kit.isPhysical = isPhysicalFromPick ?? flags.isPhysical
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'late'>((done) => {
    timer = setTimeout(() => done('late'), budgetMs)
  })
  const outcome = await Promise.race([ladders().then(() => 'done'), expired])
  clearTimeout(timer)
  const late = outcome === 'late'
  closed = true
  if (late) {
    kit.notes.push(
      `Time budget of ${(budgetMs / 1000).toFixed(1)} s reached, so the ` +
        'kit holds what was found by then.',
    )
    where ||= 'time budget reached'
  }

  if (!kit.productSource) kit.productSource = 'none'
  if (kit.productSource === 'none' && facts?.ok) {
    kit.notes.push('No clean product image was found.')
  }
  if (!kit.palette.length) {
    if (kit.logo?.source === 'simple-icons' && kit.logo.hex) {
      kit.palette = [kit.logo.hex]
    } else if (facts?.ok && facts.themeColor) {
      kit.palette = [facts.themeColor]
    }
  }
  kit.sources = sources
  kit.claims ??= []

  const found =
    kit.productRefs.length +
    kit.lifestyleRefs.length +
    (kit.logoRef || kit.logo?.path ? 1 : 0)
  run?.emit(
    'brief',
    `Brand kit: ${found} reference image(s) found ` +
      `(${where || 'no url'}; mark: ${markNote || 'none'})`,
    {
      claims: claimsInfo,
      logo: Boolean(kit.logoRef || kit.logo?.path),
      lifestyle: kit.lifestyleRefs.length,
      mark: { source: kit.logo?.source ?? 'none', why: markNote },
      notes: kit.notes,
      product: { rung: kit.productSource, refs: kit.productRefs.length },
      products: kit.productRefs.length,
      rejected: { count: rejected.length, reasons: rejected },
      rungInfo,
      rungMs,
      skipped,
      ...timing,
    },
  )
  return kit
}
