import { parseBrief } from '../brand/brief.ts'
import { type BrandKit, buildBrandKit } from '../brand/kit.ts'
import { hasImageTools } from '../brand/prepare.ts'
import { config } from '../config.ts'
import type { Run } from '../trace.ts'

// Brand stage: before any idea is written, fetch real photos of the product from the brief's URL.
// With only the brief's two sentences an image model invents the product; with a photo it can copy it.
// The kit is optional everywhere downstream: no URL, a blocked site or a failed call just means the
// run carries on drawing the product from the description, as it did before.

/** The whole kit (scrape, downloads, uploads, one vision call) normally takes 10 to 30 seconds. */
const kitTimeoutMs = () => Number(process.env.BRAND_TIMEOUT_MS) || 120_000

/**
 * True when the kit holds a real photo of a physical product to copy from.
 * Software is left out on purpose: its "product photos" are screenshots, and the concepts are written
 * to work without a readable screen, so pasting one into the scene does more harm than good.
 */
export function hasProductRefs(brand: BrandKit | undefined): brand is BrandKit {
  return Boolean(brand?.isPhysical && brand.productRefs.length)
}

const isLocal = (url: string) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname)

export async function gatherBrand(run: Run): Promise<BrandKit | undefined> {
  // A caller (or a test) may hand the run a kit it already has.
  if (run.state.brand) return run.state.brand
  const brief = parseBrief(run.state.brief)
  if (!brief.url) {
    run.emit('brief', 'No URL in the brief: the product will be drawn from the description alone')
    return undefined
  }
  // Mock mode promises no network. A local fixture server is allowed so tests can run the whole path.
  if (config.mock && !isLocal(brief.url)) {
    run.emit('brief', `Mock mode: not fetching reference photos from ${brief.url}`)
    return undefined
  }
  if (!hasImageTools()) run.emit('brief', 'ffmpeg not found: reference photos are used as they are, or converted with sips where that is needed')

  const started = Date.now()
  const record = (output: unknown) =>
    run.recordCall({ task: 'brand.kit', tool: 'scrape + rehost', model: 'none', inputs: { url: brief.url }, output, ms: Date.now() - started, usd: 0, at: started })
  let timer: ReturnType<typeof setTimeout> | undefined
  // Promise.race only stops waiting; the kit carries on. After the timeout its events, calls and spend
  // must not land on the run, or the trace would describe work the run never used.
  let abandoned = false
  const quiet = new Proxy(run, {
    get(target, prop) {
      if (abandoned && (prop === 'emit' || prop === 'recordCall' || prop === 'addSpend')) return () => {}
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    const kit = await Promise.race([
      buildBrandKit(run.state.brief, quiet),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${kitTimeoutMs() / 1000}s`)), kitTimeoutMs())
      }),
    ])
    run.state.brand = kit
    record({ productRefs: kit.productRefs, logoRef: kit.logoRef ?? null, lifestyleRefs: kit.lifestyleRefs, productDescription: kit.productDescription, palette: kit.palette, notes: kit.notes })
    if (!kit.productRefs.length) run.emit('brief', `No product photo to copy from${kit.notes.length ? `: ${kit.notes.join(' ')}` : ''}`)
    return kit
  } catch (err) {
    abandoned = true
    const why = err instanceof Error ? err.message : String(err)
    record({ error: why.slice(0, 500) })
    run.emit('error', `Brand kit failed, carrying on without reference photos: ${why.slice(0, 200)}`)
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
