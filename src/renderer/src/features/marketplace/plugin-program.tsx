// A plugin's own program on the plugin's page: what it does now, where it comes from, and a way to
// start it again once it stays down.

import { ComputerTerminal01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { NATIVE_PERMISSION, programName, type ProgramState } from '@shared/plugin-native'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { useHostScope } from '@renderer/stores/host-scope'
import { useBusy } from './hooks'
import { ItemAlert } from './item-frame'
import { MarketButton, MarketStatus } from './market-ui'
import { pluginBusy, startPluginProgram } from './plugin-actions'
import { Line, LinesShelf, PermissionLine, ProgramLine } from './plugin-lines'
import { permissionRows, programDown } from './plugin-model'
import { programRows } from './plugin-program-rows'

const MARK = {
  running: 'ok',
  starting: 'ok',
  stopped: 'off',
  down: 'warn',
  failed: 'warn',
} as const satisfies Record<ProgramState, string>

/** Says that the program stays down, and why. */
export function PluginProgramBanner({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const busy = useBusy(pluginBusy(plugin.id))
  const { program } = plugin
  if (!program || !programDown(plugin)) return null
  const name = program.own ? programName(program.own) : t('plugin.program.heading')
  return (
    <ItemAlert
      tone="amber"
      title={t(
        program.state === 'down' ? 'plugin.program.downTitle' : 'plugin.program.failedTitle',
        { name },
      )}
      line={program.problem}
    >
      <MarketButton
        deed="warn"
        look="main"
        busy={busy}
        onClick={() => void startPluginProgram(scope, plugin)}
      >
        {t('plugin.program.startAgain')}
      </MarketButton>
    </ItemAlert>
  )
}

export function PluginProgramSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const native = plugin.contents.programs
  const { program } = plugin
  if (!native || !program) return null
  return (
    <LinesShelf title={t('plugin.program.heading')}>
      {program.own && program.bar === null && (
        <Line
          icon={ComputerTerminal01Icon}
          title={programName(program.own)}
          tag={
            plugin.enabled && (
              <MarketStatus tone={MARK[program.state]}>
                {t(`plugin.program.state.${program.state}`)}
              </MarketStatus>
            )
          }
          note={t(native.start === 'auto' ? 'plugin.program.auto' : 'plugin.program.demand')}
        />
      )}
      {permissionRows([NATIVE_PERMISSION]).map((row) => (
        <PermissionLine key={row.permission} row={row} />
      ))}
      {programRows(t, {
        ...program,
        native,
        named: false,
        // A listing's builds were checked, and are not kept with what is installed.
        ...(plugin.source.kind === 'kettu' ? {} : { build: null }),
      }).map((row) => (
        <ProgramLine key={row.key} row={row} />
      ))}
    </LinesShelf>
  )
}
