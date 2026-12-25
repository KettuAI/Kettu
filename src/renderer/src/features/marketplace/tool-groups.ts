// A server's tools by what they are about, worked out from their names, so a server with dozens of
// them shows a few switches instead of a long list: list_issues, get_issue and create_issue are
// the ones about issues.

export interface ToolGroup<T> {
  /** The word the tools share, one of it and in lower case; null for those that share none. */
  about: string | null
  tools: T[]
}

/** From this many tools on, they show by group. */
export const GROUP_FROM = 9

const MAX_GROUPS = 8

/** What a tool does, as opposed to what it does it to. */
const DOES = new Set(
  (
    'add append apply archive assign batch bulk call cancel check clear click close compare copy ' +
    'count create deploy delete describe disable download drag drop duplicate edit enable ' +
    'evaluate execute export fetch fill filter find fork generate get handle hover import insert ' +
    'inspect install invoke is link list load lookup make manage merge move navigate new open ' +
    'patch pause perform post press preview publish pull push put query read rebase reject remove ' +
    'rename reopen replace reply request reset resize resolve restart restore resume retrieve ' +
    'revert review run save search select send set show start stop submit subscribe summarize ' +
    'switch sync take transition trigger type unarchive undo unlink unsubscribe update upgrade ' +
    'upload upsert validate verify view wait watch write'
  ).split(' '),
)

const JOINS = new Set([
  'a',
  'all',
  'and',
  'by',
  'for',
  'from',
  'in',
  'my',
  'of',
  'on',
  'the',
  'to',
  'with',
])

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function singular(word: string): string {
  if (word.length < 4 || /(ss|us|is)$/.test(word)) return word
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (/(ches|shes|xes|sses)$/.test(word)) return word.slice(0, -2)
  return word.endsWith('s') ? word.slice(0, -1) : word
}

/** The groups of tools that share a word, the largest first, then the rest; one group for a few. */
export function groupTools<T extends { name: string }>(tools: readonly T[]): ToolGroup<T>[] {
  if (tools.length < GROUP_FROM) return [{ about: null, tools: [...tools] }]
  const named = tools.map((tool) => words(tool.name))
  // A word nearly every tool has is the server's own name.
  const often = new Map<string, number>()
  for (const list of named) {
    for (const word of new Set(list)) often.set(word, (often.get(word) ?? 0) + 1)
  }
  const own = (word: string) => (often.get(word) ?? 0) > tools.length * 0.8
  const subjects = named.map((list) => {
    const left = list.filter((word) => !own(word) && !DOES.has(word) && !JOINS.has(word))
    return left[0] ? singular(left[0]) : null
  })
  const byWord = new Map<string, T[]>()
  tools.forEach((tool, index) => {
    const word = subjects[index]
    if (word) byWord.set(word, [...(byWord.get(word) ?? []), tool])
  })
  const groups = [...byWord]
    .filter(([, list]) => list.length > 1)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, MAX_GROUPS)
    .map(([word, list]) => ({ about: word, tools: list }))
  const placed = new Set(groups.flatMap((group) => group.tools))
  const rest = tools.filter((tool) => !placed.has(tool))
  if (groups.length < 2) return [{ about: null, tools: [...tools] }]
  return rest.length > 0 ? [...groups, { about: null, tools: rest }] : groups
}
