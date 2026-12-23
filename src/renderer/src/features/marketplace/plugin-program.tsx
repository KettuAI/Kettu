// A plugin's own program on the plugin's page: what it does now, where it comes from, and a way to
// start it again once it stays down.

import { Alert02Icon, ComputerTerminal01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { NATIVE_PERMISSION, programName, type ProgramState } from '@shared/plugin-native'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { useHostScope } from '@renderer/stores/host-scope'
import { useBusy } from './hooks'
import { pluginBusy, startPluginProgram } from './plugin-actions'
import { Line, PermissionLine, ProgramLine } from './plugin-install'
import { permissionRows, programDown } from './plugin-model'
import { programRows } from './plugin-program-rows'
import './plugin-state.css'

const MARK = {
  running: 'ready',
  starting: 'needsSetup',
  stopped: 'off',
  down: 'error',
  failed: 'error',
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
    <div className="k-plug-banner" data-tone="danger" role="status">
      <Icon icon={Alert02Icon} size={16} />
      <span>
        <b>
          {t(program.state === 'down' ? 'plugin.program.downTitle' : 'plugin.program.failedTitle', {
            name,
          })}
        </b>
        {program.problem && <small data-selectable="">{program.problem}</small>}
      </span>
      <Button
        size="md"
        variant="primary"
        loading={busy}
        onClick={() => void startPluginProgram(scope, plugin)}
      >
        {t('plugin.program.startAgain')}
      </Button>
    </div>
  )
}

export function PluginProgramSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const native = plugin.contents.programs
  const { program } = plugin
  if (!native || !program) return null
  return (
    <section className="k-plug-sec">
      <h3>{t('plugin.program.heading')}</h3>
      <div className="k-mkt-list">
        {program.own && program.bar === null && (
          <Line
            icon={ComputerTerminal01Icon}
            title={programName(program.own)}
            tag={
              plugin.enabled && (
                <span className="k-plug-state" data-state={MARK[program.state]}>
                  {t(`plugin.program.state.${program.state}`)}
                </span>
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
      </div>
    </section>
  )
}
