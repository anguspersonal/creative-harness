import type { BrandKit } from '../brand/kit.ts'
import { type HarnessOptions, defaultOptions } from '../config.ts'
import { generateMedia } from '../media.ts'
import { ROLES } from '../models.ts'
import { writeOutputs } from '../outputs.ts'
import { type FailedAttempt, heroPrompt, heroRefPrompt } from '../prompts.ts'
import { Run } from '../trace.ts'
import type { Concept, Critique, Render } from '../types.ts'
import { gatherBrand, hasProductRefs } from './brand.ts'
import { critique, effectiveScore, productMismatch, revise } from './critic.ts'
import { diverge } from './director.ts'
import { tournament } from './selector.ts'
import { developVideo } from './video.ts'
import { stripStock } from '../util/stock.ts'

// The harness:
//   0. brand     - real product photos, logo and palette from the brief's URL (optional)
//   1. diverge   - director writes N concepts on different axes
//   2. select    - text-only tournament picks K finalists (cheap: no renders yet)
//   3. develop   - each finalist: draft render -> critic -> reviser, until ship / plateau / max
//   4. showdown  - vision judge compares the finalists' best renders head to head
//   5. final     - re-render the winner on the hero model (from the real product photos when there are any), then animate it
//
// Failure policy: once money has been spent on renders, a single failed call
// degrades the run (logged as an error event) instead of ending it.

export function startRun(brief: string, opts: Partial<HarnessOptions> = {}): Run {
  const options = { ...defaultOptions, ...opts }
  const run = new Run(brief, options)
  runHarness(run, options).catch((err) => {
    // runHarness has already logged the error and written traces.json.
    run.finish('error', String(err))
  })
  return run
}

type Developed = { concept: Concept; render: Render; killed: boolean }

/**
 * Run every stage, then write the deliverables. traces.json is written even when a stage throws
 * (the hackathon requires one per run); the error is then rethrown so callers mark the run failed.
 */
export async function runHarness(run: Run, o: HarnessOptions): Promise<void> {
  try {
    await runStages(run, o)
  } catch (err) {
    run.emit('error', err instanceof Error ? err.message : String(err))
    run.state.error = String(err)
    await saveOutputs(run)
    throw err
  }
  await saveOutputs(run)
  run.finish('done')
}

async function saveOutputs(run: Run) {
  try {
    const out = await writeOutputs(run)
    run.emit('done', `Saved ${out.video ?? out.image ?? '(no media file)'} and ${out.traces}`)
  } catch (err) {
    run.emit('error', `Writing outputs failed: ${String(err).slice(0, 200)}`)
  }
}

async function runStages(run: Run, o: HarnessOptions): Promise<void> {
  const { brief } = run.state
  run.emit('brief', brief)

  // 0. Brand kit. Never fatal: without it the product is drawn from the brief's description, as before.
  const brand = o.brand ? await gatherBrand(run) : undefined
  const found = brand?.productRefs.length ?? 0
  if (hasProductRefs(brand)) run.emit('brief', `${found} real product photo(s): the final image copies the product from them`)
  else if (found) run.emit('brief', `${found} product image(s) found but not used: this is not a physical product, so nothing is composed from them`)

  // 1. Diverge
  const concepts = await diverge(brief, o.concepts, o.video, run, brand)
  run.state.concepts = concepts
  run.emit('diverge', `${concepts.length} concepts across axes: ${concepts.map((c) => c.axis).join(', ')}`)

  // 2. Select
  const { ranked } = await tournament(brief, concepts.map((concept) => ({ concept })), 'Concepts', run)
  const finalists = ranked.slice(0, o.finalists).map((c) => c.concept)
  for (const c of concepts) c.status = finalists.includes(c) ? 'finalist' : 'eliminated'
  run.emit('select', `Finalists: ${finalists.map((c) => `${c.id} "${c.title}"`).join(', ')}`)

  // 3. Develop each finalist in parallel (the fal limiter keeps us under the concurrency cap)
  const settled = await Promise.allSettled(finalists.map((c) => develop(run, c, o, brand)))
  const developed: Developed[] = []
  settled.forEach((r, i) => {
    const concept = finalists[i]!
    if (r.status === 'fulfilled') developed.push({ concept, ...r.value })
    else {
      concept.status = 'eliminated'
      run.emit('error', `${concept.id} produced nothing usable: ${String(r.reason).slice(0, 300)}`)
    }
  })
  // Killed concepts sit out the showdown, unless every finalist was killed.
  let bests = developed.filter((d) => !d.killed)
  if (bests.length === 0 && developed.length > 0) {
    run.emit('critique', 'Critic killed every finalist; falling back to the best-scored one')
    bests = developed
  }
  for (const d of developed) if (d.killed && !bests.includes(d)) d.concept.status = 'eliminated'
  if (bests.length === 0) throw new Error('No finalist produced a render')

  // 4. Showdown on the actual images. If judging fails, fall back to critic scores.
  const rank = (d: Developed) => (d.render.critique ? effectiveScore(d.render.critique) : -Infinity)
  const byScore = [...bests].sort((x, y) => rank(y) - rank(x))
  let winner = byScore[0]!
  let reason = bests.length === 1 ? 'Only finalist standing.' : 'Highest critic score.'
  if (bests.length > 1) {
    try {
      const { ranked: final, matches } = await tournament(
        brief,
        bests.map((b) => ({ concept: b.concept, imageUrl: b.render.url })),
        'Showdown',
        run,
      )
      if (matches.length > 0) {
        winner = bests.find((b) => b.concept.id === final[0]!.concept.id)!
        reason = matches.filter((m) => m.winner === winner.concept.id).at(-1)?.reason ?? reason
      }
    } catch (err) {
      run.emit('error', `Showdown failed, using critic scores: ${String(err).slice(0, 200)}`)
    }
  }
  winner.concept.status = 'winner'
  run.emit('showdown', `Winner: ${winner.concept.id} "${winner.concept.title}" (${winner.render.critique ? scoreText(winner.render.critique) : '?'}). ${reason}`)

  // 5. Final hero render. Show it as soon as it exists; critique and video are extras.
  run.state.final = { conceptId: winner.concept.id, image: winner.render, reason }
  try {
    run.state.final.image = await renderHero(run, winner, brand)
  } catch (err) {
    run.emit('error', `Hero render failed, keeping the best draft: ${String(err).slice(0, 200)}`)
  }

  // 6. Video with sound, from the hero image. Any failure keeps the image as the result.
  if (o.video) {
    // The video starts on the still. Comparing its frames with the real photo only makes sense if the still passed:
    // otherwise every take carries a flag no storyboard can fix, and a second take is bought for nothing.
    const still = run.state.final.image!
    const stillMatches = still.endpoint.endsWith(ROLES.finalFromRefs.endpoint) && Boolean(still.critique) && !productMismatch(still.critique!)
    const video = await developVideo(run, winner.concept, still, o, brand, stillMatches)
    if (video) {
      run.state.final.video = video
      run.emit('final', `Final video: ${video.id}${video.critique ? ` (${scoreText(video.critique)})` : ''}`, { renderId: video.id })
    } else run.emit('error', 'No video was produced; the hero image is the result')
  }

  run.emit('done', `Done in ${Math.round((Date.now() - run.state.startedAt) / 1000)}s, ~$${run.state.spend.usd.toFixed(3)} across ${run.state.spend.calls} calls`)
  // 7. Deliverables (outputs/<slug>/final.mp4 and traces.json) are written by runHarness.
}

/**
 * The hero render. With real product photos it is composed from them, and the critic then compares the
 * result with the real photo: if it says the product is wrong, one more attempt is made with that note,
 * and the better of the two is kept. If the reference model fails, the product is drawn from the
 * description instead, so a model outage costs fidelity, not the run.
 */
async function renderHero(run: Run, winner: Developed, brand: BrandKit | undefined): Promise<Render> {
  const withRefs = hasProductRefs(brand) ? brand : undefined
  let first: Render
  try {
    first = await heroTake(run, winner, 1, withRefs)
  } catch (err) {
    if (!withRefs) throw err
    run.emit('error', `Hero render from the product photos failed, drawing the product from the description instead: ${String(err).slice(0, 200)}`)
    return heroTake(run, winner, 1, undefined)
  }
  const wrong = withRefs && first.critique ? productMismatch(first.critique) : undefined
  if (!withRefs || !wrong) return first

  run.emit('final', `The product in ${first.id} does not match the real one (${wrong.slice(0, 160)}); rendering it once more`)
  try {
    const second = await heroTake(run, winner, 2, withRefs, wrong)
    const rank = (r: Render) => (r.critique ? effectiveScore(r.critique) : Number.NEGATIVE_INFINITY)
    // The second attempt exists to fix the product. If it did, it wins a tie; otherwise the higher score wins.
    const fixed = Boolean(second.critique) && !productMismatch(second.critique!)
    const best = (fixed && rank(second) >= rank(first)) || rank(second) > rank(first) ? second : first
    run.emit('final', `Keeping ${best.id} (${best.critique ? scoreText(best.critique) : 'not scored'})${best === second && fixed ? ': the product now matches' : ''}`, { renderId: best.id })
    return best
  } catch (err) {
    run.emit('error', `Second hero render failed, keeping the first: ${String(err).slice(0, 200)}`)
    return first
  }
}

/** One hero render and its critique. `refs` set = composed from the real product photos. A failed critique keeps the image. */
async function heroTake(run: Run, winner: Developed, take: number, refs: BrandKit | undefined, fix?: string): Promise<Render> {
  const { concept, render: draft } = winner
  const id = `${concept.id}-final${take > 1 ? `-t${take}` : ''}`
  const media = refs
    ? await generateMedia(ROLES.finalFromRefs, { prompt: heroRefPrompt(draft.prompt, refs, refs.productRefs.length, fix), imageUrls: refs.productRefs, aspectRatio: '9:16' }, run, id)
    : await generateMedia(ROLES.final, { prompt: heroPrompt(draft.prompt) }, run, id)
  const hero: Render = { ...media, id, conceptId: concept.id, version: draft.version + take, prompt: draft.prompt }
  run.state.renders.push(hero)
  // Show the first hero as soon as it exists; critique, a second attempt and video are extras.
  if (take === 1) run.state.final!.image = hero
  run.emit('final', `Hero image on ${hero.endpoint}${refs ? ` from ${refs.productRefs.length} product photo(s)` : ''}`, { renderId: hero.id })
  try {
    // Only a hero composed from the real photos is checked against them: one drawn from the description cannot match.
    hero.critique = await critique(run.state.brief, concept, hero, 'final', run, refs)
    run.emit('final', `Hero critique (${hero.id}): ${scoreText(hero.critique)}`, { renderId: hero.id })
  } catch (err) {
    run.emit('error', `Hero critique failed (image kept): ${String(err).slice(0, 200)}`)
  }
  return hero
}

/**
 * Draft -> critique -> revise until the critic says ship, the score stops improving, or we run out of rounds.
 *
 * Revisions always start from the best version so far, not the latest: a revision that made things worse
 * is discarded (and named to the reviser so it tries something else), rather than built upon.
 * Returns the best critiqued render so far even if a later call fails; throws only if nothing was scored.
 */
async function develop(run: Run, concept: Concept, o: HarnessOptions, brand?: BrandKit): Promise<{ render: Render; killed: boolean }> {
  const { brief } = run.state
  let prompt = concept.visualPrompt
  let best: Render | undefined
  let stale = 0
  let failedFromBest: FailedAttempt[] = []
  let changeSummary: string | undefined
  let killed = false
  let lastError: unknown

  for (let version = 1; version <= o.maxIters + 1; version++) {
    try {
      const media = await generateMedia(ROLES.draft, { prompt }, run)
      const render: Render = { ...media, id: `${concept.id}-v${version}`, conceptId: concept.id, version, prompt, changeSummary }
      run.state.renders.push(render)
      run.emit('draft', `${render.id} rendered in ${(render.ms / 1000).toFixed(1)}s`, { renderId: render.id })

      const crit = await critique(brief, concept, render, 'draft', run, brand)
      render.critique = crit
      const slop = crit.slop.map((s) => s.flag).join(', ') || 'no slop'
      run.emit('critique', `${render.id}: ${scoreText(crit)}, ${crit.verdict} (${slop})`, { renderId: render.id })

      // Only the first draft tests the idea itself. A later "kill" means the revision broke it, so it's discarded.
      if (crit.verdict === 'kill' && version === 1) {
        best = render
        killed = true
        run.emit('critique', `${concept.id} killed by the critic: the idea itself does not work`)
        break
      }
      const discarded = crit.verdict === 'kill'
      if (discarded) render.discarded = true
      if (discarded) run.emit('critique', `${render.id} was judged unworkable; discarding it and keeping v${best!.version}`)

      const prevBest = best
      const eff = effectiveScore(crit)
      const bestEff = prevBest ? effectiveScore(prevBest.critique!) : -Infinity
      const improved = !discarded && eff >= bestEff + o.plateau
      const newBest = !discarded && eff > bestEff
      if (newBest) {
        best = render
        failedFromBest = []
      }
      // Shipping needs a clean image: normaliseCritique already turns a slop-flagged "ship" into "revise".
      if (!discarded && (crit.verdict === 'ship' || (crit.score >= o.shipScore && crit.slop.length === 0))) break

      if (improved) stale = 0
      else {
        stale++
        // Tell the reviser what didn't work, unless this attempt became the new (marginally) best base.
        if (!newBest) failedFromBest.push({ changeSummary: changeSummary ?? '(revision)', score: eff })
        if (stale > o.patience) {
          run.emit('critique', `${concept.id} stopped improving (best v${best!.version} at ${scoreText(best!.critique!)})`)
          break
        }
        if (version < o.maxIters + 1) {
          run.emit(
            'critique',
            newBest
              ? `${render.id} is the new best, but only by ${(eff - bestEff).toFixed(1)}; revising it again`
              : `${render.id} did not beat v${best!.version} (${scoreText(best!.critique!)}); revising v${best!.version} again`,
          )
        }
      }
      if (version === o.maxIters + 1) break

      const base = best!
      const rev = await revise(concept, base.prompt, base.critique!, failedFromBest, run)
      const clean = stripStock(rev.visualPrompt)
      prompt = clean.prompt
      changeSummary = rev.changeSummary
      run.emit('revise', `${concept.id} v${version + 1} (from v${base.version}): ${rev.changeSummary}${clean.removed.length ? ` [stripped: ${clean.removed.join(', ')}]` : ''}`)
    } catch (err) {
      lastError = err
      run.emit('error', `${concept.id} v${version} failed: ${String(err).slice(0, 200)}`)
      break
    }
  }
  if (!best) throw lastError ?? new Error(`${concept.id}: no render was critiqued`)
  return { render: best, killed }
}

/** "7/10" for a clean render, "7/10 - 2 slop = 5" when flags cost points in the ranking. */
function scoreText(c: Critique): string {
  return c.slop.length ? `${c.score}/10 - ${c.slop.length} slop = ${effectiveScore(c)}` : `${c.score}/10`
}
