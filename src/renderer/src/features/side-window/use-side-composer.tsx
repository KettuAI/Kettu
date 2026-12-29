// What a side chat's composer has in place of a session's permission modes: what its agent may do,
// only looking or as much as in the main conversation.

import { Shield01Icon, ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SideAccess } from '@shared/side-sessions'
import type { ConfigOption } from '@shared/thread'
import type { ModeControlProps } from '@renderer/features/session/composer/mode-control'
import { useOptionNames } from '@renderer/features/session/composer/option-names'
import { isSelect } from '@renderer/features/session/composer/options'
import { Glyph } from '@renderer/features/shell/glyph'
import { ModeMenuTitle } from '@renderer/features/session/composer/mode-menu-title'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSideWindow } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { setSideAccess } from './side-actions'
import { useSideChat } from './side-context'

export interface SideComposer {
  mode: ModeControlProps
  /** The composer's line with nothing written, and while an answer runs. */
  idleLine: string
  runningLine: string
}

const NO_CONFIG: readonly ConfigOption[] = []

/** The parts of a side chat's composer; null in any other. */
export function useSideComposer(): SideComposer | null {
  const { t } = useTranslation('session')
  const names = useOptionNames()
  const chat = useSideChat()
  const mainId = chat?.mainId ?? ''
  const own = useSessionsStore(
    useShallow((s) => {
      const summary = chat && s.byId[chat.sideId]
      return summary
        ? {
            access: summary.side?.access ?? 'follow',
            asked: (summary.side?.readAt ?? null) !== null,
            agent: agentName(summary.agentId, hostOfSession(summary)),
          }
        : null
    }),
  )
  const holds = useSideWindow(mainId, (window) => window.setup?.readOnly ?? true)
  const mainMode = useThreadsStore((s) => {
    const mode = (s.replicas[mainId]?.state?.session.config ?? NO_CONFIG).find(
      (option) => option.category === 'mode',
    )
    return isSelect(mode)
      ? (mode.choices.find((choice) => choice.value === mode.value)?.name ?? null)
      : null
  })
  if (!chat || !own) return null
  const pick = (access: SideAccess): void => void setSideAccess(chat.sideId, access)
  return {
    mode: {
      approval: own.access,
      approvalMinWidth: 268,
      approvalHead: <ModeMenuTitle>{t('side.access.title')}</ModeMenuTitle>,
      approvalModes: [
        {
          id: 'read',
          label: t('side.access.read'),
          description: holds
            ? t('side.access.readNote')
            : t('side.access.cannotHold', { agent: own.agent }),
          icon: <Glyph icon={ViewIcon} />,
          disabled: !holds,
        },
        {
          id: 'follow',
          label: t('side.access.follow'),
          ...(mainMode
            ? { description: t('side.access.followNote', { mode: names.choice(mainMode) }) }
            : {}),
          icon: <Glyph icon={Shield01Icon} />,
        },
      ],
      onApprovalChange: (id) => pick(id === 'read' ? 'read' : 'follow'),
      onApprovalCycle: () => {
        if (holds) pick(own.access === 'read' ? 'follow' : 'read')
        return true
      },
    },
    idleLine: own.asked ? t('side.placeholder.more') : t('side.placeholder.first'),
    runningLine:
      chat.place === 'panel' ? t('side.placeholder.runningPanel') : t('side.placeholder.running'),
  }
}
