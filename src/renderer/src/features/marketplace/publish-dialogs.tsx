// The dialogs of a listing that is out: who can see it, deleting it, withdrawing a version, and the
// files a version uploaded.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  ListingVisibility,
  MarketVersionFiles,
  MineListing,
  PublishVisibility,
} from '@shared/market-publish'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { LeaveDialog } from './leave-dialog'
import {
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton } from './market-ui'
import { VisibilityPick } from './publish-panel'
import { useKindName } from './publish-sources'
import { MineTile } from './publish-tile'
import { usePublishedStore } from './published-hooks'
import { mineName } from './published-model'

/** A dialog of a listing that its page opened. */
export type ListingDialog =
  | { kind: 'visibility'; listing: MineListing }
  | { kind: 'delete'; listing: MineListing }
  | { kind: 'withdraw'; listing: MineListing; version: string }
  | { kind: 'files'; listing: MineListing; version: string }

export function ListingDialogs({
  dialog,
  onClose,
  onDeleted,
}: {
  dialog: ListingDialog | null
  onClose: () => void
  /** Leaves the page of a listing that is gone. */
  onDeleted: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const store = usePublishedStore()
  const kindName = useKindName()
  if (!dialog) return null
  const { listing } = dialog
  const reload = () => void store.getState().load()
  const close = (open: boolean) => {
    if (!open) onClose()
  }
  const about = {
    open: true,
    onOpenChange: close,
    tile: <MineTile listing={listing} />,
    name: mineName(listing),
  }
  if (dialog.kind === 'visibility') {
    return <VisibilityDialog listing={listing} onClose={onClose} />
  }
  if (dialog.kind === 'files') {
    return <FilesDialog listing={listing} version={dialog.version} onClose={onClose} />
  }
  if (dialog.kind === 'delete') {
    return (
      <LeaveDialog
        {...about}
        kindLabel={kindName(listing.kind)}
        title={t('published.dialogs.delete.title', { name: mineName(listing) })}
        note={t('published.dialogs.delete.body')}
        confirm={t('published.dialogs.delete.confirm')}
        action={async () => {
          await scope.request('market.deleteListing', { id: listing.id })
          toast(t('published.toast.deleted', { name: mineName(listing) }), undefined, {
            tone: 'success',
          })
          onDeleted()
          reload()
        }}
      />
    )
  }
  const { version } = dialog
  return (
    <LeaveDialog
      {...about}
      kindLabel={`${kindName(listing.kind)} · ${version}`}
      title={t('published.dialogs.withdraw.title', { name: mineName(listing), version })}
      note={
        listing.current && listing.current !== version
          ? t('published.dialogs.withdraw.body', { current: listing.current })
          : t('market.publish.withdrawLine')
      }
      confirm={t('published.dialogs.withdraw.confirm')}
      action={async () => {
        await scope.request('market.withdrawVersion', { id: listing.id, version })
        toast(t('published.toast.withdrawn', { name: mineName(listing), version }), undefined, {
          tone: 'success',
        })
        reload()
      }}
    />
  )
}

const picksOf = (visibility: ListingVisibility): PublishVisibility =>
  visibility === 'unlisted' ? 'public' : visibility

/** Who can see a listing that is out; its files stay as they are. */
function VisibilityDialog({ listing, onClose }: { listing: MineListing; onClose: () => void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const store = usePublishedStore()
  const [value, setValue] = useState<PublishVisibility>(picksOf(listing.visibility))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async () => {
    if (value === listing.visibility) return onClose()
    setBusy(true)
    setError(null)
    try {
      const saved = await scope.request('market.updateListing', {
        id: listing.id,
        change: { visibility: value },
      })
      const held = saved.versions.some((version) => version.status === 'held')
      toast(
        t(held ? 'market.publish.sent' : 'published.toast.saved', { name: mineName(saved) }),
        undefined,
        { tone: 'success' },
      )
      void store.getState().load()
      onClose()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <MarketDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      width="wide"
      surface="publish"
    >
      <MarketDialogHead
        tile={<MineTile listing={listing} />}
        title={t('market.publish.who')}
        line={mineName(listing)}
      />
      <MarketDialogBody>
        <VisibilityPick value={value} onPick={setValue} />
        {/* What changing it brings besides who sees it. */}
        {(listing.visibility === 'private') !== (value === 'private') && (
          <p>
            {t(
              value === 'private'
                ? 'published.dialogs.details.hint.private'
                : 'published.dialogs.details.hint.privateToPublic',
            )}
          </p>
        )}
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton disabled={busy} onClick={onClose}>
          {t('market.do.cancel')}
        </MarketButton>
        <MarketButton look="main" busy={busy} onClick={() => void save()}>
          {t('market.do.save')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}

/** The files a version uploaded, or the server it points to. */
function FilesDialog({
  listing,
  version,
  onClose,
}: {
  listing: MineListing
  version: string
  onClose: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [files, setFiles] = useState<MarketVersionFiles | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    scope.request('market.versionFiles', { id: listing.id, version }).then(
      (next) => live && setFiles(next),
      (failure: unknown) => live && setError(errorMessage(failure)),
    )
    return () => {
      live = false
    }
  }, [scope, listing.id, version])
  return (
    <MarketDialog open onOpenChange={(open) => !open && onClose()} width="wide">
      <MarketDialogHead
        tile={<MineTile listing={listing} />}
        title={t('published.dialogs.files.title', { name: mineName(listing), version })}
        line={t('published.dialogs.files.description')}
      />
      <MarketDialogBody>
        <MarketDialogError>{error}</MarketDialogError>
        {!files && !error && <Skeleton className="mkt-files-wait" />}
        {files && files.files.length === 0 && <p>{t('published.dialogs.files.none')}</p>}
        {files && files.files.length > 0 && (
          <ul className="mkt-files" data-selectable="">
            {files.files.map((file) => (
              <li key={file.path}>
                <code>{file.path}</code>
                <small>{bytes(file.size)}</small>
              </li>
            ))}
          </ul>
        )}
        {files?.server && (
          <pre className="mkt-code" data-selectable="">
            {JSON.stringify(files.server, null, 2)}
          </pre>
        )}
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onClose}>{t('market.do.close')}</MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
