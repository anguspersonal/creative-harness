import type { BrandKit } from '../brand/kit.ts'
import type { Concept } from '../types.ts'
import type { Shot, Treatment } from './types.ts'

export type Claim = { quote: string; text: string; url: string }

export function claimsOf(kit: BrandKit): Claim[] {
  return (kit as BrandKit & { claims?: Claim[] }).claims ?? []
}

export function kitDigest(kit: BrandKit): string {
  const claims = claimsOf(kit)
  const lines = [
    claims.length
      ? 'True things you may say, word for word:\n' +
        claims.map((c) => `- ${c.text}`).join('\n')
      : '',
    `Product: ${kit.productDescription}`,
    kit.tone ? `Tone: ${kit.tone}` : '',
    kit.mustNotInvent.length
      ? `Must not invent: ${kit.mustNotInvent.join('; ')}`
      : '',
  ]
  return lines.filter(Boolean).join('\n')
}

export function briefForLlm(briefText: string, kit: BrandKit): string {
  return `${briefText.trim()}\n\nBRAND KIT:\n${kitDigest(kit)}`
}

export const TREATMENT_SYSTEM = `You are a commercial film director. You turn \
one approved concept into a short story told in a few shots: a silent \
vertical (9:16) social film of 12 to 20 seconds. A stranger watches it once, \
with the sound off, and must be able to say what happened and why.

Plan the story first, then the shots. Someone wants something small and \
concrete. Something gets in the way. Something changes, and we see what \
caused it. The last picture pays it off. Write this as the spine before you \
write a single shot.

Every shot is made by composing one still image from reference photos and \
then animating it for a few seconds, so each shot must work as one strong \
frame plus one simple movement.

In the shots, write what the camera sees, never what it means. Image models \
draw the words you give them: concrete places, objects, bodies, light. No \
metaphors, no montages, no split screens, no cuts inside a shot.`

const RULES = `RULES (every one is checked):
S1. Shot 1 is the hook: something visibly happens in its first second.
S2. One event per shot. Shot durations (2.5 to 6 seconds each) total 12 to \
20 seconds.
S3. The product's wordmark may be readable in at most ONE shot, marked \
product "hero": the product fills at least a quarter of the frame height and \
faces the camera square on. In "present" shots the product is angled away, \
partly hidden or out of focus, so no text on it can be read. "absent" means \
the product is not in the frame.
S4. No signage, posters, screens, phone displays, books, captions or any \
other readable text in any scene. Nobody speaks to or looks into the camera.
S5. If "Product allowed" is no, every shot is product "absent". The film \
shows the human moment; the brand arrives on the end card. Never describe \
what the product looks like.
S6. Never invent anything listed under "Must not invent".
S7. Nothing happens without a cause a viewer can see. Each shot follows from \
the shot before. "why" names that cause and what the subject wants, \
concretely. Weak: "a pigeon pecks a sealed carton". Strong: "oat milk has \
spilt from a knocked carton and the pigeon wants the puddle".
S8. The product is in the place for a reason and someone uses it. It is never \
placed for the camera, and never held label-square to the camera in casual \
use.
S9. State carries over. Dirt, clothes, props, place and time of day stay as \
they are until an action changes them. "state" says what is visibly true \
at the start of the shot (for example "her hands are still black with oil").
S10. A shot may carry a super only if a whole third of its frame is one \
plain surface with no face, head, hand, product or hard edge in it. Name \
that third in textZone and name the surface in the setting. If no shot has \
that, choose voice or cards.
S11. Each spoken line adds what the picture cannot show: a name, a time, a \
reason, a stake. If the picture says it, the shot plays silent. Silence is \
allowed. A shot with a line gives lineWhy: what the line adds.
S12. Write shots the camera can make. No close shot of fingers at fine \
work. Hands hold, lift, pour or rest, at medium distance or partly out of \
frame. A close shot is of the product or of a face.

STORY RULES (a stranger reads the film cold, with only what is on screen):
T1. Write the spine first. who: the person in 3 to 8 words. want: one small, \
concrete thing they want, visible in shot 1. obstacle: what goes wrong or \
stands in the way, on screen. turn: what changes, and the cause a viewer \
sees. payoff: the last picture and what the viewer now knows. logline: the \
whole story in one sentence, at most 25 words.
T2. brandRole says what the product does in the story: "cause" (it makes the \
turn happen), "contrast" (it is the punchline by contrast), "prize" (it is \
what the person wants) or "tool" (they use it to get past the obstacle). \
Being in the frame is not a role.
T3. One beat per shot. The first shot is "setup" and the last is "payoff". \
Exactly one shot is the "turn". Shots between are "problem". Beats run in \
that order. If only three shots survive, setup, turn and payoff still tell \
the story.
T4. Everything the story needs is on screen. If a viewer must know a fact, \
a shot shows it. No fact lives only in "why" or "state": the viewer never \
reads them.
T5. Every person, prop and product in a later shot is seen arriving, or is \
already in an earlier shot. Nothing appears from nowhere.
T6. The setup shows why the product is there before the turn needs it.
T7. If a producer's note says the viewer lacks something, show that thing. \
Never answer a story note with a new prop for decoration.

FIELDS:
- spine: the plan above (T1, T2), written before the shots.
- beat: "setup", "problem", "turn" or "payoff" (T3).
- cast: the main subject that appears in two or more shots: a fictional \
person, an animal or an object (not the product). null only when nothing \
recurs. description, in about 50 words: for a person, age, build, skin, \
face, hair, one distinctive accessory and a full outfit with colours; for an \
animal or object, species or kind, size, markings, materials and colours. \
Never a real or famous person. It looks the same in every shot.
- conceit: the ONE deliberate break from real life the film rests on, or \
null if the film is entirely realistic.
- location: a short label for the place (e.g. "depot yard"). Consecutive \
shots in the same place use the same label.
- textZone: required when the shot has a super: "upper", "lower" or \
"centre", the calm area where the words will sit.
- look: one sentence: light source, lens, colour grade.
- setting: the place, concrete and physical. action: the one event.
- motion: exactly one camera move plus one subject action that fits the \
duration.
- words.system: cast the words now, not after. "voice": every word is \
spoken and the only text on screen is the end card. "space": at most two \
supers, each on a shot composed for it (S10). "cards": words sit on \
typeset cards between shots, never over picture. words.why: one sentence.
- line: optional narration for this shot, at most 12 words. lineWhy: \
what it adds that the picture cannot show.
- super: optional on-screen words, at most 5, only with words.system \
"space".
- sound.mode: "narrator" (a voice reads the lines), "supers" (words on \
screen, no voice) or "none". voice: one line on the voice. musicStyles: 1 to \
3 short style tags.
- endLine: at most 6 words, shown on the end card under the brand name.`

export const LOCKED_RULE =
  'The words are fixed. Use every line once, in order, word for word. ' +
  'You direct pictures to them. You write no lines.'

function lockedBlock(lines?: string[]): string {
  if (!lines?.length) return ''
  const rows = lines.map((l, i) => `${i + 1}. ${l}`).join('\n')
  return [
    '',
    'SUPPLIED WORDS (spoken by the narrator):',
    rows,
    LOCKED_RULE,
    'Put each line in the "line" field of the shot it plays over; a shot ' +
      'may carry more than one line, in order. Shot lengths follow the ' +
      'words, about 2.6 words a second; the 12-word line cap and the 12 ' +
      'to 20 second total do not apply. words.system is "voice". No supers.',
    '',
  ].join('\n')
}

function redoBlock(note?: string, previous?: unknown): string {
  if (!note) return ''
  return [
    '',
    'YOUR LAST TREATMENT:',
    JSON.stringify(previous),
    '',
    'THE PRODUCER SENT IT BACK. Rewrite it, fixing exactly these notes:',
    note,
    '',
  ].join('\n')
}

export function treatmentPrompt(a: {
  brief: string
  concept: Concept
  note?: string
  previous?: unknown
  productAllowed: boolean
  shots: number
  transcript?: string[]
}): string {
  const c = a.concept
  const extra = lockedBlock(a.transcript) + redoBlock(a.note, a.previous)
  return `BRIEF:
${a.brief}

APPROVED CONCEPT:
Title: ${c.title}
Hook: ${c.hook}
Idea: ${c.idea}
Moment: ${c.moment}

Shot count: ${a.shots}
Product allowed: ${a.productAllowed ? 'yes' : 'no'}
${extra}
${RULES}

JSON shape: {"spine":{"who":"","want":"","obstacle":"","turn":"",\
"payoff":"","logline":"","brandRole":"cause"|"contrast"|"prize"|"tool"},\
"cast":{"name":"","description":""}|null,"conceit":""|null,\
"look":"","sound":{"mode":"narrator"|"supers"|"none","voice":"",\
"musicStyles":[""]},"words":{"system":"voice"|"space"|"cards",\
"why":""},"shots":[{"id":"s1","beat":"setup"|"problem"|"turn"|"payoff",\
"size":"wide"|"medium"|"close"|\
"insert","location":"","setting":"","state":"","action":"","why":"",\
"product":"hero"|"present"|"absent","motion":"","line":"","lineWhy":"","super":"",\
"textZone":"upper"|"lower"|"centre","durationS":4}],"endLine":""}`
}

export function castSheetPrompt(cast: NonNullable<Treatment['cast']>) {
  return (
    'Character reference sheet of one fictional subject: ' +
    `${cast.description} ` +
    'Four views of the SAME subject side by side on a plain light grey ' +
    'studio background, identical outfit in each: full body front view, ' +
    'full body three-quarter view, full body left profile, and a ' +
    'head-and-shoulders face close-up. Even soft studio light, ' +
    'photorealistic, natural skin texture, no text, no labels.'
  )
}

export function locationSheetPrompt(
  location: string,
  settings: string[],
  look: string,
) {
  return (
    `Empty location plate of one place: ${location}. ` +
    `${[...new Set(settings)].join(' ')} ` +
    'Eye-level wide view of the whole place, natural light as described. ' +
    `Look: ${look} ` +
    'The place is empty: no people, no animals, no product, no packaging. ' +
    'No text, no logos, no signs with lettering, plain blank surfaces ' +
    'where a sign would be. Photorealistic.'
  )
}

const SIZE_WORDS: Record<Shot['size'], string> = {
  close: 'Close-up',
  insert: 'Insert shot (tight detail)',
  medium: 'Medium shot',
  wide: 'Wide shot',
}

function productClause(shot: Shot, index: number, description: string) {
  const keep =
    `Image ${index} is the product: ${description} Keep it identical to ` +
    `Image ${index}: same shape, colours, materials and label layout.`
  if (shot.product === 'hero') {
    return (
      `${keep} The product faces the camera square on and fills at least ` +
      'a quarter of the frame height. Copy its wordmark letter for letter ' +
      `from Image ${index}; never mirror or rewrite it.`
    )
  }
  return (
    `${keep} The product is small in the frame and out of focus, or ` +
    'turned side-on, or cropped by the frame edge, so no text or label ' +
    'on it can be read. Its front label never faces the camera.'
  )
}

const ZONE_WORDS: Record<NonNullable<Shot['textZone']>, string> = {
  centre: 'centre',
  lower: 'lower third',
  upper: 'upper third',
}

function zoneClause(shot: Shot): string {
  if (!shot.super || !shot.textZone) return ''
  const zone = ZONE_WORDS[shot.textZone]
  const surface = shot.setting.split(/[.;]/)[0]?.trim() || 'a plain wall'
  return (
    `The ${zone} of the frame is only the plainest surface of this ` +
    `place (${surface}): empty, even, out of focus. No face, head, hand, ` +
    'product or edge enters it.'
  )
}

export function framePrompt(a: {
  castIndex?: number
  continuityIndex?: number
  locationIndex?: number
  look: string
  productDescription: string
  productIndex?: number
  shot: Shot
}): string {
  const s = a.shot
  const parts: string[] = []
  if (a.castIndex) {
    parts.push(
      `Image ${a.castIndex} is a character reference sheet. Keep the ` +
        'character identical to it: same face, age, hair, markings, ' +
        'accessories and outfit. It is one character, shown once.',
    )
  }
  if (a.productIndex) {
    parts.push(productClause(s, a.productIndex, a.productDescription))
  } else {
    parts.push('No branded product or packaging appears.')
  }
  if (a.locationIndex) {
    parts.push(
      `Image ${a.locationIndex} is the place. Keep its architecture, ` +
        'surfaces, light and colour. Choose a new camera position for ' +
        'this shot and do not copy its framing. Add nothing from it that ' +
        'the shot does not name.',
    )
  }
  if (a.continuityIndex) {
    parts.push(
      `Image ${a.continuityIndex} is an earlier shot from the same film. ` +
        'Keep the place, light, colour grade and any recurring subject ' +
        'identical to it. New shot:',
    )
  }
  parts.push(`Scene: ${SIZE_WORDS[s.size]}. ${s.setting} ${s.action}`)
  if (s.state) parts.push(`Carried over: ${s.state}`)
  const zone = zoneClause(s)
  if (zone) parts.push(zone)
  parts.push(
    'No signage, posters, screens, captions, logos or readable text ' +
      'anywhere else in the scene. Nobody looks into the camera.',
  )
  parts.push(
    'Photorealistic vertical 9:16 film still, a real moment caught ' +
      `mid-action. ${a.look}`,
  )
  return parts.join(' ')
}

export function motionPrompt(shot: Shot): string {
  const keep =
    shot.product === 'absent'
      ? 'Keep faces and every object unchanged.'
      : 'Keep faces, the product and its label unchanged.'
  const zone =
    shot.super && shot.textZone
      ? ` Nothing moves into the ${ZONE_WORDS[shot.textZone]}.`
      : ''
  return (
    `${shot.motion} ${keep}${zone} No text appears. ` +
    'Natural, physical motion.'
  )
}
