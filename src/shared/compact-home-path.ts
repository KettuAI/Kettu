const DRIVE = /^[A-Za-z]:[\\/]/
const UNC = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/

export function compactHomePath(raw: string, root: string): string {
  const drive = DRIVE.test(root)
  const unc = UNC.test(root)
  if (drive && !DRIVE.test(raw)) return raw
  if (unc && !UNC.test(raw)) return raw
  if (!drive && !unc && (!root.startsWith('/') || root.startsWith('//'))) return raw

  // A slash-only //server/share can also be a case-sensitive POSIX path.
  const windows = drive || (unc && (root.includes('\\') || raw.includes('\\')))
  const path = windows ? raw.replace(/\\/g, '/') : raw
  if (path.split('/').includes('..')) return raw
  const prefix = (windows ? root.replace(/\\/g, '/') : root).replace(/\/+$/, '')
  if (!prefix) return raw
  const target = path.replace(/\/+$/, '')
  const key = windows ? target.toLowerCase() : target
  const base = windows ? prefix.toLowerCase() : prefix
  if (key === base) return '~'
  if (!key.startsWith(base + '/')) return raw
  return '~/' + target.slice(prefix.length).replace(/^\/+/, '')
}
