import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { probe } from '../src/film/probe.ts'
import {
  layoutSuper,
  pickTextColour,
  renderCard,
  renderEndCard,
  renderSuper,
  renderTextCard,
} from '../src/film/titles.ts'
import { typeSystemFor } from '../src/film/type.ts'

const FFMPEG = Bun.which('ffmpeg') ?? '/opt/homebrew/bin/ffmpeg'

setDefaultTimeout(30_000)

let dir = ''
const f = (name: string) => join(dir, name)

type Pixels = { data: Uint8Array; h: number; w: number }

async function decode(path: string): Promise<Pixels> {
  const p = await probe(path)
  const r = Bun.spawnSync([
    FFMPEG,
    ...['-v', 'error', '-i', path],
    ...['-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
  ])
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  return { data: new Uint8Array(r.stdout), h: p.height, w: p.width }
}

const alphaAt = (px: Pixels, x: number, y: number) =>
  px.data[(y * px.w + x) * 4 + 3] as number

function inkIn(px: Pixels, x0: number, y0: number, x1: number, y1: number) {
  let n = 0
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) if (alphaAt(px, x, y) > 8) n++
  }
  return n
}

function diffIn(px: Pixels, rgb: number[], x0: number, x1: number) {
  let n = 0
  for (let y = 0; y < px.h; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * px.w + x) * 4
      const d = [0, 1, 2].some(
        (c) => Math.abs((px.data[i + c] as number) - (rgb[c] as number)) > 24,
      )
      if (d) n++
    }
  }
  return n
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'titles-test-'))
})

afterAll(async () => {
  await rm(dir, { force: true, recursive: true })
})

describe('pickTextColour', () => {
  test('dark backgrounds get white, light ones get near-black', () => {
    expect(pickTextColour('#000000')).toBe('#FFFFFF')
    expect(pickTextColour('#0B1F4B')).toBe('#FFFFFF')
    expect(pickTextColour('#FFFFFF')).toBe('#111111')
    expect(pickTextColour('#F5E9D0')).toBe('#111111')
  })

  test('picks the higher contrast on a mid tone', () => {
    expect(pickTextColour('#FF3B30')).toBe('#111111')
    expect(pickTextColour('#1E6B3A')).toBe('#FFFFFF')
  })

  test('accepts short hex and rejects junk', () => {
    expect(pickTextColour('#000')).toBe('#FFFFFF')
    expect(() => pickTextColour('banana')).toThrow()
  })
})

describe('renderCard', () => {
  test('writes a PNG of the exact size', async () => {
    const out = await renderCard(
      {
        bg: '#0B1F4B',
        fg: '#FFFFFF',
        height: 1920,
        title: 'Nike',
        width: 1080,
      },
      f('a/card.png'),
    )
    expect(out).toBe(f('a/card.png'))
    const p = await probe(out)
    expect([p.width, p.height]).toEqual([1080, 1920])
  })

  test('a transparent card is clear in corners and inked on text', async () => {
    await renderCard(
      {
        bg: null,
        fg: '#FFFFFF',
        height: 640,
        sub: 'Run faster',
        title: 'Hello world',
        width: 360,
      },
      f('clear.png'),
    )
    const px = await decode(f('clear.png'))
    expect([px.w, px.h]).toEqual([360, 640])
    expect(alphaAt(px, 2, 2)).toBe(0)
    expect(alphaAt(px, px.w - 3, px.h - 3)).toBe(0)
    expect(inkIn(px, 0, 0, px.w, px.h)).toBeGreaterThan(500)
  })

  test('an opaque card is filled with the background', async () => {
    await renderCard(
      { bg: '#FF3B30', fg: '#111111', height: 640, title: 'Hi', width: 360 },
      f('opaque.png'),
    )
    const px = await decode(f('opaque.png'))
    expect(alphaAt(px, 2, 2)).toBe(255)
    expect([px.data[0], px.data[1], px.data[2]]).toEqual([255, 59, 48])
  })

  test('a very long title keeps the outer 8% columns clear', async () => {
    const title =
      'The quick brown fox jumps over the lazy dog while Supercalifragilistic' +
      'expialidocious runners keep running further than anyone ever expected'
    await renderCard(
      {
        bg: '#0B1F4B',
        fg: '#FFFFFF',
        height: 1920,
        sub: 'Still fits inside the safe columns',
        title,
        width: 1080,
      },
      f('long.png'),
    )
    const px = await decode(f('long.png'))
    const edge = Math.floor(px.w * 0.08)
    const bg = [0x0b, 0x1f, 0x4b]
    expect(diffIn(px, bg, 0, edge)).toBe(0)
    expect(diffIn(px, bg, px.w - edge, px.w)).toBe(0)
    expect(diffIn(px, bg, 0, px.w)).toBeGreaterThan(2000)
  })

  test('a product image sits above the title, fitted', async () => {
    const img = f('product.png')
    const r = Bun.spawnSync([
      FFMPEG,
      ...['-y', '-v', 'error', '-f', 'lavfi'],
      ...['-i', 'color=c=red:s=900x300', '-frames:v', '1', img],
    ])
    expect(r.exitCode).toBe(0)
    await renderCard(
      {
        bg: '#FFFFFF',
        fg: '#111111',
        height: 1920,
        imagePath: img,
        title: 'Shoe',
        width: 1080,
      },
      f('with-image.png'),
    )
    const px = await decode(f('with-image.png'))
    let minX = px.w
    let maxX = 0
    let minY = px.h
    let maxY = 0
    for (let y = 0; y < px.h; y++) {
      for (let x = 0; x < px.w; x++) {
        const i = (y * px.w + x) * 4
        const red =
          (px.data[i] as number) > 200 && (px.data[i + 1] as number) < 60
        if (!red) continue
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
      }
    }
    const w = maxX - minX + 1
    const h = maxY - minY + 1
    expect(w).toBeLessThanOrEqual(Math.round(1080 * 0.6) + 2)
    expect(h).toBeLessThanOrEqual(Math.round(1920 * 0.45) + 2)
    expect(Math.abs(w / h - 3)).toBeLessThan(0.05)
    const below = Array.from({ length: px.w }, (_, x) => x).some((x) => {
      const rows = Array.from({ length: 400 }, (_, k) => maxY + 20 + k)
      return rows.some((y) => (px.data[(y * px.w + x) * 4] as number) < 100)
    })
    expect(below).toBe(true)
  })
})

describe('renderCard logo', () => {
  test('a logo lands in the lower half, fitted and uncropped', async () => {
    const logo = f('logo.png')
    const r = Bun.spawnSync([
      FFMPEG,
      ...['-y', '-v', 'error', '-f', 'lavfi'],
      ...['-i', 'color=c=0x00ff00:s=400x200,format=rgba'],
      ...['-frames:v', '1', logo],
    ])
    expect(r.exitCode).toBe(0)
    await renderCard(
      {
        bg: '#0B1F4B',
        fg: '#FFFFFF',
        height: 1920,
        logoPath: logo,
        title: 'Nike',
        width: 1080,
      },
      f('with-logo.png'),
    )
    const px = await decode(f('with-logo.png'))
    let top = 0
    let bottom = 0
    let minX = px.w
    let maxX = 0
    let minY = px.h
    let maxY = 0
    for (let y = 0; y < px.h; y++) {
      for (let x = 0; x < px.w; x++) {
        const i = (y * px.w + x) * 4
        const lime =
          (px.data[i] as number) < 40 &&
          (px.data[i + 1] as number) > 215 &&
          (px.data[i + 2] as number) < 40
        if (!lime) continue
        if (y < px.h / 2) top++
        else bottom++
        minX = Math.min(minX, x)
        maxX = Math.max(maxX, x)
        minY = Math.min(minY, y)
        maxY = Math.max(maxY, y)
      }
    }
    expect(top).toBe(0)
    expect(bottom).toBeGreaterThan(1000)
    expect(maxX - minX + 1).toBeLessThanOrEqual(Math.round(1080 * 0.3) + 2)
    expect(maxY - minY + 1).toBeLessThanOrEqual(Math.round(1920 * 0.1) + 2)
    expect(Math.abs((maxX - minX + 1) / (maxY - minY + 1) - 2)).toBeLessThan(
      0.06,
    )
  })
})

describe('renderSuper', () => {
  test('is transparent, with the top 10% and bottom 20% empty', async () => {
    for (const position of ['upper', 'centre', 'lower'] as const) {
      const out = await renderSuper(
        'Built for the last mile of every long run',
        { height: 1920, position, width: 1080 },
        f(`super-${position}.png`),
      )
      const px = await decode(out)
      expect([px.w, px.h]).toEqual([1080, 1920])
      expect(alphaAt(px, 2, 2)).toBe(0)
      expect(inkIn(px, 0, 0, px.w, px.h)).toBeGreaterThan(1000)
      expect(inkIn(px, 0, 0, px.w, Math.floor(px.h * 0.1))).toBe(0)
      expect(inkIn(px, 0, Math.ceil(px.h * 0.8), px.w, px.h)).toBe(0)
    }
  })

  test('a very long super still keeps the safe area', async () => {
    const text = Array.from({ length: 30 }, () => 'relentless').join(' ')
    const out = await renderSuper(
      text,
      { height: 1920, position: 'lower', width: 1080 },
      f('super-long.png'),
    )
    const px = await decode(out)
    expect(inkIn(px, 0, 0, px.w, Math.floor(px.h * 0.1))).toBe(0)
    expect(inkIn(px, 0, Math.ceil(px.h * 0.8), px.w, px.h)).toBe(0)
  })
})

describe('renderSuper plates', () => {
  const TEXT = 'Twelve hours under a bus.'
  const BOX = { height: 1920, width: 1080 }

  test('a scrim fills the band behind the text at its opacity', async () => {
    const layout = await layoutSuper(TEXT, { ...BOX, position: 'lower' })
    const mid = layout.rect.y + Math.floor(layout.rect.h / 2)
    const out = await renderSuper(
      TEXT,
      { ...BOX, plate: 'scrim', plateOpacity: 0.55, position: 'lower' },
      f('scrim.png'),
    )
    const px = await decode(out)
    expect(Math.abs(alphaAt(px, 4, mid) - 0.55 * 255)).toBeLessThan(6)
    expect(Math.abs(alphaAt(px, px.w - 5, mid) - 0.55 * 255)).toBeLessThan(6)
    expect(alphaAt(px, 4, 4)).toBe(0)
    expect(alphaAt(px, 4, px.h - 4)).toBe(0)
  })

  test('a box is a solid rounded plate around the text', async () => {
    const layout = await layoutSuper(TEXT, { ...BOX, position: 'centre' })
    const mid = layout.rect.y + Math.floor(layout.rect.h / 2)
    const out = await renderSuper(
      TEXT,
      { ...BOX, plate: 'box', plateOpacity: 0.85, position: 'centre' },
      f('box.png'),
    )
    const px = await decode(out)
    const left = layout.rect.x - 12
    expect(Math.abs(alphaAt(px, left, mid) - 0.85 * 255)).toBeLessThan(6)
    expect(alphaAt(px, 4, mid)).toBe(0)
    expect(alphaAt(px, left, layout.rect.y - 120)).toBe(0)
  })

  test('dark text on a white scrim is dark ink', async () => {
    const out = await renderSuper(
      TEXT,
      {
        ...BOX,
        fg: '#111111',
        plate: 'scrim',
        plateOpacity: 0.55,
        position: 'lower',
      },
      f('dark-scrim.png'),
    )
    const px = await decode(out)
    const layout = await layoutSuper(TEXT, { ...BOX, position: 'lower' })
    const mid = layout.rect.y + Math.floor(layout.rect.h / 2)
    const i = (mid * px.w + 4) * 4
    expect(px.data[i]).toBe(255)
    let dark = 0
    for (let y = layout.rect.y; y < layout.rect.y + layout.rect.h; y++) {
      for (let x = layout.rect.x; x < layout.rect.x + layout.rect.w; x++) {
        if ((px.data[(y * px.w + x) * 4] as number) < 60) dark++
      }
    }
    expect(dark).toBeGreaterThan(1000)
  })

  test('the text keeps the top, bottom and right safe areas', async () => {
    const long = Array.from({ length: 12 }, () => 'relentless').join(' ')
    for (const position of ['upper', 'centre', 'lower'] as const) {
      const layout = await layoutSuper(long, { ...BOX, position })
      expect(layout.rect.y).toBeGreaterThanOrEqual(Math.ceil(1920 * 0.12))
      expect(layout.rect.y + layout.rect.h).toBeLessThanOrEqual(
        Math.floor(1920 * 0.8),
      )
      expect(layout.rect.x + layout.rect.w).toBeLessThanOrEqual(
        Math.floor(1080 * 0.88),
      )
    }
  })
})

describe('type systems', () => {
  const MINOR = {
    name: 'Minor Figures',
    palette: ['#F4EFE6', '#1F5B3A', '#111111'],
    tone: 'dry, warm, a bit odd',
  }
  const TEXT = 'Twelve hours under a bus.'
  const BOX = { height: 1920, width: 1080 }

  function inkBox(px: Pixels, bg: number[]) {
    let x0 = px.w
    let x1 = -1
    let y0 = px.h
    let y1 = -1
    for (let y = 0; y < px.h; y++) {
      for (let x = 0; x < px.w; x++) {
        const i = (y * px.w + x) * 4
        const off = [0, 1, 2].some(
          (c) => Math.abs((px.data[i + c] as number) - (bg[c] as number)) > 40,
        )
        if (!off) continue
        x0 = Math.min(x0, x)
        x1 = Math.max(x1, x)
        y0 = Math.min(y0, y)
        y1 = Math.max(y1, y)
      }
    }
    return { x0, x1, y0, y1 }
  }

  test('a text card fills the ground, the line flush left', async () => {
    const type = typeSystemFor(MINOR)
    const out = await renderTextCard(TEXT, { ...BOX, type }, f('tc.png'))
    const px = await decode(out)
    expect([px.w, px.h]).toEqual([1080, 1920])
    expect([px.data[0], px.data[1], px.data[2]]).toEqual([0xf4, 0xef, 0xe6])
    const box = inkBox(px, [0xf4, 0xef, 0xe6])
    expect(box.x0).toBeGreaterThanOrEqual(Math.floor(1080 * 0.07))
    expect(box.x0).toBeLessThanOrEqual(Math.ceil(1080 * 0.1))
    expect(box.x1).toBeLessThanOrEqual(Math.ceil(1080 * 0.9))
  })

  test('a text card sets its headline and brand line on the grid', async () => {
    const type = typeSystemFor(MINOR)
    const ground = [0xf4, 0xef, 0xe6]
    const bare = await decode(
      await renderTextCard(TEXT, { ...BOX, type }, f('tc-grid.png')),
    )
    const head = inkBox(bare, ground)
    expect(Math.abs(head.y0 - 1920 * 0.32)).toBeLessThan(40)
    expect(head.x1 - head.x0).toBeGreaterThanOrEqual(1080 * 0.5)
    expect(head.y1 - head.y0).toBeLessThan(1080 * 0.13 * 1.1 * 3)
    const labelled = await decode(
      await renderTextCard(
        TEXT,
        { ...BOX, label: 'Minor Figures', type },
        f('tc-brand.png'),
      ),
    )
    const all = inkBox(labelled, ground)
    expect(Math.abs(all.y1 - 1920 * 0.92)).toBeLessThan(12)
    let top = all.y1
    for (let y = all.y1; y > head.y1 + 20; y--) {
      const row = labelled.data.subarray(y * 1080 * 4, (y + 1) * 1080 * 4)
      let ink = false
      for (let i = 0; i < row.length; i += 4) {
        if (Math.abs((row[i] as number) - 0xf4) > 40) ink = true
      }
      if (ink) top = y
    }
    expect(all.y1 - top).toBeGreaterThanOrEqual(Math.round(1080 * 0.045 * 0.6))
  })

  test('the four faces set the same line differently', async () => {
    const widths = new Set<number>()
    for (const face of ['condensed', 'grotesk', 'mono', 'serif'] as const) {
      const type = typeSystemFor(MINOR, { face })
      const layout = await layoutSuper(TEXT, {
        ...BOX,
        slot: { band: 'lower', col: 'wide' },
        type,
      })
      widths.add(Math.round(layout.rect.w / 8))
    }
    expect(widths.size).toBe(4)
  })

  test('caps in the system set the super in capitals', async () => {
    const caps = typeSystemFor(MINOR, { caps: true, face: 'condensed' })
    const lower = typeSystemFor(MINOR, { caps: false, face: 'condensed' })
    const slot = { band: 'upper', col: 'wide' } as const
    const a = await layoutSuper('ox ox ox', { ...BOX, slot, type: caps })
    const b = await layoutSuper('ox ox ox', { ...BOX, slot, type: lower })
    expect(a.rect.h).toBeGreaterThan(b.rect.h * 1.15)
  })

  test('a left slot starts on the margin, a right one ends on it', async () => {
    const type = typeSystemFor(MINOR)
    const left = await layoutSuper(TEXT, {
      ...BOX,
      slot: { band: 'lower', col: 'left' },
      type,
    })
    const right = await layoutSuper(TEXT, {
      ...BOX,
      slot: { band: 'upper', col: 'right' },
      type,
    })
    expect(Math.abs(left.rect.x - 1080 * 0.08)).toBeLessThan(14)
    expect(left.rect.x + left.rect.w).toBeLessThan(1080 * 0.6)
    expect(right.rect.x).toBeGreaterThan(1080 * 0.4)
    expect(right.rect.x + right.rect.w).toBeLessThanOrEqual(1080 * 0.88)
    expect(right.rect.y).toBeGreaterThanOrEqual(1920 * 0.12)
    expect(left.rect.y + left.rect.h).toBeLessThanOrEqual(1920 * 0.8)
  })

  test('a typed super has no glow outside its letters', async () => {
    const type = typeSystemFor(MINOR)
    const slot = { band: 'lower', col: 'wide' } as const
    const layout = await layoutSuper(TEXT, { ...BOX, slot, type })
    const out = await renderSuper(TEXT, { ...BOX, slot, type }, f('ts.png'))
    const px = await decode(out)
    const { h, w, x, y } = layout.rect
    expect(inkIn(px, 0, 0, px.w, y - 4)).toBe(0)
    expect(inkIn(px, 0, y + h + 4, px.w, px.h)).toBe(0)
    expect(inkIn(px, x, y, x + w, y + h)).toBeGreaterThan(1000)
  })

  test('an end card in the system uses its face, unlike Inter', async () => {
    const type = typeSystemFor(MINOR)
    const spec = { bg: '#1F5B3A', fg: '#F4EFE6', ...BOX, title: TEXT }
    await renderCard({ ...spec, type }, f('end-typed.png'))
    await renderCard(spec, f('end-plain.png'))
    const a = inkBox(await decode(f('end-typed.png')), [0x1f, 0x5b, 0x3a])
    const b = inkBox(await decode(f('end-plain.png')), [0x1f, 0x5b, 0x3a])
    expect(a.x0).not.toBe(b.x0)
  })
})

describe('end card sub line', () => {
  const RED = [0xe8, 0x43, 0x2a]
  const lin = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const lum = (c: number[]) =>
    0.2126 * lin(c[0] as number) +
    0.7152 * lin(c[1] as number) +
    0.0722 * lin(c[2] as number)
  const ratio = (a: number[], b: number[]) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
    return ((hi as number) + 0.05) / ((lo as number) + 0.05)
  }

  test('the sub line reads at 4.5:1 on the red ground', async () => {
    const card = {
      bg: '#E8432A',
      fg: '#1B1B1B',
      height: 1920,
      title: 'Minor Figures',
      type: typeSystemFor({
        name: 'Minor Figures',
        palette: ['#E8432A', '#1B1B1B'],
        tone: 'odd',
      }),
      width: 1080,
    }
    await renderCard(card, f('sub-none.png'))
    await renderCard(
      { ...card, sub: 'Built for the second cup.' },
      f('sub-on.png'),
    )
    const a = await decode(f('sub-none.png'))
    const b = await decode(f('sub-on.png'))
    let best = 0
    let y0 = b.h
    let y1 = -1
    for (let y = 0; y < b.h; y++) {
      for (let x = 0; x < b.w; x++) {
        const i = (y * b.w + x) * 4
        const pa = [0, 1, 2].map((c) => a.data[i + c] as number)
        const pb = [0, 1, 2].map((c) => b.data[i + c] as number)
        if (ratio(pa, RED) > 1.2) continue
        if (ratio(pb, RED) < 1.2) continue
        best = Math.max(best, ratio(pb, RED))
        y0 = Math.min(y0, y)
        y1 = Math.max(y1, y)
      }
    }
    expect(best).toBeGreaterThanOrEqual(4.5)
    expect(y1 - y0).toBeGreaterThanOrEqual(30)
  })
})

describe('end card', () => {
  const REAL = {
    name: 'Minor Figures',
    palette: ['#6FBF3C', '#C7B6E8', '#E8432A', '#D7CBB5', '#1B1B1B'],
    tone: 'dry, warm, a bit odd',
  }
  const LINE = 'Built for the second cup.'
  const LILAC = [0xc7, 0xb6, 0xe8]

  function rowsWithInk(px: Pixels, y0: number, y1: number) {
    const rows: number[] = []
    for (let y = y0; y < y1; y++) {
      for (let x = 0; x < px.w; x++) {
        const i = (y * px.w + x) * 4
        const off = [0, 1, 2].some(
          (c) =>
            Math.abs((px.data[i + c] as number) - (LILAC[c] as number)) > 40,
        )
        if (off) {
          rows.push(y)
          break
        }
      }
    }
    return rows
  }

  test('the end line is the headline at the card size', async () => {
    const type = typeSystemFor(REAL)
    const box = { height: 1920, width: 1080 }
    const card = await decode(
      await renderTextCard(LINE, { ...box, type }, f('ec-text.png')),
    )
    const end = await decode(
      await renderEndCard(
        {
          ...box,
          bg: type.ground,
          brand: 'Minor Figures',
          fg: type.ink.dark,
          host: 'minorfigures.com',
          line: LINE,
          type,
        },
        f('ec-end.png'),
      ),
    )
    const half = 1920 * 0.6
    expect(rowsWithInk(end, 0, half)).toEqual(rowsWithInk(card, 0, half))
    const foot = rowsWithInk(end, half, 1920)
    expect(foot.length).toBeGreaterThan(1080 * 0.06 * 0.6)
    expect(foot.at(-1) as number).toBeLessThanOrEqual(Math.ceil(1920 * 0.93))
  })

  test('WITH a long brand name, nothing reaches the right edge', async () => {
    const end = await decode(
      await renderEndCard(
        {
          bg: '#F1F1EF',
          brand: 'Teenage Engineering EP-133 K.O. II',
          fg: '#111111',
          height: 1920,
          host: 'teenage.engineering',
          line: 'Any sound. Any place. Instant track.',
          width: 1080,
        },
        f('ec-long.png'),
      ),
    )
    expect(diffIn(end, [241, 241, 239], 1080 - 30, 1080)).toBe(0)
  })
})
