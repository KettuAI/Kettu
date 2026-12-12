import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { PauseIcon, PlayIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SwarmSnapshot } from '@shared/swarm'
import { Glyph } from '@renderer/features/shell/glyph'
import { SwarmPostCopyButton, SwarmPostRichBody } from './swarm-board-view'
import { buildSwarmGraph, formatSwarmPostTime } from './swarm-model'
import { requestSwarmPostJump } from './swarm-store'

/** 回放自动步进间隔（毫秒）。 */
const REPLAY_INTERVAL_MS = 1100

/**
 * Swarm `@mention` 有向协作拓扑图：
 * 边粗细与计数反映互动频次，点击节点聚焦高亮关联连线；
 * 顶部提供播放/暂停回放、`#1..#N` 时间轴滑块与 Live 按钮，下方联动展示当前回放步帖子原文。
 */
export function SwarmGraphView({ snapshot }: { snapshot: SwarmSnapshot }) {
  const { t } = useTranslation('session')
  const markerBaseId = useId().replace(/:/g, '')
  const arrowId = `ksw-arr-${markerBaseId}`
  const arrowHiId = `ksw-arr-hi-${markerBaseId}`

  const maxSeq = useMemo(
    () => snapshot.posts.reduce((best, p) => (p.seq > best ? p.seq : best), 0),
    [snapshot.posts],
  )
  // `replaySeq === null` 表示处于实时 Live 模式，始终追踪最新帖子。
  const [replaySeq, setReplaySeq] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [focusNode, setFocusNode] = useState<string | null>(null)
  const replayBodyRef = useRef<HTMLDivElement>(null)

  const currentSeq =
    replaySeq === null ? maxSeq : Math.min(Math.max(1, replaySeq), Math.max(1, maxSeq))
  const isLive = replaySeq === null || currentSeq >= maxSeq

  useEffect(() => {
    if (!playing || maxSeq <= 1) return
    const timer = setInterval(() => {
      setReplaySeq((prev) => {
        const cur = prev === null ? 1 : prev
        if (cur >= maxSeq) {
          setPlaying(false)
          return null
        }
        return cur + 1
      })
    }, REPLAY_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [playing, maxSeq])

  const graph = useMemo(
    () => buildSwarmGraph(snapshot, currentSeq, focusNode),
    [snapshot, currentSeq, focusNode],
  )

  const currentPostSeq = graph.currentPost?.seq ?? null
  useEffect(() => {
    if (replayBodyRef.current) replayBodyRef.current.scrollTop = 0
  }, [currentPostSeq])

  const handleMentionClick = useCallback(
    (target: string) => {
      if (!graph.nodes.some((node) => node.id === target)) return
      setFocusNode((prev) => (prev === target ? null : target))
    },
    [graph.nodes],
  )

  const togglePlay = () => {
    if (maxSeq <= 1) return
    if (playing) {
      setPlaying(false)
      return
    }
    if (isLive) setReplaySeq(1)
    setPlaying(true)
  }

  const jumpLive = () => {
    setPlaying(false)
    setReplaySeq(null)
  }

  const nodeSubtitle = (node: (typeof graph.nodes)[number]) => {
    if (node.role === 'coordinator') return t('swarm.role.coordinator')
    if (node.workspaceMode === 'share' || node.workspaceMode === 'branch') {
      return t(`swarm.workspaceShort.${node.workspaceMode}`)
    }
    if (node.model) {
      return node.model.replace(/\s*\([^)]*\)\s*/g, '').slice(0, 14)
    }
    return t(`swarm.role.${node.role}`)
  }

  if (graph.nodes.length === 0) {
    return (
      <div className="ksw-body">
        <div className="ksw-empty">{t('swarm.graph.empty')}</div>
      </div>
    )
  }

  return (
    <div className="ksw-graph-wrap">
      {maxSeq > 0 && (
        <div className="ksw-graph-controls">
          <button type="button" className="ksw-btn" disabled={maxSeq <= 1} onClick={togglePlay}>
            <Glyph icon={playing ? PauseIcon : PlayIcon} size={12} />
            <span>{playing ? t('swarm.graph.pause') : t('swarm.graph.replay')}</span>
          </button>
          <input
            type="range"
            className="ksw-graph-slider"
            min={1}
            max={Math.max(1, maxSeq)}
            value={Math.max(1, currentSeq)}
            aria-label={t('swarm.graph.timeline')}
            onChange={(event) => {
              setPlaying(false)
              const next = Number(event.target.value)
              setReplaySeq(next >= maxSeq ? null : next)
            }}
          />
          <span className="ksw-graph-seq">
            #{graph.effectiveSeq}/{graph.maxSeq}
          </span>
          <button
            type="button"
            className={isLive ? 'ksw-btn ksw-btn--soft' : 'ksw-btn'}
            onClick={jumpLive}
          >
            {t('swarm.graph.live')}
          </button>
        </div>
      )}

      <div className="ksw-graph-canvas">
        <svg
          viewBox={`0 0 ${graph.width} ${graph.height}`}
          role="img"
          aria-label={t('swarm.graph.ariaLabel')}
        >
          <defs>
            <marker
              id={arrowId}
              viewBox="0 0 10 10"
              refX="26"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--border-strong)" />
            </marker>
            <marker
              id={arrowHiId}
              viewBox="0 0 10 10"
              refX="26"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--control-on)" />
            </marker>
          </defs>

          {graph.edges.map((edge) => {
            const stroke = edge.isLatest ? 'var(--control-on)' : 'var(--border-strong)'
            const width = Math.min(1.3 + edge.count * 0.7, 3.6)
            return (
              <g key={edge.key} opacity={edge.dimmed ? 0.2 : 1}>
                <path
                  d={`M ${edge.fromX} ${edge.fromY} Q ${edge.controlX} ${edge.controlY} ${edge.toX} ${edge.toY}`}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={width}
                  markerEnd={`url(#${edge.isLatest ? arrowHiId : arrowId})`}
                />
                <circle
                  cx={edge.controlX}
                  cy={edge.controlY}
                  r="9"
                  fill="var(--bg-app)"
                  stroke={stroke}
                  strokeWidth="1"
                />
                <text
                  x={edge.controlX}
                  y={edge.controlY + 3.5}
                  textAnchor="middle"
                  fontSize="9.5"
                  fontWeight="600"
                  fill={edge.isLatest ? 'var(--control-on)' : 'var(--text-secondary)'}
                >
                  {edge.count}
                </text>
              </g>
            )
          })}

          {graph.nodes.map((node) => {
            const isWorking = node.state === 'working'
            const border = node.highlighted ? 'var(--control-on)' : 'var(--border-default)'
            const labelText = node.role === 'coordinator' ? node.name : `@${node.name}`
            const displayLabel = labelText.length > 13 ? `${labelText.slice(0, 12)}…` : labelText
            return (
              <g
                key={node.id}
                className="ksw-graph-node"
                opacity={node.dimmed ? 0.35 : 1}
                onClick={() => setFocusNode((prev) => (prev === node.id ? null : node.id))}
              >
                {isWorking && (
                  <rect
                    x={node.x - 50}
                    y={node.y - 23}
                    width="100"
                    height="46"
                    rx="12"
                    fill="var(--control-on-tint)"
                  />
                )}
                <rect
                  x={node.x - 46}
                  y={node.y - 19}
                  width="92"
                  height="38"
                  rx="10"
                  fill="var(--bg-surface)"
                  stroke={border}
                  strokeWidth={node.highlighted ? 1.5 : 1}
                />
                <text
                  x={node.x}
                  y={node.y - 2}
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight="600"
                  fill="var(--text-primary)"
                >
                  {displayLabel}
                </text>
                <text
                  x={node.x}
                  y={node.y + 12}
                  textAnchor="middle"
                  fontSize="9.5"
                  fill="var(--text-tertiary)"
                >
                  {nodeSubtitle(node)}
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      {graph.currentPost ? (
        <div className="ksw-graph-replay">
          <div className="ksw-graph-replay__head">
            <span className="ksw-graph-replay__who">
              #{graph.currentPost.seq} @{graph.currentPost.agent}
            </span>
            <div className="ksw-graph-replay__acts">
              <span className="ksw-graph-replay__hint">
                {formatSwarmPostTime(graph.currentPost.time)}
                {focusNode ? ` · @${focusNode}` : ` · ${t('swarm.graph.nodeHint')}`}
              </span>
              <SwarmPostCopyButton text={graph.currentPost.text} />
              <button
                type="button"
                className="ksw-btn"
                onClick={() => requestSwarmPostJump(snapshot.swarmId, graph.currentPost!.seq)}
              >
                {t('swarm.graph.viewInBoard')}
              </button>
            </div>
          </div>
          <div ref={replayBodyRef} className="ksw-graph-replay__body">
            <SwarmPostRichBody
              text={graph.currentPost.text}
              onMentionClick={handleMentionClick}
              onRefClick={(seq) => requestSwarmPostJump(snapshot.swarmId, seq)}
            />
          </div>
        </div>
      ) : (
        <div className="ksw-empty">{t('swarm.graph.noPosts')}</div>
      )}
    </div>
  )
}
