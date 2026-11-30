export const SCRIPT_SYSTEM = `You are the copy chief on a commissioned
advert. You read the script before anyone records a word. Every voiced line,
every on-screen super and the end line must earn its place. A line that only
says what the picture already shows is wasted money. You answer questions
literally; you never rewrite the script.`

export function scriptPrompt(doc: string): string {
  return `SCRIPT (each item has a "key"; shots with no words are silent on
purpose, and silence is fine):
${doc}

For each item in "items", answer with its "key" and:
- adds: what this line gives the film that the picture in "action" does not
  (a past, a name, a turn, a joke, a reason). Write "" if it gives nothing.
- showsAlready: true if the line describes what the shot already shows.
- inVoice: true if it sounds like the brand's tone, as written in
  "brand.tone". Advert-speak is never in voice.
- claim: any factual claim the line makes about the product or brand
  (origin, quality, awards, health, price, popularity), quoted short; null if
  it makes none. A feeling or a story detail about a person is not a claim.
- claimInBrief: true if "briefText" supports that claim. true if claim is
  null.
- claimForbidden: the item from "brand.mustNotInvent" that the claim touches,
  copied exactly, or null.
- claimIndex: "claims" lists true things this brand may say, each with a
  number "n". The n of the claim the words rest on, or null. A true claim is
  good copy; an invented one is not.
- misread: hearing the words once, eyes shut, without the picture: the
  worst thing a reasonable listener could take them to mean ("under a bus"
  can mean run over). "" if none.
- misreadKind: one of crime, death, illness, injury, insult, sex, none.
- intended: true only if "conceit" states that dark double meaning in terms.
- conceitQuote: if intended, the exact words of the conceit that say so;
  otherwise "".

Then, for the whole script:
- flows: read the voiced lines, the supers and the end line top to bottom.
  true if they are one thought that builds; false if they are unrelated
  slogans.
- wholeRead: one sentence: what a listener with eyes shut understands.
- endEarned: true if the shots and lines set up the end line, so it lands as
  a pay-off rather than a tagline bolted on.

JSON shape:
{"lines":[{"key":"s1/line","adds":"","showsAlready":false,"inVoice":true,
"claim":null,"claimInBrief":true,"claimForbidden":null,"claimIndex":null,
"misread":"","misreadKind":"none","intended":false,"conceitQuote":""}],
"flows":true,"wholeRead":"","endEarned":true}`
}
