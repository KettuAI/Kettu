import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { SegmentedControl, type Segment } from '@renderer/components/segmented-control'
import { Spinner } from '@renderer/components/ui/spinner'
import { Glyph } from '@renderer/features/shell/glyph'
import { panelSession } from '@renderer/stores/view'
import { SWARM_ICON } from './swarm-icon'
import type { SwarmSubTab } from './swarm-model'
import { setSwarmSubTab, useSwarmUiStore } from './swarm-store'
import { SwarmBoardView } from './swarm-board-view'
import { SwarmGraphView } from './swarm-graph-view'
import { SwarmMembersView } from './swarm-members-view'
import { useSwarmContext } from './use-swarm'
import './swarm.css'

/**
 * 右侧独立 Swarm 侧边面板：
 * 展示标题、实时/已完成徽标、Overview 进度条与工作流胶囊，以及三子视图（动态流 / 成员 / 协作图）。
 */
export function SwarmPane({ panel, maximized = false }: { panel: string; maximized?: boolean }) {
  const { t } = useTranslation('session')
  const sessionId = panelSession(panel)
  const ctx = useSwarmContext(sessionId)
  const snapshot = ctx.snapshot
  const swarmId = snapshot?.swarmId ?? ctx.coordinatorSessionId ?? panel

  const activeTab = useSwarmUiStore((s) => s.activeTabBySwarm[swarmId] ?? 'board')

  const aliveMembers = useMemo(
    () => (snapshot ? snapshot.members.filter((m) => m.state !== 'killed') : []),
    [snapshot],
  )
  const activeCount = useMemo(
    () => aliveMembers.filter((m) => m.state === 'working').length,
    [aliveMembers],
  )
  const standbyCount = useMemo(
    () => aliveMembers.filter((m) => m.state === 'waiting' || m.state === 'stopped').length,
    [aliveMembers],
  )

  const segments = useMemo<Segment<SwarmSubTab>[]>(
    () => [
      {
        value: 'board',
        label: (
          <span>
            {t('swarm.tabs.board')}
            <span className="ksw-seg-count">{snapshot?.posts.length ?? 0}</span>
          </span>
        ),
      },
      {
        value: 'members',
        label: (
          <span>
            {t('swarm.tabs.members')}
            <span className="ksw-seg-count">{aliveMembers.length}</span>
          </span>
        ),
      },
      {
        value: 'graph',
        label: t('swarm.tabs.graph'),
      },
    ],
    [t, snapshot?.posts.length, aliveMembers.length],
  )

  if (!ctx.hasSwarm) {
    return (
      <div className="ksw-root">
        <div className="ksw-empty">{t('swarm.empty.noSwarm')}</div>
      </div>
    )
  }

  if (!snapshot) {
    return (
      <div className="ksw-root">
        <div className="ksw-empty flex items-center justify-center gap-2">
          <Spinner className="size-3.5" />
          <span>{t('swarm.empty.loading')}</span>
        </div>
      </div>
    )
  }

  const totalTasks = snapshot.overview.totalCount
  const doneTasks = snapshot.overview.doneCount
  const pct = totalTasks > 0 ? Math.min(100, Math.round((doneTasks / totalTasks) * 100)) : 0
  const statusTone =
    snapshot.status === 'done' ? 'ok' : snapshot.status === 'active' ? 'accent' : 'muted'
  const statusLabel =
    snapshot.status === 'done'
      ? t('swarm.status.done')
      : snapshot.status === 'active'
        ? t('swarm.status.live')
        : t('swarm.status.idle')

  return (
    <div className="ksw-root" data-swarm-pane={swarmId}>
      <div className="ksw-head">
        <div className="ksw-head__row">
          <div className="ksw-head__title-wrap">
            <Glyph icon={SWARM_ICON} size={15} className="shrink-0 text-control-on" />
            <h2 className="ksw-head__title" title={snapshot.title || t('swarm.untitled')}>
              {snapshot.title || t('swarm.untitled')}
            </h2>
          </div>
          <div className="ksw-head__meta">
            <span className={`ksw-badge ksw-badge--${statusTone}`}>
              <span
                className={
                  snapshot.status === 'done'
                    ? 'ksw-dot ksw-dot--ok'
                    : snapshot.status === 'active'
                      ? 'ksw-dot ksw-dot--live ksw-dot--pulse'
                      : 'ksw-dot ksw-dot--muted'
                }
              />
              {statusLabel}
            </span>
            <span className="ksw-head__counts">
              {t('swarm.counts', { active: activeCount, standby: standbyCount })}
            </span>
          </div>
        </div>

        {(snapshot.overview.goal || totalTasks > 0 || snapshot.overview.streams.length > 0) && (
          <div className="ksw-overview">
            <div className="ksw-overview__top">
              <span
                className="ksw-overview__goal"
                title={snapshot.overview.goal || snapshot.title || t('swarm.overviewFallback')}
              >
                {snapshot.overview.goal || snapshot.title || t('swarm.overviewFallback')}
              </span>
              {totalTasks > 0 && (
                <span className="ksw-overview__ratio">
                  {t('swarm.progressRatio', { done: doneTasks, total: totalTasks })}
                </span>
              )}
            </div>
            {totalTasks > 0 && (
              <div
                className="ksw-progress-track"
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="ksw-progress-fill"
                  data-done={doneTasks >= totalTasks ? 'true' : undefined}
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
            {snapshot.overview.streams.length > 0 && (
              <div className="ksw-streams">
                {snapshot.overview.streams.map((stream) => {
                  const dotClass =
                    stream.status === 'done'
                      ? 'ksw-dot ksw-dot--ok'
                      : stream.status === 'active'
                        ? 'ksw-dot ksw-dot--live'
                        : 'ksw-dot ksw-dot--muted'
                  return (
                    <button
                      key={stream.id}
                      type="button"
                      className="ksw-stream-pill"
                      title={stream.goal || stream.title}
                      onClick={() => setSwarmSubTab(swarmId, 'members')}
                    >
                      <span className={dotClass} />
                      <span className="ksw-stream-pill__label">{stream.title}</span>
                      {stream.totalCount > 1 && (
                        <span>
                          {stream.doneCount}/{stream.totalCount}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        <SegmentedControl<SwarmSubTab>
          value={activeTab}
          segments={segments}
          onChange={(next) => setSwarmSubTab(swarmId, next)}
          size="small"
          className="w-full"
          aria-label={t('swarm.tabs.label')}
        />
      </div>

      {activeTab === 'board' ? (
        <SwarmBoardView snapshot={snapshot} ctx={ctx} maximized={maximized} />
      ) : activeTab === 'members' ? (
        <SwarmMembersView snapshot={snapshot} ctx={ctx} />
      ) : (
        <SwarmGraphView snapshot={snapshot} />
      )}
    </div>
  )
}

export default SwarmPane
