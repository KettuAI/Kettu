// Shared building blocks for Marketplace item pages: hero, installed state pill, facts strip,
// "Try asking" prompts, card lists, "Before you install" rail, Publisher card, and workflow steps.

import { type ReactNode } from 'react'
import { ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
import { Icon } from '@renderer/components/affect/app-shell'
import { sessionLinkProps } from '@renderer/features/session/open-link'

export interface FactItem {
  label: string
  value: ReactNode
}

/** A link in a facts cell that opens in the browser as links elsewhere do, with a small arrow. */
export function FactLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a {...sessionLinkProps(href, null)} title={href}>
      <span>{children}</span>
      <Icon icon={ArrowUpRight01Icon} size={11} />
    </a>
  )
}
