import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  parseBrief,
  splitTranscript,
  withTranscript,
} from '../src/brand/brief.ts'
import type { Brief } from '../src/brand/brief.ts'

const BRIEFS_DIR = join(import.meta.dir, '..', '..', 'briefs')

const SAMPLE_DESCRIPTIONS: Record<string, [string, string, string]> = {
  '01-ep-133.md': [
    'Teenage Engineering EP-133 K.O. II',
    'https://teenage.engineering/products/ep-133',
    'A portable hardware sampler, sequencer and composer built by ' +
      'Teenage Engineering. It pairs a built-in microphone and speaker ' +
      'with pressure-sensitive pads, punch-in effects and a segmented ' +
      'display in a calculator-sized chassis.',
  ],
  '02-nike.md': [
    'Nike',
    'https://www.nike.com/',
    'A global sportswear brand known for performance footwear, apparel ' +
      'and athlete-led storytelling. Its products span running, ' +
      'football, basketball and everyday lifestyle, bringing together ' +
      'sport, culture and personal ambition.',
  ],
  '03-minor-figures.md': [
    'Minor Figures',
    'https://minorfigures.com/',
    'An East London coffee and plant-based drinks company best known ' +
      'for barista oat milk, canned nitro cold brew and chai ' +
      'concentrate, sold across specialty cafes and supermarkets.',
  ],
  '04-granola.md': [
    'Granola',
    'https://www.granola.ai/',
    'An AI notepad for people in back-to-back meetings. It transcribes ' +
      'audio straight from your device without joining the call as a ' +
      'bot, then expands your rough jotted notes into structured ' +
      'meeting summaries you can query later.',
  ],
}

const HEAD = '# Acme\n\nURL: https://acme.test\n\nRockets for everyone.\n\n'

describe('parseBrief transcript labels', () => {
  test('WHEN a markdown heading labels it THEN the lines follow', () => {
    const brief = parseBrief(`${HEAD}## Transcript\nWe go up.\nWe come down.`)
    expect(brief.transcript).toEqual(['We go up.', 'We come down.'])
    expect(brief.description).toBe('Rockets for everyone.')
  })

  test('WHEN a bold label stands alone THEN the lines follow', () => {
    const brief = parseBrief(`${HEAD}**Transcript**\nWe go up.`)
    expect(brief.transcript).toEqual(['We go up.'])
  })

  test('WHEN a bold label carries a colon THEN the lines follow', () => {
    const brief = parseBrief(`${HEAD}**Transcript:**\nWe go up.`)
    expect(brief.transcript).toEqual(['We go up.'])
  })

  test('WHEN Label: stands alone THEN the next lines follow', () => {
    const brief = parseBrief(`${HEAD}Transcript:\nWe go up.\nWe come down.`)
    expect(brief.transcript).toEqual(['We go up.', 'We come down.'])
  })

  test('WHEN Label: carries words THEN they open the transcript', () => {
    const brief = parseBrief(`${HEAD}Script: We go up.\nWe come down.`)
    expect(brief.transcript).toEqual(['We go up.', 'We come down.'])
  })

  const labels = [
    'Transcript',
    'Script',
    'Voiceover',
    'Voice-over',
    'Voice over',
    'VO',
    'V.O.',
    'Narration',
    'Copy',
    'Lines',
    'TRANSCRIPT',
    'voiceover',
    'vo',
  ]
  for (const label of labels) {
    test(`WITH the label ${label} as heading THEN it is found`, () => {
      const brief = parseBrief(`${HEAD}## ${label}\nWe go up.`)
      expect(brief.transcript).toEqual(['We go up.'])
    })

    test(`WITH the label ${label} as Label: THEN it is found`, () => {
      const brief = parseBrief(`${HEAD}${label}: We go up.`)
      expect(brief.transcript).toEqual(['We go up.'])
    })

    test(`WITH the label ${label} in bold THEN it is found`, () => {
      const brief = parseBrief(`${HEAD}**${label}**\nWe go up.`)
      expect(brief.transcript).toEqual(['We go up.'])
    })
  }

  test('WHEN a label word sits inside a sentence THEN it is no label', () => {
    const brief = parseBrief('# Quill\n\nA script editor for teams.')
    expect(brief.transcript).toBeUndefined()
    expect(brief.description).toBe('A script editor for teams.')
  })

  test('WHEN a line opens with a label word, no colon THEN no label', () => {
    const brief = parseBrief('# Quill\n\nScript editor for teams.')
    expect(brief.transcript).toBeUndefined()
    expect(brief.description).toBe('Script editor for teams.')
  })

  test('WHEN a heading holds more than a label THEN no label', () => {
    const brief = parseBrief('# Quill\n\n## Script editor\nFor teams.')
    expect(brief.transcript).toBeUndefined()
  })

  test('WHEN no transcript exists THEN the field is absent', () => {
    const brief = parseBrief('# Quill\n\nA tool for teams.')
    expect('transcript' in brief).toBe(false)
  })

  test('WHEN the label has no lines THEN the field is absent', () => {
    const brief = parseBrief('# Quill\n\nA tool.\n\n## Transcript\n')
    expect('transcript' in brief).toBe(false)
  })
})

describe('parseBrief bold labels with words', () => {
  const words = 'First cup is for waking up. Second cup is for you.'
  const expected = [
    'First cup is for waking up.',
    'Second cup is for you.',
  ]

  test('WHEN **Label:** carries words THEN they are the transcript', () => {
    const brief = parseBrief(`${HEAD}**Transcript:** ${words}`)
    expect(brief.transcript).toEqual(expected)
    expect(brief.description).toBe('Rockets for everyone.')
  })

  test('WHEN **Label**: carries words THEN they are the transcript', () => {
    const brief = parseBrief(`${HEAD}**Voiceover**: ${words}`)
    expect(brief.transcript).toEqual(expected)
  })

  test('WHEN **Label** has words but no colon THEN it is no label', () => {
    const brief = parseBrief('# Quill\n\n**Script** editor for teams.')
    expect(brief.transcript).toBeUndefined()
    expect(brief.description).toBe('**Script** editor for teams.')
  })

  test('WHEN lines follow the inline words THEN they join in', () => {
    const brief = parseBrief(`${HEAD}**VO:** ${words}\nLast line.`)
    expect(brief.transcript).toEqual([...expected, 'Last line.'])
  })

  test('WHEN __Label:__ carries words THEN they are read', () => {
    const brief = parseBrief(`${HEAD}__Narration:__ ${words}`)
    expect(brief.transcript).toEqual(expected)
  })

  test('WHEN a bold word is no label THEN nothing is found', () => {
    const brief = parseBrief('# Quill\n\n**Scripted:** a tool for teams.')
    expect(brief.transcript).toBeUndefined()
    expect(brief.description).toBe('**Scripted:** a tool for teams.')
  })
})

describe('parseBrief blocks under a label', () => {
  test('WHEN a quoted block follows THEN markers go', () => {
    const brief = parseBrief(`${HEAD}Transcript:\n> We go up.\n> We come down.`)
    expect(brief.transcript).toEqual(['We go up.', 'We come down.'])
  })

  test('WHEN each list kind follows THEN markers go', () => {
    const text = `${HEAD}## Script\n- One.\n* Two.\n1. Three.\n2) Four.`
    expect(parseBrief(text).transcript).toEqual([
      'One.',
      'Two.',
      'Three.',
      'Four.',
    ])
  })

  test('WHEN speaker tags lead THEN tags go and words stay', () => {
    const text =
      `${HEAD}**Transcript**\nVO: Wake up, “you”.\nNARRATOR: Odd Case.\n` +
      'V.O.: end.'
    expect(parseBrief(text).transcript).toEqual([
      'Wake up, “you”.',
      'Odd Case.',
      'end.',
    ])
  })

  test('WHEN a list is tagged THEN marker and tag both go', () => {
    const text = `${HEAD}Voiceover:\n- VO: One.\n> NARRATOR: Two.`
    expect(parseBrief(text).transcript).toEqual(['One.', 'Two.'])
  })
})

describe('parseBrief never guesses', () => {
  test('WHEN no label exists THEN quoted lines are no transcript', () => {
    const text =
      '# Acme\n\nURL: https://acme.test\n\n"We go up." "We come down."\n' +
      '> A quoted line.\n- A listed line.\nVO is a hard job.'
    const brief = parseBrief(text)
    expect('transcript' in brief).toBe(false)
    expect(brief.description).toContain('We go up.')
    expect(brief.description).toContain('A quoted line.')
  })
})

describe('parseBrief transcript extent', () => {
  test('WHEN the next heading comes THEN the transcript ends there', () => {
    const text =
      '# Acme\n\nIntro line.\n\n## Script\nWe go up.\n\n## Notes\nKeep it dry.'
    const brief = parseBrief(text)
    expect(brief.transcript).toEqual(['We go up.'])
    expect(brief.description).toContain('Intro line.')
    expect(brief.description).toContain('Keep it dry.')
    expect(brief.description).not.toContain('We go up.')
  })

  test('WHEN a URL: line follows THEN it is still the URL', () => {
    const text = '# Acme\n\nRockets.\n\n## Script\nWe go up.\n\nURL: acme.test'
    const brief = parseBrief(text)
    expect(brief.url).toBe('https://acme.test/')
    expect(brief.transcript).toEqual(['We go up.'])
  })

  test('WHEN the transcript runs to the end THEN raw stays whole', () => {
    const text = `${HEAD}Script:\nWe go up.`
    const brief = parseBrief(text)
    expect(brief.raw).toBe(text.trim())
    expect(brief.description).toBe('Rockets for everyone.')
  })

  test('WHEN only a transcript follows the name THEN name is the text', () => {
    const brief = parseBrief('# Acme\n\nScript:\nWe go up.')
    expect(brief.description).toBe('Acme')
    expect(brief.transcript).toEqual(['We go up.'])
  })

  test('WHEN speaker labels sit inside it THEN they are not new labels', () => {
    const brief = parseBrief('# Acme\n\nScript:\nVO: We go up.\nVO: Down.')
    expect(brief.transcript).toEqual(['We go up.', 'Down.'])
  })
})

describe('splitTranscript stripping', () => {
  test('WHEN lines have list markers THEN markers go', () => {
    const text = '- One.\n* Two.\n• Three.\n1. Four.\n2) Five.'
    expect(splitTranscript(text)).toEqual([
      'One.',
      'Two.',
      'Three.',
      'Four.',
      'Five.',
    ])
  })

  test('WHEN lines carry emphasis THEN the marks go', () => {
    const text = '**Bold line.**\n*Soft line.*\n__Under line.__\n_Other._'
    expect(splitTranscript(text)).toEqual([
      'Bold line.',
      'Soft line.',
      'Under line.',
      'Other.',
    ])
  })

  test('WHEN snake_case appears THEN it stays', () => {
    expect(splitTranscript('Use snake_case here.')).toEqual([
      'Use snake_case here.',
    ])
  })

  test('WHEN a line is wrapped in quotes THEN one pair goes', () => {
    const text = '"Straight."\n“Curly.”\n‘Single.’'
    expect(splitTranscript(text)).toEqual(['Straight.', 'Curly.', 'Single.'])
  })

  test('WHEN quotes sit inside a line THEN they stay', () => {
    expect(splitTranscript('He said "go" and left.')).toEqual([
      'He said "go" and left.',
    ])
  })

  test('WHEN a line is a blockquote THEN the > goes', () => {
    expect(splitTranscript('> We go up.\n> > Deeper.')).toEqual([
      'We go up.',
      'Deeper.',
    ])
  })

  test('WHEN speaker labels lead THEN they go', () => {
    const text =
      'VO: One.\nV.O.: Two.\nNARRATOR: Three.\nMary Jane Watson: Four.\n' +
      '**VO:** Five.'
    expect(splitTranscript(text)).toEqual([
      'One.',
      'Two.',
      'Three.',
      'Four.',
      'Five.',
    ])
  })

  test('WHEN a colon follows a lowercase word THEN it stays', () => {
    expect(splitTranscript('Three things: speed, grace.')).toEqual([
      'Three things: speed, grace.',
    ])
  })

  test('WHEN timestamps lead THEN they go', () => {
    const text =
      '[00:03] One.\n0:03 - Two.\n00:03-00:06 Three.\n[00:03-00:06] Four.\n' +
      '0:03: Five.'
    expect(splitTranscript(text)).toEqual([
      'One.',
      'Two.',
      'Three.',
      'Four.',
      'Five.',
    ])
  })

  test('WHEN a spoken time leads THEN it stays', () => {
    expect(splitTranscript('10:30 is when we open.')).toEqual([
      '10:30 is when we open.',
    ])
  })

  test('WHEN a line is only a direction THEN it is dropped', () => {
    const text = '[music swells]\n(beat)\nWe go up.\n[ pause ]'
    expect(splitTranscript(text)).toEqual(['We go up.'])
  })

  test('WHEN a direction sits inside a line THEN the gap closes', () => {
    expect(splitTranscript('We go [beat] up (softly) now.')).toEqual([
      'We go up now.',
    ])
    expect(splitTranscript('We go up (beat).')).toEqual(['We go up.'])
  })

  test('WHEN markers stack THEN all go', () => {
    expect(splitTranscript('- [00:03] VO: "We go up."')).toEqual(['We go up.'])
  })

  test('WHEN words are odd THEN spelling case and punctuation stay', () => {
    expect(splitTranscript('wE gO,, upp !!  now')).toEqual([
      'wE gO,, upp !!  now',
    ])
  })

  test('WHEN results are empty THEN they are dropped', () => {
    expect(splitTranscript('\n\n   \n- \n[beat]\n')).toEqual([])
  })

  test('WHEN CRLF line ends appear THEN lines split', () => {
    expect(splitTranscript('One.\r\nTwo.\r\n')).toEqual(['One.', 'Two.'])
  })
})

describe('splitTranscript sentences', () => {
  test('WHEN a paragraph has sentences THEN each is a line', () => {
    expect(splitTranscript('We go up. We come down! Why? Because.')).toEqual([
      'We go up.',
      'We come down!',
      'Why?',
      'Because.',
    ])
  })

  test('WHEN an ellipsis ends a sentence THEN it splits', () => {
    expect(splitTranscript('We wait… Then we go.')).toEqual([
      'We wait…',
      'Then we go.',
    ])
  })

  test('WHEN an opening quote follows THEN it splits', () => {
    expect(splitTranscript('We go. "Then up." “Then down.”')).toEqual([
      'We go.',
      'Then up.',
      'Then down.',
    ])
  })

  test('WHEN a lowercase word follows THEN it does not split', () => {
    expect(splitTranscript('We go up. and then down.')).toEqual([
      'We go up. and then down.',
    ])
  })

  test('WHEN an abbreviation ends in a dot THEN it does not split', () => {
    expect(
      splitTranscript('Ask Mr. Smith or Dr. Jones. Then see St. Mary vs. Bob.'),
    ).toEqual(['Ask Mr. Smith or Dr. Jones.', 'Then see St. Mary vs. Bob.'])
    expect(splitTranscript('Pick one, e.g. Apples, i.e. Fruit. Done.')).toEqual(
      ['Pick one, e.g. Apples, i.e. Fruit.', 'Done.'],
    )
  })

  test('WHEN a decimal appears THEN it does not split', () => {
    expect(splitTranscript('It weighs 2.5 kilos. Light.')).toEqual([
      'It weighs 2.5 kilos.',
      'Light.',
    ])
  })

  test('WHEN a quoted paragraph holds sentences THEN quotes go once', () => {
    expect(splitTranscript('"We go up. We come down."')).toEqual([
      'We go up.',
      'We come down.',
    ])
  })
})

describe('withTranscript', () => {
  const base: Brief = {
    description: 'Rockets.',
    name: 'Acme',
    raw: '# Acme\n\nRockets.',
    url: 'https://acme.test/',
  }

  test('WHEN text is given THEN a copy carries the lines', () => {
    const next = withTranscript(base, 'VO: We go up.\nWe come down.')
    expect(next.transcript).toEqual(['We go up.', 'We come down.'])
    expect(next.name).toBe('Acme')
    expect(next.url).toBe('https://acme.test/')
    expect(next).not.toBe(base)
    expect('transcript' in base).toBe(false)
  })

  test('WHEN the text yields nothing THEN the field is absent', () => {
    const next = withTranscript(base, '[beat]\n\n')
    expect('transcript' in next).toBe(false)
  })

  test('WHEN the brief had one THEN an empty text removes it', () => {
    const had = withTranscript(base, 'We go up.')
    expect('transcript' in withTranscript(had, '  ')).toBe(false)
  })
})

describe('sample briefs', () => {
  const files = readdirSync(BRIEFS_DIR).filter((f) => f.endsWith('.md'))

  test('WHEN the briefs folder is read THEN four samples exist', () => {
    expect(files).toHaveLength(4)
  })

  for (const file of Object.keys(SAMPLE_DESCRIPTIONS)) {
    test(`WITH ${file} THEN fields match and no transcript`, () => {
      const brief = parseBrief(readFileSync(join(BRIEFS_DIR, file), 'utf8'))
      const [name, url, description] = SAMPLE_DESCRIPTIONS[file]!
      expect(brief.name).toBe(name)
      expect(brief.url).toBe(url)
      expect(brief.description).toBe(description)
      expect('transcript' in brief).toBe(false)
    })
  }
})
