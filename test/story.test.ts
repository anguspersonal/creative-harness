import { afterEach, describe, expect, test } from 'bun:test'

import { complete } from '../src/llm.ts'
import {
  type Beat,
  checkStory,
  keepForCap,
  spineIssues,
  storyDecision,
  storyView,
  type StoryVerdict,
} from '../src/film/story.ts'
import {
  type Shot,
  type Treatment,
  treatmentSchema,
} from '../src/film/types.ts'

const SPINE = {
  brandRole: 'tool' as const,
  logline: 'A tired cyclist fixes a flat with a pump and makes the last train.',
  obstacle: 'Her back tyre goes flat on the bridge.',
  payoff: 'She steps on the train as the doors close.',
  turn: 'She pulls the pump from her bag and inflates the tyre.',
  want: 'She wants to catch the last train home.',
  who: 'A tired cyclist in a yellow coat',
}

function shot(id: string, beat?: Beat): Shot {
  return {
    action: `Action of ${id}`,
    durationS: 4,
    id,
    location: 'bridge',
    motion: 'Slow push-in.',
    product: 'absent',
    setting: `Setting of ${id}`,
    size: 'wide',
    state: `State of ${id}`,
    why: `A secret reason for ${id} that only the writer knows`,
    ...(beat ? { beat } : {}),
  }
}

function treatment(beats: (Beat | undefined)[], spine = true): Treatment {
  return {
    cast: null,
    conceit: 'A hidden conceit',
    endLine: 'Always ready',
    locked: false,
    look: 'Dusk, 35mm.',
    shots: beats.map((b, i) => shot(`s${i + 1}`, b)),
    sound: { mode: 'supers', musicStyles: [], voice: '' },
    words: { system: 'cards', why: '' },
    ...(spine ? { spine: SPINE } : {}),
  }
}

const SOUND: Beat[] = ['setup', 'problem', 'turn', 'payoff']

describe('storyView', () => {
  test('WHEN built THEN it carries no writer-only fields', () => {
    const t = treatment(SOUND)
    t.shots[1] = { ...t.shots[1]!, line: 'Ten past.', lineWhy: 'the time' }
    const v = storyView(t, 'Pumpco')
    const text = JSON.stringify(v)
    expect(text).not.toContain('secret reason')
    expect(text).not.toContain('State of')
    expect(text).not.toContain('hidden conceit')
    expect(text).not.toContain('last train home')
    expect(text).not.toContain('lineWhy')
    expect(text).not.toContain('beat')
    expect(v.brand).toBe('Pumpco')
    expect(v.endLine).toBe('Always ready')
    expect(v.shots[1]).toEqual({
      action: 'Action of s2',
      line: 'Ten past.',
      setting: 'Setting of s2',
    })
  })
})

describe('spineIssues', () => {
  test('WHEN sound THEN empty', () => {
    expect(spineIssues(treatment(SOUND))).toEqual([])
  })

  test('WITHOUT a spine THEN flagged', () => {
    expect(spineIssues(treatment(SOUND, false)).join(' ')).toMatch(/spine/)
  })

  test('WITH a long logline THEN flagged', () => {
    const t = treatment(SOUND)
    t.spine = { ...SPINE, logline: Array(26).fill('word').join(' ') }
    expect(spineIssues(t).join(' ')).toMatch(/25 words/)
  })

  test('WITH no turn THEN flagged', () => {
    const t = treatment(['setup', 'problem', 'problem', 'payoff'])
    expect(spineIssues(t).join(' ')).toMatch(/turn/)
  })

  test('WITH two turns THEN flagged', () => {
    const t = treatment(['setup', 'turn', 'turn', 'payoff'])
    expect(spineIssues(t).join(' ')).toMatch(/turn/)
  })

  test('WHEN the first shot is not setup THEN flagged', () => {
    const t = treatment(['problem', 'setup', 'turn', 'payoff'])
    expect(spineIssues(t).join(' ')).toMatch(/first shot/i)
  })

  test('WHEN the last shot is not payoff THEN flagged', () => {
    const t = treatment(['setup', 'problem', 'payoff', 'turn'])
    expect(spineIssues(t).join(' ')).toMatch(/last shot/i)
  })

  test('WHEN beats run out of order THEN flagged', () => {
    const t = treatment(['setup', 'turn', 'problem', 'payoff'])
    expect(spineIssues(t).join(' ')).toMatch(/order/)
  })

  test('WITHOUT beats THEN position fills them and they are sound', () => {
    expect(spineIssues(treatment([undefined, undefined, undefined]))).toEqual(
      [],
    )
  })
})

describe('keepForCap', () => {
  const frames = (beats: Beat[]) =>
    beats.map((b, i) => ({ shot: shot(`s${i + 1}`, b) }))
  const beatsOf = (fs: { shot: Shot }[]) => fs.map((f) => f.shot.beat)

  for (const beats of [
    SOUND,
    ['setup', 'problem', 'problem', 'turn', 'payoff'] as Beat[],
    ['setup', 'setup', 'problem', 'turn', 'payoff'] as Beat[],
  ]) {
    for (const cap of [3, 2, 1]) {
      const name = `WITH ${beats.length} shots AND cap ${cap} THEN payoff`
      test(name, () => {
        const kept = keepForCap(frames(beats), cap)
        expect(kept).toHaveLength(cap)
        expect(beatsOf(kept)).toContain('payoff')
        if (cap >= 2) expect(beatsOf(kept)).toContain('turn')
        if (cap >= 3) expect(kept[0]!.shot.id).toBe('s1')
        const ids = kept.map((f) => Number(f.shot.id.slice(1)))
        expect(ids).toEqual([...ids].sort((a, b) => a - b))
      })
    }
  }

  test('WITH cap 1 THEN the payoff alone', () => {
    expect(beatsOf(keepForCap(frames(SOUND), 1))).toEqual(['payoff'])
  })

  test('WHEN under the cap THEN unchanged', () => {
    expect(keepForCap(frames(SOUND), 6)).toHaveLength(4)
  })

  test('WITH extra setups AND cap 4 THEN the problem goes first', () => {
    const kept = keepForCap(
      frames(['setup', 'setup', 'problem', 'turn', 'payoff']),
      4,
    )
    expect(beatsOf(kept)).toEqual(['setup', 'setup', 'turn', 'payoff'])
  })

  test('WITHOUT beats THEN position decides', () => {
    const fs = [1, 2, 3, 4, 5].map((i) => ({ shot: shot(`s${i}`) }))
    const kept = keepForCap(fs, 3).map((f) => f.shot.id)
    expect(kept).toEqual(['s1', 's4', 's5'])
  })
})

describe('checkStory', () => {
  const env = { ...process.env }
  afterEach(() => {
    process.env = { ...env }
  })

  test('WHEN every element is seen THEN CLEAR', async () => {
    const v = await checkStory(treatment(SOUND), { brand: 'Pumpco' })
    expect(v.decision).toBe('CLEAR')
    expect(v.gaps).toEqual([])
    expect(v.note).toBe('')
    expect(v.read?.retell).toBeTruthy()
  })

  test('WHEN one element is missing THEN REWRITE with its gap', async () => {
    process.env.MOCK_STORY_MISSING = 'want'
    const v = await checkStory(treatment(SOUND), { brand: 'Pumpco' })
    expect(v.decision).toBe('REWRITE')
    expect(v.score?.want).toBe('missing')
    expect(v.gaps.join(' ')).toMatch(/want/i)
    expect(v.note).not.toBe('')
  })

  test('WITH a blocking confusion THEN REWRITE', async () => {
    process.env.MOCK_STORY_BLOCKING = 'a carton on a bollard'
    const v = await checkStory(treatment(SOUND), { brand: 'Pumpco' })
    expect(v.decision).toBe('REWRITE')
    expect(v.gaps.join(' ')).toMatch(/carton on a bollard/)
  })

  test('WITH a detail confusion only THEN CLEAR', async () => {
    process.env.MOCK_STORY_DETAIL = 'the colour of her coat'
    const v = await checkStory(treatment(SOUND), { brand: 'Pumpco' })
    expect(v.decision).toBe('CLEAR')
  })

  test('WHEN the spine is unsound THEN REWRITE', async () => {
    const v = await checkStory(treatment(['setup', 'problem', 'payoff']), {
      brand: 'Pumpco',
    })
    expect(v.decision).toBe('REWRITE')
    expect(v.gaps.join(' ')).toMatch(/turn/)
  })

  test('WHEN a call throws THEN SKIPPED, never thrown', async () => {
    process.env.MOCK_FAIL = '^story\\.read'
    const v = await checkStory(treatment(SOUND), { brand: 'Pumpco' })
    expect(v.decision).toBe('SKIPPED')
    expect(v.gaps[0]).toMatch(/mock failure/)
  })

  test('WHEN the deadline has passed THEN SKIPPED', async () => {
    const v = await checkStory(treatment(SOUND), {
      brand: 'Pumpco',
      deadlineAt: Date.now() - 1,
    })
    expect(v.decision).toBe('SKIPPED')
  })

  test('WITH frames THEN the reader gets the stills', async () => {
    process.env.MOCK_FAIL = '^story\\.read:vision$'
    const v = await checkStory(treatment(SOUND), {
      brand: 'Pumpco',
      frameUrls: ['https://x/1.png'],
    })
    expect(v.decision).toBe('SKIPPED')
  })
})

describe('storyDecision', () => {
  test('WHEN built THEN it names the stage and subject', () => {
    const v: StoryVerdict = {
      decision: 'REWRITE',
      gaps: ['The viewer cannot tell what she wants.'],
      note: 'Show what she wants.',
    }
    const d = storyDecision(v, {
      at: 'storyboard',
      conceptId: 'c2',
      spine: SPINE,
    })
    expect(d.stage).toBe('storyboard')
    expect(d.subject).toBe('c2/story')
    expect(d.decision).toBe('REWRITE')
    expect(d.reasons).toEqual(v.gaps)
    expect(d.detail).toEqual({
      at: 'storyboard',
      read: undefined,
      score: undefined,
      spine: SPINE,
    })
  })
})

describe('treatment schema', () => {
  const raw = {
    cast: null,
    conceit: null,
    endLine: 'Always ready',
    look: 'Dusk.',
    shots: [1, 2, 3, 4].map((i) => ({
      action: 'a',
      durationS: 4,
      id: `s${i}`,
      location: 'l',
      motion: 'm',
      product: 'absent',
      setting: 's',
      size: 'wide',
      why: 'a reason long enough',
    })),
    sound: { mode: 'none' },
  }

  test('WITHOUT spine or beats THEN it parses and fills beats', () => {
    const t = treatmentSchema({ productAllowed: false }).parse(raw)
    expect(t.spine).toBeUndefined()
    expect(t.shots.map((s) => s.beat)).toEqual([
      'setup',
      'problem',
      'turn',
      'payoff',
    ])
  })

  test('WITH a broken spine THEN it parses as undefined', () => {
    const t = treatmentSchema({ productAllowed: false }).parse({
      ...raw,
      spine: { who: 3 },
    })
    expect(t.spine).toBeUndefined()
  })

  test('WHEN the offline writer answers THEN spine and beats', async () => {
    const reply = await complete({
      prompt: 'Shot count: 4\nProduct allowed: no',
      system: '',
      task: 'film.treatment',
    })
    const t = treatmentSchema({ productAllowed: false }).parse(
      JSON.parse(reply),
    )
    expect(t.spine?.brandRole).toBe('tool')
    expect(spineIssues(t)).toEqual([])
  })

  test('WITH an unknown beat name THEN position fills it', () => {
    const t = treatmentSchema({ productAllowed: false }).parse({
      ...raw,
      shots: raw.shots.map((s, i) => ({
        ...s,
        beat: ['setup', 'climax', 'turn', 'payoff'][i],
      })),
    })
    expect(t.shots[1]?.beat).toBe('problem')
  })

  test('WITH some beats missing THEN only those are filled', () => {
    const t = treatmentSchema({ productAllowed: false }).parse({
      ...raw,
      shots: raw.shots.map((s, i) => (i === 1 ? { ...s, beat: 'turn' } : s)),
    })
    expect(t.shots.map((s) => s.beat)).toEqual([
      'setup',
      'turn',
      'turn',
      'payoff',
    ])
  })

  test('WITH a spine missing a field THEN it parses as undefined', () => {
    const { want: _, ...partial } = SPINE
    const t = treatmentSchema({ productAllowed: false }).parse({
      ...raw,
      spine: partial,
    })
    expect(t.spine).toBeUndefined()
  })

  test('WITH an unknown brandRole THEN the film still parses', () => {
    const t = treatmentSchema({ productAllowed: false }).parse({
      ...raw,
      spine: { ...SPINE, brandRole: 'hero' },
    })
    expect(t.spine).toBeUndefined()
    expect(t.shots).toHaveLength(4)
  })

  test('WITH a spine and beats THEN both survive', () => {
    const t = treatmentSchema({ productAllowed: false }).parse({
      ...raw,
      shots: raw.shots.map((s, i) => ({ ...s, beat: SOUND[i] })),
      spine: SPINE,
    })
    expect(t.spine?.brandRole).toBe('tool')
    expect(t.shots[1]?.beat).toBe('problem')
  })
})
