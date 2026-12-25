// Workflows in the Marketplace's directory: their rows, Approve new version, and adding one
// from a GitHub file or a .yaml file.

import { useId, useState, type FormEvent } from 'react'
import { File02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { stepName, type WireWorkflowEntry } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { SetButton } from '@renderer/features/settings/controls'
import {
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { useBusy } from './hooks'
import { itemKey } from './model'
import {
  addWorkflowFile,
  reviewWorkflowVersion,
  showAdded,
  useNewWorkflowVersion,
  useWorkflowStanding,
} from './workflow-actions'
import { InstalledCheck, ItemRow, KettuMark, KindTag, StepsCount, StepsLine } from './rows'
import {
  flowGroups,
  githubRepo,
  isWorkflowFileUrl,
  kettuPublisher,
  listingOrigin,
  waitsForYou,
  workflowDescription,
  workflowName,
  workflowState,
  type WorkflowState,
} from './workflow-model'
import { workflowSubject } from './tile-art'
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
        <span className="k-workflow-by">Kettu</span>
        <KettuMark />
      </>
    )
  }
  if (origin?.kind === 'plugin') return <PluginByline origin={origin} />
  const text =
    origin?.kind === 'community'
      ? `@${origin.handle}`
      : origin?.kind === 'github'
        ? (githubRepo(origin.url)?.split('/')[0] ?? 'GitHub')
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
  const { takenDown } = useWorkflowStanding(entry)
  const next = useNewWorkflowVersion(entry)
  const open = () => openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab })
  const standing = next
    ? next.version
      ? t('workflow.newVersion', { version: next.version })
      : t('workflow.version.waiting')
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
        next ? (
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

/**
 * Approve new version, while a workflow has one the user has not approved: brings the listing's
 * newer version beside the approved one, which keeps running, and opens the workflow's page, where
 * the two flow charts are compared and the new version approved. On that page it only fetches.
 */
export function WorkflowUpdateButton({
  entry,
  name,
  tab,
  size,
  stay,
}: {
  entry: WireWorkflowEntry
  name: string
  tab: MarketplaceTab
  size?: 'sm' | 'md'
  /** On the workflow's own page, whose approval card shows the version once fetched. */
  stay?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const listingId = listingOrigin(entry)?.listingId ?? ''
  const busy = useBusy(busyKey('community', listingId))
  const label = t('workflow.version.approveNew')
  const isDetailHero = !size
  return (
    <Button
      size={size ?? 'lg'}
      variant={size ? 'secondary' : 'primary'}
      className={isDetailHero ? 'mx-hero-cta' : undefined}
      disabled={offline}
      loading={busy}
      aria-label={t('row.action', { action: label, name })}
      onClick={() => void reviewWorkflowVersion(scope, entry, name, { tab, stay })}
    >
      {label}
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
