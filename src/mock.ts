import type { LlmCall } from './llm.ts'

// Deterministic fake LLM so the whole loop and UI run with no key and no spend.
// Scores rise with each version so you can see the revise loop working.

const AXES = ['deadpan humour', 'intimate close-up', 'scale contrast', 'unexpected location', 'before/after', 'retro format', 'point-of-view shot', 'single bold colour']

export async function mockLlm(call: LlmCall): Promise<string> {
  await Bun.sleep(80)
  // MOCK_FAIL=<regex> makes matching calls throw, to rehearse failures. Vision calls match as "<task>:vision".
  const fail = process.env.MOCK_FAIL
  const tag = `${call.task}${call.imageUrls?.length ? ':vision' : ''}`
  if (fail && new RegExp(fail).test(tag)) throw new Error(`mock failure for ${tag}`)
  switch (call.task) {
    case 'director.diverge': {
      const n = Number(call.prompt.match(/Generate (\d+) concepts/)?.[1] ?? 6)
      const concepts = Array.from({ length: n }, (_, i) => {
        const axis = AXES[i % AXES.length]!
        return {
          title: `Concept ${i + 1}: ${axis}`,
          hook: `A ${axis} moment that lands in the first second`,
          idea: `Tell the brief through ${axis}.`,
          moment: `Someone is caught halfway through something, ${axis}.`,
          axis,
          medium: i % 3 === 0 ? 'video' : 'image',
          // Deliberately includes stock vocabulary, so the director's stripping step is exercised.
          visualPrompt: `${axis}, vertical 9:16, natural light, shallow depth of field, specific everyday detail, concept ${i + 1}`,
          whyItWorks: `It avoids the obvious image and uses ${axis} to create tension.`,
        }
      })
      return JSON.stringify({ cliches: ['latte art', 'a pour', 'beans on wood'], concepts })
    }
    case 'selector.compare': {
      // Content-based (not order-based), so the swap check stays consistent.
      const titles = [...call.prompt.matchAll(/Title: (.+)|"(Concept [^"]+)"/g)].map((m) => m[1] ?? m[2] ?? '')
      const [a = '', b = ''] = titles
      const winner = score(a) >= score(b) ? 'A' : 'B'
      return JSON.stringify({ winner, reason: `Mock judge prefers ${winner === 'A' ? a : b}.`, confidence: 0.7 })
    }
    case 'critic.critique': {
      // MOCK_FAIL_COMPARE=1 fails only critiques that carry the real product photo, as when the model cannot load it.
      if (process.env.MOCK_FAIL_COMPARE && call.prompt.includes('PRODUCT CHECK')) throw new Error('mock failure: could not load the product photo')
      const v = Number(call.prompt.match(/VERSION: (\d+)/)?.[1] ?? 1)
      // MOCK_SCORES="4,3,6" and MOCK_VERDICTS="revise,kill" script the critic per version, to test the loop's stopping rules.
      const scripted = (name: string) => process.env[name]?.split(',')[v - 1]?.trim()
      const s = Number(scripted('MOCK_SCORES') ?? Math.min(9.2, 4.6 + 1.7 * (v - 1)))
      return JSON.stringify({
        score: Math.round(s * 10) / 10,
        slop: [
          ...(v === 1 && !process.env.MOCK_SCORES ? [{ flag: 'Stock-photo composition', evidence: 'Centred subject, nothing happening' }] : []),
          // MOCK_TEXT_FLAG=1 adds a render-only fault, to check drafts and the final are judged at the right stage.
          ...(process.env.MOCK_TEXT_FLAG ? [{ flag: 'Garbled or misspelled text in the image', evidence: 'sign reads COFEE' }] : []),
          // MOCK_SLOP="0,1" adds a real slop flag to chosen versions, to test ranking and the ship gate.
          ...(scripted('MOCK_SLOP') === '1' ? [{ flag: 'Visual noise', evidence: 'too many props' }] : []),
          // MOCK_PRODUCT_FLAG=<regex on the call's ref> makes the product check fail for matching renders, e.g. '-final$' for the first hero take only.
          ...(process.env.MOCK_PRODUCT_FLAG && call.prompt.includes('PRODUCT CHECK') && new RegExp(process.env.MOCK_PRODUCT_FLAG).test(call.ref ?? '')
            ? [{ flag: 'Product does not match the real product', evidence: 'The pads are drawn as a 3x3 grid; the real one has 4x3.' }]
            : []),
        ],
        strengths: ['Clear focal point'],
        fixes: v < 3 ? ['Move the subject off-centre', 'Add one specific, odd detail'] : [],
        verdict: scripted('MOCK_VERDICTS') ?? (s >= 8.5 ? 'ship' : 'revise'),
        // MOCK_PRODUCT_FIELD=<regex on the call's ref> answers the product check in the field only, with no slop flag.
        ...(process.env.MOCK_PRODUCT_FIELD && call.prompt.includes('PRODUCT CHECK') && new RegExp(process.env.MOCK_PRODUCT_FIELD).test(call.ref ?? '')
          ? { productMatches: false, productDiff: 'the render shows a round dial; the real product has a square pad grid' }
          : {}),
      })
    }
    case 'video.storyboard': {
      const total = Number(call.prompt.match(/SECONDS: (\d+)/)?.[1] ?? 8)
      const retake = call.prompt.includes('PREVIOUS TAKE')
      return JSON.stringify({
        shots: [
          { prompt: 'The still comes alive: steam drifts, the camera pushes in slowly; quiet room tone, a kettle ticking.', seconds: Math.ceil(total / 2) },
          { prompt: 'The payoff: the subject turns the moment around and the frame settles; a soft thud, then silence.', seconds: Math.floor(total / 2) },
        ],
        changeSummary: retake ? 'Held the ending longer and simplified the camera move.' : '',
      })
    }
    case 'reviser.revise': {
      const prev = call.prompt.match(/CURRENT PROMPT:\n([\s\S]*?)\n\nCRITIQUE/)?.[1] ?? ''
      // Echo how many failed attempts the loop passed in, so tests can see them arrive.
      const tried = (call.prompt.match(/ALREADY TRIED[^\n]*\n((?:- [^\n]*\n?)+)/)?.[1] ?? '').split('\n').filter((l) => l.startsWith('- ')).length
      const changeSummary = tried ? `Moved subject off-centre (avoiding ${tried} failed attempt(s)).` : 'Moved subject off-centre and added a specific detail.'
      return JSON.stringify({ visualPrompt: `${prev}, subject off-centre, one odd specific detail`, changeSummary })
    }
    case 'brand.pick': {
      const n = call.imageUrls?.length ?? 0
      const picks = Array.from({ length: n }, (_, index) => ({
        index,
        role: index < 4 ? 'product' : index === 4 ? 'logo' : 'lifestyle',
        why: 'Mock pick by position.',
      }))
      return JSON.stringify({
        productDescription: 'A mock product with a plain wordmark.',
        isPhysical: true,
        picks,
        palette: ['#111111', '#f5f5f5'],
        tone: 'plain and direct',
        mustNotInvent: ['wordmark', 'pack layout', 'product shape'],
      })
    }
    // MOCK_BRIEF_PRODUCT names the real product the brief reader finds.
    case 'brand.brief': {
      const text = call.prompt.match(/<brief>([\s\S]*?)<\/brief>/)?.[1] ?? ''
      return JSON.stringify({
        isPhysical: /\b(bike|shoe|trainer|bottle|chair|watch|speaker)\b/i.test(
          text,
        ),
        namedProduct: process.env.MOCK_BRIEF_PRODUCT ?? null,
        wantsNewProduct: /\b(new|launch\w*|unreleased|upcoming)\b/i.test(
          text,
        ),
      })
    }
    // MOCK_CLAIMS is a JSON array of raw claims the model "found".
    case 'brand.claims':
      return JSON.stringify({
        claims: JSON.parse(process.env.MOCK_CLAIMS ?? '[]'),
      })
    case 'brand.design':
      return JSON.stringify({
        design: 'A mock product with plain surfaces and no lettering.',
      })
    case 'film.treatment': {
      const n = Number(call.prompt.match(/Shot count: (\d+)/)?.[1] ?? 4)
      const allowed = /Product allowed: yes/.test(call.prompt)
      const product = (i: number) => {
        if (!allowed) return 'absent'
        if (i === 1) return 'hero'
        return i === 2 ? 'present' : 'absent'
      }
      const shots = Array.from({ length: n }, (_, i) => ({
        id: `s${i + 1}`,
        size: ['wide', 'medium', 'close', 'insert'][i % 4],
        setting: `A real place number ${i + 1}`,
        action: `Something happens in shot ${i + 1}`,
        product: product(i),
        motion: 'Slow push-in. The person turns their head.',
        line: `Line for shot ${i + 1}`,
        lineWhy: 'names the hour the picture cannot',
        durationS: Math.max(4, 16 / n),
        location: 'kitchen',
        state: 'Hands still wet from the sink.',
        why: `Because the kettle boiled, shot ${i + 1} follows.`,
        beat:
          i === 0
            ? 'setup'
            : i === n - 1
              ? 'payoff'
              : i === n - 2
                ? 'turn'
                : 'problem',
        ...(i === 0 ? { super: 'Every morning' } : {}),
      }))
      const noCast = call.prompt.includes('NOCAST')
      return JSON.stringify({
        cast: noCast ? null : { name: 'Mock', description: 'A mock, 40.' },
        conceit: null,
        look: 'Window light, 35mm, warm grade.',
        sound: {
          mode: 'narrator',
          musicStyles: ['lo-fi'],
          voice: 'Dry, warm.',
        },
        shots,
        words: { system: 'space', why: 'One quiet wall carries the words.' },
        spine: {
          brandRole: 'tool',
          logline: 'A tired mechanic makes a coffee and starts the day.',
          obstacle: 'The kettle is empty.',
          payoff: 'She drinks the coffee at the open door.',
          turn: 'She fills the kettle and it boils.',
          want: 'She wants a hot drink before work.',
          who: 'A tired mechanic in overalls',
        },
        endLine: 'Made for this moment',
      })
    }
    // MOCK_GATE_TEXT sets what the film gate's proof-reader "sees" on the
    // product; MOCK_GATE_BAD makes the gate's audit return malformed JSON.
    // MOCK_GATE_HANDS sets how many hands the scan lists; a must-show item
    // containing MISSING is answered unseen; MOCK_TREATMENT_WEAK=<shot id>
    // gives that shot no story reason and an unused product.
    case 'gate.read': {
      const crop = call.prompt.includes('enlarged crop')
      return JSON.stringify({
        productBox: crop ? null : { x0: 200, x1: 330, y0: 300, y1: 600 },
        texts: [{
          bottom: crop ? 260 : 330,
          garbled: false,
          legible: true,
          mirrored: false,
          onProduct: true,
          text: process.env.MOCK_GATE_TEXT ?? 'MINOR FIGURES',
          top: crop ? 200 : 320,
          where: 'carton front, top',
        }],
      })
    }
    case 'gate.audit': {
      if (process.env.MOCK_GATE_BAD) {
        return JSON.stringify({ defects: 'none', impression: 3 })
      }
      const n = Number(process.env.MOCK_GATE_HANDS ?? 2)
      const hand = (i: number) => ({
        arm: i % 2 ? 'left' : 'right',
        box: { x0: 10 + i * 40, x1: 40 + i * 40, y0: 400, y1: 440 },
        entersFrom: 'body',
        fingers: 5,
        gripCarries: true,
        holds: 'carton',
        where: `hand ${i + 1}`,
      })
      const tail = call.prompt.split('CHECKS: for each')[1] ?? ''
      const checks = [...tail.matchAll(/^- (.+)$/gm)].map((m) => ({
        item: m[1] ?? '',
        seen: !(m[1] ?? '').includes('MISSING'),
        where: 'centre',
      }))
      return JSON.stringify({
        advisories: [],
        background: [],
        checks,
        defects: [],
        impression: 'Reads as a made advert.',
        light: { consistent: true, note: '' },
        looseParts: [],
        people: [{
          hands: Array.from({ length: n }, (_, i) => hand(i)),
          head: { x0: 300, x1: 500, y0: 300, y1: 520 },
          who: 'woman',
        }],
        product: { x0: 200, x1: 330, y0: 300, y1: 600 },
        productState: { note: '', problem: '', scaleOk: true, works: true },
        story: {
          cause: 'she wants coffee',
          causeVisible: true,
          coveredByConceit: false,
          happening: 'pouring milk',
          realLife: true,
          why: 'morning',
        },
        supports: [],
      })
    }
    case 'gate.hands': {
      const n = Number(call.prompt.match(/There are (\d+) crops/)?.[1] ?? 0)
      return JSON.stringify({
        crops: Array.from({ length: n }, (_, i) => ({
          fingers: [5],
          hands: 1,
          index: i + 1,
          joinsArm: [true],
          loose: false,
          note: '',
        })),
      })
    }
    case 'gate.motion': {
      return JSON.stringify({
        actionCompletes: true,
        advisories: [],
        appears: [],
        decays: [],
        frozen: false,
        impression: 'Smooth, natural motion.',
        morphs: [],
        passesThrough: [],
        reverses: false,
        vanishes: [],
      })
    }
    case 'gate.cut': {
      return JSON.stringify({
        advisories: [],
        defects: [],
        heard: { music: 'soft piano', sound: 'even', speech: [] },
        impression: 'Reads as a made advert.',
        saw: 'A person and a carton.',
        texts: [],
      })
    }
    case 'gate.treatment': {
      const weak = process.env.MOCK_TREATMENT_WEAK
      const ids = [...call.prompt.matchAll(/"id": "([^"]+)"/g)]
        .map((m) => m[1] ?? '')
      return JSON.stringify({
        advisories: [],
        impression: 'A clear little film.',
        payoffNote: '',
        paysOff: true,
        shots: ids.map((id) => ({
          brandReason: 'shows the milk foams',
          change: id === weak ? 'Give her a reason to reach for it.' : '',
          coveredByConceit: false,
          followNote: '',
          followsFromPrevious: true,
          id,
          ifCut: 'the film loses its turn',
          job: `job of ${id}`,
          mustShow: ['milk pours into coffee', 'her hands are oily'],
          productUsed: id !== weak,
          realLife: true,
          realLifeWhy: 'people do this every morning',
          storyReason: id === weak ? '' : 'she has just finished a shift',
          strength: 4,
        })),
      })
    }
    case 'story.read':
      return JSON.stringify({
        brand: 'She uses the product to fix the problem.',
        cause: 'She used the product.',
        change: 'The problem is solved.',
        confusions: [],
        retell: 'Someone hits a snag, uses the product and wins.',
        want: 'She wants to get somewhere.',
        who: 'A person in a coat',
      })
    // MOCK_STORY_MISSING names an element the judge marks missing;
    // MOCK_STORY_BLOCKING and MOCK_STORY_DETAIL add a confusion.
    case 'story.judge': {
      const missing = process.env.MOCK_STORY_MISSING
      const mark = (e: string) => (e === missing ? 'missing' : 'seen')
      const confusions = [
        ...(process.env.MOCK_STORY_BLOCKING
          ? [{ blocking: true, text: process.env.MOCK_STORY_BLOCKING }]
          : []),
        ...(process.env.MOCK_STORY_DETAIL
          ? [{ blocking: false, text: process.env.MOCK_STORY_DETAIL }]
          : []),
      ]
      return JSON.stringify({
        confusions,
        gaps: missing ? [`The viewer cannot tell the ${missing}.`] : [],
        score: Object.fromEntries(
          ['brand', 'payoff', 'turn', 'want', 'who'].map((e) => [e, mark(e)]),
        ),
      })
    }
    case 'script.check': {
      const keys = [...call.prompt.matchAll(/"key": "([^"]+)"/g)]
        .map((m) => m[1] ?? '')
      return JSON.stringify({
        endEarned: true,
        flows: true,
        lines: keys.map((key) => ({
          adds: 'gives the picture a past',
          claim: null,
          claimForbidden: null,
          claimInBrief: true,
          inVoice: true,
          key,
          showsAlready: false,
        })),
        wholeRead: 'A mechanic ends a long night with a coffee.',
      })
    }
    default:
      return JSON.stringify({ note: `mock has no responder for ${call.task}` })
  }
}

function score(title: string) {
  let h = 0
  for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) % 997
  return h
}
