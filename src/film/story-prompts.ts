import type { ColdRead, StoryView } from './story.ts'
import type { Spine } from './types.ts'

export const READER_SYSTEM = `You are a stranger watching a short silent \
advert on your phone, once, with the sound off. You know nothing about the \
brand or the people who made it. You report only what you saw. You never \
guess what the makers meant, and you never fill a gap with a likely story.

If you cannot tell something, say "I cannot tell". That is a good answer. \
A made-up answer is a bad one.`

function viewText(v: StoryView, stills: boolean): string {
  const rows = v.shots.map((s, i) => {
    const parts = [`Shot ${i + 1}.`]
    if (!stills) parts.push(`Place: ${s.setting}`, `What happens: ${s.action}`)
    if (s.line) parts.push(`A voice says: "${s.line}"`)
    if (s.super) parts.push(`Words on screen: "${s.super}"`)
    return parts.join(' ')
  })
  const head = stills
    ? 'The stills above are the shots of the film, in order. With them:'
    : 'This is everything on screen, in order:'
  return [
    head,
    ...rows,
    `End card: the brand name "${v.brand}" and the words "${v.endLine}".`,
  ].join('\n')
}

export function readerPrompt(v: StoryView, stills: boolean): string {
  return `${viewText(v, stills)}

Answer from what is on screen and nothing else.
- retell: say what happens, in order, in one sentence, as you would tell a \
friend.
- who: who is this person? Say only what you saw.
- want: what does this person want at the start? Name what showed you. If \
nothing showed it, say "I cannot tell".
- change: what changes during the film?
- cause: what made it change? Name the thing you saw. If you saw no cause, \
say "no cause shown".
- brand: what does the product have to do with what happened? If it is only \
in the frame, say so.
- confusions: list every person, object or product you cannot explain: why \
it is there, where it came from, or what it is for. One short line each. \
An empty list only if you can explain everything.

JSON shape: {"retell":"","who":"","want":"","change":"","cause":"",\
"brand":"","confusions":[""]}`
}

export const JUDGE_SYSTEM = `You compare what a film's writer planned with \
what a stranger actually took from the film. You never see the film. You \
trust the stranger's report: if the stranger did not report it, the film did \
not show it. Be strict. A vague or guessed answer is not "seen".`

export function judgePrompt(spine: Spine | undefined, read: ColdRead): string {
  const plan = spine
    ? JSON.stringify(spine, null, 2)
    : '(The writer planned no story. Judge each element against what a \
clear short film would need.)'
  return `THE WRITER'S PLAN:
${plan}

WHAT THE STRANGER REPORTED:
${JSON.stringify(read, null, 2)}

For each element, answer "seen", "missing" or "wrong":
- who: the stranger can say who the person is, close to the plan.
- want: the stranger names what the person wants at the start, close to \
the plan. "I cannot tell" is missing.
- turn: the stranger names the change AND a cause they saw, close to the \
plan. "no cause shown" is missing.
- payoff: the stranger's retelling ends where the plan's payoff ends.
- brand: the stranger says what the product does in the story, close to \
the plan's brandRole ("cause", "contrast", "prize" or "tool"). "It is just \
in the frame" is missing.
"wrong" means the stranger understood something different from the plan.

gaps: for each element that is not "seen", one plain sentence that starts \
"The viewer cannot tell" or "The viewer thinks", naming exactly what the \
viewer lacks. Never ask for a new prop.

confusions: copy each of the stranger's confusions. Mark it blocking if it \
stops a viewer following the story (for example, why the product is there \
at all), or a detail if the story holds without it.

JSON shape: {"score":{"who":"seen"|"missing"|"wrong","want":"","turn":"",\
"payoff":"","brand":""},"gaps":[""],"confusions":[{"text":"",\
"blocking":true}]}`
}

export function storyNote(gaps: string[]): string {
  if (!gaps.length) return ''
  return [
    'A stranger watched this with the sound off and could not follow it.',
    ...gaps.map((g) => `- ${g}`),
    'Fix each gap with something the camera sees in an earlier shot. ' +
      'Do not add a prop for decoration.',
  ].join('\n')
}
