// Workflows in the Marketplace's directory: their rows, risk-aware Update button, and adding one
// from a GitHub file or a .yaml file.

import { useId, useState, type FormEvent } from 'react'
import { File02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { stepName, type WireWorkflowEntry } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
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
  addCommunityWorkflow,
  addWorkflowFile,
  inspectCommunityWorkflowUpdate,
  showAdded,
  useWorkflowStanding,
  type InspectedWorkflowUpdate,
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
import { WorkflowUpdateReviewDialog } from './update-dialogs'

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

/**
 * Risk-aware Update button for a community workflow: inspects incoming revision first without
 * touching the installed file; low-risk revisions update & approve in one step, while high-risk
 * changes (new tools, removed review gates, remote host changes) open the centered review dialog.
 */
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
  size?: 'sm' | 'md'
  /** Named on the button, as a listing's page names it. */
  version?: string
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const listingId = listingOrigin(entry)?.listingId ?? ''
  const busy = useBusy(busyKey('community', listingId))
  const knownRisk = scope.useMarketplaceStore((s) => s.workflowUpdateRisks[entry.id])
  const [inspecting, setInspecting] = useState(false)
  const [reviewing, setReviewing] = useState<InspectedWorkflowUpdate | null>(null)

  const handleClick = async () => {
    if (busy || inspecting || !listingId) return
    setInspecting(true)
    try {
      const inspected = await inspectCommunityWorkflowUpdate(scope, entry)
      if ('error' in inspected) {
        toast(t('toast.updateFailed', { name, error: inspected.error }), undefined, {
          tone: 'warning',
        })
        return
      }
      if (inspected.risk === 'review') {
        setReviewing(inspected)
        return
      }
      await addCommunityWorkflow(
        scope,
        { id: listingId, name },
        { update: true, approve: true, stay: true, tab },
      )
    } finally {
      setInspecting(false)
    }
  }

  const label =
    busy || inspecting
      ? t('community.updating')
      : knownRisk === 'review'
        ? t('mcp.review')
        : version
          ? t('community.update', { version })
          : t('workflow.update.button')

  return (
    <>
      <Button
        size={size}
        variant={size ? 'secondary' : 'primary'}
        disabled={offline}
        loading={busy || inspecting}
        aria-label={t('row.action', { action: label, name })}
        onClick={() => void handleClick()}
      >
        {label}
      </Button>
      {reviewing && (
        <WorkflowUpdateReviewDialog
          inspected={reviewing}
          open
          onOpenChange={(open) => {
            if (!open) setReviewing(null)
          }}
        />
      )}
    </>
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
