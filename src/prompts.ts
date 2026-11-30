import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { BrandKit } from './brand/kit.ts'
import { hasProductRefs } from './harness/brand.ts'
import { clip } from './models.ts'
import type { Concept, Critique } from './types.ts'

// All prompt wording lives here so you can tune it on the day without touching the loop.

const DEFAULT_RUBRIC_PATH = resolve(import.meta.dir, '..', 'rubric.md')

/** Re-read on every call so edits to rubric.md apply to the next run without a restart. */
export function rubric(): string {
  const candidates = [
    process.env.RUBRIC_PATH,
    'rubric.md',
    DEFAULT_RUBRIC_PATH,
  ].filter((p): p is string => Boolean(p))
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, 'utf8')
      } catch {
        // try next candidate
      }
    }
  }
  return '(rubric.md missing)'
}

export const DIRECTOR_SYSTEM = `You are a sharp creative director. You turn a brief into concepts that would make a real person stop scrolling.
Rules:
- Every concept explores a DIFFERENT axis (emotional register, format, hook mechanism, visual style, point of view). Name the axis.
- First, list in "cliches" the 6 images anyone would make first for this brief's category (for coffee: latte art, a pour, beans scattered on wood, a flat lay, a mug in bed...). No concept may be built on one of them.
- Something must be HAPPENING in the frame: an action caught halfway, an interruption, a consequence, or one detail that is wrong in an interesting way. Nicely arranged objects are not a concept. Say what is happening in "moment".
- Specific beats generic: concrete places, objects, gestures. Real-world mess beats styling.
- visualPrompt is a production-ready prompt for an image model. Write it like a photographer's caption of a real moment, not a styling brief: who or what, doing what, where in the frame (state what is cropped and the vantage point; never a centred subject), light source, palette.
- Never use stock-photography vocabulary in visualPrompt: shallow depth of field, bokeh, soft focus, blurred background, golden hour, cozy, moody, cinematic, rustic, flat lay, styled. These words make the image model produce the stock look the critic rejects.
- The idea must read with NO text: never hinge it on a clock time, a screen, a label, a sign or a number. Image models get those wrong and the idea collapses. Show it with bodies, objects and consequences.
- Every concept must work as ONE still frame, because even video is animated from a single keyframe. No montages, cuts, sequences, split screens, panels or before/after layouts.
- Do not invent brand names, logos or packaging text the brief does not give you.
- medium: "video" only when motion is the point of the idea; otherwise "image".
- Keep it tight: visualPrompt under 80 words, every other field one or two sentences.`

/** Stock-photography phrases stripped from every image prompt before rendering (see util/stock.ts). */
export const STOCK_PHRASES: RegExp[] = [
  /\b(?:with |a |an )?(?:very |extremely )?shallow depth[- ]of[- ]field\b/gi,
  /\b(?:soft |creamy |warm |dreamy )?bokeh(?: lights?| background)?\b/gi,
  /\b(?:softly |slightly |heavily )?(?:soft[- ]focus|blurred|out[- ]of[- ]focus) background\b/gi,
  /\bbackground (?:softly |slightly |heavily )?(?:blurred|out of focus|in soft focus)\b/gi,
  /\bsoft[- ]focus\b/gi,
  /\bgolden[- ]hour(?: light(?:ing)?| glow)?\b/gi,
  /\b(?:cozy|cosy|moody|cinematic|rustic)\b/gi,
  /\bflat[- ]lay\b/gi,
  /\b(?:carefully |beautifully )?styled\b/gi,
  // Image models take placement words literally and pose the subject dead centre.
  /\b(?:perfectly |dead[- ]|neatly |directly )?(?:cent(?:ered|red)|symmetrical(?:ly)?)\b/gi,
]

/** Added to the hero render only: the stronger final model leans glossy and posed without it. */
export function heroPrompt(prompt: string) {
  return `${prompt} Candid, unposed documentary photograph taken in the moment, subject off-centre, natural uneven light, real-world imperfections.`
}

/** True once the brand kit has looked at the brand's own page, so its product description is first-hand. */
function knowsProduct(brand: BrandKit | undefined): brand is BrandKit {
  return Boolean(brand?.productDescription && brand.productDescription !== brand.description)
}

/** The critic numbers its images differently from the hero prompt, so its note is stripped of image numbers before reuse. */
function plainFix(fix: string): string {
  return fix
    .replace(/\bimages? 1\b/gi, 'the last attempt')
    .replace(/\bimages? \d\b/gi, 'the real product')
    .trim()
    .replace(/([^.!?])$/, '$1.')
}

/** What the director and the storyboard are told about the real product. */
function productFacts(brand: BrandKit): string {
  const lines = [clip(brand.productDescription, 600)]
  if (brand.tone) lines.push(`Brand voice: ${brand.tone}`)
  if (brand.palette.length) lines.push(`Brand colours: ${brand.palette.slice(0, 6).join(', ')}`)
  return lines.join('\n')
}

/**
 * Hero render from real product photos (reference images 1..n, then the scene in words).
 * `fix` is what the critic said was wrong with the product in the previous attempt.
 */
export function heroRefPrompt(prompt: string, brand: BrandKit, refs: number, fix?: string) {
  const many = refs > 1
  const never = brand.mustNotInvent.length ? ` Copy from the ${many ? 'photos' : 'photo'}, never make up: ${brand.mustNotInvent.slice(0, 6).join('; ')}.` : ''
  return [
    `${many ? `The ${refs} attached reference photos are real photos` : 'The attached reference photo is a real photo'} of the product: ${clip(brand.productDescription, 500)}`,
    `Make a new photograph of this scene: ${heroPrompt(prompt)}`,
    `The product in the scene is the one in the reference ${many ? 'photos' : 'photo'}, copied exactly: same shape, proportions, colours, materials, controls and printed markings. Do not redesign or simplify it, and do not add, change or misspell any text or logo on it.${never}`,
    `Take only the product from the reference ${many ? 'photos' : 'photo'}: not the background, the lighting, the framing or anything else. Vertical 9:16. No captions, borders, watermarks or added text.`,
    ...(fix ? [`The last attempt (not attached) got the product wrong: ${clip(plainFix(fix), 300)} Fix exactly that.`] : []),
  ].join('\n')
}

export function directorPrompt(brief: string, n: number, video: boolean, brand?: BrandKit) {
  const product = knowsProduct(brand)
    ? `\n\nTHE REAL PRODUCT (from the brand's own page):\n${productFacts(brand)}\n${
        hasProductRefs(brand)
          ? 'The final image is composed from real photos of this product, so it will look exactly like this. In visualPrompt describe the product as it really looks and give it enough of the frame to be recognised. Never restyle, recolour or redesign it.'
          : 'Use this for setting, palette and tone. The final image cannot copy the real product, so do not make the idea depend on its screen, label or wordmark being readable.'
      }`
    : ''
  const medium = video
    ? '\nEvery concept becomes a short video with sound, animated from its keyframe (medium "video"). In "moment", say what happens over a few seconds and what we hear.'
    : '\nVideo is switched off for this run: every concept is a still image (medium "image").'
  return `BRIEF:\n${brief}${product}\n\nGenerate ${n} concepts.${medium}\n\nJSON shape: {"cliches":["..."],"concepts":[{"title":"","hook":"","idea":"","moment":"","axis":"","medium":"image"|"video","visualPrompt":"","whyItWorks":""}]}`
}

export const JUDGE_SYSTEM = `You judge creative work for a brief. You pick the one more likely to win human attention AND deliver the brief.
Judge on: first-second hook, originality, specificity, brief fit. Ignore which option is listed first.
Be decisive. Use the rubric.`

export function compareTextPrompt(brief: string, a: Concept, b: Concept) {
  return `RUBRIC:\n${rubric()}\n\nBRIEF:\n${brief}\n\nOPTION A:\n${describe(a)}\n\nOPTION B:\n${describe(b)}\n\nWhich concept should we make? JSON: {"winner":"A"|"B","reason":"one sentence","confidence":0-1}`
}

// The showdown compares drafts, so it must ignore the same render faults the draft critic ignores.
const SHOWDOWN_NOTE = `These are fast drafts. The winner will be re-rendered on a stronger model that draws text and hands properly.
Do NOT judge garbled text, lettering or anatomy glitches. Judge idea, composition, focal point, lighting and brief fit.`

export function compareImagePrompt(brief: string, a: Concept, b: Concept) {
  return `RUBRIC:\n${rubric()}\n\nBRIEF:\n${brief}\n\n${SHOWDOWN_NOTE}\n\nImage 1 is OPTION A ("${a.title}"). Image 2 is OPTION B ("${b.title}").\nWhich draft should we take to the final render? JSON: {"winner":"A"|"B","reason":"one sentence","confidence":0-1}`
}

/** For scripts/compare.ts: two finished posts, no titles, so the judge can't tell which run made which. */
export function compareFinalPrompt(brief: string) {
  return `RUBRIC:\n${rubric()}\n\nBRIEF:\n${brief}\n\nImage 1 is OPTION A. Image 2 is OPTION B. Both are finished posts for this brief.\nWhich would you rather post? JSON: {"winner":"A"|"B","reason":"one sentence","confidence":0-1}`
}

export const CRITIC_SYSTEM = `You are a ruthless but fair creative critic. You look at the actual image, not the intention.
Flag slop with specific visual evidence. Give fixes that a prompt can actually achieve.
verdict: "ship" if it meets the bar, "revise" if fixable, "kill" if the idea itself does not work.`

/** Drafts come from a fast, cheap model; the winner is re-rendered on a stronger one. */
export type CritiqueStage = 'draft' | 'final' | 'video'

const DRAFT_NOTE = `STAGE: DRAFT. This is a fast, cheap draft. The winner will be re-rendered on a stronger model that draws text and hands properly.
Judge the idea, composition, focal point, lighting and brief fit. Do NOT flag or mark down garbled text, lettering or anatomy glitches at this stage.
Fixes must be things a single-frame image prompt can achieve. Prefer removing distractions over adding elements. Never suggest adding text, captions, labels, panels or montages.`

const FINAL_NOTE = 'STAGE: FINAL. This is the finished render. Judge everything, including text and anatomy.'

const VIDEO_NOTE = `STAGE: VIDEO. The attached images are frames from the finished video, in order: first, middle, last. You cannot hear it.
Judge the video as a whole: does the idea land by the last frame; does the subject stay consistent across frames (no morphing, melting or identity drift); is the last frame strong; would someone keep watching.
Text and anatomy count. Fixes should be about the shot plan: what happens, camera, pacing, the ending.`

const STAGE_NOTE: Record<CritiqueStage, string> = { draft: DRAFT_NOTE, final: FINAL_NOTE, video: VIDEO_NOTE }

/**
 * How the critic treats the product when the brand kit found a real photo of it:
 * 'later' on drafts (the product is only copied from the photo in the final render),
 * 'compare' on the final image and the video (the real photo is attached after the piece).
 */
export type ProductCheck = 'later' | 'compare'

/** The slop flag the critic raises when the product on screen is not the real one. */
export const PRODUCT_MISMATCH = 'Product does not match the real product'

const PRODUCT_LATER = `The product in this draft is drawn from a description, so it will not match the real one; the final render copies it from real photos. Do not flag or mark down how the product itself looks.`

function productCompare(pieces: number) {
  const one = pieces === 1
  return `PRODUCT CHECK: ${one ? 'Image 1 is the piece to critique' : `Images 1 to ${pieces} are the frames to critique`}. Image ${pieces + 1} is a real photo of the product, attached only for comparison: never critique it.
If the product in ${one ? 'Image 1' : 'any frame'} is not recognisably the same product as the real photo (different shape, layout, colours, controls or markings)${one ? '' : ', or it changes from frame to frame'}, set "productMatches" to false, put what differs in "productDiff" in plain words with no image numbers ("the render shows X; the real product has Y"), and add the slop flag "${PRODUCT_MISMATCH}" with the same evidence. If it is the same product set "productMatches" to true. If the product cannot be seen set it to null and do not raise the flag.`
}

// The critic is deliberately NOT shown the image prompt. When it was, it checked the image against the
// prompt word by word and flagged "concept and image disagree" for any detail that differed, even in
// images that delivered the idea (the film brief's best image lost points for a chair facing sideways).
const JUDGE_THE_RESULT = `Judge the image as a finished piece: does it deliver the concept's idea and moment to someone scrolling past?
Details that differ from the concept's description are fine, even better, if the idea still lands.
Flag "Concept and image disagree" only when a viewer would not get the idea from the picture.`

/** `pieces` is how many attached images are the work itself (1 image, or the video's frames); a real product photo may follow them. */
export function criticPrompt(brief: string, c: Concept, version: number, stage: CritiqueStage, product?: ProductCheck, pieces = 1) {
  const productNote = product === 'compare' ? `\n\n${productCompare(pieces)}` : product === 'later' ? `\n${PRODUCT_LATER}` : ''
  const what = product !== 'compare' ? 'the attached image' : pieces === 1 ? 'Image 1' : 'the frames'
  const fields = product === 'compare' ? ',"productMatches":true|false|null,"productDiff":""' : ''
  return `RUBRIC:\n${rubric()}\n\nBRIEF:\n${brief}\n\nCONCEPT:\n${describe(c)}\n\n${JUDGE_THE_RESULT}\n\n${STAGE_NOTE[stage]}${productNote}\n\nVERSION: ${version}\n\nCritique ${what}. JSON: {"score":0-10,"slop":[],"strengths":["..."],"fixes":["..."],"verdict":"ship"|"revise"|"kill"${fields}}
Leave "slop" as [] if there is none. Otherwise each entry is {"flag":"<which rubric slop flag>","evidence":"<what in the image shows it>"}.`
}

export const REVISER_SYSTEM = `You rewrite image prompts to fix specific critique points while keeping what works.
Rules:
- Change at most the two most important things. Keep everything listed under Keep.
- Prefer removing or simplifying over adding. A prompt that grows every round gets worse.
- If the critique says stock-photo composition, generic, or nothing happening: change WHAT is happening (an action in progress, a consequence, one out-of-place detail), not where things sit. Moving the subject off-centre does not fix it.
- Never use stock vocabulary: shallow depth of field, bokeh, soft focus, blurred background, golden hour, cozy, moody, cinematic, rustic, flat lay, styled.
- One single frame. Never add or enlarge text, captions, title cards, labels, clock faces, screens, numbers, signage, panels, split screens or montages. If the critique wants a message spelled out, show it with an object, gesture or composition instead. If the idea currently depends on text, replace that text with a visual.
- Never invent brand names or logos.
- Keep the prompt under 80 words. Be concrete: composition, subject detail, lighting, palette.
Name what you changed in one sentence.`

/** A revision that scored no better than the version it came from, so the reviser tries something else. */
export type FailedAttempt = { changeSummary: string; score: number }

export function revisePrompt(c: Concept, prompt: string, critique: Critique, failed: FailedAttempt[] = []) {
  const tried = failed.length
    ? `\n\nALREADY TRIED FROM THIS PROMPT (did not help, do something different):\n${failed.map((f) => `- ${f.changeSummary} (scored ${f.score}/10)`).join('\n')}`
    : ''
  return `CONCEPT:\n${describe(c)}\n\nCURRENT PROMPT:\n${prompt}\n\nCRITIQUE (score ${critique.score}/10):\nSlop: ${critique.slop.map((s) => `${s.flag} (${s.evidence})`).join('; ') || 'none'}\nKeep: ${critique.strengths.join('; ')}\nFix: ${critique.fixes.join('; ')}${tried}\n\nJSON: {"visualPrompt":"","changeSummary":""}`
}

export const STORYBOARD_SYSTEM = `You are a film director turning one winning still into a short video with sound.
An image-to-video model starts EXACTLY on the still and generates picture and sound together from your shot prompts.
Rules:
- Shot 1 begins on the still as it is: describe what starts moving in it, not a new scene.
- 2 or 3 shots. Each prompt is one concrete shot: what moves, how the camera moves, what changes, and what we hear.
- One continuous moment that builds to a payoff. The last shot lands the idea of the concept and ends on a frame that could be a poster.
- Sound goes in every shot prompt: specific sounds tied to the action (foley, room tone, weather), and a music style only if it helps. No narration or dialogue unless the concept needs one short line, written in lowercase.
- No on-screen text, titles, captions, logos or subtitles. Never invent brand names.
- Avoid what video models get wrong: hands handling small objects, faces turning to camera, crowds, morphing between unrelated places. Prefer motion of light, liquid, fabric, objects, weather and the camera.
- Never use stock vocabulary: shallow depth of field, bokeh, golden hour, cozy, moody, cinematic.
- Keep each shot prompt under 450 characters (the video model rejects longer ones).
- Shot lengths are whole seconds and must sum exactly to SECONDS.`

export function storyboardPrompt(
  brief: string,
  c: Concept,
  seconds: number,
  still?: Critique,
  previous?: { shots: { prompt: string; seconds: number }[]; critique?: Critique },
  brand?: BrandKit,
) {
  // Video models redraw whatever moves. Tell the storyboard to keep the real product still and whole.
  const product = knowsProduct(brand)
    ? `\n\nTHE PRODUCT:\n${productFacts(brand)}\nIt must look in every shot exactly as it does in the still: same shape, colours and markings. Do not turn it to show a side the still does not show, avoid hands operating or covering it closely, and never let it change or be redrawn.`
    : ''
  const notes = still ? `\n\nTHE STILL (critic's notes):\nWorks: ${still.strengths.join('; ') || '-'}\nWeak: ${[...still.slop.map((s) => s.flag), ...still.fixes].join('; ') || '-'}` : ''
  const prev = previous
    ? `\n\nPREVIOUS TAKE (rejected, score ${previous.critique?.score ?? '?'}/10):\n${previous.shots.map((s, i) => `Shot ${i + 1} (${s.seconds}s): ${s.prompt}`).join('\n')}\nCritic: ${[...(previous.critique?.slop.map((s) => `${s.flag} (${s.evidence})`) ?? []), ...(previous.critique?.fixes ?? [])].join('; ') || '-'}\nChange what didn't work; keep what did.`
    : ''
  return `BRIEF:\n${brief}\n\nCONCEPT:\n${describe(c)}${product}${notes}${prev}\n\nSECONDS: ${seconds}\n\nJSON: {"shots":[{"prompt":"","seconds":0}],"changeSummary":"one sentence, only for a re-take"}`
}

/** Single-shot fallback if the storyboard call fails. */
export function motionPrompt(c: Concept) {
  return `${c.idea}. ${c.hook}. Subtle, purposeful camera movement; the key action happens in the first second.`
}

function describe(c: Concept) {
  // Runs saved before concepts had a "moment" still load (scripts/recritique.ts re-scores old runs).
  const moment = c.moment ? `\nMoment: ${c.moment}` : ''
  return `Title: ${c.title}\nHook: ${c.hook}\nIdea: ${c.idea}${moment}\nAxis: ${c.axis}\nMedium: ${c.medium}\nWhy it works: ${c.whyItWorks}`
}
