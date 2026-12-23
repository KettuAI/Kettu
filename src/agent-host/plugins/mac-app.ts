// What macOS makes of an app Kettu downloaded: whether Apple checked it, and the mark a browser
// leaves on a download, by which the system checks the app and asks the user before it first runs.

import { randomUUID } from 'node:crypto'
import type { ProgramFirstStart } from '@shared/plugin-native'
import { runTool } from '../process-tree'

/** Whether a downloaded app gets the mark. Without it macOS runs one that nobody checked. */
const MARKS_DOWNLOADS = true

const CHECK_MS = 30_000
const MARK_MS = 60_000
/** A download that is where it stays, so that the system does not run it from a copy. */
const DOWNLOADED = '0181'

/** Marks an app and all in it as downloaded by Kettu; a mark that does not take is an error. */
export async function markDownloaded(app: string): Promise<void> {
  if (!MARKS_DOWNLOADS) return
  const seconds = Math.floor(Date.now() / 1000).toString(16)
  const mark = `${DOWNLOADED};${seconds};Kettu;${randomUUID().toUpperCase()}`
  await runTool('/usr/bin/xattr', ['-w', '-r', 'com.apple.quarantine', mark, app], MARK_MS)
}

/** What the system does the first time a marked app is opened, as its own tool reads the app. */
export async function firstStartOf(app: string): Promise<ProgramFirstStart | null> {
  if (!MARKS_DOWNLOADS) return null
  const args = ['--verify', '-R=notarized', '--check-notarization', app]
  return runTool('/usr/bin/codesign', args, CHECK_MS).then(
    () => 'asks',
    () => 'refuses',
  )
}
