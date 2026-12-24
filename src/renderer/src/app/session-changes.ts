import type { SessionChangeOutcome } from '@shared/session-change'
import { progressToast, toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'

export type SessionChange = 'archive' | 'unarchive' | 'delete'

/** An agent usually answers sooner, and a toast that only flashes says nothing. */
const SHOW_AFTER_MS = 1_000

interface Following {
  pending: number
  timer: ReturnType<typeof setTimeout>
  progress: ReturnType<typeof progressToast> | null
  missing: Set<string>
}

const following = new Map<SessionChange, Following>()

/**
 * Says that sessions are being archived, restored or deleted while their agents take their time
 * over it, one toast for all of a kind, and then which agents had nothing of them. Passes the
 * request through; how it failed is the caller's to say.
 */
export function followSessionChange<T extends SessionChangeOutcome | undefined>(
  change: SessionChange,
  request: Promise<T>,
): Promise<T> {
  let state = following.get(change)
  if (!state) {
    const started: Following = {
      pending: 0,
      timer: setTimeout(() => {
        started.progress = progressToast(i18n.t(`sidebar:sessionChange.${change}.running`))
      }, SHOW_AFTER_MS),
      progress: null,
      missing: new Set(),
    }
    state = started
    following.set(change, state)
  }
  const { missing } = state
  const current = state
  current.pending++
  const settled = (outcome?: SessionChangeOutcome): void => {
    for (const agent of outcome?.notFoundIn ?? []) missing.add(agent)
    if (--current.pending > 0) return
    following.delete(change)
    clearTimeout(current.timer)
    current.progress?.close()
    if (missing.size === 0) return
    const agent = [...missing].join(', ')
    toast(i18n.t(`sidebar:sessionChange.${change}.notFound`, { agent }), undefined, {
      tone: 'info',
      duration: 8_000,
    })
  }
  request.then(settled, () => settled())
  return request
}
