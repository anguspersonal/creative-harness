export class HostBudget {
  private readonly used = new Map<string, number>()

  constructor(readonly max = 6) {}

  take(url: string): boolean {
    let host: string
    try {
      host = new URL(url).host
    } catch {
      return false
    }
    const n = this.used.get(host) ?? 0
    if (n >= this.max) return false
    this.used.set(host, n + 1)
    return true
  }
}

export const normalise = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, '')

export function aliases(
  name: string,
  url?: string,
  siteName?: string,
): string[] {
  const out = new Set<string>()
  const add = (value: string | undefined) => {
    const flat = normalise(value ?? '')
    if (flat.length >= 3) out.add(flat)
  }
  const tokens = name.split(/\s+/).filter(Boolean)
  add(tokens.slice(0, 2).join(' '))
  add(siteName)
  if (url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, '')
      add(host.split('.')[0])
    } catch {
      // An unparsable URL adds no alias.
    }
  }
  return [...out]
}

export function sameHost(a: string, b: string): boolean {
  try {
    const strip = (u: string) => new URL(u).hostname.replace(/^www\./, '')
    return strip(a) === strip(b)
  } catch {
    return false
  }
}
