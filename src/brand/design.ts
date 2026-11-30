import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { config } from '../config.ts'
import { completeJson } from '../llm.ts'
import { generateMedia } from '../media.ts'
import { BRAND_SPECS } from '../models.ts'
import type { Run } from '../trace.ts'
import type { Brief } from './brief.ts'
import { downloadImage } from './rehost.ts'

export const FlagsSchema = z.object({
  isPhysical: z.boolean(),
  namedProduct: z.string().nullable(),
  wantsNewProduct: z.boolean(),
})

export type BriefFlags = z.infer<typeof FlagsSchema>

const NO_FLAGS: BriefFlags = {
  isPhysical: false,
  namedProduct: null,
  wantsNewProduct: false,
}

const MAX_REFS = 3

export async function readBrief(brief: Brief, run?: Run): Promise<BriefFlags> {
  try {
    const flags = await completeJson(
      {
        maxTokens: 300,
        prompt: [
          'Read this brand brief and answer three questions.',
          '- isPhysical: does the brand sell a physical product?',
          '- namedProduct: the one specific, existing product the brief ' +
            'names (model name), or null if it names none.',
          '- wantsNewProduct: does the brief ask for something new, ' +
            'unreleased or not yet made?',
          '',
          `<brief>\n${brief.raw}\n</brief>`,
          '',
          'Schema: {"isPhysical": boolean, "namedProduct": string | null, ' +
            '"wantsNewProduct": boolean}',
        ].join('\n'),
        system:
          'You read short brand briefs and answer exactly what they ' +
          'say. You never guess beyond the text.',
        task: 'brand.brief',
        temperature: 0,
      },
      FlagsSchema,
      run,
    )
    const named = flags.namedProduct?.trim()
    return { ...flags, namedProduct: named ? named : null }
  } catch {
    return NO_FLAGS
  }
}

export type DesignVerdict = 'design' | 'skip'

export function designRule(
  flags: BriefFlags,
  productFound: boolean,
): DesignVerdict {
  if (!flags.isPhysical) return 'skip'
  if (flags.wantsNewProduct) return 'design'
  if (productFound) return 'skip'
  if (flags.namedProduct) return 'skip'
  return 'design'
}

const DesignSchema = z.object({ design: z.string().min(20) })

export type Designed = {
  description: string
  path?: string
  url: string
  usedRefs: boolean
}

function sheetPrompt(design: string, refs: boolean, brand: string): string {
  return [
    refs
      ? `The reference photos show real products from ${brand}. Design a ` +
        'NEW model in the same family: the same design language, ' +
        'materials and finish, but not a copy of any reference.'
      : '',
    'A product reference sheet: a studio photograph on a plain light ' +
      'grey seamless background. Four views of the SAME single product ' +
      'side by side in one row, left to right: (1) front view, (2) ' +
      'three-quarter front view, (3) full side profile, (4) rear view. ' +
      'Each view is a different angle: no two views match. The product ' +
      'is identical in every view: same shape, colour and proportions.',
    `Product: ${design}`,
    'Photorealistic, soft even studio light, wide 16:9 frame. No text, ' +
      'no lettering, no logos, no labels, no captions, no arrows, no ' +
      'people.',
  ]
    .filter(Boolean)
    .join(' ')
}

export async function writeDesign(input: {
  brief: Brief
  flags: BriefFlags
  productDescription?: string
  run?: Run
}): Promise<string> {
  const { brief, flags, run } = input
  const known = input.productDescription
  const written = await completeJson(
    {
      maxTokens: 500,
      prompt: [
        `Brand: ${brief.name}`,
        `Brief: ${brief.description}`,
        flags.wantsNewProduct
          ? 'The brief asks for a new product that does not exist yet.'
          : 'The brief names no specific product.',
        known
          ? `The brand's real products look like this: ` +
            `${input.productDescription}`
          : '',
        '',
        'Write one paragraph of 60 to 100 words that describes ONE ' +
          "product in this brand's design language: shape, proportions, " +
          'materials, colours and finish. Put no lettering, no logo and ' +
          'no text on it, and invent no product name.',
        '',
        'Schema: {"design": string}',
      ]
        .filter((l, i, all) => l !== '' || all[i - 1] !== '')
        .join('\n'),
      system:
        'You are an industrial designer. You describe physical ' +
        'products precisely and plainly.',
      task: 'brand.design',
      temperature: 0.6,
    },
    DesignSchema,
    run,
  )
  return written.design
}

export async function designProduct(input: {
  brief: Brief
  flags: BriefFlags
  mustNotInvent?: string[]
  outDir: string
  productDescription?: string
  refs: string[]
  run?: Run
  written?: Promise<string>
}): Promise<Designed> {
  const { brief, flags, refs, run } = input
  const known = refs.length ? input.productDescription : undefined
  const fallback = () =>
    writeDesign({
      brief,
      flags,
      ...(known ? { productDescription: known } : {}),
      ...(run ? { run } : {}),
    })
  const design = input.written
    ? await input.written.catch(fallback)
    : await fallback()
  const useRefs = refs.length > 0
  const spec = useRefs
    ? BRAND_SPECS.designSheetFromRefs
    : BRAND_SPECS.designSheet
  const params = {
    aspectRatio: '16:9',
    prompt: sheetPrompt(design, useRefs, brief.name),
    ...(useRefs ? { imageUrls: refs.slice(0, MAX_REFS) } : {}),
  }
  const out = await generateMedia(spec, params, run)
  const designed: Designed = {
    description: design,
    url: out.url,
    usedRefs: useRefs,
  }
  if (!config.mock) {
    const got = await downloadImage(out.url)
    if (got.ok) {
      await mkdir(input.outDir, { recursive: true })
      const path = join(input.outDir, 'design.png')
      await writeFile(path, got.bytes)
      designed.path = path
    }
  }
  return designed
}
