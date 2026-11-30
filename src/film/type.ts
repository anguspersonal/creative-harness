import type { BrandKit } from '../brand/kit.ts'

export type TypeFace = 'condensed' | 'grotesk' | 'mono' | 'serif'

export type TypeSystem = {
  accent: string
  align: 'centre' | 'left'
  caps: boolean
  face: TypeFace
  ground: string
  grounds?: string[]
  ink: { dark: string; light: string }
  leading: number
  scale: { card: number; super: number }
  tracking: number
  weight: 400 | 500 | 600 | 700 | 800
}

type FaceSpec = {
  family: string
  look: Omit<TypeSystem, 'accent' | 'face' | 'ground' | 'grounds' | 'ink'>
  pkg: string
}

export const FACES: Record<TypeFace, FaceSpec> = {
  condensed: {
    family: 'Barlow Condensed',
    look: {
      align: 'left',
      caps: true,
      leading: 0.92,
      scale: { card: 0.16, super: 0.1 },
      tracking: 0.005,
      weight: 700,
    },
    pkg: 'barlow-condensed',
  },
  grotesk: {
    family: 'Inter',
    look: {
      align: 'left',
      caps: false,
      leading: 1.02,
      scale: { card: 0.118, super: 0.074 },
      tracking: -0.035,
      weight: 700,
    },
    pkg: 'inter',
  },
  mono: {
    family: 'IBM Plex Mono',
    look: {
      align: 'left',
      caps: false,
      leading: 1.12,
      scale: { card: 0.095, super: 0.062 },
      tracking: -0.03,
      weight: 600,
    },
    pkg: 'ibm-plex-mono',
  },
  serif: {
    family: 'Fraunces',
    look: {
      align: 'left',
      caps: false,
      leading: 1.0,
      scale: { card: 0.128, super: 0.08 },
      tracking: -0.025,
      weight: 600,
    },
    pkg: 'fraunces',
  },
}

const TONE: Record<TypeFace, string[]> = {
  condensed: [
    'bold',
    'brash',
    'confident',
    'energ',
    'fast',
    'fierce',
    'loud',
    'punch',
    'rebel',
    'sport',
    'urgent',
  ],
  grotesk: [
    'calm',
    'clean',
    'direct',
    'fresh',
    'friendly',
    'modern',
    'premium',
    'simple',
  ],
  mono: [
    'clinical',
    'deadpan',
    'dry',
    'honest',
    'matter-of-fact',
    'minimal',
    'nerd',
    'precise',
    'techn',
    'utilitar',
  ],
  serif: [
    'crafted',
    'gentle',
    'literary',
    'nostalg',
    'odd',
    'playful',
    'quirk',
    'warm',
    'whims',
    'witty',
    'wry',
  ],
}

const ORDER: TypeFace[] = ['serif', 'condensed', 'mono', 'grotesk']

function rgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())
  if (!m?.[1]) throw new Error(`type: colour must be #rgb or #rrggbb: ${hex}`)
  const full =
    m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1]
  const n = Number.parseInt(full, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function relLuminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function chroma(hex: string): number {
  const c = rgb(hex)
  return (Math.max(...c) - Math.min(...c)) / 255
}

function faceFor(tone: string): TypeFace {
  const words = tone.toLowerCase()
  let best: TypeFace = 'grotesk'
  let top = 0
  for (const face of ORDER) {
    const hits = TONE[face].filter((stem) => words.includes(stem)).length
    if (hits > top) {
      best = face
      top = hits
    }
  }
  return best
}

function inks(palette: string[]): TypeSystem['ink'] {
  const byL = [...palette].sort((a, b) => relLuminance(a) - relLuminance(b))
  const darkest = byL[0]
  const lightest = byL.at(-1)
  return {
    dark:
      darkest && relLuminance(darkest) < 0.02
        ? darkest.toUpperCase()
        : '#111111',
    light:
      lightest && relLuminance(lightest) > 0.75
        ? lightest.toUpperCase()
        : '#FFFFFF',
  }
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relLuminance(a), relLuminance(b)].sort((x, y) => y - x)
  return ((hi as number) + 0.05) / ((lo as number) + 0.05)
}

const GROUND_CHROMA = 0.35

function inkFor(ground: string, ink: TypeSystem['ink']): string {
  return contrastRatio(ground, ink.dark) >= contrastRatio(ground, ink.light)
    ? ink.dark
    : ink.light
}

function groundsFor(palette: string[], ink: TypeSystem['ink']): string[] {
  const usable = palette
    .map((c) => c.toUpperCase())
    .filter((c) => c !== ink.dark && chroma(c) < GROUND_CHROMA)
    .filter((c) => contrastRatio(c, inkFor(c, ink)) >= 4.5)
  return usable.length >= 2 ? usable.slice(0, 2) : [ink.light]
}

function accentFor(
  palette: string[],
  ground: string,
  ink: TypeSystem['ink'],
): string {
  const ranked = palette
    .map((c) => c.toUpperCase())
    .filter((c) => c !== ground && chroma(c) >= 0.15)
    .filter((c) => contrastRatio(c, ground) >= 3)
    .sort((a, b) => chroma(b) - chroma(a))
  return ranked[0] ?? inkFor(ground, ink)
}

const CLASSES: [RegExp, TypeFace][] = [
  [/mono/i, 'mono'],
  [/condensed|compressed|narrow/i, 'condensed'],
  [/sans|grotesk|grotesque|geometric|humanist/i, 'grotesk'],
  [/serif|slab|didone|garalde/i, 'serif'],
]

function faceOf(font?: string): TypeFace | undefined {
  if (!font) return undefined
  return CLASSES.find(([re]) => re.test(font))?.[1]
}

export function typeSystemFor(
  kit: Pick<BrandKit, 'name' | 'palette' | 'tone'> & { font?: string },
  override: Partial<TypeSystem> = {},
): TypeSystem {
  const face = override.face ?? faceOf(kit.font) ?? faceFor(kit.tone)
  const ink = inks(kit.palette)
  const grounds = groundsFor(kit.palette, ink)
  const ground = grounds[0] as string
  return {
    ...FACES[face].look,
    accent: accentFor(kit.palette, ground, ink),
    face,
    ground,
    grounds,
    ink,
    ...override,
  }
}
