// "On your computers": a row for each computer on an item's page, saying whether it has the item,
// how it is doing there and what can be done about it from here.

import { useState, type ReactNode } from 'react'
import { MoreHorizontalIcon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isAttention,
  resolveComputerChoices,
  shapeRailRow,
  summarizePresence,
  type ComputerFacts,
  type ItemFacts,
  type RailRow,
} from '@shared/marketplace-computers'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { mediumAgo } from '@renderer/lib/format'
import { describeAttention } from './computer-attention'
import { failureId, useInstallFailures } from './computer-failures'
import { useComputerThings, type ThingRead } from './computer-things'
import { useWhyText } from './computer-text'
import { HostTile } from './computers'
import { useComputerUpdates } from './installed-updates'
import { useComputerFacts } from './multi-host'

interface ComputerRailProps {
  /** The page's thing, by the key it has on every computer. */
  itemKey: string
  facts: ItemFacts
  /** The key of the copy a computer holds, or null when it has none (a copy may differ in id). */
  installedKey: (hostId: string | null) => string | null
  isBusy: (hostId: string | null) => boolean
  /** Computers that cannot take it, with the words for why. */
  conflicts?: ReadonlyMap<string | null, string>
  onInstall: (hostId: string | null) => void
  onManage: (hostId: string | null) => void
}

export function ComputerRail({
  itemKey,
  facts,
  installedKey,
  isBusy,
  conflicts,
  onInstall,
  onManage,
}: ComputerRailProps) {
  const { t } = useTranslation(['marketplace', 'common'])
  const computers = useComputerFacts()
  const { reads, things } = useComputerThings()
  const failures = useInstallFailures((state) => state.failures)
  const { update } = useComputerUpdates(computers, things)
  const whyText = useWhyText()
  const [updating, setUpdating] = useState<string | null>(null)

  if (computers.length <= 1) return null

  const keys = new Map(computers.map((computer) => [computer.id, installedKey(computer.id)]))
  const installedOn = new Set(
    computers.filter((computer) => keys.get(computer.id) !== null).map((computer) => computer.id),
  )
  const choices = resolveComputerChoices(computers, facts, installedOn, conflicts)
  const presence = summarizePresence(computers, facts, installedOn)

  const readOn = (computer: ComputerFacts): ThingRead | null => {
    const key = keys.get(computer.id)
    return key ? (reads.get(computer.id)?.find((read) => read.thing.key === key) ?? null) : null
  }

  const rowFor = (computer: ComputerFacts): { row: RailRow; read: ThingRead | null } => {
    const read = readOn(computer)
    const choice = choices.find((candidate) => candidate.id === computer.id)!
    const failure = failures[failureId(computer.id, itemKey)]
    return {
      read,
      row: shapeRailRow(choice, computer, {
        installed: installedOn.has(computer.id),
        version: read?.thing.version ?? null,
        latest: read?.thing.latest ?? null,
        account: read?.thing.account ?? null,
        attention: read && isAttention(read.thing.state) ? read.thing.state : null,
        failure: failure ? { reason: failure.reason } : null,
        busy: isBusy(computer.id),
      }),
    }
  }

  const sub = (
    computer: ComputerFacts,
    row: RailRow,
  ): { text: ReactNode; end: ReactNode; dim: boolean } => {
    const version = (value: string | null) => (value ? ` · ${value}` : '')
    switch (row.kind) {
      case 'connecting':
        return { text: t('marketplace:computers.why.connecting'), end: null, dim: true }
      case 'busy':
        return { text: t('marketplace:row.installing'), end: null, dim: false }
      case 'ready':
        return {
          text: row.account ? (
            <>
              <span className="mx-good">
                {t('marketplace:computers.rail.signedInAs', { account: row.account })}
              </span>
              {version(row.version)}
            </>
          ) : (
            <>
              {t('marketplace:computers.rail.installed')}
              {version(row.version)}
            </>
          ),
          end: (
            <Dropdown
              align="end"
              items={[
                {
                  label: t('marketplace:computers.rail.openOn', { computer: computer.name }),
                  onSelect: () => onManage(computer.id),
                },
              ]}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="mx-iconbtn"
                  data-quiet=""
                  aria-label={t('marketplace:computers.rail.more', { computer: computer.name })}
                  aria-haspopup="menu"
                  aria-expanded={open}
                  onClick={toggle}
                >
                  <Icon icon={MoreHorizontalIcon} size={16} />
                </button>
              )}
            />
          ),
          dim: false,
        }
      case 'update':
        return {
          text: [row.version, t('marketplace:computers.rail.updateIsOut', { latest: row.latest })]
            .filter(Boolean)
            .join(' · '),
          end: (
            <Button
              size="sm"
              variant="primary"
              loading={updating === `${computer.id ?? ''}`}
              onClick={async () => {
                const read = readOn(computer)
                setUpdating(`${computer.id ?? ''}`)
                try {
                  if (!read || !(await update(read, computer.id))) onManage(computer.id)
                } finally {
                  setUpdating(null)
                }
              }}
            >
              {t('marketplace:computers.matrix.update')}
            </Button>
          ),
          dim: false,
        }
      case 'attention': {
        const read = readOn(computer)
        const attention = describeAttention(
          t,
          { why: row.state, notInstalled: false, reason: null },
          read,
          computer,
          undefined,
        )
        return {
          text: (
            <>
              <span className="mx-bad">{attention.marker}</span> · {attention.note}
            </>
          ),
          end: attention.action,
          dim: false,
        }
      }
      case 'failed': {
        const failure = failures[failureId(computer.id, itemKey)]
        return {
          text: (
            <>
              <span className="mx-bad">{t('marketplace:computers.needs.couldntInstall')}</span> ·{' '}
              {row.reason ?? t('marketplace:computers.needs.noReason')}
            </>
          ),
          end: failure && (
            <button
              type="button"
              className="mx-iconbtn"
              aria-label={t('marketplace:computers.rail.retry', { computer: computer.name })}
              title={t('marketplace:computers.rail.retry', { computer: computer.name })}
              onClick={failure.retry}
            >
              <Icon icon={RefreshIcon} size={15} />
            </button>
          ),
          dim: false,
        }
      }
      case 'offline': {
        const when = row.lastOnlineAt
          ? t('marketplace:computers.matrix.offlineAgo', { time: mediumAgo(row.lastOnlineAt) })
          : t('marketplace:computers.why.offline')
        return {
          text: `${when} · ${
            row.installed
              ? (row.version ?? t('marketplace:computers.rail.installedShort'))
              : t('marketplace:computers.rail.notInstalledShort')
          }`,
          end: null,
          dim: true,
        }
      }
      case 'cannot':
        return { text: whyText([row.why]), end: null, dim: true }
      case 'missing':
        return {
          text: t('marketplace:computers.rail.notInstalled'),
          end: (
            <Button size="sm" variant="secondary" onClick={() => onInstall(computer.id)}>
              {t('marketplace:row.install')}
            </Button>
          ),
          dim: false,
        }
    }
  }

  return (
    <section className="mx-side-group" aria-label={t('marketplace:computers.rail.heading')}>
      <h3>
        {t('marketplace:computers.rail.heading')}
        <span className="mx-side-count">
          {t('marketplace:computers.ofTotal', {
            installed: presence.installed,
            total: presence.total,
          })}
        </span>
      </h3>
      <div className="mx-onlist">
        {computers.map((computer) => {
          const { row } = rowFor(computer)
          const { text, end, dim } = sub(computer, row)
          return (
            <div key={computer.id ?? 'local'} className="mx-onrow" data-dis={dim ? '' : undefined}>
              <HostTile facts={computer} size="sm" />
              <span className="mx-pcard__text">
                <span className="mx-pcard__n">{computer.name}</span>
                <span className="mx-pcard__s">{text}</span>
              </span>
              <span className="mx-onrow__end">{end}</span>
            </div>
          )
        })}
      </div>
    </section>
  )
}
