// Settings > Harnesses > DeepSeek Harness: read-only profile, native plugin, and load diagnostic
// visibility. Loaded lazily when the DeepSeek Harness page mounts so startup stays untouched.

import { useEffect, useState } from 'react'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  AgentStatus,
  DshOtherProfilePlugin,
  DshPluginStatus,
  DshPluginWarning,
  DshProfilePlugin,
} from '@shared/agent-host'
import { useRefresh } from '@renderer/components/refresh'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { IconAction, Pill, Skel } from './controls'
import { GroupLabel, RowFrame, RowGroup, RowText } from './rows'

const STATUS_KEY: Readonly<Record<DshPluginStatus, 'enabled' | 'disabled' | 'installed'>> = {
  enabled: 'enabled',
  disabled: 'disabled',
  installed: 'installed',
}

function PluginTitle({
  name,
  title,
  version,
}: {
  name: string
  title: string | null
  version: string | null
}) {
  const showPkg = title !== null && title !== name
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className={showPkg ? 'k-name' : 'k-mono k-break'} data-selectable="">
        {title ?? name}
      </span>
      {showPkg && (
        <span className="k-mono k-muted k-break" data-selectable="">
          {name}
        </span>
      )}
      {version && <span className="k-mono k-muted">{version}</span>}
    </span>
  )
}

function formatPluginDescription(
  description: string | null,
  clientUiNote: string | null,
): string | undefined {
  if (description && clientUiNote) {
    return `${description.trim().replace(/[.。]+$/, '')} · ${clientUiNote}`
  }
  return description ?? clientUiNote ?? undefined
}

function ActivePluginRow({ plugin }: { plugin: DshProfilePlugin }) {
  const { t } = useTranslation('settings')
  const description = formatPluginDescription(
    plugin.description,
    plugin.hasClientUi ? t('harnesses.deepseek.clientUiInline') : null,
  )
  return (
    <RowFrame
      text={
        <RowText
          name={<PluginTitle name={plugin.name} title={plugin.title} version={plugin.version} />}
          description={description}
        />
      }
    >
      <Pill tone={plugin.status === 'enabled' ? 'success' : 'neutral'}>
        {t(`harnesses.deepseek.status.${STATUS_KEY[plugin.status]}`)}
      </Pill>
    </RowFrame>
  )
}

function OtherProfilePluginRow({ plugin }: { plugin: DshOtherProfilePlugin }) {
  const { t } = useTranslation('settings')
  const description = formatPluginDescription(
    plugin.description,
    plugin.hasClientUi ? t('harnesses.deepseek.clientUiInline') : null,
  )
  return (
    <RowFrame
      text={
        <RowText
          name={<PluginTitle name={plugin.name} title={plugin.title} version={plugin.version} />}
          description={description}
        />
      }
    >
      <span className="k-end k-wrap">
        {plugin.profiles.map((profile) => (
          <Pill key={profile} tone="neutral">
            <span className="k-mono">{profile}</span>
          </Pill>
        ))}
      </span>
    </RowFrame>
  )
}

function WarningRow({ warning }: { warning: DshPluginWarning }) {
  const { t } = useTranslation('settings')
  const isDanger = warning.kind === 'failed' || warning.kind === 'incompatible'
  return (
    <RowFrame
      text={
        <RowText
          name={
            warning.plugin ? (
              <span className="k-mono k-break" data-selectable="">
                {warning.plugin}
              </span>
            ) : (
              t('harnesses.deepseek.warningGeneric')
            )
          }
          description={
            <span className="k-break" data-selectable="">
              {warning.message}
            </span>
          }
        />
      }
    >
      {isDanger ? (
        <span className="ui-ss-badge" data-tone="danger">
          {t(`harnesses.deepseek.warningKind.${warning.kind}`)}
        </span>
      ) : (
        <Pill tone="attention">{t(`harnesses.deepseek.warningKind.${warning.kind}`)}</Pill>
      )}
    </RowFrame>
  )
}

/**
 * Read-only profile, plugin, and load diagnostic sections on Settings > Harnesses > DeepSeek Harness.
 */
export function DshHarnessSection({ status }: { status: AgentStatus }) {
  const { useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const details = useAgentsStore((s) => s.details[status.id])
  const dsh = details?.dsh
  const taskState = status.task?.state ?? null
  const readKey = `${status.id}:${status.state}:${status.version ?? ''}:${taskState ?? ''}`
  const [doneKey, setDoneKey] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null)
  const refresh = useRefresh()

  useEffect(() => {
    let active = true
    useAgentsStore
      .getState()
      .loadDetails(status.id)
      .then(() => {
        if (active) setErrorState(null)
      })
      .catch((e: unknown) => {
        if (active) setErrorState({ key: readKey, message: errorMessage(e) })
      })
      .finally(() => {
        if (active) setDoneKey(readKey)
      })
    return () => {
      active = false
    }
  }, [readKey, status.id, useAgentsStore])

  const loading = dsh === undefined && doneKey !== readKey
  const error = errorState?.key === readKey ? errorState.message : null

  const handleRefresh = (): void => {
    setErrorState(null)
    void refresh
      .run(() => useAgentsStore.getState().loadDetails(status.id))
      .catch((e: unknown) => setErrorState({ key: readKey, message: errorMessage(e) }))
  }

  return (
    <>
      <section className="k-group" aria-label={t('harnesses.deepseek.group')}>
        <GroupLabel
          group={{
            id: 'dsh-plugins',
            label: t('harnesses.deepseek.group'),
            actions: (
              <IconAction
                label={t('harnesses.deepseek.refresh')}
                icon={RefreshIcon}
                busy={refresh.phase === 'turning'}
                onClick={handleRefresh}
              />
            ),
          }}
        />
        {error && (
          <p className="ui-sg-hint k-error" data-wrap="">
            {error}
          </p>
        )}
        <RowGroup>
          {loading && !dsh ? (
            <>
              <RowFrame
                text={<RowText name={<Skel width={120} />} description={<Skel width={240} />} />}
              >
                <Skel width={72} />
              </RowFrame>
              <RowFrame text={<RowText name={<Skel width={180} />} />}>
                <Skel width={56} />
              </RowFrame>
            </>
          ) : dsh ? (
            <>
              <RowFrame
                text={
                  <RowText
                    name={t('harnesses.deepseek.profileName')}
                    description={
                      dsh.supportsPresets
                        ? dsh.profileExists
                          ? t('harnesses.deepseek.profilePresetHint')
                          : t('harnesses.deepseek.profilePresetUninitialized')
                        : dsh.profileExists
                          ? t('harnesses.deepseek.profileLegacyHint')
                          : t('harnesses.deepseek.profileLegacyUninitialized')
                    }
                  />
                }
              >
                <Pill tone={dsh.supportsPresets ? 'primary' : 'neutral'}>
                  <span className="k-mono">{dsh.profile}</span>
                </Pill>
              </RowFrame>
              {dsh.activePlugins.length > 0 ? (
                dsh.activePlugins.map((plugin) => (
                  <ActivePluginRow key={plugin.name} plugin={plugin} />
                ))
              ) : (
                <RowFrame
                  text={
                    <RowText
                      name={t('harnesses.deepseek.emptyActiveTitle')}
                      description={t('harnesses.deepseek.emptyActiveBody', {
                        profile: dsh.profile,
                      })}
                    />
                  }
                />
              )}
            </>
          ) : (
            <RowFrame
              text={
                <RowText
                  name={t('harnesses.deepseek.unavailableTitle')}
                  description={t('harnesses.deepseek.unavailableBody')}
                />
              }
            />
          )}
        </RowGroup>
        <p className="ui-sg-hint">{t('harnesses.deepseek.nativeUiNote')}</p>
      </section>

      {dsh && dsh.otherProfilePlugins.length > 0 && (
        <section className="k-group" aria-label={t('harnesses.deepseek.otherProfilesGroup')}>
          <GroupLabel
            group={{
              id: 'dsh-other-profiles',
              label: t('harnesses.deepseek.otherProfilesGroup'),
            }}
          />
          <RowGroup>
            {dsh.otherProfilePlugins.map((plugin) => (
              <OtherProfilePluginRow key={plugin.name} plugin={plugin} />
            ))}
          </RowGroup>
          <p className="ui-sg-hint">
            {t('harnesses.deepseek.otherProfilesHint', { profile: dsh.profile })}
          </p>
        </section>
      )}

      {dsh && dsh.warnings.length > 0 && (
        <section className="k-group" aria-label={t('harnesses.deepseek.warningsGroup')}>
          <GroupLabel
            group={{
              id: 'dsh-plugin-warnings',
              label: t('harnesses.deepseek.warningsGroup'),
            }}
          />
          <RowGroup>
            {dsh.warnings.map((warning, index) => (
              <WarningRow
                key={`${warning.kind}:${warning.plugin ?? 'none'}:${index}`}
                warning={warning}
              />
            ))}
          </RowGroup>
        </section>
      )}
    </>
  )
}
