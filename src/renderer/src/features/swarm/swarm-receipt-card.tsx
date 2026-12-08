import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SwarmMember, SwarmSnapshot } from '@shared/swarm'
import { Glyph } from '@renderer/features/shell/glyph'
import { useSessionsStore } from '@renderer/stores/sessions'
import { SWARM_ICON } from './swarm-icon'
import { resolveMemberSessionId } from './swarm-model'
import { useSwarmContext } from './use-swarm'
import './swarm.css'

/**
 * 线程内原生 Swarm 收据卡（风格对齐 `.ks-botcard`，严禁左侧彩色竖条）：
 * 展示 Swarm 标题、任务进度、存活执行成员胶囊与共享消息板总留言数，并提供一键打开 Swarm 面板入口。
 */
export const SwarmReceiptCard = memo(function SwarmReceiptCard({
  sessionId,
  snapshot,
}: {
  sessionId: string
  snapshot: SwarmSnapshot
}) {
  const { t } = useTranslation('session')
  const ctx = useSwarmContext(sessionId)
  const sessionsById = useSessionsStore((s) => s.byId)

  const workers = useMemo(
    () => snapshot.members.filter((m) => m.role !== 'coordinator' && m.state !== 'killed'),
    [snapshot.members],
  )
  const totalTasks = snapshot.overview.totalCount
  const doneTasks = snapshot.overview.doneCount
  const pct = totalTasks > 0 ? Math.min(100, Math.round((doneTasks / totalTasks) * 100)) : 0

  const dotClass = (member: SwarmMember) => {
    if (member.quotaPaused) return 'ksw-dot ksw-dot--fox'
    if (member.state === 'working') return 'ksw-dot ksw-dot--live ksw-dot--pulse'
    if (member.state === 'waiting') return 'ksw-dot ksw-dot--ok'
    return 'ksw-dot ksw-dot--muted'
  }

  return (
    <section
      className="ksw-receipt"
      data-swarm-receipt={snapshot.swarmId}
      aria-label={snapshot.title || t('swarm.untitled')}
    >
      <div className="ksw-receipt__head">
        <div className="ksw-receipt__title-wrap">
          <Glyph icon={SWARM_ICON} size={14} className="shrink-0 text-control-on" />
          <span className="ksw-receipt__title">{snapshot.title || t('swarm.untitled')}</span>
          {totalTasks > 0 && (
            <span
              className={`ksw-badge ksw-badge--sm ${doneTasks >= totalTasks ? 'ksw-badge--ok' : 'ksw-badge--accent'}`}
            >
              {t('swarm.receipt.progress', { done: doneTasks, total: totalTasks })}
            </span>
          )}
        </div>
        <button
          type="button"
          className="ksw-btn ksw-btn--soft"
          onClick={() => ctx.openSwarmPane('board')}
        >
          {t('swarm.receipt.openPane')}
        </button>
      </div>

      {workers.length > 0 && (
        <div className="ksw-receipt__members">
          {workers.map((member) => {
            const canOpen =
              ctx.coordinatorSessionId !== null &&
              resolveMemberSessionId(member, ctx.coordinatorSessionId, sessionsById) !== null
            const shortModel = member.model ? member.model.replace(/\s*\([^)]*\)\s*/g, '') : null
            const sub = [shortModel, t(`swarm.role.${member.role}`)].filter(Boolean).join(' · ')
            return (
              <button
                key={member.name}
                type="button"
                className="ksw-receipt__member"
                disabled={!canOpen}
                onClick={() => {
                  if (canOpen) ctx.openMemberSession(member)
                }}
              >
                <span className={dotClass(member)} />
                <span className="ksw-receipt__member-main">
                  <span className="ksw-receipt__member-name">@{member.name}</span>
                  <span className="ksw-receipt__member-sub">{sub}</span>
                </span>
              </button>
            )
          })}
        </div>
      )}

      <div className="ksw-receipt__foot">
        <span>{t('swarm.receipt.postCount', { count: snapshot.posts.length })}</span>
        {totalTasks > 0 && <span className="tabular-nums">{pct}%</span>}
      </div>
    </section>
  )
})
