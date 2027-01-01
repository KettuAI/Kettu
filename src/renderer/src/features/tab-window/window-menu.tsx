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

/** What the tab is, where it has no name of its own or says it no better. */
export function TabName({
  icon,
  name,
  children,
}: {
  icon: ReactNode
  name: string
  children?: ReactNode
}) {
  return (
    <span className="k-tw-name">
      <span className="k-tw-mark">{icon}</span>
      <h1 className="truncate" title={name}>
        {name}
      </h1>
      {children}
    </span>
  )
}

/** The session the window's tab is from, which a click on it shows. */
export function SessionLink() {
  const { t } = useTranslation('shell')
  const session = useTabSession()
  if (!session) return null
  return (
    <button
      type="button"
      className="k-tw-session"
      title={t('tabWindow.showSession')}
      onClick={() => window.kettu.tabWindows?.showSession()}
    >
      {sessionTitle(session)}
    </button>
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
            onClick={() => void putBack()}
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
