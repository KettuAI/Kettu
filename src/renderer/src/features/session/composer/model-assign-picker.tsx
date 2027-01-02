// Assignment-mode AgentModelPicker wrapper and standalone native Permission Mode panels:
// - `ModelAssignPopover`: opens Kettu's native `AgentModelPicker` (left agent rail + profile dots +
//   models + ratings + side-opening More models + Thinking Level) with an extra Permission mode row
//   directly below Thinking Level (hidden in Bot chats). Hovering or clicking Permission mode opens
//   Kettu's native Permission Mode menu docked beside the picker (matching More models flyout
//   cadence and mutually exclusive with it). Follows Option A confirm cadence: single-click selects
//   a model without closing; double-click, Enter, or clicking the footer Insert/Update button
//   commits the inline chip.
// - `ModelChipModePopover`: standalone native Permission Mode menu anchored directly to an inline
//   chip's trailing mode badge for one-click permission mode editing.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { Popover } from '@base-ui/react/popover'
import { ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus, DelegateTargetAgent } from '@shared/agent-host'
import { isFullAccessMode, type AgentId } from '@shared/agents'
import { clampModelMentionMode, type ModelMentionModeChoice } from '@shared/model-mentions'
import { filterMentionableHosts } from '@shared/host-mentions'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { AgentModelPicker } from '@renderer/features/agents/agent-model-picker'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { useOverlayPresence } from '@renderer/stores/overlays'
import type { BotAgentChoice } from '@renderer/lib/bot-ui-state'
import { formatShortcut } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { ensureHostModelProviders, useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentsOn, readHostAgents, useAgentsStore } from '@renderer/stores/agents'
import { isDelegatableAgentStatus } from './delegation'
import { useAllMentionableHosts } from './host-mentions'
import { TargetComputerPanelBody } from './model-assign-host-panel'
import {
  resolveModelMentionMetadata,
  resolveTargetAgentModes,
  useParentPermissionContext,
  type AddModelMentionInput,
  type TargetAgentModes,
} from './model-mentions'
import { MODE_GLYPH, modeLook, nextMode } from './modes'

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false
  return (
    document.documentElement.dataset.reduceMotion === 'always' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

/** Standalone native Kettu Permission Mode list body shared by side-docked and chip-anchored popovers. */
function PermissionModePanelBody({
  agentId,
  modes,
  selectedModeId,
  onPick,
  onClose,
  standalone = false,
  flySide,
  focusOnMount = false,
  showActiveOnMount = false,
}: {
  agentId?: AgentId
  modes: TargetAgentModes
  selectedModeId: string | null
  onPick: (choice: ModelMentionModeChoice) => void
  onClose: (restoreFocus?: boolean) => void
  /** True when rendered as a standalone popover (e.g. chip mode badge); enables arrow/Enter navigation immediately. */
  standalone?: boolean
  /** Side of the parent picker this panel is docked to, used for Escape/Arrow back navigation. */
  flySide?: 'left' | 'right'
  /** Focus the listbox container on mount (e.g. opened via click or keyboard from the Permission mode row). */
  focusOnMount?: boolean
  /** Immediately reveal the active-row gliding fill on mount (used when opened via keyboard). */
  showActiveOnMount?: boolean
}) {
  const { t } = useTranslation('composer')
  const allowedIds = useMemo(
    () => new Set(modes.allowedModes.map((m) => m.id)),
    [modes.allowedModes],
  )
  const enabledChoices = modes.allowedModes
  const hasRestricted = modes.allModes.some((m) => !allowedIds.has(m.id))
  const enabledIndices = useMemo(
    () =>
      modes.allModes.reduce<number[]>((acc, m, idx) => {
        if (allowedIds.has(m.id)) acc.push(idx)
        return acc
      }, []),
    [modes.allModes, allowedIds],
  )

  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const fillRef = useRef<HTMLSpanElement>(null)
  const fillShownRef = useRef(false)

  const initialIndex = useMemo(() => {
    const sel = modes.allModes.findIndex((m) => m.id === selectedModeId && allowedIds.has(m.id))
    return sel >= 0 ? sel : (enabledIndices[0] ?? -1)
  }, [modes.allModes, selectedModeId, allowedIds, enabledIndices])

  const [pointedIndex, setPointedIndex] = useState<number | null>(null)
  const [pointing, setPointing] = useState<boolean>(showActiveOnMount)

  const activeIndex =
    pointedIndex !== null &&
    pointedIndex >= 0 &&
    pointedIndex < modes.allModes.length &&
    allowedIds.has(modes.allModes[pointedIndex]!.id)
      ? pointedIndex
      : initialIndex

  useEffect(() => {
    if (focusOnMount || standalone) {
      panelRef.current?.focus({ preventScroll: true })
    }
  }, [focusOnMount, standalone])

  // Glide one shared fill layer behind the hovered or keyboard-active mode row, matching Kettu's
  // native PopMenu and ModelPicker flyout hover motion.
  useLayoutEffect(() => {
    const fill = fillRef.current
    if (!fill) return
    if (!pointing || activeIndex < 0) {
      fill.style.opacity = '0'
      fillShownRef.current = false
      return
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-mode-index="${activeIndex}"]`)
    if (!row) {
      fill.style.opacity = '0'
      fillShownRef.current = false
      return
    }
    fill.setAttribute('data-glide', String(fillShownRef.current && !prefersReducedMotion()))
    fill.style.transform = `translateY(${row.offsetTop}px)`
    fill.style.height = `${row.offsetHeight}px`
    fill.style.opacity = '1'
    fillShownRef.current = true
  }, [pointing, activeIndex, modes.allModes.length])

  useEffect(() => {
    const stepEnabled = (delta: 1 | -1) => {
      if (enabledIndices.length === 0) return
      setPointing(true)
      setPointedIndex((cur) => {
        const base = cur !== null ? cur : initialIndex
        const pos = enabledIndices.indexOf(base)
        if (pos < 0)
          return delta > 0 ? enabledIndices[0]! : enabledIndices[enabledIndices.length - 1]!
        return enabledIndices[(pos + delta + enabledIndices.length) % enabledIndices.length]!
      })
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
        return
      }
      if (flySide) {
        const backKey = flySide === 'right' ? 'ArrowLeft' : 'ArrowRight'
        if (
          event.key === backKey &&
          (panelRef.current?.contains(document.activeElement) || pointing)
        ) {
          event.preventDefault()
          event.stopPropagation()
          onClose(true)
          return
        }
      }
      if (event.key === 'Tab' && event.shiftKey && enabledChoices.length > 1) {
        event.preventDefault()
        event.stopPropagation()
        const nextVal = nextMode(
          enabledChoices.map((c) => ({ value: c.id })),
          selectedModeId ?? undefined,
          agentId,
        )
        const matched = enabledChoices.find((c) => c.id === nextVal)
        if (matched) onPick(matched)
        return
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey && /^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1
        const item = modes.allModes[idx]
        if (item && allowedIds.has(item.id)) {
          event.preventDefault()
          event.stopPropagation()
          onPick(item)
          return
        }
      }
      const panelFocused = Boolean(panelRef.current?.contains(document.activeElement))
      if (!standalone && !panelFocused && !pointing) return

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        stepEnabled(1)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        stepEnabled(-1)
        return
      }
      if (event.key === 'Home' && enabledIndices.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        setPointing(true)
        setPointedIndex(enabledIndices[0]!)
        return
      }
      if (event.key === 'End' && enabledIndices.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        setPointing(true)
        setPointedIndex(enabledIndices[enabledIndices.length - 1]!)
        return
      }
      if ((event.key === 'Enter' || event.key === ' ') && pointing && activeIndex >= 0) {
        const item = modes.allModes[activeIndex]
        if (item && allowedIds.has(item.id)) {
          event.preventDefault()
          event.stopPropagation()
          onPick(item)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    modes.allModes,
    allowedIds,
    enabledChoices,
    enabledIndices,
    selectedModeId,
    onPick,
    onClose,
    standalone,
    flySide,
    pointing,
    activeIndex,
    initialIndex,
    agentId,
  ])

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      data-kettu-keep-picker-open=""
      data-model-assign-mode-panel=""
      role="listbox"
      aria-label={t('controls.permissionMode')}
      className="kettu-assign-mode-panel outline-none"
    >
      <div className="kettu-assign-mode-panel__head">
        <span className="kettu-assign-mode-panel__title">{t('controls.permissionMode')}</span>
        {enabledChoices.length > 1 && (
          <span className="kettu-assign-mode-panel__keys">
            {formatShortcut('Shift')} {formatShortcut('Tab')} {t('controls.cyclesModes')}
          </span>
        )}
      </div>
      <div
        ref={listRef}
        className="kettu-assign-mode-panel__list"
        onPointerMove={(event) => {
          if (event.pointerType === 'touch' || event.target !== listRef.current) return
          const hit = document.elementFromPoint(event.clientX, event.clientY)
          if (hit?.closest('.kettu-assign-mode-panel__item:disabled')) {
            if (pointing) setPointing(false)
          }
        }}
        onPointerLeave={() => setPointing(false)}
      >
        <span ref={fillRef} className="kettu-assign-mode-panel__fill" aria-hidden="true" />
        {modes.allModes.map((choice, index) => {
          const disabled = !allowedIds.has(choice.id)
          const selected = choice.id === selectedModeId
          const isInherited = modes.inheritedMode?.id === choice.id
          const look = modeLook(choice.id, agentId)
          const isFull = look === 'full' || isFullAccessMode(choice.id, agentId)
          return (
            <button
              key={choice.id}
              type="button"
              role="option"
              data-mode-index={index}
              data-checked={selected ? '' : undefined}
              data-active={pointing && activeIndex === index ? '' : undefined}
              aria-selected={selected}
              aria-disabled={disabled || undefined}
              disabled={disabled}
              data-tone={isFull ? 'alert' : undefined}
              onPointerEnter={(event) => {
                if (event.pointerType === 'touch') return
                if (disabled) {
                  setPointing(false)
                  return
                }
                setPointedIndex(index)
                setPointing(true)
              }}
              onPointerMove={(event) => {
                if (event.pointerType === 'touch') return
                if (disabled) {
                  if (pointing) setPointing(false)
                  return
                }
                if (!pointing || activeIndex !== index) {
                  setPointedIndex(index)
                  setPointing(true)
                }
              }}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (!disabled) onPick(choice)
              }}
              className="kettu-assign-mode-panel__item"
            >
              <span className="kettu-assign-mode-panel__icon" aria-hidden="true">
                <Glyph icon={MODE_GLYPH[look]} size={15} />
              </span>
              <span className="kettu-assign-mode-panel__text">
                <span className="kettu-assign-mode-panel__name">{choice.name}</span>
                {isInherited && !disabled && (
                  <span className="kettu-assign-mode-panel__note">
                    {t('mentions.modelAssignInherited')}
                  </span>
                )}
              </span>
              {!disabled && index < 9 && (
                <kbd className="kettu-assign-mode-panel__kbd">{index + 1}</kbd>
              )}
              <span className="kettu-assign-mode-panel__check" aria-hidden="true">
                <Glyph icon={Tick02Icon} size={15} />
              </span>
            </button>
          )
        })}
      </div>
      {hasRestricted && (
        <div className="kettu-assign-mode-panel__foot">
          {t('mentions.modelAssignModeCeilingNote')}
        </div>
      )}
    </div>
  )
}

export interface ModelAssignInitialValue {
  agentId: AgentId
  modelId?: string | null
  effort?: string | null
  mode?: string | null
  /** Target computer client-perspective host id when editing a cross-host model chip. */
  targetHostId?: string | null
}

/**
 * Assignment-mode wrapper around Kettu's native `AgentModelPicker`.
 * Reuses the exact agent rail, profile dots, model list with ratings, More models flyout,
 * and Thinking Level control, adding a Permission mode row below Thinking Level (hidden in Bot
 * chats) with a side-docked standalone native Permission Mode panel, plus Option A confirm cadence.
 */
export function ModelAssignPopover({
  open,
  onOpenChange,
  anchorRef,
  hostId,
  sessionId,
  currentAgentId,
  agents,
  delegateById,
  inBotChat,
  initialValue,
  editing,
  onBackToMenu,
  onEscapeMenu,
  focusOnOpen,
  onCommit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  anchorRef: RefObject<HTMLElement | null> | (() => HTMLElement | null)
  hostId: string | null
  sessionId: string | null
  currentAgentId: AgentId | null
  agents: readonly AgentStatus[]
  delegateById: ReadonlyMap<AgentId, DelegateTargetAgent>
  inBotChat: boolean
  initialValue: ModelAssignInitialValue | null
  /** True when editing an existing inline chip (changes footer button copy to "Update"). */
  editing: boolean
  /** Provided when opened from `@` menu; adds the return-to-`@` button at the top of the rail. */
  onBackToMenu?: () => void
  /** Escape closes the picker, and with it the `@` menu it came from. */
  onEscapeMenu?: () => void
  /** Where the focus goes when a key opened the picker. */
  focusOnOpen?: 'rail' | 'list'
  onCommit: (resolved: AddModelMentionInput) => void
}) {
  const { t } = useTranslation('composer')
  const rawAllHosts = useAllMentionableHosts(hostId, open)
  const targetHosts = useMemo(() => filterMentionableHosts(rawAllHosts, ''), [rawAllHosts])

  const initialTargetClientHostId =
    initialValue?.targetHostId !== undefined ? initialValue.targetHostId : hostId
  const [selectedClientHostId, setSelectedClientHostId] = useState<string | null>(
    initialTargetClientHostId,
  )
  const selectedHostRow = targetHosts.find((h) => h.clientHostId === selectedClientHostId)
  // The picker can show the current computer's catalog, but only an explicit pick can retarget.
  const unavailableHost = selectedClientHostId !== hostId && !selectedHostRow?.selectable
  const showHostRow = targetHosts.length >= 2 || unavailableHost
  const effectiveTargetHostId = unavailableHost ? hostId : selectedClientHostId
  const isRemoteTarget = effectiveTargetHostId !== hostId

  const targetHostAgentsState = useAgentsStore((s) =>
    open && isRemoteTarget ? agentsOn(s, effectiveTargetHostId) : null,
  )
  const targetHostLoaded = useAgentsStore((s) =>
    effectiveTargetHostId === null ? s.loaded : Boolean(s.hostsLoaded[effectiveTargetHostId]),
  )
  const effectiveAgents = useMemo<readonly AgentStatus[]>(() => {
    if (!isRemoteTarget) return agents
    if (!targetHostAgentsState) return []
    const out: AgentStatus[] = []
    for (const id of targetHostAgentsState.order) {
      const status = targetHostAgentsState.byId[id]
      if (!status || !isDelegatableAgentStatus(status)) continue
      out.push(status)
    }
    return out
  }, [isRemoteTarget, agents, targetHostAgentsState])

  useEffect(() => {
    if (!open || effectiveTargetHostId === null) return
    if (!targetHostLoaded) void readHostAgents(effectiveTargetHostId)
    void readHostAgentOptions(effectiveTargetHostId)
    ensureHostModelProviders(effectiveTargetHostId)
  }, [open, effectiveTargetHostId, targetHostLoaded])

  const hostOptions = useAgentOptionsStore((s) => optionsOn(s, effectiveTargetHostId))
  const { providers: hostProviders, configs: hostProviderConfigs } =
    useHostModelProviders(effectiveTargetHostId)
  const { parentAgentId, parentConfig } = useParentPermissionContext({
    sessionId,
    agentId: currentAgentId,
    hostId,
  })
  const effectiveDelegateById = isRemoteTarget ? undefined : delegateById

  const fallbackAgentId: AgentId = useMemo(() => {
    if (initialValue?.agentId && effectiveAgents.some((a) => a.id === initialValue.agentId)) {
      return initialValue.agentId
    }
    if (currentAgentId && effectiveAgents.some((a) => a.id === currentAgentId)) {
      return currentAgentId
    }
    return effectiveAgents[0]?.id ?? initialValue?.agentId ?? currentAgentId ?? 'claude-code'
  }, [initialValue?.agentId, currentAgentId, effectiveAgents])

  const [choice, setChoice] = useState<BotAgentChoice>(() => ({
    agentId: fallbackAgentId,
    model: initialValue?.modelId ?? null,
    effort: initialValue?.effort ?? null,
  }))
  const [viewedAgentId, setViewedAgentId] = useState<AgentId>(fallbackAgentId)
  const [modeByAgent, setModeByAgent] = useState<Partial<Record<AgentId, string | null>>>({})
  const [activeFlyout, setActiveFlyout] = useState<{
    kind: 'host' | 'mode'
    trigger: 'hover' | 'click' | 'keyboard'
  } | null>(null)
  const modePanelOpen = activeFlyout?.kind === 'mode'
  const hostPanelOpen = activeFlyout?.kind === 'host'
  const [closeFlyToken, setCloseFlyToken] = useState(0)

  const flyoutTimerRef = useRef<number | undefined>(undefined)
  const hostRowRef = useRef<HTMLButtonElement>(null)
  const modeRowRef = useRef<HTMLButtonElement>(null)
  const flyoutSideRef = useRef<HTMLDivElement>(null)

  const clearFlyoutTimer = useCallback(() => {
    window.clearTimeout(flyoutTimerRef.current)
    flyoutTimerRef.current = undefined
  }, [])

  const openFlyoutPanel = useCallback(
    (kind: 'host' | 'mode', trigger: 'hover' | 'click' | 'keyboard') => {
      clearFlyoutTimer()
      setCloseFlyToken((n) => n + 1)
      setActiveFlyout({ kind, trigger })
    },
    [clearFlyoutTimer],
  )

  const closeFlyoutPanel = useCallback(
    (restoreFocus = false) => {
      clearFlyoutTimer()
      setActiveFlyout((prev) => {
        if (restoreFocus && prev) {
          const btn = prev.kind === 'host' ? hostRowRef.current : modeRowRef.current
          requestAnimationFrame(() => btn?.focus({ preventScroll: true }))
        }
        return null
      })
    },
    [clearFlyoutTimer],
  )

  const openFlyoutSoon = useCallback(
    (kind: 'host' | 'mode') => {
      clearFlyoutTimer()
      if (activeFlyout?.kind === kind) return
      flyoutTimerRef.current = window.setTimeout(() => {
        flyoutTimerRef.current = undefined
        openFlyoutPanel(kind, 'hover')
      }, 90)
    },
    [clearFlyoutTimer, activeFlyout?.kind, openFlyoutPanel],
  )

  const closeFlyoutSoon = useCallback(() => {
    clearFlyoutTimer()
    if (activeFlyout?.trigger !== 'hover') return
    flyoutTimerRef.current = window.setTimeout(() => {
      flyoutTimerRef.current = undefined
      setActiveFlyout((cur) => (cur?.trigger === 'hover' ? null : cur))
    }, 220)
  }, [clearFlyoutTimer, activeFlyout?.trigger])

  useEffect(() => () => clearFlyoutTimer(), [clearFlyoutTimer])

  // Close a click/keyboard-pinned flyout when the user clicks elsewhere inside the picker.
  useEffect(() => {
    if (!activeFlyout) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (
        hostRowRef.current?.contains(target) ||
        modeRowRef.current?.contains(target) ||
        flyoutSideRef.current?.contains(target)
      ) {
        return
      }
      closeFlyoutPanel(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [activeFlyout, closeFlyoutPanel])

  // Set as it opens rather than after, since the picker shows the agent of its choice as it opens.
  const [wasOpen, setWasOpen] = useState(false)
  if (open !== wasOpen) {
    setWasOpen(open)
    setActiveFlyout(null)
    if (open) {
      setSelectedClientHostId(initialTargetClientHostId)
      setChoice({
        agentId: fallbackAgentId,
        model: initialValue?.modelId ?? null,
        effort: initialValue?.effort ?? null,
      })
      setViewedAgentId(fallbackAgentId)
      setModeByAgent(initialValue?.mode ? { [initialValue.agentId]: initialValue.mode } : {})
    }
  }
  useEffect(() => clearFlyoutTimer(), [open, clearFlyoutTimer])

  // Keep selected agent valid after switching target computer or once remote agents finish loading.
  if (
    open &&
    effectiveAgents.length > 0 &&
    !effectiveAgents.some((a) => a.id === choice.agentId) &&
    fallbackAgentId !== choice.agentId
  ) {
    setChoice({ agentId: fallbackAgentId, model: null, effort: null })
    setViewedAgentId(fallbackAgentId)
  }

  const activeAgentForMode: AgentId = viewedAgentId || choice.agentId
  const targetModes = useMemo(
    () =>
      resolveTargetAgentModes({
        targetAgentId: activeAgentForMode,
        targetOptions: hostOptions[activeAgentForMode],
        delegateRow: effectiveDelegateById?.get(activeAgentForMode),
        parentAgentId,
        parentConfig,
      }),
    [activeAgentForMode, hostOptions, effectiveDelegateById, parentAgentId, parentConfig],
  )

  const effectiveMode = useMemo(() => {
    if (inBotChat) return null
    const picked = modeByAgent[activeAgentForMode]
    return clampModelMentionMode(picked, targetModes.allowedModes, targetModes.inheritedMode)
  }, [inBotChat, modeByAgent, activeAgentForMode, targetModes])

  // A remote catalog may arrive after the agents. Do not drop an existing mode while waiting.
  const needsModes = useCallback(
    (agentId: AgentId, modes: TargetAgentModes) =>
      editing && !inBotChat && isRemoteTarget && !!modeByAgent[agentId] && !modes.allModes.length,
    [editing, inBotChat, isRemoteTarget, modeByAgent],
  )
  const waitingForModes = needsModes(activeAgentForMode, targetModes)
  const commitChoice = useCallback(
    (next: BotAgentChoice) => {
      if (unavailableHost) return
      const agent =
        effectiveAgents.find((a) => a.id === next.agentId) ??
        effectiveAgents.find((a) => a.id === activeAgentForMode) ??
        effectiveAgents[0]
      if (!agent) return
      const modesForCommitted = resolveTargetAgentModes({
        targetAgentId: agent.id,
        targetOptions: hostOptions[agent.id],
        delegateRow: effectiveDelegateById?.get(agent.id),
        parentAgentId,
        parentConfig,
      })
      if (needsModes(agent.id, modesForCommitted)) return
      const chosenMode = inBotChat ? null : (modeByAgent[agent.id] ?? null)
      const resolved = resolveModelMentionMetadata({
        agent,
        modelId: next.model,
        effort: next.effort,
        mode: chosenMode,
        includeMode: !inBotChat,
        agentOptions: hostOptions[agent.id],
        providers: hostProviders,
        providerConfig: hostProviderConfigs[agent.id],
        targetModes: modesForCommitted,
        targetHost:
          isRemoteTarget && selectedHostRow
            ? {
                hostId: selectedHostRow.hostId,
                clientHostId: selectedHostRow.clientHostId,
                hostName: selectedHostRow.name,
                hostPlatform: selectedHostRow.platform,
              }
            : null,
      })
      closeFlyoutPanel(false)
      onOpenChange(false)
      onCommit(resolved)
    },
    [
      unavailableHost,
      needsModes,
      effectiveAgents,
      activeAgentForMode,
      hostOptions,
      effectiveDelegateById,
      parentAgentId,
      parentConfig,
      inBotChat,
      modeByAgent,
      hostProviders,
      hostProviderConfigs,
      isRemoteTarget,
      selectedHostRow,
      closeFlyoutPanel,
      onOpenChange,
      onCommit,
    ],
  )

  const handleToggleFlyout = useCallback(
    (kind: 'host' | 'mode') => {
      // Clicking while opened by hover pins the panel instead of slamming it shut under the click;
      // clicking again while pinned closes it.
      if (
        activeFlyout?.kind === kind &&
        (activeFlyout.trigger === 'click' || activeFlyout.trigger === 'keyboard')
      ) {
        closeFlyoutPanel(false)
        return
      }
      openFlyoutPanel(kind, 'click')
    },
    [activeFlyout, closeFlyoutPanel, openFlyoutPanel],
  )

  const handleFlyOpenChange = useCallback(
    (flyOpen: boolean) => {
      if (flyOpen) closeFlyoutPanel(false)
    },
    [closeFlyoutPanel],
  )

  const handleEscape = useCallback(() => {
    if (activeFlyout) {
      closeFlyoutPanel(true)
      return true
    }
    onEscapeMenu?.()
    return false
  }, [activeFlyout, closeFlyoutPanel, onEscapeMenu])

  const showModeRow = !inBotChat && targetModes.allModes.length > 0
  const showExtraSettings = showHostRow || showModeRow
  const modeLookKind = effectiveMode ? modeLook(effectiveMode.id, activeAgentForMode) : 'asks'
  const modeIsFull = effectiveMode
    ? modeLookKind === 'full' || isFullAccessMode(effectiveMode.id, activeAgentForMode)
    : false

  const renderExtraSettings = useCallback(
    (flySide: 'left' | 'right') => (
      <>
        {showHostRow && (
          <button
            ref={hostRowRef}
            type="button"
            data-model-assign-host-row=""
            data-open={hostPanelOpen ? '' : undefined}
            data-side={flySide}
            aria-haspopup="listbox"
            aria-expanded={hostPanelOpen}
            onClick={() => handleToggleFlyout('host')}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') openFlyoutSoon('host')
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === 'mouse') closeFlyoutSoon()
            }}
            onKeyDown={(event) => {
              const toward = flySide === 'right' ? 'ArrowRight' : 'ArrowLeft'
              if (event.key !== toward && event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              event.stopPropagation()
              openFlyoutPanel('host', 'keyboard')
            }}
            className="kettu-assign-mode-row"
          >
            <span className="ui-mdpc__toggle-icon kettu-assign-mode-row__icon">
              <HostIcon platform={selectedHostRow?.platform ?? 'linux'} className="size-4" />
            </span>
            <span className="ui-mdpc__toggle-label">{t('mentions.modelAssignComputer')}</span>
            <span
              className="kettu-assign-mode-value"
              data-tone={unavailableHost ? 'alert' : undefined}
            >
              {unavailableHost ? t('mentions.modelAssignUnavailable') : selectedHostRow?.name}
            </span>
            <span className="kettu-assign-mode-chev" aria-hidden="true">
              <Glyph icon={ArrowRight01Icon} size={13} />
            </span>
          </button>
        )}
        {showModeRow && (
          <button
            ref={modeRowRef}
            type="button"
            data-model-assign-mode-row=""
            data-open={modePanelOpen ? '' : undefined}
            data-side={flySide}
            aria-haspopup="listbox"
            aria-expanded={modePanelOpen}
            onClick={() => handleToggleFlyout('mode')}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') openFlyoutSoon('mode')
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === 'mouse') closeFlyoutSoon()
            }}
            onKeyDown={(event) => {
              const toward = flySide === 'right' ? 'ArrowRight' : 'ArrowLeft'
              if (event.key !== toward && event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              event.stopPropagation()
              openFlyoutPanel('mode', 'keyboard')
            }}
            className="kettu-assign-mode-row"
          >
            <span
              className={cn(
                'ui-mdpc__toggle-icon kettu-assign-mode-row__icon',
                modeIsFull && 'kettu-assign-mode-row__icon--alert',
              )}
            >
              <Glyph icon={MODE_GLYPH[modeLookKind]} size={16} />
            </span>
            <span className="ui-mdpc__toggle-label">{t('controls.permissionMode')}</span>
            <span className="kettu-assign-mode-value" data-tone={modeIsFull ? 'alert' : undefined}>
              {effectiveMode?.name ?? ''}
            </span>
            <span className="kettu-assign-mode-chev" aria-hidden="true">
              <Glyph icon={ArrowRight01Icon} size={13} />
            </span>
          </button>
        )}
      </>
    ),
    [
      showHostRow,
      unavailableHost,
      hostPanelOpen,
      selectedHostRow?.platform,
      selectedHostRow?.name,
      showModeRow,
      modePanelOpen,
      handleToggleFlyout,
      openFlyoutSoon,
      closeFlyoutSoon,
      openFlyoutPanel,
      modeIsFull,
      modeLookKind,
      t,
      effectiveMode?.name,
    ],
  )

  const sidePanel = useCallback(
    (flySide: 'left' | 'right') => {
      if (showHostRow && hostPanelOpen) {
        return (
          <div
            ref={flyoutSideRef}
            data-kettu-keep-picker-open=""
            data-side={flySide}
            className="kettu-assign-mode-side"
            onPointerEnter={clearFlyoutTimer}
            onPointerLeave={(event) => {
              if (event.pointerType === 'mouse') closeFlyoutSoon()
            }}
          >
            <TargetComputerPanelBody
              hosts={targetHosts}
              selectedClientHostId={selectedClientHostId}
              flySide={flySide}
              focusOnMount={
                activeFlyout?.trigger === 'click' || activeFlyout?.trigger === 'keyboard'
              }
              showActiveOnMount={activeFlyout?.trigger === 'keyboard'}
              onPick={(picked) => {
                if (picked.clientHostId !== selectedClientHostId) {
                  setSelectedClientHostId(picked.clientHostId)
                  setModeByAgent({})
                  setChoice({ agentId: activeAgentForMode, model: null, effort: null })
                }
                closeFlyoutPanel(activeFlyout?.trigger === 'keyboard')
              }}
              onClose={(restoreFocus) => closeFlyoutPanel(restoreFocus)}
            />
          </div>
        )
      }
      if (showModeRow && modePanelOpen) {
        return (
          <div
            ref={flyoutSideRef}
            data-kettu-keep-picker-open=""
            data-side={flySide}
            className="kettu-assign-mode-side"
            onPointerEnter={clearFlyoutTimer}
            onPointerLeave={(event) => {
              if (event.pointerType === 'mouse') closeFlyoutSoon()
            }}
          >
            <PermissionModePanelBody
              agentId={activeAgentForMode}
              modes={targetModes}
              selectedModeId={effectiveMode?.id ?? null}
              flySide={flySide}
              focusOnMount={
                activeFlyout?.trigger === 'click' || activeFlyout?.trigger === 'keyboard'
              }
              showActiveOnMount={activeFlyout?.trigger === 'keyboard'}
              onPick={(picked) => {
                setModeByAgent((prev) => ({ ...prev, [activeAgentForMode]: picked.id }))
                closeFlyoutPanel(activeFlyout?.trigger === 'keyboard')
              }}
              onClose={(restoreFocus) => closeFlyoutPanel(restoreFocus)}
            />
          </div>
        )
      }
      return null
    },
    [
      showHostRow,
      hostPanelOpen,
      targetHosts,
      selectedClientHostId,
      showModeRow,
      modePanelOpen,
      activeFlyout?.trigger,
      clearFlyoutTimer,
      closeFlyoutSoon,
      targetModes,
      effectiveMode?.id,
      activeAgentForMode,
      closeFlyoutPanel,
    ],
  )

  const renderFooterAction = (confirm: () => void) => (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        data-model-assign-confirm=""
        disabled={unavailableHost || waitingForModes || effectiveAgents.length === 0}
        onClick={confirm}
        className="kettu-assign-confirm disabled:opacity-45"
      >
        <span>{editing ? t('mentions.modelAssignUpdate') : t('mentions.modelAssignInsert')}</span>
        <span aria-hidden className="text-caption opacity-80">
          ↵
        </span>
      </button>
    </div>
  )

  if (!open && effectiveAgents.length === 0) return null

  const hint = unavailableHost
    ? 'mentions.modelAssignChooseComputer'
    : waitingForModes
      ? 'mentions.modelAssignModesUnavailable'
      : 'mentions.modelAssignFooterHint'

  return (
    <AgentModelPicker
      surface="assign"
      hostId={effectiveTargetHostId}
      agentId={choice.agentId}
      agents={effectiveAgents}
      botChoice={choice}
      open={open}
      onOpenChange={onOpenChange}
      side="top"
      align="start"
      hideTrigger
      anchorRef={anchorRef}
      closeOnSelect={false}
      onBackToMenu={onBackToMenu}
      focusOnOpen={focusOnOpen}
      onViewedAgentChange={(nextAgent) => {
        setViewedAgentId(nextAgent)
        closeFlyoutPanel(false)
      }}
      onBotChange={(next) => {
        setChoice(next)
        setViewedAgentId(next.agentId)
      }}
      onConfirmPick={commitChoice}
      extraSettings={showExtraSettings ? renderExtraSettings : undefined}
      sidePanel={sidePanel}
      renderFooterAction={renderFooterAction}
      onFlyOpenChange={handleFlyOpenChange}
      closeFlyToken={closeFlyToken}
      onEscape={handleEscape}
      idleCaptionOverride={
        effectiveAgents.length === 0 && selectedHostRow
          ? targetHostLoaded
            ? t('mentions.modelAssignComputerEmpty', { name: selectedHostRow.name })
            : t('mentions.modelAssignComputerLoading', { name: selectedHostRow.name })
          : t(hint)
      }
    />
  )
}

/**
 * Standalone native Permission Mode popover anchored directly to an inline model chip's
 * trailing permission mode badge, enabling one-click mode changes without opening the full picker.
 */
export function ModelChipModePopover({
  open,
  onOpenChange,
  anchor,
  hostId,
  composerHostId,
  sessionId,
  currentAgentId,
  targetAgentId,
  selectedModeId,
  delegateById,
  onSelectMode,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  anchor: HTMLElement | null
  /** Client-perspective host id of the chip's target computer. */
  hostId: string | null
  /** Client-perspective host id of the active session/composer (for parent ceiling lookup). */
  composerHostId?: string | null
  sessionId: string | null
  currentAgentId: AgentId | null
  targetAgentId: AgentId | null
  selectedModeId: string | null
  delegateById?: ReadonlyMap<AgentId, DelegateTargetAgent>
  onSelectMode: (choice: ModelMentionModeChoice) => void
}) {
  const hostOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { parentAgentId, parentConfig } = useParentPermissionContext({
    sessionId,
    agentId: currentAgentId,
    hostId: composerHostId !== undefined ? composerHostId : hostId,
  })
  useOverlayPresence(open, { dismissible: true })

  const modes = useMemo<TargetAgentModes>(() => {
    if (!targetAgentId) return { allModes: [], allowedModes: [], inheritedMode: null }
    return resolveTargetAgentModes({
      targetAgentId,
      targetOptions: hostOptions[targetAgentId],
      delegateRow: delegateById?.get(targetAgentId),
      parentAgentId,
      parentConfig,
    })
  }, [targetAgentId, hostOptions, delegateById, parentAgentId, parentConfig])

  if (!open || !anchor || !targetAgentId || modes.allModes.length === 0) return null

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Portal>
        <HostPopoverTopLayer>
          <Popover.Positioner
            anchor={anchor}
            side="top"
            align="end"
            sideOffset={6}
            className="isolate z-(--layer-menu) outline-none"
          >
            <Popover.Popup data-overlay-layer="" className="outline-none">
              <PermissionModePanelBody
                agentId={targetAgentId}
                modes={modes}
                selectedModeId={selectedModeId}
                standalone
                onPick={(picked) => {
                  onSelectMode(picked)
                  onOpenChange(false)
                }}
                onClose={() => onOpenChange(false)}
              />
            </Popover.Popup>
          </Popover.Positioner>
        </HostPopoverTopLayer>
      </Popover.Portal>
    </Popover.Root>
  )
}
