// Diff-approval dialog for Marketplace Bot template and Role template version updates:
// prompt-bearing templates never update silently; the user reviews ROLE.md line changes first.

import { useMemo } from 'react'
import { ArrowUp02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { diffTemplateLines } from '@shared/bot-templates'
import {
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton } from './market-ui'

export function TemplateDiffDialog({
  open,
  onOpenChange,
  name,
  fromVersion,
  toVersion,
  beforeText,
  afterText,
  loading = false,
  busy = false,
  note,
  onConfirm,
  onSkip,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  name: string
  fromVersion: string
  toVersion: string
  beforeText: string
  afterText: string
  loading?: boolean
  busy?: boolean
  note?: string | null
  onConfirm: () => void
  onSkip?: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const diff = useMemo(
    () => (loading ? [] : diffTemplateLines(beforeText, afterText)),
    [afterText, beforeText, loading],
  )
  const changed = diff.some((line) => line.kind !== 'context')

  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="wide" surface="confirm">
      <MarketDialogHead
        tile={<GlyphTile icon={ArrowUp02Icon} />}
        title={t('marketplace:templates.diff.title', { name })}
        line={t('marketplace:templates.diff.versions', {
          from: fromVersion,
          to: toVersion,
        })}
      />
      <MarketDialogBody>
        {note && <p className="mkt-tpl-diff__note">{note}</p>}
        {loading ? (
          <p className="mkt-tpl-diff__empty">{t('marketplace:templates.diff.loading')}</p>
        ) : !changed ? (
          <p className="mkt-tpl-diff__empty">{t('marketplace:templates.diff.noRoleChanges')}</p>
        ) : (
          <pre className="mkt-tpl-diff" data-selectable="">
            {diff.map((line, index) => (
              <div key={index} className="mkt-tpl-diff__line" data-diff={line.kind}>
                <span className="mkt-tpl-diff__mark" aria-hidden>
                  {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
                </span>
                <span>{line.text || ' '}</span>
              </div>
            ))}
          </pre>
        )}
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          onSkip && (
            <MarketButton
              disabled={busy}
              onClick={() => {
                onSkip()
                onOpenChange(false)
              }}
            >
              {t('marketplace:market.update.skip')}
            </MarketButton>
          )
        }
      >
        <MarketButton disabled={busy} onClick={() => onOpenChange(false)}>
          {t('common:actions.cancel')}
        </MarketButton>
        <MarketButton deed="new" busy={busy} disabled={loading || busy} onClick={onConfirm}>
          {t('marketplace:templates.diff.apply')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
