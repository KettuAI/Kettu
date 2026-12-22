// Settings › Agents › Idle sessions: when this host's idle Claude Code sessions let their agent go,
// with the memory state and the rule it gives under Auto, any Claude Code version whose resumes
// lost the prompt cache, and whether idle sessions are compacted before that cache expires.

import { useTranslation } from 'react-i18next'
import { useHostScope } from '@renderer/stores/host-scope'
import { useIdleRelease } from '@renderer/stores/idle-release'
import { FallbackNotice, IdleCompact, IdleRelease } from './idle-rows'
import type { GroupDef, RowDef } from './model'

/** The Idle sessions group, under the agent list. */
export function useIdleSessionRows(): RowDef[] {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore } = useHostScope()
  // An older host has no such setting and would refuse the change.
  const compacts = useSettingsStore((s) => typeof s.settings.idleSessions?.compact === 'boolean')
  const state = useIdleRelease(hostId)
  const group: GroupDef = { id: 'idle-sessions', label: t('agents.idle.group') }
  const fallback: RowDef[] = (state?.fallback ?? []).map((version) => ({
    id: `idle-fallback:${version}`,
    setting: 'agents.idle-fallback',
    params: { version },
    group,
    layout: 'custom',
    render: () => <FallbackNotice version={version} />,
  }))
  const compact: RowDef = {
    id: 'idle-compact',
    setting: 'agents.idle-compact',
    group,
    layout: 'block',
    render: (text) => <IdleCompact text={text} />,
  }
  return [
    ...fallback,
    {
      id: 'idle-release',
      setting: 'agents.idle-release',
      group,
      layout: 'block',
      render: (text) => <IdleRelease text={text} state={state ?? null} />,
    },
    ...(compacts ? [compact] : []),
  ]
}
