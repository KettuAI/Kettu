// Reusable inline multi-account picker and status slots for Google Antigravity token file import.
// Shared between the Add Agent dialog and the Connect Google Account dialog so both entry points
// expose identical parsing, filtering, duplicate-account hints, and error handling.

import { useMemo, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  File02Icon,
  InformationCircleIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import type {
  AgyTokenFileFormat,
  ParsedAgyTokenCandidate,
  ParsedAgyTokenFile,
} from '@shared/antigravity-token-parse'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { SetButton } from './controls'

/** Show the inline email filter when an exported file holds at least this many accounts. */
const AGY_PICKER_SEARCH_THRESHOLD = 6

/** Maps lowercased Google emails currently bound to other Antigravity agents to their names. */
function antigravityAccountEmailOwners(
  agents: ReadonlyArray<AgentStatus | undefined>,
  excludeAgentId?: AgentId,
): Map<string, string> {
  const owners = new Map<string, string>()
  for (const agent of agents) {
    if (!agent || agent.harnessId !== 'antigravity' || agent.id === excludeAgentId) continue
    const email = agent.account?.kind === 'account' ? agent.account.email?.trim() : null
    if (!email) continue
    const key = email.toLowerCase()
    if (!owners.has(key)) owners.set(key, agent.name)
  }
  return owners
}

function formatLabel(format: AgyTokenFileFormat, t: TFunction<'settings'>): string {
  switch (format) {
    case 'native':
      return t('agents.antigravity.tokenPicker.formatNative')
    case 'legacy-oauth':
      return t('agents.antigravity.tokenPicker.formatLegacy')
    case 'opencode-v3':
      return t('agents.antigravity.tokenPicker.formatOpenCodeV3')
    case 'tools-array':
    case 'tools-object':
      return t('agents.antigravity.tokenPicker.formatTools')
  }
}

/** Localized title and guidance for a token file that failed offline pre-parse validation. */
function tokenFileErrorCopy(
  parsed: Extract<ParsedAgyTokenFile, { ok: false }>,
  t: TFunction<'settings'>,
): { title: string; detail: string } {
  if (parsed.reason === 'invalid-json') {
    return {
      title: t('agents.antigravity.tokenPicker.errorInvalidTitle'),
      detail: t('agents.antigravity.tokenPicker.errorInvalidJson'),
    }
  }
  if (parsed.reason === 'empty-list') {
    return {
      title: t('agents.antigravity.tokenPicker.errorEmptyTitle'),
      detail: t('agents.antigravity.tokenPicker.errorEmptyDetail'),
    }
  }
  if (parsed.totalCount > 1) {
    return {
      title: t('agents.antigravity.tokenPicker.errorNoUsableTitle'),
      detail: t('agents.antigravity.tokenPicker.errorNoUsableMultiple', {
        count: parsed.totalCount,
      }),
    }
  }
  return {
    title: t('agents.antigravity.tokenPicker.errorInvalidTitle'),
    detail: t('agents.antigravity.tokenPicker.errorNoUsableSingle'),
  }
}

export function AntigravityTokenSingleSlot({
  candidate,
  format,
  onReplaceFile,
  disabled = false,
}: {
  candidate: ParsedAgyTokenCandidate
  format: AgyTokenFileFormat
  onReplaceFile: () => void
  disabled?: boolean
}) {
  const { t } = useTranslation('settings')
  return (
    <div className="k-agy-slot" data-tone="ok">
      <div className="k-agy-slot__lead">
        <span className="k-agy-slot__icon">
          <Icon icon={CheckmarkCircle02Icon} size={15} />
        </span>
        <div className="k-agy-slot__text">
          <span className="k-agy-slot__title" title={candidate.email ?? undefined}>
            {candidate.email ?? t('agents.antigravity.tokenPicker.singleUnknownEmail')}
          </span>
          <span className="k-agy-slot__sub">
            {t('agents.antigravity.tokenPicker.singleSub', {
              format: formatLabel(format, t),
            })}
          </span>
        </div>
      </div>
      <button type="button" className="k-agy-link-btn" disabled={disabled} onClick={onReplaceFile}>
        {t('agents.antigravity.tokenPicker.replaceFile')}
      </button>
    </div>
  )
}

export function AntigravityTokenErrorSlot({
  parsed,
  onReplaceFile,
  embedded = false,
  disabled = false,
}: {
  parsed: Extract<ParsedAgyTokenFile, { ok: false }>
  onReplaceFile: () => void
  embedded?: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation('settings')
  const copy = tokenFileErrorCopy(parsed, t)
  const content = (
    <>
      <div className="k-agy-slot__lead items-start">
        <span className="k-agy-slot__icon mt-0.5">
          <Icon icon={Alert02Icon} size={15} />
        </span>
        <div className="k-agy-slot__text">
          <span className="k-agy-slot__title">{copy.title}</span>
          <span className="k-agy-slot__sub">{copy.detail}</span>
        </div>
      </div>
      <SetButton size="sm" variant="secondary" disabled={disabled} onClick={onReplaceFile}>
        {t('agents.antigravity.tokenPicker.reselectFile')}
      </SetButton>
    </>
  )
  if (embedded) {
    return <div className="flex items-center justify-between gap-3">{content}</div>
  }
  return (
    <div className="k-agy-slot" data-tone="danger">
      {content}
    </div>
  )
}

export function AntigravityTokenPicker({
  filename,
  parsed,
  selectedIndex,
  onSelect,
  onReplaceFile,
  currentEmail = null,
  agentsById,
  excludeAgentId,
  disabled = false,
  statusNote,
  actions,
}: {
  filename: string
  parsed: Extract<ParsedAgyTokenFile, { ok: true }>
  selectedIndex: number | null
  onSelect: (index: number) => void
  onReplaceFile: () => void
  currentEmail?: string | null
  agentsById?: Readonly<Partial<Record<AgentId, AgentStatus>>>
  excludeAgentId?: AgentId
  disabled?: boolean
  statusNote?: ReactNode
  actions?: ReactNode
}) {
  const { t } = useTranslation('settings')
  const [query, setQuery] = useState('')
  const usedByEmail = useMemo(
    () =>
      agentsById ? antigravityAccountEmailOwners(Object.values(agentsById), excludeAgentId) : null,
    [agentsById, excludeAgentId],
  )
  const showSearch = parsed.accounts.length >= AGY_PICKER_SEARCH_THRESHOLD
  const normalizedQuery = query.trim().toLowerCase()
  const filtered =
    showSearch && normalizedQuery
      ? parsed.accounts.filter((entry) => {
          const fallback = t('agents.antigravity.tokenPicker.unnamedAccount', {
            index: entry.index + 1,
          })
          return (entry.email ?? fallback).toLowerCase().includes(normalizedQuery)
        })
      : parsed.accounts

  const currentKey = currentEmail?.trim().toLowerCase() || null
  const selected = selectedIndex !== null ? (parsed.accounts[selectedIndex] ?? null) : null
  const summaryText =
    parsed.usableCount < parsed.accounts.length
      ? t('agents.antigravity.tokenPicker.summaryPartial', {
          total: parsed.accounts.length,
          usable: parsed.usableCount,
        })
      : t('agents.antigravity.tokenPicker.summaryAll', {
          total: parsed.accounts.length,
        })

  const defaultNote = selected ? (
    <>
      <span className="k-agy-picker__note-ok">
        <Icon icon={CheckmarkCircle02Icon} size={13} />
      </span>
      <span>
        {t('agents.antigravity.tokenPicker.selectedSummary', {
          account:
            selected.email ??
            t('agents.antigravity.tokenPicker.unnamedAccount', { index: selected.index + 1 }),
        })}
      </span>
    </>
  ) : (
    <>
      <Icon icon={InformationCircleIcon} size={13} />
      <span>{t('agents.antigravity.tokenPicker.pickHint')}</span>
    </>
  )

  return (
    <div className="k-agy-picker">
      <div className="k-agy-picker__head">
        <div className="k-agy-picker__file">
          <span className="k-agy-picker__file-icon">
            <Icon icon={File02Icon} size={14} />
          </span>
          <span className="k-agy-picker__filename" title={filename}>
            {filename}
          </span>
          <span className="k-agy-picker__summary">{summaryText}</span>
        </div>
        <button
          type="button"
          className="k-agy-link-btn"
          disabled={disabled}
          onClick={onReplaceFile}
        >
          {t('agents.antigravity.tokenPicker.replaceFile')}
        </button>
      </div>

      {showSearch && (
        <div className="k-agy-picker__search">
          <span className="k-agy-picker__search-icon" aria-hidden="true">
            <Icon icon={Search01Icon} size={13} />
          </span>
          <input
            type="text"
            value={query}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            aria-label={t('agents.antigravity.tokenPicker.searchPlaceholder')}
            placeholder={t('agents.antigravity.tokenPicker.searchPlaceholder')}
            className="k-agy-picker__search-input"
            onChange={(event) => setQuery(event.target.value)}
          />
          <span className="k-agy-picker__search-count">
            {filtered.length} / {parsed.accounts.length}
          </span>
        </div>
      )}

      <div
        role="radiogroup"
        aria-label={t('agents.antigravity.tokenPicker.listLabel')}
        className="k-agy-picker__list"
      >
        {filtered.length === 0 ? (
          <div className="k-agy-picker__empty">
            {t('agents.antigravity.tokenPicker.noMatches', { query: query.trim() })}
          </div>
        ) : (
          filtered.map((entry) => {
            const active = selectedIndex === entry.index
            const emailKey = entry.email?.toLowerCase() ?? null
            const isCurrent = Boolean(emailKey && currentKey && emailKey === currentKey)
            const usedBy = emailKey && !isCurrent ? (usedByEmail?.get(emailKey) ?? null) : null
            const label =
              entry.email ??
              t('agents.antigravity.tokenPicker.unnamedAccount', { index: entry.index + 1 })
            return (
              <button
                key={entry.index}
                type="button"
                role="radio"
                aria-checked={active}
                data-active={active || undefined}
                disabled={disabled || !entry.usable}
                className="k-agy-picker__row"
                onClick={() => onSelect(entry.index)}
              >
                <span className="k-agy-radio" aria-hidden="true" />
                <span
                  className={
                    entry.email
                      ? 'k-agy-picker__email'
                      : 'k-agy-picker__email k-agy-picker__email--unnamed'
                  }
                  title={entry.email ?? undefined}
                >
                  {label}
                </span>
                {!entry.usable ? (
                  <span className="k-agy-tag" data-tone="warn">
                    {t('agents.antigravity.tokenPicker.invalidTokenTag')}
                  </span>
                ) : isCurrent ? (
                  <span className="k-agy-tag" data-tone="ok">
                    {t('agents.antigravity.tokenPicker.currentAccountTag')}
                  </span>
                ) : usedBy ? (
                  <span className="k-agy-tag">
                    {t('agents.antigravity.tokenPicker.usedByTag', { name: usedBy })}
                  </span>
                ) : null}
              </button>
            )
          })
        )}
      </div>

      <div className="k-agy-picker__foot">
        <div className="k-agy-picker__note">{statusNote ?? defaultNote}</div>
        {actions && <div className="k-agy-picker__actions">{actions}</div>}
      </div>
    </div>
  )
}
