// The user's answers about what a folder's own files make an agent run: its hooks and settings, and
// its MCP servers. They were given for the old folder's files, so a project that moves takes only
// the refusals along, and whatever was allowed is asked about again in the new folder.

import { moveKey, type PathMove } from './rule'

type Json = Record<string, unknown>
type Merge = (moved: Json, own: Json) => Json | null

const isJson = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const jsonOf = (value: unknown): Json => (isJson(value) ? value : {})

const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

/** The digests that were refused; the new folder's own answer to one wins. */
const refused = (moved: unknown, own: unknown): Json => ({
  ...Object.fromEntries(Object.entries(jsonOf(moved)).filter(([, allowed]) => allowed === false)),
  ...jsonOf(own),
})

/** Names in `use` and `skip`, as older versions kept them. */
function namedAnswers(moved: Json, own: Json): { use: string[]; skip: string[] } {
  const use = names(own.use)
  const skip = names(moved.skip).filter((name) => !use.includes(name))
  return { use, skip: [...new Set([...names(own.skip), ...skip])] }
}

const servers: Merge = (moved, own) => {
  const next: Json = { ...own }
  for (const key of ['servers', 'earlier']) {
    const kept = refused(moved[key], own[key])
    if (Object.keys(kept).length > 0) next[key] = kept
  }
  const named = namedAnswers(jsonOf(moved.named), jsonOf(own.named))
  if (named.use.length + named.skip.length > 0) next.named = named
  // The first version of the file had the names in the folder's record itself.
  const first = namedAnswers(moved, own)
  if (first.use.length + first.skip.length > 0) Object.assign(next, first)
  if (Object.keys(next).length === 0) return null
  return 'servers' in moved || 'servers' in own ? { servers: {}, ...next } : next
}

const hooks: Merge = (moved, own) => {
  // The first version of the file had Claude Code's answer in place of one for each harness.
  if (typeof moved.decision === 'string' || typeof own.decision === 'string') {
    if (typeof own.decision === 'string') return own
    return moved.decision === 'skip' ? moved : null
  }
  const kept = Object.entries(moved).filter(([, answer]) => jsonOf(answer).decision === 'skip')
  const next = { ...Object.fromEntries(kept), ...own }
  return Object.keys(next).length > 0 ? next : null
}

const MERGES: Record<string, Merge> = {
  'project-mcp.json': servers,
  'project-hooks.json': hooks,
}

export const holdsAnswers = (name: string): boolean => Object.hasOwn(MERGES, name)

/** The file `name` after the move; the same object when no answer in it was for a folder that moves. */
export function movedAnswers(name: string, value: unknown, move: PathMove): unknown {
  const merge = MERGES[name]
  if (!merge || !isJson(value) || !isJson(value.folders)) return value
  const folders = new Map<string, unknown>()
  const moved: [string, Json][] = []
  for (const [folder, answers] of Object.entries(value.folders)) {
    const to = moveKey(folder, move)
    if (to === null) folders.set(folder, answers)
    else moved.push([to, jsonOf(answers)])
  }
  if (moved.length === 0) return value
  for (const [folder, answers] of moved) {
    const next = merge(answers, jsonOf(folders.get(folder)))
    if (next) folders.set(folder, next)
  }
  return { ...value, folders: Object.fromEntries(folders) }
}
