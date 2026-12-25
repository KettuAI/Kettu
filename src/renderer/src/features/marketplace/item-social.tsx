// What the parts of a work's page that are about people need to know of it: who made it, what is
// said about it, what each version changed, and what its maker was given.

import type { ReactNode } from 'react'
import type { MarketKnownIssue, MarketTipSum } from '@shared/market-people'
import type { MarketCardKind } from './item-parts'
import type { Maker } from './makers'

export interface TalkAbout {
  /** Its listing on the Kettu Marketplace; null for one of the MCP Registry or a GitHub skill. */
  listing: string | null
  name: string
  kind: MarketCardKind
  tile: ReactNode
  maker: Maker | null
  /** The version that is here, or the listed one. */
  version: string | null
  installed: boolean
  /** Published by this account. */
  mine: boolean
  /** Where it comes from, and where its maker may take feedback instead of here. */
  repository: string | null
  website?: string | null
  issues?: { open: number; known: MarketKnownIssue | null } | null
  tips?: MarketTipSum | null
}
