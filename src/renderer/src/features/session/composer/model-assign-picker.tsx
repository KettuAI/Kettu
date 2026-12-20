// Assignment-mode AgentModelPicker wrapper and standalone native Permission Mode panels:
// - `ModelAssignPopover`: opens Kettu's native `AgentModelPicker` (left agent rail + profile dots +
//   models + ratings + side-opening More models + Thinking Level) with an extra Permission mode row
//   directly below Thinking Level (hidden in Bot chats). Clicking Permission mode opens Kettu's
//   standalone native Permission Mode menu docked beside the picker (mutually exclusive with More
//   models). Follows Option A confirm cadence: single-click selects a model without closing;
//   double-click, Enter, or clicking the footer Insert/Update button commits the inline chip.
// - `ModelChipModePopover`: standalone native Permission Mode menu anchored directly to an inline
//   chip's trailing mode badge for one-click permission mode editing.

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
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

/** Standalone native Kettu Permission Mode list body shared by side-docked and chip-anchored popovers. */
function PermissionModePanelBody({
  modes,
  selectedModeId,
  onPick,
  onClose,
}: {
  modes: TargetAgentModes
  selectedModeId: string | null
  onPick: (choice: ModelMentionModeChoice) => void
  onClose: () => void
}) {
  const { t } = useTranslation('composer')
  const allowedIds = useMemo(
    () => new Set(modes.allowedModes.map((m) => m.id)),
    [modes.allowedModes],
  )
  const enabledChoices = modes.allowedModes
  const hasRestricted = modes.allModes.some((m) => !allowedIds.has(m.id))

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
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
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [modes.allModes, allowedIds, enabledChoices, selectedModeId, onPick, onClose])

  return (
    <div
      data-kettu-keep-picker-open=""
      data-model-assign-mode-panel=""
      role="listbox"
      aria-label={t('controls.permissionMode')}
      className="kettu-assign-mode-panel outline-none"
    >
      <div className="kettu-assign-mode-panel__head">
        <span className="font-medium">{t('controls.permissionMode')}</span>
        {enabledChoices.length > 1 && (
          <span className="text-caption">
            {formatShortcut('Shift')} {formatShortcut('Tab')} {t('controls.cyclesModes')}
          </span>
        )}
      </div>
      <div className="kettu-assign-mode-panel__list">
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
              aria-selected={selected}
              aria-disabled={disabled || undefined}
              disabled={disabled}
              data-tone={isFull ? 'alert' : undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (!disabled) onPick(choice)
              }}
              className="kettu-assign-mode-panel__item"
            >
              <span
                className={cn(
                  'inline-flex size-4 shrink-0 items-center justify-center',
                  isFull ? 'text-danger' : 'text-icon',
                )}
              >
                <Glyph icon={MODE_GLYPH[look]} className="size-3.75" />
              </span>
              <span className="min-w-0 flex-1 truncate font-medium">{choice.name}</span>
              {isInherited && !disabled && (
                <span className="kettu-assign-mode-panel__badge">
                  {t('mentions.modelAssignInherited')}
                </span>
              )}
              {selected && (
                <Glyph icon={Tick02Icon} className="size-3.5 shrink-0 text-control-on" />
              )}
              {!disabled && index < 9 && (
                <kbd className="kettu-assign-mode-panel__kbd">{index + 1}</kbd>
              )}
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
  const [modePanelOpen, setModePanelOpen] = useState(false)
  const [closeFlyToken, setCloseFlyToken] = useState(0)

  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) {
      const startAgent = fallbackAgentId
      setChoice({
        agentId: startAgent,
        model: initialValue?.modelId ?? null,
        effort: initialValue?.effort ?? null,
      })
      setViewedAgentId(startAgent)
      setModeByAgent(initialValue?.mode ? { [startAgent]: initialValue.mode } : {})
      setModePanelOpen(false)
    }
    if (!open && wasOpen.current) {
      setModePanelOpen(false)
    }
    wasOpen.current = open
  }, [open, fallbackAgentId, initialValue])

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
      setModePanelOpen(false)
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
      onOpenChange,
      onCommit,
    ],
  )

  const handleOpenModePanel = () => {
    if (modePanelOpen) {
      setModePanelOpen(false)
      return
    }
    setCloseFlyToken((n) => n + 1)
    setModePanelOpen(true)
  }

  const handleFlyOpenChange = useCallback((flyOpen: boolean) => {
    if (flyOpen) setModePanelOpen(false)
  }, [])

  const handleEscape = useCallback(() => {
    if (modePanelOpen) {
      setModePanelOpen(false)
      return true
    }
    return false
  }, [modePanelOpen])

  const showModeRow = !inBotChat && targetModes.allModes.length > 0
  const modeLookKind = effectiveMode ? modeLook(effectiveMode.id) : 'asks'
  const modeIsFull = effectiveMode
    ? modeLookKind === 'full' || isFullAccessMode(effectiveMode.id)
    : false

  const extraSettings = showModeRow ? (
    <button
      type="button"
      data-model-assign-mode-row=""
      aria-haspopup="listbox"
      aria-expanded={modePanelOpen}
      onClick={handleOpenModePanel}
      className="kettu-assign-mode-row"
    >
      <span className={cn('ui-mdpc__toggle-icon', modeIsFull ? 'text-danger' : 'text-icon')}>
        <Glyph icon={MODE_GLYPH[modeLookKind]} className="size-3.75" />
      </span>
      <span className="ui-mdpc__toggle-label text-secondary">{t('controls.permissionMode')}</span>
      <span className="kettu-assign-mode-pill" data-tone={modeIsFull ? 'alert' : undefined}>
        <span className="max-w-28 truncate">{effectiveMode?.name ?? ''}</span>
        <Glyph icon={ArrowRight01Icon} className="size-3 shrink-0 text-tertiary" />
      </span>
    </button>
  ) : undefined

  const sidePanel = useCallback(
    (flySide: 'left' | 'right') =>
      showModeRow && modePanelOpen ? (
        <div data-kettu-keep-picker-open="" data-side={flySide} className="kettu-assign-mode-side">
          <PermissionModePanelBody
            modes={targetModes}
            selectedModeId={effectiveMode?.id ?? null}
            onPick={(picked) => {
              setModeByAgent((prev) => ({ ...prev, [activeAgentForMode]: picked.id }))
              setModePanelOpen(false)
            }}
            onClose={() => setModePanelOpen(false)}
          />
        </div>
      ) : null,
    [showModeRow, modePanelOpen, targetModes, effectiveMode?.id, activeAgentForMode],
  )

  const footerAction = (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        data-model-assign-confirm=""
        onClick={() => {
          const targetAgent = viewedAgentId || choice.agentId
          const commitTarget: BotAgentChoice =
            targetAgent === choice.agentId
              ? choice
              : { agentId: targetAgent, model: null, effort: null }
          commitChoice(commitTarget)
        }}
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
      onViewedAgentChange={(nextAgent) => {
        setViewedAgentId(nextAgent)
        setModePanelOpen(false)
      }}
      onBotChange={(next) => {
        setChoice(next)
        setViewedAgentId(next.agentId)
      }}
      onConfirmPick={commitChoice}
      extraSettings={extraSettings}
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
