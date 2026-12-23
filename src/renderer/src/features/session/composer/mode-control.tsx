import { useEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChatComposerProps, ComposerMode } from '@renderer/components/affect/chat-composer'
import { formatShortcut } from '@renderer/lib/platform'
import { Glyph } from '@renderer/features/shell/glyph'
import type { SelectOption } from './levels'
import { MODE_GLYPH, modeLook, nextMode } from './modes'
import { useSelectPick, type Select } from './use-pick'

/** Optional extensions for the permission mode dropdown (e.g. Bot ceiling gating and footer note). */
export interface ModeControlOptions {
  /** Returns true when a mode choice is disabled and excluded from Shift+Tab cycling. */
  isDisabled?: (value: string) => boolean
  /** What a mode lets the agent do, under the modes; follows the mode shown, a pick at once. */
  explain?: (mode: string) => ReactNode
  /** Optional footer note or settings link rendered at the bottom of the mode menu. */
  foot?: ReactNode
  /** Owner scope key isolating optimistic picks across host, agent, and session switches. */
  scopeKey?: string
}

export type ModeControlProps = Pick<
  ChatComposerProps,
  | 'approval'
  | 'approvalModes'
  | 'approvalMinWidth'
  | 'approvalHead'
  | 'approvalFoot'
  | 'onApprovalChange'
  | 'onApprovalCycle'
>

/**
 * The permission mode as the Chat Composer's approval button and menu: each mode with its icon and
 * name, an inline pending-switch note when queued, Full access in red, the number keys and the note
 * that Shift+Tab cycles them.
 */
export function useModeControl(
  option: SelectOption | undefined,
  onSelect: Select,
  options?: ModeControlOptions,
): ModeControlProps {
  const { t } = useTranslation('composer')
  const scopeKey = options?.scopeKey
  const [value, pick] = useSelectPick(option, onSelect, { scopeKey })
  // Tracks rapid Shift+Tab presses before React commits the updated selection value.
  const stepped = useRef<{
    scopeKey: string | undefined
    optionId: string
    from: string | undefined
    to: string
  } | null>(null)
  const actual = option?.value === undefined ? undefined : String(option.value)
  const reported = value !== actual ? value : (option?.pending?.value ?? actual)
  useEffect(() => {
    if (
      stepped.current &&
      (stepped.current.scopeKey !== scopeKey ||
        stepped.current.optionId !== option?.id ||
        stepped.current.from !== reported)
    ) {
      stepped.current = null
    }
  }, [scopeKey, option?.id, reported])
  if (!option) return { approvalModes: [] as ComposerMode[] }
  const pending = option.pending
  const pendingHint = pending
    ? pending.wait === 'restarting'
      ? t('controls.modeSwitchingShort')
      : pending.wait === 'background'
        ? t('controls.modePendingBackgroundShort')
        : t('controls.modePendingTurnShort')
    : null
  const isDisabled = options?.isDisabled
  const enabledChoices = option.choices.filter((choice) => !isDisabled?.(choice.value))
  const approvalModes: ComposerMode[] = option.choices.map((choice, index) => {
    const look = modeLook(choice.value)
    const disabled = isDisabled?.(choice.value) === true
    const note = pending && choice.value === pending.value && pendingHint ? pendingHint : undefined
    return {
      id: choice.value,
      label: choice.name,
      icon: <Glyph icon={MODE_GLYPH[look]} />,
      ...(note ? { note } : {}),
      ...(look === 'full' ? { tone: 'alert' as const } : {}),
      ...(disabled ? { disabled: true } : index < 9 ? { shortcut: String(index + 1) } : {}),
    }
  })
  const onApprovalChange = (next: string) => {
    if (isDisabled?.(next)) return
    stepped.current = null
    pick(next)
  }
  const onApprovalCycle =
    enabledChoices.length > 1
      ? () => {
          const current =
            stepped.current &&
            stepped.current.scopeKey === scopeKey &&
            stepped.current.optionId === option.id &&
            stepped.current.from === reported
              ? stepped.current.to
              : reported
          const next = nextMode(enabledChoices, current)
          if (next === undefined || next === current) return true
          stepped.current = { scopeKey, optionId: option.id, from: reported, to: next }
          pick(next)
          return true
        }
      : undefined
  const explained = options?.explain && reported !== undefined ? options.explain(reported) : null
  return {
    approval: value,
    approvalModes,
    approvalMinWidth: explained ? 380 : 240,
    approvalHead: (
      <>
        <span className="kettu-mode-title">{t('controls.permissionMode')}</span>
        {enabledChoices.length > 1 && (
          <span className="kettu-menu-keys">
            {formatShortcut('Shift')} {formatShortcut('Tab')} {t('controls.cyclesModes')}
          </span>
        )}
      </>
    ),
    ...(explained || options?.foot
      ? {
          approvalFoot: (
            <>
              {explained}
              {options?.foot}
            </>
          ),
        }
      : {}),
    onApprovalChange,
    onApprovalCycle,
  }
}
