import { create } from 'zustand'
import type { Project } from '@shared/agent-host'
import type {
  ProjectFolderChange,
  ProjectFolderChangeResult,
  ProjectFolderCheck,
  ProjectOpenCheck,
} from '@shared/project-move'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { hostDownReason } from '@renderer/lib/host-folder-change'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { readJson, removeKey, writeJson } from '@renderer/lib/storage'
import { askHostPath } from '@renderer/web/host-path-request'
import { folderOf } from '@renderer/web/host-path'
import { otherHosts, useHostsStore } from './hosts'

/** The change this window asked for, kept so its end is still told once the window reloaded. */
const STARTED_KEY = 'project-folder-change'
const POLL_MS = 2000

interface Started {
  hostId: string | null
  id: string
  name: string
}

/** Set while the folder is being opened: the user may make it a project of its own instead. */
interface Opening {
  archived: boolean
  /** Other projects without their own folder that have this one too. */
  others: readonly string[]
  /** Whether to open it as a new project. Only the first answer counts. */
  answer: (asNew: boolean) => void
}

export type ProjectFolderDialog = { open: boolean; hostId: string | null; name: string } & (
  | { step: 'checking'; path: string; to: string }
  | {
      step: 'confirm'
      path: string
      check: ProjectFolderCheck
      starting: boolean
      opening?: Opening
    }
  | { step: 'error'; path: string; message: string }
  /** Follows the host's change, kept in `changes`. */
  | { step: 'waiting'; path: string; to: string; cancelFailed: boolean }
  /** This computer's host cannot start until a file can be written again. */
  | { step: 'stuck'; path: string; message: string }
  | { step: 'ended'; path: string; result: ProjectFolderChangeResult }
)

interface ProjectFolderStore {
  dialog: ProjectFolderDialog | null
  /** Each host's change, by its id, '' for this computer. */
  changes: Readonly<Record<string, ProjectFolderChange>>
}

export const useProjectFolderStore = create<ProjectFolderStore>()(() => ({
  dialog: null,
  changes: {},
}))

const keyOf = (hostId: string | null): string => hostId ?? ''

function show(dialog: ProjectFolderDialog): void {
  const before = useProjectFolderStore.getState().dialog
  if (before?.step === 'confirm' && before.opening) {
    const asks = dialog.open && dialog.step === 'confirm' && dialog.opening === before.opening
    if (!asks) before.opening.answer(false)
  }
  useProjectFolderStore.setState({ dialog })
}

export function receiveFolderChange(hostId: string | null, change: ProjectFolderChange): void {
  useProjectFolderStore.setState((state) => ({
    changes: { ...state.changes, [keyOf(hostId)]: change },
  }))
  settle(hostId, change)
}

/** Ends what this window shows of a change once its host has none under way. */
function settle(hostId: string | null, change: ProjectFolderChange): void {
  if (change.current) return
  const started = readJson<Started | null>(STARTED_KEY, null)
  const { dialog } = useProjectFolderStore.getState()
  const waiting = dialog?.step === 'waiting' && dialog.hostId === hostId
  if (started && started.hostId === hostId) {
    // Kept until the user has read it: the window may reload with the project's new folder first.
    if (change.last?.id === started.id) {
      show({
        open: true,
        hostId,
        name: started.name,
        step: 'ended',
        path: change.last.path,
        result: change.last,
      })
      return
    }
    removeKey(STARTED_KEY)
  }
  // Cancelled here or on another device.
  if (waiting) useProjectFolderStore.setState({ dialog: { ...dialog, open: false } })
}

let polling = false

/** Asks the host until the change this window started has ended, across the host's own restart. */
export function resumeFolderChange(): void {
  if (polling) return
  const started = readJson<Started | null>(STARTED_KEY, null)
  if (!started) return
  polling = true
  const ask = async (): Promise<void> => {
    const ended = useProjectFolderStore.getState().dialog?.step === 'ended'
    if (ended || readJson<Started | null>(STARTED_KEY, null)?.id !== started.id) {
      polling = false
      return
    }
    try {
      receiveFolderChange(
        started.hostId,
        await hostAt(started.hostId, 'projects.folderChange', undefined),
      )
    } catch (error) {
      // The host starts again for the change, or is away: its answer comes later.
      const message = started.hostId === null ? hostDownReason(error) : null
      const { dialog } = useProjectFolderStore.getState()
      if (message !== null && dialog?.step !== 'stuck') {
        const base = { open: true, hostId: null, name: started.name, path: dialog?.path ?? '' }
        show({ ...base, step: 'stuck', message })
      }
    }
    setTimeout(() => void ask(), POLL_MS)
  }
  void ask()
}

/**
 * This computer's host stopped for good. A change of folder may be in its way that this window did
 * not start, as when another device asked for it, and nothing else would say why.
 */
export async function explainStoppedHost(): Promise<void> {
  if (readJson<Started | null>(STARTED_KEY, null)) return // Its own polling tells.
  const message = await hostAt(null, 'projects.folderChange', undefined).then(
    () => null,
    (error: unknown) => hostDownReason(error),
  )
  if (message !== null)
    show({ open: true, hostId: null, name: '', path: '', step: 'stuck', message })
}

async function pickFolder(project: Pick<Project, 'path'>): Promise<string | null> {
  const hostId = hostOfPath(project.path)
  if (hostId === null) return window.kettu.dialogs.openProject()
  const host = otherHosts(useHostsStore.getState()).find((item) => item.id === hostId)
  const platform = host?.platform ?? 'linux'
  return askHostPath({
    purpose: 'project',
    initial: folderOf(hostPath(project.path), platform),
    on: { hostId, name: host?.name ?? '', platform },
  })
}

/** Asks for the project's new folder, then shows what would follow it there. */
export async function changeProjectFolder(project: Pick<Project, 'path' | 'name'>): Promise<void> {
  const hostId = hostOfPath(project.path)
  const base = { open: true, hostId, name: project.name, path: project.path }
  try {
    const change = await hostAt(hostId, 'projects.folderChange', undefined)
    receiveFolderChange(hostId, change)
    if (change.current) {
      const { path, to } = change.current
      const known = path === project.path ? project.name : hostPath(path)
      show({ ...base, name: known, path, step: 'waiting', to, cancelFailed: false })
      return
    }
    const picked = await pickFolder(project)
    if (!picked) return
    const to = hostPath(picked)
    show({ ...base, step: 'checking', to })
    const check = await hostAt(hostId, 'projects.checkFolder', { path: project.path, to })
    const { dialog } = useProjectFolderStore.getState()
    // Closed, or another project's by now.
    if (!dialog?.open || dialog.step !== 'checking' || dialog.path !== project.path) return
    show({ ...base, step: 'confirm', check, starting: false })
  } catch (error) {
    show({ ...base, step: 'error', message: errorMessage(error) })
  }
}

/** Asks what to do with the folder of a project that lost its own; true to open it as a new one. */
export function askToOpenFolder(
  hostId: string | null,
  { path, name, archived, others, check }: NonNullable<ProjectOpenCheck['lost']>,
): Promise<boolean> {
  return new Promise((answer) => {
    const opening = { archived, others, answer }
    show({ open: true, hostId, name, path, step: 'confirm', check, starting: false, opening })
  })
}

export function openFolderAsNew(): void {
  const { dialog } = useProjectFolderStore.getState()
  if (dialog?.step !== 'confirm' || dialog.starting) return
  dialog.opening?.answer(true)
  show({ ...dialog, open: false })
}

export async function confirmFolderChange(): Promise<void> {
  const { dialog } = useProjectFolderStore.getState()
  if (dialog?.step !== 'confirm' || dialog.starting) return
  show({ ...dialog, starting: true })
  const { hostId, name, path, check, opening } = dialog
  try {
    // Opening a folder brings its archived project back.
    if (opening?.archived) await hostAt(hostId, 'projects.unarchive', { path })
    const change = await hostAt(hostId, 'projects.changeFolder', { path, to: check.to })
    if (change.current) writeJson(STARTED_KEY, { hostId, id: change.current.id, name })
    show({ open: true, hostId, name, path, step: 'waiting', to: check.to, cancelFailed: false })
    receiveFolderChange(hostId, change)
    resumeFolderChange()
  } catch (error) {
    show({ open: true, hostId, name, path, step: 'error', message: errorMessage(error) })
  }
}

export async function cancelFolderChange(): Promise<void> {
  const { dialog } = useProjectFolderStore.getState()
  if (dialog?.step !== 'waiting') return
  const cancelled = await hostAt(dialog.hostId, 'projects.cancelFolderChange', undefined).then(
    (answer) => answer.cancelled,
    () => false,
  )
  if (cancelled) {
    removeKey(STARTED_KEY)
    show({ ...dialog, open: false })
  } else {
    show({ ...dialog, cancelFailed: true })
  }
}

/** Starts this computer's host again after the file in its way was freed. */
export async function retryStuckFolder(): Promise<void> {
  const { dialog } = useProjectFolderStore.getState()
  if (dialog?.step !== 'stuck') return
  // The next answer, or the next reason, takes this one's place. Nobody asks for a change that
  // another window started, so its dialog closes.
  if (readJson<Started | null>(STARTED_KEY, null)) {
    show({ ...dialog, step: 'waiting', to: '', cancelFailed: false })
  } else show({ ...dialog, open: false })
  await window.kettu.agents.restart().catch(() => {})
}

export function closeFolderDialog(): void {
  const { dialog } = useProjectFolderStore.getState()
  if (!dialog) return
  if (dialog.step === 'ended') removeKey(STARTED_KEY)
  show({ ...dialog, open: false })
}
