import { create } from 'zustand'
import type { ReportRecording } from '@shared/ipc'
import {
  REPORT_ERROR_MAX,
  type ReportContext,
  type ReportExtra,
  type ReportOrigin,
  type ReportRange,
} from '@shared/report'
import { createReportDialogSlot } from '@shared/report-dialog'

/** A report an agent drafted, which the dialog answers once it is sent or saved. */
export interface ReportEntryRef {
  sessionId: string
  entryId: string
}

/** The report dialog as opened: for which host, from where, with what chosen already. */
export interface ReportDialog {
  /** The other host the report is about; null for this computer, or the web client's host. */
  hostId: string | null
  context: ReportContext | null
  /** The place it was opened from, which the description's first text names. */
  origin: ReportOrigin | null
  range: ReportRange
  extras: ReportExtra[]
  /** The description it starts with, such as an agent's draft. */
  description?: string
  /** The agent's drafted report it was opened from, which sending or saving answers. */
  entry?: ReportEntryRef
  /** Starts the dialog afresh each time it opens. */
  key: number
}

interface ReportState {
  dialog: ReportDialog | null
  recording: ReportRecording | null
  perfRecording: ReportRecording | null
}

export const useReportStore = create<ReportState>()(() => ({
  dialog: null,
  recording: null,
  perfRecording: null,
}))

const dialogSlot = createReportDialogSlot<ReportDialog>({
  get: () => useReportStore.getState().dialog,
  set: (dialog) => useReportStore.setState({ dialog }),
})

/**
 * Opens the report dialog. The window is captured first, as it looks before the dialog covers it,
 * for the screenshot the user may add.
 */
export async function openReport(options: Partial<Omit<ReportDialog, 'key'>> = {}): Promise<void> {
  const hostId = options.hostId ?? null
  await dialogSlot.open(
    hostId === null
      ? () => window.kettu.report.capture().catch((e: unknown) => console.warn('No screenshot', e))
      : null,
    (key) => ({
      hostId,
      context: options.context
        ? { ...options.context, error: options.context.error?.slice(0, REPORT_ERROR_MAX) ?? null }
        : null,
      origin: options.origin ?? null,
      range: options.range ?? { kind: 'hour' },
      extras: options.extras ?? [],
      ...(options.description !== undefined ? { description: options.description } : {}),
      ...(options.entry ? { entry: options.entry } : {}),
      key,
    }),
  )
}

export function closeReport(expectedKey?: number): boolean {
  return dialogSlot.close(expectedKey)
}

export function isReportDialogActive(key: number): boolean {
  return dialogSlot.isActive(key)
}

/**
 * 判断指向 `hostId` 的问题反馈是否只能本地保存（而不能直接提交到 Kettu 云端）：
 * - 目标主机关闭了 Kettu 云能力：仅本地保存；
 * - 桌面端本机（`hostId === null && !isWeb`）：取决于本机云账号是否已登录；
 * - Web 客户端所连主机（`hostId === null && isWeb`）：上报由所连主机凭其自身云账号发起，
 *   优先依据握手 `welcome.account` 判定，握手前则回退至本地账号状态。
 */
export function isReportSaveOnly(params: {
  hostId: string | null
  isWeb: boolean
  cloudOff: boolean
  localSignedIn: boolean
  webHostAccount: string | null | undefined
}): boolean {
  if (params.cloudOff) return true
  if (params.hostId !== null) return false
  if (params.isWeb) {
    return params.webHostAccount !== undefined
      ? params.webHostAccount === null
      : !params.localSignedIn
  }
  return !params.localSignedIn
}

/** Follows both step and performance recordings, which main keeps across reloads. */
export function watchRecording(): () => void {
  void window.kettu.report.recording().then((recording) => useReportStore.setState({ recording }))
  void window.kettu.diagnostics
    .perfRecording()
    .then((perfRecording) => useReportStore.setState({ perfRecording }))
  const stopSteps = window.kettu.report.onRecording((recording) =>
    useReportStore.setState({ recording }),
  )
  const stopPerf = window.kettu.diagnostics.onPerfRecording((perfRecording) =>
    useReportStore.setState({ perfRecording }),
  )
  return () => {
    stopSteps()
    stopPerf()
  }
}
