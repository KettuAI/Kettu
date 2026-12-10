// Event fan-out for `projectConfig.consentsChanged` across local and paired remote hosts.

import { clearFolderProjectConfigSkipped } from './threads'

type Listener = (hostId: string | null) => void

const listeners = new Set<Listener>()

export function subscribeProjectConfigConsentsChanged(
  hostId: string | null,
  onChange: () => void,
): () => void {
  const listener: Listener = (changedHostId) => {
    if (changedHostId === hostId) onChange()
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyProjectConfigConsentsChanged(
  hostId: string | null,
  event?: { folder?: string; action?: 'allow' | 'reset' | 'answer' },
): void {
  if (event?.folder && (event.action === 'allow' || event.action === 'reset')) {
    clearFolderProjectConfigSkipped(hostId, event.folder)
  }
  for (const listener of [...listeners]) listener(hostId)
}
