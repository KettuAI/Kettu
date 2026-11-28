import { memo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { GenUiActionNotice } from '@shared/genui'

/**
 * Quiet semantic action line shown in place of a raw JSON user bubble when the user submits
 * a passive GenUI card. Expands on demand to inspect the structured payload.
 */
export const GenUiActionRow = memo(function GenUiActionRow({
  notice,
}: {
  notice: GenUiActionNotice
}) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState(false)

  return (
    <div className="ks-genui-action" data-genui-action-row="">
      <div className="ks-genui-action__row">
        <HugeiconsIcon
          icon={CheckmarkCircle02Icon}
          size={14}
          strokeWidth={1.9}
          aria-hidden
          className="ks-genui-action__check"
        />
        <span className="ks-genui-action__title">{notice.title}</span>
        <span aria-hidden className="ks-genui-settled__sep">
          ·
        </span>
        <span className="ks-genui-action__summary">{notice.summary}</span>
        <button
          type="button"
          className="ks-genui-action__btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span>{open ? t('genui.hideParams') : t('genui.viewParams')}</span>
          <HugeiconsIcon
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={12}
            strokeWidth={1.9}
            aria-hidden
          />
        </button>
      </div>
      {open && (
        <pre className="ks-genui-action__payload">
          {JSON.stringify(
            {
              action: notice.action,
              state: notice.state,
              ...(notice.payload ? { payload: notice.payload } : {}),
            },
            null,
            2,
          )}
        </pre>
      )}
    </div>
  )
})
