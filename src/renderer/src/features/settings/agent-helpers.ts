// What the Agent and Harness sections of Settings both use that is not a component: who makes each
// harness, a button's request state, and reading an agent's account, usage and version.

import { useEffect, useEffectEvent, useState } from 'react'
import type { AgentOptions, AgentStatus, PlanLimit, SessionSummary } from '@shared/agent-host'
import { isStartMode } from '@shared/agents'
import type { AgentId, HarnessId } from '@shared/thread'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { agentNeed } from '@renderer/features/session/new-session/start-options'
import { errorMessage, type HostRequest } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { limitPercent, type LimitView } from '@renderer/lib/plan-limit'
import {
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { isRunnableHarness, type AgentsStoreHook } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'

export const VENDORS: Partial<Record<HarnessId, string>> = {
  'claude-code': 'Anthropic',
  codex: 'OpenAI',
  opencode: 'SST',
  pi: 'Earendil',
  cline: 'Cline',
  omp: 'Oh My Pi',
  hermes: 'Nous Research',
  muse: 'Meta',
  codewhale: 'Codewhale',
  deepseek: 'DeepSeek',
  zcode: 'Z.ai',
  kiro: 'Amazon',
  trae: 'ByteDance',
  deveco: 'Huawei',
  doubao: 'ByteDance',
  'gitlab-duo': 'GitLab',
  auggie: 'Augment',
  nova: 'Compass',
}

export function useAction(): [(run: () => Promise<unknown>) => void, boolean, string | null] {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const act = (run: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    run()
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false))
  }
  return [act, busy, error]
}

export function limitsReadable(status: AgentStatus): boolean {
  return status.capabilities.reports && isRunnableHarness(status) && status.signIn !== 'required'
}

/**
 * A folder of this computer a sign-in terminal can open in without a project: the selected one,
 * else a project, else the newest scratch folder of a session started with No project.
 */
export function signInFolder(input: {
  selected: string | null
  projects: readonly { path: string }[]
  sessions: Readonly<Record<string, SessionSummary>>
}): string | null {
  const local = (path: string | null | undefined): path is string =>
    !!path && hostOfPath(path) === null
  if (local(input.selected)) return input.selected
  const project = input.projects.find((p) => local(p.path))
  if (project) return project.path
  const scratch = Object.values(input.sessions)
    .filter((session) => session.scratch && local(session.projectPath))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return scratch?.projectPath ?? null
}

/**
 * Reads what an agent's row and page show: its account and plan limits, starting an agent that
 * reports them, and its details. True while the account and limits are being read.
 */
export function useAgentReads(
  status: AgentStatus,
  options?: { force?: boolean; skipAccount?: boolean },
): boolean {
  const { request, useAgentsStore } = useHostScope()
  const [done, setDone] = useState<{ id: AgentId; request: HostRequest } | null>(null)
  const force = options?.force === true
  const skipAccount = options?.skipAccount === true
  // Capture `force` only when opening or switching agent/host so sign-in transitions emitted by
  // `refreshAccount` itself cannot flip `force` and restart a refresh loop.
  const readAccount = useEffectEvent(() =>
    request('agents.refreshAccount', { agentId: status.id, ...(force ? { force: true } : {}) }),
  )
  useEffect(() => {
    if (skipAccount) return
    let current = true
    readAccount()
      .catch((e: unknown) =>
        console.warn(`Could not read the account and plan limits: ${errorMessage(e)}`),
      )
      .finally(() => {
        if (current) setDone({ id: status.id, request })
      })
    return () => {
      current = false
    }
  }, [status.id, request, skipAccount])
  // Again on each state or task change, so an adapter installed or updated shows its CLI version.
  const task = status.task?.state ?? null
  useEffect(() => {
    useAgentsStore
      .getState()
      .loadDetails(status.id)
      .catch((e: unknown) => console.warn(`Could not read the agent details: ${errorMessage(e)}`))
  }, [status.id, status.state, task, status.configDir?.runs, useAgentsStore])
  return !skipAccount && (done?.id !== status.id || done.request !== request)
}

/**
 * Whether opening this agent's settings page should trigger a first options read so its models
 * and modes populate automatically without requiring a manual refresh in a session view.
 */
export function shouldReadAgentOptions(input: {
  status: AgentStatus
  entry: AgentOptions | undefined
  loaded: boolean
  paused?: boolean
}): boolean {
  const { status, entry, loaded, paused = false } = input
  if (!loaded || paused) return false
  if (status.registered === false || status.disabled || status.uninstalled) return false
  if (agentNeed(status) !== null) return false
  return !entry || entry.provisional === true
}

/**
 * Ensures cached options for the active agent page are loaded and triggers first-time discovery
 * when a newly added or signed-in agent has no known options yet.
 */
export function useAgentOptionsRead(status: AgentStatus, options?: { paused?: boolean }): void {
  const { hostId } = useHostScope()
  const entry = useAgentOptionsStore((s) => optionsOn(s, hostId)[status.id])
  const loaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  const paused = options?.paused === true
  const shouldRead = shouldReadAgentOptions({ status, entry, loaded, paused })

  useEffect(() => {
    if (hostId === null || loaded) return
    readHostAgentOptions(hostId).catch((e: unknown) =>
      console.warn(`Could not read the agents' options: ${errorMessage(e)}`),
    )
  }, [hostId, loaded])

  useEffect(() => {
    if (!shouldRead) return
    void readFirstOptions(hostId, status.id)
  }, [hostId, status.id, shouldRead])
}

/** The windows whose reset has not passed; an older reading of them no longer holds. */
export function currentLimits(limits: PlanLimit[], now: number): PlanLimit[] {
  return limits.filter((l) => l.resetsAt === null || l.resetsAt > now)
}

export function percent(limit: PlanLimit, view: LimitView): string {
  const shown = limitPercent(limit, view)
  return shown === null ? '—' : `${shown}%`
}

/**
 * Quietly re-checks harness detection on the given store so external CLI upgrades are picked up
 * without flickering loading indicators or surfacing transient errors.
 */
export function checkHarnessQuietly(agents: AgentsStoreHook, harnessId?: HarnessId): Promise<void> {
  return agents
    .getState()
    .check(harnessId)
    .catch((e: unknown) => {
      console.warn(`Could not check ${harnessId ?? 'harnesses'}: ${errorMessage(e)}`)
    })
}

/**
 * Triggers a background harness check whenever Settings > Harnesses or a specific harness page
 * opens or switches host/harness.
 */
export function useHarnessCheck(harnessId?: HarnessId): void {
  const { useAgentsStore } = useHostScope()
  useEffect(() => {
    void checkHarnessQuietly(useAgentsStore, harnessId)
  }, [harnessId, useAgentsStore])
}

/** The harness's own version: the user's CLI it runs, or the program's, never Kettu's package. */
export function harnessVersion(status: AgentStatus): string | null {
  return status.cli ? (status.cli.installed?.version ?? null) : status.version
}

/** Whether the agent's harness has another agent, which is when "Default" tells them apart. */
export function useHasOtherAgents(status: AgentStatus | null): boolean {
  const { useAgentsStore } = useHostScope()
  return useAgentsStore(
    (s) =>
      !!status &&
      s.order.some((id) => id !== status.id && s.byId[id]?.harnessId === status.harnessId),
  )
}

/** The choice that has an agent's new sessions start in the mode the agent has by itself. */
export const FOLLOW_AGENT = '__follow'

export interface StartModeChoice {
  value: string
  name: string
  /** False for the stored mode when the agent no longer lists it. */
  offered: boolean
}

export interface StartModeView {
  /** `unused`: the agent's modes are not known yet; `failed`: reading them failed. */
  state: 'loading' | 'unused' | 'failed' | 'ready'
  /** The modes after the "follow" choice, the stored one among them. */
  choices: StartModeChoice[]
  /** The stored mode, or `FOLLOW_AGENT`. */
  value: string
}

/**
 * What the start mode row shows for an agent: the modes it lists in its cached options, which an
 * agent has once it was used or when its modes are Kettu's own, and the one stored in the settings,
 * kept in the list when the agent no longer offers it so it can be seen and changed.
 */
export function startModeView(input: {
  agentId: AgentId
  entry: AgentOptions | undefined
  /** Whether the host's cached options were read, so a row stops waiting for them. */
  loaded: boolean
  failed: boolean
  stored: string | undefined
}): StartModeView {
  const { agentId, entry, loaded, failed, stored } = input
  const kept = isStartMode(agentId, stored) ? stored : null
  const value = kept ?? FOLLOW_AGENT
  const stay = (state: StartModeView['state']): StartModeView => ({
    state,
    choices: kept === null ? [] : [{ value: kept, name: kept, offered: true }],
    value,
  })
  if (!loaded) return stay('loading')
  const option = entry?.config.find(
    (o) => o.category === 'mode' && o.type === 'select' && !!o.choices?.length,
  )
  // A provisional entry can have the model's options alone, so no mode counts as unused.
  if (!option) return stay(failed && !entry ? 'failed' : 'unused')
  const choices = (option.choices ?? []).map((choice): StartModeChoice => ({
    value: choice.value,
    name: choice.name,
    offered: true,
  }))
  if (kept !== null && !choices.some((choice) => choice.value === kept)) {
    choices.push({ value: kept, name: kept, offered: false })
  }
  return { state: 'ready', choices, value }
}
