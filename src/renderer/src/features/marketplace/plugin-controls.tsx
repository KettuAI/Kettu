// What the user decides about a plugin on its page: how many sessions it may start, how freely the
// sessions it starts or changes may work, and whether its rules may approve for them. Only the
// rows its permissions make count are shown.

import { useState } from 'react'
import { Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { NumberFieldSpec } from '@shared/number-field'
import {
  controlsOffered,
  PLUGIN_LIMIT_MAX,
  widestModesOffered,
  type PluginControls,
} from '@shared/plugin-controls'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { ControlError, SettingSelect, SettingSwitch } from '@renderer/features/settings/controls'
import { NumberField } from '@renderer/features/settings/number-field'
import { RowFrame, RowText } from '@renderer/features/settings/rows'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { Shelf } from './market-ui'
import { APPROVES_ROW } from './plugin-model'

const LIMIT_FIELDS = {
  sessionsAtOnce: {
    min: 1,
    max: PLUGIN_LIMIT_MAX,
    presets: [1, 2, 3, 5, 10],
    defaultValue: null,
    allowEmpty: true,
  },
  sessionsPerDay: {
    min: 1,
    max: PLUGIN_LIMIT_MAX,
    presets: [5, 10, 20, 50, 100],
    defaultValue: null,
    allowEmpty: true,
  },
} as const satisfies Record<string, NumberFieldSpec>

export function PluginControlsSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const { controls } = plugin
  const offered = controlsOffered(plugin.contents.script ? plugin.contents.permissions : [])
  // A host older than the controls gives none.
  if (!controls || !Object.values(offered).some(Boolean)) return null
  return (
    <Shelf title={t('plugin.controls.heading')}>
      <div className="ui-sg-card">
        {offered.limits && (
          <>
            <LimitRow plugin={plugin} limit="sessionsAtOnce" value={controls.sessionsAtOnce} />
            <LimitRow plugin={plugin} limit="sessionsPerDay" value={controls.sessionsPerDay} />
          </>
        )}
        {offered.widestMode && <WidestModeRow plugin={plugin} value={controls.widestMode} />}
        {offered.approves && <ApprovesRow plugin={plugin} value={controls.approves} />}
      </div>
    </Shelf>
  )
}

/** Sends one change to the host, which answers with the plugin as it is then. */
function useControl(plugin: InstalledKettuPlugin): {
  error: string | null
  set: (controls: Partial<PluginControls>) => void
} {
  const scope = useHostScope()
  const [error, setError] = useState<string | null>(null)
  const set = (controls: Partial<PluginControls>): void => {
    scope.request('plugins.setControls', { pluginId: plugin.id, controls }).then(
      (next) => {
        scope.useMarketplaceStore.getState().putPlugin(next)
        setError(null)
      },
      (reason: unknown) => setError(errorMessage(reason)),
    )
  }
  return { error, set }
}

function LimitRow({
  plugin,
  limit,
  value,
}: {
  plugin: InstalledKettuPlugin
  limit: keyof typeof LIMIT_FIELDS
  value: number | null
}) {
  const { t } = useTranslation('marketplace')
  const { error, set } = useControl(plugin)
  const name = t(`plugin.controls.${limit}.name`)
  return (
    <RowFrame
      id={`control-${limit}`}
      text={<RowText name={name} description={t(`plugin.controls.${limit}.description`)} />}
    >
      <ControlError error={error} />
      <NumberField
        label={name}
        value={value}
        spec={LIMIT_FIELDS[limit]}
        onChange={(next) => set({ [limit]: next })}
      />
    </RowFrame>
  )
}

function WidestModeRow({
  plugin,
  value,
}: {
  plugin: InstalledKettuPlugin
  value: PluginControls['widestMode']
}) {
  const { t } = useTranslation(['marketplace', 'session'])
  const { error, set } = useControl(plugin)
  const name = t('plugin.controls.widestMode.name')
  return (
    <RowFrame
      id="control-widestMode"
      text={<RowText name={name} description={t('plugin.controls.widestMode.description')} />}
    >
      <ControlError error={error} />
      <SettingSelect
        label={name}
        value={value}
        options={widestModesOffered(value).map((mode) => {
          const isFollow = mode === 'default' || mode === 'default-to-auto'
          const danger = mode === 'full-access'
          return {
            value: mode,
            label: isFollow
              ? t(`plugin.controls.widestMode.${mode}`)
              : t(`session:workflow.permission.modes.${mode}.name`),
            icon: (
              <Glyph
                icon={isFollow ? Link01Icon : MODE_GLYPH[modeLook(mode)]}
                size={14}
                className={danger ? undefined : 'text-icon'}
              />
            ),
            ...(mode === 'ask' || danger ? { divider: true } : {}),
            ...(danger ? { danger: true } : {}),
          }
        })}
        onChange={(widestMode) => set({ widestMode })}
      />
    </RowFrame>
  )
}

function ApprovesRow({ plugin, value }: { plugin: InstalledKettuPlugin; value: boolean }) {
  const { t } = useTranslation('marketplace')
  const { error, set } = useControl(plugin)
  const name = t('plugin.controls.approves.name')
  return (
    <RowFrame
      id={APPROVES_ROW}
      text={<RowText name={name} description={t('plugin.controls.approves.description')} />}
    >
      <ControlError error={error} />
      <SettingSwitch label={name} checked={value} onChange={(approves) => set({ approves })} />
    </RowFrame>
  )
}
