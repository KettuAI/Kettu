// What an installed plugin's script printed of late, on its page: a quiet line while all is well,
// opened by itself once it was stopped.

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  Copy01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InstalledKettuPlugin, PluginLogEntry, PluginState } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { currentLocale } from '@renderer/lib/i18n'
import { MarketButton, Shelf } from './market-ui'
import { pluginTitle } from './plugin-model'
import type { PluginLogsHandle } from './plugin-logs'

type DiagnosticFilter = 'all' | 'warn' | 'error'

function formatLogTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function logLevelTag(level: PluginLogEntry['level']): string {
  switch (level) {
    case 'error':
      return 'ERR'
    case 'warn':
      return 'WARN'
    case 'debug':
      return 'DBG'
    default:
      return 'INFO'
  }
}

/** Collapsible runtime logs & diagnostics section: quiet single line when healthy, auto-open on crash. */
export function PluginDiagnosticsSection({
  plugin,
  state,
  logsHandle,
}: {
  plugin: InstalledKettuPlugin
  state: PluginState
  logsHandle: PluginLogsHandle
}) {
  const { t } = useTranslation('marketplace')
  const crashed = state === 'error'
  const [open, setOpen] = useState(crashed)
  const [filter, setFilter] = useState<DiagnosticFilter>('all')
  const prevPluginId = useRef(plugin.id)
  const prevCrashed = useRef(crashed)

  useEffect(() => {
    if (prevPluginId.current !== plugin.id) {
      prevPluginId.current = plugin.id
      prevCrashed.current = crashed
      setOpen(crashed)
      setFilter('all')
      return
    }
    if (crashed && !prevCrashed.current) {
      setOpen(true)
    }
    prevCrashed.current = crashed
  }, [plugin.id, crashed])

  const { logs, limit, loading, clearing, refresh, clear } = logsHandle
  const errorCount = useMemo(() => logs.filter((entry) => entry.level === 'error').length, [logs])
  const filtered = useMemo(() => {
    if (filter === 'all') return logs
    return logs.filter((entry) => entry.level === filter)
  }, [logs, filter])

  if (!plugin.contents.script) return null

  const toggleOpen = () => {
    const next = !open
    setOpen(next)
    if (next) refresh()
  }

  const copyDiagnostics = async () => {
    const title = pluginTitle(plugin.contents, currentLocale())
    const header = [
      `Plugin: ${title} (${plugin.id})`,
      ...(plugin.contents.version ? [`Version: ${plugin.contents.version}`] : []),
      `State: ${state} (enabled=${plugin.enabled}, scriptState=${plugin.scriptState ?? 'none'})`,
      `Logs (${logs.length}/${limit}):`,
    ]
    const lines = logs.map(
      (entry) => `[${formatLogTime(entry.at)}] ${logLevelTag(entry.level)} ${entry.text}`,
    )
    await copyOrTell([...header, ...lines].join('\n'), () =>
      toast(t('plugin.diagnostics.copied'), undefined, { tone: 'success' }),
    )
  }

  return (
    <Shelf title={t('plugin.diagnostics.heading')}>
      <div className="k-plug-diag">
        <button
          type="button"
          className="k-plug-diag__head"
          aria-expanded={open}
          onClick={toggleOpen}
        >
          <span className="k-plug-diag__title">
            <span className="k-plug-diag__caret">
              <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={14} />
            </span>
            <span>{t('plugin.diagnostics.recentOutput')}</span>
            <span className="k-plug-diag__tag">
              {t('plugin.diagnostics.entryCount', { count: logs.length })}
            </span>
            {errorCount > 0 && (
              <span className="k-plug-diag__tag" data-tone="danger">
                {t('plugin.diagnostics.errorCount', { count: errorCount })}
              </span>
            )}
          </span>
          <span className="k-plug-diag__hint">{t('plugin.diagnostics.hint', { limit })}</span>
        </button>

        {open && (
          <div className="k-plug-diag__body">
            <div className="k-plug-diag__toolbar">
              <SegmentedControl
                variant="tray"
                size="sm"
                className="ui-segc--row"
                aria-label={t('plugin.diagnostics.filterLabel')}
                value={filter}
                onChange={setFilter}
                options={(['all', 'warn', 'error'] as const).map((level) => ({
                  value: level,
                  label: t(`plugin.diagnostics.filter.${level}`),
                }))}
              />
              <div className="k-plug-diag__actions">
                <MarketButton
                  look="quiet"
                  aria-label={t('plugin.diagnostics.refresh')}
                  disabled={loading}
                  onClick={refresh}
                >
                  <Icon icon={ArrowReloadHorizontalIcon} size={13} />
                </MarketButton>
                <MarketButton look="quiet" onClick={() => void copyDiagnostics()}>
                  <Icon icon={Copy01Icon} size={13} />
                  {t('plugin.diagnostics.copy')}
                </MarketButton>
                <MarketButton
                  look="quiet"
                  disabled={clearing || logs.length === 0}
                  onClick={() => void clear()}
                >
                  {t('plugin.diagnostics.clear')}
                </MarketButton>
              </div>
            </div>

            <div className="k-plug-diag__box" role="log" aria-live="polite">
              {filtered.length === 0 ? (
                <p className="k-plug-diag__empty">
                  {loading && logs.length === 0
                    ? t('plugin.diagnostics.loading')
                    : logs.length === 0
                      ? t('plugin.diagnostics.empty')
                      : t('plugin.diagnostics.emptyFilter')}
                </p>
              ) : (
                filtered.map((entry) => (
                  <div key={entry.id} className="k-plug-diag__line">
                    <span className="k-plug-diag__ts">{formatLogTime(entry.at)}</span>
                    <span className="k-plug-diag__lvl" data-level={entry.level}>
                      {logLevelTag(entry.level)}
                    </span>
                    <span className="k-plug-diag__msg" data-selectable="">
                      {entry.text}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </Shelf>
  )
}
