// Left rail of roles (optional) + agent marks for the unified AgentModelPicker, with gliding
// hover wash, viewed fill, in-use bar, and one gliding tooltip.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { ArrowLeft01Icon, UserStar01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { supportsModelProviders, type AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SettingsGlyph } from '@renderer/features/account/avatar'
import { railKeyDown } from '@renderer/features/agents/picker-keys'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { agentPickerRow, type AgentTag } from '@renderer/features/session/new-session/agent-tag'
import { agentNeed } from '@renderer/features/session/new-session/start-options'
import { Glyph } from '@renderer/features/shell/glyph'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { usableBoundProvidersFor } from '@renderer/stores/agent-providers'

export const ROLES_SLOT = '__roles__'
export type RailSlot = AgentId | typeof ROLES_SLOT

interface RailTooltipData {
  key: string
  l1: string
  harness?: string
  l2?: string
  l3?: string
}

/** Left rail of roles (optional) + agent marks, with gliding hover wash, viewed fill, in-use bar, and one gliding tooltip. */
export function UnifiedRail({
  railRef,
  open,
  agents,
  viewed,
  current,
  switchLocked,
  lockedAgentId,
  hasRoles,
  activeRoleTitle,
  tags,
  hostId,
  hostProviders,
  hostProviderConfigs,
  onBackToMenu,
  onView,
  onFocusList,
  onEnter,
  onManage,
}: {
  railRef: RefObject<HTMLDivElement | null>
  open: boolean
  agents: readonly AgentStatus[]
  viewed: RailSlot
  current: AgentId | null
  switchLocked: boolean
  lockedAgentId: AgentId | null
  hasRoles: boolean
  activeRoleTitle: string | null
  tags: ReadonlyMap<AgentId, AgentTag | null>
  hostId: string | null
  hostProviders: readonly ModelProvider[]
  hostProviderConfigs: Partial<Record<AgentId, AgentProvidersConfig>>
  onBackToMenu?: () => void
  onView: (slot: RailSlot) => void
  onFocusList: () => boolean
  onEnter?: () => void
  onManage: () => void
}) {
  const { t } = useTranslation('composer')
  const { t: tSession } = useTranslation('session')

  const listRef = useRef<HTMLDivElement>(null)
  const selRef = useRef<HTMLSpanElement>(null)
  const hoverRef = useRef<HTMLSpanElement>(null)
  const barRef = useRef<HTMLSpanElement>(null)
  const tipRef = useRef<HTMLSpanElement>(null)

  const selShownRef = useRef(false)
  const hoverShownRef = useRef(false)
  const barShownRef = useRef(false)
  const tipShownRef = useRef(false)
  const tipTimerRef = useRef(0)

  const [tipData, setTipData] = useState<RailTooltipData | null>(null)
  const [tipVisible, setTipVisible] = useState(false)
  const [tipGlide, setTipGlide] = useState(false)
  const [railFade, setRailFade] = useState<'top' | 'bottom' | 'both' | undefined>(undefined)
  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (!open) setTipVisible(false)
  }
  const tipTargetElRef = useRef<HTMLElement | null>(null)

  const syncRailFade = useCallback(() => {
    const el = listRef.current
    if (!el) return
    if (el.scrollHeight - el.clientHeight <= 1) {
      setRailFade(undefined)
      return
    }
    const above = el.scrollTop > 1
    const below = el.scrollTop + el.clientHeight < el.scrollHeight - 1
    setRailFade(above && below ? 'both' : above ? 'top' : below ? 'bottom' : undefined)
  }, [])

  const scrollSlotIntoView = useCallback(
    (btn: HTMLElement) => {
      const container = listRef.current
      if (!container || container.scrollHeight - container.clientHeight <= 1) return
      const pad = 16
      const top = btn.offsetTop
      const bottom = top + btn.offsetHeight
      if (top < container.scrollTop + pad) {
        container.scrollTop = Math.max(0, top - pad)
      } else if (bottom > container.scrollTop + container.clientHeight - pad) {
        container.scrollTop = Math.min(
          container.scrollHeight - container.clientHeight,
          bottom - container.clientHeight + pad,
        )
      }
      syncRailFade()
    },
    [syncRailFade],
  )

  const hideHover = useCallback(() => {
    const el = hoverRef.current
    if (!el) return
    el.style.opacity = '0'
    hoverShownRef.current = false
  }, [])

  const showHover = useCallback((btn: HTMLElement) => {
    const el = hoverRef.current
    if (!el) return
    el.setAttribute('data-glide', String(hoverShownRef.current && !prefersReducedMotion()))
    el.style.transform = `translate(${btn.offsetLeft}px, ${btn.offsetTop}px)`
    el.style.width = `${btn.offsetWidth}px`
    el.style.height = `${btn.offsetHeight}px`
    el.style.opacity = '1'
    hoverShownRef.current = true
  }, [])

  const showTip = useCallback((btn: HTMLElement, data: RailTooltipData) => {
    window.clearTimeout(tipTimerRef.current)
    tipTargetElRef.current = btn
    if (tipShownRef.current) {
      setTipData(data)
      setTipGlide(true)
      setTipVisible(true)
    } else {
      tipTimerRef.current = window.setTimeout(() => {
        tipShownRef.current = true
        setTipData(data)
        setTipGlide(false)
        setTipVisible(true)
      }, 350)
    }
  }, [])

  const hideTip = useCallback(() => {
    window.clearTimeout(tipTimerRef.current)
    tipTimerRef.current = window.setTimeout(() => {
      tipShownRef.current = false
      setTipVisible(false)
    }, 80)
  }, [])

  const dismissTipNow = useCallback(() => {
    window.clearTimeout(tipTimerRef.current)
    tipShownRef.current = false
    setTipVisible(false)
  }, [])

  useEffect(() => () => window.clearTimeout(tipTimerRef.current), [])

  // Keep edge fade masks in sync when the rail resizes (e.g. short window caps popover height).
  useLayoutEffect(() => {
    const el = listRef.current
    if (!el || !open) return
    syncRailFade()
    const observer = new ResizeObserver(() => syncRailFade())
    observer.observe(el)
    return () => observer.disconnect()
  }, [open, hasRoles, agents.length, syncRailFade])

  // Reset transient hover/tooltip and glide-priming flags whenever the menu closes.
  useEffect(() => {
    if (open) return
    window.clearTimeout(tipTimerRef.current)
    selShownRef.current = false
    hoverShownRef.current = false
    barShownRef.current = false
    tipShownRef.current = false
    hideHover()
  }, [open, hideHover])

  // Position gliding viewed-tile fill and keep the viewed slot scrolled into view.
  useLayoutEffect(() => {
    const el = selRef.current
    const container = listRef.current
    if (!el || !container || !open) return
    const btn = container.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(viewed)}"]`)
    if (!btn) {
      el.style.opacity = '0'
      selShownRef.current = false
      return
    }
    scrollSlotIntoView(btn)
    el.setAttribute('data-glide', String(selShownRef.current && !prefersReducedMotion()))
    el.style.transform = `translate(${btn.offsetLeft}px, ${btn.offsetTop}px)`
    el.style.width = `${btn.offsetWidth}px`
    el.style.height = `${btn.offsetHeight}px`
    el.style.opacity = '1'
    selShownRef.current = true
  }, [open, viewed, hasRoles, agents.length, scrollSlotIntoView])

  // Position gliding in-use blue bar.
  useLayoutEffect(() => {
    const el = barRef.current
    const container = listRef.current
    if (!el || !container || !open) return
    const btn = current
      ? container.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(current)}"]`)
      : null
    if (!btn) {
      el.style.opacity = '0'
      barShownRef.current = false
      return
    }
    el.setAttribute('data-glide', String(barShownRef.current && !prefersReducedMotion()))
    el.style.transform = `translateY(${btn.offsetTop + (btn.offsetHeight - 14) / 2}px)`
    el.style.opacity = '1'
    barShownRef.current = true
  }, [open, current, hasRoles, agents.length])

  // Position the single gliding rail tooltip beside the hovered slot (flipping right if near left edge).
  useLayoutEffect(() => {
    const tip = tipRef.current
    const rail = railRef.current
    const btn = tipTargetElRef.current
    if (!tip || !rail || !btn || !tipVisible || !open) return
    const railBox = rail.getBoundingClientRect()
    const btnBox = btn.getBoundingClientRect()
    tip.setAttribute('data-side', railBox.left < 276 ? 'right' : 'left')
    tip.setAttribute('data-glide', String(tipGlide && !prefersReducedMotion()))
    const y = btnBox.top - railBox.top + btnBox.height / 2 - tip.offsetHeight / 2
    tip.style.transform = `translateY(${y}px)`
  }, [tipData, tipVisible, tipGlide, open, railRef])

  const enabledSlots = useMemo<RailSlot[]>(() => {
    const list: RailSlot[] = []
    if (hasRoles && !switchLocked) list.push(ROLES_SLOT)
    for (const a of agents) {
      if (switchLocked && a.id !== lockedAgentId) continue
      list.push(a.id)
    }
    return list
  }, [hasRoles, agents, switchLocked, lockedAgentId])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) =>
    railKeyDown(event, {
      slots: enabledSlots,
      viewed,
      onView: (id) => onView(id as RailSlot),
      onFocusList,
      onEnter,
      onBack: onBackToMenu,
    })

  const tooltipForAgent = (status: AgentStatus, disabled: boolean): RailTooltipData => {
    if (disabled) {
      return {
        key: `disabled:${status.id}`,
        l1: status.name,
        ...(status.name !== status.harnessName ? { harness: status.harnessName } : {}),
        l2: t('agentPicker.switchAfterTurn'),
      }
    }
    const row = agentPickerRow(status)
    const need = agentNeed(status)
    const tag = tags.get(status.id) ?? null
    const cfg = hostProviderConfigs[status.id]
    const officialDisabled =
      supportsModelProviders(status.harnessId) && cfg?.officialDisabled === true
    const usable = usableBoundProvidersFor(status.harnessId, cfg, hostProviders)
    const signedOut = need === 'sign-in' && usable.length === 0 && !officialDisabled
    const l2 = officialDisabled
      ? usable.length > 0
        ? usable.map((u) => u.provider.name).join(' · ')
        : (tag?.title ?? tag?.text)
      : signedOut
        ? usesModelProviders(status)
          ? tSession('newSession.picker.noProvider')
          : tSession('newSession.picker.notSignedIn')
        : [row.tier, row.account].filter(Boolean).join(' · ') || undefined
    const l3 = !signedOut && !officialDisabled && tag ? (tag.title ?? tag.text) : undefined
    return {
      key: `agent:${status.id}`,
      l1: status.name,
      ...(status.name !== status.harnessName ? { harness: status.harnessName } : {}),
      ...(l2 ? { l2 } : {}),
      ...(l3 ? { l3 } : {}),
    }
  }

  return (
    <div
      ref={railRef}
      className="kettu-agent-picker__rail"
      onPointerLeave={() => {
        hideHover()
        hideTip()
      }}
    >
      <span
        ref={tipRef}
        className="kettu-agent-picker__rtip"
        role="tooltip"
        aria-hidden={!tipVisible}
        data-shown={tipVisible ? '' : undefined}
        data-side="left"
      >
        {tipData && (
          <>
            <span className="kettu-agent-picker__tip-l1">
              {tipData.l1}
              {tipData.harness && (
                <span className="kettu-agent-picker__tip-harness">{tipData.harness}</span>
              )}
            </span>
            {tipData.l2 && <span className="kettu-agent-picker__tip-l2">{tipData.l2}</span>}
            {tipData.l3 && <span className="kettu-agent-picker__tip-l3">{tipData.l3}</span>}
          </>
        )}
      </span>
      <div
        ref={listRef}
        role="tablist"
        aria-orientation="vertical"
        aria-label={t('agentPicker.agents')}
        className="kettu-agent-picker__agents no-scrollbar"
        data-fade={railFade}
        onKeyDown={onKeyDown}
        onScroll={() => {
          syncRailFade()
          hideHover()
          dismissTipNow()
        }}
        onFocus={(e) => {
          const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-slot-id]')
          if (btn) scrollSlotIntoView(btn)
        }}
        onPointerLeave={hideHover}
      >
        <span ref={hoverRef} className="kettu-agent-picker__rail-hover" aria-hidden="true" />
        <span ref={selRef} className="kettu-agent-picker__rail-sel" aria-hidden="true" />
        <span ref={barRef} className="kettu-agent-picker__rail-bar" aria-hidden="true" />
        {onBackToMenu && (
          <>
            <button
              type="button"
              aria-label={t('mentions.browseFilesBack')}
              title={t('mentions.browseFilesBack')}
              className="kettu-agent-picker__agent"
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return
                showHover(e.currentTarget)
                showTip(e.currentTarget, {
                  key: '__back_to_at__',
                  l1: t('mentions.browseFilesBack'),
                })
              }}
              onClick={() => {
                hideHover()
                onBackToMenu()
              }}
            >
              <Glyph icon={ArrowLeft01Icon} size={16} />
            </button>
            <span className="kettu-agent-picker__rail-sep" aria-hidden="true" />
          </>
        )}
        {hasRoles && (
          <>
            <button
              type="button"
              role="tab"
              data-slot-id={ROLES_SLOT}
              aria-selected={viewed === ROLES_SLOT}
              aria-disabled={switchLocked ? 'true' : undefined}
              tabIndex={viewed === ROLES_SLOT ? 0 : -1}
              aria-label={tSession('newSession.role.group')}
              className="kettu-agent-picker__agent"
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return
                if (!switchLocked && viewed !== ROLES_SLOT) showHover(e.currentTarget)
                else hideHover()
                showTip(
                  e.currentTarget,
                  switchLocked
                    ? {
                        key: `disabled:${ROLES_SLOT}`,
                        l1: tSession('newSession.role.group'),
                        l2: t('agentPicker.switchAfterTurn'),
                      }
                    : {
                        key: ROLES_SLOT,
                        l1: tSession('newSession.role.group'),
                        ...(activeRoleTitle
                          ? { l2: t('agentPicker.roleActiveTooltip', { role: activeRoleTitle }) }
                          : {}),
                      },
                )
              }}
              onClick={() => {
                if (switchLocked) return
                hideHover()
                onView(ROLES_SLOT)
              }}
            >
              <Glyph icon={UserStar01Icon} size={18} />
              {activeRoleTitle && (
                <span
                  aria-hidden
                  className="kettu-agent-picker__alert kettu-agent-picker__alert--role"
                />
              )}
            </button>
            <span className="kettu-agent-picker__rail-sep" aria-hidden="true" />
          </>
        )}
        {agents.map((status) => {
          const tag = tags.get(status.id)
          const disabled = switchLocked && status.id !== lockedAgentId
          return (
            <button
              key={status.id}
              type="button"
              role="tab"
              data-slot-id={status.id}
              data-agent={status.id}
              aria-selected={status.id === viewed}
              aria-disabled={disabled ? 'true' : undefined}
              tabIndex={status.id === viewed ? 0 : -1}
              aria-label={status.name}
              data-current={status.id === current ? '' : undefined}
              className="kettu-agent-picker__agent"
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return
                if (!disabled && status.id !== viewed) showHover(e.currentTarget)
                else hideHover()
                showTip(e.currentTarget, tooltipForAgent(status, disabled))
              }}
              onClick={() => {
                if (disabled) return
                hideHover()
                onView(status.id)
              }}
            >
              <AgentMark agent={status.id} size={18} hostId={hostId} />
              {tag && tag.tone !== 'muted' && (
                <span aria-hidden className="kettu-agent-picker__alert" data-tone={tag.tone} />
              )}
            </button>
          )
        })}
      </div>
      <button
        type="button"
        aria-label={viewed === ROLES_SLOT ? t('agentPicker.manageRoles') : t('agentPicker.manage')}
        className="kettu-agent-picker__agent kettu-agent-picker__manage"
        onPointerEnter={(e) => {
          if (e.pointerType !== 'mouse') return
          hideHover()
          showTip(e.currentTarget, {
            key: viewed === ROLES_SLOT ? '__manage_roles__' : '__manage__',
            l1: viewed === ROLES_SLOT ? t('agentPicker.manageRoles') : t('agentPicker.manage'),
          })
        }}
        onClick={onManage}
      >
        <SettingsGlyph />
      </button>
    </div>
  )
}
