// The account the page's host is signed in to, as the Marketplace needs it.

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { listingMaker, type Maker } from './makers'
import { usePeople } from './people-data'
import { usePublishedStore } from './published-hooks'

/** Whether the host has no account to write, tip or report as; false until it answered. */
export function useSignedOut(): boolean {
  const { hostId } = useHostScope()
  const store = usePublishedStore()
  // Signing in on this computer while a dialog is open asks again.
  const here = useAccountStore((s) => (hostId === null ? s.status?.state : undefined))
  useEffect(() => void store.getState().loadAccount(), [store, here])
  return store((s) => s.account === null)
}

/** This account as others see it: its publisher's name and picture, or the account's own name. */
export function useMyMaker(): Maker {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const store = usePublishedStore()
  useEffect(() => {
    if (store.getState().account === undefined) void store.getState().loadAccount()
  }, [store])
  const account = store((s) => s.account)
  const localAvatar = useAccountStore((s) =>
    hostId === null && s.status?.state === 'signed-in' ? s.status.account.avatar : null,
  )
  const { data: profile } = usePeople(account ? { do: 'profile' } : null)
  if (profile) {
    return listingMaker({
      handle: profile.handle,
      official: false,
      publisher: { ...profile, avatar: profile.avatar ?? localAvatar, official: false },
    })
  }
  // An address is never shown to others, so it stands in for no name here either.
  const name = account?.name && !account.name.includes('@') ? account.name : ''
  return {
    name: name || t('market.person.someone'),
    page: null,
    shape: 'person',
    avatar: localAvatar,
  }
}
