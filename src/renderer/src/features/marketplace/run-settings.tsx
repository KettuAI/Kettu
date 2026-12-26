// How Kettu runs a kept server: where a command's process is shared, or that each agent runs it
// itself; how long an unused process lives; how long the server has to start. A remote server only
// has the last.

import { useState } from 'react'
import { Clock01Icon, Timer01Icon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { MCP_RUN_MODES, runOf, type MarketServer, type McpRun } from '@shared/marketplace'
import { useHostScope } from '@renderer/stores/host-scope'
import { setServerRun } from './actions'
import { MarketChoice, MarketPick, Shelf, Tray, TrayChoice, TrayLine } from './market-ui'

const IDLE_MINUTES = [5, 10, 30, 60, 240] as const
const START_SECONDS = [15, 30, 60, 120, 300] as const

/** The choices with the one in effect among them, so a value set elsewhere still shows. */
function withCurrent(choices: readonly number[], current: number): number[] {
  return [...new Set([...choices, current])].sort((a, b) => a - b)
}

export function RunSettings({ server }: { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const run = runOf(server)
  const command = server.spec.type === 'stdio'
  const [saving, setSaving] = useState(false)
  const change = (next: McpRun) => {
    setSaving(true)
    // A failed change says so in a toast of its own.
    void setServerRun(scope, server.id, next).finally(() => setSaving(false))
  }
  const byAgent = run.mode === 'agent'
  const minutes = (value: number) =>
    value >= 60 ? t('run.hours', { count: value / 60 }) : t('run.minutes', { count: value })
  const seconds = (value: number) =>
    value >= 60 ? t('run.minutes', { count: value / 60 }) : t('run.seconds', { count: value })
  return (
    <Shelf title={t('run.title')}>
      {command && (
        <div role="radiogroup" aria-label={t('run.mode')}>
          <Tray>
            {MCP_RUN_MODES.map((mode) => (
              <TrayChoice
                key={mode}
                on={run.mode === mode}
                disabled={saving}
                title={t(`run.modes.${mode}.title`)}
                line={t(`run.modes.${mode}.line`)}
                onSelect={() => change({ ...server.run, mode })}
              />
            ))}
          </Tray>
        </div>
      )}
      <Tray className="mkt-lines--next">
        {command && (
          <TimeLine
            icon={Timer01Icon}
            label={t('run.idle')}
            value={run.idleMinutes}
            choices={withCurrent(IDLE_MINUTES, run.idleMinutes)}
            format={minutes}
            disabled={saving || byAgent}
            onChange={(idleMinutes) => change({ ...server.run, idleMinutes })}
          />
        )}
        <TimeLine
          icon={Clock01Icon}
          label={t('run.start')}
          value={run.startSeconds}
          choices={withCurrent(START_SECONDS, run.startSeconds)}
          format={seconds}
          disabled={saving || byAgent}
          onChange={(startSeconds) => change({ ...server.run, startSeconds })}
        />
      </Tray>
    </Shelf>
  )
}

function TimeLine({
  icon,
  label,
  value,
  choices,
  format,
  disabled,
  onChange,
}: {
  icon: IconSvgElement
  label: string
  value: number
  choices: readonly number[]
  format: (value: number) => string
  disabled: boolean
  onChange: (value: number) => void
}) {
  return (
    <TrayLine icon={icon} title={label}>
      <MarketPick
        label={format(value)}
        menuLabel={label}
        className={disabled ? 'pointer-events-none opacity-60' : undefined}
      >
        {(close) =>
          choices.map((choice) => (
            <MarketChoice
              key={choice}
              on={choice === value}
              label={format(choice)}
              onSelect={() => {
                close()
                if (choice !== value) onChange(choice)
              }}
            />
          ))
        }
      </MarketPick>
    </TrayLine>
  )
}
