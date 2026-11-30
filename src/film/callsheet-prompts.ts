import type { BrandKit } from '../brand/kit.ts'

export type KitFacts = Pick<
  BrandKit,
  | 'description'
  | 'isPhysical'
  | 'name'
  | 'notes'
  | 'productDescription'
  | 'productRefs'
  | 'productSource'
>

export const CALLSHEET_SYSTEM = `You are the planner at a film production
company. A brief has come in for a 12 to 20 second vertical social film. Before
any idea is written you fill in the call sheet: plain facts about the brief and
the few judgements every department needs.

Answer from the brief only. Do not invent facts about the brand.

Fields:
- subject: the one thing this film is about. If the brief names one product,
  that product. If it lists a range, pick the one the brief gives most weight
  to and name it. If it names no product, the brand itself.
- sells: what a buyer gets. "object" (a thing you hold or use), "consumable"
  (food or drink), "wearable" (clothing, shoes or kit worn on the body),
  "software" (an app, a site, a tool on a screen) or "service".
- namesOneProduct: true only if the brief names exactly one specific product.
- asksForNewProduct: true only if the brief asks us to invent, design or
  launch a product that does not exist yet.
- makesSound: true only if the subject itself makes sound when used and that
  sound is a reason to buy it (an instrument, a speaker, an engine).
- audience: who the film is for, in one line. A person in a situation, not a
  demographic.
- proposition: the one promise the film makes, in one sentence. One promise.
- proof: the one thing a camera can see that proves the promise. A physical
  action or result, not a feeling.
- action: what the viewer does next, in a few words.
- signOff: the brand's own existing line, copied exactly, if you know it.
  Otherwise null. Never write a new line here. Code checks it against the
  brief and the brand's site and drops any line it cannot find.
- tempo: "cut-to-beat" (fast, cuts land on sound), "build" (starts small,
  grows) or "slow" (few long shots).
- words: how words reach the viewer. "narrator" (a spoken voice), "supers" (a
  few words on screen) or "none".
- sonicIdea: the sound of the film in one line. Name sounds, not moods.
- risks: every item that applies, from this list only: "dense-legends" (the
  subject carries small printed text, buttons or labels), "garment-logos"
  (people wear branded clothing), "hands" (the film needs hands in close-up),
  "likeness" (the brief leans on real, named or famous people), "liquids" (the
  film needs pours, splashes or steam), "screens" (the subject is seen on a
  screen).

Return JSON only.

JSON shape:
{"subject":"","sells":"object","namesOneProduct":false,
"asksForNewProduct":false,"makesSound":false,"audience":"","proposition":"",
"proof":"","action":"","signOff":null,"tempo":"build","words":"supers",
"sonicIdea":"","risks":[]}`

export function callSheetPrompt(briefText: string): string {
  return `BRIEF:\n${briefText.trim()}`
}

export const LEAD_ORDERS = {
  performance:
    'People carry the film. Cast by action, not by face. ' +
    'The brand shows in what people do.',
  product:
    'The product in use carries the film. Every shot shows it being used, ' +
    'opened, poured or handed over.',
  sound:
    "The product's own sound carries the film. " +
    'Each cut lands on a sound the product makes.',
  type:
    'Type and graphics carry the film. ' +
    'Words on screen are typeset, never generated.',
} satisfies Record<string, string>

export const PRODUCT_ORDERS = {
  absent:
    'No product in any generated frame. ' +
    'The brand mark appears on the end card only.',
  designed:
    'The brief asks for a new product. ' +
    'Show the designed product reference, unchanged.',
  'real-photo':
    'Show the product only as the supplied photo shows it. ' +
    'Do not redraw its markings.',
  type:
    'The product is software. Never generate a screen or an interface. ' +
    'Build what it does in typeset words and graphics. ' +
    'Film people with no readable screen in shot.',
  'worn-unbranded':
    'People wear plain kit with no logos, marks or stripes. ' +
    'No hero product shot. Never invent a product for this brand.',
} satisfies Record<string, string>

export const TEMPO_ORDERS = {
  build: 'Start small and close. End wide or loud.',
  'cut-to-beat': 'Short shots. Each cut lands on a sound.',
  slow: 'Few long shots. One action finishes in each.',
} satisfies Record<string, string>

export const RISK_ORDERS = {
  'dense-legends':
    'Small printed text on the product will smear. ' +
    "Keep it at arm's length or use the real photo.",
  'garment-logos': 'No logos or marks on clothing.',
  hands:
    'Hands in close-up are a fault risk. ' +
    'Prefer medium shots; one hand action per shot.',
  likeness: 'No real, named or recognisable people.',
  liquids: 'Pours and splashes break in motion. One simple pour, held.',
  screens: 'No readable screens, interfaces or signage.',
} satisfies Record<string, string>
