import { createContext } from 'react'
import type { BotGroupRow } from '@shared/bot-groups'

export interface BotGroupScope {
  rows: readonly BotGroupRow[]
  merged: boolean
}

/** The groups of the list a Bot's row is in, which its menu offers. */
export const BotGroupScopeContext = createContext<BotGroupScope>({ rows: [], merged: false })
