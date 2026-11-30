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

import { FFMPEG, probe, runCmd, tail } from '../src/film/probe.ts'
import { makeVersus, versusLayout } from '../src/film/versus.ts'

setDefaultTimeout(30_000)

let dir: string
let redPortrait: string
let tonePortrait: string
let blueLandscape: string
let toneLandscape: string

async function ff(...args: string[]): Promise<void> {
  const r = await runCmd(
    [FFMPEG, '-y', '-hide_banner', '-loglevel', 'error', ...args],
    60_000,
  )
  if (r.code !== 0) throw new Error(`ffmpeg failed:\n${tail(r.stderr)}`)
}

async function rawBytes(args: string[]): Promise<Uint8Array> {
  const proc = Bun.spawn(
    [FFMPEG, '-v', 'error', ...args, '-f', 'rawvideo', '-'],
    { stderr: 'pipe', stdin: 'ignore', stdout: 'pipe' },
  )
  const bytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
  await proc.exited
  return bytes
}

async function pixel(
  path: string,
  at: number,
  x: number,
  y: number,
): Promise<[number, number, number]> {
  const bytes = await rawBytes([
    ...['-ss', String(at), '-i', path, '-frames:v', '1'],
    ...['-vf', `crop=2:2:${x}:${y}`, '-pix_fmt', 'rgb24'],
  ])
  if (bytes.length < 3) throw new Error('no pixel read')
  return [bytes[0] ?? -1, bytes[1] ?? -1, bytes[2] ?? -1]
}

async function brightest(
  path: string,
  at: number,
  box: { h: number; w: number; x: number; y: number },
): Promise<number> {
  const bytes = await rawBytes([
    ...['-ss', String(at), '-i', path, '-frames:v', '1'],
    ...['-vf', `crop=${box.w}:${box.h}:${box.x}:${box.y}`],
    ...['-pix_fmt', 'gray'],
  ])
  return bytes.reduce((m, v) => Math.max(m, v), 0)
}

async function audioPeak(path: string): Promise<number> {
  const proc = Bun.spawn(
    [FFMPEG, '-v', 'error', '-i', path, '-vn', '-f', 's16le', '-'],
    { stderr: 'pipe', stdin: 'ignore', stdout: 'pipe' },
  )
  const pcm = new Int16Array(await new Response(proc.stdout).arrayBuffer())
  await proc.exited
  return pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'versus-'))
  redPortrait = join(dir, 'red-portrait.mp4')
  tonePortrait = join(dir, 'tone-portrait.mp4')
  blueLandscape = join(dir, 'blue-landscape.mp4')
  toneLandscape = join(dir, 'tone-landscape.mp4')
  const enc = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast']
  await ff(
    ...['-f', 'lavfi', '-i', 'color=c=red:s=360x640:r=24:d=1.5'],
    ...enc,
    redPortrait,
  )
  await ff(
    ...['-f', 'lavfi', '-i', 'color=c=green:s=360x640:r=24:d=3'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3'],
    ...enc,
    ...['-c:a', 'aac', tonePortrait],
  )
  await ff(
    ...['-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=25:d=3'],
    ...enc,
    blueLandscape,
  )
  await ff(
    ...['-f', 'lavfi', '-i', 'color=c=0x808080:s=640x360:r=25:d=3'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3'],
    ...enc,
    ...['-c:a', 'aac', toneLandscape],
  )
})

afterAll(async () => {
  await rm(dir, { force: true, recursive: true })
})

describe('versusLayout', () => {
  test('keeps each aspect ratio and centres in its half', () => {
    const l = versusLayout(
      { height: 1920, width: 1080 },
      { height: 360, width: 640 },
    )
    expect(l.left.w / l.left.h).toBeCloseTo(1080 / 1920, 1)
    expect(l.right.w / l.right.h).toBeCloseTo(640 / 360, 1)
    expect(l.left.x + l.left.w / 2).toBeCloseTo(480, -1)
    expect(l.right.x + l.right.w / 2).toBeCloseTo(1440, -1)
    expect(l.left.w % 2).toBe(0)
    expect(l.right.h % 2).toBe(0)
  })
})

describe('makeVersus', () => {
  test('joins a short silent clip and a longer toned one', async () => {
    const out = join(dir, 'a.mp4')
    await makeVersus({
      left: redPortrait,
      leftLabel: 'One prompt, one model',
      out,
      right: tonePortrait,
      rightLabel: 'Directed, checked, cut',
    })
    const p = await probe(out)
    expect([p.width, p.height]).toEqual([1920, 1080])
    expect(p.fps).toBe(30)
    expect(p.pixFmt).toBe('yuv420p')
    expect(p.durationS).toBeGreaterThan(2.9)
    expect(p.durationS).toBeLessThan(3.1)
    expect(p.hasAudio).toBe(true)
    expect(await audioPeak(out)).toBeGreaterThan(1000)
  })

  test('the shorter clip holds its last frame, not black', async () => {
    const out = join(dir, 'a.mp4')
    const [r, g, b] = await pixel(out, 2.8, 480, 498)
    expect(r).toBeGreaterThan(200)
    expect(g).toBeLessThan(60)
    expect(b).toBeLessThan(60)
    const right = await pixel(out, 2.8, 1440, 498)
    expect(right[1]).toBeGreaterThan(100)
    expect(right[0]).toBeLessThan(60)
  })

  test('puts the near-black ground around the pictures', async () => {
    const out = join(dir, 'a.mp4')
    const [r, g, b] = await pixel(out, 1, 10, 10)
    expect(r).toBeLessThan(30)
    expect(g).toBeLessThan(30)
    expect(b).toBeLessThan(30)
  })

  test('a silent right clip gives a silent track', async () => {
    const out = join(dir, 'c.mp4')
    await makeVersus({
      left: tonePortrait,
      out,
      right: blueLandscape,
    })
    const p = await probe(out)
    expect(p.hasAudio).toBe(true)
    expect(await audioPeak(out)).toBeLessThan(50)
  })

  test('takes the longer length when the right clip is shorter', async () => {
    const out = join(dir, 'd.mp4')
    await makeVersus({ left: toneLandscape, out, right: redPortrait })
    const p = await probe(out)
    expect(Math.abs(p.durationS - 3)).toBeLessThan(0.1)
    const [r] = await pixel(out, 2.8, 1440, 498)
    expect(r).toBeGreaterThan(200)
  })

  test('labels sit clear of the picture and are not black', async () => {
    const out = join(dir, 'a.mp4')
    const l = versusLayout(
      { height: 640, width: 360 },
      { height: 640, width: 360 },
    )
    const below = l.left.y + l.left.h
    const box = { h: 1080 - below - 8, w: 800, x: 80, y: below + 4 }
    expect(box.h).toBeGreaterThan(40)
    expect(await brightest(out, 1, box)).toBeGreaterThan(200)
    const rightBox = { ...box, x: 1040 }
    expect(await brightest(out, 1, rightBox)).toBeGreaterThan(200)
  })

  test('creates the output directory', async () => {
    const out = join(dir, 'deep', 'er', 'e.mp4')
    await makeVersus({ left: redPortrait, out, right: tonePortrait })
    expect((await probe(out)).width).toBe(1920)
  })
})
