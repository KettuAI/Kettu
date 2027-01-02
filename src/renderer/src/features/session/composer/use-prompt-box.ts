import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import { resolveComposerPasteAction } from '@shared/composer-attachments'
import { SESSION_MENTION_LIMIT, type SessionMentionRef } from '@shared/bot-session-mentions'
import type { BrowserElementAnnotation } from '@shared/browser'
import type { HostMentionRef } from '@shared/host-mentions'
import type { ModelMentionRef } from '@shared/model-mentions'
import type { PendingSend } from '@shared/pending-send'
import type { PluginMentionRef } from '@shared/plugin-refs'
import { applySlashChoice, leadingCommands, leadingNames, mentionedSkills } from '@shared/slash'
import { isSkillCommand, isStackableCommand } from '@shared/thread'
import { putBackDraft } from '@renderer/app/actions'
import { onAppEvent, type AppEvent, type CaptureAnswer } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { usePane } from '@renderer/features/split/pane-context'
import { errorMessage } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { isWeb } from '@renderer/lib/platform'
import { startArtifactPick } from '@renderer/stores/artifact-pick'
import { useBrowserStore } from '@renderer/stores/browser'
import { isHostOnline, otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { isAwayTab } from '@renderer/stores/tab-windows'
import { useThreadsStore } from '@renderer/stores/threads'
import { hasSessionSidePanel, openSingleTab } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  selectDraft,
  setDraftAttachments,
  useAttachmentsStore,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import {
  draftArtifactAttachments,
  hydrateDraftArtifactAttachments,
  restoreDraftArtifactAttachments,
  setDraftArtifactAttachments,
  useDraftArtifactAttachments,
  type AttachedArtifact,
} from './artifact-attachments'
import {
  draftBrowserAnnotations,
  hydrateDraftBrowserAnnotations,
  restoreDraftBrowserAnnotations,
  setDraftBrowserAnnotations,
  useDraftBrowserAnnotations,
} from './browser-annotations'
import {
  draftDelegateTarget,
  hydrateDraftDelegateTarget,
  restoreDraftDelegateTarget,
  setDraftDelegateTarget,
  useDraftDelegateTarget,
  type DelegateTarget,
} from './delegation'
import {
  attachBrowserPage,
  attachDroppedFiles,
  attachImages,
  attachPastedFiles,
  attachPastedText,
  attachPicture,
  commitRemovals,
  pastedImages,
  pastedText,
  pasteAsText,
  pickAttachments,
} from './attachments'
import { pendingSendStateOf, showsDraft, watchDraftSend, type PendingSendState } from './draft-send'
import {
  clearDraft,
  flushDraft,
  readDraft,
  readPendingSend,
  writeDraft,
  type DraftQuote,
} from './drafts'
import {
  CLIPBOARD_QUOTES_MIME,
  addDraftQuote,
  decodeClipboardQuotes,
  draftQuotes,
  hydrateDraftQuotes,
  importDraftQuotes,
  inlineInsertion,
  quoteToken,
  restoreDraftQuotes,
  setDraftQuotes,
  type DraftQuoteInput,
} from './draft-quotes'
import type { ComposerEditorHandle } from './editor'
import { mapCaretOffset, normalizeLineBreaks } from './editor-selection'
import {
  draftHostMentions,
  hydrateDraftHostMentions,
  restoreDraftHostMentions,
  setDraftHostMentions,
} from './host-mentions'
import {
  draftModelMentions,
  hydrateDraftModelMentions,
  restoreDraftModelMentions,
  setDraftModelMentions,
} from './model-mentions'
import {
  draftMentions,
  hydrateDraftMentions,
  restoreDraftMentions,
  setDraftMentions,
} from './plugin-mentions'
import {
  addDraftSessionMention,
  draftSessionMentions,
  findExistingSessionMentionEnd,
  hydrateDraftSessionMentions,
  restoreDraftSessionMentions,
  setDraftSessionMentions,
  type AddSessionMentionInput,
} from './session-mentions'
import { pictureError, takePictures, type MessagePictureRef } from '../media/picture-source'
import { useInputHistory } from './use-input-history'
import { useStableCallback } from './use-stable-callback'

// The state of the box both composers share, the session's and New session's; see PromptBox.

/** What a send takes out of the box, and puts back when it fails. */
export interface Taken {
  prompt: string
  held: DraftAttachment[]
  mentions: readonly PluginMentionRef[]
  quotes: readonly DraftQuote[]
  sessionMentions: readonly SessionMentionRef[]
  modelMentions: readonly ModelMentionRef[]
  hostMentions: readonly HostMentionRef[]
  artifacts: readonly AttachedArtifact[]
  browserAnnotations: readonly BrowserElementAnnotation[]
  delegateTarget: DelegateTarget | null
  /** The send of this draft that got no answer. */
  pending?: PendingSend | null
}

export type PromptBoxState = ReturnType<typeof usePromptBox>

/**
 * The box's text and caret, kept outside React state: a key or a caret move renders again only
 * what reads a value it changed, through `useBoxText`.
 */
export class BoxText {
  private readonly listeners = new Set<() => void>()
  public text: string
  /** The caret, or null while a range is selected, for telling which `@` word it is in. */
  public caret: number | null
  constructor(text: string, caret: number | null = null) {
    this.text = normalizeLineBreaks(text)
    this.caret = caret === null ? null : mapCaretOffset(text, caret, this.text.length)
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  set(text: string, caret: number | null): void {
    const normalized = normalizeLineBreaks(text)
    const nextCaret = caret === null ? null : mapCaretOffset(text, caret, normalized.length)
    if (normalized === this.text && nextCaret === this.caret) return
    this.text = normalized
    this.caret = nextCaret
    for (const listener of this.listeners) listener()
  }
}

/**
 * A value read from the box's text and caret, which renders again only when it changes, so it
 * must be a primitive or otherwise compare equal while it means the same.
 */
export function useBoxText<T>(
  box: { source: BoxText },
  select: (text: string, caret: number | null) => T,
): T {
  const { source } = box
  const read = () => select(source.text, source.caret)
  return useSyncExternalStore(source.subscribe, read, read)
}

/**
 * Draws what depends on the box's text. A composer reads the text through this where it is used:
 * between an empty box and its first character only these small parts render, not the composer.
 */
export function BoxReads<T>({
  box,
  read,
  children,
}: {
  box: { source: BoxText }
  read: (text: string) => T
  children: (value: T) => ReactNode
}): ReactNode {
  return children(useBoxText(box, read))
}

/** A box's text, and whether the box holds something to stash with it. */
export interface StashDraft {
  source: BoxText
  holds: (text: string) => boolean
}

/**
 * Whether a `focus-composer` event targets this composer: explicit `paneId` matches that pane
 * even before its focused state flushes; explicit `sessionId` matches that session; otherwise only
 * the focused pane's composer responds.
 */
export function matchesFocusComposer(
  event: { sessionId?: string | null; paneId?: string | null },
  target: { sessionId: string | null; paneId: string | null; focused: boolean },
): boolean {
  if (event.paneId != null) {
    return (
      event.paneId === target.paneId &&
      (event.sessionId == null || event.sessionId === target.sessionId)
    )
  }
  if (event.sessionId != null) return event.sessionId === target.sessionId
  return target.focused
}

/**
 * Appends `added` after `current` separated by a blank line, ignoring whitespace-only drafts so
 * inserted blocks start cleanly at the top.
 */
export function appendComposerText(current: string, added: string): string {
  const existing = current.replace(/\s+$/, '')
  return existing ? `${existing}\n\n${added}` : added
}

/**
 * The box's state, kept in the draft `draft`. `sessionId` is the session whose `insert-into-composer`
 * events it takes besides those for no session; null for New session. While `disabled`, nothing
 * is attached.
 */
export function usePromptBox({
  draft,
  sessionId,
  sidePanel,
  projectPath,
  artifactProjectPath,
  noProject = false,
  hostId,
  disabled,
  attachmentsDisabled = false,
  attachmentsDisabledReason,
  onActivity,
}: {
  draft: string
  sessionId: string | null
  /** Side panel key paired with this composer (defaults to `sessionId` when omitted). */
  sidePanel?: string | null
  projectPath: string | null
  /** Canonical project path for scoping project artifacts (differs from projectPath in worktrees). */
  artifactProjectPath?: string | null
  /** True when the session or New session targets No project (scratch). */
  noProject?: boolean
  /** The host the message goes to, null for this computer; a host without a project has one too. */
  hostId: string | null
  disabled: boolean
  /** True when this composer mode takes text only and disallows adding draft attachments. */
  attachmentsDisabled?: boolean
  /** Warning shown when the user tries to attach via shortcut, paste, or drop while disabled. */
  attachmentsDisabledReason?: string
  /**
   * Typing or attaching, as New session's prepared session watches for; also focusing the box,
   * which only looks at it.
   */
  onActivity?: (looksOnly?: boolean) => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const [source] = useState(() => {
    hydrateDraftMentions(draft)
    hydrateDraftQuotes(draft)
    hydrateDraftSessionMentions(draft)
    hydrateDraftModelMentions(draft)
    hydrateDraftHostMentions(draft)
    hydrateDraftArtifactAttachments(draft)
    hydrateDraftBrowserAnnotations(draft)
    hydrateDraftDelegateTarget(draft)
    return new BoxText(readDraft(draft))
  })
  const unsureText = t('prompt.sendUnsure')
  const unconfirmedText = t('prompt.sendUnconfirmed')
  const pendingSendError = useCallback(
    (state: PendingSendState) =>
      state === 'checking' ? unsureText : state === 'unconfirmed' ? unconfirmedText : null,
    [unsureText, unconfirmedText],
  )
  const [pendingSendState, setPendingSendState] = useState<PendingSendState>(() =>
    pendingSendStateOf(draft),
  )
  const [error, setError] = useState<string | null>(() =>
    pendingSendError(pendingSendStateOf(draft)),
  )
  // Each Mod+Shift+A for this composer asks the plus menu to open once more.
  const [addRequest, setAddRequest] = useState(0)
  const [artifactPickerOpen, setArtifactPickerOpen] = useState(false)
  const [delegatePickerOpen, setDelegatePickerOpen] = useState(false)
  const [remoteFolderPickerOpen, setRemoteFolderPickerOpen] = useState(false)
  const [remoteFolderPickerMounted, setRemoteFolderPickerMounted] = useState(false)
  const [remoteFilePickerOpen, setRemoteFilePickerOpen] = useState(false)
  const [remoteFilePickerMounted, setRemoteFilePickerMounted] = useState(false)
  const editor = useRef<ComposerEditorHandle>(null)
  const {
    position: historyPosition,
    isBrowsing: isBrowsingHistory,
    move: moveHistory,
    cancel: cancelHistory,
    close: closeHistory,
    leave: leaveHistory,
  } = useInputHistory({
    sessionId,
    disabled,
    editor,
    // Not written to the draft: the draft stays what it was until the text is edited.
    onShow: (next) => {
      source.set(next, null)
      setError(null)
    },
    onError: () => setError(t('prompt.historyFailed')),
  })
  // Only the focused pane's composer takes the events sent to no session in particular.
  const pane = usePane()
  const paneId = pane?.paneId ?? null
  const paneFocused = pane?.focused ?? true
  const focused = useRef(paneFocused)
  useEffect(() => {
    focused.current = paneFocused
  }, [paneFocused])
  const attachments = useAttachmentsStore(selectDraft(draft))
  const artifacts = useDraftArtifactAttachments(draft)
  const browserAnnotations = useDraftBrowserAnnotations(draft)
  const delegateTarget = useDraftDelegateTarget(draft)

  const activeDraft = useRef(draft)
  useEffect(() => {
    if (activeDraft.current === draft) return
    const previous = activeDraft.current
    flushDraft(previous)
    activeDraft.current = draft
    hydrateDraftMentions(draft)
    hydrateDraftQuotes(draft)
    hydrateDraftSessionMentions(draft)
    hydrateDraftModelMentions(draft)
    hydrateDraftHostMentions(draft)
    hydrateDraftArtifactAttachments(draft)
    hydrateDraftBrowserAnnotations(draft)
    hydrateDraftDelegateTarget(draft)
    closeHistory()
    const next = readDraft(draft)
    const current = editor.current?.text() ?? source.text
    // A draft carried along to the new target left the old one, so the box goes on with its caret
    // and undo history. Any other draft starts anew, even one with the same text.
    const carried = next === current && readDraft(previous) !== current
    if (!carried) {
      source.set(next, null)
      editor.current?.openDraft(next)
    } else if (source.text !== next) {
      source.set(next, source.caret)
    }
    setArtifactPickerOpen(false)
    setDelegatePickerOpen(false)
    setRemoteFolderPickerOpen(false)
    setRemoteFilePickerOpen(false)
    const nextPendingState = pendingSendStateOf(draft)
    setPendingSendState(nextPendingState)
    setError(pendingSendError(nextPendingState))
  }, [draft, source, closeHistory, pendingSendError])
  useEffect(() => showsDraft(draft, () => editor.current?.text() ?? source.text), [draft, source])
  // Sync external draft mutations (e.g. failed send restore) when a kept composer becomes visible
  // again from an Activity slot, without clobbering restored input-history browsing.
  const needsRevealSync = useRef(false)
  const syncDraftOnReveal = useEffectEvent(() => {
    if (activeDraft.current !== draft) return
    hydrateDraftMentions(draft)
    hydrateDraftQuotes(draft)
    hydrateDraftSessionMentions(draft)
    hydrateDraftModelMentions(draft)
    hydrateDraftHostMentions(draft)
    hydrateDraftArtifactAttachments(draft)
    hydrateDraftBrowserAnnotations(draft)
    hydrateDraftDelegateTarget(draft)
    if (isBrowsingHistory()) return
    const stored = readDraft(draft)
    const current = editor.current?.text() ?? source.text
    if (stored !== current) {
      source.set(stored, null)
      editor.current?.openDraft(stored)
    } else if (source.text !== stored) {
      source.set(stored, null)
    }
  })
  useLayoutEffect(() => {
    if (needsRevealSync.current) {
      needsRevealSync.current = false
      syncDraftOnReveal()
    }
    return () => {
      needsRevealSync.current = true
    }
  }, [])
  const needsPendingSync = useRef(false)
  const pendingStateRef = useRef(pendingSendState)
  useEffect(() => {
    pendingStateRef.current = pendingSendState
  }, [pendingSendState])
  const syncPendingSendOnReveal = useEffectEvent(() => {
    const nextPendingState = pendingSendStateOf(draft)
    if (pendingStateRef.current === nextPendingState) return
    setPendingSendState(nextPendingState)
    setError((prevError) => {
      if (nextPendingState !== null) return pendingSendError(nextPendingState)
      return prevError === unsureText || prevError === unconfirmedText ? null : prevError
    })
  })
  useEffect(() => {
    let cancelled = false
    if (needsPendingSync.current) {
      needsPendingSync.current = false
      queueMicrotask(() => {
        if (!cancelled) syncPendingSendOnReveal()
      })
    }
    return () => {
      cancelled = true
      needsPendingSync.current = true
    }
  }, [])
  // A send that got no answer, from before the app restarted or the session was left, too.
  useEffect(() => watchDraftSend(draft, hostId), [draft, hostId])

  const activeHostId = useRef(hostId)
  useEffect(() => {
    if (activeHostId.current === hostId) return
    activeHostId.current = hostId
    setRemoteFolderPickerOpen(false)
    setRemoteFilePickerOpen(false)
  }, [hostId])

  const [prevAttachmentsDisabled, setPrevAttachmentsDisabled] = useState(attachmentsDisabled)
  if (prevAttachmentsDisabled !== attachmentsDisabled) {
    setPrevAttachmentsDisabled(attachmentsDisabled)
    if (attachmentsDisabled) {
      setRemoteFolderPickerOpen(false)
      setRemoteFilePickerOpen(false)
    }
  }

  useEffect(() => () => flushDraft(draft), [draft])

  const notifyAttachmentsDisabled = useStableCallback(() => {
    if (attachmentsDisabledReason) {
      toast(attachmentsDisabledReason, undefined, { tone: 'warning' })
    }
  })

  const limitError = useStableCallback((left: number) =>
    setError(left > 0 ? t('attachments.limit') : null),
  )
  // Another host's session uploads files/images from this computer and browses folders on that host.
  const remote = hostId !== null

  // A pick that is still open, or waiting for its grants, makes a second one a no-op.
  const picking = useRef(false)
  const full = attachments.length >= ATTACHMENT_LIMIT
  const isTargetHostOnline = () =>
    hostId !== null
      ? isHostOnline(otherHosts(useHostsStore.getState()).find((h) => h.id === hostId)?.connection)
      : isWeb
        ? isHostOnline(useWebHostStore.getState().host?.connection)
        : true
  const openRemoteFolderPicker = useStableCallback(() => {
    if (disabled) return
    if (attachmentsDisabled) {
      notifyAttachmentsDisabled()
      return
    }
    if (full) {
      setError(t('attachments.limit'))
      return
    }
    if (!isTargetHostOnline()) {
      setError(t('common:errors.hostOffline'))
      return
    }
    onActivity?.()
    setError(null)
    setRemoteFolderPickerMounted(true)
    setRemoteFolderPickerOpen(true)
  })
  const openRemoteFilePicker = useStableCallback(() => {
    if (disabled) return
    if (attachmentsDisabled) {
      notifyAttachmentsDisabled()
      return
    }
    if (full) {
      setError(t('attachments.limit'))
      return
    }
    if (!isTargetHostOnline()) {
      setError(t('common:errors.hostOffline'))
      return
    }
    if (hostId === null && isWeb && useWebHostStore.getState().info?.fileAttachments === false) {
      const label = useWebHostStore.getState().host?.name?.trim()
      setError(
        label
          ? t('attachments.remoteFilesUnsupported', { host: label })
          : t('attachments.remoteFilesUnsupportedUnnamed'),
      )
      return
    }
    onActivity?.()
    setError(null)
    setRemoteFilePickerMounted(true)
    setRemoteFilePickerOpen(true)
  })
  const pick = useStableCallback((kind: 'files' | 'folder') => {
    if (disabled || picking.current) return
    if (attachmentsDisabled) {
      notifyAttachmentsDisabled()
      return
    }
    if (kind === 'folder' && (remote || isWeb)) {
      openRemoteFolderPicker()
      return
    }
    if ((remote || isWeb) && !isTargetHostOnline()) {
      setError(t('common:errors.hostOffline'))
      return
    }
    if (full) {
      setError(t('attachments.limit'))
      return
    }
    picking.current = true
    onActivity?.()
    pickAttachments(draft, kind, projectPath, hostId)
      .then(limitError, (e: unknown) => setError(errorMessage(e)))
      .finally(() => {
        picking.current = false
      })
  })
  // No tile shows until the capture returns, so a second click meanwhile is a no-op.
  const capturing = useRef(false)
  const resolvedSidePanel = sidePanel !== undefined ? sidePanel : sessionId
  const browserId = resolvedSidePanel
  const screenshot = useStableCallback(() => {
    if (disabled || !browserId || capturing.current) return
    if (attachmentsDisabled) {
      notifyAttachmentsDisabled()
      return
    }
    if (full) {
      setError(t('attachments.limit'))
      return
    }
    capturing.current = true
    onActivity?.()
    const url = useBrowserStore.getState().bySession[browserId]?.url ?? null
    attachBrowserPage(draft, browserId, url, hostId)
      .then(limitError, (e: unknown) => setError(errorMessage(e)))
      .finally(() => {
        capturing.current = false
      })
  })
  const attachCapture = (file: File): CaptureAnswer => {
    if (attachmentsDisabled && attachmentsDisabledReason) {
      return { kind: 'refused', reason: attachmentsDisabledReason }
    }
    if (disabled || attachmentsDisabled) {
      return { kind: 'refused', reason: t('areaCapture.unavailable') }
    }
    if (!isTargetHostOnline()) {
      return { kind: 'refused', reason: t('common:errors.hostOffline') }
    }
    if (full) return { kind: 'refused', reason: t('attachments.limit') }
    onActivity?.()
    limitError(attachImages(draft, [file], hostId))
    editor.current?.focus()
    return { kind: 'attached' }
  }
  const onEvent = useEffectEvent((event: AppEvent) => {
    if (event.kind === 'add-attachments' && focused.current) pick('files')
    if (event.kind === 'open-add-menu' && focused.current) setAddRequest((n) => n + 1)
    if (event.kind === 'attach-capture' && focused.current)
      event.take(() => attachCapture(event.file))
    if (event.kind === 'drop-attachments' && event.draft === draft && !disabled) {
      if (attachmentsDisabled) {
        notifyAttachmentsDisabled()
        return
      }
      onActivity?.()
      const items = event.items ?? event.files.map((file) => ({ file, folder: false }))
      attachDroppedFiles(draft, items, hostId).then(
        ({ left, rejectedFolders }) => {
          if (rejectedFolders > 0) setError(t('attachments.folderWeb'))
          else limitError(left)
        },
        (e: unknown) => setError(errorMessage(e)),
      )
    }
  })

  const addPicture = useStableCallback((picture: MessagePictureRef) => {
    if (attachmentsDisabled) {
      notifyAttachmentsDisabled()
      return
    }
    onActivity?.()
    attachPicture(draft, picture, hostId).then(limitError, (e: unknown) =>
      setError(pictureError(e)),
    )
    editor.current?.focus()
  })
  useEffect(
    () => (disabled ? undefined : takePictures(draft, addPicture)),
    [draft, disabled, addPicture],
  )

  /** Adds `added` after what the box holds, on lines of its own. */
  const addText = useCallback(
    (added: string) => {
      const current = editor.current?.text() ?? source.text
      const next = appendComposerText(current, added)
      source.set(next, null)
      writeDraft(draft, next)
      editor.current?.setText(next)
      requestAnimationFrame(() => editor.current?.focus())
    },
    [draft, source],
  )

  /** Inserts `added` inline right after the current caret/selection with surrounding spacing. */
  const insertAtCaret = useCallback(
    (added: string) => {
      const current = editor.current?.text() ?? source.text
      const { before, snippet, after } = inlineInsertion(
        current,
        added,
        editor.current?.selection(),
      )
      if (editor.current) {
        editor.current.insert(snippet)
        const next = editor.current.text()
        const caret = editor.current.selection().to
        source.set(next, caret)
        writeDraft(draft, next)
      } else {
        const next = `${before}${snippet}${after}`
        const caret = before.length + snippet.length
        source.set(next, caret)
        writeDraft(draft, next)
      }
      requestAnimationFrame(() => editor.current?.focus())
    },
    [draft, source],
  )

  /** Inserts an inline quote chip at the active caret and stores its full text in the draft. */
  const insertQuote = useCallback(
    (input: DraftQuoteInput) => {
      const current = editor.current?.text() ?? source.text
      const quote = addDraftQuote(draft, current, input, editor.current?.selection())
      if (!quote) return false
      insertAtCaret(quoteToken(quote.id))
      return true
    },
    [draft, insertAtCaret, source],
  )

  /**
   * Inserts one or more session reference chips at the active caret (or end if never focused).
   * Already referenced sessions are not duplicated; when all requested sessions are already
   * present, moves the caret right after the last matching chip.
   */
  const insertSessionMentions = useCallback(
    (inputs: readonly AddSessionMentionInput[]) => {
      if (inputs.length === 0) return
      let live = editor.current?.text() ?? source.text
      const tokens: string[] = []
      let existingCaret: number | null = null
      let hitLimit = false

      for (const item of inputs) {
        const existingEnd = findExistingSessionMentionEnd(draft, live, item.sessionId)
        if (existingEnd !== null) {
          existingCaret = live[existingEnd] === ' ' ? existingEnd + 1 : existingEnd
          continue
        }
        const token = addDraftSessionMention(draft, live, item)
        if (token === null) {
          hitLimit = true
          break
        }
        tokens.push(token)
        // Update virtual text so subsequent items in a multi-select batch count against the limit.
        live = `${live} ${token}`
      }

      if (tokens.length > 0) {
        insertAtCaret(tokens.join(' '))
        if (hitLimit) {
          setError(t('mentions.sessionLimit', { count: SESSION_MENTION_LIMIT }))
        }
        return
      }
      if (hitLimit) {
        setError(t('mentions.sessionLimit', { count: SESSION_MENTION_LIMIT }))
        return
      }
      if (existingCaret !== null) {
        source.set(source.text, existingCaret)
        editor.current?.setSelection(existingCaret)
        requestAnimationFrame(() => editor.current?.focus())
      }
    },
    [draft, insertAtCaret, setError, source, t],
  )

  /** Puts a mention after what the box holds, in the same line, with a space after it. */
  const addMention = useCallback(
    (mention: string) => {
      const current = (editor.current?.text() ?? '').replace(/\s+$/, '')
      const next = current ? `${current} ${mention} ` : `${mention} `
      source.set(next, null)
      writeDraft(draft, next)
      editor.current?.setText(next)
      requestAnimationFrame(() => editor.current?.focus())
    },
    [draft, source],
  )

  /**
   * Puts an exclusive command at the start of the text unless it already starts with it, or
   * appends a stackable skill unless the message already references it.
   */
  const addCommand = useCallback(
    (name: string, skill = false) => {
      const current = editor.current?.text() ?? ''
      const command = `/${name}`
      let next: string
      if (skill) {
        if (mentionedSkills(current, [name]).length > 0) {
          next = current
        } else if (current === '') {
          next = `${command} `
        } else {
          const sep = /\s$/.test(current) ? '' : ' '
          next = `${current}${sep}${command} `
        }
      } else {
        const listed =
          (sessionId && useThreadsStore.getState().replicas[sessionId]?.state?.session.commands) ||
          []
        const chosen = listed.find((c) => !isSkillCommand(c) && c.name === name)
        const { names, stackable } = leadingNames(listed)
        const stacks = leadingCommands(current, names, stackable).some((c) =>
          stackable.includes(c.name),
        )
        const has = current.startsWith(command) && /^(\s|$)/.test(current.slice(command.length))
        if (stacks || (chosen && isStackableCommand(chosen))) {
          // As if picked from the list at the end of the text.
          const text = current === '' || /\s$/.test(current) ? current : `${current} `
          const entry = chosen ?? { name, description: '' }
          next = applySlashChoice(text, { start: text.length, query: '' }, entry, listed).text
        } else {
          next = has ? current : `${command} ${current.trimStart()}`
        }
      }
      source.set(next, null)
      writeDraft(draft, next)
      editor.current?.setText(next)
      requestAnimationFrame(() => editor.current?.focus())
    },
    [draft, sessionId, source],
  )

  useEffect(
    () =>
      onAppEvent((event) => {
        onEvent(event)
        if (
          event.kind === 'focus-composer' &&
          matchesFocusComposer(event, { sessionId, paneId, focused: focused.current })
        ) {
          editor.current?.focus()
        }
        if (event.kind === 'draft-written' && event.draft === draft) {
          closeHistory()
          const next = readDraft(draft)
          source.set(next, null)
          editor.current?.setText(next)
          if (event.focus) editor.current?.focus()
        }
        if (event.kind === 'send-arrived' && event.draft === draft) {
          setPendingSendState(null)
          setError(null)
        }
        if (event.kind === 'send-state' && event.draft === draft) {
          setPendingSendState(event.state)
          setError((prev) => {
            if (event.state !== null) return pendingSendError(event.state)
            return prev === unsureText || prev === unconfirmedText ? null : prev
          })
        }
        if (
          event.kind === 'insert-into-composer' &&
          (event.paneId != null
            ? event.paneId === paneId && (event.sessionId == null || event.sessionId === sessionId)
            : event.sessionId
              ? event.sessionId === sessionId
              : focused.current)
        ) {
          closeHistory()
          addText(event.text)
        }
        if (
          event.kind === 'quote-into-composer' &&
          !disabled &&
          event.draft === draft &&
          (event.paneId == null || event.paneId === paneId)
        ) {
          closeHistory()
          const inserted = insertQuote(event.quote)
          event.onResult?.(inserted)
        }
        if (
          event.kind === 'insert-at-caret' &&
          (event.sessionId ? event.sessionId === sessionId : focused.current)
        ) {
          closeHistory()
          insertAtCaret(event.text)
        }
        if (event.kind === 'command-into-composer' && event.sessionId === sessionId) {
          closeHistory()
          addCommand(event.name, event.skill)
        }
        if (event.kind === 'mention-into-composer' && event.draft === draft) {
          closeHistory()
          addMention(event.mention)
        }
        if (
          event.kind === 'session-into-composer' &&
          event.draft === draft &&
          (event.paneId == null || event.paneId === paneId)
        ) {
          closeHistory()
          insertSessionMentions(event.sessions)
        }
      }),
    [
      draft,
      sessionId,
      paneId,
      source,
      closeHistory,
      addText,
      insertAtCaret,
      insertQuote,
      disabled,
      insertSessionMentions,
      addCommand,
      addMention,
      pendingSendError,
      unsureText,
      unconfirmedText,
    ],
  )

  /** Typing changed the text and caret together: one store update per editor transaction. */
  const changed = useStableCallback((next: string, caret: number | null) => {
    closeHistory()
    source.set(next, caret)
    writeDraft(draft, next)
    onActivity?.()
  })
  /** Puts `next` in the box with the caret at `at`, the end by default. */
  const update = useStableCallback((next: string, at: number = next.length) => {
    closeHistory()
    writeDraft(draft, next)
    editor.current?.setText(next, at)
    source.set(next, at)
    onActivity?.()
  })
  /** Whether the draft `key` is the one on screen here now. */
  const shows = useStableCallback((key: string) => key === draft && editor.current !== null)

  /** Empties the box for a send. */
  const take = useStableCallback((): Taken => {
    closeHistory()
    // The editor's own text: keys typed just before the send may not have reached a render.
    const prompt = editor.current?.text() ?? source.text
    const held = attachments
    const mentions = draftMentions(draft)
    const quotes = draftQuotes(draft)
    const sessionMentions = draftSessionMentions(draft)
    const modelMentions = draftModelMentions(draft)
    const hostMentions = draftHostMentions(draft)
    const attachedArtifacts = draftArtifactAttachments(draft)
    const annotations = draftBrowserAnnotations(draft)
    const delegate = draftDelegateTarget(draft)
    const pending = readPendingSend(draft)
    editor.current?.setText('')
    // A draft put back after a failed send opens no mention until the caret moves.
    source.set('', null)
    // Clear auxiliary draft stores before `clearDraft` so their persistence hooks do not schedule
    // a trailing write after the draft entry and timer have been removed.
    setDraftAttachments(draft, [])
    commitRemovals(draft)
    setDraftMentions(draft, [])
    setDraftQuotes(draft, [])
    setDraftSessionMentions(draft, [])
    setDraftModelMentions(draft, [])
    setDraftHostMentions(draft, [])
    setDraftArtifactAttachments(draft, [])
    setDraftBrowserAnnotations(draft, [])
    setDraftDelegateTarget(draft, null)
    clearDraft(draft)
    setPendingSendState(null)
    setError(null)
    return {
      prompt,
      held,
      mentions,
      quotes,
      sessionMentions,
      modelMentions,
      hostMentions,
      artifacts: attachedArtifacts,
      browserAnnotations: annotations,
      delegateTarget: delegate,
      pending,
    }
  })
  /** A failed send's handler: its error, and its message back in the draft above what is there. */
  const restore = useStableCallback(
    ({
      prompt,
      held,
      mentions,
      quotes,
      sessionMentions,
      modelMentions,
      hostMentions,
      artifacts: attachedArtifacts,
      browserAnnotations: annotations,
      delegateTarget: delegate,
    }: Taken) =>
      (e: unknown) => {
        setError(sendErrorMessage(e))
        restoreDraftQuotes(draft, quotes)
        restoreDraftSessionMentions(draft, sessionMentions)
        restoreDraftModelMentions(draft, modelMentions)
        restoreDraftHostMentions(draft, hostMentions)
        putBackDraft(draft, prompt, held)
        restoreDraftMentions(draft, mentions)
        restoreDraftArtifactAttachments(draft, attachedArtifacts)
        restoreDraftBrowserAnnotations(draft, annotations)
        restoreDraftDelegateTarget(draft, delegate)
      },
  )

  const onPaste = useStableCallback((event: ClipboardEvent): boolean => {
    const data = event.clipboardData
    if (!data) return false
    const clipboardFiles = [...data.files]
    // Skip desktop clipboard file grants when attachments are disallowed in text-only mode.
    const diskFiles = attachmentsDisabled ? null : attachPastedFiles(draft, data, hostId)
    // Read clipboard text at most once when checking both image-with-table pastes and long text pastes.
    let cachedPlainText: string | undefined
    const readPlainText = (): string => {
      if (cachedPlainText === undefined) cachedPlainText = data.getData('text/plain')
      return cachedPlainText
    }
    const hasImageFile = clipboardFiles.some((file) => file.type.startsWith('image/'))
    const hasNonImageFiles = clipboardFiles.some((file) => !file.type.startsWith('image/'))
    const images = diskFiles === null && hasImageFile ? pastedImages(data, readPlainText()) : []
    const clipboardQuotes =
      diskFiles === null && images.length === 0
        ? decodeClipboardQuotes(data.getData(CLIPBOARD_QUOTES_MIME))
        : null
    const long =
      diskFiles === null && images.length === 0 && !clipboardQuotes
        ? pastedText(data, readPlainText())
        : null
    const action = resolveComposerPasteAction({
      attachmentsDisabled,
      hasDiskFiles: diskFiles !== null,
      hasMultipleFiles: clipboardFiles.length > 1,
      hasNonImageFiles,
      hasPastedImages: images.length > 0,
      hasClipboardQuotes: clipboardQuotes !== null,
      hasLongText: long !== null,
    })
    switch (action) {
      case 'attach-disk-files':
        event.preventDefault()
        onActivity?.()
        diskFiles!.then(limitError, (e: unknown) => setError(errorMessage(e)))
        return true
      case 'reject-attachments':
        event.preventDefault()
        notifyAttachmentsDisabled()
        return true
      case 'insert-quotes': {
        event.preventDefault()
        onActivity?.()
        const current = editor.current?.text() ?? source.text
        const inserted = importDraftQuotes(
          draft,
          current,
          clipboardQuotes!.raw,
          clipboardQuotes!.quotes,
          projectPath,
          editor.current?.selection(),
        )
        if (!inserted) {
          toast(t('chips.quoteTooLarge'), undefined, { tone: 'warning' })
          return true
        }
        if (editor.current) {
          editor.current.insert(inserted)
          const next = editor.current.text()
          const caret = editor.current.selection().to
          source.set(next, caret)
          writeDraft(draft, next)
        } else {
          const next = `${current}${inserted}`
          source.set(next, next.length)
          writeDraft(draft, next)
        }
        return true
      }
      case 'attach-images':
        event.preventDefault()
        onActivity?.()
        limitError(attachImages(draft, images, hostId))
        return true
      case 'attach-long-text':
        event.preventDefault()
        onActivity?.()
        limitError(attachPastedText(draft, long!, hostId))
        return true
      case 'allow-text':
        return false
    }
  })

  /** Puts a pasted text back in the box at the caret, in place of its tile. */
  const pasteBack = useStableCallback((key: string, pasted: string) => {
    pasteAsText(draft, key, pasted, (text) => editor.current?.insert(text))
    requestAnimationFrame(() => editor.current?.focus())
  })

  // Picked from the side panel's artifact list where the composer's panel has it; else a popover.
  const openArtifactPicker = useStableCallback(() => {
    if (disabled) return
    onActivity?.()
    const panel = resolvedSidePanel
    if (!panel || !hasSessionSidePanel(panel) || isAwayTab(panel, 'artifacts:')) {
      setArtifactPickerOpen(true)
      return
    }
    startArtifactPick({ panel, draft, hostId })
    openSingleTab(panel, 'artifacts')
  })

  const openDelegatePicker = useStableCallback(() => {
    if (disabled || !sessionId) return
    onActivity?.()
    setDelegatePickerOpen(true)
  })

  const focus = useCallback(() => {
    editor.current?.focus()
  }, [])
  const setCaret = useCallback((caret: number | null) => source.set(source.text, caret), [source])
  const focusActivity = useStableCallback(() => {
    onActivity?.(true)
  })
  const resolvedArtifactProjectPath =
    artifactProjectPath !== undefined ? artifactProjectPath : projectPath

  return useMemo(
    () => ({
      draft,
      sessionId,
      sidePanel: resolvedSidePanel,
      projectPath,
      artifactProjectPath: resolvedArtifactProjectPath,
      noProject,
      disabled,
      attachmentsDisabled,
      source,
      attachments,
      artifacts,
      browserAnnotations,
      delegateTarget,
      artifactPickerOpen,
      setArtifactPickerOpen,
      openArtifactPicker,
      delegatePickerOpen,
      setDelegatePickerOpen,
      openDelegatePicker,
      remoteFolderPickerOpen,
      remoteFolderPickerMounted,
      setRemoteFolderPickerOpen,
      openRemoteFolderPicker,
      remoteFilePickerOpen,
      remoteFilePickerMounted,
      setRemoteFilePickerOpen,
      openRemoteFilePicker,
      error,
      setError,
      pendingSendState,
      update,
      take,
      restore,
      editor,
      shows,
      focus,
      changed,
      historyPosition,
      moveHistory,
      cancelHistory,
      leaveHistory,
      // For the view.
      addRequest,
      setCaret,
      full,
      hostId,
      remote,
      pick,
      screenshot,
      onPaste,
      pasteAsText: pasteBack,
      onActivity: onActivity ? focusActivity : undefined,
      limitError,
    }),
    [
      draft,
      sessionId,
      resolvedSidePanel,
      projectPath,
      resolvedArtifactProjectPath,
      noProject,
      disabled,
      attachmentsDisabled,
      source,
      attachments,
      artifacts,
      browserAnnotations,
      delegateTarget,
      artifactPickerOpen,
      openArtifactPicker,
      delegatePickerOpen,
      openDelegatePicker,
      remoteFolderPickerOpen,
      remoteFolderPickerMounted,
      openRemoteFolderPicker,
      remoteFilePickerOpen,
      remoteFilePickerMounted,
      openRemoteFilePicker,
      error,
      pendingSendState,
      update,
      take,
      restore,
      shows,
      focus,
      changed,
      historyPosition,
      moveHistory,
      cancelHistory,
      leaveHistory,
      addRequest,
      setCaret,
      full,
      hostId,
      remote,
      pick,
      screenshot,
      onPaste,
      pasteBack,
      onActivity,
      focusActivity,
      limitError,
    ],
  )
}
