import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, extname } from 'node:path'

import { Resvg } from '@resvg/resvg-js'
import satori from 'satori'

import { probe } from './probe.ts'
import { FACES } from './type.ts'
import type { TypeFace, TypeSystem } from './type.ts'

export type CardSpec = {
  accent?: string
  align?: 'centre' | 'lower' | 'upper'
  bg: string | null
  fg: string
  height: number
  imagePath?: string
  logoPath?: string
  sub?: string
  title: string
  type?: TypeSystem
  width: number
}

export type Slot = { band: 'lower' | 'upper'; col: 'left' | 'right' | 'wide' }

export type SuperOpts = {
  fg?: string
  height: number
  plate?: 'box' | 'none' | 'scrim'
  plateOpacity?: number
  position?: 'centre' | 'lower' | 'upper'
  scale?: SuperScale
  slot?: Slot
  type?: TypeSystem
  width: number
}

export type SuperScale = 'card' | 'super'

export type TextCardOpts = {
  accent?: string
  band?: Slot['band']
  bg?: string
  fg?: string
  height: number
  label?: string
  type?: TypeSystem
  width: number
}

const LIGHT = '#FFFFFF'
const DARK = '#111111'
const TITLE_LINES = 3
const TEXT_FRACTION = 0.84

type Weight = 400 | 500 | 600 | 700 | 800

type Font = {
  data: ArrayBuffer
  name: string
  style: 'normal'
  weight: Weight
}

let fonts: Promise<Font[]> | undefined

async function loadFont(
  face: TypeFace | 'inter',
  weight: Weight,
): Promise<Font> {
  const spec = face === 'inter' ? FACES.grotesk : FACES[face]
  const file =
    `@fontsource/${spec.pkg}/files/` +
    `${spec.pkg}-latin-${weight}-normal.woff`
  const bytes = await readFile(Bun.resolveSync(file, import.meta.dir))
  const data = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer
  return { data, name: spec.family, style: 'normal', weight }
}

function loadFonts(): Promise<Font[]> {
  const wanted: [TypeFace | 'inter', Weight][] = [
    ['inter', 400],
    ['inter', 700],
  ]
  for (const face of Object.keys(FACES) as TypeFace[]) {
    if (face === 'grotesk') continue
    wanted.push([face, 400], [face, FACES[face].look.weight])
  }
  fonts ??= Promise.all(wanted.map(([face, w]) => loadFont(face, w)))
  return fonts
}

function parseHex(colour: string): [number, number, number] {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(colour.trim())
  if (!m?.[1]) {
    throw new Error(`titles: colour must be #rgb or #rrggbb: ${colour}`)
  }
  const hex =
    m[1].length === 3
      ? m[1]
          .split('')
          .map((c) => c + c)
          .join('')
      : m[1]
  const n = Number.parseInt(hex, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function luminance(colour: string): number {
  const [r, g, b] = parseHex(colour).map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return ((hi as number) + 0.05) / ((lo as number) + 0.05)
}

export function pickTextColour(bg: string): string {
  return contrast(bg, LIGHT) >= contrast(bg, DARK) ? LIGHT : DARK
}

function readableInk(fg: string, bg: string): string {
  if (contrast(fg, bg) >= 4.5) return fg
  return contrast('#000000', bg) >= contrast('#FFFFFF', bg)
    ? '#000000'
    : '#FFFFFF'
}

type Node = {
  props: { children?: unknown; style?: Record<string, unknown> } & Record<
    string,
    unknown
  >
  type: string
}

function el(
  type: string,
  style: Record<string, unknown>,
  children?: unknown,
  extra: Record<string, unknown> = {},
): Node {
  return { props: { ...extra, children, style }, type }
}

async function toSvg(
  tree: Node,
  size: { height?: number; width: number },
): Promise<string> {
  return satori(tree as never, { ...size, fonts: await loadFonts() })
}

async function writePng(
  svg: string,
  width: number,
  outPath: string,
): Promise<string> {
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: width } })
    .render()
    .asPng()
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, png)
  return outPath
}


type TextStyle = {
  color: string
  fontFamily: string
  fontSize: number
  fontWeight: Weight
  letterSpacing: number
  lineHeight: number
  textAlign: 'center' | 'left'
  textWrap?: 'balance'
}

const familyOf = (type?: TypeSystem) =>
  type ? FACES[type.face].family : 'Inter'

const setText = (text: string, type?: TypeSystem) =>
  type?.caps ? text.toUpperCase() : text

function inkOn(ground: string, type?: TypeSystem): string {
  if (!type) return pickTextColour(ground)
  const { dark, light } = type.ink
  return contrast(ground, light) >= contrast(ground, dark) ? light : dark
}

async function countLines(
  text: string,
  style: TextStyle,
  maxWidth: number,
): Promise<number> {
  const tree = el('div', { display: 'flex', width: maxWidth }, [
    el('div', { ...style, wordBreak: 'break-word' }, text),
  ])
  const svg = await toSvg(tree, { width: maxWidth })
  const h = /<svg[^>]* height="([\d.]+)"/.exec(svg)?.[1]
  return Math.round(Number(h) / (style.fontSize * style.lineHeight))
}

function titleStyle(fg: string, size: number, type?: TypeSystem): TextStyle {
  if (!type) {
    return {
      color: fg,
      fontFamily: 'Inter',
      fontSize: size,
      fontWeight: 700,
      letterSpacing: -size * 0.02,
      lineHeight: 1.1,
      textAlign: 'center',
    }
  }
  return {
    color: fg,
    fontFamily: familyOf(type),
    fontSize: size,
    fontWeight: type.weight,
    letterSpacing: size * type.tracking,
    lineHeight: type.leading,
    textAlign: type.align === 'left' ? 'left' : 'center',
    textWrap: 'balance',
  }
}

type Fit = { lines: number; size: number }

async function fitTitle(
  text: string,
  style: (size: number) => TextStyle,
  range: { floor: number; maxLines: number; start: number },
  maxWidth: number,
): Promise<Fit> {
  let size = range.start
  for (;;) {
    const lines = await countLines(text, style(size), maxWidth)
    if (lines <= range.maxLines || size <= range.floor) return { lines, size }
    size = Math.max(range.floor, Math.round(size * 0.93))
  }
}

const SPACER: Record<NonNullable<CardSpec['align']>, [number, number]> = {
  centre: [9, 11],
  lower: [2, 1],
  upper: [1, 2],
}

const MIME: Record<string, string> = {
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

async function imageNode(
  path: string,
  box: { h: number; w: number },
): Promise<Node> {
  const mime = MIME[extname(path).toLowerCase()]
  if (!mime) throw new Error(`titles: unsupported image type: ${path}`)
  const [info, bytes] = await Promise.all([probe(path), readFile(path)])
  if (!info.width || !info.height) {
    throw new Error(`titles: cannot read image size: ${path}`)
  }
  const scale = Math.min(box.w / info.width, box.h / info.height)
  const width = Math.round(info.width * scale)
  const height = Math.round(info.height * scale)
  const src = `data:${mime};base64,${bytes.toString('base64')}`
  return el('img', { height, width }, undefined, { height, src, width })
}

export async function renderCard(
  spec: CardSpec,
  outPath: string,
): Promise<string> {
  const { height, type, width } = spec
  const maxWidth = Math.round(width * TEXT_FRACTION)
  const title = setText(spec.title, type)
  const start = Math.round(width * (type ? type.scale.card : 0.105))
  const floor = Math.round(type ? start * 0.5 : width * 0.055)
  const fit = await fitTitle(
    title,
    (px) => titleStyle(spec.fg, px, type),
    { floor, maxLines: TITLE_LINES, start },
    maxWidth,
  )
  const { lines, size } = fit
  const clamp = lines > TITLE_LINES ? { lineClamp: TITLE_LINES } : {}
  const subSize = Math.round(Math.max(size * 0.42, (height * 44) / 1920))
  const gap = Math.round(size * 0.5)
  const [above, below] = SPACER[spec.align ?? 'centre']
  const left = type?.align === 'left'

  const children: Node[] = []
  if (spec.imagePath) {
    const box = { h: Math.round(height * 0.45), w: Math.round(width * 0.6) }
    children.push(
      el('div', { display: 'flex', marginBottom: Math.round(height * 0.04) }, [
        await imageNode(spec.imagePath, box),
      ]),
    )
  }
  if (!type || spec.accent) {
    children.push(
      el('div', {
        backgroundColor: spec.accent ?? spec.fg,
        height: Math.max(4, Math.round(width * 0.008)),
        marginBottom: gap,
        opacity: spec.accent ? 1 : 0.5,
        width: Math.round(width * 0.1),
      }),
    )
  }
  children.push(
    el(
      'div',
      {
        ...titleStyle(spec.fg, size, type),
        ...clamp,
        ...(left ? { width: maxWidth } : {}),
        wordBreak: 'break-word',
      },
      title,
    ),
  )
  if (spec.sub) {
    children.push(
      el(
        'div',
        {
          color: spec.bg ? readableInk(spec.fg, spec.bg) : spec.fg,
          fontSize: subSize,
          fontWeight: 400,
          lineHeight: 1.3,
          marginTop: Math.round(size * 0.35),
          textAlign: left ? 'left' : 'center',
          ...(left ? { width: maxWidth } : {}),
          wordBreak: 'break-word',
        },
        spec.sub,
      ),
    )
  }
  const footer: Node[] = []
  if (spec.logoPath) {
    const box = { h: Math.round(height * 0.1), w: Math.round(width * 0.3) }
    footer.push(
      el(
        'div',
        {
          alignItems: 'center',
          display: 'flex',
          height: box.h,
          justifyContent: 'center',
          marginBottom: Math.round(height * 0.07),
          marginTop: Math.round(height * 0.03),
        },
        [await imageNode(spec.logoPath, box)],
      ),
    )
  }

  const tree = el(
    'div',
    {
      alignItems: 'center',
      backgroundColor: spec.bg ?? 'transparent',
      display: 'flex',
      flexDirection: 'column',
      fontFamily: familyOf(type),
      height,
      width,
    },
    [
      el('div', { display: 'flex', flexGrow: above }),
      el(
        'div',
        {
          alignItems: left ? 'flex-start' : 'center',
          display: 'flex',
          flexDirection: 'column',
          width: maxWidth,
        },
        children,
      ),
      el('div', { display: 'flex', flexGrow: below }),
      ...footer,
    ],
  )
  return writePng(await toSvg(tree, { height, width }), width, outPath)
}

export type Rect = { h: number; w: number; x: number; y: number }

export type SuperLayout = { fontSize: number; lines: number; rect: Rect }

type SuperLook = {
  fg: string
  plate: 'box' | 'none' | 'scrim'
  plateOpacity: number
}

type SuperMetrics = { lines: number; maxLines: number; size: number }

const SAFE_TOP = 0.12
const SAFE_BOTTOM = 0.2
const SAFE_LEFT = 0.08
const SAFE_RIGHT = 0.12
const SLOT_GAP = 0.025
const NARROW = 0.56
const SCRIM_PLATEAU = [0.28, 0.72]
const BOX_PAD_EM = 0.6
const BOX_RADIUS_EM = 0.3

const superWidth = (width: number) =>
  Math.round(width * (1 - SAFE_LEFT - SAFE_RIGHT))

function slotFrame(
  slot: Slot | undefined,
  width: number,
): { measure: number; x: number } {
  const live = superWidth(width)
  const x = Math.round(width * SAFE_LEFT)
  if (!slot || slot.col === 'wide') return { measure: live, x }
  const measure = Math.round(live * NARROW)
  return { measure, x: slot.col === 'left' ? x : x + live - measure }
}

function alignFor(
  slot: Slot | undefined,
  type: TypeSystem | undefined,
): 'centre' | 'left' {
  if (type) return type.align
  return slot && slot.col !== 'wide' ? 'left' : 'centre'
}

type SuperGeometry = {
  height: number
  position: 'centre' | 'lower' | 'upper'
  rect?: Rect | undefined
  scale?: SuperScale | undefined
  slot?: Slot | undefined
  type?: TypeSystem | undefined
  width: number
}

function superStyle(fg: string, px: number, geo: SuperGeometry): TextStyle {
  const align = alignFor(geo.slot, geo.type)
  const base = titleStyle(fg, px, geo.type)
  return {
    ...base,
    lineHeight: geo.type ? base.lineHeight : 1.15,
    textAlign: align === 'left' ? 'left' : 'center',
  }
}

async function superMetrics(
  text: string,
  fg: string,
  geo: SuperGeometry,
): Promise<SuperMetrics> {
  const { measure } = slotFrame(geo.slot, geo.width)
  const narrow = geo.slot !== undefined && geo.slot.col !== 'wide'
  const floor = Math.round(geo.width * (geo.type?.scale.super ?? 0.05))
  const card = geo.type && geo.scale !== 'super'
  let size = card
    ? Math.round(geo.width * CARD_HEAD)
    : Math.round(geo.width * (geo.type?.scale.super ?? 0.085))
  const lineBudget = Math.floor((geo.height * 0.55) / (size * 1.15))
  const legacy = Math.max(2, Math.min(4, lineBudget))
  let maxLines = legacy
  if (geo.type) maxLines = 3
  if (narrow) maxLines = 4
  let lines = await countLines(text, superStyle(fg, size, geo), measure)
  while (lines > maxLines && size > floor) {
    size = Math.max(floor, Math.round(size * 0.93))
    lines = await countLines(text, superStyle(fg, size, geo), measure)
  }
  return { lines, maxLines, size }
}

function plateColour(fg: string): [number, number, number] {
  return luminance(fg) > 0.5 ? [0, 0, 0] : [255, 255, 255]
}

export function scrimBand(rect: Rect, width: number, height: number): Rect {
  const band = Math.round(rect.h * 2.4)
  const mid = rect.y + rect.h / 2
  const top = Math.max(0, Math.round(mid - band / 2))
  return { h: Math.min(band, height - top), w: width, x: 0, y: top }
}

export function boxPlate(rect: Rect, fontSize: number): Rect {
  const pad = Math.round(fontSize * BOX_PAD_EM)
  return {
    h: rect.h + 2 * pad,
    w: rect.w + 2 * pad,
    x: rect.x - pad,
    y: rect.y - pad,
  }
}

function plateLayer(
  look: SuperLook,
  geo: SuperGeometry,
  size: number,
): Node[] {
  if (look.plate === 'none' || !geo.rect) return []
  const [r, g, b] = plateColour(look.fg)
  const solid = `rgba(${r},${g},${b},${look.plateOpacity})`
  if (look.plate === 'box') {
    const box = boxPlate(geo.rect, size)
    return [
      el('div', {
        backgroundColor: solid,
        borderRadius: Math.round(size * BOX_RADIUS_EM),
        height: box.h,
        left: box.x,
        position: 'absolute',
        top: box.y,
        width: box.w,
      }),
    ]
  }
  const band = scrimBand(geo.rect, geo.width, geo.height)
  const [p0, p1] = SCRIM_PLATEAU as [number, number]
  const clear = `rgba(${r},${g},${b},0)`
  return [
    el('div', {
      backgroundImage:
        `linear-gradient(to bottom, ${clear} 0%, ` +
        `${solid} ${p0 * 100}%, ${solid} ${p1 * 100}%, ${clear} 100%)`,
      height: band.h,
      left: 0,
      position: 'absolute',
      top: band.y,
      width: band.w,
    }),
  ]
}

function superTree(
  text: string,
  m: SuperMetrics,
  look: SuperLook,
  geo: SuperGeometry,
): Node {
  const { height, slot, width } = geo
  const band = slot?.band ?? geo.position
  const justify = {
    centre: 'center',
    lower: 'flex-end',
    upper: 'flex-start',
  }[band]
  const edge = Math.round(height * (slot ? SLOT_GAP : 0.05))
  const padBottom =
    Math.round(height * SAFE_BOTTOM) + (band === 'lower' ? edge : 0)
  const padTop = Math.round(height * SAFE_TOP) + (band === 'upper' ? edge : 0)
  const { measure } = slotFrame(slot, width)
  const cross = { left: 'flex-start', right: 'flex-end', wide: 'center' }
  const textStyle: Record<string, unknown> = {
    ...superStyle(look.fg, m.size, geo),
    ...(m.lines > m.maxLines ? { lineClamp: m.maxLines } : {}),
    position: 'relative',
    width: measure,
    wordBreak: 'break-word',
  }
  return el(
    'div',
    {
      alignItems: slot ? cross[slot.col] : 'center',
      boxSizing: 'border-box',
      display: 'flex',
      flexDirection: 'column',
      fontFamily: familyOf(geo.type),
      height,
      justifyContent: justify,
      paddingBottom: padBottom,
      paddingLeft: Math.round(width * SAFE_LEFT),
      paddingRight: Math.round(width * SAFE_RIGHT),
      paddingTop: padTop,
      width,
    },
    [...plateLayer(look, geo, m.size), el('div', textStyle, text)],
  )
}

const INK_SCALE = 0.5

function inkRect(svg: string, width: number): Rect {
  const value = Math.round(width * INK_SCALE)
  const fit = { fitTo: { mode: 'width' as const, value } }
  const img = new Resvg(svg, fit).render()
  const px = img.pixels
  let x0 = img.width
  let y0 = img.height
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      if ((px[(y * img.width + x) * 4 + 3] as number) <= 8) continue
      x0 = Math.min(x0, x)
      x1 = Math.max(x1, x)
      y0 = Math.min(y0, y)
      y1 = Math.max(y1, y)
    }
  }
  if (x1 < 0) return { h: 0, w: 0, x: 0, y: 0 }
  const k = width / img.width
  const x = Math.floor(x0 * k)
  const y = Math.floor(y0 * k)
  const w = Math.ceil((x1 + 1) * k) - x
  const h = Math.ceil((y1 + 1) * k) - y
  return { h, w, x, y }
}

export type LayoutOpts = Pick<
  SuperOpts,
  'height' | 'position' | 'width'
> & {
  scale?: SuperScale | undefined
  slot?: Slot | undefined
  type?: TypeSystem | undefined
}

function geometryOf(opts: LayoutOpts): SuperGeometry {
  return {
    height: opts.height,
    position: opts.position ?? 'lower',
    scale: opts.scale,
    slot: opts.slot,
    type: opts.type,
    width: opts.width,
  }
}

export async function layoutSuper(
  text: string,
  opts: LayoutOpts,
): Promise<SuperLayout> {
  const look: SuperLook = { fg: LIGHT, plate: 'none', plateOpacity: 0 }
  const geo = geometryOf(opts)
  const set = setText(text, opts.type)
  const m = await superMetrics(set, LIGHT, geo)
  const size = { height: opts.height, width: opts.width }
  const svg = await toSvg(superTree(set, m, look, geo), size)
  return { fontSize: m.size, lines: m.lines, rect: inkRect(svg, opts.width) }
}

export async function renderSuper(
  text: string,
  opts: SuperOpts,
  outPath: string,
): Promise<string> {
  const { height, width } = opts
  const look: SuperLook = {
    fg: opts.fg ?? opts.type?.ink.light ?? LIGHT,
    plate: opts.plate ?? 'none',
    plateOpacity: opts.plateOpacity ?? 0,
  }
  const set = setText(text, opts.type)
  let geo = geometryOf(opts)
  const m = await superMetrics(set, look.fg, geo)
  if (look.plate !== 'none') {
    const bare: SuperLook = { ...look, plate: 'none' }
    const plain = superTree(set, m, bare, geo)
    const rect = inkRect(await toSvg(plain, { height, width }), width)
    geo = { ...geo, rect }
  }
  const tree = superTree(set, m, look, geo)
  return writePng(await toSvg(tree, { height, width }), width, outPath)
}

const TERMINAL = /([.!?])$/
const CARD_HEAD = 0.13
const HEAD_TOP = 0.32
const BRAND_BASELINE = 0.92
const BRAND_SIZE = 0.045

function brandLine(
  label: string,
  ink: string,
  opts: { height: number; type?: TypeSystem; width: number },
  left: number,
): Node {
  const px = Math.round(opts.width * BRAND_SIZE)
  return el(
    'div',
    {
      color: ink,
      display: 'flex',
      fontFamily: familyOf(opts.type),
      fontSize: px,
      fontWeight: 400,
      left,
      letterSpacing: px * 0.12,
      lineHeight: 1,
      position: 'absolute',
      top: Math.round(opts.height * BRAND_BASELINE - px * 0.8),
    },
    label.toUpperCase(),
  )
}

type Ground = {
  accent?: string
  fg: string
  ground: string
  height: number
  type?: TypeSystem
  width: number
}

async function headline(text: string, g: Ground): Promise<Node> {
  const { height, type, width } = g
  const centred = type?.align === 'centre'
  const measure = superWidth(width)
  const set = setText(text, type)
  const start = Math.round(width * CARD_HEAD)
  const style = (px: number): TextStyle => ({
    ...titleStyle(g.fg, px, type),
    textAlign: centred ? 'center' : 'left',
  })
  const fit = await fitTitle(
    set,
    style,
    { floor: Math.round(start * 0.6), maxLines: 3, start },
    measure,
  )
  const mark =
    g.accent && contrast(g.accent, g.ground) >= 3 ? g.accent : g.fg
  const stop = TERMINAL.exec(set)?.[1]
  const words = stop ? set.slice(0, -1) : set
  return el(
    'div',
    {
      ...style(fit.size),
      display: 'block',
      left: Math.round(width * SAFE_LEFT),
      position: 'absolute',
      top: Math.round(height * HEAD_TOP),
      width: measure,
      wordBreak: 'break-word',
    },
    stop ? [words, el('span', { color: mark }, stop)] : words,
  )
}

function groundTree(g: Ground, children: Node[]): Node {
  return el(
    'div',
    {
      backgroundColor: g.ground,
      display: 'flex',
      fontFamily: familyOf(g.type),
      height: g.height,
      position: 'relative',
      width: g.width,
    },
    children,
  )
}

export async function renderTextCard(
  text: string,
  opts: TextCardOpts,
  outPath: string,
): Promise<string> {
  const { height, type, width } = opts
  const ground = opts.bg ?? type?.ground ?? DARK
  const g: Ground = {
    accent: opts.accent ?? type?.accent,
    fg: opts.fg ?? inkOn(ground, type),
    ground,
    height,
    type,
    width,
  }
  const left = Math.round(width * SAFE_LEFT)
  const folio = opts.label ? [brandLine(opts.label, g.fg, opts, left)] : []
  const tree = groundTree(g, [await headline(text, g), ...folio])
  return writePng(await toSvg(tree, { height, width }), width, outPath)
}

export type EndCardOpts = {
  accent?: string
  bg: string
  brand: string
  fg: string
  height: number
  host?: string
  line: string
  logoPath?: string
  type?: TypeSystem
  width: number
}

const END_BRAND = 0.06
const END_HOST = 0.035

async function fitLine(
  text: string,
  style: (px: number) => TextStyle,
  start: number,
  floor: number,
  maxWidth: number,
): Promise<{ px: number; wrap: boolean }> {
  let px = start
  while (px > floor && (await countLines(text, style(px), maxWidth)) > 1) {
    px = Math.max(floor, Math.round(px * 0.96))
  }
  const wrap = (await countLines(text, style(px), maxWidth)) > 1
  return { px, wrap }
}

export async function renderEndCard(
  opts: EndCardOpts,
  outPath: string,
): Promise<string> {
  const { height, type, width } = opts
  const g: Ground = { ...opts, ground: opts.bg }
  const left = Math.round(width * SAFE_LEFT)
  const brandPx = Math.round(width * END_BRAND)
  const hostPx = Math.round(width * END_HOST)
  const maxWidth = Math.round(width * TEXT_FRACTION)
  const tracking = type?.tracking ?? 0
  const weight = type?.weight ?? 700
  const lineStyle =
    (fontWeight: Weight, track: number) =>
    (px: number): TextStyle => ({
      color: opts.fg,
      fontFamily: familyOf(type),
      fontSize: px,
      fontWeight,
      letterSpacing: px * track,
      lineHeight: 1,
      textAlign: 'left',
    })
  const brand = await fitLine(
    opts.brand,
    lineStyle(weight, tracking),
    brandPx,
    Math.round(hostPx * 1.2),
    maxWidth,
  )
  const host = opts.host
    ? await fitLine(
        opts.host,
        lineStyle(400, 0),
        hostPx,
        Math.round(hostPx * 0.6),
        maxWidth,
      )
    : undefined
  const foot: Node[] = []
  if (opts.logoPath) {
    const box = { h: Math.round(height * 0.08), w: Math.round(width * 0.3) }
    foot.push(
      el('div', { display: 'flex', marginBottom: Math.round(brandPx * 0.5) }, [
        await imageNode(opts.logoPath, box),
      ]),
    )
  }
  foot.push(
    el(
      'div',
      {
        color: opts.fg,
        fontSize: brand.px,
        fontWeight: weight,
        letterSpacing: brand.px * tracking,
        lineHeight: 1,
        ...(brand.wrap ? { width: maxWidth, wordBreak: 'break-word' } : {}),
      },
      opts.brand,
    ),
  )
  if (opts.host && host) {
    foot.push(
      el(
        'div',
        {
          color: opts.fg,
          fontSize: host.px,
          fontWeight: 400,
          lineHeight: 1,
          marginTop: Math.round(host.px * 0.45),
          ...(host.wrap ? { width: maxWidth, wordBreak: 'break-word' } : {}),
        },
        opts.host,
      ),
    )
  }
  const block = el(
    'div',
    {
      bottom: Math.round(height * (1 - BRAND_BASELINE)),
      display: 'flex',
      flexDirection: 'column',
      left,
      position: 'absolute',
    },
    foot,
  )
  const tree = groundTree(g, [await headline(opts.line, g), block])
  return writePng(await toSvg(tree, { height, width }), width, outPath)
}
