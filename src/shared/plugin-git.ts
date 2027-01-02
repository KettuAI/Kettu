import { branchFormatProblem } from './branch-name'

/** A single plugin on a Git host. Empty ref and path select HEAD and the repository root. */
export interface GitPluginSource {
  kind: 'git'
  url: string
  ref: string
  path: string
}

const HOST = /^(?:[\w][\w.-]*|\[[a-f\d:]+\])$/i

function safeRemote(url: string): boolean {
  if (url.length > 2048 || /[\s\p{Cc}\\?#]/u.test(url)) return false
  const scp = /^[\w.][\w.-]*@(\[[a-f\d:]+\]|[^:]+):(.+)$/i.exec(url)
  if (scp) return HOST.test(scp[1]!) && URL.canParse(`ssh://${scp[1]}`) && !scp[2]!.startsWith('-')
  const parts = /^(https|ssh):\/\/([^/]+)\/(.+)$/.exec(url)
  if (!parts) return false
  // Check the literal authority Git receives, before URL decoding or normalization.
  const authority = parts[2]!.replace(/:\d+$/, '')
  const host = parts[1] === 'ssh' ? authority.replace(/^[\w.][\w.-]*@/, '') : authority
  return HOST.test(host) && URL.canParse(url)
}

/** Use the same allowlist at the form, RPC and persisted-record boundaries. */
export function gitPluginSource({
  url,
  ref = '',
  path = '',
}: {
  url?: unknown
  ref?: unknown
  path?: unknown
}): GitPluginSource | null {
  if (typeof url !== 'string' || !safeRemote(url)) return null
  if (typeof ref !== 'string' || ref.length > 255 || (ref && branchFormatProblem(ref))) return null
  if (typeof path !== 'string' || path.length > 1024 || /[<>:"|?*\\\p{Cc}]/u.test(path)) return null
  if (
    path &&
    path.split('/').some((part) => !part || /[. ]$/.test(part) || part.toLowerCase() === '.git')
  )
    return null
  return { kind: 'git', url, ref, path }
}

export function gitPluginKey({ url, ref, path }: GitPluginSource): string {
  return `git:${JSON.stringify([url, ref, path])}`
}

/** Commits elsewhere in a monorepo don't change the plugin's tree. */
export function sameGitTree(a: string | null, b: string | null): boolean {
  const tree = a?.split(':')[1]
  return !!tree && tree === b?.split(':')[1]
}

export function gitPluginLabel(
  { url, ref, path }: GitPluginSource,
  revision?: string | null,
): string {
  return [url, ref || 'HEAD', path, revision?.slice(0, 8)].filter(Boolean).join(' · ')
}
