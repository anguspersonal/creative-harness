import type { BrandKit } from '../brand/kit.ts'
import { completeJson } from '../llm.ts'
import { CRITIC_SYSTEM, type CritiqueStage, criticPrompt, type FailedAttempt, PRODUCT_MISMATCH, type ProductCheck, REVISER_SYSTEM, revisePrompt } from '../prompts.ts'
import type { Run } from '../trace.ts'
import { type Concept, type Critique, CritiqueSchema, type Render, ReviseSchema, type Revision } from '../types.ts'
import { hasProductRefs } from './brand.ts'

/**
 * Critic: a vision model looks at the actual render and scores it against rubric.md.
 * With a brand kit that holds a real product photo, the final render is checked against that photo;
 * drafts are told the product is only copied in later, so they are not marked down for it.
 */
export async function critique(brief: string, concept: Concept, render: Render, stage: CritiqueStage, run?: Run, brand?: BrandKit): Promise<Critique> {
  if (render.kind !== 'image') throw new Error('critic only handles images; critique a keyframe for video')
  const real = hasProductRefs(brand) ? brand.productRefs[0]! : undefined
  const check = !real ? undefined : stage === 'draft' ? 'later' : 'compare'
  const ask = (product: ProductCheck | undefined) =>
    completeJson(
      {
        task: 'critic.critique',
        system: CRITIC_SYSTEM,
        ref: render.id,
        prompt: criticPrompt(brief, concept, render.version, stage, product),
        imageUrls: product === 'compare' ? [render.url, real!] : [render.url],
        temperature: 0.2,
        maxTokens: 900,
      },
      CritiqueSchema,
      run,
    )
  if (check !== 'compare') return normaliseCritique(await ask(check), stage)
  return withProductCheck(() => ask('compare'), () => ask(undefined), stage, render.id, run)
}

/**
 * Run a critique that compares against the real product photo. If that call fails (most often because
 * the model could not load the photo), critique the piece on its own rather than leave it unreviewed.
 */
async function withProductCheck(compare: () => Promise<Critique>, plain: () => Promise<Critique>, stage: CritiqueStage, ref: string, run?: Run): Promise<Critique> {
  let c: Critique
  try {
    c = await compare()
  } catch (err) {
    run?.emit('error', `Product check failed for ${ref}, critiquing without the real photo: ${String(err).slice(0, 160)}`)
    return normaliseCritique(await plain(), stage)
  }
  // The verdict on the product is a field, not a phrase to be guessed from free text. Make sure it costs a flag.
  if (c.productMatches === false && !c.slop.some((s) => isProductFlag(s.flag))) {
    c = { ...c, slop: [...c.slop, { flag: PRODUCT_MISMATCH, evidence: c.productDiff ?? '' }] }
  }
  return normaliseCritique(c, stage)
}

// Models reword the flag ("Product doesn't match", "Product mismatch: ..."), so match the meaning, not the sentence.
const PRODUCT_FLAG = /\bproduct\b.{0,50}\b(mismatch\w*|differs?|different|wrong|not\s+(?:recognisabl[ye]\s+|recognizabl[ye]\s+)?(?:the\s+same|match\w*|the\s+real)|(?:does\s+not|doesn['’]?t)\s+(?:recognisably\s+|recognizably\s+)?(?:match|look\s+like))/i
const isProductFlag = (flag: string) => PRODUCT_FLAG.test(flag)

// Rendering faults the fast draft model always makes and the final model fixes. Judging drafts on them
// capped every draft at 5 and sent the reviser chasing problems a prompt can't solve.
// Matches fault words only: a bare "text" or "hands" would also drop real flags such as
// "Made-up brand names ... packaging text" or "Stock-photo composition: hands holding a mug".
const RENDER_ONLY_FLAG = /\b(garbled|misspel\w*|illegible|typo\w*|lettering|anatomy)\b|\b(extra|sixth|six|missing|fused) (fingers?|limbs?|hands?)\b|\b(deformed|distorted|warped) (hands?|fingers?|teeth|limbs?|face)\b/i

/** Critic for a finished video: it sees the first, middle and last frames in order, then the real product photo if there is one. */
export async function critiqueVideo(brief: string, concept: Concept, frames: string[], take: number, run?: Run, brand?: BrandKit): Promise<Critique> {
  const real = hasProductRefs(brand) ? brand.productRefs[0]! : undefined
  const ref = `${concept.id} video take ${take}`
  const ask = (compare: boolean) =>
    completeJson(
      {
        task: 'critic.critique',
        ref,
        system: CRITIC_SYSTEM,
        prompt: criticPrompt(brief, concept, take, 'video', compare ? 'compare' : undefined, frames.length),
        imageUrls: compare ? [...frames, real!] : frames,
        temperature: 0.2,
        maxTokens: 900,
      },
      CritiqueSchema,
      run,
    )
  if (!real) return normaliseCritique(await ask(false), 'video')
  return withProductCheck(() => ask(true), () => ask(false), 'video', ref, run)
}

/** Enforce the rubric's hard rules in code rather than trusting the model to apply them. */
export function normaliseCritique(c: Critique, stage: CritiqueStage = 'final'): Critique {
  const seen = new Set<string>()
  const slop = c.slop.filter((s) => {
    const flag = s.flag.trim()
    // Models often echo an empty or "none" slop entry when they found none.
    if (!flag || /^(none|n\/?a|no slop|-)$/i.test(flag)) return false
    if (stage === 'draft' && RENDER_ONLY_FLAG.test(flag)) return false
    // The same flag listed twice is one problem, not two.
    const key = flag.toLowerCase().split(':')[0]!.trim()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  // Models put render faults in fixes even when told not to flag them; the reviser must not chase them on drafts.
  const fixes = stage === 'draft' ? c.fixes.filter((f) => !RENDER_ONLY_FLAG.test(f)) : c.fixes
  // Slop blocks shipping but leaves the score alone. A hard cap ("any flag caps at 5") made every
  // critique in a live run exactly 5, so the loop could not tell a better revision from a worse one.
  return { ...c, slop, fixes, verdict: slop.length && c.verdict === 'ship' ? 'revise' : c.verdict }
}

/** What the critic said differs from the real product, if it raised that flag. */
export function productMismatch(c: Critique): string | undefined {
  if (c.productMatches === true) return undefined
  const flag = c.slop.find((s) => isProductFlag(s.flag))
  if (c.productMatches === false) return c.productDiff || flag?.evidence || PRODUCT_MISMATCH
  return flag ? flag.evidence || flag.flag : undefined
}

/** Each slop flag costs this much when ranking renders against each other. */
export const SLOP_PENALTY = 1

/** The number the loop ranks by: the critic's score minus a point per slop flag. */
export function effectiveScore(c: Critique): number {
  return c.score - SLOP_PENALTY * c.slop.length
}

/** Reviser: turn a critique into a better prompt, changing only what was flagged. */
export async function revise(concept: Concept, prompt: string, crit: Critique, failed: FailedAttempt[] = [], run?: Run): Promise<Revision> {
  return completeJson(
    { task: 'reviser.revise', system: REVISER_SYSTEM, prompt: revisePrompt(concept, prompt, crit, failed), temperature: 0.6, maxTokens: 800 },
    ReviseSchema,
    run,
  )
}
