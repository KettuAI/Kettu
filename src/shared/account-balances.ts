// The money an agent's account holds, wherever its harness reports it.

import type { AgentStatus, ProviderBalance } from './agent-host'

type BalanceOwner = Partial<Pick<AgentStatus, 'balances' | 'balance' | 'signIn' | 'account'>>

/** The balance a harness reads on its own (DeepSeek Harness); null once its account is signed out. */
function ownBalance(agent: BalanceOwner): NonNullable<AgentStatus['balance']> | null {
  if (agent.signIn === 'required' || agent.account?.kind === 'none') return null
  return agent.balance ?? null
}

/** An account's balances: the ones beside its plan when it has any, else its own balance's. */
export function accountBalances(agent: BalanceOwner): ProviderBalance[] {
  if (agent.balances && agent.balances.length > 0) return agent.balances
  return ownBalance(agent)?.balances ?? []
}

/** How the last read of an account's own balance went; null without one, or with others to show. */
export function accountBalanceRead(
  agent: BalanceOwner,
): { error: string | null; readAt: number | null } | null {
  if (agent.balances && agent.balances.length > 0) return null
  const own = ownBalance(agent)
  if (!own || own.state === 'unsupported') return null
  return {
    error: own.state === 'error' ? (own.error ?? '') : null,
    // A failed read that kept no balance is dated by the failure, not by a balance.
    readAt: own.balances.length > 0 ? own.observedAt : null,
  }
}

/** Whether a signed-in agent has a balance of its own to read, read already or not. */
export function readsOwnBalance(agent: BalanceOwner): boolean {
  return (
    agent.balance !== undefined && agent.signIn !== 'required' && agent.account?.kind !== 'none'
  )
}

/** The sum of each currency held in more than one wallet, such as topped-up and granted money. */
export function walletTotals(
  balances: readonly ProviderBalance[],
): { amount: number; currency: string }[] {
  const byCurrency = new Map<string, number[]>()
  for (const { amount, currency } of balances) {
    byCurrency.set(currency, [...(byCurrency.get(currency) ?? []), amount])
  }
  return [...byCurrency].flatMap(([currency, amounts]) =>
    amounts.length > 1
      ? [{ amount: amounts.reduce((sum, amount) => sum + amount, 0), currency }]
      : [],
  )
}
