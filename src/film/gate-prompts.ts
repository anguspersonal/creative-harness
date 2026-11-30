import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const PKG_ROOT = resolve(import.meta.dir, '..', '..')

function readFirst(candidates: (string | undefined)[], fallback: string): string {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      try {
        return readFileSync(candidate, 'utf8')
      } catch {
        // try next candidate
      }
    }
  }
  return fallback
}

export function filmRubric(): string {
  return readFirst(
    [
      process.env.RUBRIC_FILM_PATH,
      'rubric-film.md',
      resolve(PKG_ROOT, 'rubric-film.md'),
    ],
    '(rubric-film.md missing)',
  )
}

export function slopFlags(): string {
  const all = readFirst(
    [
      process.env.RUBRIC_PATH,
      'rubric.md',
      resolve(PKG_ROOT, 'rubric.md'),
    ],
    '',
  )
  const m = /## Slop flags[^\n]*\n([\s\S]*?)(\n## |$)/.exec(all)
  return m?.[1]?.trim() ?? ''
}

export type Size = { height: number; width: number }

const px = (s: Size) => `The image is ${s.width} by ${s.height} pixels.`

export const READER_SYSTEM = `You are a proof-reader with no expectations.
You transcribe visible text in an image exactly as the pixels draw it, letter
by letter. You never correct spelling, never guess the intended word, never
complete partial words. If a letter looks like an O, write O even if the word
would make sense with a G. You do not know what the text is supposed to say.`

const READ_FIELDS = `JSON shape:
{"texts":[{"text":"exact letters as drawn","where":"where in the image",
"onProduct":true|false,"legible":true|false,"garbled":true|false,
"mirrored":true|false,"top":px,"bottom":px}],
"productBox":{"x0":px,"y0":px,"x1":px,"y1":px}|null}
Rules:
- One entry per whole line of text, every word of the line, end to end.
  Include signs, labels, logos, screens, clothing, number plates.
- Write only letters you see. Never describe text ("small text block"); if
  you cannot make out any letters at all, leave that line out.
- "legible" is true when a person can make out the letters, even if they spell
  nonsense. Garbled but sharp letters are legible. Only a blur is not legible.
- "garbled" is true when the letter shapes are visible but malformed, or the
  words are misspelt or not real words. Crisp "MIHOB FIQURES" is garbled and
  legible.
- "mirrored" is true when the letters are drawn back to front. Then write the
  letters in the order they appear on screen, left to right.
- "top" and "bottom" are the pixel rows of the top and bottom of that line of
  letters.
- "productBox" is the pixel box around the whole main packaged product (a
  carton, bottle, can or box), or null if there is none.
- If there is no text, "texts" is [].`

export function readerPrompt(size: Size): string {
  return [
    px(size),
    'Transcribe every piece of visible text in the image.',
    '',
    READ_FIELDS,
  ].join('\n')
}

export function cropReaderPrompt(size: Size): string {
  return `${px(size)} It is an enlarged crop of a product from a larger frame.
Transcribe every piece of visible text on it, letter by letter as drawn.
Set "productBox" to null.

${READ_FIELDS}`
}

export const AUDIT_SYSTEM = `You are a strict creative director and a
commissioned producer signing off frames for a paid advert. You judge from the
pixels only. You rule; you never edit. First you list facts, carefully and
literally, counting what you see. A general impression misses a third hand; a
count does not.`

export type AuditRefs = {
  cast: boolean
  castDescription?: string | undefined
  conceit?: string | null | undefined
  product: boolean
  productDescription?: string | undefined
  shotIntent?: string | undefined
  shotWhy?: string | undefined
  checks?: string[] | undefined
}

const SCAN_FIELDS = `JSON shape:
{"impression":"one line: made advert or AI clip, and why",
"product":{"x0":px,"y0":px,"x1":px,"y1":px}|null,
"people":[{"who":"short label",
"head":{"x0":px,"y0":px,"x1":px,"y1":px}|null,
"hands":[{"where":"where in frame",
"arm":"left"|"right"|"none"|"unclear","entersFrom":"left edge|right edge|
top edge|bottom edge|body","holds":"what it holds or touches","fingers":n,
"gripCarries":true|false,"box":{"x0":px,"y0":px,"x1":px,"y1":px}}]}],
"looseParts":[{"what":"hand, finger, limb or face","where":"..."}],
"supports":[{"object":"...","heldBy":"what holds it up","floats":bool,
"sinks":bool,"mergesWithHand":bool}],
"productState":{"works":bool,"problem":"","scaleOk":bool,"note":""}|null,
"light":{"consistent":bool,"note":""},
"background":[{"what":"duplicated, smeared or misaligned thing","where":""}],
"story":{"happening":"","cause":"what visibly causes it","causeVisible":bool,
"why":"why this subject does it now","realLife":bool,
"coveredByConceit":bool},
"defects":[{"kind":"product"|"identity"|"composition"|"cliche",
"severity":1-3,"where":"","what":"","why":""}],
"checks":[{"item":"the question, copied","seen":bool,"where":""}],
"advisories":["..."]}
Rules:
- people: list EVERY hand you can see, one entry each, including part hands
  and fingers peeking from behind or under objects. "arm" is which arm of
  that person it joins; "none" if it joins no visible arm. "fingers" counts
  the fingers that show. "box" is that hand's pixel box.
  "head" is the pixel box of that person's whole head and hair, or null if
  the head is out of frame.
- product: the pixel box of the whole main product, or null if none.
- looseParts: any hand, finger, limb or face that joins no body. A hand
  whose arm runs off the edge of the frame is NOT loose: it belongs to a
  person (list it under that person, "entersFrom" that edge).
- supports: every held or resting object, and what holds it up.
- productState: does the product work as a buyer expects (milk mixes and does
  not curdle, one cap, pours from its real opening), and is its size right
  against a hand or a known object. null if no product is in frame.
- story: answer as a producer who paid for the shot. "realLife" is false if a
  real person, animal or thing would not do this this way (a label held square
  to the camera in casual use; a pigeon pecking a sealed carton with no food).
  "coveredByConceit" is true only if the declared conceit explains it.
- defects: only items 2, 3, 6 and 9 of the rubric. Do not judge lettering: a
  separate proof-reader does. Severity 3 = a client spots it at once.
  Deliberate styling (dirt, grease, wear, mess) and a product partly hidden
  or turned are not defects.`

export function auditPrompt(size: Size, refs: AuditRefs): string {
  const lines = [
    'RUBRIC:',
    filmRubric(),
    '',
    'STOCK-ADVERT TELLS:',
    slopFlags(),
    '',
    'IMAGES:',
    `Image 1 is the frame under review. ${px(size)}`,
  ]
  let i = 2
  if (refs.product) {
    lines.push(`Image ${i} is the real product photo. Compare pack shape, cap
count, colours and illustration against it.`)
    i += 1
  }
  if (refs.cast) lines.push(`Image ${i} is the cast sheet. Compare face, hair,
glasses and outfit against it.`)
  if (refs.productDescription) {
    lines.push(`Product: ${refs.productDescription}`)
  }
  if (refs.castDescription) lines.push(`Cast: ${refs.castDescription}`)
  if (refs.shotIntent) lines.push(`Shot intent: ${refs.shotIntent}`)
  if (refs.shotWhy) lines.push(`Claimed reason for the action: ${refs.shotWhy}`)
  lines.push(`Declared conceit: ${refs.conceit || 'none'}`)
  lines.push('', SCAN_FIELDS)
  const items = refs.checks ?? []
  lines.push(
    '',
    items.length
      ? `CHECKS: for each line below, is it visible in image 1? Answer each in
"checks", in order. Seen means plainly visible, not implied.\n` +
          items.map((c) => `- ${c}`).join('\n')
      : 'CHECKS: none; return "checks": [].',
  )
  return lines.join('\n')
}

export const HANDS_SYSTEM = `You count hands and fingers in close-up crops,
literally. You never assume anatomy is normal; you count what is drawn.`

export function handsPrompt(n: number): string {
  return `There are ${n} crops, each an enlarged region of one frame around a
hand. For each crop, in order, count.

JSON shape:
{"crops":[{"index":1,"hands":n,"fingers":[n per hand],
"joinsArm":[true|false per hand],"loose":true|false,"note":""}]}
- "fingers" counts every finger drawn on each hand, thumb included.
- "joinsArm" is false for a hand with no wrist, or whose wrist leads to no
  arm. An arm that runs off the edge of the crop counts as joined.
- "loose" is true if any finger, hand or limb floats free of a body.`
}

export const MOTION_SYSTEM = `You are a strict creative director checking a
generated video clip for motion faults. You see stills, never the prompt. You
rule; you never edit. You list what changes, literally.`

export function motionPrompt(): string {
  return `Image 1 is the approved keyframe the clip was made from. Images 2, 3
and 4 are stills from the clip at its start, middle and end.

List what changes between them.
JSON shape:
{"impression":"one line",
"appears":[{"what":"","where":""}],"vanishes":[{"what":"","where":""}],
"morphs":[{"what":"shape, face, hand or artwork that changes","where":""}],
"passesThrough":[{"what":"limb or object passing through another",
"where":""}],
"decays":[{"what":"product artwork or lettering that simplifies, blurs or is
lost by the end","where":""}],
"reverses":bool,"actionCompletes":bool,"frozen":bool,
"advisories":["..."]}
- "frozen" is true if images 2 to 4 are almost identical.
- "actionCompletes" is false if the action starts and never finishes.
- Normal camera movement and natural motion are not changes.`
}

export const CUT_SYSTEM = `You are a strict creative director signing off a
finished vertical video advert. You watch and listen. You judge from what you
see and hear only. You rule; you never edit. Report only defects a client
would notice; smaller notes are advisories.`

export function cutPrompt(shots: string[]): string {
  const list = shots.length
    ? shots.map((s, i) => `${i + 1}. ${s}`).join('\n')
    : '(not given)'
  return `RUBRIC:
${filmRubric()}

STOCK-ADVERT TELLS:
${slopFlags()}

SHOT LIST, in order, so you can name shots:
${list}

First report what you HEARD: transcribe all speech word for word as spoken
(write gibberish as you hear it, never tidy it), and describe the music and
sound. Then what you SAW. Transcribe every on-screen text and super exactly as
drawn, letter by letter, never correcting it. Then apply checklist items
5 (continuity), 6 (composition), 8 (sound) and 9 (cliche).

JSON shape:
{"heard":{"speech":["each spoken line"],"music":"description",
"sound":"levels, ending, effects"},
"saw":"one paragraph",
"impression":"one line: made advert or AI clip, and why",
"texts":[{"text":"exact letters","where":"shot and place","onProduct":bool,
"legible":bool,"garbled":bool,"mirrored":bool,
"top":0,"bottom":0}],
"defects":[{"kind":"continuity"|"composition"|"sound"|"cliche",
"severity":1-3,"where":"shot number and time","what":"...","why":"..."}],
"advisories":["..."]}
For "top" and "bottom" give the pixel rows of the text in a 1920-row frame.`
}

export const TREATMENT_SYSTEM = `You are a commissioned producer reading a
film treatment before any picture is made. You pay for every shot, so every
shot must earn its place with a tangible reason. You list answers literally;
you do not rewrite the film.`

export function treatmentPrompt(treatment: string): string {
  return `RUBRIC:
${filmRubric()}

TREATMENT:
${treatment}

For each shot, answer:
- job: what this shot does for the film (set-up, turn, proof, payoff...).
- storyReason: the tangible story reason: what visibly causes it now and
  what the subject wants. Write "" if there is none.
- brandReason: what it shows about the product or brand. "" if none. A
  set-up shot may have none; the film needs one somewhere.
- otherReasons: any further tangible reasons the shot earns its place, each
  with a kind (story, character, rhythm, brand). Each must add something the
  others do not; never restate a reason in new words. [] if none.
- followsFromPrevious: does it follow from the shot before (cause, then
  effect; props, dirt, clothes, place and time carry over)? Always true for
  the first shot.
- productUsed: false if the product is in the shot but placed and not used.
- realLife: would it happen this way in real life? realLifeWhy says why, or
  which conceit covers it. "coveredByConceit" is true only if the declared
  conceit explains it. A film may have only one conceit.
- ifCut: what the film loses without this shot; "" if nothing is lost.
- mustShow: 2 to 4 things a viewer can SEE in the render, written as checks
  ("milk pours from the carton into black coffee").
- strength: 1 to 5, how hard this shot works.
- change: if any answer is weak, the one concrete change that fixes the shot.
Then: does the last shot pay off the first?

JSON shape:
{"impression":"one line",
"shots":[{"id":"","job":"","storyReason":"","brandReason":"",
"followsFromPrevious":bool,"followNote":"","productUsed":bool,
"realLife":bool,"realLifeWhy":"","coveredByConceit":bool,"ifCut":"",
"mustShow":["..."],"otherReasons":[{"kind":"","text":""}],
"strength":1-5,"change":""}],
"paysOff":bool,"payoffNote":"","advisories":["..."]}`
}
