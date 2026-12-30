// What a side chat's composer has in place of a session's permission modes: what its agent may do,
// only looking, asking before edits, or as much as in the main conversation, plus its model banner.

import type { ReactNode } from 'react'
import { Shield01Icon, ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { canAskBeforeEdit, canHoldSideReadOnly, type SideAccess } from '@shared/side-sessions'
import type { ConfigOption } from '@shared/thread'
import type { ModeControlProps } from '@renderer/features/session/composer/mode-control'
import { ModeMenuTitle } from '@renderer/features/session/composer/mode-menu-title'
import { useOptionNames } from '@renderer/features/session/composer/option-names'
import { isSelect } from '@renderer/features/session/composer/options'
import { Glyph } from '@renderer/features/shell/glyph'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { setSideAccess } from './side-actions'
import { SideError } from './side-composer'
import { useSideChat } from './side-context'
import { SideModelBanner } from './side-model-banner'
import {
  useSideModelState,
  type SideMainModelTag,
  type SideTooLongContext,
} from './side-model-state'

export interface SideComposer {
  mode: ModeControlProps
  /** The composer's line with nothing written, and while an answer runs. */
  idleLine: string
  runningLine: string
  /** Props forwarded to `AgentModelPicker` for side-chat rules and tags. */
  pickerProps: {
    rememberSelection: false
    mainModelTag: SideMainModelTag | null
    tooLongContext: SideTooLongContext | null
  }
  /** Single-row cost / takeover / role strip tucked above the composer card. */
  banner: ReactNode
  /** Renders the inline send error strip with an optional quick revert action. */
  renderError: (text: string | null) => ReactNode
}

const NO_CONFIG: readonly ConfigOption[] = []

/** The parts of a side chat's composer; null in any other. */
export function useSideComposer(): SideComposer | null {
  const { t } = useTranslation('session')
  const names = useOptionNames()
  const chat = useSideChat()
  const mainId = chat?.mainId ?? ''
  const sideId = chat?.sideId ?? ''
  const modelUi = useSideModelState()
  const own = useSessionsStore(
    useShallow((s) => {
      const summary = chat && s.byId[chat.sideId]
      return summary
        ? {
            agentId: summary.agentId,
            hostId: hostOfSession(summary),
            access: summary.side?.access ?? 'follow',
            readOnly: summary.side?.readOnly,
            canAsk: summary.side?.canAsk,
            asked: (summary.side?.readAt ?? null) !== null,
          }
        : null
    }),
  )
  const effectiveAgentId = modelUi?.effectiveAgentId ?? own?.agentId ?? null
  const hostId = own?.hostId ?? null
  const stagedOtherAgent = Boolean(own && effectiveAgentId && effectiveAgentId !== own.agentId)
  const ownConfig = useThreadsStore((s) =>
    sideId ? (s.replicas[sideId]?.state?.session.config ?? NO_CONFIG) : NO_CONFIG,
  )
  const cachedEffectiveConfig = useAgentOptionsStore((s) =>
    effectiveAgentId ? (optionsOn(s, hostId)[effectiveAgentId]?.config ?? NO_CONFIG) : NO_CONFIG,
  )
  const mainMode = useThreadsStore((s) => {
    const mode = (s.replicas[mainId]?.state?.session.config ?? NO_CONFIG).find(
      (option) => option.category === 'mode',
    )
    return isSelect(mode)
      ? (mode.choices.find((choice) => choice.value === mode.value)?.name ?? null)
      : null
  })
  if (!chat || !own || !effectiveAgentId) return null

  const holds = stagedOtherAgent
    ? canHoldSideReadOnly(effectiveAgentId)
    : (own.readOnly ?? canHoldSideReadOnly(own.agentId))
  const canAsk = stagedOtherAgent
    ? canAskBeforeEdit(effectiveAgentId, cachedEffectiveConfig)
    : (own.canAsk ??
      canAskBeforeEdit(own.agentId, ownConfig.length > 0 ? ownConfig : cachedEffectiveConfig))
  const effectiveAgentName = agentName(effectiveAgentId, hostId)
  const shownAccess: SideAccess =
    own.access === 'read' && !holds ? 'ask' : own.access === 'ask' && holds ? 'read' : own.access

  const pick = (access: SideAccess): void => {
    // When staging an unholdable agent before sending, picking `ask` keeps the host at `read` so
    // `handOver` downgrades to `ask` (with `wantRead`) on send and restores `read` on revert.
    const hostAccess: SideAccess =
      access === 'ask' && stagedOtherAgent && canHoldSideReadOnly(own.agentId) ? 'read' : access
    void setSideAccess(chat.sideId, hostAccess)
  }

  const approvalModes = holds
    ? [
        {
          id: 'read',
          label: t('side.access.read'),
          description: t('side.access.readNote'),
          icon: <Glyph icon={ViewIcon} />,
        },
        {
          id: 'follow',
          label: t('side.access.follow'),
          ...(mainMode
            ? { description: t('side.access.followNote', { mode: names.choice(mainMode) }) }
            : {}),
          icon: <Glyph icon={Shield01Icon} />,
        },
      ]
    : [
        {
          id: 'read',
          label: t('side.access.read'),
          description: t('side.access.cannotHold', { agent: effectiveAgentName }),
          icon: <Glyph icon={ViewIcon} />,
          disabled: true,
        },
        {
          id: 'ask',
          label: t('side.access.ask'),
          description: canAsk ? t('side.access.askNote') : t('side.access.cannotAskNote'),
          icon: <Glyph icon={Shield01Icon} />,
        },
        {
          id: 'follow',
          label: t('side.access.follow'),
          ...(mainMode
            ? { description: t('side.access.followNote', { mode: names.choice(mainMode) }) }
            : {}),
          icon: <Glyph icon={Shield01Icon} />,
        },
      ]

  const banner = modelUi?.banner ? (
    <SideModelBanner banner={modelUi.banner} onRevert={modelUi.revert} />
  ) : null

  return {
    mode: {
      approval: shownAccess,
      approvalMinWidth: 268,
      approvalHead: <ModeMenuTitle>{t('side.access.title')}</ModeMenuTitle>,
      approvalModes,
      onApprovalChange: (id) => pick(id === 'read' ? 'read' : id === 'ask' ? 'ask' : 'follow'),
      onApprovalCycle: () => {
        if (holds) pick(shownAccess === 'read' ? 'follow' : 'read')
        else pick(shownAccess === 'ask' ? 'follow' : 'ask')
        return true
      },
    },
    idleLine: own.asked ? t('side.placeholder.more') : t('side.placeholder.first'),
    runningLine:
      chat.place === 'panel' ? t('side.placeholder.runningPanel') : t('side.placeholder.running'),
    pickerProps: {
      rememberSelection: false,
      mainModelTag: modelUi?.mainModelTag ?? null,
      tooLongContext: modelUi?.tooLongContext ?? null,
    },
    banner,
    renderError: (text) =>
      text ? <SideError text={text} onRevert={modelUi?.canRevert ? modelUi.revert : null} /> : null,
  }
}
