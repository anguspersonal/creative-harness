import { describe, expect, test } from 'bun:test'

import {
  type AskIdeas,
  decideIdeas,
  type FilmIdea,
  FilmIdeaSchema,
  FilmIdeasSchema,
  filmIdeas,
  filmIdeasOrDiverge,
  toConcept,
} from '../src/film/ideas.ts'
import {
  FILM_IDEAS_SYSTEM,
  filmIdeasPrompt,
} from '../src/film/ideas-prompts.ts'
import { Run } from '../src/trace.ts'
import { ConceptSchema } from '../src/types.ts'

function idea(more: Partial<FilmIdea> = {}): FilmIdea {
  return {
    axis: 'structure',
    brandOnly: 'Only this brand owns the sound of the lid.',
    hook: 'A hand slams a lid shut',
    needsReadableText: false,
    payOff: 'The lid is open again, and the room is quiet.',
    premise: 'A cook cannot stop a pot from lifting its own lid.',
    rivalCouldRunIt: false,
    setUp: 'A cook in a small kitchen sets a heavy lid on a pot.',
    sound: 'A rattle, then one clean clank',
    title: 'Lid',
    turn: 'The lid lifts by itself and sits to one side.',
    ...more,
  }
}

function ideas(...titles: string[]): FilmIdea[] {
  return titles.map((title) => idea({ title }))
}

function asking(list: FilmIdea[], cliches: string[] = []): AskIdeas {
  return async () => ({ cliches, ideas: list })
}

function without(key: keyof FilmIdea): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...idea() }
  delete copy[key]
  return copy
}

describe('toConcept', () => {
  test('puts the premise and the three beats in the idea, in order', () => {
    const text = toConcept(idea()).idea
    expect(text.startsWith('A cook cannot stop a pot')).toBe(true)
    expect(text.indexOf('SET-UP: ')).toBeGreaterThan(0)
    expect(text.indexOf('TURN: ')).toBeGreaterThan(text.indexOf('SET-UP: '))
    expect(text.indexOf('PAY-OFF: ')).toBeGreaterThan(text.indexOf('TURN: '))
    expect(text).toBe(
      'A cook cannot stop a pot from lifting its own lid. ' +
        'SET-UP: A cook in a small kitchen sets a heavy lid on a pot. ' +
        'TURN: The lid lifts by itself and sits to one side. ' +
        'PAY-OFF: The lid is open again, and the room is quiet.',
    )
  })

  test('uses the turn as the moment and the set-up as the visual', () => {
    const concept = toConcept(idea())
    expect(concept.moment).toBe('The lid lifts by itself and sits to one side.')
    expect(concept.visualPrompt).toBe(
      'A cook in a small kitchen sets a heavy lid on a pot.',
    )
    expect(concept.medium).toBe('video')
  })

  test('trims title, hook and axis', () => {
    const concept = toConcept(
      idea({ axis: ' tone ', hook: ' Hook ', title: ' Title ' }),
    )
    expect([concept.title, concept.hook, concept.axis]).toEqual([
      'Title',
      'Hook',
      'tone',
    ])
  })

  test('adds the sound to whyItWorks when there is one', () => {
    const why = toConcept(idea()).whyItWorks
    expect(why).toContain('Only this brand owns the sound of the lid.')
    expect(why).toContain(' Sound: A rattle, then one clean clank')
  })

  test('leaves the sound out when it is blank', () => {
    const why = toConcept(idea({ sound: '   ' })).whyItWorks
    expect(why).not.toContain('Sound:')
    expect(why).toBe('Only this brand owns the sound of the lid.')
  })

  test('parses with ConceptSchema', () => {
    expect(ConceptSchema.safeParse(toConcept(idea())).success).toBe(true)
  })
})

describe('FilmIdeaSchema', () => {
  test('fails when the turn is missing', () => {
    expect(FilmIdeaSchema.safeParse(without('turn')).success).toBe(false)
  })

  test('fails when the set-up is 5 characters', () => {
    expect(FilmIdeaSchema.safeParse(idea({ setUp: 'A cat' })).success).toBe(
      false,
    )
  })

  test('reads absent flags as false and absent sound as empty', () => {
    const bare = without('needsReadableText')
    delete bare.rivalCouldRunIt
    delete bare.sound
    const parsed = FilmIdeaSchema.parse(bare)
    expect(parsed.needsReadableText).toBe(false)
    expect(parsed.rivalCouldRunIt).toBe(false)
    expect(parsed.sound).toBe('')
  })

  test('reads absent cliches as an empty list', () => {
    expect(FilmIdeasSchema.parse({ ideas: [idea()] }).cliches).toEqual([])
  })

  test('needs at least one idea', () => {
    expect(FilmIdeasSchema.safeParse({ ideas: [] }).success).toBe(false)
  })
})

describe('decideIdeas', () => {
  describe('WHEN a title repeats an earlier one', () => {
    test('drops the repeat, ignoring case and spacing', () => {
      const out = decideIdeas(
        { cliches: [], ideas: ideas('Lid', ' LID ', 'Pan') },
        5,
      )
      expect(out.concepts.map((c) => c.title)).toEqual(['Lid', 'Pan'])
      expect(out.dropped).toEqual(['LID: duplicate title'])
    })
  })

  describe('WHEN enough ideas are unflagged', () => {
    test('drops a flagged idea with its reason', () => {
      const all = [
        ...ideas('One', 'Two', 'Three'),
        idea({ needsReadableText: true, title: 'Four' }),
      ]
      const out = decideIdeas({ cliches: [], ideas: all }, 4)
      expect(out.concepts.map((c) => c.title)).toEqual(['One', 'Two', 'Three'])
      expect(out.dropped).toEqual(['Four: hinges on readable text'])
    })

    test('gives both reasons for an idea with both flags', () => {
      const all = [
        ...ideas('One', 'Two'),
        idea({ needsReadableText: true, rivalCouldRunIt: true, title: 'Bad' }),
      ]
      const out = decideIdeas({ cliches: [], ideas: all }, 3)
      expect(out.dropped).toEqual([
        'Bad: hinges on readable text',
        'Bad: a rival could run it',
      ])
    })

    test('names the rival reason for a rival-only flag', () => {
      const all = [
        ...ideas('One', 'Two'),
        idea({ rivalCouldRunIt: true, title: 'Rival' }),
      ]
      const out = decideIdeas({ cliches: [], ideas: all }, 3)
      expect(out.dropped).toEqual(['Rival: a rival could run it'])
    })
  })

  describe('WHEN fewer than two ideas are unflagged', () => {
    test('keeps all four and drops nothing', () => {
      const all = [
        idea({ title: 'Clean' }),
        idea({ needsReadableText: true, title: 'A' }),
        idea({ rivalCouldRunIt: true, title: 'B' }),
        idea({ needsReadableText: true, title: 'C' }),
      ]
      const out = decideIdeas({ cliches: [], ideas: all }, 4)
      expect(out.concepts).toHaveLength(4)
      expect(out.dropped).toEqual([])
    })
  })

  test('keeps no more than n, in the written order', () => {
    const out = decideIdeas(
      { cliches: [], ideas: ideas('A', 'B', 'C', 'D', 'E') },
      3,
    )
    expect(out.concepts.map((c) => c.title)).toEqual(['A', 'B', 'C'])
  })

  test('numbers ids c1..cN with no gap after a drop', () => {
    const out = decideIdeas(
      { cliches: [], ideas: ideas('A', 'a', 'B', 'C') },
      5,
    )
    expect(out.concepts.map((c) => c.id)).toEqual(['c1', 'c2', 'c3'])
  })

  test('marks every concept pending', () => {
    const out = decideIdeas({ cliches: [], ideas: ideas('A', 'B') }, 2)
    expect(out.concepts.every((c) => c.status === 'pending')).toBe(true)
  })
})

describe('filmIdeasPrompt', () => {
  test('holds the trimmed brief and the count', () => {
    const prompt = filmIdeasPrompt('  A brand brief.\n', 4)
    expect(prompt).toBe('BRIEF:\nA brand brief.\n\nWrite 4 film ideas.')
  })
})

describe('FILM_IDEAS_SYSTEM', () => {
  test('says it is not a poster and obeys the call sheet', () => {
    expect(FILM_IDEAS_SYSTEM).toContain('You are not writing a poster.')
    expect(FILM_IDEAS_SYSTEM).toContain('CALL SHEET')
  })
})

describe('filmIdeas', () => {
  test('returns exactly n valid concepts in mock mode', async () => {
    const concepts = await filmIdeas('A brief.', 4)
    expect(concepts).toHaveLength(4)
    for (const concept of concepts) {
      expect(ConceptSchema.safeParse(concept).success).toBe(true)
    }
  })

  test('tells the run what it refused and what it dropped', async () => {
    const run = new Run('ideas test', {})
    const all = [
      ...ideas('One', 'Two'),
      idea({ needsReadableText: true, title: 'Words' }),
    ]
    await filmIdeas('A brief.', 3, run, asking(all, ['a pour', 'a smile']))
    const messages = run.state.events
      .filter((e) => e.stage === 'diverge')
      .map((e) => e.message)
    expect(messages).toEqual([
      'Refused the obvious: a pour; a smile',
      'Dropped: Words: hinges on readable text',
    ])
  })

  test('stays quiet when nothing was refused or dropped', async () => {
    const run = new Run('ideas test', {})
    await filmIdeas('A brief.', 2, run, asking(ideas('A', 'B')))
    expect(run.state.events.filter((e) => e.stage === 'diverge')).toEqual([])
  })

  test('rejects when the ask rejects', async () => {
    const ask: AskIdeas = async () => {
      throw new Error('router down')
    }
    await expect(filmIdeas('A brief.', 3, undefined, ask)).rejects.toThrow(
      'router down',
    )
  })

  test('rejects when no concept survives', async () => {
    await expect(
      filmIdeas('A brief.', 0, undefined, asking(ideas('A'))),
    ).rejects.toThrow()
  })
})

describe('filmIdeasOrDiverge', () => {
  test('uses the film ideas when they work', async () => {
    const concepts = await filmIdeasOrDiverge(
      'A brief.',
      2,
      undefined,
      asking(ideas('A', 'B')),
    )
    expect(concepts.map((c) => c.title)).toEqual(['A', 'B'])
  })

  test('falls back to the poster director on any error', async () => {
    const run = new Run('ideas test', {})
    const ask: AskIdeas = async () => {
      throw new Error('router down\nmore')
    }
    const concepts = await filmIdeasOrDiverge('A brief.', 3, run, ask)
    expect(concepts).toHaveLength(3)
    expect(concepts[0]?.title).toStartWith('Concept 1')
    const errors = run.state.events.filter((e) => e.stage === 'error')
    expect(errors.map((e) => e.message)).toEqual([
      'film ideas failed, poster director used: router down',
    ])
  })
})
