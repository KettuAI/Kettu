import type { HostMethod, HostParams } from '@shared/agent-host'

const showQueues = new Map<string | null, Promise<unknown>>()
const blurQueues = new Map<string | null, Promise<unknown>>()
const blurEpochs = new Map<string | null, number>()
const sessionShowSeqs = new Map<string | null, number>()

export function nextSessionShowSeq(hostId: string | null): number {
  const seq = (sessionShowSeqs.get(hostId) ?? 0) + 1
  sessionShowSeqs.set(hostId, seq)
  return seq
}

export function isCurrentSessionShow(hostId: string | null, seq: number): boolean {
  return sessionShowSeqs.get(hostId) === seq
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

export function dispatchLocalSessionShow(params: {
  ids: readonly string[]
  blur: boolean
  isKnownLocal: (id: string) => boolean
  probeLocal: (id: string) => Promise<boolean>
  send: (ids: string[]) => Promise<unknown>
}): Promise<unknown> {
  const { ids, blur, isKnownLocal, probeLocal, send } = params
  const seq = nextSessionShowSeq(null)
  if (blur) {
    const known = ids.filter(isKnownLocal)
    const keepPromise =
      known.length < ids.length
        ? Promise.all(
            ids.map((id) => (isKnownLocal(id) ? true : probeLocal(id).catch(() => false))),
          )
        : null
    const blurSent = dispatchHostShow(null, true, () => send(known))
    if (!keepPromise) return blurSent
    return blurSent.then(async () => {
      const keep = await keepPromise
      if (!isCurrentSessionShow(null, seq)) return
      const kept = ids.filter((_, i) => keep[i])
      if (kept.length === known.length) return
      return dispatchHostShow(null, false, async (isSuperseded) => {
        if (isSuperseded() || !isCurrentSessionShow(null, seq)) return
        return send(kept)
      })
    })
  }
  return dispatchHostShow(null, false, async (isSuperseded) => {
    if (isSuperseded() || !isCurrentSessionShow(null, seq)) return
    let kept = [...ids]
    if (!ids.every(isKnownLocal)) {
      const keep = await Promise.all(
        ids.map((id) => (isKnownLocal(id) ? true : probeLocal(id).catch(() => false))),
      )
      if (isSuperseded() || !isCurrentSessionShow(null, seq)) return
      kept = ids.filter((_, i) => keep[i])
    }
    return send(kept)
  })
}

export function forgetHostShowQueue(hostId: string): void {
  showQueues.delete(hostId)
  blurQueues.delete(hostId)
  blurEpochs.delete(hostId)
  sessionShowSeqs.delete(hostId)
}
