import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { isLastSwarmMember } from '@shared/sidebar-tree'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { TreeLine } from '@renderer/features/sidebar/tree-line'
import { cn } from '@renderer/lib/utils'
import { openSession, toggleSidePane, useViewStore } from '@renderer/stores/view'
import { SwarmMemberAvatar } from './swarm-avatar'
import { setSwarmFocus } from './swarm-store'
import type { SwarmSidebarMember } from './use-swarm-sidebar-members'
import './swarm.css'

const SwarmSidebarMemberRow = memo(function SwarmSidebarMemberRow({
  coordinator,
  swarmId,
  member,
  pad,
  treeLeft,
  last,
  onOpen,
}: {
  coordinator: SessionSummary
  swarmId: string
  member: SwarmSidebarMember
  pad: number
  treeLeft: number
  last: boolean
  onOpen?: (summary: SessionSummary) => void
}) {
  const { t } = useTranslation('sidebar')
  const current = useViewStore(
    (s) =>
      !s.settings.open &&
      s.main.kind === 'session' &&
      member.sessionId !== null &&
      s.main.sessionId === member.sessionId,
  )

  const handleClick = () => {
    const keepSwarmOpen = useViewStore.getState().sidePane[coordinator.id] === 'swarm'
    if (member.summary) {
      openSession(member.summary.id, member.summary.projectPath)
      if (keepSwarmOpen) toggleSidePane(member.summary.id, 'swarm', true)
      onOpen?.(member.summary)
      return
    }
    openSession(coordinator.id, coordinator.projectPath)
    setSwarmFocus(swarmId, member.name)
    toggleSidePane(coordinator.id, 'swarm', true)
    onOpen?.(coordinator)
  }

  return (
    <li className="relative flex flex-col">
      <div className="ui-as-chat-row">
        <button
          type="button"
          className={cn('ui-as-side__item ui-as-chat-row__link ksw-srow')}
          data-kettu-slot="sidebar-item"
          data-swarm-member-row={member.name}
          tabIndex={-1}
          aria-current={current ? 'page' : undefined}
          onClick={handleClick}
          style={{ paddingLeft: pad }}
        >
          <span className="kettu-row-body flex min-w-0 flex-1 items-center gap-2 self-stretch">
            <SwarmMemberAvatar name={member.name} colorKey={member.colorKey} size={16} />
            <span className="ui-as-side__text" dir="auto">
              {member.name}
            </span>
            <span
              className="ml-auto flex shrink-0 items-center justify-end"
              data-empty={!member.needsYou && !member.working ? '' : undefined}
            >
              {member.needsYou ? (
                <span
                  role="img"
                  aria-label={t('indicator.waiting', { count: 1 })}
                  className="ksw-srow__needs"
                />
              ) : member.working ? (
                <RingSpinner
                  data-running-mark
                  aria-label={t('indicator.running')}
                  className="ksw-srow__spin"
                />
              ) : null}
            </span>
          </span>
        </button>
      </div>
      <TreeLine last={last} left={treeLeft} />
    </li>
  )
})

/** Renders indented Swarm member rows directly underneath their Coordinator row. */
export const SwarmSidebarMemberRows = memo(function SwarmSidebarMemberRows({
  coordinator,
  swarmId,
  members,
  pad,
  treeLeft,
  hasFollowingSiblings = false,
  onOpen,
}: {
  coordinator: SessionSummary
  swarmId: string
  members: readonly SwarmSidebarMember[]
  pad: number
  treeLeft: number
  hasFollowingSiblings?: boolean
  onOpen?: (summary: SessionSummary) => void
}) {
  return (
    <>
      {members.map((member, index) => (
        <SwarmSidebarMemberRow
          key={member.sessionId ?? member.name}
          coordinator={coordinator}
          swarmId={swarmId}
          member={member}
          pad={pad}
          treeLeft={treeLeft}
          last={isLastSwarmMember(index, members.length, hasFollowingSiblings)}
          onOpen={onOpen}
        />
      ))}
    </>
  )
})
