// Marketplace > Published's dialogs: the publisher name, a listing's details, unlisting, deleting,
// withdrawing a version and the files of a version.

import { useEffect, useId, useState, type FormEvent } from 'react'
import { Globe02Icon, SquareLock02Icon, ViewOffSlashIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  HANDLE,
  LISTING_ABOUT_CHARS,
  LISTING_LINE_CHARS,
  LISTING_NAME_CHARS,
  lineLength,
  lineProblem,
  type ListingChange,
  type ListingVisibility,
  type MarketVersionFiles,
  type MineListing,
} from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { SetButton } from '@renderer/features/settings/controls'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { publishedStore } from '@renderer/stores/market-published'
import { ConfirmDialog } from './dialogs'
import './publish-flow.css'

const DETAILS_VISIBILITY_ICON = {
  public: Globe02Icon,
  private: SquareLock02Icon,
  unlisted: ViewOffSlashIcon,
} as const satisfies Record<ListingVisibility, unknown>

function useStore() {
  const { hostId, request } = useHostScope()
  return publishedStore(hostId, request)
}

/** A dialog of a listing, or of the publisher, that a page or a row opened. */
export type ListingDialog =
  | { kind: 'profile'; handle: string }
  | { kind: 'details'; listing: MineListing }
  | { kind: 'unlist'; listing: MineListing }
  | { kind: 'delete'; listing: MineListing; onDeleted?: () => void }
  | { kind: 'withdraw'; listing: MineListing; version: string }
  | { kind: 'files'; listing: MineListing; version: string }

export function ListingDialogs({
  dialog,
  onClose,
}: {
  dialog: ListingDialog | null
  onClose: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const store = useStore()
  const close = (open: boolean) => {
    if (!open) onClose()
  }
  const reload = () => void store.getState().load()
  const listing = dialog && 'listing' in dialog ? dialog.listing : null
  return (
    <>
      <Dialog protected surface="publish" open={dialog?.kind === 'profile'} onOpenChange={close}>
        <SettingsDialogContent>
          {dialog?.kind === 'profile' && <ProfileForm handle={dialog.handle} onDone={onClose} />}
        </SettingsDialogContent>
      </Dialog>
      <Dialog protected surface="publish" open={dialog?.kind === 'details'} onOpenChange={close}>
        <SettingsDialogContent>
          {dialog?.kind === 'details' && <DetailsForm listing={dialog.listing} onDone={onClose} />}
        </SettingsDialogContent>
      </Dialog>
      <Dialog protected surface="publish" open={dialog?.kind === 'files'} onOpenChange={close}>
        <SettingsDialogContent>
          {dialog?.kind === 'files' && (
            <FilesView listing={dialog.listing} version={dialog.version} />
          )}
        </SettingsDialogContent>
      </Dialog>
      <ConfirmDialog
        open={dialog?.kind === 'unlist'}
        onOpenChange={close}
        title={t('published.dialogs.unlist.title', { name: listing?.name ?? '' })}
        body={t('published.dialogs.unlist.body', { count: listing?.installs.total ?? 0 })}
        confirm={t('published.dialogs.unlist.confirm')}
        variant="default"
        action={async () => {
          if (!listing) return
          await scope.request('market.updateListing', {
            id: listing.id,
            change: { visibility: 'unlisted' },
          })
          toast(t('published.toast.unlisted', { name: listing.name }), undefined, {
            tone: 'success',
          })
          reload()
        }}
      />
      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={close}
        title={t('published.dialogs.delete.title', { name: listing?.name ?? '' })}
        body={t('published.dialogs.delete.body')}
        confirm={t('published.dialogs.delete.confirm')}
        action={async () => {
          if (dialog?.kind !== 'delete') return
          await scope.request('market.deleteListing', { id: dialog.listing.id })
          toast(t('published.toast.deleted', { name: dialog.listing.name }), undefined, {
            tone: 'success',
          })
          dialog.onDeleted?.()
          reload()
        }}
      />
      <ConfirmDialog
        open={dialog?.kind === 'withdraw'}
        onOpenChange={close}
        title={t('published.dialogs.withdraw.title', {
          name: listing?.name ?? '',
          version: dialog?.kind === 'withdraw' ? dialog.version : '',
        })}
        body={t('published.dialogs.withdraw.body', { current: listing?.current ?? '' })}
        confirm={t('published.dialogs.withdraw.confirm')}
        action={async () => {
          if (dialog?.kind !== 'withdraw') return
          await scope.request('market.withdrawVersion', {
            id: dialog.listing.id,
            version: dialog.version,
          })
          toast(
            t('published.toast.withdrawn', { name: dialog.listing.name, version: dialog.version }),
            undefined,
            { tone: 'success' },
          )
          reload()
        }}
      />
    </>
  )
}

/** The publisher name, which every listing of the account shows. */
function ProfileForm({ handle: was, onDone }: { handle: string; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'session', 'common'])
  const scope = useHostScope()
  const store = useStore()
  const id = useId()
  const [handle, setHandle] = useState(was)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const valid = HANDLE.test(handle.trim())
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid) return setError(t('session:marketPublish.handleInvalid'))
    if (handle.trim() === was) return onDone()
    setBusy(true)
    setError(null)
    try {
      const publisher = await scope.request('market.setPublisher', { handle: handle.trim() })
      toast(t('published.toast.profile', { handle: publisher.handle }), undefined, {
        tone: 'success',
      })
      void store.getState().load()
      onDone()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('published.dialogs.profile.title')}>
        {t('published.dialogs.profile.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <SettingsField
          label={t('published.dialogs.profile.name')}
          htmlFor={`${id}-handle`}
          hint={error ?? t('session:marketPublish.handleInvalid')}
        >
          <span className="k-pub-handle-field">
            <span aria-hidden>@</span>
            <input
              id={`${id}-handle`}
              className={DIALOG_MONO_FIELD}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              maxLength={32}
              aria-invalid={error ? true : undefined}
              value={handle}
              onChange={(event) => {
                setHandle(event.target.value.toLowerCase())
                setError(null)
              }}
            />
          </span>
        </SettingsField>
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!valid}>
          {t('published.dialogs.profile.save')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}

const oneLine = (text: string, max: number) =>
  text.trim() !== '' && text.length <= max && !/[\r\n]/.test(text)

/** A listing's name, one line, about and who can see it; its files change only with a version. */
function DetailsForm({ listing, onDone }: { listing: MineListing; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const store = useStore()
  const id = useId()
  const [name, setName] = useState(listing.name)
  const [line, setLine] = useState(listing.description)
  const [about, setAbout] = useState(listing.about ?? '')
  const [visibility, setVisibility] = useState<ListingVisibility>(listing.visibility)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nameOk = oneLine(name, LISTING_NAME_CHARS)
  const lineIssue = lineProblem(line, listing.description)
  const lineOk = lineIssue === null
  const change: ListingChange = {
    ...(name.trim() !== listing.name ? { name: name.trim() } : {}),
    ...(line.trim() !== listing.description ? { description: line.trim() } : {}),
    ...(about !== (listing.about ?? '') ? { about } : {}),
    ...(visibility !== listing.visibility ? { visibility } : {}),
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!nameOk || !lineOk) return
    if (Object.keys(change).length === 0) return onDone()
    setBusy(true)
    setError(null)
    try {
      const saved = await scope.request('market.updateListing', { id: listing.id, change })
      const submittedForReview =
        listing.visibility === 'private' &&
        saved.visibility === 'public' &&
        saved.versions.some((version) => version.status === 'held')
      toast(
        submittedForReview
          ? t('published.toast.submittedForReview', { name: saved.name })
          : t('published.toast.saved', { name: saved.name }),
        undefined,
        { tone: submittedForReview ? undefined : 'success' },
      )
      void store.getState().load()
      onDone()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const options: { value: ListingVisibility; label: string }[] = [
    { value: 'public', label: t('published.visibility.public') },
    { value: 'private', label: t('published.visibility.private') },
    ...(listing.visibility === 'unlisted'
      ? [{ value: 'unlisted' as const, label: t('published.visibility.unlisted') }]
      : []),
  ]
  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('published.dialogs.details.title', { name: listing.name })}>
        {t('published.dialogs.details.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <SettingsField
          label={t('published.dialogs.details.name')}
          htmlFor={`${id}-name`}
          hint={
            nameOk
              ? undefined
              : t('published.dialogs.details.lineInvalid', { count: LISTING_NAME_CHARS })
          }
        >
          <input
            id={`${id}-name`}
            className={DIALOG_FIELD}
            autoComplete="off"
            maxLength={LISTING_NAME_CHARS}
            aria-invalid={nameOk ? undefined : true}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </SettingsField>
        <SettingsField
          label={t('published.dialogs.details.line')}
          htmlFor={`${id}-line`}
          hint={
            <>
              {lineLength(line)} / {LISTING_LINE_CHARS}
              {' · '}
              {lineOk
                ? line === listing.description && lineLength(line) > LISTING_LINE_CHARS
                  ? t('published.dialogs.details.lineKept', { count: LISTING_LINE_CHARS })
                  : t('publishFlow.review.lineHint')
                : t('published.dialogs.details.lineInvalid', { count: LISTING_LINE_CHARS })}
            </>
          }
        >
          <input
            id={`${id}-line`}
            className={DIALOG_FIELD}
            autoComplete="off"
            aria-invalid={lineOk ? undefined : true}
            value={line}
            onChange={(event) => setLine(event.target.value)}
          />
        </SettingsField>
        <SettingsField
          label={t('published.dialogs.details.about')}
          htmlFor={`${id}-about`}
          hint={t('published.dialogs.details.aboutHint')}
        >
          <textarea
            id={`${id}-about`}
            className={DIALOG_FIELD}
            rows={4}
            maxLength={LISTING_ABOUT_CHARS}
            value={about}
            onChange={(event) => setAbout(event.target.value)}
          />
        </SettingsField>
        <div className="kettu-sd__field">
          <span className="k-mkt-values__label">{t('published.dialogs.details.visibleTo')}</span>
          <div
            className="pf-vis"
            role="radiogroup"
            aria-label={t('published.dialogs.details.visibleTo')}
          >
            {options.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={visibility === option.value}
                className="pf-vis__card"
                data-on={visibility === option.value || undefined}
                onClick={() => setVisibility(option.value)}
              >
                <Icon icon={DETAILS_VISIBILITY_ICON[option.value]} size={16} />
                <span>
                  <b>{option.label}</b>
                </span>
              </button>
            ))}
          </div>
          <span className="kettu-sd__hint">
            {listing.visibility === 'private' && visibility === 'public'
              ? t('published.dialogs.details.hint.privateToPublic')
              : t(`published.dialogs.details.hint.${visibility}`)}
          </span>
        </div>
        {error && (
          <p role="alert" className="k-mkt-error" data-selectable="">
            {error}
          </p>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton
          size="md"
          variant="primary"
          type="submit"
          loading={busy}
          disabled={!nameOk || !lineOk}
        >
          {t('published.dialogs.details.save')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}

/** The files a version uploaded, or the server it points to. */
function FilesView({ listing, version }: { listing: MineListing; version: string }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [files, setFiles] = useState<MarketVersionFiles | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    scope.request('market.versionFiles', { id: listing.id, version }).then(
      (next) => live && setFiles(next),
      (e: unknown) => live && setError(errorMessage(e)),
    )
    return () => {
      live = false
    }
  }, [scope, listing.id, version])
  return (
    <>
      <SettingsDialogHeader
        title={t('published.dialogs.files.title', { name: listing.name, version })}
      >
        {t('published.dialogs.files.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {error ? (
          <p role="alert" className="k-mkt-error" data-selectable="">
            {error}
          </p>
        ) : !files ? (
          <Skeleton className="k-pub-skeleton__files" />
        ) : (
          <>
            {files.files.length === 0 ? (
              <p className="k-mkt-section-note">{t('published.dialogs.files.none')}</p>
            ) : (
              <ul className="k-pub-files" data-selectable="">
                {files.files.map((file) => (
                  <li key={file.path}>
                    <span className="k-mkt-mono">{file.path}</span>
                    <span className="k-pub-faint">{bytes(file.size)}</span>
                  </li>
                ))}
              </ul>
            )}
            {files.server && (
              <pre className="k-pub-server" data-selectable="">
                {JSON.stringify(files.server, null, 2)}
              </pre>
            )}
          </>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="secondary" />}>
          {t('common:actions.close')}
        </DialogClose>
      </SettingsDialogFooter>
    </>
  )
}
