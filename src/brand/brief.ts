export type Brief = {
  name: string
  url?: string
  description: string
  raw: string
  transcript?: string[]
}

const URL_LINE = /^\s*url\s*:\s*(\S+)\s*$/i
const HEADING = /^#+\s+(.+?)\s*$/
const BARE_URL = /^https?:\/\/\S+$/i
const ANY_URL = /https?:\/\/[^\s<>"'()[\]]+/i
// Punctuation that ends a sentence or closes a bracket around a URL, and is
// not part of the URL itself.
const TRAILING = /[.,;:!?)\]}>]+$/

const LABEL =
  '(?:transcript|script|voice[- ]?over|vo|v\\.o\\.|narration|copy|lines)'
const LABEL_HEADING = new RegExp(`^#{1,6}\\s+${LABEL}\\s*:?\\s*$`, 'i')
const LABEL_BOLD = new RegExp(
  `^(?:\\*\\*|__)\\s*${LABEL}\\s*:?\\s*(?:\\*\\*|__)\\s*:?$`,
  'i',
)
const LABEL_BOLD_WORDS = new RegExp(
  `^(?:\\*\\*|__)\\s*${LABEL}\\s*(?::\\s*(?:\\*\\*|__)|(?:\\*\\*|__)\\s*:)` +
    '\\s*(\\S.*)$',
  'i',
)
const LABEL_INLINE =new RegExp(`^${LABEL}\\s*:\\s*(.*)$`, 'i')

const STAMP = '\\d{1,2}:\\d{2}(?::\\d{2})?'
const PEELS = [
  /^>\s*/,
  /^(?:[-*•]|\d+[.)])(?:\s+|$)/,
  new RegExp(
    `^[\\[(]${STAMP}(?:\\s*[-–—]\\s*${STAMP})?[\\])]\\s*[-–—:]?\\s*`,
  ),
  new RegExp(
    `^${STAMP}(?:\\s*[-–—]\\s*${STAMP}\\s*[-–—:]?|\\s*[-–—:])\\s*`,
  ),
]
const SPEAKER =
  /^(?:V\.O\.|VO|\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*){0,2})\s*:\s*/u
const DIRECTION = /\s*(?:\[[^\]]*\]|\([^)]*\))/g
const RULE = /^([-*_])(?:\s*\1){2,}$/
const BOUNDARY = /[.!?…]+["”’')]*\s+(?=[\p{Lu}"“‘'])/gu
const ABBREVIATIONS = new Set([
  'dr',
  'e.g',
  'i.e',
  'mr',
  'mrs',
  'ms',
  'prof',
  'st',
  'vs',
])

function peel(line: string): string {
  let current = line.trim()
  for (;;) {
    const next = PEELS.reduce((s, re) => s.replace(re, ''), current).trim()
    if (next === current) return current
    current = next
  }
}

function stripEmphasis(line: string): string {
  return line
    .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1')
}

function unquote(line: string): string {
  const first = line[0]
  const last = line.at(-1)
  if (line.length < 2 || !first || !last) return line
  if (!'"“‘\''.includes(first) || !'"”’\''.includes(last)) return line
  const inner = line.slice(1, -1)
  if (/["“”]/.test(inner)) return line
  if (/(?:^|\s)['‘]|['’](?:\s|$)/.test(inner)) return line
  return inner.trim()
}

function sentences(line: string): string[] {
  const out: string[] = []
  let start = 0
  for (const match of line.matchAll(BOUNDARY)) {
    const stop = match.index + match[0].trimEnd().length
    if (/^\.(?![.!?…])/.test(match[0])) {
      const word = line.slice(0, match.index).match(/([\p{L}.]+)$/u)?.[1]
      if (word && ABBREVIATIONS.has(word.toLowerCase())) continue
    }
    out.push(line.slice(start, stop))
    start = match.index + match[0].length
  }
  out.push(line.slice(start))
  return out
}

function cleanLine(raw: string): string[] {
  let line = peel(stripEmphasis(raw.trim()))
  line = peel(line.replace(DIRECTION, ''))
  line = peel(line.replace(SPEAKER, ''))
  if (!line || RULE.test(line)) return []
  const bare = unquote(line)
  const pieces = sentences(bare)
  const strip = bare === line && pieces.length > 1
  return pieces
    .map((piece) => (strip ? unquote(piece.trim()) : piece.trim()))
    .filter(Boolean)
}

export function splitTranscript(text: string): string[] {
  return text.split(/\r?\n/).flatMap(cleanLine)
}

export function withTranscript(brief: Brief, text: string): Brief {
  const { transcript: _dropped, ...rest } = brief
  const lines = splitTranscript(text)
  return lines.length ? { ...rest, transcript: lines } : rest
}

function normaliseUrl(found: string): string | undefined {
  const value = found.replace(TRAILING, '')
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `https://${value}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (!url.hostname.includes('.') && url.hostname !== 'localhost') {
      return undefined
    }
    return url.href
  } catch {
    return undefined
  }
}

function hostName(url: string): string {
  return new URL(url).hostname.replace(/^www\./, '')
}

export function parseBrief(text: string): Brief {
  const raw = text.trim()
  let url: string | undefined
  let name: string | undefined
  const rest: string[] = []
  const spoken: string[] = []
  let inTranscript = false

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) {
      if (inTranscript) spoken.push('')
      continue
    }
    const urlLine = trimmed.match(URL_LINE)
    if (urlLine) {
      url ??= normaliseUrl(urlLine[1]!)
      inTranscript = false
      continue
    }
    const isHeading = HEADING.test(trimmed)
    if (
      (name !== undefined || !isHeading) &&
      (LABEL_HEADING.test(trimmed) || LABEL_BOLD.test(trimmed))
    ) {
      inTranscript = true
      continue
    }
    const boldWords = trimmed.match(LABEL_BOLD_WORDS)
    if (boldWords) {
      inTranscript = true
      spoken.push(boldWords[1]!)
      continue
    }
    if (isHeading) inTranscript = false
    if (inTranscript) {
      spoken.push(trimmed)
      continue
    }
    const inline = name === undefined ? null : trimmed.match(LABEL_INLINE)
    if (inline) {
      inTranscript = true
      spoken.push(inline[1]!)
      continue
    }
    if (BARE_URL.test(trimmed) && url === undefined && !name && !rest.length) {
      url = normaliseUrl(trimmed)
      continue
    }
    const heading = trimmed.match(HEADING)
    if (heading && name === undefined) {
      name = heading[1]!
      continue
    }
    if (name === undefined) {
      name = trimmed
      continue
    }
    rest.push(trimmed)
  }

  // No "URL:" line and no leading link: a link anywhere in the text will do.
  if (!url) {
    const any = raw.match(ANY_URL)
    if (any) url = normaliseUrl(any[0])
  }

  name ??= url ? hostName(url) : ''
  const description = rest.join(' ').replace(/\s+/g, ' ').trim() || name
  const brief: Brief = { name, description: raw ? description : '', raw }
  if (url) brief.url = url
  const transcript = splitTranscript(spoken.join('\n'))
  if (transcript.length) brief.transcript = transcript
  return brief
}
