import { create } from 'zustand'
import { openHostSettingsRow } from './host-sections'

interface HostWorkspaceUiStore {
  createOpen: boolean
  expandedIds: Record<string, boolean>
}

export const useHostWorkspaceUiStore = create<HostWorkspaceUiStore>()(() => ({
  createOpen: false,
  expandedIds: {},
}))

export function setCreateWorkspaceOpen(open: boolean): void {
  useHostWorkspaceUiStore.setState({ createOpen: open })
}

export function setWorkspaceExpanded(id: string, expanded: boolean): void {
  useHostWorkspaceUiStore.setState((s) => ({
    expandedIds: { ...s.expandedIds, [id]: expanded },
  }))
}

export function toggleWorkspaceExpanded(id: string): void {
  useHostWorkspaceUiStore.setState((s) => ({
    expandedIds: { ...s.expandedIds, [id]: !s.expandedIds[id] },
  }))
}

/** Opens Settings > Computers scrolled to and flashing the Workspaces card. */
export function openHostWorkspacesSettings(): void {
  openHostSettingsRow(null, 'hosts', null, 'workspaces')
}

/** Opens Settings > Computers at the Workspaces card and opens the New workspace dialog. */
export function openNewHostWorkspaceSettings(): void {
  useHostWorkspaceUiStore.setState({ createOpen: true })
  openHostSettingsRow(null, 'hosts', null, 'workspaces')
}
