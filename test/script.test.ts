import { describe, expect, test } from 'bun:test'

import {
  checkScript,
  claimOverlap,
  decideScript,
  type LineAnswer,
  type LineTicket,
  rewriteNote,
  type ScriptAnswers,
  type ScriptInput,
} from '../src/film/script.ts'

const BRAND = {
  description: 'oat milk made for coffee',
  mustNotInvent: ['awards', 'health claims', 'prices'],
  name: 'Minor Figures',
  tone: 'dry, warm, a bit odd',
}

const BRIEF =
  'Minor Figures makes oat milk for coffee. Barista-grade, plant-based.'

function input(lines: Partial<Record<string, string>>, end: string) {
  const shots = [
    { action: 'she shuts a bus engine cover', durationS: 4, id: 's1' },
    { action: 'she pours oat milk into coffee', durationS: 4, id: 's2' },
    { action: 'first sip, eyes shut', durationS: 3.5, id: 's3' },
    { action: 'on the roof with the mug', durationS: 4, id: 's4' },
  ].map((s) => {
    const line = lines[s.id]
    return { ...s, why: 'it earns its place', ...(line ? { line } : {}) }
  })
  const out: ScriptInput = {
    brand: BRAND,
    briefText: BRIEF,
    conceit: null,
    endLine: end,
    shots,
  }
  return out
}

function good(key: string, more: Partial<LineAnswer> = {}): LineAnswer {
  return {
    adds: 'gives the picture a past',
    claim: null,
    claimForbidden: null,
    claimInBrief: true,
    claimIndex: null,
    conceitQuote: '',
    intended: false,
    inVoice: true,
    key,
    misread: '',
    misreadKind: 'none',
    showsAlready: false,
    ...more,
  }
}

function answers(
  lines: LineAnswer[],
  more: Partial<ScriptAnswers> = {},
): ScriptAnswers {
  return {
    endEarned: true,
    flows: true,
    lines,
    wholeRead: 'A mechanic ends a long night with a coffee.',
    ...more,
  }
}

function ticket(tickets: LineTicket[], ref: string, kind = 'line') {
  const t = tickets.find((tk) => tk.ref === ref && tk.kind === kind)
  if (!t) throw new Error(`no ticket for ${ref} ${kind}`)
  return t
}

describe('decideScript', () => {
  describe('WHEN every line earns its place', () => {
    const inp = input(
      { s1: 'Twelve hours under a bus.', s3: 'Mags has had worse nights.' },
      "For whoever's still up.",
    )
    const v = decideScript(
      inp,
      answers([good('s1/line'), good('s3/line'), good('end/end')]),
    )

    test('signs off with every ticket KEEP', () => {
      expect(v.verdict).toBe('SIGN-OFF')
      expect(v.defects).toEqual([])
      expect(v.tickets.map((t) => t.decision)).toEqual([
        'KEEP',
        'KEEP',
        'KEEP',
      ])
    })

    test('gives silent shots no ticket', () => {
      expect(v.tickets.map((t) => t.ref)).toEqual(['s1', 's3', 'end'])
    })
  })

  describe('WHEN a line adds nothing', () => {
    test('cuts it', () => {
      const v = decideScript(
        input({ s1: 'Morning.' }, 'Still up.'),
        answers([good('s1/line', { adds: '' }), good('end/end')]),
      )
      expect(ticket(v.tickets, 's1').decision).toBe('CUT')
      expect(v.verdict).toBe('REJECTED')
    })
  })

  describe('WHEN a line says what the picture shows', () => {
    test('cuts it, with the reason', () => {
      const v = decideScript(
        input({ s1: 'A mechanic closes the engine cover.' }, 'Still up.'),
        answers([good('s1/line', { showsAlready: true }), good('end/end')]),
      )
      const t = ticket(v.tickets, 's1')
      expect(t.decision).toBe('CUT')
      expect(t.reasons.join(' ')).toContain('picture already shows')
    })
  })

  describe('WHEN a line uses advert filler', () => {
    test('asks for a rewrite and names the word, any case', () => {
      const v = decideScript(
        input({ s2: 'ELEVATE your morning ritual.' }, 'Still up.'),
        answers([good('s2/line'), good('end/end')]),
      )
      const t = ticket(v.tickets, 's2')
      expect(t.decision).toBe('REWRITE')
      expect(t.reasons.join(' ')).toContain('elevate')
    })

    test('does not fire on a word that only contains it', () => {
      const v = decideScript(
        input({ s2: 'The elevator is broken again.' }, 'Still up.'),
        answers([good('s2/line'), good('end/end')]),
      )
      expect(ticket(v.tickets, 's2').decision).toBe('KEEP')
    })
  })

  describe('WHEN a line is too long to say in the shot', () => {
    const long =
      'Twelve hours under a bus, and the long night is finally over now.'
    const v = decideScript(
      input({ s4: long }, 'Still up.'),
      answers([good('s4/line'), good('end/end')]),
    )

    test('asks for a rewrite with the word budget', () => {
      const t = ticket(v.tickets, 's4')
      expect(t.decision).toBe('REWRITE')
      expect(t.note).toContain('12 words')
    })
  })

  describe('WITH a shorter shot', () => {
    test('the budget follows the duration', () => {
      const words = 'one two three four five six seven eight nine ten eleven'
      const inp = input({ s3: words }, 'x')
      const v = decideScript(
        inp,
        answers([good('s3/line'), good('end/end')]),
      )
      expect(ticket(v.tickets, 's3').note).toContain('10 words')
    })
  })

  describe('WHEN a line makes a claim', () => {
    test('WITHOUT support in the brief, asks for a rewrite', () => {
      const v = decideScript(
        input({ s3: 'Made from Swedish oats.' }, 'Still up.'),
        answers([
          good('s3/line', {
            claim: 'made from Swedish oats',
            claimInBrief: false,
          }),
          good('end/end'),
        ]),
      )
      const t = ticket(v.tickets, 's3')
      expect(t.decision).toBe('REWRITE')
      expect(t.reasons.join(' ')).toContain('brief does not support')
    })

    test('AND it touches a must-not-invent topic, asks for a rewrite', () => {
      const v = decideScript(
        input({ s3: "Voted Britain's best oat milk." }, 'Still up.'),
        answers([
          good('s3/line', {
            claim: "voted Britain's best",
            claimForbidden: 'awards',
            claimInBrief: true,
          }),
          good('end/end'),
        ]),
      )
      const t = ticket(v.tickets, 's3')
      expect(t.decision).toBe('REWRITE')
      expect(t.reasons.join(' ')).toContain('awards')
    })

    test('AND code catches an award word the answers missed', () => {
      const v = decideScript(
        input({ s3: 'The award-winning oat milk.' }, 'Still up.'),
        answers([good('s3/line'), good('end/end')]),
      )
      const t = ticket(v.tickets, 's3')
      expect(t.decision).toBe('REWRITE')
      expect(t.reasons.join(' ')).toContain('awards')
    })

    test('WITH support in the brief, keeps it', () => {
      const v = decideScript(
        input({ s3: 'Barista-grade, apparently.' }, 'Still up.'),
        answers([
          good('s3/line', { claim: 'barista-grade', claimInBrief: true }),
          good('end/end'),
        ]),
      )
      expect(ticket(v.tickets, 's3').decision).toBe('KEEP')
    })
  })

  describe('WHEN a line is out of voice', () => {
    test('asks for a rewrite naming the tone', () => {
      const v = decideScript(
        input({ s3: 'Get yours today!' }, 'Still up.'),
        answers([good('s3/line', { inVoice: false }), good('end/end')]),
      )
      const t = ticket(v.tickets, 's3')
      expect(t.decision).toBe('REWRITE')
      expect(t.note).toContain('dry, warm, a bit odd')
    })
  })

  describe('WHEN a line repeats another', () => {
    test('cuts a line equal to the end line, ignoring case and stops', () => {
      const v = decideScript(
        input({ s4: "for WHOEVER'S still up" }, "For whoever's still up."),
        answers([good('s4/line'), good('end/end')]),
      )
      expect(ticket(v.tickets, 's4').decision).toBe('CUT')
      expect(ticket(v.tickets, 'end', 'end').decision).toBe('KEEP')
    })

    test('cuts the later of two equal lines', () => {
      const v = decideScript(
        input({ s1: 'Long night.', s3: 'Long night!' }, 'Still up.'),
        answers([good('s1/line'), good('s3/line'), good('end/end')]),
      )
      expect(ticket(v.tickets, 's1').decision).toBe('KEEP')
      expect(ticket(v.tickets, 's3').decision).toBe('CUT')
    })
  })

  describe('WHEN the film does not set up the end line', () => {
    test('asks for the end line to be rewritten, never cut', () => {
      const v = decideScript(
        input({ s1: 'Twelve hours under a bus.' }, 'Still up.'),
        answers([good('s1/line'), good('end/end', { adds: '' })], {
          endEarned: false,
        }),
      )
      const t = ticket(v.tickets, 'end', 'end')
      expect(t.decision).toBe('REWRITE')
      expect(t.reasons.join(' ')).toContain('does not set up')
    })
  })

  describe('WHEN the lines do not read as one thought', () => {
    test('rejects, quoting the whole read', () => {
      const v = decideScript(
        input({ s1: 'Twelve hours under a bus.' }, 'Still up.'),
        answers([good('s1/line'), good('end/end')], {
          flows: false,
          wholeRead: 'Something about buses, then milk.',
        }),
      )
      expect(v.verdict).toBe('REJECTED')
      expect(v.defects.join(' ')).toContain(
        'Something about buses, then milk.',
      )
    })
  })

  describe('WITH a super', () => {
    test('checks it as its own ticket', () => {
      const inp = input({}, 'Still up.')
      const first = inp.shots[0]
      if (first) first.super = 'Unleash your mornings'
      const v = decideScript(
        inp,
        answers([good('s1/super'), good('end/end')]),
      )
      const t = ticket(v.tickets, 's1', 'super')
      expect(t.decision).toBe('REWRITE')
      expect(t.text).toBe('Unleash your mornings')
    })
  })

  describe('WITHOUT an answer for a line', () => {
    test('does not wave it through', () => {
      const v = decideScript(
        input({ s1: 'Twelve hours under a bus.' }, 'Still up.'),
        answers([good('end/end')]),
      )
      expect(ticket(v.tickets, 's1').decision).not.toBe('KEEP')
    })
  })
})

describe('rewriteNote', () => {
  const v = decideScript(
    input(
      {
        s1: 'A mechanic closes the engine cover.',
        s2: 'Elevate your morning ritual.',
        s3: 'Mags has had worse nights.',
      },
      'Still up.',
    ),
    answers([
      good('s1/line', { showsAlready: true }),
      good('s2/line'),
      good('s3/line'),
      good('end/end'),
    ]),
  )
  const note = rewriteNote(v.tickets)

  test('names each failing line and what to do', () => {
    expect(note).toContain('s1')
    expect(note).toContain('A mechanic closes the engine cover.')
    expect(note).toContain('s2')
    expect(note).toContain('elevate')
  })

  test('leaves passing lines out', () => {
    expect(note).not.toContain('Mags has had worse nights.')
  })

  test('is empty when nothing fails', () => {
    const keep = v.tickets.filter((t) => t.decision === 'KEEP')
    expect(rewriteNote(keep)).toBe('')
  })
})

describe('checkScript', () => {
  test('returns a ticket per spoken line in mock mode', async () => {
    const v = await checkScript(
      input(
        { s1: 'Twelve hours under a bus.', s3: 'Mags has had worse nights.' },
        "For whoever's still up.",
      ),
    )
    expect(v.tickets.map((t) => `${t.ref}/${t.kind}`)).toEqual([
      's1/line',
      's3/line',
      'end/end',
    ])
    expect(v.verdict).toBe('SIGN-OFF')
    expect(v.wholeRead.length).toBeGreaterThan(0)
  })
})

const AWARD = {
  kind: 'award',
  quote: "Minor Figures was voted Britain's best oat milk in 2025.",
  text: "Voted Britain's best oat milk, 2025",
  url: 'https://example.test/awards',
}

function withClaims(inp: ScriptInput, claims = [AWARD]): ScriptInput {
  return { ...inp, brand: { ...inp.brand, claims } }
}

describe('decideScript misreads', () => {
  const bus = 'Twelve hours under a bus.'
  const bike = (conceit: string | null) => ({
    ...input({ s1: bus }, 'Still up.'),
    conceit,
  })
  const misread = (more: Partial<LineAnswer> = {}) =>
    good('s1/line', {
      misread: 'she was run over by a bus',
      misreadKind: 'injury',
      ...more,
    })

  test('WHEN a line can be misread, asks for a rewrite naming it', () => {
    const v = decideScript(
      bike(null),
      answers([misread(), good('end/end')]),
    )
    const t = ticket(v.tickets, 's1')
    expect(t.decision).toBe('REWRITE')
    expect(t.reasons.join(' ')).toContain(
      'can be misread: she was run over by a bus',
    )
  })

  test('WITH a conceit that states the pun, keeps it', () => {
    const conceit =
      'Dark double meaning: "under a bus" sounds like she was run over.'
    const v = decideScript(
      bike(conceit),
      answers([
        misread({
          conceitQuote: 'sounds like she was run over',
          intended: true,
        }),
        good('end/end'),
      ]),
    )
    expect(ticket(v.tickets, 's1').decision).toBe('KEEP')
  })

  test('AND the quote is not in the conceit, still rewrites', () => {
    const v = decideScript(
      bike('She fixes buses all night.'),
      answers([
        misread({ conceitQuote: 'the pun is intended', intended: true }),
        good('end/end'),
      ]),
    )
    expect(ticket(v.tickets, 's1').decision).toBe('REWRITE')
  })
})

describe('decideScript sourced claims', () => {
  const voted = "Voted Britain's best oat milk."
  const claimLine = (more: Partial<LineAnswer> = {}) =>
    good('s3/line', {
      claim: "voted Britain's best",
      claimForbidden: 'awards',
      claimInBrief: false,
      ...more,
    })

  test('WITH a matching sourced claim, keeps it and carries the source', () => {
    const v = decideScript(
      withClaims(input({ s3: voted }, 'Still up.')),
      answers([claimLine({ claimIndex: 1 }), good('end/end')]),
    )
    const t = ticket(v.tickets, 's3')
    expect(t.decision).toBe('KEEP')
    expect(t.source).toEqual({ quote: AWARD.quote, url: AWARD.url })
  })

  test('WITHOUT claims, asks for a rewrite: no source', () => {
    const v = decideScript(
      input({ s3: voted }, 'Still up.'),
      answers([claimLine(), good('end/end')]),
    )
    const t = ticket(v.tickets, 's3')
    expect(t.decision).toBe('REWRITE')
    expect(t.reasons.join(' ')).toContain('claim has no source')
  })

  test('WITH an index that does not exist, asks for a rewrite', () => {
    const v = decideScript(
      withClaims(input({ s3: voted }, 'Still up.')),
      answers([claimLine({ claimIndex: 5 }), good('end/end')]),
    )
    const t = ticket(v.tickets, 's3')
    expect(t.decision).toBe('REWRITE')
    expect(t.reasons.join(' ')).toContain('claim has no source')
  })

  test('WITH an index whose words do not match, asks for a rewrite', () => {
    const v = decideScript(
      withClaims(input({ s3: 'Certified organic since 1990.' }, 'x')),
      answers([
        claimLine({ claim: 'certified organic', claimIndex: 1 }),
        good('end/end'),
      ]),
    )
    expect(ticket(v.tickets, 's3').decision).toBe('REWRITE')
  })

  test('AND it adds nothing, a source does not save it', () => {
    const v = decideScript(
      withClaims(input({ s3: voted }, 'Still up.')),
      answers([claimLine({ adds: '', claimIndex: 1 }), good('end/end')]),
    )
    expect(ticket(v.tickets, 's3').decision).toBe('CUT')
  })

  test('WHEN no line uses a sourced claim, says so in wholeRead', () => {
    const v = decideScript(
      withClaims(input({ s1: 'Twelve hours on the night shift.' }, 'x')),
      answers([good('s1/line'), good('end/end')]),
    )
    expect(v.wholeRead).toContain('a true claim is unused')
    expect(v.verdict).toBe('SIGN-OFF')
  })

  test('rewriteNote lists the sourced claims free to use', () => {
    const v = decideScript(
      input({ s2: 'Elevate your morning.' }, 'x'),
      answers([good('s2/line'), good('end/end')]),
    )
    const note = rewriteNote(v.tickets, [AWARD])
    expect(note).toContain(AWARD.text)
  })
})

describe('claimOverlap', () => {
  test('passes on shared content words, fails on unrelated ones', () => {
    expect(claimOverlap("Voted Britain's best oat milk.", AWARD)).toBe(true)
    expect(claimOverlap('Britain at dawn.', AWARD)).toBe(false)
    expect(claimOverlap('Certified organic since 1990.', AWARD)).toBe(false)
  })
})
