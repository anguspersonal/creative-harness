import { afterAll, describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { buildMakingOf } from '../src/film/makingof.ts'

const FIXTURE = resolve(import.meta.dir, 'fixtures/makingof/repo')
const REAL = resolve(import.meta.dir, 'fixtures/makingof/real')
const SLUG = 'test-film'
const scratch: string[] = []

function freshRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'makingof-'))
  scratch.push(dir)
  cpSync(FIXTURE, dir, { recursive: true })
  return dir
}

function build(repo: string) {
  return buildMakingOf({
    outDir: join(repo, 'outputs', SLUG),
    repoRoot: repo,
    runDir: join(repo, 'runs', 'test-run'),
    slug: SLUG,
  })
}

function localRefs(html: string): string[] {
  const refs = [...html.matchAll(/(?:src|href|poster)="([^"]+)"/g)]
    .map((m) => m[1] ?? '')
    .concat(
      [...html.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1] ?? ''),
    )
  return refs.filter((r) => r !== '' && !/^(https?:|#|data:)/.test(r))
}

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { force: true, recursive: true })
})

describe('buildMakingOf', () => {
  describe('WITH the full fixture', () => {
    const repo = freshRepo()
    const result = build(repo)
    const html = readFileSync(result.htmlPath, 'utf8')
    const decisions: unknown[] = JSON.parse(
      readFileSync(join(repo, 'outputs', SLUG, 'decisions.json'), 'utf8'),
    )

    test('writes making-of.html beside the film', () => {
      expect(result.htmlPath).toBe(
        join(repo, 'outputs', SLUG, 'making-of.html'),
      )
      expect(html).toContain('<video')
      expect(html).toContain('src="final.mp4"')
    })

    test('renders one block per decision', () => {
      const blocks = html.match(/data-decision="/g) ?? []
      expect(blocks.length).toBe(decisions.length)
    })

    test('puts a refused still beside its replacement', () => {
      const pair = html.match(
        /<figure class="pair"[^>]*data-subject="s1"[\s\S]*?<\/figure>/,
      )?.[0]
      expect(pair).toBeDefined()
      expect(pair).toContain('rejects-s1-1.jpg')
      expect(pair).toContain('frames-s1.jpg')
      expect(pair).toContain('left hand has six fingers')
    })

    test('says shot cut when nothing replaced a refused still', () => {
      const pair = html.match(
        /<figure class="pair"[^>]*data-subject="s2"[\s\S]*?<\/figure>/,
      )?.[0]
      expect(pair).toContain('shot cut')
    })

    test('outlines the fault box only where the verdict gives one', () => {
      const s1 = html.match(
        /<figure class="pair"[^>]*data-subject="s1"[\s\S]*?<\/figure>/,
      )?.[0]
      const s2 = html.match(
        /<figure class="pair"[^>]*data-subject="s2"[\s\S]*?<\/figure>/,
      )?.[0]
      expect(s1).toContain('class="fault"')
      expect(s1).toContain('left:52.22%')
      expect(s1).toContain('class="stamp"')
      expect(s2).not.toContain('class="fault"')
    })

    test('prints stage seconds to one decimal and names free stages', () => {
      const receipt = html.slice(html.indexOf('id="receipt"'))
      expect(receipt).toContain('<td>1.0</td>')
      expect(receipt).toContain('no paid call')
      expect(receipt).not.toContain('$0.00')
    })

    test('lays every still on the contact sheet as a tile', () => {
      const tiles = html.match(/class="tile[ "]/g) ?? []
      expect(tiles.length).toBe(6)
    })

    test('closes a cut slip with its sign-off reason', () => {
      expect(html).toContain('Cut at sign-off')
      expect(html).toContain('A pigeon on a cafe table adds nothing')
    })

    test('hides a skipped line with no words', () => {
      expect(html).toMatch(/class="line line-skip"[^>]*data-decision="SKIPPED"/)
    })

    test('shows the film with no native controls until played', () => {
      const video = html.match(/<video[^>]*>/)?.[0] ?? ''
      expect(video).not.toContain('controls')
      expect(html).toContain('class="play"')
    })

    test('strikes through a cut line with its reason', () => {
      expect(html).toMatch(/<s>Smooth, creamy and made from oats\.<\/s>/)
      expect(html).toContain('Repeats what the pour already shows')
    })

    test('gives a missing clip a one-line slip, not a blank card', () => {
      expect(html).not.toContain('clips-s3-1.jpg')
      expect(html).toMatch(/class="pair pair-short"[^>]*data-subject="s3"/)
      expect(html).toContain('clip not on file: clips/s3-1.mp4')
    })

    test('cuts a poster frame for a refused clip on disk', () => {
      expect(html).toContain('making-of/clips-s4-1.jpg')
    })

    test('reads the shot ticket from detail.ticket', () => {
      expect(html).toContain('Show the carton doing its job')
      expect(html).toContain(
        "Rewritten on the producer's note: Was a second pour; now the sip",
      )
      expect(html).toContain('Re-check did not answer in time; went ahead '
        + 'unsigned.')
    })

    test('folds the losing treatment into one closed details', () => {
      const lost = html.match(/<details class="lost">[\s\S]*?<\/details>/)
      expect(lost?.[0]).toContain('The treatment that lost (c2)')
      expect(lost?.[0]).toContain('Hold on to it.')
      expect(html).not.toMatch(/<details[^>]* open/)
    })

    test('labels an end line and states its adds', () => {
      expect(html).toContain('<span class="ref mono">End line</span>')
      expect(html).toContain('<span class="ref mono">L1</span>')
    })

    test('lists what the run dropped', () => {
      const drops = html.slice(html.indexOf('id="dropped"'))
      expect(drops).toContain('Supers')
      expect(drops).toContain('out of time, 78 s over')
    })

    test('sets the plan beside what a stranger saw', () => {
      const story = html.slice(html.indexOf('id="story"'),
        html.indexOf('id="floor"'))
      expect(story).toContain('A mechanic on a night shift wants one good')
      expect(story).toContain('A woman in overalls pours milk into a mug')
      expect(story).toContain('<li class="bad"><span class="mono">Want')
      expect(story).toContain('<li class="ok"><span class="mono">Who')
      expect(story).toContain('Nothing changes between the pour and the sip.')
      expect(story).toContain('Could not explain:')
    })

    test('links no remote URL except the brand site', () => {
      const urls = html.match(/https?:\/\/[^\s"'<)]+/g) ?? []
      expect(urls.length).toBe(1)
      expect(urls[0]).toMatch(/^https:\/\/minorfigures\.com\/?$/)
    })

    test('every local path in the page exists on disk', () => {
      const base = dirname(result.htmlPath)
      const refs = localRefs(html)
      expect(refs.length).toBeGreaterThan(5)
      for (const ref of refs) {
        expect(existsSync(resolve(base, decodeURI(ref)))).toBe(true)
      }
    })

    test('makes thumbnails no wider than 480 px', () => {
      expect(result.assets.length).toBeGreaterThan(5)
      for (const asset of result.assets) expect(existsSync(asset)).toBe(true)
      const probe = Bun.spawnSync([
        'ffprobe', '-v', 'error', '-show_entries', 'stream=width',
        '-of', 'csv=p=0', join(dirname(result.htmlPath),
          'making-of', 'rejects-s1-1.jpg'),
      ])
      expect(Number(probe.stdout.toString().trim())).toBeLessThanOrEqual(480)
    })
  })

  describe('WITH an earlier story record', () => {
    const repo = freshRepo()
    const path = join(repo, 'outputs', SLUG, 'decisions.json')
    const all: unknown[] = JSON.parse(readFileSync(path, 'utf8'))
    all.unshift({
      at: '2026-11-28T12:22:10Z', decision: 'REWRITE',
      reasons: ['One', 'Two', 'Three'], stage: 'treatment',
      subject: 'c1/story',
    })
    writeFileSync(path, JSON.stringify(all))
    const html = readFileSync(build(repo).htmlPath, 'utf8')

    test('shows the earlier record as one line', () => {
      expect(html).toContain('At the treatment:</span> REWRITE, 3 gaps')
    })
  })

  describe('WITH the real 1320 run', () => {
    const repo = mkdtempSync(join(tmpdir(), 'makingof-real-'))
    scratch.push(repo)
    cpSync(REAL, repo, { recursive: true })
    const html = readFileSync(buildMakingOf({
      outDir: join(repo, 'out'),
      repoRoot: repo,
      runDir: join(repo, 'runs', '1320-ky9s'),
      slug: '03-minor-figures',
    }).htmlPath, 'utf8')

    test('never claims nothing was refused when checks were skipped', () => {
      expect(html).not.toContain('Nothing refused')
      expect(html).toContain('4 stills went unchecked: the reviewer did not '
        + 'answer within 45 s.')
      expect(html).toMatch(/class="alarm"><dd>4<\/dd><dt>stills unchecked/)
    })

    test('counts only the winner approved slips', () => {
      expect(html).toContain('<dd>2</dd><dt>shots signed off')
    })

    test('shows the winner as slips and the loser closed', () => {
      const won = html.slice(html.indexOf('id="signoff"'),
        html.indexOf('<details'))
      expect(won.match(/class="slip[ "]/g)?.length).toBe(4)
      expect(won).toContain('Re-check did not answer in time')
      expect(html).toContain('The treatment that lost (c3)')
      expect(html).not.toContain('TREATMENT APPROVED')
    })

    test('reads script rows from the ticket', () => {
      const script = html.slice(html.indexOf('id="script"'))
      expect(script).toContain('End line')
      expect(script).toContain('Steadier than you.')
      expect(script).toContain('a joke')
      expect(script).not.toContain('mono">c2/end/end')
    })

    test('lists every skipped stage in what the run dropped', () => {
      const drops = html.slice(html.indexOf('id="dropped"'),
        html.indexOf('id="receipt"'))
      for (const name of ['Supers', 'End titles', 'Music', 'Final check',
        'Clip checks', 'Title cards']) expect(drops).toContain(name)
    })

    test('fills the row with four tiles', () => {
      expect(html).toContain('style="--cols:4"')
    })

    test('drops the cost column when no stage has a cost', () => {
      const receipt = html.slice(html.indexOf('id="receipt"'))
      expect(receipt).not.toContain('>Cost<')
      expect(receipt).toContain('Total spend')
      expect(receipt).toContain('$1.11')
    })

    test('leaves the story out when the run recorded none', () => {
      expect(html).not.toContain('id="story"')
    })

    test('leaves nothing for other calls', () => {
      expect(html).not.toContain('Other calls')
    })
  })

  describe('WITHOUT decisions.json', () => {
    const repo = freshRepo()
    rmSync(join(repo, 'outputs', SLUG, 'decisions.json'))
    const html = readFileSync(build(repo).htmlPath, 'utf8')

    test('still shows the film, the storyboard and the receipt', () => {
      expect(html).toContain('<video')
      expect(html).toContain('no decisions recorded')
      expect(html).toContain('class="contact"')
      expect(html).toContain('id="receipt"')
    })
  })

  describe('WITHOUT traces or film', () => {
    const repo = freshRepo()
    rmSync(join(repo, 'outputs', SLUG), { force: true, recursive: true })
    const html = readFileSync(build(repo).htmlPath, 'utf8')

    test('builds with captions in place of the missing parts', () => {
      expect(html).toContain('film not on file')
      expect(html).toContain('no timings recorded')
    })
  })
})
