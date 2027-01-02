import { useEffect, useState } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { agentInboxHostKey } from '@shared/home-inbox'
import { botKey, hostOfBotKey, hostOfSessionKey, sessionKeyForHost } from '@renderer/lib/host'
import {
  isPageHidden,
  isWindowUnfocused,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'
import { inboxSync, isFlushingInboxLoad, useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import {
  flushingSessionListHosts,
  listedRemoteSessionHosts,
  subscribeSessionListFlush,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { useInboxUiStore } from './inbox-store'
import type { InboxSenderRow } from './senders-model'

const INBOX_SURFACE_SELECTOR = '.k-ib-sheet, .k-ib-panel, .k-oi-two, .k-oi-empty-wrap'
const OVERLAY_SELECTOR = '[role^="menu"], [role="listbox"], [role$="dialog"]'
const NON_INBOX_CHROME_SELECTOR =
  'input, textarea, select, [data-sidebar-activity-view], .ui-as-side, .kettu-ab-panel, .cm-editor'
const FOCUS_RESTORE_CLICK_WINDOW_MS = 1_000

function itemRevision(
  item: Pick<AgentInboxItem, 'updatedAt' | 'title' | 'context' | 'times'>,
): string {
  return `${item.updatedAt}|${item.title}|${item.context}|${item.times ?? ''}`
}

export function isForegroundWindow(): boolean {
  if (isPageHidden() || isWindowUnfocused()) return false
  if (typeof document !== 'undefined' && typeof document.hasFocus === 'function') {
    return document.hasFocus()
  }
  return true
}

export function useWindowForeground(): boolean {
  const [foreground, setForeground] = useState(isForegroundWindow)
  useEffect(() => {
    const sync = () => setForeground(isForegroundWindow())
    const unsubVisibility = subscribePageVisibility(sync)
    const unsubBlurred = subscribeWindowBlurred(sync)
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    sync()
    return () => {
      unsubVisibility()
      unsubBlurred()
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
    }
  }, [])
  return foreground
}

function hydratedBotHostKeys(state = useBotsStore.getState()): string[] {
  const keys = Object.keys(state.loadedHosts).filter((key) => Boolean(state.loadedHosts[key]))
  const localLoaded = Boolean(state.loadedHosts['']) || (state.loaded && state.error === null)
  if (localLoaded && !keys.includes('')) keys.push('')
  return keys
}

function hydratedInboxHostKeys(state = useAgentInboxStore.getState()): string[] {
  return Object.keys(state.loadedHosts).filter((key) => Boolean(state.loadedHosts[key]))
}

function hydratedSessionHostIds(state = useSessionsStore.getState()): Set<string | null> {
  const hosts = new Set<string | null>(listedRemoteSessionHosts())
  if (state.loaded) hosts.add(null)
  return hosts
}

function collectAcknowledgedItems(
  byId = useAgentInboxStore.getState().byId,
): Record<string, string> {
  const snapshot: Record<string, string> = {}
  for (const item of Object.values(byId)) {
    snapshot[item.id] = itemRevision(item)
  }
  return snapshot
}

function collectUnreadBots(byId = useBotsStore.getState().byId): Set<string> {
  const unread = new Set<string>()
  for (const id in byId) {
    if (Object.hasOwn(byId, id) && byId[id]?.unread) unread.add(id)
  }
  return unread
}

function collectUnreadSessions(byId = useSessionsStore.getState().byId): Set<string> {
  const unread = new Set<string>()
  for (const id in byId) {
    if (Object.hasOwn(byId, id) && byId[id]?.attention === 'unread') unread.add(id)
  }
  return unread
}

function isInsideInboxSurface(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest(OVERLAY_SELECTOR)) return false
  return Boolean(target.closest(INBOX_SURFACE_SELECTOR))
}

function isQualifyingInboxKeydown(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest(OVERLAY_SELECTOR)) return false
  if (target?.closest(INBOX_SURFACE_SELECTOR)) {
    return !/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(event.key)
  }
  if (
    event.defaultPrevented ||
    target?.closest(NON_INBOX_CHROME_SELECTOR) ||
    useInboxUiStore.getState().requestCardOpen ||
    (target instanceof HTMLElement && target.isContentEditable)
  ) {
    return false
  }
  return /^(ArrowUp|ArrowDown|r|R)$/.test(event.key)
}

interface InitialBaseline {
  foreground: boolean
  inboxState: ReturnType<typeof useAgentInboxStore.getState>
  botHostKeys: string[]
  sessionHosts: Set<string | null>
  inboxHostKeys: string[]
  items: Record<string, string>
  unreadBots: Set<string>
  unreadSessions: Set<string>
  openedAt: number
}

interface AutoReadViewState {
  foreground: boolean
  acknowledgedItems: Record<string, string>
  acknowledgedBots: ReadonlySet<string>
  acknowledgedSessions: ReadonlySet<string>
  itemsById: Record<string, AgentInboxItem>
  epochPrefix: string
}

function captureInitialBaseline(): InitialBaseline {
  const inboxState = useAgentInboxStore.getState()
  const botsState = useBotsStore.getState()
  const sessionsState = useSessionsStore.getState()
  return {
    foreground: isForegroundWindow(),
    inboxState,
    botHostKeys: hydratedBotHostKeys(botsState),
    sessionHosts: hydratedSessionHostIds(sessionsState),
    inboxHostKeys: hydratedInboxHostKeys(inboxState),
    items: collectAcknowledgedItems(inboxState.byId),
    unreadBots: collectUnreadBots(botsState.byId),
    unreadSessions: collectUnreadSessions(sessionsState.byId),
    openedAt: Date.now(),
  }
}

export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): string | false {
  const [baseline] = useState(captureInitialBaseline)
  const [viewState, setViewState] = useState<AutoReadViewState>(() => ({
    foreground: baseline.foreground,
    acknowledgedItems: baseline.items,
    acknowledgedBots: baseline.unreadBots,
    acknowledgedSessions: baseline.unreadSessions,
    itemsById: baseline.inboxState.byId,
    epochPrefix: '1:',
  }))

  useEffect(() => {
    const abortController = new AbortController()
    const liveItems = new Set<string>()
    const liveBots = new Set<string>()
    const liveSessions = new Set<string>()

    const seenBotHosts = new Set<string>(baseline.botHostKeys)
    const seenSessionHosts = new Set<string | null>(baseline.sessionHosts)
    const seenInboxHosts = new Set<string>(baseline.inboxHostKeys)

    let acknowledgedItems: Record<string, string> = { ...baseline.items }
    let acknowledgedBots = new Set<string>(baseline.unreadBots)
    let acknowledgedSessions = new Set<string>(baseline.unreadSessions)
    let knownUnreadBots = new Set<string>(baseline.unreadBots)
    let knownUnreadSessions = new Set<string>(baseline.unreadSessions)
    let openedAt = baseline.openedAt
    let interactionEpoch = 1
    let pendingFocusAckUntil = 0

    const publish = () => {
      setViewState({
        foreground: isForegroundWindow(),
        acknowledgedItems: { ...acknowledgedItems },
        acknowledgedBots: new Set(acknowledgedBots),
        acknowledgedSessions: new Set(acknowledgedSessions),
        itemsById: useAgentInboxStore.getState().byId,
        epochPrefix: `${interactionEpoch}:`,
      })
    }

    const acknowledgeNow = () => {
      const inboxState = useAgentInboxStore.getState()
      const botsState = useBotsStore.getState()
      const sessionsState = useSessionsStore.getState()
      acknowledgedItems = collectAcknowledgedItems(inboxState.byId)
      knownUnreadBots = collectUnreadBots(botsState.byId)
      knownUnreadSessions = collectUnreadSessions(sessionsState.byId)
      acknowledgedBots = new Set(knownUnreadBots)
      acknowledgedSessions = new Set(knownUnreadSessions)
      for (const hostKey of hydratedInboxHostKeys(inboxState)) seenInboxHosts.add(hostKey)
      for (const hostKey of hydratedBotHostKeys(botsState)) seenBotHosts.add(hostKey)
      for (const hostId of hydratedSessionHostIds(sessionsState)) seenSessionHosts.add(hostId)
      openedAt = Date.now()
      interactionEpoch += 1
      pendingFocusAckUntil = 0
      liveItems.clear()
      liveBots.clear()
      liveSessions.clear()
      publish()
    }

    const syncForeground = () => {
      const nowForeground = isForegroundWindow()
      if (nowForeground && pendingFocusAckUntil > 0) {
        if (performance.now() <= pendingFocusAckUntil) {
          acknowledgeNow()
          return
        }
        pendingFocusAckUntil = 0
      }
      setViewState((prev) =>
        prev.foreground === nowForeground ? prev : { ...prev, foreground: nowForeground },
      )
    }

    const seedFromEligibleReports = (
      source: 'inbox' | 'bots' | 'sessions',
      isHydratingHost: (hostId: string | null) => boolean,
    ): boolean => {
      const inboxState = useAgentInboxStore.getState()
      let changed = false
      for (const item of Object.values(inboxState.byId)) {
        const hostId = inboxState.hosts[item.id] ?? null
        if (liveItems.has(item.id) || !isHydratingHost(hostId)) continue
        if (source !== 'inbox' && !(item.id in acknowledgedItems)) continue

        const rawBot = item.botId || (item.sender?.kind === 'bot' ? item.sender.id : null)
        const scopedSessionId = sessionKeyForHost(item.sessionId, hostId)
        const scopedBotId = rawBot ? botKey(hostId, rawBot) : null
        const provenPreOpen = source !== 'inbox' || item.updatedAt < openedAt + inboxSync(hostId)

        if (!provenPreOpen && item.unread) {
          liveItems.add(item.id)
          if (scopedSessionId !== null) {
            liveSessions.add(scopedSessionId)
            acknowledgedSessions.delete(scopedSessionId)
          }
          if (scopedBotId) {
            liveBots.add(scopedBotId)
            acknowledgedBots.delete(scopedBotId)
          }
          changed = true
          continue
        }

        if (source === 'inbox') {
          const rev = itemRevision(item)
          if (acknowledgedItems[item.id] !== rev) {
            acknowledgedItems[item.id] = rev
            changed = true
          }
        }

        if (
          provenPreOpen &&
          source !== 'bots' &&
          scopedSessionId !== null &&
          knownUnreadSessions.has(scopedSessionId) &&
          !liveSessions.has(scopedSessionId) &&
          !acknowledgedSessions.has(scopedSessionId)
        ) {
          acknowledgedSessions.add(scopedSessionId)
          changed = true
        }

        if (
          provenPreOpen &&
          source !== 'sessions' &&
          scopedBotId !== null &&
          knownUnreadBots.has(scopedBotId) &&
          !liveBots.has(scopedBotId) &&
          !acknowledgedBots.has(scopedBotId)
        ) {
          acknowledgedBots.add(scopedBotId)
          changed = true
        }
      }
      return changed
    }

    const reconcileBots = () => {
      const botsState = useBotsStore.getState()
      const currentHostKeys = hydratedBotHostKeys(botsState)
      const newlyHydratedHosts = new Set<string>()
      for (const hostKey of currentHostKeys) {
        if (!seenBotHosts.has(hostKey)) {
          seenBotHosts.add(hostKey)
          newlyHydratedHosts.add(hostKey)
        }
      }

      const currentUnread = collectUnreadBots(botsState.byId)
      let changed = false
      for (const botId of [...acknowledgedBots]) {
        if (!currentUnread.has(botId)) {
          acknowledgedBots.delete(botId)
          changed = true
        }
      }
      for (const botId of currentUnread) {
        if (!knownUnreadBots.has(botId)) {
          const hostKey = hostOfBotKey(botId) ?? ''
          if (!newlyHydratedHosts.has(hostKey)) {
            liveBots.add(botId)
          }
        }
      }
      knownUnreadBots = currentUnread

      if (newlyHydratedHosts.size > 0) {
        if (seedFromEligibleReports('bots', (hostId) => newlyHydratedHosts.has(hostId ?? ''))) {
          changed = true
        }
      }
      if (changed) publish()
    }

    const reconcileSessions = (
      nextState = useSessionsStore.getState(),
      prevState?: ReturnType<typeof useSessionsStore.getState>,
    ) => {
      if (prevState && nextState.byId === prevState.byId && nextState.loaded === prevState.loaded) {
        return
      }

      const flushing = flushingSessionListHosts()
      const newlyHydratedHosts = new Set<string | null>()
      for (const hostId of flushing) {
        if (!seenSessionHosts.has(hostId)) {
          seenSessionHosts.add(hostId)
          newlyHydratedHosts.add(hostId)
        }
      }
      if (!prevState) {
        for (const hostId of hydratedSessionHostIds(nextState)) {
          if (!seenSessionHosts.has(hostId)) {
            seenSessionHosts.add(hostId)
            newlyHydratedHosts.add(hostId)
          }
        }
      }

      let changed = false
      for (const sessionId of [...knownUnreadSessions]) {
        if (nextState.byId[sessionId]?.attention !== 'unread') {
          knownUnreadSessions.delete(sessionId)
          if (acknowledgedSessions.delete(sessionId)) changed = true
        }
      }
      for (const id in nextState.byId) {
        if (!Object.hasOwn(nextState.byId, id)) continue
        if (nextState.byId[id]?.attention !== 'unread') continue
        if (!knownUnreadSessions.has(id)) {
          knownUnreadSessions.add(id)
          const hostId = hostOfSessionKey(id)
          if (!newlyHydratedHosts.has(hostId)) {
            liveSessions.add(id)
          }
        }
      }

      if (newlyHydratedHosts.size > 0) {
        if (seedFromEligibleReports('sessions', (hostId) => newlyHydratedHosts.has(hostId))) {
          changed = true
        }
      }
      if (changed) publish()
    }

    const reconcileInbox = (
      nextState = useAgentInboxStore.getState(),
      prevState = baseline.inboxState,
    ) => {
      const byIdChanged = nextState.byId !== prevState.byId
      const newlyHydratedKeys = new Set<string>()
      for (const hostKey of hydratedInboxHostKeys(nextState)) {
        if (!seenInboxHosts.has(hostKey)) {
          seenInboxHosts.add(hostKey)
          newlyHydratedKeys.add(hostKey)
        }
      }

      if (byIdChanged) {
        for (const id in nextState.byId) {
          if (!Object.hasOwn(nextState.byId, id)) continue
          const nextItem = nextState.byId[id]!
          const prevItem = prevState.byId[id]
          if (nextItem === prevItem) continue
          const hostId = nextState.hosts[id] ?? null
          const hostKey = agentInboxHostKey(hostId)
          const inFirstLoad =
            isFlushingInboxLoad(hostId) &&
            (!seenInboxHosts.has(hostKey) || newlyHydratedKeys.has(hostKey))
          if (inFirstLoad) continue

          if (!prevItem || (nextItem.unread && itemRevision(nextItem) !== itemRevision(prevItem))) {
            liveItems.add(id)
          }
        }
      }

      let changed = byIdChanged
      if (newlyHydratedKeys.size > 0) {
        if (
          seedFromEligibleReports('inbox', (hostId) =>
            newlyHydratedKeys.has(agentInboxHostKey(hostId)),
          )
        ) {
          changed = true
        }
      }
      if (changed || isForegroundWindow() !== baseline.foreground) {
        publish()
      }
    }

    reconcileBots()
    reconcileSessions()
    reconcileInbox()

    const unsubs = [
      useAgentInboxStore.subscribe((state, prev) => reconcileInbox(state, prev)),
      useBotsStore.subscribe((state, prev) => {
        if (
          state.byId === prev.byId &&
          state.loaded === prev.loaded &&
          state.loadedHosts === prev.loadedHosts
        ) {
          return
        }
        reconcileBots()
      }),
      useSessionsStore.subscribe((state, prev) => reconcileSessions(state, prev)),
      subscribeSessionListFlush((flushedHosts) => {
        const newlyHydratedHosts = new Set<string | null>()
        for (const hostId of flushedHosts) {
          if (!seenSessionHosts.has(hostId)) {
            seenSessionHosts.add(hostId)
            newlyHydratedHosts.add(hostId)
          }
        }
        if (newlyHydratedHosts.size > 0) {
          if (seedFromEligibleReports('sessions', (hostId) => newlyHydratedHosts.has(hostId))) {
            publish()
          }
        }
      }),
      subscribePageVisibility(syncForeground),
      subscribeWindowBlurred(syncForeground),
      useViewStore.subscribe((state, prev) => {
        if (
          state.sidebarResetSeq.overview !== prev.sidebarResetSeq.overview &&
          isForegroundWindow()
        ) {
          acknowledgeNow()
        }
      }),
      useInboxUiStore.subscribe((state, prev) => {
        if (state.heldUnreadSenderKey && state.heldUnreadSenderKey !== prev.heldUnreadSenderKey) {
          acknowledgeNow()
        }
      }),
    ]

    const onPointerDown = (event: Event) => {
      if (isPageHidden() || !isInsideInboxSurface(event.target)) return
      if (isForegroundWindow()) {
        acknowledgeNow()
      } else {
        pendingFocusAckUntil = performance.now() + FOCUS_RESTORE_CLICK_WINDOW_MS
      }
    }

    const onClick = (event: Event) => {
      if (
        pendingFocusAckUntil > 0 &&
        !isPageHidden() &&
        isForegroundWindow() &&
        isInsideInboxSurface(event.target)
      ) {
        acknowledgeNow()
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (isForegroundWindow() && isQualifyingInboxKeydown(event)) {
        acknowledgeNow()
      }
    }

    window.addEventListener('focus', syncForeground, { signal: abortController.signal })
    window.addEventListener('blur', syncForeground, { signal: abortController.signal })
    window.addEventListener('pointerdown', onPointerDown, {
      capture: true,
      signal: abortController.signal,
    })
    window.addEventListener('click', onClick, {
      capture: true,
      signal: abortController.signal,
    })
    document.addEventListener('keydown', onKeyDown, { signal: abortController.signal })

    return () => {
      for (const unsub of unsubs) unsub()
      abortController.abort()
    }
  }, [baseline])

  if (!viewState.foreground || !sender) return false
  if (sender.bot?.unread && !viewState.acknowledgedBots.has(sender.bot.id)) return false
  const sessionEligible =
    sender.session?.attention !== 'unread' ||
    sender.session.manualUnread === true ||
    (sender.sessionId !== null && viewState.acknowledgedSessions.has(sender.sessionId))
  if (!sessionEligible) return false

  const itemsEligible = sender.itemIds.every((id) => {
    const ackRev = viewState.acknowledgedItems[id]
    if (!ackRev) return false
    const current = viewState.itemsById[id]
    return !current?.unread || ackRev === itemRevision(current)
  })
  return itemsEligible ? `${viewState.epochPrefix}${sender.key}` : false
}
