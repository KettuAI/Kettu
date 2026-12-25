// Shared select-or-type number field for Settings (sizes, zoom, and numeric limits).

import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  buildNumberFieldMenuItems,
  formatNumberFieldRange,
  hasTrailingUnit,
  isNumberFieldDraftInvalid,
  resolveNumberFieldSubmit,
  type NumberFieldSpec,
} from '@shared/number-field'
import { Icon } from '@renderer/components/affect/app-shell'
import { Popover, PopoverContent } from '@renderer/components/ui/popover'
import { SheetInput } from '@renderer/components/ui/themed-field'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { cn } from '@renderer/lib/utils'

export interface NumberFieldProps {
  /** Accessible name of the input, also used to label the preset menu button. */
  label: string
  /** Current committed value, or null when unset ("No limit"). */
  value: number | null
  /** Bounds, presets, default value, optional unit, and empty-means-no-limit behavior. */
  spec: NumberFieldSpec
  /** Called only when an in-range value or preset changes the committed value. */
  onChange: (value: number | null) => void
  /** Fill the available cell width (used in Appearance > Text). */
  fullWidth?: boolean
  disabled?: boolean
  className?: string
  /** Optional hook for render smoke tests and inspection. */
  'data-number-field'?: string
}

interface DraftState {
  base: number | null
  text: string
}

/**
 * Select-or-type numeric input with an inline unit suffix and a same-width preset menu listing all
 * presets without scrolling. Enter or blur saves an in-range value; out-of-range input reverts to
 * the active value and shows the allowed range; Escape cancels and reverts to the active value.
 */
export function NumberField({
  label,
  value,
  spec,
  onChange,
  fullWidth,
  disabled,
  className,
  'data-number-field': dataNumberField,
}: NumberFieldProps) {
  const { t } = useTranslation('settings')
  const listboxId = useId()
  const hintId = useId()
  const anchorRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // Guards synchronous blur events triggered inside Enter/Escape key handlers before React commits.
  const skipNextBlurRef = useRef(false)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [draftState, setDraftState] = useState<DraftState | null>(null)
  const [revertedHintBase, setRevertedHintBase] = useState<{ base: number | null } | null>(null)

  const activeDraft = draftState !== null && draftState.base === value ? draftState : null
  const committedText = value === null ? '' : String(value)
  const shownText = activeDraft ? activeDraft.text : committedText

  const noLimitLabel = t('numberField.noLimit')
  const defaultBadge = t('numberField.defaultBadge')
  const rangeLabel = t('numberField.typeRange', { min: spec.min, max: spec.max })
  const outOfRangeLabel = t('numberField.outOfRange', { range: formatNumberFieldRange(spec) })

  const items = useMemo(() => buildNumberFieldMenuItems(spec, noLimitLabel), [spec, noLimitLabel])

  const invalid = isNumberFieldDraftInvalid(activeDraft ? activeDraft.text : null, false, spec)
  const showRangeHint = invalid || (revertedHintBase !== null && revertedHintBase.base === value)

  const showUnit =
    Boolean(spec.unit) && shownText.trim() !== '' && !hasTrailingUnit(shownText, spec.unit)

  const maxChars = Math.max(5, String(spec.max).length + (spec.unit ? spec.unit.length + 2 : 2))

  const closeMenu = () => {
    setOpen(false)
    setActiveIndex(-1)
  }

  const openMenu = (initialIndex?: number) => {
    if (disabled) return
    const currentIndex = items.findIndex((item) => item.value === value)
    setActiveIndex(initialIndex !== undefined ? initialIndex : currentIndex)
    setOpen(true)
  }

  const toggleMenu = () => {
    if (disabled) return
    if (open) {
      closeMenu()
      return
    }
    // The input's key handler drives the menu, and the arrow button never takes focus.
    inputRef.current?.focus()
    openMenu()
  }

  const selectPreset = (next: number | null) => {
    skipNextBlurRef.current = false
    setDraftState(null)
    setRevertedHintBase(null)
    closeMenu()
    if (next !== value) onChange(next)
  }

  const commitDraft = (rawText: string, fromEnter: boolean) => {
    const result = resolveNumberFieldSubmit(rawText, value, spec)
    setDraftState(null)
    setRevertedHintBase(result.showRangeHint ? { base: value } : null)
    if (fromEnter) {
      closeMenu()
      skipNextBlurRef.current = true
      inputRef.current?.blur()
    }
    if (result.status === 'commit' && result.changed) {
      onChange(result.value)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) {
        const currentIndex = items.findIndex((item) => item.value === value)
        openMenu(currentIndex >= 0 ? currentIndex : 0)
      } else if (items.length > 0) {
        setActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % items.length))
      }
      return
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        const currentIndex = items.findIndex((item) => item.value === value)
        openMenu(currentIndex >= 0 ? currentIndex : items.length - 1)
      } else if (items.length > 0) {
        setActiveIndex((prev) => (prev <= 0 ? items.length - 1 : prev - 1))
      }
      return
    }

    if (event.key === 'Home' && open && items.length > 0) {
      event.preventDefault()
      setActiveIndex(0)
      return
    }

    if (event.key === 'End' && open && items.length > 0) {
      event.preventDefault()
      setActiveIndex(items.length - 1)
      return
    }

    if (event.key === 'Enter') {
      event.preventDefault()
      if (open && activeIndex >= 0 && activeIndex < items.length) {
        selectPreset(items[activeIndex]!.value)
        return
      }
      if (activeDraft === null) {
        closeMenu()
        skipNextBlurRef.current = true
        inputRef.current?.blur()
        return
      }
      commitDraft(activeDraft.text, true)
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (open) {
        closeMenu()
        return
      }
      setDraftState(null)
      setRevertedHintBase(null)
      skipNextBlurRef.current = true
      inputRef.current?.blur()
    }
  }

  return (
    <div
      data-open={open ? '' : undefined}
      data-invalid={invalid ? '' : undefined}
      data-number-field={dataNumberField}
      className={cn(
        'k-numfield',
        spec.unit && 'k-numfield--unit',
        fullWidth && 'k-numfield--full',
        className,
      )}
    >
      <div ref={anchorRef} className="k-numfield__control">
        <SheetInput
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={
            open && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined
          }
          aria-invalid={invalid || undefined}
          aria-describedby={showRangeHint ? hintId : undefined}
          title={showRangeHint ? outOfRangeLabel : undefined}
          className="k-input"
          value={shownText}
          placeholder={spec.allowEmpty ? noLimitLabel : undefined}
          inputMode="numeric"
          maxLength={maxChars}
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          onFocus={() => {
            skipNextBlurRef.current = false
          }}
          onChange={(event) => {
            skipNextBlurRef.current = false
            setActiveIndex(-1)
            setRevertedHintBase(null)
            setDraftState({ base: value, text: event.target.value })
          }}
          onKeyDown={onKeyDown}
          onBlur={() => {
            if (skipNextBlurRef.current) {
              skipNextBlurRef.current = false
              return
            }
            if (activeDraft !== null) {
              commitDraft(activeDraft.text, false)
            }
            closeMenu()
          }}
        />
        {showUnit && (
          <span className="k-numfield__unit-track" aria-hidden="true">
            <span className="k-numfield__measure">{shownText}</span>
            <span className="k-numfield__unit">{spec.unit}</span>
          </span>
        )}
        <button
          type="button"
          className="k-numfield__open"
          aria-label={t('numberField.openOptions', { label })}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          tabIndex={-1}
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={toggleMenu}
        >
          <Icon icon={ArrowDown01Icon} size={14} />
        </button>
      </div>
      {showRangeHint && (
        <p id={hintId} role="alert" className="k-numfield__hint">
          {outOfRangeLabel}
        </p>
      )}
      <Popover
        open={open}
        onOpenChange={(next, details) => {
          if (
            !next &&
            details.reason === 'outside-press' &&
            details.event.target instanceof Node &&
            anchorRef.current?.contains(details.event.target)
          ) {
            details.cancel()
            return
          }
          setOpen(next)
          if (!next) setActiveIndex(-1)
        }}
      >
        <PopoverContent
          anchor={anchorRef}
          align="start"
          side="bottom"
          sideOffset={6}
          initialFocus={false}
          finalFocus={false}
          className="k-numfield-menu max-h-none w-(--anchor-width) min-w-0 gap-0 overflow-visible rounded-[10px] p-1"
          onMouseDown={(event) => event.preventDefault()}
        >
          <div className="k-numfield-menu__range">{rangeLabel}</div>
          <div id={listboxId} role="listbox" aria-label={label} className="k-numfield-menu__list">
            <GlideHighlight className="k-numfield-menu__glide" />
            {items.map((item, index) => {
              const selected = item.value === value
              const highlighted = index === activeIndex
              return (
                <button
                  key={item.value === null ? 'empty' : String(item.value)}
                  id={`${listboxId}-opt-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={selected}
                  data-highlighted={highlighted ? 'true' : undefined}
                  className="k-numfield-menu__item"
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectPreset(item.value)}
                >
                  <span>{item.label}</span>
                  {item.isDefault && (
                    <small className="k-numfield-menu__default">{defaultBadge}</small>
                  )}
                </button>
              )
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
