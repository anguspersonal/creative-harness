import { describe, expect, test } from 'bun:test'

import type { Contender } from '../src/harness/selector.ts'
import { judgePair, tournament } from '../src/harness/selector.ts'
import {
  type AskFilmCompare,
  askFilmCompare,
  decideFilmMatch,
  type FilmCompare,
  FilmCompareSchema,
  type FilmFacts,
  faultsOf,
  filmJudgePair,
  filmTournament,
  rulePass,
} from '../src/film/judge.ts'
import {
  describeFilm,
  FILM_JUDGE_SYSTEM,
  filmComparePrompt,
} from '../src/film/judge-prompts.ts'
import { Run } from '../src/trace.ts'
import type { Concept } from '../src/types.ts'

function concept(more: Partial<Concept> = {}): Concept {
  return {
    axis: 'structure',
    hook: 'A hand slams a lid shut',
    id: 'c1',
    idea: 'A cook cannot stop a pot from lifting its own lid.',
    medium: 'video',
    moment: '',
    status: 'pending',
    title: 'Lid',
    visualPrompt: 'A kitchen.',
    whyItWorks: 'Only this brand owns the sound of the lid.',
    ...more,
  }
}

function contender(id: string, title: string, imageUrl?: string): Contender {
  const c = concept({ id, title })
  return imageUrl ? { concept: c, imageUrl } : { concept: c }
}

function facts(more: Partial<FilmFacts> = {}): FilmFacts {
  return {
    breaksCallSheet: null,
    needsReadableText: false,
    needsSound: false,
    retell: '',
    shootable: true,
    strangerGetsIt: true,
    turnVisible: true,
    ...more,
  }
}

function pass(more: Partial<FilmCompare> = {}): FilmCompare {
  return {
    a: facts(),
    b: facts(),
    confidence: 0.6,
    reason: 'It reads faster.',
    winner: 'A',
    ...more,
  }
}

const ALL_FAULTS = facts({
  breaksCallSheet: 'no product on screen',
  needsReadableText: true,
  needsSound: true,
  shootable: false,
  strangerGetsIt: false,
  turnVisible: false,
})

describe('faultsOf', () => {
  test('a clean option has no faults', () => {
    expect(faultsOf(facts())).toEqual([])
  })

  test('each fact gives its own text', () => {
    expect(faultsOf(facts({ strangerGetsIt: false }))).toEqual([
      'a stranger could not retell it',
    ])
    expect(faultsOf(facts({ turnVisible: false }))).toEqual([
      'its turn cannot be seen',
    ])
    expect(faultsOf(facts({ needsReadableText: true }))).toEqual([
      'it hinges on readable text',
    ])
    expect(faultsOf(facts({ needsSound: true }))).toEqual([
      'it fails with the sound off',
    ])
    expect(faultsOf(facts({ shootable: false }))).toEqual([
      'it cannot be shot in 3 to 5 simple shots',
    ])
    expect(faultsOf(facts({ breaksCallSheet: 'no cast' }))).toEqual([
      'it breaks the call sheet (no cast)',
    ])
  })

  test('lists all six in the fixed order', () => {
    expect(faultsOf(ALL_FAULTS)).toEqual([
      'a stranger could not retell it',
      'its turn cannot be seen',
      'it hinges on readable text',
      'it fails with the sound off',
      'it cannot be shot in 3 to 5 simple shots',
      'it breaks the call sheet (no product on screen)',
    ])
  })
})

describe('FilmCompareSchema', () => {
  const noFault = facts()

  test('a missing fact parses as no fault', () => {
    const parsed = FilmCompareSchema.parse({
      a: { retell: 'A cook loses a lid.' },
      b: {},
      confidence: 0.7,
      reason: 'x',
      winner: 'B',
    })
    expect(parsed.a).toEqual({ ...noFault, retell: 'A cook loses a lid.' })
    expect(parsed.b).toEqual(noFault)
  })

  test('a malformed fact parses as no fault', () => {
    const parsed = FilmCompareSchema.parse({
      a: {
        needsReadableText: 'maybe',
        needsSound: 3,
        retell: 42,
        shootable: 'no',
        strangerGetsIt: null,
        turnVisible: {},
      },
      b: {},
      confidence: 0.7,
      reason: 'x',
      winner: 'A',
    })
    expect(parsed.a).toEqual(noFault)
  })

  test('a missing or malformed block parses as no fault', () => {
    const missing = FilmCompareSchema.parse({ b: {}, winner: 'A' })
    expect(missing.a).toEqual(noFault)
    const malformed = FilmCompareSchema.parse({
      a: 'nonsense',
      b: [1, 2],
      winner: 'A',
    })
    expect(malformed.a).toEqual(noFault)
    expect(malformed.b).toEqual(noFault)
  })

  test('breaksCallSheet reads blank, null and none as null', () => {
    const read = (value: unknown) =>
      FilmCompareSchema.parse({ a: { breaksCallSheet: value }, winner: 'A' }).a
        .breaksCallSheet
    expect(read('')).toBeNull()
    expect(read('   ')).toBeNull()
    expect(read('null')).toBeNull()
    expect(read('None')).toBeNull()
    expect(read(' NONE ')).toBeNull()
    expect(read(false)).toBeNull()
    expect(read(undefined)).toBeNull()
    expect(read(null)).toBeNull()
  })

  test('breaksCallSheet keeps a real string, trimmed', () => {
    const parsed = FilmCompareSchema.parse({
      a: { breaksCallSheet: '  no product on screen ' },
      winner: 'A',
    })
    expect(parsed.a.breaksCallSheet).toBe('no product on screen')
  })

  test('a bad confidence becomes 0.5 and a missing reason is empty', () => {
    const read = (confidence: unknown) =>
      FilmCompareSchema.parse({ confidence, winner: 'A' }).confidence
    expect(read(1.5)).toBe(0.5)
    expect(read(-0.1)).toBe(0.5)
    expect(read('high')).toBe(0.5)
    expect(read(undefined)).toBe(0.5)
    expect(read(0.9)).toBe(0.9)
    expect(FilmCompareSchema.parse({ winner: 'A' }).reason).toBe('')
  })

  test('a bad winner throws', () => {
    expect(() => FilmCompareSchema.parse({ winner: 'C' })).toThrow()
    expect(() => FilmCompareSchema.parse({ winner: 'a' })).toThrow()
    expect(() => FilmCompareSchema.parse({})).toThrow()
  })
})

describe('rulePass', () => {
  test('a clean A beats a faulted B even when the model chose B', () => {
    const out = rulePass(
      pass({
        b: facts({ needsSound: true, shootable: false }),
        confidence: 0.55,
        winner: 'B',
      }),
    )
    expect(out.winner).toBe('A')
    expect(out.byRule).toBe(true)
    expect(out.confidence).toBeGreaterThanOrEqual(0.8)
    expect(out.loserFaults).toEqual([
      'it fails with the sound off',
      'it cannot be shot in 3 to 5 simple shots',
    ])
  })

  test('a clean B beats a faulted A even when the model chose A', () => {
    const out = rulePass(
      pass({ a: facts({ turnVisible: false }), confidence: 0.4, winner: 'A' }),
    )
    expect(out.winner).toBe('B')
    expect(out.byRule).toBe(true)
    expect(out.confidence).toBeGreaterThanOrEqual(0.8)
    expect(out.loserFaults).toEqual(['its turn cannot be seen'])
  })

  test('a higher model confidence survives the rule', () => {
    const out = rulePass(
      pass({ b: facts({ needsSound: true }), confidence: 0.95 }),
    )
    expect(out.confidence).toBe(0.95)
  })

  test('both clean keeps the model pick', () => {
    const out = rulePass(pass({ confidence: 0.65, winner: 'B' }))
    expect(out).toEqual({
      byRule: false,
      confidence: 0.65,
      loserFaults: [],
      reason: 'It reads faster.',
      winner: 'B',
    })
  })

  test('both faulted keeps the model pick', () => {
    const out = rulePass(
      pass({
        a: facts({ needsSound: true }),
        b: facts({ shootable: false }),
        confidence: 0.3,
        winner: 'B',
      }),
    )
    expect(out.winner).toBe('B')
    expect(out.byRule).toBe(false)
    expect(out.confidence).toBe(0.3)
    expect(out.loserFaults).toEqual([])
  })

  test('trims the model reason', () => {
    expect(rulePass(pass({ reason: '  Padded.  ' })).reason).toBe('Padded.')
  })
})

describe('decideFilmMatch', () => {
  const a = concept({ id: 'c1', title: 'Lid' })
  const b = concept({ id: 'c2', title: 'Pan' })

  test('two passes that agree are consistent with the mean confidence', () => {
    const out = decideFilmMatch({
      a,
      b,
      fwd: pass({ confidence: 0.6, winner: 'A' }),
      rev: pass({ confidence: 0.8, winner: 'B' }),
      round: 'R1',
    })
    expect(out.winner).toBe('c1')
    expect(out.consistent).toBe(true)
    expect(out.confidence).toBeCloseTo(0.7)
    expect([out.round, out.a, out.b]).toEqual(['R1', 'c1', 'c2'])
  })

  test('passes that disagree use the more confident one', () => {
    const out = decideFilmMatch({
      a,
      b,
      fwd: pass({ confidence: 0.6, winner: 'A' }),
      rev: pass({ confidence: 0.9, winner: 'A' }),
      round: 'R1',
    })
    expect(out.winner).toBe('c2')
    expect(out.consistent).toBe(false)
    expect(out.confidence).toBeCloseTo(0.45)
  })

  test('on a confidence tie the forward pass is used', () => {
    const out = decideFilmMatch({
      a,
      b,
      fwd: pass({ confidence: 0.7, reason: 'Forward.', winner: 'A' }),
      rev: pass({ confidence: 0.7, reason: 'Reverse.', winner: 'A' }),
      round: 'R1',
    })
    expect(out.winner).toBe('c1')
    expect(out.reason).toBe('Forward.')
    expect(out.consistent).toBe(false)
  })

  test('a forward pass alone wins but is not consistent', () => {
    const out = decideFilmMatch({
      a,
      b,
      fwd: pass({ confidence: 0.8, winner: 'B' }),
      round: 'R1',
    })
    expect(out.winner).toBe('c2')
    expect(out.consistent).toBe(false)
    expect(out.confidence).toBeCloseTo(0.4)
  })

  test('in a reverse pass alone, A means the second concept', () => {
    const out = decideFilmMatch({
      a,
      b,
      rev: pass({ confidence: 0.6, winner: 'A' }),
      round: 'R1',
    })
    expect(out.winner).toBe('c2')
    expect(out.consistent).toBe(false)
    expect(out.confidence).toBeCloseTo(0.3)
  })

  test('a rule applies in the reverse pass with the swapped options', () => {
    const out = decideFilmMatch({
      a,
      b,
      rev: pass({ a: facts({ needsSound: true }), winner: 'A' }),
      round: 'R1',
    })
    expect(out.winner).toBe('c1')
  })

  test('a by-rule reason names the loser and its faults', () => {
    const out = decideFilmMatch({
      a,
      b,
      fwd: pass({
        b: facts({ needsReadableText: true, shootable: false }),
        winner: 'B',
      }),
      round: 'R1',
    })
    expect(out.winner).toBe('c1')
    expect(out.reason).toBe(
      '"Pan" is out: it hinges on readable text; ' +
        'it cannot be shot in 3 to 5 simple shots.',
    )
  })

  test('a by-rule reason names the loser in a reverse pass', () => {
    const out = decideFilmMatch({
      a,
      b,
      rev: pass({ a: facts({ needsSound: true }), winner: 'A' }),
      round: 'R1',
    })
    expect(out.reason).toBe('"Pan" is out: it fails with the sound off.')
  })

  test('a model reason is kept, and a blank one is replaced', () => {
    const kept = decideFilmMatch({
      a,
      b,
      fwd: pass({ reason: 'Clearer turn.' }),
      round: 'R1',
    })
    expect(kept.reason).toBe('Clearer turn.')
    const blank = decideFilmMatch({
      a,
      b,
      fwd: pass({ reason: '   ' }),
      round: 'R1',
    })
    expect(blank.reason).toBe('No reason given.')
  })

  test('appends the winner retell from the pass that was used', () => {
    const out = decideFilmMatch({
      a,
      b,
      fwd: pass({
        a: facts({ retell: 'A lid lifts itself.' }),
        b: facts({ retell: 'Pretty steam.' }),
        winner: 'A',
      }),
      round: 'R1',
    })
    expect(out.reason).toBe(
      'It reads faster. A stranger would say: "A lid lifts itself."',
    )
  })

  test('appends the retell of the winner in a reverse pass', () => {
    const out = decideFilmMatch({
      a,
      b,
      rev: pass({
        a: facts({ retell: 'A pan flips.' }),
        b: facts({ retell: 'A lid lifts itself.' }),
        winner: 'A',
      }),
      round: 'R1',
    })
    expect(out.winner).toBe('c2')
    expect(out.reason).toContain('A stranger would say: "A pan flips."')
  })

  test('appends the retell after a by-rule reason too', () => {
    const out = decideFilmMatch({
      a,
      b,
      fwd: pass({
        a: facts({ retell: 'A lid lifts itself.' }),
        b: facts({ needsSound: true }),
        winner: 'B',
      }),
      round: 'R1',
    })
    expect(out.reason).toBe(
      '"Pan" is out: it fails with the sound off. ' +
        'A stranger would say: "A lid lifts itself."',
    )
  })

  test('throws when there is no pass', () => {
    expect(() => decideFilmMatch({ a, b, round: 'R1' })).toThrow(
      'film judge: no pass to decide on',
    )
  })
})

describe('describeFilm', () => {
  test('lists title, hook, idea and why it works', () => {
    expect(describeFilm(concept())).toBe(
      'Title: Lid\n' +
        'Hook: A hand slams a lid shut\n' +
        'Idea: A cook cannot stop a pot from lifting its own lid.\n' +
        'Why it works: Only this brand owns the sound of the lid.',
    )
  })

  test('adds the moment when the idea does not hold it', () => {
    const text = describeFilm(concept({ moment: 'The lid lifts.' }))
    expect(text).toContain('\nMoment: The lid lifts.\n')
    expect(text.indexOf('Idea:')).toBeLessThan(text.indexOf('Moment:'))
    expect(text.indexOf('Moment:')).toBeLessThan(text.indexOf('Why it works:'))
  })

  test('leaves the moment out when the idea already holds it', () => {
    const text = describeFilm(
      concept({
        idea: 'A cook sets a lid. TURN: The lid lifts. PAY-OFF: Quiet.',
        moment: 'The lid lifts.',
      }),
    )
    expect(text).not.toContain('Moment:')
  })
})

describe('filmComparePrompt', () => {
  test('holds the brief, both options and the JSON skeleton', () => {
    const prompt = filmComparePrompt(
      'A brand brief.',
      concept({ title: 'Lid' }),
      concept({ title: 'Pan' }),
    )
    expect(prompt).toContain('BRIEF:\nA brand brief.\n\nOPTION A:\nTitle: Lid')
    expect(prompt).toContain('\n\nOPTION B:\nTitle: Pan')
    expect(prompt).toContain('Which film should we make? JSON:')
    for (const key of [
      'retell',
      'strangerGetsIt',
      'turnVisible',
      'needsReadableText',
      'needsSound',
      'shootable',
      'breaksCallSheet',
      'winner',
      'reason',
      'confidence',
    ]) {
      expect(prompt).toContain(`"${key}"`)
    }
  })
})

describe('FILM_JUDGE_SYSTEM', () => {
  test('says it is not judging posters and lists the facts', () => {
    expect(FILM_JUDGE_SYSTEM).toStartWith(
      'You judge two ideas for a short brand film',
    )
    expect(FILM_JUDGE_SYSTEM).toContain('You are not judging posters.')
    expect(FILM_JUDGE_SYSTEM).toContain('- breaksCallSheet:')
    expect(FILM_JUDGE_SYSTEM).toEndWith('Be decisive.')
  })
})

type Seen = { a: string; b: string }

function faultingTitle(title: string, seen: Seen[] = []): AskFilmCompare {
  return async (input) => {
    seen.push({ a: input.a.title, b: input.b.title })
    return pass({
      a: input.a.title === title ? facts({ shootable: false }) : facts(),
      b: input.b.title === title ? facts({ shootable: false }) : facts(),
      winner: 'A',
    })
  }
}

describe('askFilmCompare', () => {
  test('in mock mode the first title alphabetically wins', async () => {
    const a = concept({ id: 'c1', title: 'Lid' })
    const b = concept({ id: 'c2', title: 'Pan' })
    const fwd = await askFilmCompare({ a, b, brief: 'x' })
    const rev = await askFilmCompare({ a: b, b: a, brief: 'x' })
    expect(fwd.winner).toBe('A')
    expect(rev.winner).toBe('B')
    expect(fwd.confidence).toBe(0.7)
    expect(fwd.reason).toBe('Mock film judge prefers Lid.')
    expect(fwd.a.retell).toBe('Mock retell of Lid.')
    expect(faultsOf(fwd.a)).toEqual([])
    expect(faultsOf(fwd.b)).toEqual([])
  })

  test('on equal titles A wins', async () => {
    const a = concept({ id: 'c1', title: 'Same' })
    const b = concept({ id: 'c2', title: 'Same' })
    expect((await askFilmCompare({ a, b, brief: 'x' })).winner).toBe('A')
  })
})

describe('filmJudgePair', () => {
  test('asks twice with the options swapped', async () => {
    const seen: Seen[] = []
    const out = await filmJudgePair(
      'A brief.',
      contender('c1', 'Lid'),
      contender('c2', 'Pan'),
      'R1',
      undefined,
      faultingTitle('nothing', seen),
    )
    expect(seen).toEqual([
      { a: 'Lid', b: 'Pan' },
      { a: 'Pan', b: 'Lid' },
    ])
    expect(out.round).toBe('R1')
  })

  test('passes the brief to the ask', async () => {
    const briefs: string[] = []
    const ask: AskFilmCompare = async (input) => {
      briefs.push(input.brief)
      return pass()
    }
    await filmJudgePair(
      'The brief.',
      contender('c1', 'Lid'),
      contender('c2', 'Pan'),
      'R1',
      undefined,
      ask,
    )
    expect(briefs).toEqual(['The brief.', 'The brief.'])
  })

  test('one rejected pass still gives a result, not consistent', async () => {
    let calls = 0
    const ask: AskFilmCompare = async () => {
      calls += 1
      if (calls === 1) throw new Error('router down')
      return pass({ winner: 'A' })
    }
    const out = await filmJudgePair(
      'A brief.',
      contender('c1', 'Lid'),
      contender('c2', 'Pan'),
      'R1',
      undefined,
      ask,
    )
    expect(out.consistent).toBe(false)
    expect(out.winner).toBe('c2')
  })

  test('both rejected falls back to the poster judge and says so', async () => {
    const run = new Run('judge test', {})
    const ask: AskFilmCompare = async () => {
      throw new Error('router down\nmore')
    }
    const out = await filmJudgePair(
      'A brief.',
      contender('c1', 'Lid'),
      contender('c2', 'Pan'),
      'R1',
      run,
      ask,
    )
    expect(out.a).toBe('c1')
    expect(['c1', 'c2']).toContain(out.winner)
    const errors = run.state.events.filter((e) => e.stage === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toBe(
      'film judge failed, poster judge used: router down',
    )
  })

  test('two contenders with images never call the film ask', async () => {
    let calls = 0
    const ask: AskFilmCompare = async () => {
      calls += 1
      return pass()
    }
    const a = contender('c1', 'Lid', 'https://example.test/a.png')
    const b = contender('c2', 'Pan', 'https://example.test/b.png')
    const out = await filmJudgePair('A brief.', a, b, 'R1', undefined, ask)
    expect(calls).toBe(0)
    expect(out).toEqual(await judgePair('A brief.', a, b, 'R1'))
  })

  test('one image alone does not skip the film ask', async () => {
    let calls = 0
    const ask: AskFilmCompare = async () => {
      calls += 1
      return pass()
    }
    const a = contender('c1', 'Lid', 'https://example.test/a.png')
    await filmJudgePair(
      'A brief.',
      a,
      contender('c2', 'Pan'),
      'R1',
      undefined,
      ask,
    )
    expect(calls).toBe(2)
  })

  test('in mock mode the default ask gives a consistent result', async () => {
    const out = await filmJudgePair(
      'A brief.',
      contender('c1', 'Lid'),
      contender('c2', 'Pan'),
      'R1',
    )
    expect(out.consistent).toBe(true)
    expect(out.winner).toBe('c1')
  })
})

describe('filmTournament', () => {
  const field = [
    contender('c1', 'Lid'),
    contender('c2', 'Pan'),
    contender('c3', 'Cup'),
    contender('c4', 'Jar'),
  ]

  test('ranks all four contenders and returns the matches', async () => {
    const out = await filmTournament(
      'A brief.',
      field,
      'Film',
      undefined,
      faultingTitle('nothing'),
    )
    expect(out.ranked).toHaveLength(4)
    expect(new Set(out.ranked.map((c) => c.concept.id)).size).toBe(4)
    expect(out.matches.length).toBeGreaterThan(0)
  })

  test('a contender the ask always faults ranks last', async () => {
    const out = await filmTournament(
      'A brief.',
      field,
      'Film',
      undefined,
      faultingTitle('Cup'),
    )
    expect(out.ranked.at(-1)?.concept.title).toBe('Cup')
  })

  test('runs offline with the default ask', async () => {
    const out = await filmTournament('A brief.', field, 'Film')
    expect(out.ranked).toHaveLength(4)
  })
})

describe('tournament', () => {
  test('still ranks with the default judge', async () => {
    const field = [
      contender('c1', 'Lid'),
      contender('c2', 'Pan'),
      contender('c3', 'Cup'),
    ]
    const out = await tournament('A brief.', field, 'X')
    expect(out.ranked).toHaveLength(3)
    expect(out.matches).toHaveLength(3)
  })
})
