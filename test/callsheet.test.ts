import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  allowsProduct,
  askCallSheet,
  type CallSheet,
  type CallSheetAnswers,
  CallSheetAnswersSchema,
  callSheetDigest,
  decideCallSheet,
  fallbackAnswers,
  kitFor,
  startCallSheet,
  TEMPO_SHOTS,
  writeCallSheet,
} from '../src/film/callsheet.ts'
import {
  CALLSHEET_SYSTEM,
  callSheetPrompt,
  LEAD_ORDERS,
  PRODUCT_ORDERS,
  TEMPO_ORDERS,
} from '../src/film/callsheet-prompts.ts'
import type { BrandKit } from '../src/brand/kit.ts'
import { Run } from '../src/trace.ts'

function brief(file: string): string {
  return readFileSync(resolve(import.meta.dir, '../briefs', file), 'utf8')
}

const EP = brief('01-ep-133.md')
const NIKE = brief('02-nike.md')
const MINOR = brief('03-minor-figures.md')
const GRANOLA = brief('04-granola.md')

function kit(more: Partial<BrandKit> = {}): BrandKit {
  return {
    description: 'A brand.',
    isPhysical: true,
    lifestyleRefs: [],
    mustNotInvent: [],
    name: 'Brand',
    notes: [],
    palette: [],
    productDescription: 'A thing.',
    productRefs: [],
    tone: 'plain',
    ...more,
  }
}

function answers(more: Partial<CallSheetAnswers> = {}): CallSheetAnswers {
  return {
    action: 'Try it',
    asksForNewProduct: false,
    audience: 'A person in a hurry',
    makesSound: false,
    namesOneProduct: true,
    proof: 'The thing being used.',
    proposition: 'It does the one thing well.',
    risks: [],
    sells: 'object',
    signOff: null,
    sonicIdea: 'Room tone and one clear sound',
    subject: 'The thing',
    tempo: 'build',
    words: 'supers',
    ...more,
  }
}

const EP_ANSWERS = answers({
  makesSound: true,
  risks: ['dense-legends', 'hands'],
  subject: 'EP-133',
  words: 'narrator',
})
const NIKE_ANSWERS = answers({
  namesOneProduct: false,
  risks: ['likeness'],
  sells: 'wearable',
  signOff: 'Just Do It',
  subject: 'Nike',
})
const MINOR_ANSWERS = answers({
  namesOneProduct: false,
  risks: ['liquids'],
  sells: 'consumable',
  subject: 'Oat milk',
})
const GRANOLA_ANSWERS = answers({
  sells: 'software',
  subject: 'Granola',
})

const EP_KIT = kit({
  name: 'EP-133',
  productRefs: ['https://x/ep.png'],
  productSource: 'site',
})
const NIKE_KIT = kit({
  name: 'Nike',
  productRefs: ['https://x/design.png'],
  productSource: 'designed',
})
const MINOR_KIT = kit({
  name: 'Minor Figures',
  productRefs: ['https://x/oat.png'],
  productSource: 'search',
})
const GRANOLA_KIT = kit({ isPhysical: false, name: 'Granola' })

function sheet(
  a: CallSheetAnswers,
  k: BrandKit,
  briefText: string,
  transcript?: string[],
): CallSheet {
  return decideCallSheet(a, { briefText, kit: k, transcript })
}

const SOUND_NOTE =
  "Sound leads: a narrator would cover the product's own sound."

describe('decideCallSheet', () => {
  describe('WHEN the brief is the EP-133', () => {
    const s = sheet(EP_ANSWERS, EP_KIT, EP)

    test('shows the real photo, leads with sound, drops the narrator', () => {
      expect(s.product).toBe('real-photo')
      expect(s.lead).toBe('sound')
      expect(s.words).toBe('supers')
      expect(s.notes).toContain(SOUND_NOTE)
      expect(allowsProduct(s, EP_KIT)).toBe(true)
    })

    test('keeps the model risks, sorted', () => {
      expect(s.risks).toEqual(['dense-legends', 'hands'])
    })

    describe('WITH a supplied transcript', () => {
      const t = sheet(EP_ANSWERS, EP_KIT, EP, ['Line one.'])

      test('speaks it, and says why', () => {
        expect(t.words).toBe('narrator')
        expect(t.notes).toContain('Supplied words are spoken.')
        expect(t.notes).not.toContain(SOUND_NOTE)
      })
    })

    describe('WITH a transcript of blank lines only', () => {
      test('is not a transcript', () => {
        const t = sheet(EP_ANSWERS, EP_KIT, EP, ['', '  '])
        expect(t.words).toBe('supers')
      })
    })

    describe('WITHOUT product refs', () => {
      const bare = kit({
        name: 'EP-133',
        productRefs: [],
        productSource: 'none',
      })
      const t = sheet(EP_ANSWERS, bare, EP)

      test('shows no product but still leads with sound', () => {
        expect(t.product).toBe('absent')
        expect(t.lead).toBe('sound')
        expect(allowsProduct(t, bare)).toBe(false)
      })
    })
  })

  describe('WHEN the brief is Nike', () => {
    const s = sheet(NIKE_ANSWERS, NIKE_KIT, NIKE)

    test('puts people in plain kit and leads with performance', () => {
      expect(s.product).toBe('worn-unbranded')
      expect(s.lead).toBe('performance')
      expect(allowsProduct(s, NIKE_KIT)).toBe(false)
    })

    test('adds garment-logos once, sorted', () => {
      const dup = sheet(
        { ...NIKE_ANSWERS, risks: ['likeness', 'garment-logos'] },
        NIKE_KIT,
        NIKE,
      )
      expect(s.risks).toEqual(['garment-logos', 'likeness'])
      expect(dup.risks).toEqual(['garment-logos', 'likeness'])
    })

    test('drops a sign-off the brief does not hold, with a note', () => {
      expect(s.signOff).toBeNull()
      expect(s.notes).toContain(
        'Sign-off "Just Do It" is not in the brief or the kit; dropped.',
      )
    })

    test('notes that the invented product is not shown', () => {
      expect(s.notes).toContain(
        'The kit holds an invented product; it is not shown for a real ' +
          'brand.',
      )
    })

    describe('WITH the line in the kit notes', () => {
      test('keeps the sign-off', () => {
        const k = kit({ ...NIKE_KIT, notes: ['Tagline: Just Do It.'] })
        const t = sheet(NIKE_ANSWERS, k, NIKE)
        expect(t.signOff).toBe('Just Do It')
        expect(t.notes.join(' ')).not.toContain('Sign-off')
      })
    })

    describe('WITH a tone that holds the line', () => {
      test('still drops it, because tone is not evidence', () => {
        const k = kit({ ...NIKE_KIT, tone: 'Just Do It energy' })
        expect(sheet(NIKE_ANSWERS, k, NIKE).signOff).toBeNull()
      })
    })

    describe('WHEN the brief asks for a new product', () => {
      const asking = { ...NIKE_ANSWERS, asksForNewProduct: true }
      const t = sheet(asking, NIKE_KIT, NIKE)

      test('shows the designed product and leads with performance', () => {
        expect(t.product).toBe('designed')
        expect(t.lead).toBe('performance')
        expect(allowsProduct(t, NIKE_KIT)).toBe(true)
      })

      test('has no invented-product note', () => {
        expect(t.notes.join(' ')).not.toContain('invented product')
      })
    })
  })

  describe('WHEN the brief is Nike and the kit holds real photos', () => {
    const real = kit({
      name: 'Nike',
      productRefs: ['https://x/shoe.png', 'https://x/shoe2.png'],
      productSource: 'search',
    })
    const s = sheet(NIKE_ANSWERS, real, NIKE)

    test('shows the photo, but people in motion still lead', () => {
      expect(s.product).toBe('real-photo')
      expect(s.lead).toBe('performance')
      expect(s.risks).toContain('garment-logos')
      expect(allowsProduct(s, real)).toBe(true)
    })
  })

  describe('WHEN a wearable makes sound', () => {
    test('sound still outranks the wearable', () => {
      const t = sheet({ ...NIKE_ANSWERS, makesSound: true }, NIKE_KIT, NIKE)
      expect(t.lead).toBe('sound')
    })
  })

  describe('WHEN the brief is Minor Figures', () => {
    const s = sheet(MINOR_ANSWERS, MINOR_KIT, MINOR)

    test('shows the real photo and leads with the product', () => {
      expect(s.product).toBe('real-photo')
      expect(s.lead).toBe('product')
      expect(allowsProduct(s, MINOR_KIT)).toBe(true)
    })

    describe('WITH an unknown product source and one ref', () => {
      test('still counts the photo as real', () => {
        const k = kit({ productRefs: ['https://x/oat.png'] })
        expect(sheet(MINOR_ANSWERS, k, MINOR).product).toBe('real-photo')
      })
    })

    describe('WITHOUT refs', () => {
      test('shows no product and leads with performance', () => {
        const t = sheet(MINOR_ANSWERS, kit(), MINOR)
        expect(t.product).toBe('absent')
        expect(t.lead).toBe('performance')
      })
    })
  })

  describe('WHEN the brief is Granola', () => {
    const s = sheet(GRANOLA_ANSWERS, GRANOLA_KIT, GRANOLA)

    test('sets the product in type and never shows a screen', () => {
      expect(s.product).toBe('type')
      expect(s.lead).toBe('type')
      expect(s.risks).toEqual(['screens'])
      expect(allowsProduct(s, GRANOLA_KIT)).toBe(false)
    })

    describe('WITH model risks that include dense legends', () => {
      test('removes them and keeps the rest, sorted', () => {
        const t = sheet(
          { ...GRANOLA_ANSWERS, risks: ['dense-legends', 'hands'] },
          GRANOLA_KIT,
          GRANOLA,
        )
        expect(t.risks).toEqual(['hands', 'screens'])
      })
    })

    describe('WITH a kit that wrongly holds a photo', () => {
      const wrong = kit({
        isPhysical: true,
        name: 'Granola',
        productRefs: ['https://x/shot.png'],
        productSource: 'site',
      })
      const t = sheet(GRANOLA_ANSWERS, wrong, GRANOLA)

      test('still sets the product in type', () => {
        expect(t.product).toBe('type')
        expect(allowsProduct(t, wrong)).toBe(false)
      })
    })
  })

  describe('WHEN a service is sold', () => {
    test('sets the product in type', () => {
      const t = sheet({ ...answers(), sells: 'service' }, kit(), MINOR)
      expect(t.product).toBe('type')
    })
  })

  describe('WHEN the subject is blank', () => {
    test('falls back to the kit name and trims the text', () => {
      const t = sheet(
        { ...answers(), audience: '  Someone  ', subject: '   ' },
        kit({ name: 'Brand' }),
        MINOR,
      )
      expect(t.subject).toBe('Brand')
      expect(t.audience).toBe('Someone')
    })
  })

  describe('WHEN the tempo is chosen', () => {
    test('passes it through and maps it to a shot count', () => {
      const t = sheet({ ...answers(), tempo: 'slow' }, kit(), MINOR)
      expect(t.tempo).toBe('slow')
      expect(TEMPO_SHOTS).toEqual({ build: 4, 'cut-to-beat': 5, slow: 3 })
    })
  })

  describe('WITH a source', () => {
    test('defaults to model and records another when given', () => {
      expect(sheet(answers(), kit(), MINOR).source).toBe('model')
      const f = decideCallSheet(
        answers(),
        { briefText: MINOR, kit: kit() },
        'fallback',
      )
      expect(f.source).toBe('fallback')
    })
  })
})

describe('allowsProduct', () => {
  test('refuses a real-photo sheet when the refs are gone', () => {
    const s = sheet(MINOR_ANSWERS, MINOR_KIT, MINOR)
    expect(allowsProduct(s, { productRefs: [] })).toBe(false)
  })
})

describe('callSheetDigest', () => {
  const nike = sheet(NIKE_ANSWERS, NIKE_KIT, NIKE)
  const digest = callSheetDigest(nike)

  test('opens with the binding header', () => {
    const header = 'CALL SHEET (binding on every department):'
    expect(digest.startsWith(header)).toBe(true)
  })

  test('has no trailing newline', () => {
    expect(digest.endsWith('\n')).toBe(false)
  })

  test('states lead and product with their orders', () => {
    expect(digest).toContain(`LEAD: performance. ${LEAD_ORDERS.performance}`)
    expect(digest).toContain(
      `PRODUCT: worn-unbranded. ${PRODUCT_ORDERS['worn-unbranded']}`,
    )
    expect(digest).toContain(`TEMPO: build. ${TEMPO_ORDERS.build}`)
    expect(digest).toContain('WORDS: supers.')
  })

  test('orders software to be built in type, with no screen', () => {
    const granola = sheet(GRANOLA_ANSWERS, GRANOLA_KIT, GRANOLA)
    expect(callSheetDigest(granola)).toContain(
      'The product is software. Never generate a screen or an interface. ' +
        'Build what it does in typeset words and graphics. ' +
        'Film people with no readable screen in shot.',
    )
  })

  test('says there is no sign-off when there is none', () => {
    expect(digest).toContain(
      "SIGN-OFF: none on record. Write no line as the brand's own.",
    )
  })

  test('lists risks in order', () => {
    const lines = digest.split('\n')
    const garments = lines.findIndex((l) => l.startsWith('- garment-logos: '))
    const likeness = lines.findIndex((l) => l.startsWith('- likeness: '))
    expect(lines).toContain('RISKS:')
    expect(garments).toBeGreaterThan(-1)
    expect(likeness).toBe(garments + 1)
  })

  describe('WITH a sign-off', () => {
    test('quotes it', () => {
      const k = kit({ ...NIKE_KIT, notes: ['Tagline: Just Do It.'] })
      const s = sheet(NIKE_ANSWERS, k, NIKE)
      expect(callSheetDigest(s)).toContain('SIGN-OFF: "Just Do It"')
    })
  })

  describe('WITH a fallback sheet and no risks', () => {
    const k = kit({ name: 'Brand' })
    const facts = { briefText: MINOR, kit: k }
    const s = decideCallSheet(fallbackAnswers(facts), facts, 'fallback')
    const text = callSheetDigest(s)

    test('leaves out the blank fields and the risk block', () => {
      expect(text).not.toContain('AUDIENCE')
      expect(text).not.toContain('PROPOSITION')
      expect(text).not.toContain('PROOF TO SHOW')
      expect(text).not.toContain('ACTION')
      expect(text).not.toContain('SONIC IDEA')
      expect(text).not.toContain('RISKS')
    })

    test('still names the subject', () => {
      expect(text).toContain('SUBJECT: Brand')
    })
  })
})

describe('CallSheetAnswersSchema', () => {
  const base = JSON.parse(JSON.stringify(answers()))

  test('drops unknown risks and keeps known ones', () => {
    const r = CallSheetAnswersSchema.parse({
      ...base,
      risks: ['hands', 'sharks', 7, 'liquids'],
    })
    expect(r.risks).toEqual(['hands', 'liquids'])
  })

  test('turns a missing or malformed risk list into none', () => {
    const text = CallSheetAnswersSchema.parse({ ...base, risks: 'hands' })
    const { risks: _gone, ...without } = base
    expect(text.risks).toEqual([])
    expect(CallSheetAnswersSchema.parse(without).risks).toEqual([])
  })

  test('reads an unknown tempo as build and unknown words as supers', () => {
    const r = CallSheetAnswersSchema.parse({
      ...base,
      tempo: 'frantic',
      words: 'shouting',
    })
    expect(r.tempo).toBe('build')
    expect(r.words).toBe('supers')
  })

  test('reads a blank sign-off as null', () => {
    expect(
      CallSheetAnswersSchema.parse({ ...base, signOff: '   ' }).signOff,
    ).toBeNull()
    expect(
      CallSheetAnswersSchema.parse({ ...base, signOff: 4 }).signOff,
    ).toBeNull()
  })

  test('keeps a written sign-off', () => {
    expect(
      CallSheetAnswersSchema.parse({ ...base, signOff: 'Just Do It' }).signOff,
    ).toBe('Just Do It')
  })

  test('rejects an unknown sells value', () => {
    const r = CallSheetAnswersSchema.safeParse({ ...base, sells: 'vibes' })
    expect(r.success).toBe(false)
  })

  test('rejects a boolean sent as text', () => {
    const r = CallSheetAnswersSchema.safeParse({ ...base, makesSound: 'yes' })
    expect(r.success).toBe(false)
  })

  test('rejects an empty subject', () => {
    const r = CallSheetAnswersSchema.safeParse({ ...base, subject: '' })
    expect(r.success).toBe(false)
  })

  test('defaults action and sonic idea to empty', () => {
    const { action: _a, sonicIdea: _s, ...rest } = base
    const r = CallSheetAnswersSchema.parse(rest)
    expect(r.action).toBe('')
    expect(r.sonicIdea).toBe('')
  })
})

describe('fallbackAnswers', () => {
  test('sells an object when the kit is physical', () => {
    const a = fallbackAnswers({
      briefText: MINOR,
      kit: kit({ isPhysical: true }),
    })
    expect(a.sells).toBe('object')
  })

  test('sells software when the kit is not physical', () => {
    const a = fallbackAnswers({
      briefText: GRANOLA,
      kit: kit({ isPhysical: false }),
    })
    expect(a.sells).toBe('software')
  })

  test('takes the subject from the kit name', () => {
    const a = fallbackAnswers({ briefText: MINOR, kit: kit({ name: 'Oat' }) })
    expect(a.subject).toBe('Oat')
  })
})

describe('callSheetPrompt', () => {
  test('sends the trimmed brief alone', () => {
    const p = callSheetPrompt('  text  ')
    expect(p).toBe('BRIEF:\ntext')
    expect(p).not.toContain('BRAND KIT')
  })
})

describe('CALLSHEET_SYSTEM', () => {
  test('answers from the brief only', () => {
    expect(CALLSHEET_SYSTEM).toContain('Answer from the brief only.')
    expect(CALLSHEET_SYSTEM).not.toContain('brand kit')
  })
})

describe('askCallSheet', () => {
  test('answers at once in mock mode', async () => {
    const a = await askCallSheet({ briefText: MINOR })
    expect(a.subject).toBe('Mock subject')
  })
})

describe('writeCallSheet', () => {
  test('returns a mock sheet in mock mode', async () => {
    const s = await writeCallSheet({ briefText: MINOR, kit: MINOR_KIT })
    expect(s.source).toBe('mock')
  })

  test('falls back, reason last, when the planner is down', async () => {
    const s = await writeCallSheet(
      { briefText: NIKE, kit: NIKE_KIT },
      undefined,
      async () => {
        throw new Error('router down')
      },
    )
    expect(s.source).toBe('fallback')
    expect(s.notes.at(-1)).toBe('Planner unavailable: router down')
  })

  test('applies the rules to the answers a planner gives', async () => {
    const s = await writeCallSheet(
      { briefText: NIKE, kit: NIKE_KIT },
      undefined,
      async () => NIKE_ANSWERS,
    )
    expect(s.source).toBe('model')
    expect(s.product).toBe('worn-unbranded')
  })

  test('emits one brief event on the run', async () => {
    const run = new Run('call sheet test', {})
    const s = await writeCallSheet(
      { briefText: NIKE, kit: NIKE_KIT },
      run,
      async () => NIKE_ANSWERS,
    )
    const events = run.state.events.filter((e) => e.stage === 'brief')
    expect(events).toHaveLength(1)
    expect(events[0]?.message).toBe(
      'call sheet: lead performance, product worn-unbranded, words supers',
    )
    expect(events[0]?.data).toEqual(s)
  })
})

describe('startCallSheet', () => {
  function counting(answer: CallSheetAnswers) {
    const counter = { calls: 0 }
    const ask = async () => {
      counter.calls += 1
      return answer
    }
    return { ask, counter }
  }

  test('asks the planner at once, before settle', () => {
    const { ask, counter } = counting(NIKE_ANSWERS)
    startCallSheet(NIKE, undefined, ask)
    expect(counter.calls).toBe(1)
  })

  test('settles twice with one planner call and equal sheets', async () => {
    const { ask, counter } = counting(NIKE_ANSWERS)
    const settle = startCallSheet(NIKE, undefined, ask)
    const first = await settle({ kit: NIKE_KIT })
    const second = await settle({ kit: NIKE_KIT })
    expect(counter.calls).toBe(1)
    expect(second).toEqual(first)
  })

  test('falls back, reason last, when the planner rejects', async () => {
    const settle = startCallSheet(NIKE, undefined, async () => {
      throw new Error('router down')
    })
    const s = await settle({ kit: NIKE_KIT })
    expect(s.source).toBe('fallback')
    expect(s.notes.at(-1)).toBe('Planner unavailable: router down')
  })

  test('speaks a transcript given at settle', async () => {
    const settle = startCallSheet(EP, undefined, async () => EP_ANSWERS)
    const s = await settle({ kit: EP_KIT, transcript: ['Line one.'] })
    expect(s.words).toBe('narrator')
  })

  test('judges the kit that arrives at settle', async () => {
    const settle = startCallSheet(MINOR, undefined, async () => MINOR_ANSWERS)
    expect((await settle({ kit: MINOR_KIT })).product).toBe('real-photo')
  })
})

describe('kitFor', () => {
  describe('WHEN the sheet allows the product', () => {
    test('marks the kit physical and keeps the refs', () => {
      const k = kit({
        isPhysical: false,
        productRefs: ['https://x/oat.png'],
        productSource: 'search',
      })
      const s = sheet(MINOR_ANSWERS, k, MINOR)
      const used = kitFor(s, k)
      expect(used.productRefs).toEqual(['https://x/oat.png'])
      expect(used.isPhysical).toBe(true)
      expect(k.isPhysical).toBe(false)
    })
  })

  describe('WHEN the sheet does not allow the product', () => {
    test('empties the refs and changes nothing else', () => {
      const s = sheet(NIKE_ANSWERS, NIKE_KIT, NIKE)
      const used = kitFor(s, NIKE_KIT)
      expect(used.productRefs).toEqual([])
      expect({ ...used, productRefs: NIKE_KIT.productRefs }).toEqual(NIKE_KIT)
      expect(NIKE_KIT.productRefs).toEqual(['https://x/design.png'])
    })
  })
})
