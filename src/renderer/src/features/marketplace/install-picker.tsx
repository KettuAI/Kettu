// The picker under the Install button when the sidebar shows every computer: a card per computer,
// the ones that can take the item already picked, and one button, "Install on N". The state of
// which computers are picked is a hook of its own, so the install sheets that list computers share
// it.

import { useState } from 'react'
import { ArrowDown01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ComputerChoice, ComputerFacts, Presence } from '@shared/marketplace-computers'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { usePickedComputers } from './computer-picks'
import { ComputerCards } from './computers'
import { useChoosableAgents } from './hooks'

/** The agent marks and the line beside them: who gets the item on each computer. */
export function AgentsNote({ label, max = 4 }: { label: string; max?: number }) {
  const agents = useChoosableAgents()
  return (
    <span className="mx-pick__note">
      <span className="mx-who" aria-hidden="true">
        {agents.slice(0, max).map((agent) => (
          <span key={agent.id} className="mx-who__mark">
            <AgentMark agent={agent.id} size={14} dot={null} />
          </span>
        ))}
      </span>
      <span>{label}</span>
    </span>
  )
}

/** "Pick all online", the link beside the count of picked computers. */
export function PickedCount({
  picked,
  pickableCount,
  onPickAll,
}: {
  picked: number
  pickableCount: number
  onPickAll: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <span className="mx-lbl-end">
      <span>{t('computers.picked', { count: picked })}</span>
      {pickableCount > 1 && picked < pickableCount && (
        <button type="button" className="mx-lbl-link" onClick={onPickAll}>
          {t('computers.pickAllOnline')}
        </button>
      )}
    </span>
  )
}

/** The computers a sheet installs on: a card each, with how many are picked. */
export function SheetComputers({
  computers,
  choices,
  picked,
  pickableCount,
  onToggle,
  onPickAll,
}: {
  computers: readonly ComputerFacts[]
  choices: readonly ComputerChoice[]
  picked: ReadonlySet<string | null>
  pickableCount: number
  onToggle: (id: string | null) => void
  onPickAll: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mx-sheet-sec">
      <div className="mx-sheet-lbl">
        <span>{t('computers.sheet.installOn')}</span>
        <PickedCount picked={picked.size} pickableCount={pickableCount} onPickAll={onPickAll} />
      </div>
      <ComputerCards computers={computers} choices={choices} picked={picked} onToggle={onToggle} />
    </div>
  )
}

/** The popover's content: the heading with the count, the cards, and the one button. */
function InstallPickerBody({
  itemName,
  computers,
  choices,
  single,
  onInstall,
}: {
  itemName: string
  computers: readonly ComputerFacts[]
  choices: readonly ComputerChoice[]
  single: boolean
  onInstall: (ids: (string | null)[]) => void
}) {
  const { t } = useTranslation('marketplace')
  const { picked, toggle, pickAll, pickableCount } = usePickedComputers(choices, undefined, single)
  const ids = computers.map((computer) => computer.id).filter((id) => picked.has(id))
  return (
    <>
      <div className="mx-pick__h">
        <span>{t('computers.picker.heading', { name: itemName })}</span>
        <PickedCount picked={picked.size} pickableCount={pickableCount} onPickAll={pickAll} />
      </div>
      <ComputerCards computers={computers} choices={choices} picked={picked} onToggle={toggle} />
      <div className="mx-pick__f">
        <AgentsNote label={t('computers.picker.allAgents')} />
        <Button
          size="md"
          variant="primary"
          disabled={ids.length === 0}
          onClick={() => onInstall(ids)}
        >
          {ids.length === 0
            ? t('row.install')
            : t('computers.picker.installOn', { count: ids.length })}
        </Button>
      </div>
    </>
  )
}

/** "On 2 of 4 computers", or "On all 4 computers", in the pill beside an item's title. */
export function PresencePill({ presence }: { presence: Presence }) {
  const { t } = useTranslation('marketplace')
  return (
    <span className="mx-where-pill">
      <i aria-hidden="true" />
      <span>
        {presence.state === 'all'
          ? t('computers.onAllCount', { count: presence.total })
          : t('computers.onSome', { installed: presence.installed, total: presence.total })}
      </span>
    </span>
  )
}

/**
 * The control that opens the picker. A row's pill reads Install while no computer has the item
 * and "2 of 4" while some do; once every computer that can take it has it, it is a plain "On all".
 * A hero shows the same as a button, and, once some computer has the item, a pill beside it.
 */
export function InstallPicker({
  itemName,
  computers,
  choices,
  presence,
  size,
  heroPrimary,
  busy,
  single,
  onInstall,
  onOpen,
}: {
  itemName: string
  computers: readonly ComputerFacts[]
  choices: readonly ComputerChoice[]
  presence: Presence
  size: 'sm' | 'md'
  heroPrimary: boolean
  busy: boolean
  /** Only one computer can be picked, since the item is set up on one at a time. */
  single: boolean
  onInstall: (ids: (string | null)[]) => void
  /** Opens the item, for a row whose pill stands for "installed" and does nothing else. */
  onOpen?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const label = (action: string) => t('row.action', { action, name: itemName })

  if (presence.state === 'all') {
    if (size === 'md') return <PresencePill presence={presence} />
    return (
      <button
        type="button"
        className="mx-get"
        data-state="done"
        aria-label={label(t('computers.onAll'))}
        onClick={(event) => {
          event.stopPropagation()
          onOpen?.()
        }}
      >
        <Icon icon={Tick02Icon} size={13} />
        <span>{t('computers.onAll')}</span>
      </button>
    )
  }

  const chevron = <Icon icon={ArrowDown01Icon} size={14} />
  const trigger =
    size === 'md' ? (
      presence.state === 'none' ? (
        <Button
          size="md"
          variant={heroPrimary ? 'primary' : 'secondary'}
          loading={busy}
          iconRight={chevron}
          aria-label={label(t('row.install'))}
          aria-expanded={open}
        >
          {t('row.install')}
        </Button>
      ) : (
        <Button
          size="md"
          variant={heroPrimary ? 'primary' : 'secondary'}
          loading={busy}
          iconRight={chevron}
          aria-label={label(t('computers.installOnMore'))}
          aria-expanded={open}
        >
          {t('computers.installOnMore')}
        </Button>
      )
    ) : busy ? (
      <button type="button" className="mx-get" data-state="busy" disabled>
        <span className="mx-get__spin" aria-hidden="true" />
        <span>{t('row.installing')}</span>
      </button>
    ) : (
      <button
        type="button"
        className="mx-get"
        data-state={presence.state === 'some' ? 'part' : 'install'}
        data-open={open ? '' : undefined}
        aria-expanded={open}
        aria-label={label(
          presence.state === 'some' ? t('computers.installOnMore') : t('row.install'),
        )}
      >
        {presence.state === 'some' && <Icon icon={Tick02Icon} size={13} />}
        <span>
          {presence.state === 'some'
            ? t('computers.ofTotal', { installed: presence.installed, total: presence.total })
            : t('row.install')}
        </span>
        <span className="mx-get__chev" aria-hidden="true">
          <Icon icon={ArrowDown01Icon} size={13} />
        </span>
      </button>
    )

  return (
    <>
      {size === 'md' && presence.state === 'some' && <PresencePill presence={presence} />}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={trigger} />
        <PopoverContent
          align="end"
          sideOffset={6}
          className="mx-pick"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <InstallPickerBody
            itemName={itemName}
            computers={computers}
            choices={choices}
            single={single}
            onInstall={(ids) => {
              setOpen(false)
              onInstall(ids)
            }}
          />
        </PopoverContent>
      </Popover>
    </>
  )
}
