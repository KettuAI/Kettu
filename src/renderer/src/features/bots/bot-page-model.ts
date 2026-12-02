// What New Bot and Manage read and work out: the computers and SSH servers a Bot can be granted,
// the agents that can run it, level words and a role's summary.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentStatus } from '@shared/agent-host'
import { normalizeBotGrants } from '@shared/bot-grants'
import {
  BOT_DESCRIPTION_CHARS,
  type BotGrant,
  type BotGrantLevel,
  type BotHostTarget,
  type BotSshGrantLevel,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { ManagedSshServer } from '@shared/ssh-vault'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { refreshSshVault, useHostSshState } from '@renderer/stores/ssh-vault'

export function platformName(platform: Platform): string {
  if (platform === 'darwin') return 'macOS'
  if (platform === 'win32') return 'Windows'
  return 'Linux'
}

/** The computers a Bot can be granted, as its home host lists them, read once on mount. */
export function useBotTargets(home: string | null): BotHostTarget[] {
  const targets = useBotsStore((s) => s.targets)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  useEffect(() => {
    void refreshTargets(home)
  }, [refreshTargets, home])
  return targets
}

/** The SSH servers Kettu holds on the Bot's home host. */
export function useSshServers(home: string | null): ManagedSshServer[] {
  const { snapshot, loaded, loading } = useHostSshState(home)
  useEffect(() => {
    if (!loaded && !loading) void refreshSshVault(home === null ? LOCAL_SCOPE : hostScope(home))
  }, [home, loaded, loading])
  return useMemo(() => (snapshot?.servers ?? []).filter((s) => !s.deletedAt), [snapshot])
}

export function useLevelWords() {
  const { t } = useTranslation('bots')
  return {
    level: (level: BotGrantLevel) => t(`grants.levels.${level}`),
    ssh: (level: BotSshGrantLevel) => t(`grants.sshLevels.${level}`),
  }
}

/** Adds grants to a list, one per resource, the newest level winning. */
export function mergeGrants(current: readonly BotGrant[], added: readonly BotGrant[]): BotGrant[] {
  return normalizeBotGrants([...current, ...added])
}

/** Agents on `home` that can run a Bot's sessions: on, installed and with HTTP MCP. */
export function useBotAgents(home: string | null): AgentStatus[] {
  const byId = useAgentsStore(useShallow((s) => agentsOn(s, home).byId))
  return useMemo(
    () =>
      Object.values(byId).filter(
        (a): a is AgentStatus =>
          a !== undefined && !a.disabled && !a.uninstalled && a.capabilities.mcpHttp !== false,
      ),
    [byId],
  )
}

/** A role's first sentence, which is the Bot's summary. */
export function summaryOf(role: string): string {
  const text = role.trim().replace(/^#+\s*/, '')
  const end = text.search(/[。．.!?！？\n]/)
  const first = (end === -1 ? text : text.slice(0, end + (text[end] === '\n' ? 0 : 1))).trim()
  return first.slice(0, BOT_DESCRIPTION_CHARS)
}
