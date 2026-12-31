// What the people side of the Marketplace answers, kept by host and question: publishers, feedback,
// counts and tips. A part the service or the host does not have reads as absent, and its place on
// the page is left out.

import { useCallback, useEffect } from 'react'
import { create } from 'zustand'
import {
  isMarketAbsent,
  type MarketCountKind,
  type MarketPeopleAnswer,
  type MarketPeopleCall,
  type MarketPeopleResults,
} from '@shared/market-people'
import type { MarketFailure } from '@shared/market-publish'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'

/** Why a question failed, with the service's code. */
export class PeopleError extends Error {
  constructor(readonly failure: MarketFailure) {
    super(failure.message)
    this.name = 'PeopleError'
  }
}

/** Asks once; throws a `PeopleError` that says why when it fails. */
export async function askPeople<K extends MarketPeopleCall['do']>(
  scope: Pick<HostScope, 'request'>,
  call: Extract<MarketPeopleCall, { do: K }>,
): Promise<MarketPeopleResults[K]> {
  let answer: MarketPeopleAnswer
  try {
    answer = await scope.request('market.people', { call, textOnly: true })
  } catch (error) {
    const code = errorCode(error)
    throw new PeopleError({
      code: code === 'unknown_method' ? 'unsupported' : (code ?? 'failed'),
      status: null,
      message: errorMessage(error),
    })
  }
  if ('error' in answer) throw new PeopleError(answer.error)
  return answer.result as MarketPeopleResults[K]
}

interface Kept {
  data?: unknown
  /** The part is not there, for this host or this service. */
  absent?: boolean
  error?: string | null
  loading?: boolean
  at: number
}

const usePeopleStore = create<{ kept: Record<string, Kept> }>()(() => ({ kept: {} }))

/** How long an answer is shown before a visit reads it again. */
const FRESH_MS = 60_000
const PICTURES_MS = 60 * 60_000

type Reading = Extract<
  MarketPeopleCall,
  {
    do:
      | 'author'
      | 'picture'
      | 'profile'
      | 'history'
      | 'issues'
      | 'issue'
      | 'issue-log'
      | 'my-issues'
      | 'heard'
      | 'counts'
      | 'tips'
      | 'points'
      | 'tips-received'
  }
>

const keyOf = (hostId: string | null, call: Reading): string =>
  `${hostId ?? ''}\0${JSON.stringify(call)}`

const put = (key: string, change: Partial<Kept>): void =>
  usePeopleStore.setState((s) => ({
    kept: { ...s.kept, [key]: { ...(s.kept[key] ?? { at: 0 }), ...change } },
  }))

/** Reads an answer again and keeps it; what was kept stays shown until then. */
export async function readPeople<K extends Reading['do']>(
  scope: Pick<HostScope, 'request' | 'hostId'>,
  call: Extract<Reading, { do: K }>,
): Promise<void> {
  const key = keyOf(scope.hostId, call)
  if (usePeopleStore.getState().kept[key]?.loading) return
  put(key, { loading: true })
  try {
    const data = await askPeople(scope, call as Extract<MarketPeopleCall, { do: K }>)
    put(key, { data, absent: false, error: null, loading: false, at: Date.now() })
  } catch (error) {
    const failure = error instanceof PeopleError ? error.failure : null
    put(key, {
      loading: false,
      at: Date.now(),
      ...(failure && isMarketAbsent(failure)
        ? { data: undefined, absent: true, error: null }
        : { error: errorMessage(error) }),
    })
  }
}

/** The answer as it is kept, without asking; null when there is none. */
export function keptPeople<K extends Reading['do']>(
  scope: Pick<HostScope, 'hostId'>,
  call: Extract<Reading, { do: K }>,
): MarketPeopleResults[K] | null {
  const kept = usePeopleStore.getState().kept[keyOf(scope.hostId, call)]
  return (kept?.data as MarketPeopleResults[K] | undefined) ?? null
}

/** Puts an answer that came with a change in place of the kept one. */
export function keepPeople<K extends Reading['do']>(
  scope: Pick<HostScope, 'hostId'>,
  call: Extract<Reading, { do: K }>,
  data: MarketPeopleResults[K],
): void {
  put(keyOf(scope.hostId, call), {
    data,
    absent: false,
    error: null,
    loading: false,
    at: Date.now(),
  })
}

/** Has the kept answers to these kinds of questions read again where they show. */
export function refreshPeople(
  scope: Pick<HostScope, 'request' | 'hostId'>,
  kinds: readonly Reading['do'][],
): void {
  const prefix = `${scope.hostId ?? ''}\0`
  for (const key of Object.keys(usePeopleStore.getState().kept)) {
    if (!key.startsWith(prefix)) continue
    const call = JSON.parse(key.slice(prefix.length)) as Reading
    if (kinds.includes(call.do)) void readPeople(scope, call as never)
  }
}

export interface PeopleAnswer<T> {
  data: T | null
  /** True once it is known that this part is not there. */
  absent: boolean
  error: string | null
  /** True until there is something to show. */
  pending: boolean
  reload: () => void
}

/** The answer to a question, read when it is first shown and again on a later visit. */
export function usePeople<K extends Reading['do']>(
  call: Extract<Reading, { do: K }> | null,
): PeopleAnswer<MarketPeopleResults[K]> {
  const scope = useHostScope()
  const key = call ? keyOf(scope.hostId, call) : null
  const kept = usePeopleStore((s) => (key ? s.kept[key] : undefined))
  const reload = useCallback(() => {
    if (key) void readPeople(scope, JSON.parse(key.slice(key.indexOf('\0') + 1)) as never)
  }, [scope, key])
  useEffect(() => {
    if (!key) return
    const now = usePeopleStore.getState().kept[key]
    const fresh = key.includes('"do":"picture"') && !now?.error ? PICTURES_MS : FRESH_MS
    if (!now || (!now.loading && Date.now() - now.at > fresh)) reload()
  }, [key, reload])
  return {
    data: (kept?.data as MarketPeopleResults[K] | undefined) ?? null,
    absent: kept?.absent === true,
    error: kept?.error ?? null,
    pending: key !== null && kept?.data === undefined && !kept?.absent && !kept?.error,
    reload,
  }
}

/** A person's picture as an address an image can show; null without one, or until it is read. */
export function usePersonPicture(path: string | null): string | null {
  const direct = path?.startsWith('data:image/') ? path : null
  const { data } = usePeople(path && !direct ? { do: 'picture', path } : null)
  return direct ?? (data ? `data:${data.type};base64,${data.data}` : null)
}

/**
 * How often a server of the Registry was connected or a skill of GitHub installed; null while the
 * service counts none.
 */
export function useNamedCount(kind: MarketCountKind, name: string | null): number | null {
  const { data } = usePeople(name ? { do: 'counts' } : null)
  const count = name ? data?.counts[kind]?.[name] : undefined
  return count ? count.connects + count.installs : null
}
