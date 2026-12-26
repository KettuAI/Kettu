// Discarding a Bot's work takes its worktree and branch along, so what is kept nowhere else is
// shown first.

import type { BotRequest } from '@shared/bots'
import type { BotDeliveryAction } from '@shared/bot-delivery'
import {
  askRemoval,
  shownState,
  worktreeAtStake,
  type Inspected,
} from '@renderer/features/worktrees/remove-worktree-model'
import { hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'

type Work = Pick<BotRequest, 'id' | 'sessionId' | 'targetHostId' | 'projectPath' | 'delivery'>

/**
 * Sends the user's answer on a delivery card; false when they thought better of it. A discard asks
 * first when it would lose work. When that cannot be checked, the host keeps what holds work.
 */
export async function answerDelivery(
  work: Work,
  action: BotDeliveryAction,
  note?: string,
): Promise<boolean> {
  const { deliveryAction } = useBotsStore.getState()
  const { id: requestId, sessionId } = work
  if (action !== 'discard' || !sessionId) {
    await deliveryAction(requestId, action, undefined, action === 'discard' ? undefined : note)
    return true
  }
  const target = hostOfPath(onHost(work.targetHostId, work.projectPath))
  const inspect = (): Promise<Inspected> => hostAt(target, 'worktrees.inspect', { sessionId })
  const inspected = await inspect().catch(() => null)
  if (!inspected || !worktreeAtStake(inspected)) {
    await deliveryAction(requestId, action)
    return true
  }
  const worktree = useSessionsStore.getState().byId[sessionId]?.worktree
  let sent = false
  await askRemoval(
    {
      heading: i18n.t('bots:delivery.discardTitle', { summary: work.delivery?.summary ?? '' }),
      description: i18n.t('bots:delivery.discardBody'),
      path: worktree?.path ?? hostPath(work.projectPath),
      branch: worktree?.branch ?? '',
      base: worktree?.base ?? '',
      dropsBranch: true,
      confirm: i18n.t('bots:delivery.discard'),
      inspect,
      remove: async (_branch, shown) => {
        await deliveryAction(requestId, action, shownState(shown))
        sent = true
        return null
      },
    },
    inspected,
  )
  return sent
}
