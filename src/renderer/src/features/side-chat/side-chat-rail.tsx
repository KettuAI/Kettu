import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Alert02Icon,
  ArrowTurnDownIcon,
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  File01Icon,
  Image01Icon,
  LeftToRightListNumberIcon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  QuoteDownIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { resolveSideChatEffort } from '@shared/agent-providers'
import { PROMPT_BYTES, SIDE_IMAGE_LIMIT, SIDE_QUOTE_CHARS, sentBytes } from '@shared/attachments'
import { decideSideChatScroll } from '@shared/side-chat-scroll'
import type {
  AgentId,
  ConfigOption,
  SessionProviderView,
  SideChatEntry,
  SideChatImage,
  SideChatQueuedItem,
  SideChatSaw,
  SideChatView,
} from '@shared/thread'
import type { SideChatAgent, SideChatImageInput } from '@shared/agent-host'
import { emitAppEvent } from '@renderer/app/events'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { copyOrTell } from '@renderer/lib/clipboard'
import { GitHostContext } from '@renderer/features/git/gh-reference-data'
import { exportSideChat, exportedSideChat } from '@renderer/features/session/export-conversation'
import { Markdown } from '@renderer/features/session/markdown'
import { pastedImages, utf8ByteLength } from '@renderer/features/session/composer/attachments'
import { QueueButton, SendButton } from '@renderer/features/session/composer/send-button'
import { useStableCallback } from '@renderer/features/session/composer/use-stable-callback'
import { MessagePicture } from '@renderer/features/session/media/message-picture'
import {
  draggedPicture,
  pictureError,
  pictureFile,
  type MessagePictureRef,
} from '@renderer/features/session/media/picture-source'
import { useStoredImage } from '@renderer/features/session/media/stored-image'
import { isQueueSendNowShortcut } from '@renderer/features/session/queue-send'
import {
  attachReturnAnchor,
  attachScaleHold,
  leaveThread,
  placeAtTop,
  readingPosition,
  sideChatPlace,
} from '@renderer/features/session/reading-position'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { MessageTime } from '@renderer/features/session/entries/message-time'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { PaneBody, PaneContext, PaneIcon } from '@renderer/features/shell/panel-button'
import { ExportFormats } from '@renderer/features/slots/menu-slot'
import { bytes } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { formatShortcut, isMac, isMod } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import {
  loadAgentOptions,
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  askSide,
  attachSideImages,
  attachSidePicture,
  captureSideDraft,
  clearSubmittedSideDraft,
  consumeSideChatScroll,
  editQueuedSide,
  FOLLOW_SESSION_OVERRIDE,
  removeSideImage,
  queuedSideBlock,
  restoreQueuedSide,
  setSideDraft,
  steerSide,
  storedImageInputs,
  takeSideChatFocus,
  unqueueSide,
  useSideChatStore,
  type SideDraftImage,
  type SubmittedSideDraft,
} from '@renderer/stores/side-chat'
import { useThreadsStore } from '@renderer/stores/threads'
import { openViewer } from '@renderer/stores/viewer'
import { SideChatControls } from './side-chat-controls'
import { sideModelLabel, sideOverridesDifferFromSession } from './side-chat-options'
import './side-chat.css'
import { rowGlide } from '@renderer/lib/row-glide'
import { useLevelName } from '@renderer/features/session/composer/level-name'

const QUEUE_GLIDE = rowGlide('.kc-qi', ':has(:focus-visible)')

const NO_ENTRIES: readonly SideChatEntry[] = []
const NO_QUEUE: readonly SideChatQueuedItem[] = []
const NO_DRAFT_IMAGES: readonly SideDraftImage[] = []
const NO_CONFIG: readonly ConfigOption[] = []
// An answer this close to the bottom keeps the column following it as it grows.
const FOLLOW_PX = 80
const carriesImages = (event: DragEvent) =>
  event.dataTransfer.types.includes('Files') || draggedPicture(event.dataTransfer) !== null

interface Props {
  sessionId: string
  agentId: AgentId
  hostId: string | null
  projectPath: string | null
  summaryProvider: SessionProviderView | null
  archived: boolean
}

/** What the session's Side chat tab shows in the side panel. */
export default function SideChatPane({ sessionId }: { sessionId: string }) {
  const info = useSessionsStore(
    useShallow((s) => {
      const summary = s.byId[sessionId]
      if (!summary) return null
      return {
        agentId: summary.agentId,
        hostId: hostOfSession(summary),
        projectPath: summary.projectPath ?? null,
        summaryProvider: summary.provider ?? null,
        archived: sessionArchived(s.byId, sessionId),
      }
    }),
  )
  if (!info) return null
  return (
    <SideChat
      sessionId={sessionId}
      agentId={info.agentId}
      hostId={info.hostId}
      projectPath={info.projectPath}
      summaryProvider={info.summaryProvider}
      archived={info.archived}
    />
  )
}

/** Controlled side-chat textarea isolated so typing only re-renders the field itself. */
const SideDraftTextarea = memo(function SideDraftTextarea({
  inputRef,
  sessionId,
  placeholder,
  ariaLabel,
  onKeyDown,
  onPaste,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>
  sessionId: string
  placeholder: string
  ariaLabel: string
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void
}) {
  const text = useSideChatStore((s) => s.drafts[sessionId]?.text ?? '')
  const onChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) =>
      setSideDraft(sessionId, { text: event.target.value }),
    [sessionId],
  )
  return (
    <Textarea
      ref={inputRef}
      rows={1}
      value={text}
      placeholder={placeholder}
      aria-label={ariaLabel}
      data-side-chat-input={sessionId}
      onChange={onChange}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      className="kc-box__input"
    />
  )
})

/**
 * The session's side chat: questions asked beside the session, answered from its conversation
 * and never part of it. It says how its agent answers and what that costs, since the ways differ.
 */
const SideChat = memo(function SideChat({
  sessionId,
  agentId,
  hostId,
  projectPath,
  summaryProvider,
  archived,
}: Props) {
  const { t } = useTranslation('session')
  const { t: tComposer } = useTranslation('composer')
  const { t: tSidebar } = useTranslation('sidebar')
  const side = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.sideChat ?? null)
  const sessionConfig = useThreadsStore(
    (s) => s.replicas[sessionId]?.state?.session.config ?? NO_CONFIG,
  )
  const sessionProvider = useThreadsStore(
    (s) => s.replicas[sessionId]?.state?.session.provider ?? summaryProvider,
  )
  // Subscribe only to draft flags and non-text fields so typing inside `SideDraftTextarea`
  // never re-renders the entry list or controls unless sendability changes.
  const draftQuote = useSideChatStore((s) => s.drafts[sessionId]?.quote ?? null)
  const draftImages = useSideChatStore((s) => s.drafts[sessionId]?.images ?? NO_DRAFT_IMAGES)
  const draftImagesNotSaved = useSideChatStore((s) => s.draftImagesNotSaved[sessionId] === true)
  const hasText = useSideChatStore((s) => (s.drafts[sessionId]?.text.trim() ?? '') !== '')
  const overBytes = useSideChatStore((s) => {
    const draft = s.drafts[sessionId]
    if (!draft || draft.images.length === 0) return false
    const total =
      utf8ByteLength(draft.text) +
      (draft.quote ? utf8ByteLength(draft.quote) : 0) +
      draft.images.reduce(
        (sum, img) => sum + (img.data ? img.data.length : sentBytes(img.size ?? 0)),
        0,
      )
    return total > PROMPT_BYTES
  })
  const override = useSideChatStore((s) => s.overrides[sessionId] ?? FOLLOW_SESSION_OVERRIDE)
  const focusAsked = useSideChatStore((s) => s.focus[sessionId] ?? 0)
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const runningSend = useSettingsStore((s) => s.settings.general.runningSend)
  const sideChatShortcut = useFormattedShortcut('sideChat')
  const input = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const dragDepth = useRef(0)
  const [dragOver, setDragOver] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [steeringId, setSteeringId] = useState<string | null>(null)
  // For a session whose agent cannot answer: the one picked here, before the first question.
  const [picked, setPicked] = useState<AgentId | null>(null)
  const [picking, setPicking] = useState(false)
  const [otherAgents, setOtherAgents] = useState<SideChatAgent[]>([])

  const refreshOtherAgents = useCallback(() => {
    void host('sessions.sideAgents', { sessionId })
      .then(({ agents }) => setOtherAgents(agents))
      .catch(() => {})
    const state = useAgentOptionsStore.getState()
    if (!optionsLoaded(state, hostId)) {
      if (hostId === null) void loadAgentOptions().catch(() => {})
      else void readHostAgentOptions(hostId).catch(() => {})
    }
  }, [sessionId, hostId])

  useEffect(() => {
    let live = true
    void host('sessions.sideAgents', { sessionId })
      .then(({ agents }) => {
        if (live) setOtherAgents(agents)
      })
      .catch(() => {
        if (live) setOtherAgents([])
      })
    const state = useAgentOptionsStore.getState()
    if (!optionsLoaded(state, hostId)) {
      if (hostId === null) void loadAgentOptions().catch(() => {})
      else void readHostAgentOptions(hostId).catch(() => {})
    }
    return () => {
      live = false
    }
  }, [sessionId, hostId])

  const entries = side?.entries ?? NO_ENTRIES
  const queue = side?.queue ?? NO_QUEUE
  const answering = entries.some((entry) => entry.status === 'answering')
  const canSteer = answering && side?.canSteer === true
  const steerDefault = canSteer && runningSend === 'steer'
  const primaryKey = sendKey === 'enter' ? 'Enter' : 'Mod+Enter'
  const secondaryKey = sendKey === 'enter' ? 'Mod+Enter' : 'Mod+Shift+Enter'
  const queueKey = steerDefault ? secondaryKey : primaryKey
  const steerKey = steerDefault ? primaryKey : secondaryKey
  const route = side?.route ?? 'none'
  const answerAgent = route === 'none' ? (picked ?? side?.answerAgent ?? null) : null
  const needsPick =
    route === 'none' && (side?.answerAgent === null || picking) && override.agentId === null
  const name = agentName(agentId, hostId)
  const targetAgent = override.agentId ?? (route === 'none' ? answerAgent : agentId)
  const targetAgentName = targetAgent ? agentName(targetAgent, hostId) : name
  const isOwnTarget =
    route !== 'none' && (override.agentId === null || override.agentId === agentId)
  const targetCachedOptions = useAgentOptionsStore((s) =>
    targetAgent ? optionsOn(s, hostId)[targetAgent] : undefined,
  )
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const effectiveEffortOverride = useMemo(() => {
    if (override.effort === null) return null
    return resolveSideChatEffort({
      targetAgentId: targetAgent,
      isOwnAgent: isOwnTarget,
      modelOverride: override.model,
      effortOverride: override.effort,
      sessionConfig,
      sessionProvider,
      targetCached: targetCachedOptions,
      targetProviderConfig: targetAgent ? hostProviderConfigs[targetAgent] : undefined,
      providers: hostProviders,
    }).effectiveOverride
  }, [
    override.effort,
    override.model,
    targetAgent,
    isOwnTarget,
    sessionConfig,
    sessionProvider,
    targetCachedOptions,
    hostProviderConfigs,
    hostProviders,
  ])
  const effectiveOverride = useMemo(
    () =>
      effectiveEffortOverride === override.effort
        ? override
        : { ...override, effort: effectiveEffortOverride },
    [override, effectiveEffortOverride],
  )
  const takesImages = useAgentsStore((s) =>
    targetAgent
      ? (agentsOn(s, hostId).byId[targetAgent]?.capabilities.prompt?.image ?? null)
      : null,
  )
  const hasImages = draftImages.length > 0
  const hasContent = hasText || hasImages
  const addingImages = draftImages.some((img) => img.status === 'adding')
  const failedImages = draftImages.some((img) => img.status === 'failed')
  const unsupportedImages = hasImages && takesImages === false
  const imageBlockMessage = unsupportedImages
    ? t('sideChat.images.unsupportedHint', { agent: targetAgentName })
    : failedImages
      ? tComposer('attachments.removeFailed')
      : overBytes
        ? tComposer('attachments.tooLarge')
        : null
  const canSubmitDraft =
    hasContent &&
    !sending &&
    !addingImages &&
    imageBlockMessage === null &&
    !(needsPick && !answerAgent)
  const atImageLimit = draftImages.length >= SIDE_IMAGE_LIMIT

  useEffect(() => {
    if (focusAsked > 0 && takeSideChatFocus(sessionId)) input.current?.focus()
  }, [focusAsked, sessionId])

  // Follows the newest answer while the reader is at the bottom, and always to a newly sent question.
  const count = entries.length
  const last = entries[entries.length - 1]
  const lastId = last?.id ?? null
  const lastLength = last?.answer.length ?? 0
  const lastSteers = last?.steers?.length ?? 0
  // Null before first layout, so the column opens at its newest answer unless it was left further up.
  const lastEntryId = useRef<string | null>(null)
  const stopReturn = useRef<(() => void) | null>(null)
  const listed = count > 0 && !needsPick
  useLayoutEffect(() => {
    const box = scroller.current
    const column = list.current
    if (!listed || !box || !column) {
      lastEntryId.current = null
      return
    }
    const key = sideChatPlace(sessionId)
    const place = readingPosition(key)
    const entryIds = [...column.children].map((child) => (child as HTMLElement).dataset.messageId)
    if (place && entryIds.includes(place.item)) {
      lastEntryId.current = entryIds[entryIds.length - 1] ?? null
      stopReturn.current = attachReturnAnchor({
        viewport: box,
        content: column,
        itemKey: place.item,
        offset: place.offset,
        block: place.block,
        onPositioned: () => {},
        onFallbackEnd: () => {},
        onDone: () => {},
      })
    } else {
      lastEntryId.current = null
    }
    const hold = attachScaleHold({
      viewport: box,
      content: column,
      toEnd: () => {
        box.scrollTop = box.scrollHeight
      },
    })
    const onScroll = (): void => void hold.scrolled()
    box.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      box.removeEventListener('scroll', onScroll)
      hold.dispose()
      stopReturn.current?.()
      stopReturn.current = null
      // A deleted session leaves the list before its pane closes, and keeps no place.
      if (!useSessionsStore.getState().byId[sessionId]) return
      const top = placeAtTop(box, column, { edgeThreshold: FOLLOW_PX, detached: true })
      leaveThread(key, top && { ...top, entry: top.item, from: null, older: null })
    }
  }, [sessionId, listed])
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    const decision = decideSideChatScroll({
      prevLastId: lastEntryId.current,
      lastId,
      userSentPending: useSideChatStore.getState().pendingScroll[sessionId] !== undefined,
      nearBottom: box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_PX,
    })
    lastEntryId.current = decision.nextLastId
    if (decision.consumeUserSent) consumeSideChatScroll(sessionId)
    if (decision.cancelReturn) {
      stopReturn.current?.()
      stopReturn.current = null
    }
    if (decision.scroll) box.scrollTop = box.scrollHeight
  }, [sessionId, listed, lastId, lastLength, last?.status, lastSteers])

  const ask = (
    question: string,
    quote: string | null,
    mode: 'queue' | 'steer' = 'queue',
    images?: readonly SideChatImageInput[],
    submittedDraft: SubmittedSideDraft | null = null,
  ) => {
    const trimmed = question.trim()
    const hasPayload = trimmed !== '' || (images !== undefined && images.length > 0)
    if (sending || !hasPayload) return
    if (needsPick && !answerAgent) return
    if (images && images.length > 0 && takesImages === false) {
      setError(t('sideChat.images.unsupported', { agent: targetAgentName }))
      return
    }
    const targetSessionId = sessionId
    const runningNow = answering
    const effectiveAgentId =
      override.agentId ?? (route === 'none' ? (answerAgent ?? undefined) : undefined)
    const askOverrides =
      effectiveOverride.model !== null ||
      effectiveOverride.effort !== null ||
      effectiveOverride.fast !== null
        ? {
            ...(effectiveOverride.model !== null ? { model: effectiveOverride.model } : {}),
            ...(effectiveOverride.effort !== null ? { effort: effectiveOverride.effort } : {}),
            ...(effectiveOverride.fast !== null ? { fast: effectiveOverride.fast } : {}),
          }
        : undefined
    setSending(true)
    setError(null)
    askSide(
      targetSessionId,
      trimmed,
      quote,
      effectiveAgentId,
      runningNow ? mode : undefined,
      images,
      askOverrides,
      () => {
        if (submittedDraft) clearSubmittedSideDraft(targetSessionId, submittedDraft)
        setError(null)
      },
    )
      .then((result) => {
        if (submittedDraft) {
          clearSubmittedSideDraft(targetSessionId, submittedDraft)
        }
        setPicking(false)
        if (runningNow && mode === 'steer' && result.outcome === 'queued') {
          toast(t('sideChat.steerFallbackQueued'), undefined, { tone: 'info' })
        }
      })
      .catch((reason: unknown) => setError(sendErrorMessage(reason)))
      .finally(() => setSending(false))
  }

  const askFromDraft = (mode: 'queue' | 'steer' = 'queue') => {
    if (!canSubmitDraft) return
    const { draft, images, submitted } = captureSideDraft(sessionId)
    ask(draft.text, draft.quote, mode, images.length > 0 ? images : undefined, submitted)
  }

  const addFiles = (files: readonly File[], options?: { pasted?: boolean }) => {
    if (files.length === 0) return
    if (takesImages === false) {
      setError(t('sideChat.images.unsupported', { agent: targetAgentName }))
      return
    }
    const { added, skippedNonImages, overflow } = attachSideImages(sessionId, files, options)
    if (added === 0 && skippedNonImages > 0) {
      setError(t('sideChat.images.onlyImages'))
    } else if (overflow > 0) {
      setError(t('sideChat.images.limit', { max: SIDE_IMAGE_LIMIT }))
    } else {
      setError(null)
      if (skippedNonImages > 0) {
        toast(t('sideChat.images.onlyImages'), undefined, { tone: 'info' })
      }
    }
  }

  const addPicture = useStableCallback((picture: MessagePictureRef) => {
    if (takesImages === false) {
      setError(t('sideChat.images.unsupported', { agent: targetAgentName }))
      return
    }
    setError(null)
    attachSidePicture(sessionId, picture, () => pictureFile(picture)).then(
      (added) => {
        if (!added) setError(t('sideChat.images.limit', { max: SIDE_IMAGE_LIMIT }))
      },
      (reason: unknown) => setError(pictureError(reason)),
    )
    input.current?.focus()
  })

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData
    if (!data) return
    const images = pastedImages(data)
    if (images.length === 0) return
    event.preventDefault()
    addFiles(images, { pasted: true })
  }

  const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])]
    event.target.value = ''
    if (files.length > 0) {
      addFiles(files)
      input.current?.focus()
    }
  }

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesImages(event)) return
    event.preventDefault()
    event.stopPropagation()
    dragDepth.current += 1
    setDragOver(true)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesImages(event)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = takesImages === false ? 'none' : 'copy'
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesImages(event)) return
    event.stopPropagation()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragOver(false)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesImages(event)) return
    event.preventDefault()
    event.stopPropagation()
    dragDepth.current = 0
    setDragOver(false)
    const picture = draggedPicture(event.dataTransfer)
    if (picture) {
      addPicture(picture)
      return
    }
    const files = [...event.dataTransfer.files]
    if (files.length > 0) {
      addFiles(files)
      input.current?.focus()
    }
  }

  const steerQueued = (item: SideChatQueuedItem) => {
    if (steeringId !== null) return
    setSteeringId(item.id)
    setError(null)
    steerSide(sessionId, item.id)
      .then((result) => {
        if (result.outcome === 'queued') {
          toast(t('sideChat.steerFallbackQueued'), undefined, { tone: 'info' })
        }
      })
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setSteeringId((current) => (current === item.id ? null : current)))
  }

  const blockMessage = (block: 'full' | 'quoteTooLong') =>
    block === 'full'
      ? t('sideChat.images.limit', { max: SIDE_IMAGE_LIMIT })
      : t('sideChat.quoteTooLong', { max: SIDE_QUOTE_CHARS })

  const editQueued = (item: SideChatQueuedItem) => {
    setError(null)
    editQueuedSide(sessionId, item)
      .then((outcome) => {
        if (outcome === 'full' || outcome === 'quoteTooLong') setError(blockMessage(outcome))
        else if (outcome === 'displaced') {
          offerUndo(item, blockMessage(queuedSideBlock(sessionId, item) ?? 'quoteTooLong'))
        } else if (outcome === 'restored') input.current?.focus()
      })
      .catch((reason: unknown) => setError(errorMessage(reason)))
  }

  const undoRemoval = (item: SideChatQueuedItem) => {
    const latestSide = useThreadsStore.getState().replicas[sessionId]?.state?.session.sideChat
    const stillAnswering = latestSide?.entries.some((entry) => entry.status === 'answering')
    if (stillAnswering) {
      const itemOverrides =
        item.model || item.effort || typeof item.fast === 'boolean'
          ? {
              ...(item.model ? { model: item.model } : {}),
              ...(item.effort ? { effort: item.effort } : {}),
              ...(typeof item.fast === 'boolean' ? { fast: item.fast } : {}),
            }
          : undefined
      void askSide(
        sessionId,
        item.question,
        item.quote,
        item.agentId ?? undefined,
        'queue',
        storedImageInputs(item.images),
        itemOverrides,
      ).catch((reason: unknown) => offerUndo(item, sendErrorMessage(reason)))
    } else {
      const block = queuedSideBlock(sessionId, item)
      if (block !== null) {
        offerUndo(item, blockMessage(block))
      } else if (restoreQueuedSide(sessionId, item)) {
        input.current?.focus()
      }
    }
  }

  /** Offers a removed question back; after a failed undo the offer stays until it is taken. */
  const offerUndo = (item: SideChatQueuedItem, failure?: string) => {
    const removed = t('sideChat.queue.removedToast')
    toast(
      failure ?? removed,
      { label: t('sideChat.undo'), onClick: () => undoRemoval(item) },
      failure === undefined
        ? undefined
        : { tone: 'warning', description: removed, duration: Infinity },
    )
  }

  const removeQueued = (item: SideChatQueuedItem) => {
    setError(null)
    unqueueSide(sessionId, item.id)
      .then(({ removed }) => {
        if (removed) offerUndo(item)
      })
      .catch((reason: unknown) => setError(errorMessage(reason)))
  }

  const back = () => emitAppEvent({ kind: 'focus-composer' })

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      // Esc here leaves the side chat; it never reaches the composer, where it stops the turn.
      event.preventDefault()
      event.stopPropagation()
      back()
      return
    }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (
      !hasContent &&
      canSteer &&
      queue.length > 0 &&
      steeringId === null &&
      isQueueSendNowShortcut(
        {
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          isComposing: event.nativeEvent.isComposing,
          keyCode: event.keyCode,
          repeat: event.repeat,
        },
        { sendKey, runningSend, mac: isMac },
      )
    ) {
      event.preventDefault()
      steerQueued(queue[0]!)
      return
    }
    const primary =
      sendKey === 'enter' ? !event.shiftKey && !isMod(event) : isMod(event) && !event.shiftKey
    const secondary =
      sendKey === 'enter' ? isMod(event) && !event.shiftKey : isMod(event) && event.shiftKey
    if (answering && canSteer && secondary) {
      event.preventDefault()
      askFromDraft(steerDefault ? 'queue' : 'steer')
      return
    }
    if (!primary && !secondary) return
    event.preventDefault()
    askFromDraft(answering && steerDefault ? 'steer' : 'queue')
  }

  const clear = () => {
    host('sessions.sideClear', { sessionId })
      .then(() =>
        toast(t('sideChat.cleared'), {
          label: t('sideChat.undo'),
          onClick: () => void host('sessions.sideClear', { sessionId, undo: true }).catch(() => {}),
        }),
      )
      .catch((reason: unknown) => setError(errorMessage(reason)))
  }

  const exportCurrent = () => {
    const summary = useSessionsStore.getState().byId[sessionId]
    if (summary) exportSideChat(summary)
  }

  const exportedCurrent = () => {
    const summary = useSessionsStore.getState().byId[sessionId]
    if (!summary) {
      return { of: 'conversation' as const, title: t('sideChat.title'), text: async () => '' }
    }
    return exportedSideChat(summary)
  }

  const isCrossAgent = override.agentId !== null && override.agentId !== agentId
  const claudeForked =
    !isCrossAgent &&
    route === 'claude' &&
    sideOverridesDifferFromSession(sessionConfig, effectiveOverride, sessionProvider)
  const note = isCrossAgent
    ? t('sideChat.note.other', { agent: agentName(override.agentId!, hostId) })
    : route === 'none'
      ? targetAgent
        ? t('sideChat.note.other', { agent: agentName(targetAgent, hostId) })
        : ''
      : claudeForked
        ? t('sideChat.note.fork')
        : t(`sideChat.note.${route}`)

  const attachLabel =
    takesImages === false
      ? t('sideChat.images.unsupported', { agent: targetAgentName })
      : atImageLimit
        ? t('sideChat.images.limit', { max: SIDE_IMAGE_LIMIT })
        : t('sideChat.images.add')

  const handleRetryEntry = useStableCallback((entryId: string) => {
    const entry = entries.find((item) => item.id === entryId)
    if (!entry) return
    ask(entry.question, entry.quote, 'queue', storedImageInputs(entry.images), null)
  })
  const stableKeyDown = useStableCallback(onKeyDown)
  const stablePaste = useStableCallback(onPaste)

  return (
    <PaneBody
      className="kc-rail"
      aria-label={t('sideChat.title')}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <PaneContext
        tools={
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={t('sideChat.more')}
                        className="kp-tool app-region-no-drag"
                      />
                    }
                  />
                }
              >
                <PaneIcon icon={MoreHorizontalIcon} />
              </TooltipTrigger>
              <TooltipContent>{t('sideChat.more')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem disabled={entries.length === 0} onClick={exportCurrent}>
                <MenuGlyph icon={Download04Icon} />
                {tSidebar('export.menu')}
              </DropdownMenuItem>
              {entries.length > 0 && <ExportFormats hostId={hostId} exported={exportedCurrent} />}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={(entries.length === 0 && queue.length === 0) || archived}
                onClick={clear}
              >
                <MenuGlyph icon={Delete02Icon} />
                {t('sideChat.clear')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      >
        <span className="kp-ctx__place" title={note}>
          <span>{note}</span>
        </span>
      </PaneContext>
      <div ref={scroller} className="kc-scroll">
        {needsPick ? (
          <PickAgent
            sessionId={sessionId}
            agentId={agentId}
            hostId={hostId}
            picked={answerAgent}
            onPick={setPicked}
          />
        ) : entries.length === 0 ? (
          <EmptySide side={side} agentId={answerAgent ?? agentId} hostId={hostId} own={name} />
        ) : (
          <div ref={list} className="kc-list" aria-live="polite">
            {entries.map((entry) => (
              <SideEntry
                key={entry.id}
                sessionId={sessionId}
                projectPath={projectPath}
                entry={entry}
                hostId={hostId}
                ownAgent={agentId}
                sessionConfig={sessionConfig}
                onRetry={handleRetryEntry}
                onAddPicture={addPicture}
                canRetry={!answering && !sending}
              />
            ))}
          </div>
        )}
        {route === 'none' && side?.answerAgent && !picking && entries.length === 0 && (
          <button type="button" className="kc-link" onClick={() => setPicking(true)}>
            {t('sideChat.pick.change')}
          </button>
        )}
      </div>
      <div className="kc-foot">
        {queue.length > 0 && (
          <SideQueue
            sessionId={sessionId}
            queue={queue}
            canSteer={canSteer}
            steeringId={steeringId}
            steerKey={steerKey}
            onSteer={steerQueued}
            onEdit={editQueued}
            onRemove={removeQueued}
          />
        )}
        <div className="kc-box">
          {draftQuote && (
            <div className="kc-box__quote">
              <blockquote aria-label={t('sideChat.quoted')} data-selectable="">
                {draftQuote}
              </blockquote>
              <button
                type="button"
                className="kp-tool"
                aria-label={t('sideChat.removeQuote')}
                onClick={() => setSideDraft(sessionId, { quote: null })}
              >
                <PaneIcon icon={Cancel01Icon} size={13} />
              </button>
            </div>
          )}
          {hasImages && (
            <SideDraftImages
              sessionId={sessionId}
              projectPath={projectPath}
              images={draftImages}
              unsupported={takesImages === false}
              agentName={targetAgentName}
              onRemove={(key) => {
                removeSideImage(sessionId, key)
                setError(null)
              }}
            />
          )}
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={onPickFiles}
          />
          <SideDraftTextarea
            inputRef={input}
            sessionId={sessionId}
            placeholder={
              answering
                ? t(
                    steerDefault
                      ? 'sideChat.placeholder.runningSteer'
                      : 'sideChat.placeholder.runningQueue',
                  )
                : entries.length > 0
                  ? t('sideChat.placeholder.more')
                  : t('sideChat.placeholder.first')
            }
            ariaLabel={t('sideChat.title')}
            onKeyDown={stableKeyDown}
            onPaste={stablePaste}
          />
          <div className="kc-box__bar">
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kc-box__attach"
                    aria-label={attachLabel}
                    disabled={sending || takesImages === false || atImageLimit}
                    onClick={() => fileInput.current?.click()}
                  />
                }
              >
                <PaneIcon icon={Image01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{attachLabel}</TooltipContent>
            </Tooltip>
            <SideChatControls
              sessionId={sessionId}
              sessionAgentId={agentId}
              hostId={hostId}
              route={route}
              fallbackAgent={answerAgent}
              sessionConfig={sessionConfig}
              sessionProvider={sessionProvider}
              override={override}
              otherAgents={otherAgents}
              disabled={sending}
              onOpenModels={refreshOtherAgents}
            />
            <div className="kc-box__send" data-ready={canSubmitDraft ? '' : undefined}>
              {answering && canSubmitDraft ? (
                <QueueButton
                  steering={canSteer}
                  steerDefault={steerDefault}
                  queueKey={queueKey}
                  steerKey={steerKey}
                  onQueue={() => askFromDraft('queue')}
                  onSteer={() => askFromDraft('steer')}
                />
              ) : (
                <SendButton
                  disabled={!canSubmitDraft}
                  busy={sending}
                  className="kc-send"
                  label={
                    addingImages
                      ? tComposer('attachments.adding')
                      : needsPick && answerAgent
                        ? t('sideChat.pick.ask', { agent: agentName(answerAgent, hostId) })
                        : t('sideChat.send')
                  }
                  onClick={() => askFromDraft(answering && steerDefault ? 'steer' : 'queue')}
                />
              )}
            </div>
          </div>
        </div>
        {error ? (
          <p role="alert" className="kc-error" data-selectable="">
            {error}
          </p>
        ) : imageBlockMessage ? (
          <p
            role="status"
            className={unsupportedImages ? 'kc-notice' : 'kc-error'}
            data-selectable=""
          >
            {imageBlockMessage}
          </p>
        ) : draftImagesNotSaved && hasImages ? (
          <p role="status" className="kc-notice" data-selectable="">
            {t('sideChat.images.notSaved', { count: draftImages.length })}
          </p>
        ) : null}
        <div className="kc-hint">
          <span>
            {answering
              ? canSteer
                ? t('sideChat.hint.runningSteer', {
                    queue: formatShortcut(queueKey),
                    steer: formatShortcut(steerKey),
                  })
                : t('sideChat.hint.runningQueue', { queue: formatShortcut(queueKey) })
              : t('sideChat.hint.keys', {
                  send: sendKey === 'enter' ? 'Enter' : formatShortcut('Mod+Enter'),
                })}
          </span>
          <span>{t('sideChat.hint.close', { keys: sideChatShortcut })}</span>
        </div>
      </div>
      {dragOver && (
        <div aria-hidden className="kc-drop">
          <div className="kc-drop__frame" data-unsupported={takesImages === false ? '' : undefined}>
            <PaneIcon icon={Download04Icon} size={18} />
            <div className="kc-drop__title">
              {takesImages === false
                ? t('sideChat.images.unsupported', { agent: targetAgentName })
                : t('sideChat.images.dropTitle')}
            </div>
            {takesImages !== false && (
              <div className="kc-drop__hint">
                {t('sideChat.images.dropHint', { count: SIDE_IMAGE_LIMIT })}
              </div>
            )}
          </div>
        </div>
      )}
    </PaneBody>
  )
})

/** What a side question here sees, whether it uses tools and what it costs, by how it is answered. */
function EmptySide({
  side,
  agentId,
  hostId,
  own,
}: {
  side: SideChatView | null
  agentId: AgentId
  hostId: string | null
  own: string
}) {
  const { t } = useTranslation('session')
  const route = side?.route ?? 'none'
  const lines =
    route === 'claude'
      ? ['claudeSees', 'noInterrupt', 'claudeTools', 'claudeCost']
      : route === 'codex'
        ? ['codexSees', 'noInterrupt', 'codexTools', 'codexCost']
        : route === 'fork'
          ? ['forkHow', 'forkSees', 'forkCost', 'noInterrupt']
          : ['hiddenHow', 'hiddenCarried', 'hiddenCost', 'noInterrupt']
  const name = agentName(agentId, hostId)
  return (
    <div className="kc-empty">
      <h3 className="kc-empty__title">
        <AgentMark agent={agentId} hostId={hostId} size={16} />
        {t('sideChat.empty.title', { agent: name })}
      </h3>
      <ul className="kc-empty__lines">
        {lines.map((line) => (
          <li key={line}>
            {t(`sideChat.empty.${line}` as 'sideChat.empty.noInterrupt', {
              agent: route === 'none' ? own : name,
            })}
          </li>
        ))}
      </ul>
      {route === 'none' && <p className="kc-empty__by">{t('sideChat.by', { agent: name })}</p>}
    </div>
  )
}

/** For a session whose agent cannot answer: which agent of this host answers instead. */
function PickAgent({
  sessionId,
  agentId,
  hostId,
  picked,
  onPick,
}: {
  sessionId: string
  agentId: AgentId
  hostId: string | null
  picked: AgentId | null
  onPick: (agentId: AgentId) => void
}) {
  const { t } = useTranslation('session')
  const [agents, setAgents] = useState<SideChatAgent[] | null>(null)
  useEffect(() => {
    let live = true
    host('sessions.sideAgents', { sessionId })
      .then(({ agents: list }) => {
        if (!live) return
        setAgents(list)
        if (!picked && list[0]) onPick(list[0].agentId)
      })
      .catch(() => live && setAgents([]))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once per session
  }, [sessionId])
  const own = agentName(agentId, hostId)
  return (
    <div className="kc-empty">
      <h3 className="kc-empty__title">
        <AgentMark agent={agentId} hostId={hostId} size={16} />
        {t('sideChat.pick.title', { agent: own })}
      </h3>
      <p className="kc-empty__text">{t('sideChat.pick.why')}</p>
      {agents !== null && agents.length === 0 ? (
        <p className="kc-empty__text">{t('sideChat.pick.none')}</p>
      ) : (
        <div className="kc-pick">
          <div className="kc-pick__row">
            <span>{t('sideChat.pick.before')}</span>
            <Select
              value={picked}
              items={(agents ?? []).map((agent) => ({ value: agent.agentId, label: agent.name }))}
              onValueChange={(next) => {
                if (next) onPick(next)
              }}
            >
              <SelectTrigger className="kc-pick__select" aria-label={t('sideChat.pick.before')}>
                <SelectValue>
                  {(current: AgentId | null) =>
                    current ? (
                      <span className="flex items-center gap-1.5">
                        <AgentMark agent={current} hostId={hostId} size={14} />
                        {agentName(current, hostId)}
                      </span>
                    ) : null
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(agents ?? []).map((agent) => (
                  <SelectItem key={agent.agentId} value={agent.agentId} title={agent.name}>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <AgentMark agent={agent.agentId} hostId={hostId} size={14} />
                      <span className="truncate">{agent.name}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {t('sideChat.pick.after') && <span>{t('sideChat.pick.after')}</span>}
          </div>
          {picked && (
            <p className="kc-pick__cost">
              {t('sideChat.pick.cost', { agent: agentName(picked, hostId) })}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

const STEP_ICONS = { read: File01Icon, search: Search01Icon, run: File01Icon, other: File01Icon }

const SideEntry = memo(function SideEntry({
  sessionId,
  projectPath,
  entry,
  hostId,
  ownAgent,
  sessionConfig,
  onRetry,
  onAddPicture,
  canRetry,
}: {
  sessionId: string
  projectPath: string | null
  entry: SideChatEntry
  hostId: string | null
  ownAgent: AgentId
  sessionConfig: readonly ConfigOption[]
  onRetry: (entryId: string) => void
  onAddPicture: (picture: MessagePictureRef) => void
  canRetry: boolean
}) {
  const { t } = useTranslation('session')
  const levelName = useLevelName()
  const allOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { providers: hostProviders } = useHostModelProviders(hostId)
  const account = useAgentsStore((s) => agentsOn(s, hostId).byId[entry.agentId]?.account)
  const [copied, setCopied] = useState(false)
  const waiting = entry.status === 'answering'
  const seconds =
    entry.answeredAt !== null ? Math.max(0.1, (entry.answeredAt - entry.askedAt) / 1000) : null
  const step = entry.steps[0]
  const saw = entry.saw
  const overrideParts = [
    entry.model
      ? sideModelLabel(
          entry.agentId,
          account,
          entry.model,
          ownAgent,
          sessionConfig,
          allOptions,
          hostProviders,
        )
      : null,
    entry.effort ? levelName(entry.effort) : null,
    entry.fast === true
      ? t('sideChat.controls.fast')
      : entry.fast === false
        ? t('sideChat.controls.fastOffBadge')
        : null,
  ].filter(Boolean)
  const overrideLine = overrideParts.join(' · ')
  const sawLabel = (seen: SideChatSaw): string => {
    const compacted = seen.compacted > 0
    if (seen.source === 'agent') {
      return t(compacted ? 'sideChat.saw.agentCompacted' : 'sideChat.saw.agent', {
        agent: agentName(ownAgent, hostId),
      })
    }
    if (seen.source === 'fork') {
      return t(compacted ? 'sideChat.saw.forkCompacted' : 'sideChat.saw.fork')
    }
    const copy = seen.copy
    if (!copy || copy.turns === 0) {
      return t(compacted ? 'sideChat.saw.compactedNone' : 'sideChat.saw.none')
    }
    const tokens = Math.max(1, Math.round(copy.bytes / 1000))
    if (copy.first) {
      return t('sideChat.saw.copyPart', { count: copy.turns, total: copy.total, tokens })
    }
    return t(compacted ? 'sideChat.saw.copyAfter' : 'sideChat.saw.copyAll', {
      count: copy.turns,
      tokens,
    })
  }

  const copy = () => {
    void copyOrTell(entry.answer, () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  const quote = () => {
    const quoted = entry.answer
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')
    emitAppEvent({ kind: 'insert-into-composer', sessionId, text: `${quoted}\n\n` })
  }

  return (
    <section data-message-id={entry.id} className="kc-entry">
      <div className="kc-q-wrap">
        <div className="kc-q" data-selectable="">
          {entry.quote && <blockquote className="kc-q__quote">{entry.quote}</blockquote>}
          {entry.images && entry.images.length > 0 && (
            <SideSentImages
              sessionId={sessionId}
              projectPath={projectPath}
              entryId={entry.id}
              images={entry.images}
              onAdd={onAddPicture}
            />
          )}
          {entry.question !== '' && <p className="kc-q__text">{entry.question}</p>}
        </div>
        <span className="kc-q__meta">
          <MessageTime at={entry.askedAt} format="long" />
        </span>
      </div>
      {(entry.agentId !== ownAgent || overrideLine !== '') && (
        <p className="kc-meta">
          <AgentMark agent={entry.agentId} hostId={hostId} size={12} />
          <span className="truncate">
            {entry.agentId !== ownAgent
              ? overrideLine !== ''
                ? `${t('sideChat.by', { agent: agentName(entry.agentId, hostId) })} · ${overrideLine}`
                : t('sideChat.by', { agent: agentName(entry.agentId, hostId) })
              : overrideLine}
          </span>
        </p>
      )}
      {step && (
        <p className="kc-meta" title={entry.steps.map((s) => s.title).join('\n')}>
          <PaneIcon icon={STEP_ICONS[step.kind]} size={12} />
          <span className="truncate">
            {entry.steps.map((s) => t(`sideChat.step.${s.kind}`, { title: s.title })).join(' · ')}
          </span>
        </p>
      )}
      {saw && (entry.status !== 'failed' || saw.source === 'copy') && (
        <p className="kc-meta">
          <PaneIcon icon={File01Icon} size={12} />
          {sawLabel(saw)}
        </p>
      )}
      {saw && saw.compacted > 0 && saw.copy?.turns !== 0 && (
        <p className="kc-meta">
          <PaneIcon icon={File01Icon} size={12} />
          {t('sideChat.saw.compacted', { count: saw.compacted })}
        </p>
      )}
      {saw?.fellBackFrom && (
        <p className="kc-meta">
          <PaneIcon icon={File01Icon} size={12} />
          {t(
            saw.fellBackFrom === 'claude'
              ? 'sideChat.saw.fellBackAgent'
              : 'sideChat.saw.fellBackFork',
            {
              agent: agentName(ownAgent, hostId),
            },
          )}
        </p>
      )}
      {entry.steers && entry.steers.length > 0 && (
        <div className="kc-steers">
          {entry.steers.map((steer) => (
            <div key={steer.id} className="kc-steer">
              <div className="kc-q" data-selectable="">
                {steer.quote && <blockquote className="kc-q__quote">{steer.quote}</blockquote>}
                {steer.images && steer.images.length > 0 && (
                  <SideSentImages
                    sessionId={sessionId}
                    projectPath={projectPath}
                    entryId={steer.id}
                    images={steer.images}
                    onAdd={onAddPicture}
                  />
                )}
                {steer.question !== '' && <p className="kc-q__text">{steer.question}</p>}
              </div>
              <span className="kc-steer__meta">
                <HugeiconsIcon
                  icon={ArrowTurnDownIcon}
                  aria-hidden
                  strokeWidth={1.9}
                  className="size-3 -scale-x-100"
                />
                {t('userActions.steered')}
                <span className="whitespace-pre" aria-hidden>
                  {' · '}
                </span>
                <MessageTime at={steer.at} format="long" />
              </span>
            </div>
          ))}
        </div>
      )}
      {entry.answer !== '' && (
        <div className="kc-a">
          <GitHostContext value={hostId}>
            <Markdown markdown={entry.answer} streaming={waiting} />
          </GitHostContext>
        </div>
      )}
      {waiting && (
        <div className="kc-wait">
          {entry.answer === '' && (
            <>
              <TurnDots phase="thinking" className="kc-dots" />
              <span>{t('sideChat.answering')}</span>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="kc-stop"
            onClick={() => void host('sessions.sideStop', { sessionId }).catch(() => {})}
          >
            <i aria-hidden className="kc-stop__mark" />
            {t('sideChat.stop')}
          </Button>
        </div>
      )}
      {entry.status === 'failed' && (
        <div className="kc-fail" role="alert">
          <span data-selectable="">{entry.error}</span>
          <button
            type="button"
            className="kc-link"
            disabled={!canRetry}
            onClick={() => onRetry(entry.id)}
          >
            {t('sideChat.retry')}
          </button>
        </div>
      )}
      {entry.status === 'stopped' && (
        <div className="kc-acts">
          <span className="kc-acts__time">
            {t('sideChat.stopped')}
            {entry.answeredAt !== null && (
              <>
                <span className="whitespace-pre" aria-hidden>
                  {' · '}
                </span>
                <MessageTime at={entry.answeredAt} format="medium" capitalize />
              </>
            )}
          </span>
          <button
            type="button"
            className="kc-link"
            disabled={!canRetry}
            onClick={() => onRetry(entry.id)}
          >
            {t('sideChat.retry')}
          </button>
        </div>
      )}
      {entry.status === 'answered' && (
        <div className="kc-acts">
          <button type="button" className="kc-act" onClick={quote}>
            <PaneIcon icon={QuoteDownIcon} size={13} />
            {t('sideChat.quote')}
          </button>
          <button type="button" className="kc-act" onClick={copy}>
            <PaneIcon icon={Copy01Icon} size={13} />
            {copied ? t('sideChat.copied') : t('sideChat.copy')}
          </button>
          {(entry.answeredAt !== null || seconds !== null) && (
            <span className="kc-acts__time">
              {entry.answeredAt !== null && (
                <MessageTime at={entry.answeredAt} format="medium" capitalize />
              )}
              {entry.answeredAt !== null && seconds !== null && (
                <span className="whitespace-pre" aria-hidden>
                  {' · '}
                </span>
              )}
              {seconds !== null &&
                t('sideChat.seconds', {
                  n: seconds < 10 ? seconds.toFixed(1) : Math.round(seconds),
                })}
            </span>
          )}
        </div>
      )}
    </section>
  )
})

/** Pending side questions waiting behind the running answer, matching the main composer queue. */
function SideQueue({
  sessionId,
  queue,
  canSteer,
  steeringId,
  steerKey,
  onSteer,
  onEdit,
  onRemove,
}: {
  sessionId: string
  queue: readonly SideChatQueuedItem[]
  canSteer: boolean
  steeringId: string | null
  steerKey: string
  onSteer: (item: SideChatQueuedItem) => void
  onEdit: (item: SideChatQueuedItem) => void
  onRemove: (item: SideChatQueuedItem) => void
}) {
  const { t } = useTranslation('session')
  return (
    <div
      className="kc-queue"
      role="region"
      aria-label={t('sideChat.queue.label', { count: queue.length })}
    >
      <div className="kc-queue__head">
        <PaneIcon icon={LeftToRightListNumberIcon} size={13} />
        <b>{t('sideChat.queue.header', { count: queue.length })}</b>
        <span className="kc-queue__note">{t('sideChat.queue.headerNote')}</span>
      </div>
      <div ref={QUEUE_GLIDE} className="kc-queue__list" role="list">
        {queue.map((item, index) => {
          const images = item.images ?? []
          const label =
            item.question ||
            (images.length > 0 ? t('sideChat.images.count', { count: images.length }) : '')
          return (
            <div key={item.id} className="kc-qi" role="listitem">
              <span className="kc-qi__n" data-next={index === 0 ? '' : undefined} aria-hidden>
                {index + 1}
              </span>
              <div className="kc-qi__body">
                {images.length > 0 && (
                  <div className="kc-qi__images">
                    {images.slice(0, 3).map((img) => (
                      <SideMiniThumb key={img.id} sessionId={sessionId} image={img} />
                    ))}
                    {images.length > 3 && <span className="kc-qi__more">+{images.length - 3}</span>}
                  </div>
                )}
                <p
                  className="kc-qi__text"
                  data-selectable=""
                  title={item.quote ? `> ${item.quote}\n\n${label}` : label}
                >
                  {label}
                </p>
              </div>
              <span className="kc-qi__acts">
                {canSteer && (
                  <SideQueueAction
                    label={t('queue.sendNow')}
                    tip={t('queue.steer')}
                    shortcut={index === 0 ? steerKey : undefined}
                    disabled={steeringId !== null}
                    onClick={() => onSteer(item)}
                  >
                    <ReturnGlyph />
                  </SideQueueAction>
                )}
                <SideQueueAction label={t('sideChat.queue.edit')} onClick={() => onEdit(item)}>
                  <PaneIcon icon={PencilEdit02Icon} size={13} />
                </SideQueueAction>
                <SideQueueAction label={t('queue.remove')} onClick={() => onRemove(item)}>
                  <PaneIcon icon={Cancel01Icon} size={13} />
                </SideQueueAction>
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** Staged image thumbnails in the side-chat input box, with hover/focus remove and lightbox preview. */
function SideDraftImages({
  sessionId,
  projectPath,
  images,
  unsupported,
  agentName: targetName,
  onRemove,
}: {
  sessionId: string
  projectPath: string | null
  images: readonly SideDraftImage[]
  unsupported: boolean
  agentName: string
  onRemove: (key: string) => void
}) {
  const { t } = useTranslation('session')
  const { t: tComposer } = useTranslation('composer')

  const preview = (img: SideDraftImage, from: HTMLElement) => {
    if (img.status !== 'ready' || !img.mimeType) return
    if (img.data !== null) {
      openViewer({
        sessionId,
        projectPath,
        draft: null,
        item: {
          key: `side-draft:${sessionId}:${img.key}`,
          source: { kind: 'bytes', media: 'image', mimeType: img.mimeType, data: img.data },
          name: img.name,
          alt: '',
        },
        from,
      })
    } else if (img.blob !== null) {
      openViewer({
        sessionId,
        projectPath,
        draft: null,
        item: {
          key: `side-draft:${sessionId}:${img.key}`,
          source: { kind: 'stored', hash: img.blob },
          name: img.name,
          alt: '',
        },
        from,
      })
    }
  }

  return (
    <div className="kc-box__images" role="list" aria-label={t('sideChat.images.list')}>
      {images.map((img) => {
        const failed = img.status === 'failed'
        const adding = img.status === 'adding'
        const facts = [
          img.name,
          img.size !== null ? bytes(img.size) : null,
          img.pixels ? `${img.pixels.width} × ${img.pixels.height}` : null,
        ]
          .filter(Boolean)
          .join(' · ')
        const note = failed
          ? (img.error ?? tComposer('attachments.cannotRead'))
          : adding
            ? tComposer('attachments.adding')
            : unsupported
              ? t('sideChat.images.unsupported', { agent: targetName })
              : img.scaled
                ? tComposer('attachments.sentScaled', {
                    size: `${img.scaled.width} × ${img.scaled.height}`,
                  })
                : tComposer('attachments.sentAsImage')
        const tooltip = `${facts}\n${note}`
        return (
          <div key={img.key} role="listitem" className="kc-img-wrap">
            <Tooltip>
              <TooltipTrigger
                render={
                  <div
                    className="kc-img"
                    data-status={img.status}
                    data-warn={img.status === 'ready' && unsupported ? '' : undefined}
                    role={img.status === 'ready' ? 'button' : undefined}
                    tabIndex={img.status === 'ready' ? 0 : -1}
                    aria-label={img.name}
                    onClick={(event) => preview(img, event.currentTarget)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      preview(img, event.currentTarget)
                    }}
                  />
                }
              >
                {failed ? (
                  <span className="kc-img__fail">
                    <PaneIcon icon={Alert02Icon} size={16} />
                  </span>
                ) : img.thumb ? (
                  <img src={img.thumb} alt={img.name} draggable={false} className="kc-img__pic" />
                ) : img.blob ? (
                  <SideStoredThumb sessionId={sessionId} blob={img.blob} alt={img.name} />
                ) : (
                  <Skeleton className="size-full rounded-[inherit]" />
                )}
                {img.status === 'ready' && unsupported && (
                  <span className="kc-img__warn" aria-hidden>
                    <PaneIcon icon={Alert02Icon} size={10} />
                  </span>
                )}
              </TooltipTrigger>
              <TooltipContent className="whitespace-pre-line">{tooltip}</TooltipContent>
            </Tooltip>
            <button
              type="button"
              className="kc-img__rm"
              aria-label={t('sideChat.images.remove', { name: img.name })}
              onClick={() => onRemove(img.key)}
            >
              <PaneIcon icon={Cancel01Icon} size={10} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

/** Clickable image thumbnails rendered inside a sent side-chat question or steered follow-up. */
function SideSentImages({
  sessionId,
  projectPath,
  entryId,
  images,
  onAdd,
}: {
  sessionId: string
  projectPath: string | null
  entryId: string
  images: readonly SideChatImage[]
  onAdd: (picture: MessagePictureRef) => void
}) {
  return (
    <div className="kc-q__images">
      {images.map((img) => (
        <MessagePicture
          key={img.id}
          picture={{
            source: { kind: 'stored', hash: img.blob },
            sessionId,
            projectPath,
            name: img.name,
            thumb: img.thumb,
          }}
          onAdd={onAdd}
        >
          <button
            type="button"
            className="kc-q__img"
            title={`${img.name} · ${bytes(img.size)}`}
            aria-label={img.name}
            onClick={(event) =>
              openViewer({
                sessionId,
                projectPath,
                draft: null,
                item: {
                  key: `side:${entryId}:${img.id}`,
                  source: { kind: 'stored', hash: img.blob },
                  name: img.name,
                  alt: '',
                },
                from: event.currentTarget,
              })
            }
          >
            {img.thumb ? (
              <img src={img.thumb} alt={img.name} draggable={false} className="kc-img__pic" />
            ) : (
              <SideStoredThumb sessionId={sessionId} blob={img.blob} alt={img.name} />
            )}
          </button>
        </MessagePicture>
      ))}
    </div>
  )
}

function SideMiniThumb({ sessionId, image }: { sessionId: string; image: SideChatImage }) {
  return (
    <span className="kc-qi__img">
      {image.thumb ? (
        <img src={image.thumb} alt={image.name} draggable={false} className="kc-img__pic" />
      ) : (
        <SideStoredThumb sessionId={sessionId} blob={image.blob} alt={image.name} />
      )}
    </span>
  )
}

function SideStoredThumb({
  sessionId,
  blob,
  alt,
}: {
  sessionId: string
  blob: string
  alt: string
}) {
  const loaded = useStoredImage(sessionId, blob, true)
  if (loaded.state === 'ready') {
    return <img src={loaded.url} alt={alt} draggable={false} className="kc-img__pic" />
  }
  if (loaded.state === 'failed') {
    return (
      <span className="kc-img__fail">
        <PaneIcon icon={Alert02Icon} size={13} />
      </span>
    )
  }
  return <Skeleton className="size-full rounded-[inherit]" />
}

function SideQueueAction({
  label,
  tip = label,
  shortcut,
  disabled = false,
  onClick,
  children,
}: {
  label: string
  tip?: string
  shortcut?: string
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="kc-qi__btn"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>
        {tip}
        {shortcut && <span className="opacity-60"> {formatShortcut(shortcut)}</span>}
      </TooltipContent>
    </Tooltip>
  )
}

function ReturnGlyph() {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M20 5v6a4 4 0 0 1-4 4H4" />
      <path d="m9 10-5 5 5 5" />
    </svg>
  )
}
