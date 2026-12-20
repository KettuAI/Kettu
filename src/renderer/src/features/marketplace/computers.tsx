// Building blocks for choosing and listing computers in the Marketplace: a computer's tile, the
// small card a computer is picked with, and the words for why a computer cannot be picked.

import type { ReactNode } from 'react'
import type { ComputerChoice, ComputerFacts } from '@shared/marketplace-computers'
import { platformFamily } from '@shared/platform'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { useRouteText, useWhyText } from './computer-text'

const OS_ATTR = { apple: 'apple', windows: 'windows', linux: 'linux', android: 'linux' } as const

/** A computer's system mark in a small tile, with a dot while another computer is online. */
export function HostTile({
  facts,
  size,
}: {
  facts: Pick<ComputerFacts, 'platform' | 'online' | 'thisComputer'>
  size?: 'sm' | 'xs'
}) {
  const family = platformFamily(facts.platform)
  return (
    <span
      className="mx-htile"
      data-os={family ? OS_ATTR[family] : undefined}
      data-size={size}
      aria-hidden="true"
    >
      <HostIcon platform={facts.platform} />
      {!facts.thisComputer && facts.online && <i />}
    </span>
  )
}

/** Where a computer stands in a sign-in that goes from one computer to the next. */
export type StepState = 'done' | 'now' | 'next' | 'skipped' | 'failed'

/**
 * One computer as a small card: click to pick it, and a greyed one says why it cannot be picked.
 * With a `step`, it is a plain card that shows how far a sign-in has come on that computer.
 */
export function ComputerCard({
  facts,
  picked,
  disabled = false,
  subtitle,
  step,
  onToggle,
}: {
  facts: ComputerFacts
  picked: boolean
  disabled?: boolean
  subtitle: ReactNode
  step?: StepState
  onToggle?: () => void
}) {
  const inner = (
    <>
      <HostTile facts={facts} />
      <span className="mx-pcard__text">
        <span className="mx-pcard__n">{facts.name}</span>
        <span className="mx-pcard__s">{subtitle}</span>
      </span>
    </>
  )
  if (step) {
    return (
      <div className="mx-pcard" data-step={step}>
        {inner}
      </div>
    )
  }
  return (
    <button
      type="button"
      className="mx-pcard"
      role="checkbox"
      aria-checked={picked}
      aria-disabled={disabled || undefined}
      data-on={picked && !disabled ? '' : undefined}
      data-dis={disabled ? '' : undefined}
      onClick={(event) => {
        event.stopPropagation()
        if (!disabled) onToggle?.()
      }}
    >
      {inner}
    </button>
  )
}

/** The computers a thing could go to, as cards; the ones that cannot take it are greyed. */
export function ComputerCards({
  computers,
  choices,
  picked,
  onToggle,
}: {
  computers: readonly ComputerFacts[]
  choices: readonly ComputerChoice[]
  picked: ReadonlySet<string | null>
  onToggle: (id: string | null) => void
}) {
  const whyText = useWhyText()
  const routeText = useRouteText()
  const choiceOf = new Map(choices.map((choice) => [choice.id, choice]))
  return (
    <div className="mx-pcards">
      {computers.map((facts) => {
        const why = choiceOf.get(facts.id)?.why ?? []
        return (
          <ComputerCard
            key={facts.id ?? 'local'}
            facts={facts}
            picked={picked.has(facts.id)}
            disabled={why.length > 0}
            subtitle={whyText(why) ?? routeText(facts)}
            onToggle={() => onToggle(facts.id)}
          />
        )
      })}
    </div>
  )
}
