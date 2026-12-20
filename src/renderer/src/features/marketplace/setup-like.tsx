// "Set up <computer> like <computer>": puts what one computer has and another lacks on it in one go.
// What needs nothing from the person installs at once; a sign-in, a key or a plugin's permissions
// each get their own sheet on that computer, one after another.

import { useCallback, useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  ComputerPhoneSyncIcon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  defaultSetUpPicks,
  missingOn,
  type ComputerFacts,
  type ComputerThing,
} from '@shared/marketplace-computers'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Dialog } from '@renderer/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { currentLocale } from '@renderer/lib/i18n'
import { useComputerThings, type ThingRead } from './computer-things'
import { useRouteText, useWhyText } from './computer-text'
import { useChoosableAgents } from './hooks'
import { HostTile } from './host-tile'
import type { ThingInstaller } from './thing-install'
import { ThingTile } from './thing-parts'

/** The agent marks and the line beside them: who gets the item on the target computer. */
function AgentsNote({ label, max = 4 }: { label: string; max?: number }) {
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

type Pair = { from: string | null; to: string | null }

/** The line under a thing's name: what kind it is and what installing it asks of the person. */
function useThingSubtitle(): (thing: ComputerThing) => string {
  const { t } = useTranslation('marketplace')
  return useCallback(
    (thing) => {
      switch (thing.kind) {
        case 'plugins':
          return thing.ownToken
            ? t('computers.setup.sub.pluginToken')
            : t('computers.setup.sub.pluginConfirm')
        case 'mcp':
          if (thing.ask === 'sign-in') return t('computers.setup.sub.mcpSignIn')
          if (thing.ask === 'key') return t('computers.setup.sub.mcpKey')
          return t('kind.mcp')
        case 'skills':
          return t('kind.skill')
        case 'workflows':
          return t('kind.workflow')
      }
    },
    [t],
  )
}

/** A card that opens the list of computers to choose from, in the shape of a computer's card. */
function ComputerMenu({
  label,
  value,
  subtitle,
  computers,
  disabledWhy,
  onChange,
}: {
  label: string
  value: ComputerFacts
  subtitle: string
  computers: readonly ComputerFacts[]
  /** Words for why a computer cannot be chosen; absent when it can. */
  disabledWhy: (computer: ComputerFacts) => string | null
  onChange: (id: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const routeText = useRouteText()
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="mx-pcard"
            data-menu=""
            aria-label={label}
            aria-haspopup="listbox"
            aria-expanded={open}
          >
            <HostTile facts={value} />
            <span className="mx-pcard__text">
              <span className="mx-pcard__n">{value.name}</span>
              <span className="mx-pcard__s">{subtitle}</span>
            </span>
            <span className="mx-pcard__chev" aria-hidden="true">
              <Icon icon={ArrowDown01Icon} size={14} />
            </span>
          </button>
        }
      />
      <PopoverContent align="start" sideOffset={6} className="mx-pick" data-menu="">
        <div className="mx-pcards" data-cols="1" role="listbox" aria-label={label}>
          {computers.map((computer) => {
            const why = disabledWhy(computer)
            return (
              <button
                key={computer.id ?? 'local'}
                type="button"
                role="option"
                className="mx-pcard"
                aria-selected={computer.id === value.id}
                data-on={computer.id === value.id ? '' : undefined}
                data-dis={why ? '' : undefined}
                aria-disabled={why ? true : undefined}
                onClick={() => {
                  if (why) return
                  setOpen(false)
                  onChange(computer.id)
                }}
              >
                <HostTile facts={computer} />
                <span className="mx-pcard__text">
                  <span className="mx-pcard__n">{computer.name}</span>
                  <span className="mx-pcard__s">{why ?? routeText(computer)}</span>
                </span>
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function SetUpLikeBody({
  initial,
  installer,
  onClose,
}: {
  initial: Pair
  installer: ThingInstaller
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const { computers, reads, things } = useComputerThings()
  const whyText = useWhyText()
  const subtitleOf = useThingSubtitle()

  const [pair, setPair] = useState<Pair>(initial)
  const facts = (id: string | null) => computers.find((computer) => computer.id === id)
  const fromFacts = facts(pair.from)
  const toFacts = facts(pair.to)

  const missing = useMemo(
    () =>
      fromFacts && toFacts
        ? missingOn(things.get(fromFacts.id) ?? [], things.get(toFacts.id) ?? [], toFacts)
        : [],
    [fromFacts, toFacts, things],
  )
  const [picks, setPicks] = useState<ReadonlySet<string>>(() => new Set(defaultSetUpPicks(missing)))
  const chosen = useMemo(() => missing.filter((thing) => picks.has(thing.key)), [missing, picks])

  const change = (next: Pair) => {
    setPair(next)
    const from = facts(next.from)
    const to = facts(next.to)
    if (!from || !to) return
    setPicks(
      new Set(defaultSetUpPicks(missingOn(things.get(from.id) ?? [], things.get(to.id) ?? [], to))),
    )
  }
  const toggle = (key: string) =>
    setPicks((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  if (!fromFacts || !toFacts) return null
  const fromThings = things.get(fromFacts.id) ?? []
  const toKeys = new Set((things.get(toFacts.id) ?? []).map((thing) => thing.key))
  const sharedCount = fromThings.filter((thing) => toKeys.has(thing.key)).length

  const readOf = (key: string): ThingRead | null =>
    reads.get(fromFacts.id)?.find((read) => read.thing.key === key) ?? null

  const install = async () => {
    const targets = chosen
      .map((thing) => readOf(thing.key))
      .filter((read): read is ThingRead => read !== null)
    onClose()
    let done = 0
    let asks = 0
    let failed = 0
    await installer.runBatch(async () => {
      for (const read of targets) {
        const outcome = await installer.install(read, toFacts, { silentToast: true })
        if (outcome === 'done') done += 1
        else if (outcome === 'asks') asks += 1
        else failed += 1
      }
    })
    const parts = [
      done > 0 ? t('marketplace:computers.setup.toast.installed', { count: done }) : null,
      asks > 0 ? t('marketplace:computers.setup.toast.waiting', { count: asks }) : null,
      failed > 0 ? t('marketplace:computers.setup.toast.failed', { count: failed }) : null,
    ].filter((part): part is string => part !== null)
    const text =
      asks === 0 && failed === 0
        ? t('marketplace:computers.setup.toast.allDone', { computer: toFacts.name, count: done })
        : t('marketplace:computers.setup.toast.some', {
            computer: toFacts.name,
            what: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(parts),
          })
    toast(text, undefined, { tone: failed > 0 ? 'warning' : 'success' })
  }

  return (
    <>
      <header className="mx-sheet-head">
        <span className="mx-sheet-head__mark" aria-hidden="true">
          <Icon icon={ComputerPhoneSyncIcon} size={20} />
        </span>
        <div className="mx-sheet-head__text">
          <h2 className="mx-sheet-head__title">
            {t('marketplace:computers.setup.title', { to: toFacts.name, from: fromFacts.name })}
          </h2>
          <p className="mx-sheet-head__sub">
            {t('marketplace:computers.setup.subtitle', { to: toFacts.name })}
          </p>
        </div>
        <button
          type="button"
          className="mx-sheet-head__close"
          aria-label={t('common:actions.close')}
          onClick={onClose}
        >
          <Icon icon={Cancel01Icon} size={16} />
        </button>
      </header>

      <div className="mx-sheet-body">
        <div className="mx-setup-pair">
          <ComputerMenu
            label={t('marketplace:computers.setup.fromLabel')}
            value={fromFacts}
            subtitle={t('marketplace:computers.setup.has', { count: fromThings.length })}
            computers={computers.filter((computer) => computer.id !== toFacts.id)}
            disabledWhy={(computer) =>
              whyText(
                !computer.thisComputer && !computer.online
                  ? [{ kind: 'offline', lastOnlineAt: computer.lastOnlineAt }]
                  : [],
              )
            }
            onChange={(id) => change({ from: id, to: pair.to })}
          />
          <span className="mx-setup-pair__arrow" aria-hidden="true">
            <Icon icon={ArrowRight01Icon} size={14} />
          </span>
          <div
            className="mx-pcard"
            data-static=""
            aria-label={t('marketplace:computers.setup.toLabel')}
          >
            <HostTile facts={toFacts} showDot />
            <span className="mx-pcard__text">
              <span className="mx-pcard__n">{toFacts.name}</span>
              <span className="mx-pcard__s">
                {whyText(
                  !toFacts.thisComputer && !toFacts.online
                    ? [{ kind: 'offline', lastOnlineAt: toFacts.lastOnlineAt }]
                    : [],
                ) ?? t('marketplace:computers.setup.hasOfThem', { count: sharedCount })}
              </span>
            </span>
          </div>
        </div>

        <div className="mx-sheet-sec">
          <div className="mx-sheet-lbl">
            <span>{t('marketplace:computers.setup.missingOn', { to: toFacts.name })}</span>
            <span className="mx-lbl-end">
              <span>{t('marketplace:computers.picked', { count: chosen.length })}</span>
            </span>
          </div>
          {missing.length === 0 ? (
            <p className="mx-sheet-note">
              {t('marketplace:computers.setup.nothingMissing', {
                to: toFacts.name,
                from: fromFacts.name,
              })}
            </p>
          ) : (
            <div className="mx-pcards">
              {missing.map((thing) => {
                const on = picks.has(thing.key)
                return (
                  <button
                    key={thing.key}
                    type="button"
                    className="mx-pcard mx-icard"
                    role="checkbox"
                    aria-checked={on}
                    data-on={on ? '' : undefined}
                    onClick={() => toggle(thing.key)}
                  >
                    <ThingTile read={readOf(thing.key)} />
                    <span className="mx-pcard__text">
                      <span className="mx-pcard__n">{thing.name}</span>
                      <span className="mx-pcard__s">{subtitleOf(thing)}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <p className="mx-sheet-note">
          <Icon icon={InformationCircleIcon} size={14} />
          <span>{t('marketplace:computers.setup.neverCopied', { to: toFacts.name })}</span>
        </p>
      </div>

      <div className="mx-sheet-foot">
        <span className="mx-sheet-foot__note">
          <AgentsNote label={t('marketplace:computers.setup.sameAgents')} />
        </span>
        <div className="mx-sheet-foot__acts">
          <Button size="md" variant="secondary" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            size="md"
            variant="primary"
            disabled={chosen.length === 0 || !toFacts.online}
            onClick={() => void install()}
          >
            {t('marketplace:computers.setup.install', { count: chosen.length, to: toFacts.name })}
          </Button>
        </div>
      </div>
    </>
  )
}

/**
 * The "Set up like" sheet. `installer` belongs to the page that opened it, so the sheets a
 * sign-in or a key needs still come after this one has closed.
 */
export function SetUpLikeSheet({
  open,
  from,
  to,
  installer,
  onOpenChange,
}: {
  open: boolean
  from: string | null
  to: string | null
  installer: ThingInstaller
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="mx-sheet-dialog">
        {open && (
          <SetUpLikeBody
            initial={{ from, to }}
            installer={installer}
            onClose={() => onOpenChange(false)}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}
