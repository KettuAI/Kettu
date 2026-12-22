import { useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Add01Icon, ArrowDown01Icon, Delete02Icon, Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  addHostWorkspace,
  createHostWorkspacesUpdater,
  MAX_HOST_WORKSPACE_NAME_CHARS,
  MAX_HOST_WORKSPACES,
  normalizeHostWorkspaceName,
  removeHostWorkspace,
  renameHostWorkspace,
  resolveWorkspaceMemberNames,
  THIS_COMPUTER_HOST_ID,
  toggleHostWorkspaceMember,
  workspaceFilterOf,
  type HostWorkspace,
} from '@shared/host-workspaces'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import { errorMessage } from '@renderer/lib/host'
import { platform as localPlatform } from '@renderer/lib/platform'
import { isAway, useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { InlineHostName } from './hosts-section'
import {
  setCreateWorkspaceOpen,
  setWorkspaceExpanded,
  toggleWorkspaceExpanded,
  useHostWorkspaceUiStore,
} from './host-workspaces-nav'
import { ControlError, IconAction, Pill, SetButton } from './controls'
import { DeviceTile, HostIcon } from './remote-parts'
import { EmptyRow, ItemLine, Thing } from './rows'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'
import { attachWorkspaceHostsGlide } from './settings-glide'

const updateHostWorkspaces = createHostWorkspacesUpdater(
  () => useSettingsStore.getState().settings.hostWorkspaces,
  (hostWorkspaces) => useSettingsStore.getState().update({ hostWorkspaces }),
)

interface PairedWorkspaceHost {
  id: string
  name: string
  platform: string
  isSelf: boolean
  offline: boolean
}

function usePairedWorkspaceHosts(): PairedWorkspaceHost[] {
  const { t } = useTranslation('settings')
  const selfName = useLocalHostLabel(t('hosts.self.label'))
  const remotes = useOtherHosts()
  return useMemo<PairedWorkspaceHost[]>(
    () => [
      {
        id: THIS_COMPUTER_HOST_ID,
        name: selfName,
        platform: localPlatform,
        isSelf: true,
        offline: false,
      },
      ...remotes.map((host) => ({
        id: host.id,
        name: host.name,
        platform: host.platform,
        isSelf: false,
        offline: isAway(host.connection),
      })),
    ],
    [selfName, remotes],
  )
}

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/** Header button in Settings > Computers > Workspaces to create a new saved workspace. */
export function AddWorkspaceButton() {
  const { t } = useTranslation('settings')
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const createOpen = useHostWorkspaceUiStore((s) => s.createOpen)
  const trigger = useRef<HTMLButtonElement>(null)
  const atLimit = workspaces.length >= MAX_HOST_WORKSPACES
  const open = createOpen && !atLimit

  return (
    <>
      <SetButton
        ref={trigger}
        variant="secondary"
        icon={<Icon icon={Add01Icon} size={14} />}
        disabled={atLimit}
        onClick={() => setCreateWorkspaceOpen(true)}
      >
        {t('hosts.workspaces.newButton')}
      </SetButton>
      <CreateWorkspaceDialog
        open={open}
        onOpenChange={setCreateWorkspaceOpen}
        finalFocus={trigger}
      />
    </>
  )
}

function CreateWorkspaceDialog({
  open,
  onOpenChange,
  finalFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  finalFocus: React.RefObject<HTMLButtonElement | null>
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && <CreateWorkspaceForm onClose={() => onOpenChange(false)} finalFocus={finalFocus} />}
    </Dialog>
  )
}

function CreateWorkspaceForm({
  onClose,
  finalFocus,
}: {
  onClose: () => void
  finalFocus: React.RefObject<HTMLButtonElement | null>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const pairedHosts = usePairedWorkspaceHosts()
  const nameId = useId()
  const [name, setName] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const normalizedName = normalizeHostWorkspaceName(name)
  const canCreate = !saving && normalizedName.length > 0 && selectedIds.length > 0

  const toggleHost = (hostId: string, checked: boolean) => {
    setError(null)
    setSelectedIds((prev) => {
      if (checked) return prev.includes(hostId) ? prev : [...prev, hostId]
      return prev.filter((id) => id !== hostId)
    })
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!canCreate) return
    setSaving(true)
    setError(null)
    try {
      let addedId: string | null = null
      await updateHostWorkspaces((latest) => {
        const next = addHostWorkspace(latest, { name: normalizedName, hostIds: selectedIds })
        addedId = next?.added.id ?? null
        return next?.workspaces ?? null
      })
      if (addedId === null) {
        setError(t('hosts.workspaces.invalidName'))
        return
      }
      setWorkspaceExpanded(addedId, true)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsDialogContent finalFocus={finalFocus} className="sm:max-w-115">
      <form onSubmit={(event) => void submit(event)}>
        <SettingsDialogHeader title={t('hosts.workspaces.createTitle')}>
          {t('hosts.workspaces.createDescription')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <SettingsField label={t('hosts.workspaces.nameLabel')} htmlFor={nameId}>
            <input
              id={nameId}
              type="text"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              maxLength={MAX_HOST_WORKSPACE_NAME_CHARS}
              placeholder={t('hosts.workspaces.namePlaceholder')}
              className={DIALOG_FIELD}
              value={name}
              onChange={(event) => {
                setName(event.target.value)
                setError(null)
              }}
              onKeyDown={(event) => {
                if (isComposing(event) && event.key === 'Enter') event.preventDefault()
              }}
            />
          </SettingsField>
          <SettingsField
            label={t('hosts.workspaces.membersLabel')}
            hint={
              selectedIds.length > 0
                ? t('hosts.workspaces.selectedCount', { count: selectedIds.length })
                : t('hosts.workspaces.selectAtLeastOne')
            }
          >
            <div
              ref={attachWorkspaceHostsGlide}
              className="k-ws-checklist"
              role="group"
              aria-label={t('hosts.workspaces.membersLabel')}
            >
              {pairedHosts.map((host) => {
                const checked = selectedIds.includes(host.id)
                return (
                  <label
                    key={host.id}
                    className="k-ws-check-row"
                    data-away={host.offline || undefined}
                  >
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(next) => toggleHost(host.id, next === true)}
                    />
                    <span className="k-ws-check-row__icon" aria-hidden>
                      <HostIcon platform={host.platform} className="size-3.5" />
                    </span>
                    <span className="k-ws-check-row__name">{host.name}</span>
                    {host.isSelf && <Pill>{t('hosts.self.badge')}</Pill>}
                    {host.offline && <Pill>{t('hosts.state.offline')}</Pill>}
                  </label>
                )
              })}
            </div>
          </SettingsField>
          {error && <p className="kettu-sd__error">{error}</p>}
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="ghost" />}>
            {t('common:actions.cancel')}
          </DialogClose>
          <SetButton type="submit" size="md" variant="primary" disabled={!canCreate}>
            {t('hosts.workspaces.createAction')}
          </SetButton>
        </SettingsDialogFooter>
      </form>
    </SettingsDialogContent>
  )
}

/** Body of the Workspaces card in Settings > Computers. */
export function HostWorkspacesCard() {
  const { t } = useTranslation('settings')
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const pairedHosts = usePairedWorkspaceHosts()
  const expandedIds = useHostWorkspaceUiStore((s) => s.expandedIds)

  if (workspaces.length === 0) {
    return (
      <EmptyRow title={t('hosts.workspaces.emptyTitle')} hint={t('hosts.workspaces.emptyHint')} />
    )
  }

  return (
    <div className="k-ws-list">
      {workspaces.map((workspace) => (
        <WorkspaceRow
          key={workspace.id}
          workspace={workspace}
          pairedHosts={pairedHosts}
          expanded={expandedIds[workspace.id] === true}
          onToggleExpanded={() => toggleWorkspaceExpanded(workspace.id)}
        />
      ))}
    </div>
  )
}

function WorkspaceRow({
  workspace,
  pairedHosts,
  expanded,
  onToggleExpanded,
}: {
  workspace: HostWorkspace
  pairedHosts: readonly PairedWorkspaceHost[]
  expanded: boolean
  onToggleExpanded: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const activeFilter = useViewStore((s) => s.hostFilter)
  const isActive = activeFilter === workspaceFilterOf(workspace.id)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)

  const selfHost = pairedHosts.find((host) => host.isSelf)
  const remoteHosts = pairedHosts.filter((host) => !host.isSelf)
  const memberNames = resolveWorkspaceMemberNames(
    workspace,
    selfHost?.name ?? t('hosts.self.label'),
    remoteHosts,
  )
  const pairedMemberCount = memberNames.length
  const memberSep = t('hosts.workspaces.memberSep')
  const summary =
    pairedMemberCount > 0 ? memberNames.join(memberSep) : t('hosts.workspaces.noPairedMembers')

  const saveRename = async (draft: string): Promise<string | null> => {
    if (!normalizeHostWorkspaceName(draft)) return t('hosts.workspaces.invalidName')
    try {
      await updateHostWorkspaces((latest) => {
        const next = renameHostWorkspace(latest, workspace.id, draft)
        return next?.some((item, index) => item !== latest[index]) ? next : null
      })
      return null
    } catch (err) {
      return errorMessage(err)
    }
  }

  const handleToggleMember = async (hostId: string, included: boolean): Promise<void> => {
    setError(null)
    try {
      await updateHostWorkspaces((latest) => {
        const next = toggleHostWorkspaceMember(latest, workspace.id, hostId, included)
        // Two quick unchecks can both start before the last member's checkbox locks.
        const members = next.find((item) => item.id === workspace.id)?.hostIds ?? []
        if (!included && !pairedHosts.some((host) => members.includes(host.id))) return null
        return next
      })
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const handleDelete = async (): Promise<void> => {
    setConfirmDelete(false)
    setBusy(true)
    setError(null)
    try {
      await updateHostWorkspaces((latest) => removeHostWorkspace(latest, workspace.id))
      if (useViewStore.getState().hostFilter === workspaceFilterOf(workspace.id)) {
        useViewStore.setState({ hostFilter: null })
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="k-ws-item">
      <div className="ui-sg-row">
        <Thing
          mark={
            <DeviceTile
              icon={
                <span className="k-ws-tile">
                  <Icon icon={Layers01Icon} size={14} />
                </span>
              }
            />
          }
          name={
            <InlineHostName
              value={workspace.name}
              placeholder={t('hosts.workspaces.namePlaceholder')}
              label={t('hosts.workspaces.rename', { name: workspace.name })}
              className="k-host-title"
              compact
              after={
                isActive ? (
                  <Pill tone="primary">{t('hosts.workspaces.activeBadge')}</Pill>
                ) : undefined
              }
              onSave={saveRename}
            />
          }
        >
          <ItemLine tone={pairedMemberCount === 0 ? 'warning' : undefined}>{summary}</ItemLine>
          <ControlError error={error} />
        </Thing>
        <span className="ui-sg-control k-end">
          <SetButton
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
            className="k-ws-members-toggle"
            data-open={expanded || undefined}
          >
            <span>{t('hosts.workspaces.membersButton', { count: pairedMemberCount })}</span>
            <Icon icon={ArrowDown01Icon} size={13} />
          </SetButton>
          <IconAction
            label={t('hosts.workspaces.deleteButton', { name: workspace.name })}
            icon={Delete02Icon}
            size="sm"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          />
        </span>
      </div>
      {expanded && (
        <div
          ref={attachWorkspaceHostsGlide}
          className="k-ws-members"
          role="group"
          aria-label={t('hosts.workspaces.membersGroupLabel', { name: workspace.name })}
        >
          {pairedHosts.map((host) => {
            const checked = workspace.hostIds.includes(host.id)
            const lockLast = checked && pairedMemberCount <= 1
            return (
              <label
                key={host.id}
                className="k-ws-check-row"
                data-away={host.offline || undefined}
                title={lockLast ? t('hosts.workspaces.keepOneMember') : undefined}
              >
                <Checkbox
                  checked={checked}
                  disabled={lockLast}
                  onCheckedChange={(next) => void handleToggleMember(host.id, next === true)}
                />
                <span className="k-ws-check-row__icon" aria-hidden>
                  <HostIcon platform={host.platform} className="size-3.5" />
                </span>
                <span className="k-ws-check-row__name">{host.name}</span>
                {host.isSelf && <Pill>{t('hosts.self.badge')}</Pill>}
                {host.offline && <Pill>{t('hosts.state.offline')}</Pill>}
              </label>
            )
          })}
        </div>
      )}
      <AlertDialog protected surface="confirm" open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('hosts.workspaces.deleteTitle', { name: workspace.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('hosts.workspaces.deleteBody', { name: workspace.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <DialogLedger
            rows={[
              {
                label: t('common:dialog.stays'),
                items: [t('hosts.workspaces.deleteKeepsHosts')],
              },
            ]}
          />
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void handleDelete()}>
              {t('hosts.workspaces.deleteConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
