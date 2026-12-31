import { isUpdateSilenced, isUpdateSkipped, type UpdateStatus } from '@shared/updates'
import { i18n } from '@renderer/lib/i18n'

/** The app's update notice, shown only when there is something to do. */
export type AppUpdateNotice =
  // waiting: the restart waits for this many working sessions to finish.
  | {
      kind: 'ready'
      version: string
      waiting: number | null
      harnessInstalling?: true
      beta?: boolean
    }
  // moves: Update moves the app to Applications first, off a read-only volume or, with
  // offSystemVolume, off a disk other than the startup disk.
  | {
      kind: 'available'
      version: string
      moves: boolean
      offSystemVolume?: true
      beta?: boolean
    }
  | { kind: 'moving'; version: string; beta?: boolean }
  | { kind: 'link'; version: string; beta?: boolean }
  | { kind: 'downloading'; version: string; percent: number; beta?: boolean }
  | { kind: 'updated'; version: string; from: string; beta?: boolean }

export function appUpdateNotice(
  status: UpdateStatus | null,
  updatedSeen: boolean,
  isLocalBeta = false,
): AppUpdateNotice | null {
  if (!status) return null
  const { state } = status
  const beta = status.channel === 'beta'
  if (state.kind === 'moving') {
    return { kind: 'moving', version: state.version, ...(beta ? { beta: true } : {}) }
  }
  // A newer release replacing a ready update keeps its notice up as the download.
  if (
    state.kind === 'downloading' &&
    (state.manual || (state.replaces && !isUpdateSkipped(status, state.replaces))) &&
    !isUpdateSilenced(status, state.version)
  )
    return {
      kind: 'downloading',
      version: state.version,
      percent: state.percent,
      ...(beta ? { beta: true } : {}),
    }
  if (state.kind === 'ready' && !isUpdateSilenced(status, state.version))
    return {
      kind: 'ready',
      version: state.version,
      ...(status.restartWhenIdle?.harnessInstalling ? { harnessInstalling: true as const } : {}),
      waiting: status.restartWhenIdle
        ? status.restartWhenIdle.sessions + (status.restartWhenIdle.terminals ?? 0)
        : null,
      ...(beta ? { beta: true } : {}),
    }
  if (state.kind === 'available' && !isUpdateSilenced(status, state.version)) {
    return state.mode === 'install'
      ? {
          kind: 'available',
          version: state.version,
          moves: status.readOnly,
          ...(status.offSystemVolume ? { offSystemVolume: true } : {}),
          ...(beta ? { beta: true } : {}),
        }
      : { kind: 'link', version: state.version, ...(beta ? { beta: true } : {}) }
  }
  if (status.updatedFrom && !updatedSeen)
    return {
      kind: 'updated',
      version: status.current,
      from: status.updatedFrom,
      ...(beta || isLocalBeta ? { beta: true } : {}),
    }
  return null
}

export type AppUpdateAction = 'restart' | 'update' | 'download' | 'whats-new'

/** What the card and the review list say of the app's update in each state. */
export interface AppUpdateText {
  /** The card's first line: "Kettu 0.3.0 is ready". */
  title: string
  /** The card's second line. */
  note: string
  /** The review list's line under the name and versions. */
  rowNote: string
  /** Null while it downloads or moves, which nothing but its own corner stops. */
  action: AppUpdateAction | null
  actionLabel: string
  /** The page an action opens in the browser; the actions that run here have none. */
  href: string | null
}

/** The app's update in words, with its one action. */
export function appUpdateText(notice: AppUpdateNotice): AppUpdateText {
  const { version } = notice
  const text = (
    title: string,
    note: string,
    rowNote: string,
    action: AppUpdateAction | null,
    actionLabel = '',
    href: string | null = null,
  ): AppUpdateText => ({ title, note, rowNote, action, actionLabel, href })
  switch (notice.kind) {
    case 'ready': {
      const { waiting } = notice
      const waitingNote = notice.harnessInstalling
        ? i18n.t('updates:dialog.harnessWaiting')
        : waiting === null
          ? null
          : waiting > 0
            ? i18n.t('updates:app.waiting', { count: waiting })
            : i18n.t('updates:app.waitingSoon')
      return text(
        i18n.t('updates:app.ready', { version }),
        waitingNote ?? i18n.t('updates:app.readyNote'),
        waitingNote ?? i18n.t('updates:app.readyRow'),
        'restart',
        i18n.t('updates:app.restart'),
      )
    }
    case 'available': {
      const note = i18n.t(
        notice.offSystemVolume
          ? 'updates:app.moveDiskNote'
          : notice.moves
            ? 'updates:app.moveNote'
            : 'updates:app.updateNote',
      )
      return text(
        i18n.t('updates:app.available', { version }),
        note,
        note,
        'update',
        i18n.t('updates:app.update'),
      )
    }
    case 'link': {
      const note = i18n.t('updates:app.downloadNote')
      return text(
        i18n.t('updates:app.available', { version }),
        note,
        note,
        'download',
        i18n.t('updates:app.download'),
      )
    }
    case 'updated':
      return text(
        i18n.t('updates:app.updated', { version }),
        i18n.t('updates:app.updatedNote', { version: notice.from }),
        i18n.t('updates:app.updatedNote', { version: notice.from }),
        'whats-new',
        i18n.t('updates:whatsNew'),
      )
    case 'downloading':
      return text(
        i18n.t('updates:app.installing'),
        i18n.t('updates:app.downloading', { version }),
        i18n.t('updates:app.downloadingRow', { percent: notice.percent }),
        null,
      )
    case 'moving': {
      const note = i18n.t('updates:app.moving')
      return text(i18n.t('updates:app.installing'), note, note, null)
    }
  }
}
