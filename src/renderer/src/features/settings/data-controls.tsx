// The controls of logs, reports and Kettu's own folders.

import { useEffect, useState, type ReactNode } from 'react'
import { Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { isWeb } from '@renderer/lib/platform'
import { useAppInfo } from '@renderer/lib/use-app-info'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHost } from '@renderer/stores/hosts'
import { homeStart } from '@renderer/web/host-path'
import { askHostPath } from '@renderer/web/host-path-request'
import { openReport } from '@renderer/stores/report'
import {
  ControlError,
  CopyAction,
  MiddlePath,
  RevealButton,
  SetButton,
  SettingSwitch,
  Skel,
} from './controls'
import { RowLine } from './rows'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

/** Opens the report dialog for the host the sections show. */
export function ReportProblem() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  return (
    <SetButton onClick={() => void openReport({ hostId })}>{t('advanced.report.open')}</SetButton>
  )
}

/** Restarts this desktop copy of Kettu through the main quit/restart flow. */
export function RestartApp() {
  const { t } = useTranslation('settings')
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <ControlError error={error} />
      <SetButton
        onClick={() => {
          setError(null)
          void window.kettu.app.restart().catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {t('advanced.restart.button')}
      </SetButton>
    </>
  )
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** Starts or stops recording steps to reproduce on the shown host. */
export function RecordSteps() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const recording = scope.useDiagnosticsStore((s) => s.status?.recording ?? null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!recording) return
    const timer = setBeatInterval(() => setNow(Date.now()), 1000)
    return () => clearBeat(timer)
  }, [recording])
  const toggle = () => {
    setError(null)
    setBusy(true)
    if (recording) {
      scope.api.diagnostics
        .stopRecording()
        .then(
          (result) => {
            if (scope.hostId !== null && result.span) {
              void openReport({
                hostId: scope.hostId,
                origin: 'recording',
                range: { kind: 'span', ...result.span },
                extras: ['verbose'],
              })
            }
          },
          (e: unknown) => setError(errorMessage(e)),
        )
        .finally(() => setBusy(false))
      return
    }
    setNow(Date.now())
    scope.api.diagnostics
      .startRecording()
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <ControlError error={error} />
      {recording && (
        <span className="k-value k-num">{formatElapsed(now - recording.startedAt)}</span>
      )}
      <SetButton loading={busy} onClick={toggle}>
        {t(recording ? 'advanced.record.stop' : 'advanced.record.start')}
      </SetButton>
    </>
  )
}

/**
 * Starts or stops independent local performance recording (no restart, no debug ports, no prompts
 * or code, never uploaded automatically) on the shown host.
 */
export function RecordPerformance() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const stepsRecording = scope.useDiagnosticsStore((s) => s.status?.recording ?? null)
  const perfRecording = scope.useDiagnosticsStore((s) => s.status?.perfRecording ?? null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!perfRecording) return
    const timer = setBeatInterval(() => setNow(Date.now()), 1000)
    return () => clearBeat(timer)
  }, [perfRecording])
  const toggle = () => {
    setError(null)
    setBusy(true)
    if (perfRecording) {
      scope.api.diagnostics
        .stopPerfRecording()
        .then(
          (result) => {
            if (scope.hostId !== null && result.span) {
              void openReport({
                hostId: scope.hostId,
                origin: 'perf',
                range: { kind: 'span', ...result.span },
                extras: [],
              })
            }
          },
          (e: unknown) => setError(errorMessage(e)),
        )
        .finally(() => setBusy(false))
      return
    }
    setNow(Date.now())
    scope.api.diagnostics
      .startPerfRecording()
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <ControlError error={error} />
      {stepsRecording ? (
        <span className="k-value">{t('advanced.perfRecord.includedInSteps')}</span>
      ) : (
        perfRecording && (
          <span className="k-value k-num">{formatElapsed(now - perfRecording.startedAt)}</span>
        )
      )}
      <SetButton
        loading={busy}
        disabled={Boolean(stepsRecording)}
        onClick={toggle}
        data-perf-record-button=""
      >
        {t(perfRecording ? 'advanced.perfRecord.stop' : 'advanced.perfRecord.start')}
      </SetButton>
    </>
  )
}

const HOUR_MS = 60 * 60 * 1000

const DAY_MS = 24 * HOUR_MS

export function LogsFolderActions() {
  const { t } = useTranslation('settings')
  const path = useAppInfo()?.logsPath
  if (!path) return null
  return (
    <>
      <RevealButton path={path} />
      <CopyButton text={path} label={t('advanced.dataFolder.copy')} />
    </>
  )
}

/** Copies `text` from a labelled row button; its icon turns into a check for a moment. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <SetButton
      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
      onClick={() => {
        void copyOrTell(text, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {label}
    </SetButton>
  )
}

export function DetailedRecords({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const diagnostics = scope.useDiagnosticsStore((s) => s.status)
  const until = useSettings().diagnostics.verboseUntil
  const [apply, error] = useApply()
  const [now, setNow] = useState(() => Date.now())
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const on = until !== null && until > now
  const canClearVerbose = diagnostics?.canClearVerbose ?? (!isWeb && scope.hostId === null)
  useEffect(() => {
    if (!on) return
    const timer = setBeatInterval(() => setNow(Date.now()), 60_000)
    return () => clearBeat(timer)
  }, [on])
  const remove = () => {
    setDeleteError(null)
    scope.api.diagnostics.clearVerbose().then(
      () => toast(t('advanced.detailedRecords.deleted')),
      (e: unknown) => setDeleteError(errorMessage(e)),
    )
  }
  return (
    <>
      <ControlError error={error ?? deleteError} />
      {on ? (
        <span className="k-value k-num">
          {t('advanced.detailedRecords.left', { count: Math.ceil((until - now) / HOUR_MS) })}
        </span>
      ) : (
        canClearVerbose && (
          <SetButton variant="ghost" onClick={remove}>
            {t('advanced.detailedRecords.delete')}
          </SetButton>
        )
      )}
      <SettingSwitch
        label={label}
        checked={on}
        onChange={(value) => {
          const at = Date.now()
          setNow(at)
          apply({ diagnostics: { verboseUntil: value ? at + DAY_MS : null } })
        }}
      />
    </>
  )
}

/**
 * 无项目（Scratch）会话默认根目录设置：支持本机原生目录选择、远程路径弹窗及一键恢复默认，
 * 仅影响后续新建的无项目会话，校验失败时在行下展示完整报错信息。
 */
export function ScratchRootLocation({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore: useScopedSettings } = useHostScope()
  const other = useOtherHost(hostId)
  const targetPlatform = useHostPlatform()
  const root = useSettings().general.scratchRoot
  const userDataPath = useAppInfo()?.userDataPath
  const [apply, error] = useApply()
  const [pickError, setPickError] = useState<string | null>(null)
  const defaultHint = userDataPath
    ? `${userDataPath}${targetPlatform === 'win32' ? '\\' : '/'}scratch`
    : undefined

  const choose = async () => {
    setPickError(null)
    try {
      if (hostId === null && !isWeb) {
        const chosen = await window.kettu.dialogs.chooseScratchRoot(root ?? null)
        if (chosen) apply({ general: { scratchRoot: chosen } })
      } else {
        await askHostPath({
          purpose: 'scratchRoot',
          initial: root ?? homeStart(targetPlatform),
          ...(hostId === null
            ? {}
            : { on: { hostId, name: other?.name ?? '', platform: targetPlatform } }),
          commit: async (chosen) => {
            await useScopedSettings.getState().update({ general: { scratchRoot: chosen } })
          },
        })
      }
    } catch (e) {
      setPickError(errorMessage(e))
    }
  }

  const reset = () => {
    setPickError(null)
    apply({ general: { scratchRoot: null, scratchSessionSubdirs: true } })
  }

  const shownError = error ?? pickError

  return (
    <>
      <RowLine text={text}>
        {root ? (
          <MiddlePath path={root} className="k-value k-mono" />
        ) : (
          <span title={defaultHint} className="k-value">
            {t('advanced.scratchRoot.default')}
          </span>
        )}
        <SetButton onClick={() => void choose()}>{t('advanced.scratchRoot.choose')}</SetButton>
        {root && (
          <SetButton variant="ghost" onClick={reset}>
            {t('advanced.scratchRoot.reset')}
          </SetButton>
        )}
      </RowLine>
      {shownError && (
        <p role="alert" className="k-row-note k-error" data-wrap="">
          {shownError}
        </p>
      )}
    </>
  )
}

/**
 * Toggle for whether new no-project sessions under a custom scratch root create isolated
 * `scratch-*` subfolders or share the selected folder directly.
 */
export function ScratchSessionSubdirs({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const enabled = useSettings().general.scratchSessionSubdirs
  const [apply, error] = useApply()

  return (
    <>
      <RowLine text={text}>
        <SettingSwitch
          label={t('advanced.scratchSessionSubdirs.name')}
          checked={enabled}
          onChange={(value) => apply({ general: { scratchSessionSubdirs: value } })}
        />
      </RowLine>
      {!enabled && (
        <p role="note" className="k-row-note" data-wrap="">
          {t('advanced.scratchSessionSubdirs.directWarning')}
        </p>
      )}
      {error && (
        <p role="alert" className="k-row-note k-error" data-wrap="">
          {error}
        </p>
      )}
    </>
  )
}

/** The data folder's line: the folder itself, in mono. */
export function DataFolderText() {
  const path = useAppInfo()?.userDataPath
  return path ? (
    <span title={path} data-selectable="" className="k-mono k-rtl">
      {'\u200E'}
      {path}
      {'\u200E'}
    </span>
  ) : (
    <Skel width={192} />
  )
}

export function DataFolderActions() {
  const { t } = useTranslation('settings')
  const path = useAppInfo()?.userDataPath
  if (!path) return null
  return (
    <>
      <RevealButton path={path} />
      <CopyAction text={path} label={t('advanced.dataFolder.copy')} />
    </>
  )
}
