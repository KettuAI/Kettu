// Side-docked Target Computer selector panel for the inline `@` agent & model assignment picker.
// Matches `PermissionModePanelBody`'s native Kettu chrome, gliding hover fill, number shortcuts,
// trailing checkmark, and greyed-out disabled state for offline computers.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MentionableHostRow } from '@shared/host-mentions'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false
  return (
    document.documentElement.dataset.reduceMotion === 'always' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

/** Side-docked Target Computer list shared by the assignment picker's "Target computer" row. */
export function TargetComputerPanelBody({
  hosts,
  selectedClientHostId,
  onPick,
  onClose,
  flySide,
  focusOnMount = false,
  showActiveOnMount = false,
}: {
  hosts: readonly MentionableHostRow[]
  selectedClientHostId: string | null
  onPick: (host: MentionableHostRow) => void
  onClose: (restoreFocus?: boolean) => void
  flySide?: 'left' | 'right'
  focusOnMount?: boolean
  showActiveOnMount?: boolean
}) {
  const { t } = useTranslation('composer')
  const enabledIndices = useMemo(
    () =>
      hosts.reduce<number[]>((acc, item, idx) => {
        if (item.selectable) acc.push(idx)
        return acc
      }, []),
    [hosts],
  )

  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const fillRef = useRef<HTMLSpanElement>(null)
  const fillShownRef = useRef(false)

  const initialIndex = useMemo(() => {
    const sel = hosts.findIndex((h) => h.clientHostId === selectedClientHostId && h.selectable)
    return sel >= 0 ? sel : (enabledIndices[0] ?? -1)
  }, [hosts, selectedClientHostId, enabledIndices])

  const [pointedIndex, setPointedIndex] = useState<number | null>(null)
  const [pointing, setPointing] = useState<boolean>(showActiveOnMount)

  const activeIndex =
    pointedIndex !== null &&
    pointedIndex >= 0 &&
    pointedIndex < hosts.length &&
    hosts[pointedIndex]!.selectable
      ? pointedIndex
      : initialIndex

  useEffect(() => {
    if (focusOnMount) panelRef.current?.focus({ preventScroll: true })
  }, [focusOnMount])

  useLayoutEffect(() => {
    const fill = fillRef.current
    const list = listRef.current
    if (!fill || !list) return
    if (!pointing || activeIndex < 0) {
      fill.style.opacity = '0'
      fillShownRef.current = false
      return
    }
    const row = list.querySelector<HTMLElement>(`[data-host-index="${activeIndex}"]`)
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
  }, [activeIndex, pointing, hosts.length])

  const stepActive = useCallback(
    (delta: 1 | -1) => {
      if (enabledIndices.length === 0) return
      const pos = enabledIndices.indexOf(activeIndex)
      const nextPos = pos < 0 ? 0 : (pos + delta + enabledIndices.length) % enabledIndices.length
      setPointedIndex(enabledIndices[nextPos]!)
      setPointing(true)
    },
    [enabledIndices, activeIndex],
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      const target = event.target as Node | null
      if (!panelRef.current?.contains(target)) return

      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
        return
      }
      if (
        (flySide === 'right' && event.key === 'ArrowLeft') ||
        (flySide === 'left' && event.key === 'ArrowRight')
      ) {
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        stepActive(1)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        stepActive(-1)
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        event.stopPropagation()
        const current = hosts[activeIndex]
        if (current && current.selectable) onPick(current)
        return
      }
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key >= '1' &&
        event.key <= '9'
      ) {
        const idx = Number(event.key) - 1
        const picked = hosts[idx]
        if (picked && picked.selectable) {
          event.preventDefault()
          event.stopPropagation()
          onPick(picked)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [hosts, activeIndex, onPick, onClose, stepActive, flySide])

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      data-kettu-keep-picker-open=""
      data-model-assign-host-panel=""
      role="listbox"
      aria-label={t('mentions.modelAssignComputer')}
      className="kettu-assign-mode-panel outline-none"
    >
      <div className="kettu-assign-mode-panel__head">
        <span className="kettu-assign-mode-panel__title">{t('mentions.modelAssignComputer')}</span>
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
        {hosts.map((row, index) => {
          const disabled = !row.selectable
          const selected = row.clientHostId === selectedClientHostId
          const note = row.isCurrent
            ? t('delegation.current')
            : row.status === 'standby'
              ? t('mentions.computerStandby')
              : row.status === 'connecting'
                ? t('crossHostDelegation.hostConnecting')
                : row.status === 'offline'
                  ? t('mentions.sessionsOffline')
                  : null
          const tooltip = disabled
            ? row.disabledReason === 'unaddressable'
              ? t('mentions.computerUnaddressableTooltip', { name: row.name })
              : row.disabledReason === 'connecting'
                ? t('mentions.computerConnectingTooltip', { name: row.name })
                : t('mentions.computerOfflineTooltip', { name: row.name })
            : undefined
          return (
            <button
              key={row.key}
              type="button"
              role="option"
              data-host-index={index}
              data-checked={selected ? '' : undefined}
              data-active={pointing && activeIndex === index ? '' : undefined}
              aria-selected={selected}
              aria-disabled={disabled || undefined}
              disabled={disabled}
              title={tooltip}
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
                if (!disabled) onPick(row)
              }}
              className="kettu-assign-mode-panel__item"
            >
              <span className="kettu-assign-mode-panel__icon" aria-hidden="true">
                <HostIcon platform={row.platform} className="size-3.75" />
              </span>
              <span className="kettu-assign-mode-panel__text">
                <span className="kettu-assign-mode-panel__name">{row.name}</span>
                {note && <span className="kettu-assign-mode-panel__note">{note}</span>}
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
    </div>
  )
}
