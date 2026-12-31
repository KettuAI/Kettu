import { memo, useRef, useState } from 'react'
import { ArrowTurnDownIcon, Copy01Icon, Tick02Icon, Undo03Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { splitLeadingThinking } from '@shared/leading-thinking'
import { userEditPlacement } from '@shared/rewind'
import type { FromDevice, StopReason, UserContent } from '@shared/thread'
import { withoutReplyCards } from '@shared/reply-cards'
import { forkSession } from '@renderer/app/actions'
import { MessageActions } from '@renderer/components/affect/message-actions'
import { ForkIcon } from '@renderer/components/fork-icon'
import { Spinner } from '@renderer/components/ui/spinner'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { Glyph } from '@renderer/features/shell/glyph'
import { MessageSlot } from '@renderer/features/slots/message-slot'
import { bringBack } from '@renderer/features/side-window/side-actions'
import { useSideChat } from '@renderer/features/side-window/side-context'
import { BringBack, HeldBack, SideReplyMeta } from '@renderer/features/side-window/side-lazy'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { hostOfSession } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { useReplyHover } from '../reply-hover'
import { lastUserEntryId } from '../turn-phase'
import { useEntry, useEntryAnimation } from '../use-thread'
import { ChangesCard } from './changes-card'
import { useEditable, useEditFrom, useSteeredEditable } from './edit-from-here'
import { forkBlocked, forkEntry, isCarriedForkEntry } from './helpers'
import { MessageTime } from './message-time'
import { ThemedReplyFooter } from './themed-reply-footer'
import { completedTurnDuration, turnEndTagText } from './turn-end'
import { TurnEndTag } from './turn-end-tag'
import { TurnUsageTrigger } from './turn-usage'
import { userText } from './user-text'

const COPY_ICON = { copy: <Glyph icon={Copy01Icon} />, copied: <Glyph icon={Tick02Icon} /> }

/** Message Actions' words for Copy. */
function useCopyLabels(copyMessage: string) {
  const { t } = useTranslation('common')
  return { copy: t('actions.copy'), copied: t('actions.copied'), copyMessage }
}

/**
 * Under a message you sent, while the pointer is on it: the paired device (if sent from another
 * device), the time, Edit from here where the message can be edited from, and Copy. A last turn
 * cancelled before any reply shows Edit beside its end instead of in the hover actions. A message
 * steered into a turn that can be edited from shows Edit disabled, with the message to edit instead.
 */
export function UserActions({
  sessionId,
  entryId,
  content,
  at,
  device,
  steered,
  notice,
  end,
}: {
  sessionId: string
  entryId: string
  content: readonly UserContent[]
  at?: number
  device?: FromDevice
  steered?: boolean
  /** A card or a terminal wrote it for the user, as a notice to the agent. */
  notice?: boolean
  /** How the turn ended, when it got no reply: it stands in this row, the actions left of it. */
  end?: { stopReason: StopReason; durationMs: number }
}) {
  const { t } = useTranslation('session')
  const labels = useCopyLabels(t('userActions.copyMessage'))
  const editable = useEditable(sessionId, entryId)
  const showSteeredEdit = useSteeredEditable(sessionId, entryId) && !notice
  const edit = useEditFrom(sessionId, entryId)
  // Its first question is the fork itself, and a side chat is short: a new one starts over.
  const inSide = useSideChat() !== null
  const [timeOpen, setTimeOpen] = useState(false)
  const row = useRef<HTMLSpanElement>(null)
  const cancelled = useRef<HTMLButtonElement>(null)
  // Only the last turn's message stands for a cancelled turn still waiting to be written again.
  const lastTurn = useThreadsStore((s) => lastUserEntryId(s.replicas[sessionId]?.state) === entryId)
  const { showCancelledEdit, showHoverEdit, keepHoverRowOpen } = userEditPlacement({
    editable: editable && !inSide,
    lastTurn,
    stopReason: end?.stopReason,
    popoverOpen: edit.open,
  })
  // A message from a paired device names it on hover; the host's own windows send unmarked ones.
  const deviceLabel = device ? t('userEntry.device', { device: device.name }) : null
  const steeredNode = steered ? (
    <span className="inline-flex shrink-0 items-center gap-1">
      <HugeiconsIcon
        icon={ArrowTurnDownIcon}
        aria-hidden
        strokeWidth={1.9}
        className="size-3 -scale-x-100"
      />
      {t('userActions.steered')}
    </span>
  ) : null
  const meta = (
    <span
      ref={row}
      className="ks-user__meta"
      data-open={keepHoverRowOpen || timeOpen ? '' : undefined}
    >
      {steeredNode && !deviceLabel && steeredNode}
      {deviceLabel ? (
        <span className="ks-user__meta-text">
          {steeredNode && (
            <>
              {steeredNode}
              <span className="ks-user__sep" aria-hidden>
                {' · '}
              </span>
            </>
          )}
          <span className="ks-user__device" title={deviceLabel}>
            {deviceLabel}
          </span>
          {at !== undefined && (
            <span className="ks-user__sep" aria-hidden>
              {' · '}
            </span>
          )}
          {at !== undefined && (
            <MessageTime at={at} format="long" className="shrink-0" onOpenChange={setTimeOpen} />
          )}
        </span>
      ) : (
        at !== undefined && (
          <MessageTime at={at} format="long" className="shrink-0" onOpenChange={setTimeOpen} />
        )
      )}
      <MessageActions
        quiet={false}
        text={userText(content)}
        actions={['copy']}
        label={t('userActions.label')}
        labels={labels}
        copyIcon={COPY_ICON}
        leadingActions={
          showHoverEdit
            ? [
                {
                  key: 'edit',
                  tip: t('userActions.edit'),
                  label: t('userActions.edit'),
                  icon: <Glyph icon={Undo03Icon} />,
                  onClick: () =>
                    edit.start(row.current?.querySelector('.ui-mac__btn--edit') ?? null),
                },
              ]
            : showSteeredEdit
              ? [
                  {
                    key: 'steered',
                    tip: t('userActions.editSteered'),
                    label: t('userActions.editSteered'),
                    icon: <Glyph icon={Undo03Icon} />,
                    disabled: true,
                  },
                ]
              : []
        }
        slot={<MessageSlot sessionId={sessionId} from="user" text={() => userText(content)} />}
      />
      {edit.popover}
    </span>
  )
  if (!end) return meta
  return (
    <span className="ks-user__foot">
      {meta}
      <TurnEndTag stopReason={end.stopReason} durationMs={end.durationMs} className="shrink-0" />
      {showCancelledEdit && (
        <button
          ref={cancelled}
          type="button"
          className="ks-user__edit"
          onClick={() => edit.start(cancelled.current)}
        >
          {t('userActions.editShort')}
        </button>
      )}
    </span>
  )
}

/**
 * Under a turn's reply: the files the turn changed, how the turn ended when it did not end on its
 * own, then Copy for the turn's messages, Fork where the agent can fork from it, and the merged
 * timestamp and turn duration on hover or focus.
 */
export const ReplyFooter = memo(
  function ReplyFooter({
    replyKey,
    sessionId,
    projectPath,
    agentIds,
    toolIds,
    endId,
    latest,
  }: {
    replyKey: string
    sessionId: string
    projectPath: string
    agentIds: string[]
    toolIds: string[]
    endId: string | null
    latest: boolean
  }) {
    const { t } = useTranslation('session')
    const themed = useThemeComponent('thread.footer')
    const lastId = agentIds.at(-1)!
    const end = useEntry(sessionId, endId ?? '', 'turn_end')
    const animation = useEntryAnimation(sessionId, endId ?? lastId)
    const at = useThreadsStore((s) => {
      const entry = s.replicas[sessionId]?.state?.byId[lastId]
      return entry?.kind === 'agent' ? entry.at : undefined
    })
    // The session's view changes on most patches of a running turn, so take only what is shown.
    const session = useThreadsStore(
      useShallow((s) => {
        const view = s.replicas[sessionId]?.state?.session
        return view
          ? {
              agentId: view.agentId,
              projectPath: view.projectPath,
              origin: view.origin,
              blocked: forkBlocked(view.status),
            }
          : null
      }),
    )
    const forkAt = useAgentsStore((s) =>
      session
        ? forkEntry(
            { latest, agentIds },
            agentsOn(s, hostOfSession(session)).byId[session.agentId]?.capabilities,
          )
        : null,
    )
    const forkCarried = useAgentsStore((s) =>
      session
        ? isCarriedForkEntry(
            { latest, agentIds },
            agentsOn(s, hostOfSession(session)).byId[session.agentId]?.capabilities,
          )
        : false,
    )
    const [forking, setForking] = useState(false)
    const [costOpen, setCostOpen] = useState(false)
    const [timeOpen, setTimeOpen] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const hovered = useReplyHover((s) => s.key === replyKey)
    const labels = useCopyLabels(t('replyFooter.copyReply'))
    // Joined when copied, not on every change of the thread.
    const replyText = () => {
      const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
      return agentIds
        .map((id) => {
          const entry = byId?.[id]
          return entry?.kind === 'agent'
            ? withoutReplyCards(splitLeadingThinking(entry.markdown).body).trim()
            : ''
        })
        .filter(Boolean)
        .join('\n\n')
    }
    const fork = async () => {
      setForking(true)
      setError(null)
      try {
        await forkSession(sessionId, forkAt ?? undefined)
      } catch (e) {
        setError(errorMessage(e))
      } finally {
        setForking(false)
      }
    }
    const sideChat = useSideChat()
    const inSide = sideChat !== null
    const showFork = forkAt !== null && session?.origin === 'user' && !inSide
    const blocked = session?.blocked ?? false
    const forkLabel = forking
      ? t('replyFooter.forking')
      : blocked
        ? t('replyFooter.forkNotReady')
        : forkCarried
          ? t('replyFooter.forkCarried')
          : t('replyFooter.fork')

    const completedDuration = completedTurnDuration(end, at)
    const turnUsage = end?.usage && end.usage.models.length > 0 && !inSide ? end.usage : null
    const hostId = session ? hostOfSession(session) : null
    const metaNode = inSide ? (
      end !== undefined || at !== undefined ? (
        <SideReplyMeta
          sessionId={sessionId}
          end={end}
          at={at}
          completedDuration={completedDuration}
          onTimeOpenChange={setTimeOpen}
        />
      ) : null
    ) : at !== undefined || completedDuration !== null ? (
      <span className="ks-reply-foot__meta tabular">
        {at !== undefined && (
          <MessageTime at={at} format="medium" capitalize onOpenChange={setTimeOpen} />
        )}
        {at !== undefined && completedDuration && (
          <span className="ks-reply-foot__sep" aria-hidden>
            {' · '}
          </span>
        )}
        {completedDuration && (
          <span className="ks-reply-foot__duration" title={completedDuration.title}>
            {completedDuration.label}
          </span>
        )}
      </span>
    ) : null
    const after =
      metaNode || turnUsage ? (
        turnUsage ? (
          <span className="ks-reply-foot__tail">
            {metaNode}
            {metaNode && (
              <span className="ks-reply-foot__sep" aria-hidden>
                {' · '}
              </span>
            )}
            <TurnUsageTrigger
              usage={turnUsage}
              agentId={session?.agentId ?? null}
              hostId={hostId}
              open={costOpen}
              onOpenChange={setCostOpen}
            />
          </span>
        ) : (
          metaNode
        )
      ) : undefined
    const shown = inSide || hovered || forking || costOpen || timeOpen
    const changes = toolIds.length > 0 && (
      <ChangesCard sessionId={sessionId} projectPath={projectPath} toolIds={toolIds} />
    )
    const slot = <MessageSlot sessionId={sessionId} from="agent" text={replyText} />
    const own = (
      <>
        {inSide && latest && <HeldBack sessionId={sessionId} replyId={lastId} />}
        {end && end.stopReason !== 'end_turn' && (
          <TurnEndTag
            stopReason={end.stopReason}
            durationMs={end.durationMs}
            className={animation}
          />
        )}
        <div className={cn('ks-reply-foot', animation)} data-shown={shown ? '' : undefined}>
          <div className="ks-reply-foot__actions">
            {sideChat && (
              <BringBack
                onClick={() => bringBack(sessionId, replyText(), 'answer', sideChat.place)}
              />
            )}
            <MessageActions
              quiet={false}
              onCopy={() => copyOrTell(replyText())}
              actions={['copy']}
              label={t('replyFooter.label')}
              labels={labels}
              copyIcon={COPY_ICON}
              extraActions={
                showFork
                  ? [
                      {
                        key: 'fork',
                        tip: forkLabel,
                        label: forkLabel,
                        icon: forking ? <Spinner /> : <ForkIcon />,
                        disabled: forking || blocked,
                        onClick: () => void fork(),
                      },
                    ]
                  : []
              }
              slot={slot}
              after={after}
            />
          </div>
          {error && (
            <span className="ml-2 min-w-0 truncate text-danger" title={error}>
              {error}
            </span>
          )}
        </div>
      </>
    )
    return (
      <>
        {changes}
        {themed ? (
          <ThemedReplyFooter
            of={themed}
            shown={shown}
            at={at}
            took={completedDuration?.label}
            ended={
              end && end.stopReason !== 'end_turn'
                ? turnEndTagText(end.stopReason, end.durationMs)
                : null
            }
            error={error}
            text={replyText}
            fork={
              showFork
                ? {
                    label: forkLabel,
                    tip: forkLabel,
                    disabled: forking || blocked,
                    onPress: () => void fork(),
                  }
                : null
            }
            forking={forking}
            usage={turnUsage}
            agentId={session?.agentId ?? null}
            hostId={hostId}
            costOpen={costOpen}
            onCostOpenChange={setCostOpen}
            className={animation}
            plugins={
              <MessageActions
                quiet={false}
                actions={[]}
                label={t('replyFooter.label')}
                slot={slot}
              />
            }
            fallback={own}
          />
        ) : (
          own
        )}
      </>
    )
  },
  (a, b) =>
    a.replyKey === b.replyKey &&
    a.sessionId === b.sessionId &&
    a.projectPath === b.projectPath &&
    a.endId === b.endId &&
    a.latest === b.latest &&
    sameIds(a.agentIds, b.agentIds) &&
    sameIds(a.toolIds, b.toolIds),
)

const sameIds = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i])
