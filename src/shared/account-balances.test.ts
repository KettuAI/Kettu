import { describe, expect, it } from 'vitest'
import {
  accountBalanceRead,
  accountBalances,
  readsOwnBalance,
  walletTotals,
} from './account-balances'
import type { AgentStatus, ProviderBalance } from './agent-host'

const account: AgentStatus['account'] = { kind: 'account', label: 'DeepSeek account', email: null }
const recharge: ProviderBalance = { label: 'Recharge balance', amount: 88.5, currency: 'CNY' }
const bonus: ProviderBalance = { label: 'Bonus balance', amount: 10, currency: 'CNY' }
const read = (
  balances: ProviderBalance[],
  over: Partial<NonNullable<AgentStatus['balance']>> = {},
): NonNullable<AgentStatus['balance']> => ({
  state: 'ready',
  limits: [],
  balances,
  observedAt: 100,
  error: null,
  ...over,
})

describe('accountBalances', () => {
  it("reads a harness's own balance when nothing is reported beside a plan (#10393)", () => {
    expect(accountBalances({ account, balance: read([recharge]) })).toEqual([recharge])
    expect(accountBalances({ account, balances: [], balance: read([recharge, bonus]) })).toEqual([
      recharge,
      bonus,
    ])
    const credits = { label: 'Balance', amount: 5, currency: 'credits' }
    expect(accountBalances({ account, balances: [credits], balance: read([recharge]) })).toEqual([
      credits,
    ])
    expect(accountBalances({ account, balance: null })).toEqual([])
    expect(accountBalances({ account })).toEqual([])
  })

  it('leaves out the balance of an account that is signed out', () => {
    const balance = read([recharge])
    for (const agent of [
      { account, balance, signIn: 'required' as const },
      { account: { kind: 'none' as const, label: '', email: null }, balance },
    ]) {
      expect(accountBalances(agent)).toEqual([])
      expect(accountBalanceRead(agent)).toBeNull()
      expect(readsOwnBalance(agent)).toBe(false)
    }
  })

  it('says a read failed, dated by the balance it kept', () => {
    const failed = { state: 'error' as const, error: 'Could not be read.' }
    expect(accountBalanceRead({ account, balance: read([recharge], failed) })).toEqual({
      error: 'Could not be read.',
      readAt: 100,
    })
    expect(accountBalanceRead({ account, balance: read([], failed) })).toEqual({
      error: 'Could not be read.',
      readAt: null,
    })
    expect(accountBalanceRead({ account, balance: read([recharge]) })).toEqual({
      error: null,
      readAt: 100,
    })
  })

  it('totals only a currency held in several wallets, never across currencies', () => {
    const usd = { label: 'Recharge balance', amount: 3, currency: 'USD' }
    expect(walletTotals([recharge])).toEqual([])
    expect(walletTotals([recharge, usd])).toEqual([])
    expect(walletTotals([recharge, usd, bonus])).toEqual([{ amount: 98.5, currency: 'CNY' }])
  })
})
