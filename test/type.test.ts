import { describe, expect, test } from 'bun:test'

import { FACES, contrastRatio, typeSystemFor } from '../src/film/type.ts'

const MINOR = {
  name: 'Minor Figures',
  palette: ['#F4EFE6', '#1F5B3A', '#111111'],
  tone: 'dry, warm, a bit odd',
}

describe('typeSystemFor', () => {
  test('the same kit gives the same system', () => {
    expect(typeSystemFor(MINOR)).toEqual(typeSystemFor({ ...MINOR }))
  })

  test('tone words choose the face', () => {
    const face = (tone: string) => typeSystemFor({ ...MINOR, tone }).face
    expect(face('dry, warm, a bit odd')).toBe('serif')
    expect(face('Bold, loud and energetic')).toBe('condensed')
    expect(face('deadpan, technical, precise')).toBe('mono')
    expect(face('clean and calm')).toBe('grotesk')
    expect(face('')).toBe('grotesk')
  })

  test('the accent is the most chromatic palette colour', () => {
    expect(typeSystemFor(MINOR).accent).toBe('#1F5B3A')
    const red = { ...MINOR, palette: ['#FFFFFF', '#E3262B', '#222222'] }
    expect(typeSystemFor(red).accent).toBe('#E3262B')
  })

  test('the inks come from the palette when they are light or dark', () => {
    const t = typeSystemFor(MINOR)
    expect(t.ink).toEqual({ dark: '#111111', light: '#F4EFE6' })
    const mid = typeSystemFor({ ...MINOR, palette: ['#1F5B3A'] })
    expect(mid.ink).toEqual({ dark: '#111111', light: '#FFFFFF' })
  })

  test('an override wins and keeps the rest', () => {
    const t = typeSystemFor(MINOR, { align: 'centre', face: 'mono' })
    expect(t.face).toBe('mono')
    expect(t.align).toBe('centre')
    expect(t.accent).toBe('#1F5B3A')
  })

  test('every face names a family and weights', () => {
    for (const face of ['condensed', 'grotesk', 'mono', 'serif'] as const) {
      const t = typeSystemFor(MINOR, { face })
      expect(FACES[face].family.length).toBeGreaterThan(0)
      expect(t.weight).toBeGreaterThanOrEqual(400)
      expect(t.scale.card).toBeGreaterThan(t.scale.super)
    }
  })

  test('grounds and ink pair from the palette at 4.5:1', () => {
    const real = {
      name: 'Minor Figures',
      palette: ['#6FBF3C', '#C7B6E8', '#E8432A', '#D7CBB5', '#1B1B1B'],
      tone: 'dry, warm, a bit odd',
    }
    const t = typeSystemFor(real)
    expect(t.grounds).toEqual(['#C7B6E8', '#D7CBB5'])
    expect(t.ground).toBe('#C7B6E8')
    expect(t.ink.dark).toBe('#1B1B1B')
    for (const g of t.grounds ?? []) {
      expect(contrastRatio(g, t.ink.dark)).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrastRatio(t.accent, t.ground)).toBeGreaterThanOrEqual(3)
  })

  test('a kit with one usable colour falls back to neutral paper', () => {
    const t = typeSystemFor({ ...MINOR, palette: ['#E8432A'] })
    expect(t.ground).toBe('#FFFFFF')
  })

  test('a recorded type class picks the face before tone', () => {
    const t = typeSystemFor({ ...MINOR, font: 'geometric sans-serif' })
    expect(t.face).toBe('grotesk')
  })
})
