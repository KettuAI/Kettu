import type { ReactNode } from 'react'
import { PictureInPictureExitIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { putBack, useTabSession } from './window-items'
import './tab-window.css'

/** The session the window's tab is from, over its menu. */
export function SessionHeading(): ReactNode {
  const session = useTabSession()
  if (!session) return null
  return (
    <span className="ui-as-menu__title k-tw-from">
      <AgentMark agent={session.agentId} size={14} hostId={hostOfSession(session)} />
      <span className="truncate">{sessionTitle(session)}</span>
    </span>
  )
}

/** The button at the title row's right end, on every tab's window. */
export function PutBackButton({ className }: { className: string }) {
  const { t } = useTranslation('shell')
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={t('tabWindow.putBack')}
            data-tab-put-back=""
            onClick={putBack}
            className={className}
          />
        }
      >
        <Icon icon={PictureInPictureExitIcon} size={16} />
      </TooltipTrigger>
      <TooltipContent>{t('tabWindow.putBack')}</TooltipContent>
    </Tooltip>
  )
}
