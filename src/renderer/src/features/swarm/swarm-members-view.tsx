import { useMemo, useState } from 'react'
import { ArrowDown01Icon, ArrowRight01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SwarmMember, SwarmSnapshot } from '@shared/swarm'
import { Glyph } from '@renderer/features/shell/glyph'
import { useSessionsStore } from '@renderer/stores/sessions'
import { groupSwarmMembers, resolveMemberSessionId } from './swarm-model'
import type { SwarmContextValue } from './use-swarm'

/**
 * Swarm 成员名册视图：
 * 按协调者 / 活跃中 / 待命中（休眠零耗额）/ 可折叠已移除分组展示，支持搜索、切入成员会话，
 * 以及严格走 Coordinator 安全指令路由的「换模型 / 移除」操作（绝不直接写盘）。
 */
export function SwarmMembersView({
  snapshot,
  ctx,
}: {
  snapshot: SwarmSnapshot
  ctx: SwarmContextValue
}) {
  const { t } = useTranslation('session')
  const [search, setSearch] = useState('')
  const [retiredOpen, setRetiredOpen] = useState(false)
  const sessionsById = useSessionsStore((s) => s.byId)

  const groups = useMemo(
    () => groupSwarmMembers(snapshot.members, search),
    [snapshot.members, search],
  )

  const roleLabel = (role: SwarmMember['role']) => t(`swarm.role.${role}`)

  const workspaceLabel = (mode: SwarmMember['workspaceMode']) => t(`swarm.workspace.${mode}`)

  const statusInfo = (member: SwarmMember) => {
    if (member.state === 'killed') {
      return {
        dot: 'ksw-dot ksw-dot--muted',
        badge: 'ksw-badge ksw-badge--sm ksw-badge--muted',
        label: t('swarm.memberState.killed'),
      }
    }
    if (member.quotaPaused) {
      return {
        dot: 'ksw-dot ksw-dot--fox',
        badge: 'ksw-badge ksw-badge--sm ksw-badge--fox',
        label: t('swarm.memberState.quotaPaused'),
      }
    }
    if (member.state === 'working') {
      return {
        dot: 'ksw-dot ksw-dot--live ksw-dot--pulse',
        badge: 'ksw-badge ksw-badge--sm ksw-badge--accent',
        label: t('swarm.memberState.working'),
      }
    }
    if (member.state === 'stopped') {
      return {
        dot: 'ksw-dot ksw-dot--muted',
        badge: 'ksw-badge ksw-badge--sm ksw-badge--muted',
        label: t('swarm.memberState.stopped'),
      }
    }
    return {
      dot: 'ksw-dot ksw-dot--ok',
      badge: 'ksw-badge ksw-badge--sm ksw-badge--muted',
      label: t('swarm.memberState.waiting'),
    }
  }

  const renderMemberRow = (member: SwarmMember) => {
    const status = statusInfo(member)
    const isCurrent =
      ctx.currentMemberName !== null &&
      ctx.currentMemberName.toLowerCase() === member.name.toLowerCase()
    const targetSessionId = ctx.coordinatorSessionId
      ? resolveMemberSessionId(member, ctx.coordinatorSessionId, sessionsById)
      : null
    const canOpen = targetSessionId !== null

    return (
      <div
        key={member.name}
        className="ksw-member-row"
        data-member-name={member.name}
        data-current={isCurrent ? 'true' : undefined}
        onClick={() => {
          if (canOpen) ctx.openMemberSession(member)
        }}
      >
        <div className="ksw-member-row__top">
          <div className="ksw-member-row__id">
            <span className={status.dot} />
            <span className="ksw-member-row__name">@{member.name}</span>
            <span className="ksw-badge ksw-badge--sm ksw-badge--muted">
              {roleLabel(member.role)}
            </span>
          </div>
          <span className={status.badge}>{status.label}</span>
        </div>

        <div className="ksw-member-row__meta">
          {member.model && <span>{member.model}</span>}
          {member.model && <span aria-hidden>·</span>}
          <span>{workspaceLabel(member.workspaceMode)}</span>
          {member.lastPostSeq > 0 && (
            <>
              <span aria-hidden>·</span>
              <span>{t('swarm.members.latestSeq', { seq: member.lastPostSeq })}</span>
            </>
          )}
        </div>

        {member.summary && (
          <div className="ksw-member-row__summary" title={member.summary}>
            {member.summary}
          </div>
        )}

        <div className="ksw-member-row__acts" onClick={(event) => event.stopPropagation()}>
          {member.role === 'coordinator' ? (
            <button
              type="button"
              className="ksw-btn"
              disabled={!canOpen}
              onClick={() => ctx.openMemberSession(member)}
            >
              {t('swarm.members.locateCoordinator')}
            </button>
          ) : member.state === 'killed' ? (
            <button
              type="button"
              className="ksw-btn"
              disabled={!canOpen}
              onClick={() => ctx.openMemberSession(member)}
            >
              {t('swarm.members.viewReadOnly')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="ksw-btn ksw-btn--soft"
                disabled={!canOpen}
                onClick={() => ctx.openMemberSession(member)}
              >
                {t('swarm.members.openSession')}
              </button>
              <button
                type="button"
                className="ksw-btn"
                onClick={() => ctx.prefillCoordinatorAction('switch-model', member)}
              >
                {t('swarm.members.switchModel')}
              </button>
              {member.role !== 'monitor' && (
                <button
                  type="button"
                  className="ksw-btn ksw-btn--danger"
                  onClick={() => ctx.prefillCoordinatorAction('kill', member)}
                >
                  {t('swarm.members.remove')}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    )
  }

  const totalMatched =
    groups.coordinator.length + groups.working.length + groups.standby.length + groups.killed.length

  return (
    <div className="ksw-body">
      <div className="ksw-toolbar">
        <label className="ksw-search">
          <Glyph icon={Search01Icon} size={13} className="shrink-0" />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('swarm.members.searchPlaceholder')}
            aria-label={t('swarm.members.searchPlaceholder')}
          />
        </label>
      </div>

      <div className="ksw-members-list">
        {totalMatched === 0 ? (
          <div className="ksw-empty">{t('swarm.members.empty')}</div>
        ) : (
          <>
            {groups.coordinator.length > 0 && (
              <div>
                <div className="ksw-member-grp__head">
                  <span>
                    {t('swarm.members.groupCoordinator', { count: groups.coordinator.length })}
                  </span>
                </div>
                <div className="ksw-member-cards">{groups.coordinator.map(renderMemberRow)}</div>
              </div>
            )}

            {groups.working.length > 0 && (
              <div>
                <div className="ksw-member-grp__head">
                  <span>{t('swarm.members.groupWorking', { count: groups.working.length })}</span>
                </div>
                <div className="ksw-member-cards">{groups.working.map(renderMemberRow)}</div>
              </div>
            )}

            {groups.standby.length > 0 && (
              <div>
                <div className="ksw-member-grp__head">
                  <span>{t('swarm.members.groupStandby', { count: groups.standby.length })}</span>
                </div>
                <div className="ksw-member-cards">{groups.standby.map(renderMemberRow)}</div>
              </div>
            )}

            {groups.killed.length > 0 && (
              <div>
                <button
                  type="button"
                  className="ksw-member-grp__head ksw-member-grp__head--toggle"
                  aria-expanded={retiredOpen}
                  onClick={() => setRetiredOpen((open) => !open)}
                >
                  <span>{t('swarm.members.groupKilled', { count: groups.killed.length })}</span>
                  <Glyph icon={retiredOpen ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
                </button>
                {retiredOpen && (
                  <div className="ksw-member-cards">{groups.killed.map(renderMemberRow)}</div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
