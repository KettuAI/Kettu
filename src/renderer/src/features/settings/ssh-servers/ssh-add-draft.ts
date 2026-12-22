// What the Add server dialog keeps between openings: the typed form stays until a server is added
// or Settings closes, per host. Secrets typed in it stay in this window's memory only.

import { useViewStore } from '@renderer/stores/view'
import { emptyLoginDraft, type SshLoginDraft } from './ssh-login-draft'

export interface SshAddFormDraft {
  address: string
  port: string
  username: string
  name: string
  login: SshLoginDraft
  moreOpen: boolean
  jumpServerId: string
  group: string
  production: boolean
  pasteMode: boolean
  pasteText: string
  pasteLogin: SshLoginDraft
}

export function emptyAddDraft(): SshAddFormDraft {
  return {
    address: '',
    port: '22',
    username: 'root',
    name: '',
    login: emptyLoginDraft(),
    moreOpen: false,
    jumpServerId: '',
    group: '',
    production: false,
    pasteMode: false,
    pasteText: '',
    pasteLogin: emptyLoginDraft(),
  }
}

const drafts = new Map<string, SshAddFormDraft>()

function keyOf(hostId: string | null): string {
  return hostId ?? ''
}

export function readAddDraft(hostId: string | null): SshAddFormDraft {
  return drafts.get(keyOf(hostId)) ?? emptyAddDraft()
}

export function writeAddDraft(hostId: string | null, draft: SshAddFormDraft): void {
  drafts.set(keyOf(hostId), draft)
}

export function clearAddDraft(hostId: string | null): void {
  drafts.delete(keyOf(hostId))
}

useViewStore.subscribe((state, prev) => {
  if (prev.settings.open && !state.settings.open) drafts.clear()
})
