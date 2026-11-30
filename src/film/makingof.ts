import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

export interface MakingOfInput {
  outDir: string
  repoRoot?: string
  runDir: string
  slug: string
}

export interface MakingOfResult {
  assets: string[]
  htmlPath: string
}

interface Decision {
  at: string
  decision: string
  detail: unknown
  image?: string
  reasons: string[]
  replacedBy?: string
  stage: string
  subject: string
}

type Rec = Record<string, unknown>

const ASSET_DIR = 'making-of'
const THUMB_WIDTH = 480
const FFMPEG_TIMEOUT_MS = 30_000
const FLOOR = new Set(['REFUSED', 'REJECTED', 'REROLL', 'RESHOOT', 'RESTAGE'])
const PASSED = new Set(['APPROVED', 'KEEP', 'SIGN-OFF'])
const VIDEO = new Set(['.mov', '.mp4', '.webm'])
const FONTS: [string, string, string][] = [
  ['barlow-condensed', 'Sheet Condensed', '700'],
  ['ibm-plex-mono', 'Sheet Mono', '400'],
  ['ibm-plex-mono', 'Sheet Mono', '600'],
  ['inter', 'Sheet Sans', '400'],
  ['inter', 'Sheet Sans', '600'],
]
const SOURCE: Record<string, string> = {
  commons: 'Wikimedia Commons',
  designed: 'a design made from the brief',
  none: 'nowhere: none found',
  search: 'a web search',
  'simple-icons': 'the Simple Icons set',
  site: "the brand's own site",
  'site-deep': "the brand's own site",
  typeset: 'the name set in type: no mark found',
}
const ROUTE: Record<string, string> = {
  REFUSED: 'refused outright',
  REJECTED: 'sent back',
  REROLL: 'rerolled',
  RESHOOT: 'reshot',
  RESTAGE: 'restaged',
}

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function strings(value: unknown): string[] {
  return list(value).map(str).filter((s) => s !== '')
}

function esc(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1)
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function parseDecisions(raw: unknown): Decision[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.filter(isRec).map((d) => {
    const out: Decision = {
      at: str(d.at),
      decision: str(d.decision).toUpperCase(),
      detail: d.detail,
      reasons: strings(d.reasons),
      stage: str(d.stage),
      subject: str(d.subject),
    }
    if (str(d.image)) out.image = str(d.image)
    if (str(d.replacedBy)) out.replacedBy = str(d.replacedBy)
    return out
  })
}

class Thumbs {
  readonly made: string[] = []
  private readonly outDir: string
  private readonly runDir: string

  constructor(runDir: string, outDir: string) {
    this.outDir = outDir
    this.runDir = runDir
  }

  href(rel: string | undefined, prefix = ''): string | undefined {
    if (!rel || /^https?:/.test(rel)) return undefined
    const source = resolve(this.runDir, rel)
    if (!existsSync(source)) return undefined
    const name = `${prefix}${rel.replace(/\.[^./]+$/, '')}`
      .replace(/^(\.\.[\\/])+/, '')
      .replace(/[\\/]+/g, '-')
      .replace(/[^\w.-]/g, '_')
    const file = `${name}.jpg`
    const target = join(this.outDir, ASSET_DIR, file)
    const seek = VIDEO.has(extname(rel).toLowerCase()) ? ['-ss', '0.5'] : []
    const run = Bun.spawnSync([
      'ffmpeg', '-v', 'error', '-y', ...seek, '-i', source,
      '-vf', `scale='min(${THUMB_WIDTH},iw)':-2`,
      '-frames:v', '1', '-q:v', '4', target,
    ], { timeout: FFMPEG_TIMEOUT_MS })
    if (run.exitCode !== 0 || !existsSync(target)) return undefined
    if (!this.made.includes(target)) this.made.push(target)
    return `${ASSET_DIR}/${encodeURIComponent(file)}`
  }
}

function img(href: string | undefined, alt: string, rel = ''): string {
  if (!href) {
    return `<div class="missing"><span>image not on file</span>`
      + `<span class="mono">${esc(rel)}</span></div>`
  }
  return `<img src="${href}" alt="${esc(alt)}" loading="lazy">`
}

function copyFonts(outDir: string): { css: string; files: string[] } {
  const root = resolve(import.meta.dir, '../../node_modules/@fontsource')
  const files: string[] = []
  const faces: string[] = []
  for (const [pkg, family, weight] of FONTS) {
    const file = `${pkg}-latin-${weight}-normal.woff2`
    const source = join(root, pkg, 'files', file)
    if (!existsSync(source)) continue
    const target = join(outDir, ASSET_DIR, file)
    copyFileSync(source, target)
    files.push(target)
    faces.push(
      `@font-face{font-family:"${family}";font-weight:${weight};`
        + `font-display:swap;src:url(${ASSET_DIR}/${file}) format("woff2")}`,
    )
  }
  return { css: faces.join('\n'), files }
}

function findKit(traces: Rec | undefined, runDir: string): Rec | undefined {
  for (const step of list(traces?.steps)) {
    if (isRec(step) && str(step.name) === 'brand-kit') {
      const outputs = step.outputs
      if (isRec(outputs) && isRec(outputs.kit)) return outputs.kit
    }
  }
  const local = readJson(join(runDir, 'kit.json'))
  return isRec(local) ? local : undefined
}

function seconds(traces: Rec | undefined): number | undefined {
  const start = Date.parse(str(traces?.started_at))
  const end = Date.parse(str(traces?.finished_at))
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined
  return Math.round((end - start) / 1000)
}

function usd(value: number | undefined): string {
  return value === undefined ? 'not recorded' : `$${value.toFixed(2)}`
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url.replace(/^https?:\/\//, '')
  }
}

function verdictOf(detail: unknown): Rec | undefined {
  return isRec(detail) && Array.isArray(detail.defects) ? detail : undefined
}

function refusalReason(d: Decision): string {
  const first = d.reasons[0]
  if (first) return lowerFirst(first)
  const defect = list(verdictOf(d.detail)?.defects).find(isRec)
  return defect ? lowerFirst(str(defect.what)) : 'no reason recorded'
}

function block(d: Decision, cls: string, inner: string, tag = 'div'): string {
  return `<${tag} class="${cls}" data-decision="${esc(d.decision)}" `
    + `data-subject="${esc(d.subject)}">${inner}</${tag}>`
}

function noteBlock(d: Decision, label: string): string {
  return block(d, 'note', `<span class="mono">${esc(label)}:</span> `
    + esc(d.reasons.join('; ')))
}

interface Ctx {
  decisions: Decision[] | undefined
  kit: Rec | undefined
  rendered: Set<Decision>
  runDir: string
  thumbs: Thumbs
  traces: Rec | undefined
}

function take(ctx: Ctx, pick: (d: Decision) => boolean): Decision[] {
  const found = (ctx.decisions ?? []).filter(
    (d) => !ctx.rendered.has(d) && pick(d),
  )
  for (const d of found) ctx.rendered.add(d)
  return found
}

function ticketOf(d: Decision): Rec {
  const detail = isRec(d.detail) ? d.detail : {}
  return isRec(detail.ticket) ? detail.ticket : {}
}

function roundOf(d: Decision): number {
  const detail = isRec(d.detail) ? d.detail : {}
  return num(detail.round) ?? 1
}

function isShotTicket(d: Decision): boolean {
  return d.stage === 'treatment' && typeof ticketOf(d).job === 'string'
}

function conceptOf(d: Decision): string {
  const parts = d.subject.split('/')
  return parts.length > 1 || /^c\d+$/.test(d.subject) ? parts[0] ?? '' : ''
}

function shotOf(d: Decision): string {
  return str(ticketOf(d).shotId) || d.subject.split('/').at(-1) || d.subject
}

function winnerOf(ctx: Ctx): string {
  const winner = isRec(ctx.traces?.winner) ? ctx.traces.winner : {}
  const id = str(winner.id)
  if (id) return id
  const first = (ctx.decisions ?? []).find(isShotTicket)
  return first ? conceptOf(first) : ''
}

function finalRounds(tickets: Decision[]): Decision[] {
  const last = new Map<string, Decision>()
  for (const d of tickets) {
    const seen = last.get(d.subject)
    if (!seen || roundOf(d) >= roundOf(seen)) last.set(d.subject, d)
  }
  return [...last.values()]
}

function isSkip(d: Decision): boolean {
  return d.decision.startsWith('SKIPPED') || d.decision === 'NO SOUND'
}

function waitOf(reasons: string[]): string | undefined {
  const ms = /over (\d+) ?ms/.exec(reasons.join(' '))?.[1]
  return ms ? `${Math.round(Number(ms) / 1000)} s` : undefined
}

function unchecked(ctx: Ctx): Decision[] {
  return (ctx.decisions ?? []).filter(
    (d) => d.stage === 'storyboard' && isSkip(d),
  )
}

function plural(n: number, one: string, many: string): [string, string] {
  return [String(n), n === 1 ? one : many]
}

function figures(ctx: Ctx): [string, string][] {
  const secs = seconds(ctx.traces)
  const out: [string, string][] = [
    [secs === undefined ? 'n/a' : `${secs}s`, 'brief to film'],
    [usd(num(ctx.traces?.spend_usd)), 'spent'],
  ]
  const all = ctx.decisions
  if (!all) return out
  const winner = winnerOf(ctx)
  const signed = finalRounds(all.filter(
    (d) => isShotTicket(d) && conceptOf(d) === winner,
  )).filter((d) => PASSED.has(d.decision)).length
  const refused = all.filter(
    (d) => d.stage === 'storyboard' && FLOOR.has(d.decision),
  ).length
  const skipped = unchecked(ctx).length
  const cut = all.filter(
    (d) => d.stage === 'script' && d.decision === 'CUT',
  ).length
  out.push(
    plural(signed, 'shot signed off', 'shots signed off'),
    skipped > 0
      ? plural(skipped, 'still unchecked', 'stills unchecked')
      : plural(refused, 'still refused', 'stills refused'),
    plural(cut, 'line cut', 'lines cut'),
  )
  return out
}

function header(ctx: Ctx, outDir: string, filmPath: string): string {
  const name = str(ctx.kit?.name) || 'Untitled film'
  const url = str(ctx.kit?.url)
  const treatment = isRec(ctx.traces?.treatment) ? ctx.traces.treatment : {}
  const endLine = str(treatment.endLine)
  const poster = ctx.thumbs.href(relative(ctx.runDir, filmPath), 'poster-')
  const film = existsSync(filmPath)
    ? `<div class="player"><video playsinline preload="metadata" `
      + `src="${encodeURI(relative(outDir, filmPath))}"`
      + `${poster ? ` poster="${poster}"` : ''} `
      + `aria-label="The finished film"></video>`
      + `<button class="play" type="button" `
      + `aria-label="Play the film with sound"></button></div>`
    : `<div class="missing film-missing"><span>film not on file</span></div>`
  const site = url
    ? `<a class="site" href="${esc(url)}">${esc(hostOf(url))}</a>`
    : ''
  const end = endLine
    ? `<p class="label">End line</p>
<p class="endline">&ldquo;${esc(endLine)}&rdquo;</p>`
    : ''
  const cells = figures(ctx)
    .map(([v, l]) => `<div${l.endsWith('unchecked') ? ' class="alarm"' : ''}>`
      + `<dd>${esc(v)}</dd><dt>${esc(l)}</dt></div>`)
    .join('')
  return `<header class="sheet">
<div class="strip"><span><span class="wide">Production paperwork
&middot; </span>the making of</span>
<span class="mono">Run ${esc(str(ctx.traces?.run_id) || 'unknown')}</span>
</div>
<div class="top">
<div class="film">${film}</div>
<div class="title">
<p class="label">Client</p>
<h1>${esc(name)}</h1>${site}
${end}
<dl class="figures">${cells}</dl>
${ctx.decisions ? '' : '<p class="none">no decisions recorded</p>'}
</div></div></header>`
}

function pair(ctx: Ctx, d: Decision): string {
  const reason = refusalReason(d)
  const what = d.stage === 'shoot' ? 'clip' : 'still'
  const before = ctx.thumbs.href(d.image)
  const after = ctx.thumbs.href(d.replacedBy)
  const cross = before
    ? '<svg class="cross" viewBox="0 0 100 100" preserveAspectRatio="none" '
      + 'aria-hidden="true"><path d="M7 9 Q50 52 93 91 M92 7 Q48 50 9 93"/>'
      + '</svg>'
    : ''
  const route = ROUTE[d.decision] ?? 'sent back'
  const shot = `<span class="shot mono">Shot ${esc(d.subject)} &middot; `
    + `${what} &middot; ${esc(route)}</span>`
  if (!before && what === 'clip') {
    return block(d, 'pair pair-short', `<figcaption>${shot}
<span class="reason">REFUSED: ${esc(reason)}</span>
<span class="mono gonefile">clip not on file: ${esc(d.image ?? '')}</span>`
      + '</figcaption>', 'figure')
  }
  const right = d.replacedBy
    ? `<div class="frame kept"><p class="tag">Replaced with</p>${img(after,
      `Replacement ${what} for shot ${d.subject}`, d.replacedBy)}</div>`
    : '<div class="frame"><p class="tag">Replaced with</p>'
      + '<div class="gone"><p class="cutnote">shot cut</p></div></div>'
  const stamp = before ? '<span class="stamp">Refused</span>' : ''
  return block(d, 'pair', `
<div class="frame refused"><p class="tag">Refused ${what}</p>
<div class="pic">${img(before,
    `Refused ${what} for shot ${d.subject}: ${reason}`, d.image)}
${cross}${faults(d.detail)}${stamp}</div></div>
${right}
<figcaption>${shot}
<span class="reason">REFUSED: ${esc(reason)}</span></figcaption>`, 'figure')
}

function faults(detail: unknown): string {
  const v = isRec(detail) ? detail : {}
  const size = isRec(v.frameSize) ? v.frameSize : {}
  const width = num(size.width)
  const height = num(size.height)
  if (!width || !height) return ''
  const pct = (n: number, of: number): string =>
    `${((n / of) * 100).toFixed(2)}%`
  return [v.box, ...list(v.boxes)].filter(isRec).map((b) => {
    const [x, y, w, h] = [num(b.x), num(b.y), num(b.w), num(b.h)]
    if (x === undefined || y === undefined) return ''
    if (w === undefined || h === undefined) return ''
    return `<span class="fault" style="left:${pct(x, width)};`
      + `top:${pct(y, height)};width:${pct(w, width)};`
      + `height:${pct(h, height)}"></span>`
  }).join('')
}

const STILL = /\.(jpe?g|png|webp)$/i

function stills(runDir: string, dir: string): string[] {
  const path = join(runDir, dir)
  if (!existsSync(path)) return []
  return readdirSync(path).filter((f) => STILL.test(f)).sort()
}

function contactSheet(ctx: Ctx): string {
  const tiles: string[] = []
  for (const dir of ['frames', 'rejects']) {
    for (const file of stills(ctx.runDir, dir)) {
      const href = ctx.thumbs.href(`${dir}/${file}`)
      if (!href) continue
      const stem = file.replace(STILL, '')
      const state = dir === 'rejects' ? 'refused' : 'used'
      tiles.push(`<figure class="tile${dir === 'rejects' ? ' refused' : ''}">`
        + `<img src="${href}" alt="Still ${esc(stem)}, ${state}" `
        + `loading="lazy"><figcaption class="mono">${esc(stem)} &middot; `
        + `${state}</figcaption></figure>`)
    }
  }
  const caption = '<p class="sheetcap">Contact sheet: every still the run '
    + 'produced</p>'
  if (tiles.length > 0) {
    const cols = Math.min(6, tiles.length)
    return `<div class="contact">${caption}`
      + `<div class="tiles" style="--cols:${cols}">`
      + `${tiles.join('')}</div></div>`
  }
  const sheet = ctx.thumbs.href('contact.png')
    ?? ctx.thumbs.href('contact.jpg')
  return sheet
    ? `<div class="contact">${caption}<img src="${sheet}" alt="Contact `
      + `sheet of every storyboard still"></div>`
    : ''
}

function floor(ctx: Ctx): string {
  const items = take(
    ctx,
    (d) => FLOOR.has(d.decision)
      && (d.stage === 'storyboard' || d.stage === 'shoot'),
  )
  const skipped = take(ctx, (d) => d.stage === 'storyboard' && isSkip(d))
  const sheet = contactSheet(ctx)
  const pairs = items.length > 0
    ? `<div class="pairs">${items.map((d) => pair(ctx, d)).join('\n')}</div>`
    : ''
  let empty = ''
  if (!ctx.decisions) empty = '<p class="none">no decisions recorded</p>'
  else if (items.length === 0 && skipped.length === 0) {
    empty = '<p class="none">Nothing refused on this film.</p>'
  }
  return `<section id="floor"><h2>The cutting-room floor</h2>
<p class="lede">Every frame the reviewer refused, the reason, and what `
    + `took its place.</p>${uncheckedNote(skipped)}${pairs}${empty}${sheet}`
    + '</section>'
}

function uncheckedNote(skipped: Decision[]): string {
  if (skipped.length === 0) return ''
  const wait = waitOf(skipped.flatMap((d) => d.reasons))
  const [n, noun] = plural(skipped.length, 'still', 'stills')
  const why = wait
    ? `the reviewer did not answer within ${wait}`
    : 'the reviewer did not answer in time'
  const rows = skipped.map((d) => block(d, 'skipped',
    `<span class="mono">Still ${esc(d.subject)}</span> passed unchecked`,
    'li'))
  return `<div class="unchecked"><p class="alarmline">${n} ${noun} went `
    + `unchecked: ${why}.</p><ul>${rows.join('')}</ul></div>`
}

function delivered(verdict: Decision | undefined): Map<string, boolean> {
  const map = new Map<string, boolean>()
  for (const item of list(verdictOf(verdict?.detail)?.delivered)) {
    if (isRec(item)) map.set(str(item.item), item.seen === true)
  }
  return map
}

function mustShow(items: string[], seen: Map<string, boolean>): string {
  const rows = items.map((item) => {
    const state = seen.get(item)
    const [cls, mark, word] = state === undefined
      ? ['unknown', '&ndash;', 'not checked']
      : state ? ['yes', '&#x2713;', 'seen'] : ['no', '&#x2717;', 'not seen']
    return `<li class="${cls}"><span class="tick">${mark}</span>`
      + `<span>${esc(item)} <em>${word}</em></span></li>`
  })
  return `<ul class="must">${rows.join('')}</ul>`
}

function slip(ctx: Ctx, d: Decision, recheck: Decision | undefined): string {
  const t = ticketOf(d)
  const shot = shotOf(d)
  const checks = recheck === undefined && conceptOf(d) !== winnerOf(ctx)
    ? []
    : take(ctx, (v) => v.subject === shot && PASSED.has(v.decision)
      && (v.stage === 'storyboard' || v.stage === 'shoot'))
  const must = strings(t.mustShow)
  const because = strings(t.because)
    .map((b) => `<li>${esc(b)}</li>`)
    .join('')
  const verdicts = checks
    .map((v) => {
      const label = `${v.stage} ${v.decision.toLowerCase()}`
      return block(v, 'check', `<span class="mono">${esc(label)}:</span> `
        + esc(v.reasons.join('; ')))
    })
    .join('')
  const decision = d.decision.toLowerCase()
  const note = str(t.note)
  const rewrite = d.decision === 'REWRITE'
  const noteRow = note
    ? `<dt>${rewrite ? 'Rewritten' : 'Note'}</dt><dd>${rewrite
      ? "Rewritten on the producer's note: " : ''}${esc(note)}</dd>`
    : ''
  let closing = ''
  if (d.decision === 'CUT') {
    closing = `<p class="closing"><span class="mono">Cut at sign-off:</span> `
      + `${esc(d.reasons[0] ?? 'no reason recorded')}</p>`
  } else if (rewrite && recheck) {
    closing = '<p class="closing"><span class="mono">Unsigned:</span> '
      + 'Re-check did not answer in time; went ahead unsigned.</p>'
  }
  const round = roundOf(d)
  const cls = `slip${d.decision === 'CUT' ? ' slip-cut' : ''}`
  return block(d, cls, `
<div class="sliphead"><span>Shot ${esc(shot)}</span>
<span class="verdict v-${esc(decision)}">${esc(decision)}</span></div>
<p class="round mono">Round ${round}</p>
<dl>
<dt>Job</dt><dd>${esc(str(t.job))}</dd>
<dt>Needed because</dt><dd><ol>${because}</ol></dd>
<dt>Real life?</dt><dd>${esc(str(t.realLife))}</dd>
<dt>Lost if cut</dt><dd>${esc(str(t.ifCut))}</dd>
${noteRow}
${must.length > 0
    ? `<dt>Must show</dt><dd>${mustShow(must, delivered(checks.at(-1)))}</dd>`
    : ''}
</dl>${verdicts}${closing}`)
}

function conceptNote(d: Decision): string {
  if (d.decision === 'SKIPPED') {
    const wait = waitOf(d.reasons)
    return block(d, 'note', '<span class="mono">Re-check:</span> did not '
      + `answer${wait ? ` within ${wait}` : ' in time'}; went ahead unsigned.`)
  }
  const label = d.decision === 'REWRITE'
    ? "Producer's note to the writer"
    : `Treatment ${d.decision.toLowerCase()}`
  const text = d.reasons.join(' ').replace(/^\s*-\s*/gm, '')
  return block(d, 'note', `<span class="mono">${esc(label)}:</span> `
    + esc(text))
}

function concept(ctx: Ctx, id: string): string {
  const tickets = take(ctx, (d) => isShotTicket(d) && conceptOf(d) === id)
  const finals = finalRounds(tickets)
  const notes = take(ctx, (d) => d.stage === 'treatment' && d.subject === id)
  const recheck = notes.find((d) => d.decision === 'SKIPPED')
  const earlier = tickets.filter((d) => !finals.includes(d))
    .map((d) => noteBlock(d, `Shot ${shotOf(d)}, round ${roundOf(d)}: `
      + d.decision.toLowerCase()))
  const slips = finals.map((d) => slip(ctx, d, recheck))
  return `<div class="slips">${slips.join('\n')}</div>`
    + `${earlier.join('')}${notes.map(conceptNote).join('')}`
}

function finalistTitle(ctx: Ctx, id: string): string {
  const found = list(ctx.traces?.finalists).filter(isRec)
    .find((f) => str(f.id) === id)
  const title = str(found?.title)
  return title ? `${esc(title)} (${esc(id)})` : esc(id)
}

function signOff(ctx: Ctx): string {
  const winner = winnerOf(ctx)
  const won = concept(ctx, winner)
  const losers = [...new Set((ctx.decisions ?? [])
    .filter((d) => !ctx.rendered.has(d) && conceptOf(d) !== ''
      && conceptOf(d) !== winner
      && (isShotTicket(d) || d.stage === 'treatment'
        || d.stage === 'script'))
    .map(conceptOf))]
  const lost = losers.map((id) => {
    const lines = take(ctx, (d) => d.stage === 'script'
      && conceptOf(d) === id).map(lineRow)
    const script = lines.length > 0
      ? `<div class="lines">${lines.join('')}</div>`
      : ''
    return `<details class="lost"><summary>The treatment that lost `
      + `(${esc(id)})</summary>${concept(ctx, id)}${script}</details>`
  })
  const film = take(ctx, (d) => d.stage === 'treatment')
    .map((d) => noteBlock(d, `Treatment ${d.decision.toLowerCase()}`))
  if (won === '<div class="slips"></div>' && lost.length === 0
    && film.length === 0) return ''
  return `<section id="signoff"><h2>The sign-off</h2>
<p class="lede">One slip per shot of the winning treatment, `
    + `${finalistTitle(ctx, winner)}. A shot earns its place or is cut.</p>
${won}${film.join('')}${lost.join('')}</section>`
}

function refLabel(t: Rec, d: Decision): string {
  if (str(t.kind) === 'end') return 'End line'
  return str(t.ref) || d.subject
}

function lineRow(d: Decision): string {
  const t = ticketOf(d)
  const text = str(t.text)
  const cut = d.decision === 'CUT'
  const words = cut ? `<s>${esc(text)}</s>` : esc(text)
  const note = str(t.note)
  const reasons = strings(t.reasons)
  const why = (reasons.length > 0 ? reasons : d.reasons).join('; ')
  const skip = isSkip(d) && !text
  const cls = `line${cut ? ' line-cut' : ''}${skip ? ' line-skip' : ''}`
  const adds = str(t.adds)
  return block(d, cls, `
<span class="ref mono">${esc(refLabel(t, d))}</span>
<span class="words">${text ? words : '<em>no words</em>'}`
    + `${note ? `<small>${esc(note)}</small>` : ''}</span>
<span class="adds">${adds ? esc(adds) : '<em>not stated</em>'}</span>
<span class="call"><b>${esc(d.decision.toLowerCase())}</b> ${esc(why)}`
    + '</span>')
}

function script(ctx: Ctx): string {
  const lines = take(ctx, (d) => d.stage === 'script')
  if (lines.length === 0) return ''
  return `<section id="script"><h2>The script edit</h2>
<p class="lede">Each spoken line has to add something the picture does `
    + `not.</p>
<div class="lines"><div class="line head"><span>Ref</span><span>Line</span>`
    + `<span>Adds</span><span>Decision</span></div>
${lines.map(lineRow).join('\n')}</div></section>`
}

const MARKS: [string, string][] = [
  ['who', 'Who'],
  ['want', 'Want'],
  ['turn', 'Turn'],
  ['payoff', 'Pay-off'],
  ['brand', 'Brand'],
]
const AT: Record<string, string> = {
  final: 'At the final cut',
  storyboard: 'At the storyboard',
  treatment: 'At the treatment',
}

function storyAt(d: Decision): string {
  const detail = isRec(d.detail) ? d.detail : {}
  return AT[str(detail.at) || d.stage] ?? `At ${d.stage}`
}

function storyLine(d: Decision): string {
  const [n, noun] = plural(d.reasons.length, 'gap', 'gaps')
  return block(d, 'storyline', `<span class="mono">${esc(storyAt(d))}:</span>`
    + ` ${esc(d.decision)}, ${n} ${noun}`, 'li')
}

function storyFull(d: Decision): string {
  const detail = isRec(d.detail) ? d.detail : {}
  const spine = isRec(detail.spine) ? detail.spine : {}
  const read = isRec(detail.read) ? detail.read : {}
  const score = isRec(detail.score) ? detail.score : {}
  const planned = str(spine.logline)
  const seen = str(read.retell)
  if (!planned && !seen) {
    return block(d, 'storynote', `<span class="mono">${esc(storyAt(d))}:`
      + `</span> ${esc(d.decision.toLowerCase())}. `
      + esc(d.reasons.join('; ') || 'no reason recorded'))
  }
  const marks = MARKS.map(([key, label]) => {
    const value = str(score[key]) || 'not recorded'
    const bad = value === 'missing' || value === 'wrong'
    return `<li class="${bad ? 'bad' : 'ok'}"><span class="mono">`
      + `${label}</span><b>${esc(value)}</b></li>`
  }).join('')
  const gaps = d.reasons.map((r) => `<li>${esc(r)}</li>`).join('')
  const confusions = strings(read.confusions)
  const lost = confusions.length > 0
    ? `<p class="confused"><span class="mono">Could not explain:</span> `
      + `${esc(confusions.join('; '))}</p>`
    : ''
  return block(d, 'storycard', `
<p class="mono storyat">${esc(storyAt(d))} &middot; `
    + `${esc(d.decision.toLowerCase())}</p>
<div class="twin">
<div><p class="label">What we planned</p>
<p class="tell">${planned ? esc(planned) : '<em>no logline recorded</em>'}`
    + `</p></div>
<div><p class="label">What a stranger saw</p>
<p class="tell">${seen ? esc(seen) : '<em>no retelling recorded</em>'}</p>`
    + `</div></div>
<ul class="marks">${marks}</ul>
${gaps ? `<ul class="gaps">${gaps}</ul>` : ''}${lost}`)
}

function story(ctx: Ctx): string {
  const winner = winnerOf(ctx)
  if (!winner) return ''
  const records = take(ctx, (d) => d.subject === `${winner}/story`)
  const last = records.at(-1)
  if (!last) return ''
  const earlier = records.slice(0, -1).map(storyLine).join('')
  return `<section id="story"><h2>The story</h2>
<p class="lede">The plan beside what a reader got from the pictures alone.`
    + `</p>${storyFull(last)}`
    + `${earlier ? `<ul class="storylines">${earlier}</ul>` : ''}</section>`
}

const DROPPED: Record<string, string> = {
  'final film': 'Final check',
  'shoot clips': 'Clip checks',
  'sound music': 'Music',
  'titles supers': 'Supers',
  'titles titles': 'End titles',
}

function plainReason(text: string): string {
  return text
    .replace(/-(\d+)s left/, 'out of time, $1 s over')
    .replace(/share is (\d+)s/, 'its share was $1 s')
    .replace(/(-?\d+)s left/, '$1 s left')
    .replace(/needs (\d+)s/, 'needed $1 s')
}

function dropped(ctx: Ctx): string {
  const rows = take(ctx, isSkip).map((d) => {
    const name = DROPPED[`${d.stage} ${d.subject}`]
      ?? (d.stage === 'titles' ? 'Title cards' : `${d.stage} ${d.subject}`)
    return block(d, 'drop', `<span class="what">${esc(name)}</span>`
      + `<span class="why">${esc(d.reasons.map(plainReason).join('; ')
        || 'no reason recorded')}</span>`)
  })
  if (rows.length === 0) return ''
  return `<section id="dropped"><h2>What this run dropped</h2>
<p class="lede">What did not get done, and why.</p>
<div class="drops">${rows.join('')}</div></section>`
}

function productRef(kit: Rec | undefined, runDir: string): string | undefined {
  const local = strings(kit?.productRefs).find(
    (r) => !/^https?:/.test(r) && existsSync(resolve(runDir, r)),
  )
  if (local) return local
  const dir = join(runDir, 'brand')
  if (!existsSync(dir)) return undefined
  const file = readdirSync(dir).find((f) => f.startsWith('product.'))
  return file ? `brand/${file}` : undefined
}

function logoRef(kit: Rec | undefined, runDir: string): string | undefined {
  const logo = isRec(kit?.logo) ? kit.logo : {}
  const path = str(logo.path)
  if (path) return relative(runDir, resolve(runDir, path))
  return existsSync(join(runDir, 'brand', 'logo.png'))
    ? 'brand/logo.png'
    : undefined
}

function brand(ctx: Ctx): string {
  const kit = ctx.kit
  const calls = take(ctx, (d) => d.stage === 'brand')
  if (!kit && calls.length === 0) return ''
  const name = str(kit?.name) || 'Brand'
  const logo = isRec(kit?.logo) ? kit.logo : {}
  const logoHref = ctx.thumbs.href(logoRef(kit, ctx.runDir))
  const mark = logoHref
    ? `<img src="${logoHref}" alt="${esc(name)} logo">`
    : `<span class="typeset">${esc(name)}</span>`
  const palette = strings(kit?.palette)
    .filter((h) => /^#[0-9a-f]{3,8}$/i.test(h))
    .map((h) => `<div class="swatch"><i style="background:${h}"></i>`
      + `<span class="mono">${esc(h.toUpperCase())}</span></div>`)
  const product = productRef(kit, ctx.runDir)
  const photo = img(ctx.thumbs.href(product), `${name} product photo`,
    product ?? 'product photo')
  const sources = list(kit?.sources).filter(isRec).map((s) =>
    `<li><span class="mono">${esc(hostOf(str(s.url)))}</span> `
      + `${esc(str(s.why))}</li>`)
  const rows = calls.map((d) =>
    noteBlock(d, `${d.subject} ${d.decision.toLowerCase()}`))
  const from = (value: unknown): string =>
    esc(SOURCE[str(value)] ?? (str(value) || 'not recorded'))
  return `<section id="brand"><h2>The brand kit</h2>
<p class="lede">Sourced from the brand, never invented.</p>
<div class="kit">
<figure class="card"><div class="logo">${mark}</div>
<figcaption>Mark &middot; from ${from(logo.source)}</figcaption></figure>
<figure class="card"><div class="swatches">${palette.join('')}</div>
<figcaption>Palette &middot; from the site</figcaption></figure>
<figure class="card"><div class="product">${photo}</div>
<figcaption>Product photo &middot; from ${from(kit?.productSource)}`
    + `</figcaption></figure>
</div>
${sources.length > 0 ? `<ul class="sources">${sources.join('')}</ul>` : ''}
${rows.join('')}</section>`
}

function oneDecimal(value: number | undefined): string {
  return value === undefined ? '-' : value.toFixed(1)
}

function stageCost(value: number | undefined): string {
  if (value === undefined) return '-'
  return value === 0 ? 'no paid call' : esc(usd(value))
}

function receipt(ctx: Ctx): string {
  const traces = ctx.traces
  const secs = isRec(traces?.stage_seconds) ? traces.stage_seconds : {}
  const cost = isRec(traces?.stage_usd) ? traces.stage_usd : {}
  const costed = Object.keys(secs).some((s) => num(cost[s]) !== undefined)
  const rows = Object.keys(secs).map((s) => {
    const c = costed ? `<td>${stageCost(num(cost[s]))}</td>` : ''
    return `<tr><th scope="row">${esc(s.replaceAll('-', ' '))}</th>`
      + `<td>${oneDecimal(num(secs[s]))}</td>${c}</tr>`
  })
  const total = seconds(traces)
  const spend = esc(usd(num(traces?.spend_usd)))
  const head = costed ? '<th scope="col">Cost</th>' : ''
  const foot = costed
    ? `<tr><th scope="row">Brief to film</th><td>${oneDecimal(total)}</td>`
      + `<td>${spend}</td></tr>`
    : `<tr><th scope="row">Brief to film</th><td>${oneDecimal(total)}</td>`
      + `</tr><tr class="spend"><th scope="row">Total spend</th>`
      + `<td>${spend}</td></tr>`
  const table = rows.length > 0
    ? `<table><thead><tr><th scope="col">Stage</th>`
      + `<th scope="col">Seconds</th>${head}</tr></thead>
<tbody>${rows.join('')}</tbody><tfoot>${foot}</tfoot></table>`
    : '<p class="none">no timings recorded</p>'
  const rest = take(ctx, (d) => d.stage !== 'brand').map((d) =>
    noteBlock(d, `${d.stage} · ${d.subject} · ${d.decision.toLowerCase()}`))
  const other = rest.length > 0
    ? `<h3>Other calls</h3><div class="calls">${rest.join('')}</div>`
    : ''
  return `<section id="receipt"><h2>The receipt</h2>${table}${other}</section>`
}

export function buildMakingOf(input: MakingOfInput): MakingOfResult {
  const runDir = resolve(input.runDir)
  const outDir = resolve(input.outDir)
  const repoRoot = resolve(input.repoRoot ?? join(runDir, '..', '..', '..'))
  const filmDir = join(repoRoot, 'outputs', input.slug)
  mkdirSync(join(outDir, ASSET_DIR), { recursive: true })
  const tracesRaw = readJson(join(filmDir, 'traces.json'))
  const traces = isRec(tracesRaw) ? tracesRaw : undefined
  const ctx: Ctx = {
    decisions: parseDecisions(readJson(join(filmDir, 'decisions.json'))),
    kit: findKit(traces, runDir),
    rendered: new Set(),
    runDir,
    thumbs: new Thumbs(runDir, outDir),
    traces,
  }
  const fonts = copyFonts(outDir)
  const body = [
    header(ctx, outDir, join(filmDir, 'final.mp4')),
    story(ctx),
    floor(ctx),
    signOff(ctx),
    script(ctx),
    dropped(ctx),
    receipt(ctx),
    brand(ctx),
  ].join('\n')
  const title = `${str(ctx.kit?.name) || input.slug}: the making of`
  const htmlPath = join(outDir, 'making-of.html')
  writeFileSync(htmlPath, page(title, fonts.css, body))
  return { assets: [...ctx.thumbs.made, ...fonts.files], htmlPath }
}

function page(title: string, fontCss: string, body: string): string {
  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
${fontCss}
${CSS}
</style></head><body><main>
${body}
</main>
<script>
${PLAY_SCRIPT}
</script></body></html>
`
}

const PLAY_SCRIPT = `for (const button of document.querySelectorAll(
  'button.play')) {
  button.addEventListener('click', () => {
    const video = button.previousElementSibling
    video.controls = true
    video.muted = false
    video.play()
    button.hidden = true
  })
}`

const CSS = `
:root{--paper:#eef0ec;--card:#fbfbf8;--ink:#15171b;--soft:#464b53;
--red:#c1271a;--line:#c4c8c1;
--cond:"Sheet Condensed","Arial Narrow",sans-serif;
--sans:"Sheet Sans",system-ui,-apple-system,"Segoe UI",sans-serif;
--mono:"Sheet Mono",ui-monospace,"SF Mono",Menlo,monospace}
*{box-sizing:border-box}
html{background:var(--paper)}
body{margin:0;background:var(--paper);color:var(--ink);
font:400 19px/1.45 var(--sans);-webkit-text-size-adjust:100%}
main{max-width:1360px;margin:0 auto;padding:24px 40px 64px}
.mono{font-family:var(--mono)}
h1,h2,h3,.stamp,.verdict,.cutnote,.typeset,.reason,.sliphead,
.call b{font-family:var(--cond);font-weight:700;
text-transform:uppercase}
h2{font-size:60px;line-height:1;margin:0 0 6px;
border-top:4px solid var(--ink);padding-top:14px}
h3{font-size:30px;margin:32px 0 8px}
section{margin-top:64px}
#floor{margin-top:40px}
.lede{margin:0 0 28px;color:var(--soft);font-size:21px}
.none{font-family:var(--mono);font-size:20px;
border:2px dashed var(--soft);padding:12px 18px;display:inline-block}
.strip{display:flex;justify-content:space-between;gap:16px;
font-family:var(--mono);font-size:16px;text-transform:uppercase;
letter-spacing:.08em;border-bottom:2px solid var(--ink);padding-bottom:8px}
.top{display:grid;grid-template-columns:220px 1fr;gap:48px;
margin-top:20px;align-items:start}
.film video,.film-missing{width:100%;aspect-ratio:9/16;display:block;
background:var(--ink);border:2px solid var(--ink)}
.film-missing{background:var(--card)}
.label{font-family:var(--mono);font-size:16px;text-transform:uppercase;
letter-spacing:.08em;color:var(--soft);margin:0 0 4px}
h1{font-size:104px;line-height:.88;margin:0}
.site{display:inline-block;margin:8px 0 18px;color:var(--ink);
font-family:var(--mono);font-size:19px}
.endline{font-size:30px;line-height:1.15;margin:0 0 22px;font-weight:600}
.figures{display:grid;grid-template-columns:repeat(5,1fr);margin:0;
border:2px solid var(--ink);background:var(--card)}
.figures div{padding:12px 16px;border-left:2px solid var(--ink)}
.figures div:first-child{border-left:0}
.figures dt{font-family:var(--mono);font-size:15px;line-height:1.25;
text-transform:uppercase;letter-spacing:.04em;color:var(--soft)}
.figures dd{margin:0 0 4px;font-size:52px;line-height:1;
font-family:var(--cond);font-weight:700}
.pairs{display:grid;grid-template-columns:repeat(2,max-content);
justify-content:space-between;gap:48px 40px}
.pair{margin:0;display:grid;grid-template-columns:repeat(2,300px);
gap:12px;align-content:start}
.fault{position:absolute;border:2px solid var(--red);
box-shadow:0 0 0 1px rgba(251,251,248,.85)}
.frame{position:relative;margin:0}
.frame img,.missing{width:100%;aspect-ratio:9/16;object-fit:cover;
display:block;border:2px solid var(--ink);background:var(--card)}
.missing{display:flex;flex-direction:column;justify-content:center;
gap:8px;padding:16px;font-size:18px;overflow-wrap:anywhere}
.pic{position:relative}
.cross{position:absolute;inset:0;width:100%;height:100%}
.cross path{stroke:var(--red);stroke-width:3px;fill:none;
stroke-linecap:round;opacity:.35;vector-effect:non-scaling-stroke}
.stamp{position:absolute;left:12px;top:12px;width:45%;text-align:center;
transform:rotate(-5deg);transform-origin:left top;color:var(--red);
border:3px solid var(--red);padding:3px 0 1px;font-size:30px;
line-height:1;background:var(--card)}
.tag{margin:0 0 6px;font-family:var(--mono);font-size:15px;
color:var(--soft);
text-transform:uppercase;letter-spacing:.06em}
.gone{display:flex;align-items:center;justify-content:center;
aspect-ratio:9/16;border:2px dashed var(--soft)}
.cutnote{font-size:36px;margin:0;color:var(--soft)}
.pair figcaption{grid-column:1/-1;display:flex;flex-direction:column;
gap:4px}
.shot{font-size:16px;text-transform:uppercase;letter-spacing:.06em;
color:var(--soft)}
.reason{font-size:26px;line-height:1.1;color:var(--red)}
.contact{margin:56px 0 0}
.sheetcap{font-family:var(--mono);font-size:16px;margin:0 0 10px;
text-transform:uppercase;letter-spacing:.06em}
.contact>img{max-width:100%;border:2px solid var(--ink);display:block}
.tiles{display:grid;
grid-template-columns:repeat(var(--cols,6),minmax(0,1fr));gap:16px 24px}
.figures .alarm dd,.figures .alarm dt{color:var(--red)}
.unchecked{border:2px solid var(--red);background:var(--card);
padding:14px 20px;margin:0 0 32px}
.alarmline{font-family:var(--cond);font-weight:700;text-transform:uppercase;
color:var(--red);font-size:34px;line-height:1.05;margin:0 0 8px}
.unchecked ul{list-style:none;margin:0;padding:0;display:flex;
flex-wrap:wrap;gap:4px 28px}
.unchecked .mono{font-size:16px;text-transform:uppercase;margin-right:6px}
.pair-short{grid-template-columns:1fr;border:2px dashed var(--soft);
padding:12px 16px;align-self:start}
.pair-short figcaption{grid-column:auto}
.gonefile{font-size:16px;color:var(--soft);overflow-wrap:anywhere}
.round{margin:-6px 0 10px;font-size:15px;text-transform:uppercase;
letter-spacing:.06em;color:var(--soft)}
.v-rewrite{color:var(--soft)}
.lost{margin-top:36px;border-top:2px solid var(--ink);padding-top:12px}
.lost summary{font-family:var(--cond);font-weight:700;font-size:30px;
text-transform:uppercase;cursor:pointer}
.lost .slips{margin-top:20px}
#story{margin-top:40px}
.storycard{background:var(--card);border:2px solid var(--ink);
padding:18px 24px 22px}
.storyat{margin:0 0 12px;font-size:15px;text-transform:uppercase;
letter-spacing:.06em;color:var(--soft)}
.twin{display:grid;grid-template-columns:1fr 1fr;gap:40px}
.twin>div+div{border-left:2px solid var(--line);padding-left:40px}
.tell{font-size:30px;line-height:1.25;font-weight:600;margin:0}
.marks{list-style:none;margin:22px 0 0;padding:14px 0 0;display:flex;
flex-wrap:wrap;gap:12px 32px;border-top:1px solid var(--line)}
.marks li{display:flex;gap:10px;align-items:baseline}
.marks .mono{font-size:15px;text-transform:uppercase;letter-spacing:.06em;
color:var(--soft)}
.marks b{font-family:var(--cond);font-size:26px;text-transform:uppercase}
.marks .bad b{color:var(--red)}
.gaps{color:var(--red);margin:16px 0 0;padding-left:22px}
.confused{margin:10px 0 0}
.confused .mono,.storylines .mono{font-size:15px;text-transform:uppercase;
letter-spacing:.04em}
.storylines{list-style:none;padding:0;margin:14px 0 0}
.drops{border-top:2px solid var(--ink);max-width:980px}
.drop{display:grid;grid-template-columns:220px 1fr;gap:24px;
padding:12px 0;border-bottom:1px solid var(--line)}
.drop .what{font-family:var(--cond);font-weight:700;font-size:26px;
text-transform:uppercase;line-height:1.1}
.drop .why{font-family:var(--mono);font-size:18px}
.tile{margin:0}
.tile img{width:100%;aspect-ratio:9/16;object-fit:cover;display:block;
border:2px solid var(--ink)}
.tile.refused img{border-color:var(--red)}
.tile figcaption{font-size:15px;margin-top:4px}
.tile.refused figcaption{color:var(--red)}
.slips{display:grid;grid-template-columns:repeat(2,1fr);gap:28px;
align-items:start}
.closing{margin:14px 0 0;padding-top:10px;border-top:1px solid var(--line)}
.closing .mono{font-size:15px;text-transform:uppercase;letter-spacing:.04em;
color:var(--red)}
.line.line-skip{display:none}
.player{position:relative}
.play{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);
width:96px;height:96px;background:var(--card);border:3px solid var(--ink);
cursor:pointer;padding:0}
.play::after{content:"";position:absolute;left:34px;top:24px;
border-style:solid;border-width:24px 0 24px 36px;
border-color:transparent transparent transparent var(--ink)}
.play:focus-visible{outline:3px solid var(--red);outline-offset:3px}
.slip{background:var(--card);border:2px solid var(--ink);
padding:0 22px 18px}
.slip-cut{background:transparent;border-style:dashed}
.sliphead{display:flex;justify-content:space-between;align-items:center;
border-bottom:2px solid var(--ink);margin:0 -22px 14px;padding:10px 22px;
font-size:36px}
.verdict{border:3px solid currentColor;padding:2px 12px 0;font-size:28px;
transform:rotate(-4deg)}
.v-cut{color:var(--red)}
.slip dl{margin:0;display:grid;grid-template-columns:160px 1fr;
gap:10px 16px}
.slip dt{font-family:var(--mono);font-size:15px;text-transform:uppercase;
letter-spacing:.04em;color:var(--soft);padding-top:3px}
.slip dd{margin:0}
.slip ol{margin:0;padding-left:22px}
.must{list-style:none;margin:0;padding:0}
.must li{display:flex;gap:10px;align-items:baseline}
.must em{font-style:normal;font-family:var(--mono);font-size:15px;
color:var(--soft)}
.tick{font-weight:700;width:18px;flex:none}
.must .no .tick,.must .no em{color:var(--red)}
.check{margin-top:14px;padding-top:10px;border-top:1px solid var(--line);
font-size:18px}
.note{margin-top:14px;font-size:19px}
.check .mono,.note .mono{font-size:15px;text-transform:uppercase;
letter-spacing:.04em}
.lines{border-top:2px solid var(--ink)}
.line{display:grid;grid-template-columns:150px 1.5fr 1fr 1.3fr;gap:24px;
padding:14px 0;border-bottom:1px solid var(--line);align-items:baseline}
.line.head{font-family:var(--mono);font-size:15px;text-transform:uppercase;
letter-spacing:.06em;color:var(--soft);border-bottom:2px solid var(--ink)}
.words{font-size:23px;font-weight:600}
.words small{display:block;font-size:17px;font-weight:400;
color:var(--soft)}
.words s{text-decoration-color:var(--red);text-decoration-thickness:3px}
.line-cut .call b{color:var(--red)}
.call b{font-size:26px;margin-right:6px}
.kit{display:grid;grid-template-columns:repeat(3,1fr);gap:28px}
.card{margin:0;background:var(--card);border:2px solid var(--ink);
padding:18px;display:flex;flex-direction:column;
justify-content:space-between;gap:14px}
.card figcaption{font-family:var(--mono);font-size:16px;
border-top:1px solid var(--line);padding-top:10px}
.logo{min-height:200px;display:flex;align-items:center;
justify-content:center}
.logo img{max-width:100%;max-height:180px}
.typeset{font-size:64px;line-height:.92;text-align:center}
.swatches{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.swatch i{display:block;height:72px;border:2px solid var(--ink)}
.swatch span{font-size:15px}
.product{display:flex;justify-content:center}
.product img{max-height:360px;width:auto;max-width:100%}
.product .missing{max-height:360px;width:200px}
.sources{padding-left:22px;margin-top:24px}
table{border-collapse:collapse;width:100%;max-width:760px;
background:var(--card);border:2px solid var(--ink);font-size:20px}
th,td{text-align:left;padding:10px 16px;border-bottom:1px solid var(--line)}
td{font-family:var(--mono);text-align:right;white-space:nowrap}
thead th{font-family:var(--mono);font-size:15px;text-transform:uppercase;
letter-spacing:.06em;border-bottom:2px solid var(--ink)}
thead th+th{text-align:right}
tbody th{font-weight:400}
tbody th::first-letter{text-transform:uppercase}
tfoot th,tfoot td{border-top:2px solid var(--ink);font-weight:600}
@media (max-width:1340px){
.pairs{grid-template-columns:max-content}
}
@media (max-width:1100px){
.slips{grid-template-columns:1fr}
.figures{grid-template-columns:repeat(3,1fr)}
.figures div{border-left:0;border-top:2px solid var(--ink);
border-right:2px solid var(--ink);margin:-2px -2px 0 0}}
@media (max-width:760px){
main{padding:16px 16px 48px}
.pairs{grid-template-columns:minmax(0,1fr)}
.pair{grid-template-columns:repeat(2,minmax(0,1fr))}
.tiles{grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.figures div:last-child:nth-child(odd){grid-column:1/-1}
.top{grid-template-columns:1fr;gap:24px}
.film{max-width:260px}
h1{font-size:68px}
h2{font-size:44px}
.endline{font-size:26px}
.figures{grid-template-columns:1fr 1fr}
.figures dd{font-size:42px}
.stamp{font-size:18px;border-width:2px;left:6px;top:6px}
.reason{font-size:28px}
.cutnote{font-size:32px}
.kit{grid-template-columns:1fr}
.slip dl{grid-template-columns:1fr;gap:2px}
.slip dd{margin-bottom:10px}
.sliphead{font-size:30px}
.line{grid-template-columns:1fr;gap:4px}
.drop{grid-template-columns:1fr;gap:2px}
.twin{grid-template-columns:1fr;gap:18px}
.twin>div+div{border-left:0;padding-left:0;border-top:2px solid var(--line);
padding-top:14px}
.tell{font-size:24px}
.alarmline{font-size:26px}
.line.head{display:none}
.strip{flex-direction:column;gap:2px}}
@media (max-width:600px){.wide{display:none}
table{font-size:17px}th,td{padding:8px 10px}}
`
