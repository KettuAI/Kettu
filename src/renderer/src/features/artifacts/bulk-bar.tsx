import { useState } from 'react'
import {
  ArrowDown01Icon,
  Delete02Icon,
  DeletePutBackIcon,
  Folder01Icon,
  FolderTransferIcon,
  PinIcon,
  PinOffIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { FolderPicker } from './folder-picker'

interface BarProps {
  count: number
  /** Everything the page lists. */
  total: number
  busy: boolean
  onSelectAll: () => void
  onInvert: () => void
  onExit: () => void
}

/**
 * What a press on a card does while selecting, over the cards. It stays once something is picked,
 * so that they do not move under the pointer; what it offers is in the bar from then on.
 */
export function SelectHint({
  into,
  none,
  total,
  busy,
  onSelectAll,
  onExit,
}: Pick<BarProps, 'total' | 'busy' | 'onSelectAll' | 'onExit'> & {
  /** The folder they are being picked for, by name. */
  into: string | undefined
  /** Nothing is picked yet. */
  none: boolean
}) {
  const { t } = useTranslation('artifacts')
  return (
    <p className="k-arts__line k-arts__select-hint" aria-live="polite">
      <span>{into ? t('folder.pickHint', { folder: into }) : t('page.selectHint')}</span>
      {none && (
        <>
          <button type="button" className="k-arts__link" disabled={busy} onClick={onSelectAll}>
            {t('page.selectAllInView', { count: total })}
          </button>
          <button
            type="button"
            className="k-arts__link k-arts__link--muted"
            disabled={busy}
            onClick={onExit}
          >
            {t('batch.cancel')}
          </button>
        </>
      )}
    </p>
  )
}

/** What the picked artifacts can do together, over the page's foot. */
export function LiveBulkBar({
  ids,
  pinned,
  into,
  keep,
  count,
  total,
  busy,
  onSelectAll,
  onInvert,
  onExit,
  onPin,
  onPutInto,
  onDelete,
}: BarProps & {
  ids: readonly string[]
  /** All of them are pinned. */
  pinned: boolean
  /** The folder they are being picked for, by name, when its page asked for them. */
  into: string | null
  /** Why none of them can be kept, when their host is too old for it. */
  keep: string | null
  onPin: () => void
  onPutInto: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation('artifacts')
  const [moving, setMoving] = useState(false)
  return (
    <div className="k-arts__bulk-bar" role="toolbar" aria-label={t('batch.toolbar')}>
      <BarStart
        {...{ count, total, busy, onSelectAll, onInvert }}
        all={t('batch.selectAllInView', { count: total })}
      />
      {into !== null ? (
        <button
          type="button"
          className="k-arts__bulk-btn k-arts__bulk-btn--accent"
          disabled={busy || keep !== null}
          title={keep ?? undefined}
          onClick={onPutInto}
        >
          <Icon icon={Folder01Icon} size={13} />
          <span className="k-af-bulk-name">{t('batch.putInto', { folder: into })}</span>
        </button>
      ) : (
        <>
          <button
            type="button"
            className="k-arts__bulk-btn"
            disabled={busy || keep !== null}
            title={keep ?? undefined}
            onClick={onPin}
          >
            <Icon icon={pinned ? PinOffIcon : PinIcon} size={13} />
            <span>{pinned ? t('menu.unpin') : t('menu.pin')}</span>
          </button>
          <span className="ui-as-anchor">
            <button
              type="button"
              className="k-arts__bulk-btn k-arts__bulk-btn--accent"
              disabled={busy || keep !== null}
              title={keep ?? undefined}
              aria-haspopup="menu"
              aria-expanded={moving}
              onClick={() => setMoving((open) => !open)}
            >
              <Icon icon={FolderTransferIcon} size={13} />
              <span>{t('menu.moveToFolder')}</span>
              <Icon icon={ArrowDown01Icon} size={12} />
            </button>
            <Popover
              open={moving}
              onClose={() => setMoving(false)}
              side="top"
              className="ui-as-menu k-af-pop"
            >
              {moving && (
                <FolderPicker ids={ids} focus onDone={() => setMoving(false)} onMoved={onExit} />
              )}
            </Popover>
          </span>
          <button
            type="button"
            className="k-arts__bulk-btn k-arts__bulk-btn--danger"
            disabled={busy}
            onClick={onDelete}
          >
            {busy ? <TurnDots phase="working" /> : <Icon icon={Delete02Icon} size={13} />}
            <span>{busy ? t('batch.moving') : t('batch.moveToTrash', { count })}</span>
          </button>
        </>
      )}
      <BarEnd busy={busy} onExit={onExit} />
    </div>
  )
}

/** The same over Recently deleted: bring back, or delete for good. */
export function TrashBulkBar({
  onRestore,
  onErase,
  count,
  total,
  busy,
  onSelectAll,
  onInvert,
  onExit,
}: BarProps & { onRestore: () => void; onErase: () => void }) {
  const { t } = useTranslation('artifacts')
  return (
    <div className="k-arts__bulk-bar" role="toolbar" aria-label={t('batch.toolbar')}>
      <BarStart
        {...{ count, total, busy, onSelectAll, onInvert }}
        all={t('batch.selectAll', { count: total })}
      />
      <button
        type="button"
        className="k-arts__bulk-btn k-arts__bulk-btn--accent"
        disabled={busy}
        onClick={onRestore}
      >
        {busy ? <TurnDots phase="working" /> : <Icon icon={DeletePutBackIcon} size={13} />}
        <span>{busy ? t('batch.restoring') : t('batch.restore', { count })}</span>
      </button>
      <button
        type="button"
        className="k-arts__bulk-btn k-arts__bulk-btn--danger"
        disabled={busy}
        onClick={onErase}
      >
        <Icon icon={Delete02Icon} size={13} />
        <span>{t('batch.erase', { count })}</span>
      </button>
      <BarEnd busy={busy} onExit={onExit} />
    </div>
  )
}

function BarStart({
  count,
  total,
  all,
  busy,
  onSelectAll,
  onInvert,
}: Omit<BarProps, 'onExit'> & { all: string }) {
  const { t } = useTranslation('artifacts')
  return (
    <>
      <span className="k-arts__bulk-count k-num">{t('batch.selectedCount', { count })}</span>
      <button
        type="button"
        className="k-arts__bulk-btn"
        disabled={busy || count === total}
        onClick={onSelectAll}
      >
        {all}
      </button>
      <button type="button" className="k-arts__bulk-btn" disabled={busy} onClick={onInvert}>
        {t('batch.invert')}
      </button>
    </>
  )
}

function BarEnd({ busy, onExit }: Pick<BarProps, 'busy' | 'onExit'>) {
  const { t } = useTranslation('artifacts')
  return (
    <button
      type="button"
      className="k-arts__bulk-btn k-arts__bulk-btn--ghost"
      disabled={busy}
      onClick={onExit}
    >
      <span>{t('batch.cancel')}</span>
      <kbd className="k-arts__bulk-kbd">Esc</kbd>
    </button>
  )
}
