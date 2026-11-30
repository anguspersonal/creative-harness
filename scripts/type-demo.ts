import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { Resvg } from '@resvg/resvg-js'
import satori from 'satori'

import { planSuper, previewSuper } from '../src/film/legibility.ts'
import type { SuperPlan } from '../src/film/legibility.ts'
import { FFMPEG } from '../src/film/probe.ts'
import { renderEndCard, renderTextCard } from '../src/film/titles.ts'
import type { Rect } from '../src/film/titles.ts'
import { typeSystemFor } from '../src/film/type.ts'
import type { TypeFace, TypeSystem } from '../src/film/type.ts'

const ROOT = join(import.meta.dir, '..')
const OUT = join(ROOT, 'runs/demo')
const WORK = join(OUT, 'type-work')
const SIZE = { height: 1920, width: 1080 }
const PANEL = { h: 960, w: 540 }
const KIT = {
  name: 'Minor Figures',
  palette: ['#6FBF3C', '#C7B6E8', '#E8432A', '#D7CBB5', '#1B1B1B'],
  tone: 'dry, warm, a bit odd',
  url: 'https://minorfigures.com',
}
const END_LINE = 'Built for the second cup.'
const BUS = 'Twelve hours under a bus.'

type Box = { kind: 'hand' | 'head' | 'product'; r: Rect }
type Shot = { boxes: Box[]; id: string; path: string; text: string }

const box = (kind: Box['kind'], x: number, y: number, w: number, h: number) =>
  ({ kind, r: { h, w, x, y } }) as Box

const AF = (n: number) => join(ROOT, `spikes/refpack/out/AF${n}.png`)
const DF = (n: string) => join(ROOT, `runs/1216-dfwu/frames/${n}.png`)

const SHOTS: Shot[] = [
  {
    boxes: [
      box('head', 285, 405, 115, 120),
      box('hand', 425, 605, 80, 90),
      box('product', 195, 912, 115, 262),
    ],
    id: 'AF1',
    path: AF(1),
    text: BUS,
  },
  {
    boxes: [
      box('head', 385, 65, 330, 500),
      box('hand', 465, 750, 290, 225),
      box('hand', 310, 1115, 250, 175),
      box('product', 290, 722, 470, 362),
    ],
    id: 'AF2',
    path: AF(2),
    text: BUS,
  },
  {
    boxes: [
      box('head', 5, 175, 440, 465),
      box('hand', 90, 600, 400, 325),
      box('hand', 425, 1205, 195, 171),
      box('product', 483, 840, 135, 350),
    ],
    id: 'AF3',
    path: AF(3),
    text: BUS,
  },
  {
    boxes: [
      box('head', 180, 385, 135, 115),
      box('hand', 380, 495, 80, 65),
      box('product', 517, 715, 86, 213),
    ],
    id: 'AF4',
    path: AF(4),
    text: BUS,
  },
  {
    boxes: [
      box('head', 38, 470, 413, 327),
      box('product', 442, 438, 207, 455),
    ],
    id: 'c1-s1',
    path: DF('c1-s1'),
    text: 'Breakfast, contested.',
  },
  {
    boxes: [
      box('head', 0, 240, 634, 336),
      box('head', 355, 614, 125, 230),
      box('product', 163, 730, 221, 428),
    ],
    id: 'c1-s4',
    path: DF('c1-s4'),
    text: 'Saved you a seat.',
  },
  {
    boxes: [box('product', 215, 250, 371, 912)],
    id: 'c3-s4',
    path: DF('c3-s4'),
    text: 'Mostly upright.',
  },
]

const SRC = { h: 1376, w: 768 }
const SCALE = Math.max(SIZE.width / SRC.w, SIZE.height / SRC.h)
const OFF_X = (SRC.w * SCALE - SIZE.width) / 2
const OFF_Y = (SRC.h * SCALE - SIZE.height) / 2

function toOutput(r: Rect): Rect {
  return {
    h: Math.round(r.h * SCALE),
    w: Math.round(r.w * SCALE),
    x: Math.round(r.x * SCALE - OFF_X),
    y: Math.round(r.y * SCALE - OFF_Y),
  }
}

function ffmpeg(args: string[]) {
  const r = Bun.spawnSync([FFMPEG, '-y', '-v', 'error', ...args])
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
}

const COLOURS = { hand: 'orange', head: 'red', product: 'cyan' }

function markRefused(shot: Shot, out: string) {
  const draw = shot.boxes.map((b) => {
    const r = toOutput(b.r)
    return (
      `drawbox=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}:` +
      `color=${COLOURS[b.kind]}@0.9:t=6`
    )
  })
  const fit =
    'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920'
  ffmpeg(['-i', shot.path, '-vf', [fit, ...draw].join(','), out])
}

function shrink(src: string, out: string) {
  ffmpeg(['-i', src, '-vf', `scale=${PANEL.w}:${PANEL.h}`, out])
}

type Node = { props: Record<string, unknown>; type: string }

function el(
  type: string,
  style: Record<string, unknown>,
  children?: unknown,
  extra: Record<string, unknown> = {},
): Node {
  return { props: { ...extra, children, style }, type }
}

async function dataUri(path: string): Promise<string> {
  const bytes = await readFile(path)
  return `data:image/png;base64,${bytes.toString('base64')}`
}

type Panel = {
  caption: string
  note?: string
  path: string
  refused?: boolean
}

async function interFonts() {
  const dir = '@fontsource/inter/files/'
  return Promise.all(
    ([400, 700] as const).map(async (weight) => {
      const file = `${dir}inter-latin-${weight}-normal.woff`
      const bytes = await readFile(Bun.resolveSync(file, import.meta.dir))
      return {
        data: bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
        name: 'Inter',
        style: 'normal' as const,
        weight,
      }
    }),
  )
}

async function cell(p: Panel): Promise<Node> {
  const column = { display: 'flex', flexDirection: 'column', width: PANEL.w }
  const badge = el(
    'div',
    {
      backgroundColor: '#D7261E',
      color: '#FFF',
      fontSize: 22,
      fontWeight: 700,
      left: 16,
      letterSpacing: 2,
      padding: '8px 14px',
      position: 'absolute',
      top: 16,
    },
    'NO CLEAR SPACE',
  )
  const img = el('img', PANEL, undefined, {
    height: PANEL.h,
    src: await dataUri(p.path),
    width: PANEL.w,
  })
  const frame = el(
    'div',
    { display: 'flex', height: PANEL.h, position: 'relative', width: PANEL.w },
    p.refused ? [img, badge] : [img],
  )
  return el('div', column, [
    frame,
    el(
      'div',
      { color: '#EEE', fontSize: 22, fontWeight: 700, marginTop: 10 },
      p.caption,
    ),
    el(
      'div',
      { color: '#999', fontSize: 17, height: 48, marginTop: 4 },
      p.note ?? '',
    ),
  ])
}

async function sheet(rows: { panels: Panel[]; title: string }[], out: string) {
  const gap = 24
  const cols = Math.max(...rows.map((r) => r.panels.length))
  const width = gap + cols * (PANEL.w + gap)
  const rowNodes: Node[] = []
  for (const row of rows) {
    const cells = await Promise.all(row.panels.map(cell))
    rowNodes.push(
      el('div', { color: '#777', fontSize: 20, marginBottom: 12 }, row.title),
      el('div', { display: 'flex', gap, marginBottom: gap * 2 }, cells),
    )
  }
  const tree = el(
    'div',
    {
      backgroundColor: '#1A1A1A',
      display: 'flex',
      flexDirection: 'column',
      fontFamily: 'Inter',
      padding: gap,
      width,
    },
    rowNodes,
  )
  const svg = await satori(tree as never, { fonts: await interFonts(), width })
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: width } })
    .render()
    .asPng()
  await writeFile(out, png)
}

const slotName = (plan: SuperPlan) => `${plan.slot.band}-${plan.slot.col}`

function caption(shot: Shot, plan: SuperPlan): string {
  if (!plan.ok) return `${shot.id}: no clear space`
  return `${shot.id}: ${slotName(plan)}, ${plan.contrast}:1`
}

async function textCard(
  text: string,
  type: TypeSystem,
  name: string,
  turn = 0,
) {
  const card = join(WORK, `${name}.png`)
  const grounds = type.grounds ?? [type.ground]
  const bg = grounds[turn % grounds.length]
  const opts = { ...SIZE, bg, label: KIT.name, type }
  await renderTextCard(text, opts, card)
  const small = join(WORK, `${name}-s.png`)
  shrink(card, small)
  return small
}

async function run(type: TypeSystem) {
  await rm(WORK, { force: true, recursive: true })
  await mkdir(WORK, { recursive: true })
  const film: Panel[] = []
  const table: string[] = []
  let last: SuperPlan | undefined
  let turn = 0
  for (const shot of SHOTS) {
    const avoid = shot.boxes.map((b) => toOutput(b.r))
    const plan = await planSuper(shot.text, {
      ...SIZE,
      avoid,
      imagePath: shot.path,
      type,
      ...(last ? { sameAs: last } : {}),
    })
    const row = [shot.id, slotName(plan), plan.ok, plan.contrast, plan.reason]
    table.push(row.join(' | '))
    const full = join(WORK, `${shot.id}.png`)
    const small = join(WORK, `${shot.id}-s.png`)
    if (plan.ok) {
      last = plan
      await previewSuper(shot.path, shot.text, plan, full, type)
      shrink(full, small)
      film.push({ caption: caption(shot, plan), path: small })
      continue
    }
    markRefused(shot, full)
    shrink(full, small)
    film.push({
      caption: caption(shot, plan),
      note: 'head red, hand orange, product cyan',
      path: small,
      refused: true,
    })
    film.push({
      caption: `${shot.id}: the line moves to a card`,
      path: await textCard(shot.text, type, `${shot.id}-card`, turn++),
    })
  }
  const end = join(WORK, 'end.png')
  await renderEndCard(
    {
      accent: type.accent,
      bg: type.ground,
      brand: KIT.name,
      fg: type.ink.dark,
      ...SIZE,
      host: new URL(KIT.url).hostname,
      line: END_LINE,
      type,
    },
    end,
  )
  const endSmall = join(WORK, 'end-s.png')
  shrink(end, endSmall)
  film.push({ caption: 'End card', path: endSmall })

  const faces: Panel[] = []
  for (const face of ['condensed', 'grotesk', 'mono', 'serif'] as TypeFace[]) {
    const t = typeSystemFor(KIT, { face })
    faces.push({ caption: face, path: await textCard(BUS, t, `face-${face}`) })
  }

  const rows: { panels: Panel[]; title: string }[] = []
  for (let i = 0; i < film.length; i += 4) {
    rows.push({ panels: film.slice(i, i + 4), title: i ? '' : 'The film' })
  }
  rows.push({ panels: faces, title: 'One line in each face' })
  await sheet(rows, join(OUT, 'type-sheet.png'))
  console.log(table.join('\n'))
  console.log(`face ${type.face}, accent ${type.accent}`)
}

await run(typeSystemFor(KIT))
