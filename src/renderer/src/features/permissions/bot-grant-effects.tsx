// What Read and Write let a Bot's agent do in the places it is granted.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { readHoldOf } from '@shared/bot-read-agents'
import {
  botAccessOfLevel,
  botLevelOfAccess,
  type BotAccess,
  type BotGrantLevel,
} from '@shared/bots'
import { botLevelEffect, hostPermissionsKnown, offersFullAccess } from '@shared/permission-effects'
import type { AgentId } from '@shared/thread'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName } from '@renderer/stores/agents'
import { useHostsStore } from '@renderer/stores/hosts'
import { PermissionEffect } from './permission-effect'
import { usePermissionsKnown } from './permissions-known'

const ACCESSES: readonly BotAccess[] = ['read', 'write']

export function BotGrantEffects({
  home,
  agentId,
  grants,
  place,
  fallback = null,
}: {
  /** The computer the Bot lives on. */
  home: string | null
  agentId: AgentId
  /** The places granted, whose accesses are explained; both accesses while there are none. */
  grants: readonly { hostId: string | null; level: BotGrantLevel }[]
  place: 'note' | 'plain'
  /** Shown when nothing can be explained. */
  fallback?: ReactNode
}) {
  const { t } = useTranslation('permissions')
  const homeKnown = usePermissionsKnown(home)
  const allowFullAccess = useAgentOptionsStore((s) =>
    offersFullAccess(optionsOn(s, home)[agentId]?.config),
  )
  // The work runs on the place's computer, so an older one there leaves its access unexplained.
  const accesses = useHostsStore(
    useShallow((s) =>
      ACCESSES.filter((access) => {
        const places = grants.filter((grant) => botAccessOfLevel(grant.level) === access)
        if (places.length === 0) return grants.length === 0
        return places.every(
          ({ hostId }) =>
            hostId === null ||
            hostId === home ||
            hostPermissionsKnown(s.status?.hosts?.find((host) => host.id === hostId)?.version),
        )
      }),
    ),
  )
  if (!homeKnown || accesses.length === 0) return fallback
  const agent = agentName(agentId, home)
  return (
    <>
      {accesses.map((access) => (
        <PermissionEffect
          key={access}
          place={place}
          effect={botLevelEffect(agentId, botLevelOfAccess(access), allowFullAccess)}
          source={t(`grants.${access}`, { agent })}
        />
      ))}
      <p className="k-peff" data-place={place}>
        {accesses.includes('read') && readHoldOf(agentId) === 'none'
          ? t('join', { first: t('grants.outside'), second: t('grants.readNotGiven', { agent }) })
          : t('grants.outside')}
      </p>
    </>
  )
}
