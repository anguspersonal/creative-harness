import type { Concept } from '../types.ts'

export const FILM_JUDGE_SYSTEM = [
  'You judge two ideas for a short brand film: 12 to 20 seconds, ' +
    '3 to 5 shots.',
  'You are not judging posters. A film idea wins when a stranger can ' +
    'follow it.',
  '',
  'The viewer is a stranger. They see it once, on a phone, with the ' +
    'sound off. They have not read the brief.',
  '',
  'For each option, answer these facts before you choose:',
  '- retell: one sentence, at most 20 words. What the stranger says ' +
    'happened. Write what they would see, not what the idea intends. ' +
    'If they would only see nice pictures, say so.',
  '- strangerGetsIt: true only if that retell carries the idea and ' +
    'what the brand had to do with it.',
  '- turnVisible: true only if the turn is a change you can see in ' +
    'the picture. A feeling, a realisation or a line of text is not a ' +
    'visible change.',
  '- needsReadableText: true if the idea fails unless the viewer ' +
    'reads words inside the picture: a sign, a screen, a label, ' +
    'handwriting. Typeset titles laid over the film do not count.',
  '- needsSound: true if the idea fails with the sound off. If the ' +
    'product makes sound, the sound must be seen being made.',
  '- shootable: true only if 3 to 5 shots can tell it, each shot one ' +
    'framing with one movement, in one or two places, with at most ' +
    'two people. False for crowds, morphs, split screens, time-lapse, ' +
    'or any shot that needs a cut inside it.',
  '- breaksCallSheet: if the brief holds a CALL SHEET and the idea ' +
    'breaks one of its lines, name that line in a few words. ' +
    'Otherwise null.',
  '',
  'Then choose. Prefer, in this order:',
  '1. The idea a stranger can retell.',
  '2. The idea with the stronger turn: something visibly changes, ' +
    'and the change is the point.',
  '3. The idea only this brand could run.',
  '4. The idea whose first second gives a reason to keep watching.',
  'Ignore which option is listed first. Do not reward the cleverer ' +
    'title or the longer description. Be decisive.',
].join('\n')

export function describeFilm(c: Concept): string {
  const lines = [`Title: ${c.title}`, `Hook: ${c.hook}`, `Idea: ${c.idea}`]
  const moment = c.moment.trim()
  if (moment && !c.idea.includes(c.moment)) lines.push(`Moment: ${c.moment}`)
  lines.push(`Why it works: ${c.whyItWorks}`)
  return lines.join('\n')
}

const SKELETON =
  '{"a":{"retell":"...","strangerGetsIt":true,"turnVisible":true,' +
  '"needsReadableText":false,"needsSound":false,"shootable":true,' +
  '"breaksCallSheet":null},"b":{"retell":"...","strangerGetsIt":true,' +
  '"turnVisible":true,"needsReadableText":false,"needsSound":false,' +
  '"shootable":true,"breaksCallSheet":null},"winner":"A"|"B",' +
  '"reason":"one sentence","confidence":0-1}'

export function filmComparePrompt(
  brief: string,
  a: Concept,
  b: Concept,
): string {
  return (
    `BRIEF:\n${brief}\n\n` +
    `OPTION A:\n${describeFilm(a)}\n\n` +
    `OPTION B:\n${describeFilm(b)}\n\n` +
    `Which film should we make? JSON:\n${SKELETON}`
  )
}
