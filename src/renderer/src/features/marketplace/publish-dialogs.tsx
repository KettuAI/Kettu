// Marketplace › Published's dialogs: a folder checked and confirmed as a session's card does, the
// publisher name, a listing's details, unlisting, deleting, withdrawing a version and its files.

import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  Alert02Icon,
  Folder01Icon,
  Message01Icon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishPlan } from '@shared/agent-host'
import {
  HANDLE,
  LISTING_ABOUT_CHARS,
  LISTING_DESCRIPTION_CHARS,
  LISTING_NAME_CHARS,
  type ListingChange,
  type ListingVisibility,
  type MarketProblem,
  type MarketVersionFiles,
  type MineListing,
  type PublishResult,
  type PublishVisibility,
} from '@shared/market-publish'
import { displayTitle } from '@shared/marketplace'
import { isAgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { toast } from '@renderer/components/ui/toast'
import { PublishForm } from '@renderer/features/session/entries/market-publish-entry'
import { Segmented, SetButton } from '@renderer/features/settings/controls'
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
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { publishedStore } from '@renderer/stores/market-published'
import { openMarketplace } from '@renderer/stores/view'
import { ConfirmDialog } from './dialogs'
import { useAgentName } from './hooks'
import { homeShort, parentPath } from './model'
import { useInstalledPlugins } from './plugin-hooks'
import { pluginTitle } from './plugin-model'
import { usePickFolder, type FolderChoice } from './published-hooks'
import { publishedItem } from './published-keys'
import { FindingsList } from './published-findings'
import { askAgent } from './published-model'
import { kettuPluginSubject, skillSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useWorkflows } from './workflow-actions'
import { workflowGroup, workflowName } from './workflow-model'

/** What a failed request's problems were, as the host passed them on. */
function problemsOf(error: unknown): MarketProblem[] {
  const data = (error as { data?: { problems?: unknown } } | null)?.data
  return Array.isArray(data?.problems) ? (data.problems as MarketProblem[]) : []
}

function useStore() {
  const { hostId, request } = useHostScope()
  return publishedStore(hostId, request)
}

function Problems({ problems }: { problems: MarketProblem[] }) {
  if (problems.length === 0) return null
  return (
    <ul className="k-pub-problems" data-selectable="">
      {problems.map((problem, i) => (
        <li key={i}>
          {problem.path && <span className="k-mkt-mono">{problem.path}</span>}
          <span>{problem.text ?? problem.message}</span>
        </li>
      ))}
    </ul>
  )
}

function PublishSteps({ step }: { step: 1 | 2 | 3 }) {
  const { t } = useTranslation('marketplace')
  const items: { n: 1 | 2 | 3; label: string }[] = [
    { n: 1, label: t('redesign.publish.stepChoose') },
    { n: 2, label: t('redesign.publish.stepCheck') },
    { n: 3, label: t('redesign.publish.stepDone') },
  ]
  return (
    <div className="mx-steps" aria-label={t('published.publish')}>
      {items.map((item, idx) => (
        <span key={item.n} className="mx-steps__item">
          {idx > 0 && <span aria-hidden="true">›</span>}
          {step === item.n ? (
            <b>{`${item.n} ${item.label}`}</b>
          ) : (
            <span>{`${item.n} ${item.label}`}</span>
          )}
        </span>
      ))}
    </div>
  )
}

/** Unified 3-step publish wizard opened by "+ Publish": 1 Choose > 2 Check > 3 Done. */
export function PublishWizardDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [choice, setChoice] = useState<FolderChoice | null>(null)
  const close = () => {
    setChoice(null)
    onOpenChange(false)
  }
  return (
    <Dialog protected surface="publish" open={open} onOpenChange={(next) => !next && close()}>
      <SettingsDialogContent className="k-pub-dialog">
        {open &&
          (choice ? (
            <PublishFolderForm
              key={`${choice.path}|${choice.draftId ?? ''}`}
              choice={choice}
              onBack={() => setChoice(null)}
              onDone={close}
            />
          ) : (
            <PublishChooseStep
              onPick={(path) => setChoice({ path, draftId: null })}
              onClose={close}
            />
          ))}
      </SettingsDialogContent>
    </Dialog>
  )
}

function PublishChooseStep({
  onPick,
  onClose,
}: {
  onPick: (path: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const pick = usePickFolder()
  const locale = currentLocale()
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const installedPlugins = useInstalledPlugins()
  const { entries: workflows } = useWorkflows()

  const candidates = useMemo(() => {
    const list: {
      key: string
      title: string
      subtitle: string
      path: string
      tile: ReactNode
    }[] = []
    for (const skill of keptSkills) {
      if (skill.source !== 'local' || !skill.origin) continue
      list.push({
        key: `skill:${skill.id}`,
        title: displayTitle(skill.name),
        subtitle: `${t('marketplace:kind.skill')} · ${homeShort(skill.origin)}`,
        path: skill.origin,
        tile: <ItemTile subject={skillSubject(skill.name)} size="compact" />,
      })
    }
    for (const entry of workflows) {
      if (!entry.file) continue
      if (workflowGroup(entry) === 'community' || entry.source === 'github') continue
      const folder = parentPath(entry.file)
      if (!folder) continue
      list.push({
        key: `wf:${entry.id}`,
        title: workflowName(entry, locale),
        subtitle: `${t('marketplace:kind.workflow')} · ${homeShort(entry.file)}`,
        path: folder,
        tile: <ItemTile subject={workflowSubject(entry)} size="compact" />,
      })
    }
    for (const plugin of installedPlugins ?? []) {
      if (plugin.source.kind !== 'local') continue
      list.push({
        key: `plugin:${plugin.id}`,
        title: pluginTitle(plugin.contents, locale),
        subtitle: `${t('marketplace:kind.plugin')} · ${homeShort(plugin.source.path)}`,
        path: plugin.source.path,
        tile: (
          <ItemTile
            subject={kettuPluginSubject({
              name: plugin.contents.name,
              icon: plugin.contents.icon,
            })}
            size="compact"
          />
        ),
      })
    }
    return list
  }, [keptSkills, workflows, installedPlugins, locale, t])

  return (
    <>
      <SettingsDialogHeader title={t('marketplace:redesign.publish.title')}>
        <PublishSteps step={1} />
      </SettingsDialogHeader>
      <SettingsDialogBody className="k-pub-body">
        {candidates.length > 0 && !isWeb && (
          <div className="mx-field">
            <span className="mx-field__label">{t('marketplace:redesign.publish.alreadyHere')}</span>
            <div className="mx-chooser-list">
              {candidates.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="mx-chooser-item"
                  onClick={() => onPick(item.path)}
                >
                  {item.tile}
                  <span className="mx-chooser-item__text">
                    <b>{item.title}</b>
                    <small>{item.subtitle}</small>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="mx-field">
          <span className="mx-field__label">{t('marketplace:redesign.publish.otherWays')}</span>
          <div className="mx-chooser-list">
            {!isWeb && (
              <button
                type="button"
                className="mx-chooser-item"
                onClick={() => void pick().then((path) => path && onPick(path))}
              >
                <span className="mx-chooser-item__icon">
                  <Icon icon={Folder01Icon} size={17} />
                </span>
                <span className="mx-chooser-item__text">
                  <b>{t('marketplace:published.folder')}</b>
                  <small>{t('marketplace:published.folderLine')}</small>
                </span>
              </button>
            )}
            <button
              type="button"
              className="mx-chooser-item"
              onClick={() => {
                onClose()
                askAgent(t('marketplace:published.askPrompt'), null)
              }}
            >
              <span className="mx-chooser-item__icon">
                <Icon icon={Message01Icon} size={17} />
              </span>
              <span className="mx-chooser-item__text">
                <b>{t('marketplace:published.ask')}</b>
                <small>{t('marketplace:published.askLine')}</small>
              </span>
            </button>
          </div>
        </div>
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
      </SettingsDialogFooter>
    </>
  )
}

/** From a folder: Kettu checks it, then the user confirms what a session's card would show. */
export function PublishFolderDialog({
  choice,
  onClose,
}: {
  choice: FolderChoice | null
  onClose: () => void
}) {
  return (
    <Dialog
      protected
      surface="publish"
      open={choice !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      <SettingsDialogContent className="k-pub-dialog">
        {choice && (
          <PublishFolderForm
            key={`${choice.path}|${choice.draftId ?? ''}`}
            choice={choice}
            onDone={onClose}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function PublishFolderForm({
  choice,
  onBack,
  onDone,
}: {
  choice: FolderChoice
  onBack?: () => void
  onDone: () => void
}) {
  const { t } = useTranslation(['marketplace', 'session', 'common'])
  const scope = useHostScope()
  const store = useStore()
  const account = useAccountStore((s) => s.status)
  const publishedAccount = store((s) => s.account)
  const agentName = useAgentName()
  const fieldId = useId()
  // 当服务端未提供 suggested handle 时，自动从当前登录账号生成合规默认发布者标识。
  const derivedHandle = (() => {
    const raw =
      publishedAccount?.name?.trim() ||
      (account?.state === 'signed-in' ? account.account.name?.trim() : '') ||
      publishedAccount?.email?.split('@')[0] ||
      (account?.state === 'signed-in' ? account.account.email?.split('@')[0] : '') ||
      ''
    const clean = raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
    return HANDLE.test(clean) ? clean : ''
  })()
  const [plan, setPlan] = useState<PublishPlan | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checking, setChecking] = useState(true)
  const [visibility, setVisibility] = useState<PublishVisibility>('public')
  const [notes, setNotes] = useState('')
  const [handle, setHandle] = useState('')
  const [handleInvalid, setHandleInvalid] = useState(false)
  const [busy, setBusy] = useState(false)
  const [converting, setConverting] = useState(false)
  const [failure, setFailure] = useState<{ message: string; problems: MarketProblem[] } | null>(
    null,
  )
  const [publishedResult, setPublishedResult] = useState<PublishResult | null>(null)
  // A harness plugin's conversion is a folder of its own, which the rest of the dialog follows.
  const [target, setTarget] = useState(choice.path)
  const draft = store.getState().published?.drafts.find((d) => d.id === choice.draftId) ?? null
  const folder = homeShort(target)

  // Each check answers only while it is the latest; Check again starts another.
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    scope
      .request('market.checkFolder', {
        path: target,
        ...(choice.draftId ? { draftId: choice.draftId } : {}),
      })
      .then(
        (next) => {
          if (!live) return
          setPlan(next)
          if (next.ask) {
            setVisibility(next.ask.visibility === 'private' ? 'private' : 'public')
            setNotes(next.ask.notes ?? '')
            setHandle((h) => h || next.ask?.publisher?.suggested || derivedHandle)
          }
        },
        (error: unknown) => live && setCheckError(errorMessage(error)),
      )
      .finally(() => live && setChecking(false))
    return () => {
      live = false
    }
  }, [scope, choice.draftId, target, attempt, derivedHandle])

  const checkAgain = () => {
    setChecking(true)
    setCheckError(null)
    setFailure(null)
    setAttempt((n) => n + 1)
  }

  const convert = async () => {
    setConverting(true)
    setFailure(null)
    try {
      const converted = await scope.request('market.convertFolder', { path: target })
      setPlan(null)
      setChecking(true)
      setTarget(converted.path)
    } catch (error) {
      setFailure({ message: errorMessage(error), problems: [] })
    } finally {
      setConverting(false)
    }
  }

  const ask = plan?.ask ?? null
  const fresh = ask !== null && ask.listingId === null
  const newVersion = ask !== null && ask.listingId !== null
  const ready = ask !== null && plan!.problems.length === 0 && !checking

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready || busy) return
    if (ask.publisher && !HANDLE.test(handle.trim())) {
      setHandleInvalid(true)
      setFailure({ message: t('session:marketPublish.handleInvalid'), problems: [] })
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      const result = await scope.request('market.publishFolder', {
        path: target,
        ...(choice.draftId ? { draftId: choice.draftId } : {}),
        ...(fresh ? { visibility } : {}),
        ...(newVersion ? { notes } : {}),
        ...(ask.publisher ? { handle: handle.trim() } : {}),
      })
      if (result.held !== undefined) {
        toast(t('published.toast.held', { name: ask.item.name, version: result.held }))
      } else {
        toast(
          t('published.toast.published', { name: ask.item.name, version: ask.version }),
          undefined,
          {
            tone: 'success',
          },
        )
      }
      void store.getState().load()
      setPublishedResult(result)
    } catch (error) {
      setFailure({ message: errorMessage(error), problems: problemsOf(error) })
    } finally {
      setBusy(false)
    }
  }

  const title = newVersion
    ? t('session:marketPublish.title.version', { name: ask.item.name, version: ask.version })
    : t('session:marketPublish.title.new')

  if (publishedResult) {
    const held = publishedResult.held !== undefined
    const heldFindings = held
      ? (publishedResult.versions.find((v) => v.version === publishedResult.held)?.findings ?? [])
      : []
    return (
      <>
        <SettingsDialogHeader title={title}>
          <PublishSteps step={3} />
        </SettingsDialogHeader>
        <SettingsDialogBody className="k-pub-body">
          <div className="mx-ready">
            <span className="mx-big-ok" aria-hidden="true">
              <Icon icon={Tick02Icon} size={22} />
            </span>
            <h2>
              {held
                ? t('marketplace:redesign.publish.doneHeldTitle', {
                    name: publishedResult.name,
                  })
                : t('marketplace:redesign.publish.doneLiveTitle', {
                    name: publishedResult.name,
                  })}
            </h2>
            <p>
              {held
                ? t('marketplace:redesign.publish.doneHeldBody', {
                    version: publishedResult.held,
                  })
                : t('marketplace:redesign.publish.doneLiveBody', {
                    version: publishedResult.current ?? ask?.version ?? '',
                  })}
            </p>
            {held && heldFindings.length > 0 && <FindingsList findings={heldFindings} />}
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <SetButton
            size="md"
            variant="ghost"
            onClick={() => {
              onDone()
              openMarketplace({ item: publishedItem(publishedResult.id), tab: 'published' })
            }}
          >
            {t('marketplace:redesign.publish.viewListing')}
          </SetButton>
          <SetButton size="md" variant="primary" onClick={onDone}>
            {t('marketplace:redesign.common.done')}
          </SetButton>
        </SettingsDialogFooter>
      </>
    )
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={title}>
        <PublishSteps step={2} />
      </SettingsDialogHeader>
      <SettingsDialogBody className="k-pub-body">
        {checking && !plan ? (
          <p className="k-pub-checking" role="status">
            <TurnDots phase="working" />
            {t('published.dialogs.folder.checking', { folder })}
          </p>
        ) : checkError ? (
          <p role="alert" className="k-mkt-error" data-selectable="">
            {checkError}
          </p>
        ) : ask === null && plan?.convertible ? (
          <div className="k-pub-nothing">
            <b>
              {t('published.dialogs.folder.convertTitle', {
                harness: t(`session:marketPublish.harness.${plan.convertible}`),
              })}
            </b>
            <span>{t('published.dialogs.folder.convertText')}</span>
            <span className="k-mkt-mono">{folder}</span>
            <SetButton
              size="md"
              variant="secondary"
              loading={converting}
              onClick={() => void convert()}
            >
              {t('published.dialogs.folder.convert')}
            </SetButton>
          </div>
        ) : ask === null ? (
          <div className="k-pub-nothing">
            <b>{t('published.dialogs.folder.nothing')}</b>
            <span>{t('published.dialogs.folder.nothingText')}</span>
            <span className="k-mkt-mono">{folder}</span>
            <Problems problems={plan?.problems ?? []} />
          </div>
        ) : (
          <PublishForm
            ask={ask}
            fieldId={fieldId}
            agentName={draft?.agentId && isAgentId(draft.agentId) ? agentName(draft.agentId) : null}
            visibility={visibility}
            onVisibility={setVisibility}
            notes={notes}
            onNotes={setNotes}
            handle={handle}
            onHandle={(next) => {
              setHandle(next)
              setHandleInvalid(false)
            }}
            handleInvalid={handleInvalid}
          />
        )}
        {ask && plan!.problems.length > 0 && (
          <div className="k-pub-alert" role="alert">
            <Icon icon={Alert02Icon} size={15} />
            <span>
              <b>{t('published.dialogs.folder.problems')}</b>
              <Problems problems={plan!.problems} />
            </span>
          </div>
        )}
        {failure && (
          <div className="k-pub-alert" role="alert">
            <Icon icon={Alert02Icon} size={15} />
            <span>
              <b>{t('published.dialogs.folder.failed', { error: failure.message })}</b>
              <Problems problems={failure.problems} />
            </span>
          </div>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          plan && (plan.problems.length > 0 || checkError) ? (
            <SetButton
              size="md"
              variant="ghost"
              loading={checking}
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={checkAgain}
            >
              {t('published.dialogs.folder.checkAgain')}
            </SetButton>
          ) : ready && visibility === 'public' ? (
            <span className="mx-sub">{t('marketplace:redesign.publish.reviewHint')}</span>
          ) : null
        }
      >
        {onBack ? (
          <SetButton size="md" variant="ghost" onClick={onBack}>
            {t('marketplace:redesign.publish.back')}
          </SetButton>
        ) : (
          <DialogClose render={<SetButton size="md" variant="ghost" />}>
            {t('common:actions.cancel')}
          </DialogClose>
        )}
        <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!ready}>
          {newVersion && ask.version
            ? t('session:marketPublish.publishVersion', { version: ask.version })
            : t('session:marketPublish.publish')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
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
  const lineOk = oneLine(line, LISTING_DESCRIPTION_CHARS)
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
            lineOk
              ? undefined
              : t('published.dialogs.details.lineInvalid', { count: LISTING_DESCRIPTION_CHARS })
          }
        >
          <input
            id={`${id}-line`}
            className={DIALOG_FIELD}
            autoComplete="off"
            maxLength={LISTING_DESCRIPTION_CHARS}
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
          <Segmented
            label={t('published.dialogs.details.visibleTo')}
            value={visibility}
            options={options}
            onChange={setVisibility}
          />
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
