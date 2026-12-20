// Marketplace › Published of each host: whether the host's Kettu account shows the tab, and what
// it published, its drafts and where each came from, read again whenever the host says so.

import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { sameMarketAccount, type MarketAccount, type MarketPublished } from '@shared/market-publish'
import { errorCode, errorMessage, type HostRequest } from '@renderer/lib/host'

export interface PublishedStore {
  /** The host's account while it is signed in with Kettu's services on; undefined until read. */
  account: MarketAccount | null | undefined
  /** What the host last answered; null until it has. */
  published: MarketPublished | null
  /** Why the host could not be asked; what it answered before stays. */
  error: string | null
  loading: boolean
  /** Asks whether the tab shows. */
  loadAccount(): Promise<void>
  /** Reads the account, its listings and the drafts. */
  load(): Promise<void>
}

export type PublishedStoreHook = UseBoundStore<StoreApi<PublishedStore>>

export function createPublishedStore(request: HostRequest): PublishedStoreHook {
  // Monotonic sequence across account and published reads so a stale response from before a
  // sign-in, sign-out, or account switch cannot overwrite newer state.
  let seq = 0
  let latestAccount = 0
  let latestLoad = 0
  let latestResolvedAccount = 0

  return create<PublishedStore>()((set, get) => {
    const applyAccount = (id: number, account: MarketAccount | null) => {
      if (id !== latestAccount) return
      latestResolvedAccount = id
      const prev = get()
      const accountChanged = prev.account !== undefined && !sameMarketAccount(prev.account, account)
      const stalePublished =
        prev.published !== null && !sameMarketAccount(prev.published.account, account)
      if (accountChanged || stalePublished) {
        // Invalidate any in-flight load started before this account transition so its stale
        // response cannot repopulate `published` or revert `account`.
        if (latestLoad < id) latestLoad = id
        set({ account, published: null, error: null, loading: false })
        return
      }
      set({ account })
    }

    return {
      account: undefined,
      published: null,
      error: null,
      loading: false,
      async loadAccount() {
        const id = ++seq
        latestAccount = id
        try {
          const { account } = await request('market.account', undefined)
          applyAccount(id, account)
        } catch (error) {
          // A host from before Published, or one away, shows no tab.
          if (id !== latestAccount) return
          if (errorCode(error) === 'unknown_method') applyAccount(id, null)
          else console.warn(`Could not read the Marketplace account: ${errorMessage(error)}`)
        }
      },
      async load() {
        const id = ++seq
        latestLoad = id
        latestAccount = id
        set({ loading: true, error: null })
        try {
          const published = await request('market.published', undefined)
          if (id !== latestLoad) return
          if (latestResolvedAccount > id && !sameMarketAccount(published.account, get().account)) {
            // A newer account read already reported a different account while this load was in
            // flight; discard the stale snapshot and reload if signed in.
            set({ loading: false })
            if (get().account) void get().load()
            return
          }
          set({ published, account: published.account, loading: false })
        } catch (error) {
          if (id !== latestLoad) return
          if (latestResolvedAccount > id && get().account === null) {
            set({ loading: false })
            return
          }
          set({ error: errorMessage(error), loading: false })
        }
      },
    }
  })
}

const stores = new Map<string | null, PublishedStoreHook>()

/** The Published store of a host, null being this computer, made on first use. */
export function publishedStore(hostId: string | null, request: HostRequest): PublishedStoreHook {
  let store = stores.get(hostId)
  if (!store) {
    store = createPublishedStore(request)
    stores.set(hostId, store)
  }
  return store
}

/**
 * The host says the account, the listings or the drafts changed: a store that read them reads
 * them again, one that only asked for the account asks again.
 */
export function marketPublishedChanged(hostId: string | null): void {
  const state = stores.get(hostId)?.getState()
  if (!state) return
  if (state.published !== null || state.loading) void state.load()
  else void state.loadAccount()
}
