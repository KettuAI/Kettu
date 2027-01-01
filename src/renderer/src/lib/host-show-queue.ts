import type { HostMethod, HostParams } from '@shared/agent-host'

const showQueues = new Map<string | null, Promise<unknown>>()
const blurQueues = new Map<string | null, Promise<unknown>>()
const blurEpochs = new Map<string | null, number>()
const sessionShowSeqs = new Map<string | null, number>()
const pendingOpened = new Map<string | null, Map<string, number>>()
const abortListeners = new Map<string | null, Set<() => void>>()

function notifyQueueAbort(hostId: string | null): void {
  const set = abortListeners.get(hostId)
  if (!set) return
  for (const fn of [...set]) fn()
}

function waitOrAbort<T>(
  hostId: string | null,
  shouldAbort: () => boolean,
  work: Promise<T>,
): Promise<T | null> {
  if (shouldAbort()) return Promise.resolve(null)
  return new Promise<T | null>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      const set = abortListeners.get(hostId)
      if (!set) return
      set.delete(onAbort)
      if (set.size === 0) abortListeners.delete(hostId)
    }
    const onAbort = () => {
      if (settled || !shouldAbort()) return
      settled = true
      cleanup()
      resolve(null)
    }
    let set = abortListeners.get(hostId)
    if (!set) {
      set = new Set()
      abortListeners.set(hostId, set)
    }
    set.add(onAbort)
    work.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(shouldAbort() ? null : value)
      },
      (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      },
    )
  })
}

export function nextSessionShowSeq(hostId: string | null): number {
  const seq = (sessionShowSeqs.get(hostId) ?? 0) + 1
  sessionShowSeqs.set(hostId, seq)
  notifyQueueAbort(hostId)
  return seq
}

export function isCurrentSessionShow(hostId: string | null, seq: number): boolean {
  return sessionShowSeqs.get(hostId) === seq
}

function recordOpened(
  hostId: string | null,
  opened: readonly string[] | undefined,
  seq: number,
): void {
  if (!opened || opened.length === 0) return
  let map = pendingOpened.get(hostId)
  if (!map) {
    map = new Map()
    pendingOpened.set(hostId, map)
  }
  for (const id of opened) map.set(id, seq)
}

function mergeOpened(
  hostId: string | null,
  shownIds: readonly string[],
  opened: readonly string[] | undefined,
): string[] | undefined {
  const pending = pendingOpened.get(hostId)
  if ((!pending || pending.size === 0) && opened === undefined) return undefined
  if (shownIds.length === 0) return undefined
  const shownSet = new Set(shownIds)
  const merged = new Set<string>()
  for (const id of opened ?? []) {
    if (shownSet.has(id)) merged.add(id)
  }
  if (pending) {
    for (const id of pending.keys()) {
      if (shownSet.has(id)) merged.add(id)
    }
  }
  if (opened === undefined && merged.size === 0) return undefined
  return [...merged]
}

function settleOpened(hostId: string | null, seq: number): void {
  const pending = pendingOpened.get(hostId)
  if (!pending) return
  for (const [id, addedSeq] of pending) {
    if (addedSeq <= seq) pending.delete(id)
  }
  if (pending.size === 0) pendingOpened.delete(hostId)
}

export function isBlurShow(method: string, params: unknown): boolean {
  return method === 'sessions.show' && (params as { focused?: unknown } | null)?.focused === false
}

export function downgradeBotShow<M extends HostMethod>(
  method: M,
  params: HostParams<M>,
): HostParams<M> {
  if (method !== 'bots.show') return params
  const p = params as HostParams<'bots.show'>
  return (p.botId !== null && p.opened ? { ...p, opened: false } : params) as HostParams<M>
}

function enqueueInMap<T>(
  queues: Map<string | null, Promise<unknown>>,
  hostId: string | null,
  run: () => Promise<T>,
): Promise<T> {
  const prev = queues.get(hostId)
  let next: Promise<T>
  try {
    next = prev ? prev.then(run, run) : run()
  } catch (error) {
    next = Promise.reject(error)
  }
  const cleanup = (): void => {
    if (queues.get(hostId) === tracked) queues.delete(hostId)
  }
  const tracked = next.then(cleanup, cleanup)
  queues.set(hostId, tracked)
  return next
}

/**
 * Serializes `sessions.show` and `bots.show` per host while propagating focus loss (`blur`)
 * immediately ahead of pending replies, skipping stale pre-blur `sessions.show` calls, downgrading
 * stale pre-blur `bots.show` openings, and keeping any subsequent refocus ordered behind the blur.
 */
export function dispatchHostShow<T>(
  hostId: string | null,
  blur: boolean,
  run: (isSuperseded: () => boolean) => Promise<T>,
): Promise<T> {
  if (blur) {
    const epoch = (blurEpochs.get(hostId) ?? 0) + 1
    blurEpochs.set(hostId, epoch)
    notifyQueueAbort(hostId)
    const sent = enqueueInMap(blurQueues, hostId, () => run(() => false))
    const settled = sent.then(
      () => undefined,
      () => undefined,
    )
    void enqueueInMap(showQueues, hostId, () => settled)
    return sent
  }
  const epoch = blurEpochs.get(hostId) ?? 0
  return enqueueInMap(showQueues, hostId, () => run(() => (blurEpochs.get(hostId) ?? 0) !== epoch))
}

export function dispatchSessionShow<T>(
  hostId: string | null,
  params: HostParams<'sessions.show'>,
  send: (effective: HostParams<'sessions.show'>) => Promise<T>,
): Promise<T> {
  const seq = nextSessionShowSeq(hostId)
  const blur = params.focused === false
  if (blur) {
    const passive: HostParams<'sessions.show'> = { ...params }
    if (params.opened !== undefined && params.sessionIds.length > 0) passive.opened = []
    else delete passive.opened
    return dispatchHostShow(hostId, true, () => send(passive))
  }
  recordOpened(hostId, params.opened, seq)
  return dispatchHostShow(hostId, false, async (isSuperseded) => {
    if (isSuperseded()) return undefined as T
    const merged = mergeOpened(hostId, params.sessionIds, params.opened)
    const effective: HostParams<'sessions.show'> = { ...params }
    if (merged !== undefined && params.sessionIds.length > 0) effective.opened = merged
    else delete effective.opened
    const result = await send(effective)
    settleOpened(hostId, seq)
    return result
  })
}

export function dispatchLocalSessionShow(params: {
  ids: readonly string[]
  blur: boolean
  opened?: readonly string[]
  isKnownLocal: (id: string) => boolean
  probeLocal: (id: string) => Promise<boolean>
  send: (ids: string[], opened: string[] | undefined) => Promise<unknown>
}): Promise<unknown> {
  const { ids, blur, opened, isKnownLocal, probeLocal, send } = params
  const seq = nextSessionShowSeq(null)
  if (blur) {
    const known = ids.filter(isKnownLocal)
    const passiveOpened = (kept: readonly string[]): string[] | undefined =>
      opened !== undefined && kept.length > 0 ? [] : undefined
    const keepPromise =
      known.length < ids.length
        ? Promise.all(
            ids.map((id) => (isKnownLocal(id) ? true : probeLocal(id).catch(() => false))),
          )
        : null
    const blurSent = dispatchHostShow(null, true, () => send(known, passiveOpened(known)))
    if (!keepPromise) return blurSent
    return blurSent.then(async () => {
      const keep = await keepPromise
      if (!isCurrentSessionShow(null, seq)) return
      const kept = ids.filter((_, i) => keep[i])
      if (kept.length === known.length) return
      return dispatchHostShow(null, false, async (isSuperseded) => {
        if (isSuperseded() || !isCurrentSessionShow(null, seq)) return
        return send(kept, passiveOpened(kept))
      })
    })
  }
  recordOpened(null, opened, seq)
  return dispatchHostShow(null, false, async (isSuperseded) => {
    if (isSuperseded()) return
    let kept = [...ids]
    if (!ids.every(isKnownLocal)) {
      const probeAborted = () => isSuperseded() || !isCurrentSessionShow(null, seq)
      if (probeAborted()) return
      const keep = await waitOrAbort(
        null,
        probeAborted,
        Promise.all(ids.map((id) => (isKnownLocal(id) ? true : probeLocal(id).catch(() => false)))),
      )
      if (!keep || probeAborted()) return
      kept = ids.filter((_, i) => keep[i])
    }
    const result = await send(kept, mergeOpened(null, kept, opened))
    settleOpened(null, seq)
    return result
  })
}

export function forgetHostShowQueue(hostId: string): void {
  showQueues.delete(hostId)
  blurQueues.delete(hostId)
  blurEpochs.delete(hostId)
  sessionShowSeqs.delete(hostId)
  pendingOpened.delete(hostId)
  notifyQueueAbort(hostId)
  abortListeners.delete(hostId)
}
