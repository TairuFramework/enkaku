export type SenderURLAllowlist = Array<string | RegExp>

export function isAllowedSenderURL(url: string, allowlist: SenderURLAllowlist): boolean {
  for (const entry of allowlist) {
    if (typeof entry === 'string') {
      if (entry.endsWith('*')) {
        if (url.startsWith(entry.slice(0, -1))) {
          return true
        }
      } else if (url === entry) {
        return true
      }
    } else if (entry.test(url)) {
      return true
    }
  }
  return false
}
