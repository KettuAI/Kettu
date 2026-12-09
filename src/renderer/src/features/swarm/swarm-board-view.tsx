import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Cancel01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SwarmPost, SwarmSnapshot } from '@shared/swarm'
import { Switch } from '@renderer/components/ui/switch'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  filterSwarmPosts,
  findFirstUnreadSeq,
  formatSwarmPostTime,
  parsePostRichBlocks,
} from './swarm-model'
import { setSwarmSelectedSeq, useSwarmUiStore } from './swarm-store'
import type { SwarmContextValue } from './use-swarm'

/** 渲染单条帖子的富文本正文：支持代码块、行内代码、点击 `@mention` 过滤与点击 `#seq` 锚点定位。 */
export function SwarmPostRichBody({
  text,
  onMentionClick,
  onRefClick,
}: {
  text: string
  onMentionClick?: (target: string) => void
  onRefClick?: (seq: number) => void
}) {
  const blocks = useMemo(() => parsePostRichBlocks(text), [text])
  return (
    <div className="ksw-post__body">
      {blocks.map((block, blockIdx) => {
        if (block.type === 'code') {
          return (
            <pre key={blockIdx} className="ksw-post__code">
              <code>{block.content}</code>
            </pre>
          )
        }
        return (
          <p key={blockIdx} className="ksw-post__prose">
            {block.tokens.map((token, tokIdx) => {
              if (token.type === 'text') return <Fragment key={tokIdx}>{token.text}</Fragment>
              if (token.type === 'code') {
                return (
                  <code key={tokIdx} className="ksw-inline-code">
                    {token.text}
                  </code>
                )
              }
              if (token.type === 'tag') {
                return (
                  <span
                    key={tokIdx}
                    className={`ksw-badge ksw-badge--sm ${token.kind === 'done' ? 'ksw-badge--ok' : 'ksw-badge--fox'}`}
                  >
                    {token.kind}
                  </span>
                )
              }
              if (token.type === 'mention') {
                return (
                  <button
                    key={tokIdx}
                    type="button"
                    className="ksw-mention"
                    onClick={(event) => {
                      event.stopPropagation()
                      onMentionClick?.(token.target)
                    }}
                  >
                    {token.raw}
                  </button>
                )
              }
              return (
                <button
                  key={tokIdx}
                  type="button"
                  className="ksw-seq-ref"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRefClick?.(token.seq)
                  }}
                >
                  {token.raw}
                </button>
              )
            })}
          </p>
        )
      })}
    </div>
  )
}

/**
 * Swarm 共享消息板动态流视图：
 * 支持多频道筛选、关键词搜索、成员过滤、Kettu 蓝自动跟随开关、「新消息」分割线、
 * `#seq` 锚点定位闪烁高亮，以及宽屏放大下的左右双栏详览布局。
 */
export function SwarmBoardView({
  snapshot,
  ctx,
  maximized,
}: {
  snapshot: SwarmSnapshot
  ctx: SwarmContextValue
  maximized: boolean
}) {
  const { t } = useTranslation('session')
  const [channel, setChannel] = useState<string>('all')
  const [memberFilter, setMemberFilter] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [follow, setFollow] = useState(true)
  const [flashSeq, setFlashSeq] = useState<number | null>(null)

  const feedRef = useRef<HTMLDivElement>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const selectedSeq = useSwarmUiStore(
    (s) => s.selectedSeqBySwarm[snapshot.swarmId] ?? snapshot.posts.at(-1)?.seq ?? null,
  )
  const jumpRequest = useSwarmUiStore((s) => s.jumpRequest)
  const handledJumpNonceRef = useRef(0)

  // 当前所选频道在快照更新后若已不存在则回退到全频道。
  const effectiveChannel =
    channel === 'all' || snapshot.channels.includes(channel) ? channel : 'all'

  const filtered = useMemo(
    () =>
      filterSwarmPosts(snapshot.posts, {
        channel: effectiveChannel,
        member: memberFilter,
        search,
      }),
    [snapshot.posts, effectiveChannel, memberFilter, search],
  )

  const currentMember = useMemo(
    () =>
      ctx.currentMemberName
        ? (snapshot.members.find(
            (m) => m.name.toLowerCase() === ctx.currentMemberName!.toLowerCase(),
          ) ?? null)
        : null,
    [snapshot.members, ctx.currentMemberName],
  )
  const firstUnreadSeq = useMemo(
    () => findFirstUnreadSeq(filtered, currentMember?.lastReadSeq),
    [filtered, currentMember?.lastReadSeq],
  )

  const jumpToSeq = useCallback(
    (seq: number) => {
      // 若原帖被当前筛选隐藏，则自动放宽筛选确保能定位到目标帖子。
      const visibleNow = filtered.some((p) => p.seq === seq)
      if (!visibleNow) {
        setChannel('all')
        setMemberFilter(null)
        setSearch('')
      }
      setFollow(false)
      setSwarmSelectedSeq(snapshot.swarmId, seq)
      setFlashSeq(seq)
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
      flashTimerRef.current = setTimeout(() => setFlashSeq(null), 1500)
      requestAnimationFrame(() => {
        const el = feedRef.current?.querySelector<HTMLElement>(`[data-post-seq="${seq}"]`)
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    },
    [filtered, snapshot.swarmId],
  )

  useEffect(
    () => () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    },
    [],
  )

  // 响应外部（如协作图或线程工具行）发起的一次性 `#seq` 定位跳转。
  useEffect(() => {
    if (!jumpRequest || jumpRequest.swarmId !== snapshot.swarmId) return
    if (jumpRequest.nonce === handledJumpNonceRef.current) return
    handledJumpNonceRef.current = jumpRequest.nonce
    jumpToSeq(jumpRequest.seq)
  }, [jumpRequest, snapshot.swarmId, jumpToSeq])

  // 自动跟随开启且收到新帖子时平滑滚动至底部。
  const lastPostSeq = filtered.at(-1)?.seq ?? 0
  useEffect(() => {
    if (!follow || flashSeq !== null) return
    const el = feedRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [follow, lastPostSeq, flashSeq])

  const handleMentionClick = useCallback(
    (target: string) => {
      if (target.startsWith('#')) {
        const ch = target.slice(1)
        if (snapshot.channels.includes(ch)) setChannel(ch)
        return
      }
      if (target === 'all') return
      setMemberFilter((prev) => (prev === target ? null : target))
    },
    [snapshot.channels],
  )

  const selectedPost: SwarmPost | null = useMemo(() => {
    if (selectedSeq !== null) {
      const found = snapshot.posts.find((p) => p.seq === selectedSeq)
      if (found) return found
    }
    return filtered.at(-1) ?? snapshot.posts.at(-1) ?? null
  }, [selectedSeq, snapshot.posts, filtered])

  const selectedAuthorMember = useMemo(
    () =>
      selectedPost
        ? (snapshot.members.find(
            (m) => m.name.toLowerCase() === selectedPost.agent.toLowerCase(),
          ) ?? null)
        : null,
    [selectedPost, snapshot.members],
  )

  const showChannels = snapshot.channels.length > 1

  const renderKindBadge = (post: SwarmPost) => {
    if (post.kind === 'brief') {
      return (
        <span className="ksw-badge ksw-badge--sm ksw-badge--purple">
          {t('swarm.postKind.brief')}
        </span>
      )
    }
    if (post.kind === 'done') {
      return (
        <span className="ksw-badge ksw-badge--sm ksw-badge--ok">{t('swarm.postKind.done')}</span>
      )
    }
    if (post.kind === 'stall') {
      return (
        <span className="ksw-badge ksw-badge--sm ksw-badge--fox">{t('swarm.postKind.stall')}</span>
      )
    }
    return null
  }

  return (
    <div className={maximized ? 'ksw-body ksw-body--split' : 'ksw-body'}>
      <div className="ksw-col">
        <div className="ksw-toolbar">
          <div className="ksw-toolbar__row">
            <label className="ksw-search">
              <Glyph icon={Search01Icon} size={13} className="shrink-0" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('swarm.board.searchPlaceholder')}
                aria-label={t('swarm.board.searchPlaceholder')}
              />
            </label>
            <label className="ksw-follow" title={t('swarm.board.followTooltip')}>
              <span>{t('swarm.board.follow')}</span>
              <Switch
                size="sm"
                checked={follow}
                onCheckedChange={(checked) => setFollow(checked)}
                aria-label={t('swarm.board.follow')}
              />
            </label>
          </div>

          {(showChannels || memberFilter) && (
            <div className="ksw-channels">
              {showChannels && (
                <>
                  <button
                    type="button"
                    className="ksw-chip-btn"
                    aria-pressed={effectiveChannel === 'all'}
                    onClick={() => setChannel('all')}
                  >
                    {t('swarm.board.allChannels')}
                  </button>
                  {snapshot.channels.map((ch) => (
                    <button
                      key={ch}
                      type="button"
                      className="ksw-chip-btn"
                      aria-pressed={effectiveChannel === ch}
                      onClick={() => setChannel(ch)}
                    >
                      #{ch}
                    </button>
                  ))}
                </>
              )}
              {memberFilter && (
                <button
                  type="button"
                  className="ksw-chip-btn"
                  aria-pressed="true"
                  onClick={() => setMemberFilter(null)}
                >
                  <span>{t('swarm.board.memberFilter', { name: memberFilter })}</span>
                  <Glyph icon={Cancel01Icon} size={11} />
                </button>
              )}
            </div>
          )}
        </div>

        <div ref={feedRef} className="ksw-feed" data-swarm-feed="">
          {filtered.length === 0 ? (
            <div className="ksw-empty">{t('swarm.board.empty')}</div>
          ) : (
            filtered.map((post) => {
              const isSelected = selectedPost?.seq === post.seq
              const isFlashing = flashSeq === post.seq
              const timeText = formatSwarmPostTime(post.time)
              return (
                <Fragment key={post.seq}>
                  {firstUnreadSeq === post.seq && (
                    <div className="ksw-new-divider" role="separator">
                      {t('swarm.board.newMessages')}
                    </div>
                  )}
                  <article
                    className="ksw-post"
                    data-post-seq={post.seq}
                    data-selected={isSelected ? 'true' : undefined}
                    data-flash={isFlashing ? 'true' : undefined}
                    onClick={() => setSwarmSelectedSeq(snapshot.swarmId, post.seq)}
                  >
                    <div className="ksw-post__head">
                      <div className="ksw-post__who">
                        <span className="ksw-post__seq">#{post.seq}</span>
                        <span className="ksw-post__author">@{post.agent}</span>
                        {(showChannels || post.channel !== 'general') && (
                          <span className="ksw-badge ksw-badge--sm ksw-badge--muted">
                            #{post.channel}
                          </span>
                        )}
                        {renderKindBadge(post)}
                      </div>
                      {timeText && <span className="ksw-post__time">{timeText}</span>}
                    </div>
                    <SwarmPostRichBody
                      text={post.text}
                      onMentionClick={handleMentionClick}
                      onRefClick={jumpToSeq}
                    />
                  </article>
                </Fragment>
              )
            })
          )}
        </div>
      </div>

      {maximized && selectedPost && (
        <aside className="ksw-detail" aria-label={t('swarm.board.detailTitle')}>
          <div className="ksw-detail__head">
            <div className="ksw-detail__who">
              <span className="ksw-badge ksw-badge--accent">#{selectedPost.seq}</span>
              <span className="ksw-post__author">@{selectedPost.agent}</span>
              <span className="ksw-badge ksw-badge--sm ksw-badge--muted">
                #{selectedPost.channel}
              </span>
              {renderKindBadge(selectedPost)}
            </div>
            {selectedPost.time && (
              <span className="ksw-post__time">{formatSwarmPostTime(selectedPost.time)}</span>
            )}
          </div>

          <SwarmPostRichBody
            text={selectedPost.text}
            onMentionClick={handleMentionClick}
            onRefClick={jumpToSeq}
          />

          <div className="ksw-detail__actions">
            {selectedAuthorMember && (
              <button
                type="button"
                className="ksw-btn ksw-btn--soft"
                onClick={() => ctx.openMemberSession(selectedAuthorMember)}
              >
                {t('swarm.members.openSession')}
              </button>
            )}
            <button
              type="button"
              className="ksw-btn"
              onClick={() => setMemberFilter(selectedPost.agent.toLowerCase())}
            >
              {t('swarm.board.filterByAuthor', { name: selectedPost.agent })}
            </button>
          </div>
        </aside>
      )}
    </div>
  )
}
