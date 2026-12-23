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
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { AgentModelPicker } from '@renderer/features/agents/agent-model-picker'
import { Glyph } from '@renderer/features/shell/glyph'
import { useOverlayPresence } from '@renderer/stores/overlays'
import type { BotAgentChoice } from '@renderer/lib/bot-ui-state'
import { formatShortcut } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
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
  modes,
  selectedModeId,
  onPick,
  onClose,
  standalone = false,
  flySide,
  focusOnMount = false,
  showActiveOnMount = false,
}: {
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
    fill.style.transform = `translate(${row.offsetLeft}px, ${row.offsetTop}px)`
    fill.style.width = `${row.offsetWidth}px`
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
        onPointerLeave={() => setPointing(false)}
      >
        <span ref={fillRef} className="kettu-assign-mode-panel__fill" aria-hidden="true" />
        {modes.allModes.map((choice, index) => {
          const disabled = !allowedIds.has(choice.id)
          const selected = choice.id === selectedModeId
          const isInherited = modes.inheritedMode?.id === choice.id
          const look = modeLook(choice.id)
          const isFull = look === 'full' || isFullAccessMode(choice.id)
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
              onPointerEnter={() => {
                if (disabled) {
                  setPointing(false)
                  return
                }
                setPointedIndex(index)
                setPointing(true)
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
  const hostOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const { parentAgentId, parentConfig } = useParentPermissionContext({
    sessionId,
    agentId: currentAgentId,
    hostId,
  })

  const fallbackAgentId: AgentId = useMemo(() => {
    if (initialValue?.agentId && agents.some((a) => a.id === initialValue.agentId)) {
      return initialValue.agentId
    }
    if (currentAgentId && agents.some((a) => a.id === currentAgentId)) {
      return currentAgentId
    }
    return agents[0]?.id ?? currentAgentId ?? 'claude-code'
  }, [initialValue?.agentId, currentAgentId, agents])

  const [choice, setChoice] = useState<BotAgentChoice>(() => ({
    agentId: fallbackAgentId,
    model: initialValue?.modelId ?? null,
    effort: initialValue?.effort ?? null,
  }))
  const [viewedAgentId, setViewedAgentId] = useState<AgentId>(fallbackAgentId)
  const [modeByAgent, setModeByAgent] = useState<Partial<Record<AgentId, string | null>>>({})
  const [modeOpenTrigger, setModeOpenTrigger] = useState<'hover' | 'click' | 'keyboard' | null>(
    null,
  )
  const modePanelOpen = modeOpenTrigger !== null
  const [closeFlyToken, setCloseFlyToken] = useState(0)

  const modeTimerRef = useRef<number | undefined>(undefined)
  const modeRowRef = useRef<HTMLButtonElement>(null)
  const modeSideRef = useRef<HTMLDivElement>(null)

  const clearModeTimer = useCallback(() => {
    window.clearTimeout(modeTimerRef.current)
    modeTimerRef.current = undefined
  }, [])

  const openModePanel = useCallback(
    (trigger: 'hover' | 'click' | 'keyboard') => {
      clearModeTimer()
      setCloseFlyToken((n) => n + 1)
      setModeOpenTrigger(trigger)
    },
    [clearModeTimer],
  )

  const closeModePanel = useCallback(
    (restoreFocus = false) => {
      clearModeTimer()
      setModeOpenTrigger(null)
      if (restoreFocus) {
        modeRowRef.current?.focus({ preventScroll: true })
      }
    },
    [clearModeTimer],
  )

  const openModeSoon = useCallback(() => {
    clearModeTimer()
    if (modePanelOpen) return
    modeTimerRef.current = window.setTimeout(() => {
      modeTimerRef.current = undefined
      openModePanel('hover')
    }, 90)
  }, [clearModeTimer, modePanelOpen, openModePanel])

  const closeModeSoon = useCallback(() => {
    clearModeTimer()
    if (modeOpenTrigger !== 'hover') return
    modeTimerRef.current = window.setTimeout(() => {
      modeTimerRef.current = undefined
      setModeOpenTrigger((cur) => (cur === 'hover' ? null : cur))
    }, 220)
  }, [clearModeTimer, modeOpenTrigger])

  useEffect(() => () => clearModeTimer(), [clearModeTimer])

  // Close a click/keyboard-pinned mode panel when the user clicks elsewhere inside the picker.
  useEffect(() => {
    if (!modePanelOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (modeRowRef.current?.contains(target) || modeSideRef.current?.contains(target)) return
      closeModePanel(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [modePanelOpen, closeModePanel])

  // Set as it opens rather than after, since the picker shows the agent of its choice as it opens.
  const [wasOpen, setWasOpen] = useState(false)
  if (open !== wasOpen) {
    setWasOpen(open)
    setModeOpenTrigger(null)
    if (open) {
      setChoice({
        agentId: fallbackAgentId,
        model: initialValue?.modelId ?? null,
        effort: initialValue?.effort ?? null,
      })
      setViewedAgentId(fallbackAgentId)
      setModeByAgent(initialValue?.mode ? { [fallbackAgentId]: initialValue.mode } : {})
    }
  }
  useEffect(() => clearModeTimer(), [open, clearModeTimer])

  const activeAgentForMode: AgentId = viewedAgentId || choice.agentId
  const targetModes = useMemo(
    () =>
      resolveTargetAgentModes({
        targetAgentId: activeAgentForMode,
        targetOptions: hostOptions[activeAgentForMode],
        delegateRow: delegateById.get(activeAgentForMode),
        parentAgentId,
        parentConfig,
      }),
    [activeAgentForMode, hostOptions, delegateById, parentAgentId, parentConfig],
  )

  const effectiveMode = useMemo(() => {
    if (inBotChat) return null
    const picked = modeByAgent[activeAgentForMode]
    return clampModelMentionMode(picked, targetModes.allowedModes, targetModes.inheritedMode)
  }, [inBotChat, modeByAgent, activeAgentForMode, targetModes])

  const commitChoice = useCallback(
    (next: BotAgentChoice) => {
      const agent =
        agents.find((a) => a.id === next.agentId) ??
        agents.find((a) => a.id === activeAgentForMode) ??
        agents[0]
      if (!agent) return
      const modesForCommitted = resolveTargetAgentModes({
        targetAgentId: agent.id,
        targetOptions: hostOptions[agent.id],
        delegateRow: delegateById.get(agent.id),
        parentAgentId,
        parentConfig,
      })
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
      })
      closeModePanel(false)
      onOpenChange(false)
      onCommit(resolved)
    },
    [
      agents,
      activeAgentForMode,
      hostOptions,
      delegateById,
      parentAgentId,
      parentConfig,
      inBotChat,
      modeByAgent,
      hostProviders,
      hostProviderConfigs,
      closeModePanel,
      onOpenChange,
      onCommit,
    ],
  )

  const handleToggleModePanel = useCallback(() => {
    // Clicking while opened by hover pins the panel instead of slamming it shut under the click;
    // clicking again while pinned closes it.
    if (modeOpenTrigger === 'click' || modeOpenTrigger === 'keyboard') {
      closeModePanel(false)
      return
    }
    openModePanel('click')
  }, [modeOpenTrigger, closeModePanel, openModePanel])

  const handleFlyOpenChange = useCallback(
    (flyOpen: boolean) => {
      if (flyOpen) closeModePanel(false)
    },
    [closeModePanel],
  )

  const handleEscape = useCallback(() => {
    if (modePanelOpen) {
      closeModePanel(true)
      return true
    }
    onEscapeMenu?.()
    return false
  }, [modePanelOpen, closeModePanel, onEscapeMenu])

  const showModeRow = !inBotChat && targetModes.allModes.length > 0
  const modeLookKind = effectiveMode ? modeLook(effectiveMode.id) : 'asks'
  const modeIsFull = effectiveMode
    ? modeLookKind === 'full' || isFullAccessMode(effectiveMode.id)
    : false

  const renderExtraSettings = useCallback(
    (flySide: 'left' | 'right') => (
      <button
        ref={modeRowRef}
        type="button"
        data-model-assign-mode-row=""
        data-open={modePanelOpen ? '' : undefined}
        data-side={flySide}
        aria-haspopup="listbox"
        aria-expanded={modePanelOpen}
        onClick={handleToggleModePanel}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') openModeSoon()
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') closeModeSoon()
        }}
        onKeyDown={(event) => {
          const toward = flySide === 'right' ? 'ArrowRight' : 'ArrowLeft'
          if (event.key !== toward && event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          event.stopPropagation()
          openModePanel('keyboard')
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
    ),
    [
      modePanelOpen,
      handleToggleModePanel,
      openModeSoon,
      closeModeSoon,
      openModePanel,
      modeIsFull,
      modeLookKind,
      t,
      effectiveMode?.name,
    ],
  )

  const sidePanel = useCallback(
    (flySide: 'left' | 'right') =>
      showModeRow && modePanelOpen ? (
        <div
          ref={modeSideRef}
          data-kettu-keep-picker-open=""
          data-side={flySide}
          className="kettu-assign-mode-side"
          onPointerEnter={clearModeTimer}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse') closeModeSoon()
          }}
        >
          <PermissionModePanelBody
            modes={targetModes}
            selectedModeId={effectiveMode?.id ?? null}
            flySide={flySide}
            focusOnMount={modeOpenTrigger === 'click' || modeOpenTrigger === 'keyboard'}
            showActiveOnMount={modeOpenTrigger === 'keyboard'}
            onPick={(picked) => {
              setModeByAgent((prev) => ({ ...prev, [activeAgentForMode]: picked.id }))
              closeModePanel(modeOpenTrigger === 'keyboard')
            }}
            onClose={(restoreFocus) => closeModePanel(restoreFocus)}
          />
        </div>
      ) : null,
    [
      showModeRow,
      modePanelOpen,
      modeOpenTrigger,
      clearModeTimer,
      closeModeSoon,
      targetModes,
      effectiveMode?.id,
      activeAgentForMode,
      closeModePanel,
    ],
  )

  const commitViewed = () => {
    const targetAgent = viewedAgentId || choice.agentId
    commitChoice(
      targetAgent === choice.agentId ? choice : { agentId: targetAgent, model: null, effort: null },
    )
  }

  const footerAction = (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        data-model-assign-confirm=""
        onClick={commitViewed}
        className="kettu-assign-confirm"
      >
        <span>{editing ? t('mentions.modelAssignUpdate') : t('mentions.modelAssignInsert')}</span>
        <span aria-hidden className="text-caption opacity-80">
          ↵
        </span>
      </button>
    </div>
  )

  if (!open && agents.length === 0) return null

  return (
    <AgentModelPicker
      surface="assign"
      hostId={hostId}
      agentId={choice.agentId}
      agents={agents}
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
      onRailEnter={commitViewed}
      onViewedAgentChange={(nextAgent) => {
        setViewedAgentId(nextAgent)
        closeModePanel(false)
      }}
      onBotChange={(next) => {
        setChoice(next)
        setViewedAgentId(next.agentId)
      }}
      onConfirmPick={commitChoice}
      extraSettings={showModeRow ? renderExtraSettings : undefined}
      sidePanel={sidePanel}
      footerAction={footerAction}
      onFlyOpenChange={handleFlyOpenChange}
      closeFlyToken={closeFlyToken}
      onEscape={handleEscape}
      idleCaptionOverride={t('mentions.modelAssignFooterHint')}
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
  hostId: string | null
  sessionId: string | null
  currentAgentId: AgentId | null
  targetAgentId: AgentId | null
  selectedModeId: string | null
  delegateById: ReadonlyMap<AgentId, DelegateTargetAgent>
  onSelectMode: (choice: ModelMentionModeChoice) => void
}) {
  const hostOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { parentAgentId, parentConfig } = useParentPermissionContext({
    sessionId,
    agentId: currentAgentId,
    hostId,
  })
  useOverlayPresence(open, { dismissible: true })

  const modes = useMemo<TargetAgentModes>(() => {
    if (!targetAgentId) return { allModes: [], allowedModes: [], inheritedMode: null }
    return resolveTargetAgentModes({
      targetAgentId,
      targetOptions: hostOptions[targetAgentId],
      delegateRow: delegateById.get(targetAgentId),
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
