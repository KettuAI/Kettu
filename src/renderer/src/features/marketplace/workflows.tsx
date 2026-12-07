// Workflows in the Marketplace's directory: their rows, the workflow tab's three groups, their section on
// Installed, and adding one from a GitHub file or a .yaml file. They come from the host's workflow
// library, not the catalogs, but for the Community group's listings not added yet.

import { lazy, Suspense, useId, useState, type CSSProperties, type FormEvent } from 'react'
import {
  ArrowRight01Icon,
  File02Icon,
  MoreHorizontalIcon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { stepName, type WireWorkflowEntry } from '@shared/workflow'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import {
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useBusy } from './hooks'
import { itemKey, parentPath } from './model'
import type { FolderChoice } from './published-hooks'

const PublishFolderDialog = lazy(() =>
  import('./publish-dialogs').then((module) => ({ default: module.PublishFolderDialog })),
)
import {
  addCommunityWorkflow,
  addWorkflowFile,
  retryWorkflows,
  setWorkflowEnabled,
  showAdded,
  useWorkflowStanding,
  useWorkflows,
} from './workflow-actions'
import {
  InstalledCheck,
  ItemRow,
  KettuMark,
  KindTag,
  QuietNote,
  SkeletonRows,
  StepsCount,
  StepsLine,
} from './rows'
import {
  flowGroups,
  githubRepo,
  isWorkflowFileUrl,
  kettuPublisher,
  listingOrigin,
  waitsForYou,
  workflowDescription,
  workflowMatches,
  workflowName,
  workflowState,
  type WorkflowState,
} from './workflow-model'
import { workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { PluginByline } from './plugin-ui'

/**
 * Who a workflow comes from, after its name: a publisher of the Kettu Marketplace, with the Kettu
 * mark for Kettu's own, a repository's owner, a file, an agent or you.
 */
export function WorkflowByline({ entry }: { entry: WireWorkflowEntry }) {
  const { t } = useTranslation('marketplace')
  const origin = entry.origin
  const kettu = kettuPublisher(entry)
  if (kettu) {
    return (
      <>
        <span className="k-workflow-by">{kettu}</span>
        <KettuMark />
      </>
    )
  }
  if (origin?.kind === 'plugin') return <PluginByline origin={origin} />
  const text =
    origin?.kind === 'community'
      ? t('workflow.by.community', { handle: origin.handle })
      : origin?.kind === 'github'
        ? t('workflow.by.github', { owner: githubRepo(origin.url)?.split('/')[0] ?? 'GitHub' })
        : entry.source === 'file'
          ? t('workflow.by.file')
          : entry.source === 'agent'
            ? t('workflow.by.agent')
            : t('workflow.by.you')
  return <span className="k-workflow-by">{text}</span>
}

/** What keeps a workflow from starting tasks, as a pill at its row's end or its page's top. */
export function WorkflowStateBadge({ state }: { state: Exclude<WorkflowState, 'ready'> }) {
  const { t } = useTranslation('marketplace')
  return (
    <span
      className="k-workflow-state"
      data-tone={state === 'pending' || state === 'changed' ? 'wait' : 'bad'}
      title={t(`workflow.stateTitle.${state}`)}
    >
      {t(`workflow.state.${state}`)}
    </span>
  )
}

/** The line of a workflow whose file does not read: why. */
function rowLine(entry: WireWorkflowEntry): string | null {
  return entry.problems[0]?.message ?? null
}

export function WorkflowRow({
  entry,
  tab,
  fresh,
}: {
  entry: WireWorkflowEntry
  tab: MarketplaceTab
  fresh?: boolean
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const name = workflowName(entry, locale)
  const state = workflowState(entry)
  const workflow = entry.workflow
  const { update, takenDown } = useWorkflowStanding(entry)
  const open = () => openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab })
  const standing = update
    ? t('workflow.newVersion', { version: update })
    : takenDown
      ? t('community.takenDownLine')
      : null
  return (
    <ItemRow
      title={name}
      subject={workflowSubject(entry)}
      meta={
        <>
          <KindTag kind="workflow" />
          <span className="k-mkt-publisher">
            <WorkflowByline entry={entry} />
          </span>
          {workflow && <StepsCount count={workflow.steps.length} />}
        </>
      }
      line={
        [standing, workflow ? workflowDescription(entry, locale) : rowLine(entry)]
          .filter(Boolean)
          .join(' · ') || null
      }
      extra={
        workflow ? (
          <StepsLine
            names={flowGroups(workflow).map((group) =>
              group.map((step) => stepName(workflow, step.id, locale)).join(' + '),
            )}
            waits={flowGroups(workflow)
              .filter((group) => group.some(waitsForYou))
              .map((group) => group.map((step) => stepName(workflow, step.id, locale)).join(' + '))}
          />
        ) : undefined
      }
      fresh={fresh}
      onOpen={open}
      end={
        update ? (
          <WorkflowUpdateButton entry={entry} name={name} tab={tab} size="md" />
        ) : state === 'ready' ? (
          <InstalledCheck name={name} onOpen={open} />
        ) : (
          <WorkflowStateBadge state={state} />
        )
      }
    />
  )
}

/** Update: the listing's newer version replaces the file, and waits for approval at once. */
export function WorkflowUpdateButton({
  entry,
  name,
  tab,
  size,
  version,
}: {
  entry: WireWorkflowEntry
  name: string
  tab: MarketplaceTab
  size?: 'md'
  /** Named on the button, as a listing's page names it. */
  version?: string
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const listingId = listingOrigin(entry)?.listingId ?? ''
  const busy = useBusy(busyKey('community', listingId))
  return (
    <Button
      size={size}
      variant={size ? 'secondary' : 'primary'}
      loading={busy}
      aria-label={t('row.action', { action: t('workflow.update.button'), name })}
      onClick={() =>
        !busy && void addCommunityWorkflow(scope, { id: listingId, name }, { update: true, tab })
      }
    >
      {busy
        ? t('community.updating')
        : version
          ? t('community.update', { version })
          : t('workflow.update.button')}
    </Button>
  )
}

/** Installed › Workflows 管理行：支持就地启用/隐藏开关（#2853）与本地工作流发布入口。 */
function InstalledWorkflowRow({
  entry,
  onPublish,
}: {
  entry: WireWorkflowEntry
  onPublish: (choice: FolderChoice) => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const locale = i18n.language
  const name = workflowName(entry, locale)
  const state = workflowState(entry)
  const workflow = entry.workflow
  const { update, takenDown } = useWorkflowStanding(entry)
  const enabled = entry.enabled !== false
  const [toggling, setToggling] = useState(false)
  const open = () =>
    openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab: 'installed' })
  const canPublish =
    !isWeb &&
    Boolean(entry.file) &&
    entry.origin?.kind !== 'community' &&
    entry.origin?.kind !== 'plugin'

  const standing = update
    ? t('workflow.newVersion', { version: update })
    : takenDown
      ? t('community.takenDownLine')
      : null
  const desc = [standing, workflow ? workflowDescription(entry, locale) : rowLine(entry)]
    .filter(Boolean)
    .join(' · ')

  const toggle = async (next: boolean) => {
    setToggling(true)
    try {
      await setWorkflowEnabled(scope, entry.id, next)
    } finally {
      setToggling(false)
    }
  }

  return (
    <div className="k-v2-mgmt-row" data-dim={!enabled ? '' : undefined}>
      <ItemTile subject={workflowSubject(entry)} />
      <button type="button" className="k-v2-mgmt-row__main" onClick={open}>
        <span className="k-v2-mgmt-row__top">
          <span className="k-v2-mgmt-row__title">{name}</span>
          {state !== 'ready' && <WorkflowStateBadge state={state} />}
          {update && (
            <span className="k-v2-tag" data-tone="attention">
              {t('workflow.newVersion', { version: update })}
            </span>
          )}
        </span>
        <span className="k-v2-mgmt-row__facts">
          <WorkflowByline entry={entry} />
          {workflow && <StepsCount count={workflow.steps.length} />}
          {!enabled && <span>{t('installed.off')}</span>}
        </span>
        {desc && <span className="k-v2-mgmt-row__desc">{desc}</span>}
      </button>
      <div className="k-v2-mgmt-end">
        <div className="k-v2-slot-act">
          {update && <WorkflowUpdateButton entry={entry} name={name} tab="installed" size="md" />}
          {canPublish && (
            <Dropdown
              align="end"
              items={[
                {
                  label: t('v2.publishHere'),
                  icon: Upload04Icon,
                  onSelect: () => onPublish({ path: parentPath(entry.file!), draftId: null }),
                },
              ]}
              trigger={({ open: menuOpen, toggle: toggleMenu }) => (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('listing.more', { name })}
                  aria-expanded={menuOpen}
                  onClick={toggleMenu}
                >
                  <Icon icon={MoreHorizontalIcon} size={15} />
                </Button>
              )}
            />
          )}
        </div>
        <span className="k-v2-slot-switch">
          <SettingSwitch
            label={t('listing.switch', { name })}
            checked={enabled}
            disabled={toggling}
            onChange={(next) => void toggle(next)}
          />
        </span>
        <span className="k-v2-slot-chev">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('mcp.openNamed', { name })}
            onClick={open}
          >
            <Icon icon={ArrowRight01Icon} size={15} />
          </Button>
        </span>
      </div>
    </div>
  )
}

/** Installed's workflow section: every workflow the host keeps, with enable/hide switches (B-5). */
export function InstalledWorkflows({ query, index }: { query: string; index: number }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { entries, loaded, error } = useWorkflows()
  const locale = currentLocale()
  const [publishChoice, setPublishChoice] = useState<FolderChoice | null>(null)
  const shown = entries.filter((entry) => workflowMatches(entry, query, locale))
  if (loaded && query.trim() && shown.length === 0) return null
  return (
    <section className="ui-as-int-section ui-as-rise" style={{ '--i': index } as CSSProperties}>
      <h2 className="ui-as-int-section__title">
        {t('installed.workflows')}
        {shown.length > 0 && <span className="k-mkt-count">{shown.length}</span>}
      </h2>
      {!loaded ? (
        <SkeletonRows rows={2} />
      ) : error && entries.length === 0 ? (
        <QuietNote action={<RetryButton onRetry={() => retryWorkflows(scope)} />}>
          {t('workflow.readFailed', { error })}
        </QuietNote>
      ) : entries.length === 0 ? (
        <p className="k-mkt-section-note">{t('installed.noWorkflows')}</p>
      ) : (
        <div className="k-v2-mgmt-list">
          {shown.map((entry) => (
            <InstalledWorkflowRow key={entry.id} entry={entry} onPublish={setPublishChoice} />
          ))}
        </div>
      )}
      {publishChoice !== null && (
        <Suspense fallback={null}>
          <PublishFolderDialog choice={publishChoice} onClose={() => setPublishChoice(null)} />
        </Suspense>
      )}
    </section>
  )
}

function RetryButton({ onRetry }: { onRetry: () => Promise<void> }) {
  const { t } = useTranslation('common')
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="md"
      variant="ghost"
      loading={busy}
      onClick={() => {
        setBusy(true)
        void onRetry().finally(() => setBusy(false))
      }}
    >
      {t('actions.retry')}
    </Button>
  )
}

export function AddWorkflowDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent>
        {open && <AddWorkflowForm onDone={() => onOpenChange(false)} />}
      </SettingsDialogContent>
    </Dialog>
  )
}

function AddWorkflowForm({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const id = useId()
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState<'url' | 'file' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const trimmed = url.trim()
  const ready = isWorkflowFileUrl(trimmed)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready || busy) return
    setBusy('url')
    setError(null)
    try {
      const entry = await scope.request('workflows.add', { kind: 'url', url: trimmed })
      await showAdded(scope, entry)
      onDone()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(null)
    }
  }
  const chooseFile = async () => {
    setBusy('file')
    setError(null)
    const result = await addWorkflowFile(scope)
    setBusy(null)
    if (typeof result === 'object') setError(result.error)
    else if (result === 'added') onDone()
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('workflow.add.title')}>
        {t('workflow.add.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <SettingsField
          label={t('workflow.add.url')}
          htmlFor={`${id}-url`}
          hint={trimmed && !ready ? t('workflow.add.urlInvalid') : t('workflow.add.urlHint')}
        >
          <input
            id={`${id}-url`}
            className={DIALOG_MONO_FIELD}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            inputMode="url"
            aria-invalid={trimmed && !ready ? true : undefined}
            placeholder={t('workflow.add.urlPlaceholder')}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </SettingsField>
        {error && (
          <p role="alert" className="k-mkt-error" data-selectable="">
            {t('workflow.add.failed', { error })}
          </p>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          <SetButton
            size="md"
            variant="ghost"
            icon={<Icon icon={File02Icon} size={14} />}
            loading={busy === 'file'}
            disabled={busy !== null}
            onClick={() => void chooseFile()}
          >
            {t('workflow.add.chooseFile')}
          </SetButton>
        }
      >
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton
          size="md"
          variant="primary"
          type="submit"
          loading={busy === 'url'}
          disabled={!ready || busy !== null}
        >
          {t('workflow.add.submit')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}
