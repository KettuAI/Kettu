import { parseAgyInlineWarning, type ThreadEntry } from '@shared/thread'
import type { Item } from './thread-items'

export type RailTone = 'blue' | 'error' | 'git' | 'neutral'
export type RailFollowRank = 1 | 2 | 3

export interface RailTransition {
  /** Item just transitioned live from unchained (no dot) onto the rail. */
  promote: boolean
  /** Newly mounted downstream chained item waiting for an upstream promoted dot & line to connect. */
  follow: RailFollowRank | null
}

export interface ItemRailMeta {
  chain: boolean
  headTone: RailTone
  tailTone: RailTone
  prevTone: RailTone | null
  nextTone: RailTone | null
  interim: boolean
  gitEvent: boolean
  permission: boolean
  /** Mid-turn event or artifact card linked with a solid neutral dot on the 8 px rail. */
  card: boolean
  /** Tail tone taken by a multi-step RunGroup when expanded (used by CSS `:has([data-open])`). */
  runLastTone: RailTone | null
}

const EMPTY_META: ItemRailMeta = {
  chain: false,
  headTone: 'blue',
  tailTone: 'blue',
  prevTone: null,
  nextTone: null,
  interim: false,
  gitEvent: false,
  permission: false,
  card: false,
  runLastTone: null,
}

const RAIL_CARD_KINDS: ReadonlySet<ThreadEntry['kind']> = new Set([
  'artifact',
  'subagent',
  'session_started',
  'genui',
  'browser_origin',
  'device_access',
  'surface_access',
  'computer_app',
  'computer_setup',
  'project_mcp',
  'project_hooks',
  'problem_report',
  'market_publish',
  'settings_change',
  'routine_change',
  'mcp_change',
  'bot_change',
  'bot_target_access',
  'bot_dispatch',
  'bot_handoff',
  'control_ask',
  'control_note',
  'task_delivery',
  'plugin_denial',
  'remote_delegation',
  'ssh_access',
  'ssh_exec',
  'ssh_alert',
])

/**
 * Tool entries rendered by `ToolCard` as their own mid-turn card (Question, Plan, Elicitation)
 * rather than `PermissionEntry`, even while waiting (`w`) or answered (`r`).
 */
function isStandaloneToolCard(entry: ThreadEntry | undefined): boolean {
  if (entry?.kind !== 'tool') return false
  const perm = entry.permission
  if (perm?.plan || perm?.elicitation || perm?.questions) return true
  if (entry.question !== undefined || entry.planVersion !== undefined || entry.elicitation) {
    return true
  }
  const res = entry.permissionResult
  return typeof res === 'object' && res !== null && res.questions !== undefined
}

/** Mid-turn event, artifact, or interactive card that stays linked on the rail with a neutral dot. */
function isRailCardEntry(entry: ThreadEntry | undefined, char: string): boolean {
  if (!entry) return false
  if (isStandaloneToolCard(entry)) return true
  if (char !== 'o') return false
  if (entry.kind === 'tool' || entry.kind === 'memory') return true
  return RAIL_CARD_KINDS.has(entry.kind)
}

const GIT_MUTATING_CMD =
  /(?:^|&&|\|\||;)\s*(?:git\s+(?:checkout|switch|branch|commit|push|pull|merge|rebase|cherry-pick|reset|revert|tag|stash|init|clone)|gh\s+pr\s+(?:create|merge))\b/i

/** Whether a shell execute tool step runs a Git state-changing or PR command. */
export function isGitCommand(entry: ThreadEntry | undefined): boolean {
  if (!entry || entry.kind !== 'tool' || entry.toolKind !== 'execute') return false
  const cmd = entry.rawInput ?? entry.title.replace(/^run\s+/i, '')
  return GIT_MUTATING_CMD.test(cmd)
}

function isDeniedPermission(entry: ThreadEntry | undefined): boolean {
  if (entry?.kind !== 'tool') return false
  const result = entry.permissionResult
  return (
    typeof result === 'object' &&
    result !== null &&
    (result.kind === 'reject_once' || result.kind === 'reject_always')
  )
}

/** Semantic tone for an individual tool or git entry on the restrained two-tone rail. */
export function entryTone(entry: ThreadEntry | undefined): RailTone {
  if (entry?.kind === 'tool' && (entry.status === 'failed' || isDeniedPermission(entry))) {
    return 'error'
  }
  if (entry?.kind === 'git' || isGitCommand(entry)) return 'git'
  return 'blue'
}

/**
 * Compact selector key tracking only the discrete entry fields that affect timeline rail tones
 * (tool failure, permission denial, git event/command), avoiding re-renders on text or output
 * streaming chunks.
 */
export function railSignatureOf(
  items: readonly Item[],
  byId: Record<string, ThreadEntry> | undefined,
): string {
  if (!byId || items.length === 0) return ''
  let out = ''
  for (const item of items) {
    if (item.type === 'run' || item.type === 'group') {
      out += item.type === 'run' ? 'R:' : 'G:'
      if (item.ids.length === 1) {
        const t = entryTone(byId[item.ids[0]!])
        out += t[0]
      } else {
        const last = byId[item.ids[item.ids.length - 1]!]
        out += `m${entryTone(last)[0]}`
      }
      out += ';'
    } else if (item.type === 'entry') {
      const entry = byId[item.id]
      if (isRailCardEntry(entry, item.char)) {
        out += 'c;'
      } else if (item.char === 'w' || item.char === 'r') {
        const head = isDeniedPermission(entry) ? 'e' : 'b'
        out += `P:${head}${entryTone(entry)[0]};`
      } else if (entry?.kind === 'git') {
        out += 'g;'
      } else if (item.char === 'a') {
        const warn =
          entry?.kind === 'agent' &&
          entry.attachments.length === 0 &&
          parseAgyInlineWarning(entry.markdown) !== null
        out += warn ? 'W;' : 'a;'
      } else {
        out += `${item.char};`
      }
    } else {
      out += `${item.type[0]};`
    }
  }
  return out
}

/** Computes per-item outer timeline metadata for `[data-timeline-rail='beta']`. */
export function buildRailProfile(
  items: readonly Item[],
  byId: Record<string, ThreadEntry> | undefined,
): ItemRailMeta[] {
  const result: ItemRailMeta[] = items.map(() => ({ ...EMPTY_META }))

  const isWorkNode = (index: number): boolean => {
    const item = items[index]!
    if (item.type === 'run' || item.type === 'group') return true
    if (item.type !== 'entry') return false
    const entry = byId?.[item.id]
    if (isRailCardEntry(entry, item.char)) return true
    if (item.char === 'w' || item.char === 'r') return true
    return entry?.kind === 'git'
  }

  const isCandidateAgent = (index: number): boolean => {
    const item = items[index]!
    if (item.type !== 'entry' || item.char !== 'a') return false
    const entry = byId?.[item.id]
    if (
      entry?.kind === 'agent' &&
      entry.attachments.length === 0 &&
      parseAgyInlineWarning(entry.markdown) !== null
    ) {
      return false
    }
    return true
  }

  // Scan backward across contiguous non-break stretches so agent messages only become interim
  // when trailing work (tools, runs, or git events) actually exists below them before a break.
  let sawWork = false
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    const meta = result[i]!
    if (isWorkNode(i)) {
      sawWork = true
      meta.chain = true
      if (item.type === 'run' || item.type === 'group') {
        if (item.ids.length === 1) {
          const tone = entryTone(byId?.[item.ids[0]!])
          meta.headTone = tone
          meta.tailTone = tone
          meta.runLastTone = null
        } else {
          meta.headTone = 'blue'
          meta.tailTone = 'blue'
          meta.runLastTone = entryTone(byId?.[item.ids[item.ids.length - 1]!])
        }
      } else if (item.type === 'entry') {
        const entry = byId?.[item.id]
        if (isRailCardEntry(entry, item.char)) {
          meta.card = true
          meta.headTone = 'neutral'
          meta.tailTone = 'neutral'
        } else if (item.char === 'w' || item.char === 'r') {
          const tone = entryTone(entry)
          meta.permission = true
          meta.headTone = isDeniedPermission(entry) ? 'error' : 'blue'
          meta.tailTone = tone
        } else {
          const tone = entryTone(entry)
          meta.headTone = tone
          meta.tailTone = tone
          meta.gitEvent = entry?.kind === 'git'
        }
      }
      continue
    }

    if (isCandidateAgent(i)) {
      if (sawWork) {
        meta.chain = true
        meta.interim = true
        meta.headTone = 'neutral'
        meta.tailTone = 'neutral'
      }
      continue
    }

    // Any turn boundary, reply footer, steered message, compaction, or standalone card ends the stretch.
    sawWork = false
  }

  for (let i = 0; i < items.length - 1; i++) {
    const curr = result[i]!
    const next = result[i + 1]!
    if (curr.chain && next.chain) {
      curr.nextTone = next.headTone
      next.prevTone = curr.tailTone
    }
  }

  // An isolated lone tool, folded run, or git event with nothing before and nothing after stays
  // unchained at x = 0 (matching text) until another node arrives to link with it.
  for (let i = 0; i < items.length; i++) {
    const meta = result[i]!
    if (meta.chain && meta.prevTone === null && meta.nextTone === null) {
      meta.chain = false
    }
  }

  return result
}

export function sameRailMeta(a: ItemRailMeta | undefined, b: ItemRailMeta | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.chain === b.chain &&
    a.headTone === b.headTone &&
    a.tailTone === b.tailTone &&
    a.prevTone === b.prevTone &&
    a.nextTone === b.nextTone &&
    a.interim === b.interim &&
    a.gitEvent === b.gitEvent &&
    a.permission === b.permission &&
    a.card === b.card &&
    a.runLastTone === b.runLastTone
  )
}

export function sameRailTransition(
  a: RailTransition | undefined,
  b: RailTransition | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.promote === b.promote && a.follow === b.follow
}

/**
 * Compares the latest rail profile against the previously committed chain map so only live
 * unchained -> chained promotions animate, and any newly arrived downstream items in the same
 * contiguous chain wait for the upstream dot and connecting line before appearing.
 */
export function diffRailTransitions(
  items: readonly Item[],
  profile: readonly ItemRailMeta[] | null,
  prevChain: ReadonlyMap<string, boolean>,
  active: ReadonlyMap<string, RailTransition>,
  promoting: ReadonlySet<string>,
): {
  nextChain: Map<string, boolean>
  nextActive: Map<string, RailTransition>
  nextPromoting: Set<string>
  changed: boolean
  started: boolean
} {
  const nextChain = new Map<string, boolean>()
  const nextActive = new Map<string, RailTransition>()
  const nextPromoting = new Set<string>()
  let changed = prevChain.size !== items.length
  let started = false

  for (let i = 0; i < items.length; i++) {
    const key = items[i]!.key
    const now = Boolean(profile?.[i]?.chain)
    const was = prevChain.get(key)
    nextChain.set(key, now)
    if (was !== now) changed = true

    if (!now) {
      const existing = active.get(key)
      if (existing?.follow) nextActive.set(key, existing)
      continue
    }
    if (was === false) {
      nextActive.set(key, { promote: true, follow: null })
      nextPromoting.add(key)
      started = true
    } else {
      const existing = active.get(key)
      if (existing) nextActive.set(key, existing)
      if (promoting.has(key)) nextPromoting.add(key)
    }
  }

  let waveActive = false
  let rank = 0
  for (let i = 0; i < items.length; i++) {
    const key = items[i]!.key
    const now = Boolean(profile?.[i]?.chain)
    if (!now) {
      // Keep newly arrived trailing answer/footer items in the same turn behind the active wave
      // so they never pop in ahead of the chained nodes connecting above them.
      const item = items[i]!
      const isTrailingAnswer = item.type === 'reply' || (item.type === 'entry' && item.char === 'a')
      if (waveActive && isTrailingAnswer) {
        const existing = nextActive.get(key)
        if (existing?.follow) {
          rank = Math.max(rank, existing.follow)
          continue
        }
        if (prevChain.get(key) === undefined) {
          rank = Math.min(3, rank + 1)
          nextActive.set(key, { promote: false, follow: rank as RailFollowRank })
          started = true
          continue
        }
      }
      waveActive = false
      rank = 0
      continue
    }
    if (nextPromoting.has(key)) {
      waveActive = true
      continue
    }
    const existing = nextActive.get(key)
    if (existing?.follow) {
      rank = Math.max(rank, existing.follow)
      continue
    }
    if (waveActive && prevChain.get(key) === undefined) {
      rank = Math.min(3, rank + 1)
      nextActive.set(key, { promote: false, follow: rank as RailFollowRank })
      started = true
    }
  }

  return { nextChain, nextActive, nextPromoting, changed, started }
}
