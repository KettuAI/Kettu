// Writing to an external Bot: the composer under a conversation, and the page of a new one. What is
// sent is the user's words and pictures alone, so it has no agent, model, permission mode or tools.

import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { ImageAdd02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { BotChat, BotView } from '@shared/bots'
import { EXTERNAL_ABILITIES, EXTERNAL_NAMES, type ExternalProvider } from '@shared/external-bots'
import { timedOut } from '@shared/pending-send'
import { resolveBotEmptyComposerTarget } from '@shared/sidebar-drafts'
import { isPlainEscapeEvent } from '@shared/shortcuts'
import type { UserContent } from '@shared/thread'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { ExternalMark } from '@renderer/components/agents/marks/external-service'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { DropOverlay } from '@renderer/features/session/attachments/drop-overlay'
import { useFileDrop } from '@renderer/features/session/attachments/use-file-drop'
import {
  attachmentContent,
  attachmentsBlock,
} from '@renderer/features/session/composer/attachments'
import {
  cancelTurnWithRestore,
  useSessionStopping,
} from '@renderer/features/session/composer/cancel-restore'
import { ComposerQueueSlot } from '@renderer/features/session/composer/composer'
import { draftSend, keepDraftSend } from '@renderer/features/session/composer/draft-send'
import { hasMessage } from '@renderer/features/session/composer/drafts'
import { SendButton, StopButton } from '@renderer/features/session/composer/send-button'
import { StartFoot } from '@renderer/features/session/composer/start-foot'
import { useBlockedEnter } from '@renderer/features/session/composer/use-blocked-enter'
import {
  useBoxText,
  usePromptBox,
  type PromptBoxState,
  type Taken,
} from '@renderer/features/session/composer/use-prompt-box'
import { useStableCallback } from '@renderer/features/session/composer/use-stable-callback'
import { FirstMessage } from '@renderer/features/session/session-states'
import { firstWaiting, pressWaitingCard } from '@renderer/features/session/waiting-card'
import {
  handleStopSessionKey,
  resetStopSessionArm,
} from '@renderer/features/session/stop-session-shortcut'
import { Glyph } from '@renderer/features/shell/glyph'
import { isPhoneWindow } from '@renderer/features/shell/narrow'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { errorMessage, host, rawBotId } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { botEmptyStartKey, useBotsStore } from '@renderer/stores/bots'
import { useSettingsStore } from '@renderer/stores/settings'
import { showSending, useThreadsStore } from '@renderer/stores/threads'
import { BotAvatar } from '../bot-avatar'
import { BotLockedComposer } from '../bot-state-banner'
import { PlainPrompt } from './prompt'

/** The words and pictures a send takes along, which is all that leaves for the account. */
function contentOf(taken: Taken): UserContent[] {
  return [
    ...(taken.prompt.trim() ? [{ type: 'text' as const, text: taken.prompt }] : []),
    ...attachmentContent(taken.held),
  ]
}

function useDestination(bot: BotView, provider: ExternalProvider): string {
  const { t } = useTranslation('bots')
  const own = bot.name.trim().toLowerCase() === EXTERNAL_NAMES[provider].toLowerCase()
  return own
    ? t(`external.composer.to.${provider}`)
    : t(`external.composer.toNamed.${provider}`, { name: bot.name })
}

/** Why what the box holds cannot go: files still being added, or ones the service takes none of. */
function useHeld(box: PromptBoxState, provider: ExternalProvider) {
  const { t } = useTranslation('bots')
  const { attachments, source } = box
  const other = attachments.some((item) => item.kind !== 'image')
  const refused = !EXTERNAL_ABILITIES[provider].images
    ? attachments.length > 0
      ? t('external.composer.textOnly', { name: EXTERNAL_NAMES[provider] })
      : null
    : other
      ? t('external.composer.imagesOnly', { name: EXTERNAL_NAMES[provider] })
      : null
  const blocked = useBoxText(box, (text) => attachmentsBlock(attachments, text)?.message ?? null)
  const held = refused ?? blocked
  return {
    held,
    adding: refused === null && attachmentsBlock(attachments, source.text)?.adding === true,
  }
}

function ExternalBox({
  bot,
  provider,
  box,
  placeholder,
  sending = false,
  running = false,
  stopping = false,
  note = null,
  send,
  onStop,
  onKey,
  isNew = false,
}: {
  bot: BotView
  provider: ExternalProvider
  box: PromptBoxState
  placeholder: string
  sending?: boolean
  /** A reply is under way: the button stops it while nothing is written. */
  running?: boolean
  stopping?: boolean
  /** What went wrong with the conversation, under the box. */
  note?: string | null
  send: () => void
  onStop?: () => void
  /** A key before the box sends on Enter; true once it was taken. */
  onKey?: (event: KeyboardEvent, holds: boolean) => boolean
  isNew?: boolean
}) {
  const { t } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const destination = useDestination(bot, provider)
  const { attachments, disabled } = box
  const { held, adding } = useHeld(box, provider)
  const holds = useBoxText(box, (text) => hasMessage(text, attachments))
  const canSend = holds && held === null && !disabled && !sending
  const enter = useBlockedEnter({
    reason: held,
    waiting: adding,
    source: box.source,
    attachments,
    send,
  })
  const images = EXTERNAL_ABILITIES[provider].images

  const onKeyDown = useStableCallback((event: KeyboardEvent) => {
    if (onKey?.(event, holds)) return
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
    if (!(sendKey === 'enter' ? !event.shiftKey : isMod(event))) return
    event.preventDefault()
    if (canSend) send()
    else if (holds) enter.enter()
  })

  let button: ReactNode
  if (running && !holds && onStop) button = <StopButton stopping={stopping} onStop={onStop} />
  else if (held !== null && holds) {
    button = (
      <Tooltip>
        <TooltipTrigger render={<span className="kettu-send-wrap" />}>
          <SendButton disabled label={t('workbench.send')} />
        </TooltipTrigger>
        <TooltipContent>{held}</TooltipContent>
      </Tooltip>
    )
  } else {
    button = (
      <SendButton
        disabled={!canSend}
        busy={sending}
        label={t('workbench.send')}
        onClick={() => send()}
      />
    )
  }

  return (
    <div
      className="kettu-composer kxb-composer"
      data-kettu-region="composer"
      data-composer=""
      data-composer-session={box.draft}
      data-text-only={images ? undefined : ''}
      data-variant={isNew ? 'new' : undefined}
    >
      <ThemeRegionBackground region="composer" />
      <ChatComposer
        field={
          <PlainPrompt
            box={box}
            name={EXTERNAL_NAMES[provider]}
            label={tc('prompt.label', { agent: bot.name })}
            placeholder={placeholder}
            onKeyDown={onKeyDown}
          />
        }
        onFieldFocus={box.focus}
        addSections={[
          {
            rows: [
              {
                id: 'files',
                label: t('external.composer.addImages'),
                icon: <Glyph icon={ImageAdd02Icon} />,
                disabled: disabled || box.full,
              },
            ],
          },
        ]}
        onAttach={() => box.pick('files')}
        addRequest={images ? box.addRequest : 0}
        approvalModes={[]}
        models={[]}
        voice={false}
        send={button}
        labels={{
          composer: tc('prompt.label', { agent: bot.name }),
          add: t('external.composer.addImages'),
          addMenu: tc('attachments.add'),
          approvalMenu: tc('controls.permissionMode'),
          selected: (label) => tc('controls.selected', { label }),
          voiceInput: tc('controls.voiceInput'),
          discardRecording: tc('controls.discardRecording'),
          useRecording: tc('controls.useRecording'),
        }}
        foot={
          <StartFoot
            hostId={box.hostId}
            agentId={null}
            error={box.error ?? enter.refused ?? note}
            place={
              <span className="ui-as-tray-link" data-static="">
                <span className="kxb-traymark">
                  <ExternalMark provider={provider} size={15} />
                </span>
                <span className="kettu-tray-link__text">{destination}</span>
              </span>
            }
          />
        }
      />
    </div>
  )
}

/** The composer under a conversation that is open in a session. */
export function ExternalComposer({
  bot,
  provider,
  sessionId,
  hostId,
}: {
  bot: BotView
  provider: ExternalProvider
  sessionId: string
  hostId: string | null
}) {
  const { t, i18n } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const { status, startedAt, failure } = useThreadsStore(
    useShallow((s) => {
      const session = s.replicas[sessionId]?.state?.session
      return {
        status: session?.status ?? null,
        startedAt: session?.turnStartedAt ?? null,
        failure: session?.status === 'failed' ? (session.error?.message ?? null) : null,
      }
    }),
  )
  const awaiting = status === 'awaiting_permission'
  const running = status === 'running' || awaiting
  const stopping = useSessionStopping(sessionId, running, startedAt)
  const name = EXTERNAL_NAMES[provider]
  const box = usePromptBox({
    draft: sessionId,
    sessionId,
    projectPath: null,
    noProject: true,
    hostId,
    disabled: status === null || status === 'starting',
    attachmentsDisabled: !EXTERNAL_ABILITIES[provider].images,
    attachmentsDisabledReason: t('external.composer.textOnly', { name }),
  })

  const send = useStableCallback(() => {
    const taken = box.take()
    const content = contentOf(taken)
    if (content.length === 0) return
    const made = draftSend(sessionId, sessionId, taken, [i18n.language])
    // One sent again may be in the thread already.
    const unshow = !running && !made.again ? showSending(sessionId, content) : null
    host('sessions.queue', {
      sessionId,
      content,
      ...(i18n.language ? { language: i18n.language } : {}),
      requestId: made.pending.requestId,
    })
      .then(({ itemId }) => {
        if (itemId) unshow?.()
      })
      .catch((reason: unknown) => {
        unshow?.()
        box.restore(taken)(reason)
        if (timedOut(reason)) box.setError(tc('prompt.sendUnsure'))
        keepDraftSend(sessionId, hostId, made, reason)
      })
  })

  const stop = () => {
    resetStopSessionArm()
    cancelTurnWithRestore({
      sessionId,
      hostId,
      projectPath: null,
      sessionActive: running,
      liveText: box.editor.current?.text() ?? box.source.text,
      onError: (error) => box.setError(errorMessage(error)),
    })
  }

  // With nothing written, Enter and Esc answer the card that waits for the user, as its buttons show.
  const onKey = (event: KeyboardEvent, holds: boolean): boolean => {
    if (event.isComposing || event.keyCode === 229) return false
    const waiting = firstWaiting(sessionId)
    if (running) {
      if (isPlainEscapeEvent(event) && waiting) {
        event.preventDefault()
        if (!holds) pressWaitingCard(sessionId, 'escape', event.repeat)
        return true
      }
      const outcome = handleStopSessionKey(event, sessionId, {
        hasWaitingCard: Boolean(waiting),
      })
      if (outcome === 'arm') {
        event.preventDefault()
        return true
      }
      if (outcome === 'stop') {
        event.preventDefault()
        stop()
        return true
      }
    }
    if (event.key !== 'Enter' || holds || !waiting || event.shiftKey || event.altKey) return false
    const key = isMod(event) ? 'confirm' : event.metaKey || event.ctrlKey ? null : 'enter'
    if (!key || !pressWaitingCard(sessionId, key, event.repeat)) return false
    event.preventDefault()
    return true
  }

  return (
    <>
      <ComposerQueueSlot sessionId={sessionId} />
      <ExternalBox
        bot={bot}
        provider={provider}
        box={box}
        placeholder={
          awaiting
            ? tc('prompt.placeholder.awaiting')
            : t('external.composer.say', { name: bot.name })
        }
        running={running}
        stopping={stopping}
        note={failure}
        send={send}
        onStop={stop}
        onKey={onKey}
      />
    </>
  )
}

/** A conversation the account does not have yet: its first message starts it over there. */
export function ExternalNewChat({
  bot,
  provider,
  chat,
  hostId: homeId,
  lockedBar,
}: {
  bot: BotView
  provider: ExternalProvider
  chat: BotChat
  hostId: string | null
  /** The composer's place while nothing can be sent. */
  lockedBar?: ReactNode
}) {
  const { t } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const name = EXTERNAL_NAMES[provider]
  const { hostId, draft } = useMemo(
    () =>
      resolveBotEmptyComposerTarget({
        botId: bot.id,
        chatId: chat.id,
        isMain: chat.kind === 'main',
        hostId: homeId,
      }),
    [bot.id, chat.id, chat.kind, homeId],
  )
  const sendChat = useBotsStore((s) => s.sendChat)
  const pending = useBotsStore(
    (s) => s.pendingChat[botEmptyStartKey(bot.id, chat.id)] ?? s.pendingMain[bot.id] ?? null,
  )
  const gutter = useScrollbarGutter()
  const sending = useRef(false)
  const locked = lockedBar !== undefined
  const box = usePromptBox({
    draft,
    sessionId: null,
    projectPath: null,
    noProject: true,
    hostId,
    disabled: locked || pending !== null,
    attachmentsDisabled: !EXTERNAL_ABILITIES[provider].images,
    attachmentsDisabledReason: t('external.composer.textOnly', { name }),
  })
  const drop = useFileDrop(locked ? null : draft, pending !== null)
  const { editor } = box
  useEffect(() => {
    if (!locked && !isPhoneWindow()) editor.current?.focus()
  }, [locked, editor])

  const send = useStableCallback(() => {
    if (sending.current) return
    const taken = box.take()
    const content = contentOf(taken)
    if (content.length === 0) return
    sending.current = true
    const made = draftSend(draft, rawBotId(bot.id), taken, [chat.id, null])
    void sendChat(bot.id, chat.id, taken.prompt.trim().slice(0, SUMMARY_CHARS), {
      content,
      requestId: made.pending.requestId,
    })
      .catch((error: unknown) => {
        box.restore(taken)(error)
        if (timedOut(error)) box.setError(tc('prompt.sendUnsure'))
        keepDraftSend(draft, hostId, made, error)
        toast(sendErrorMessage(error), undefined, { tone: 'warning' })
      })
      .finally(() => {
        sending.current = false
      })
  })

  if (pending) {
    const doing = t('external.composer.sending', { name: bot.name })
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <FirstMessage
          agentId={bot.agentId}
          hostId={hostId}
          content={pending.content}
          startedAt={pending.startedAt}
          doing={doing}
        />
        <Dock gutter={gutter}>
          <BotLockedComposer placeholder={doing} />
        </Dock>
      </div>
    )
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden" {...drop.handlers}>
      <div className="kbw-chat-empty">
        <div className="kbw-chat-empty__inner">
          <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={44} />
          <h2 className="kbw-chat-empty__title">{t('chats.emptyTitle')}</h2>
          <p className="kbw-chat-empty__desc">{t('external.composer.newNote', { name })}</p>
        </div>
      </div>
      <Dock gutter={gutter}>
        {lockedBar ?? (
          <ExternalBox
            bot={bot}
            provider={provider}
            box={box}
            placeholder={t('external.composer.say', { name: bot.name })}
            send={send}
            isNew
          />
        )}
      </Dock>
      <DropOverlay shown={drop.over} starting={false} agentName={bot.name} />
    </div>
  )
}

/** What the host's request carries of the message besides its content. */
const SUMMARY_CHARS = 4_096

function Dock({ gutter, children }: { gutter: number; children: ReactNode }) {
  return (
    <div className="flex max-h-full min-h-0 shrink flex-col" style={{ paddingRight: gutter }}>
      <div className="flex min-h-0 flex-col px-8 pb-6">
        <div
          data-thread-column=""
          className="kbw-chat-dock mx-auto flex min-h-0 w-full max-w-(--thread-column) flex-col"
        >
          {children}
        </div>
      </div>
    </div>
  )
}
