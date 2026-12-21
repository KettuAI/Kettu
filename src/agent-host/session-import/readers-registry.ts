// Registry of all read-only local disk session readers (18 harnesses: 16 usage-log harnesses
// plus Cline and Cursor, with ZCode reading both `db.sqlite` and `acp-lazy-sessions.json`).

import type { HarnessId } from '@shared/agents'
import { clineDiskReader, cursorDiskReader } from './cline-cursor-readers'
import { CORE_CLI_READERS } from './core-cli-readers'
import { OTHER_CLI_READERS } from './other-cli-readers'
import type { DiskSessionReader } from './reader-types'
import { zcodeDiskReader } from './zcode-reader'

export const DISK_SESSION_READERS: readonly DiskSessionReader[] = [
  ...CORE_CLI_READERS,
  ...OTHER_CLI_READERS,
  clineDiskReader,
  cursorDiskReader,
  zcodeDiskReader,
]

const READER_BY_HARNESS: ReadonlyMap<HarnessId, DiskSessionReader> = new Map(
  DISK_SESSION_READERS.map((reader) => [reader.harnessId, reader]),
)

export function diskReaderFor(harnessId: HarnessId): DiskSessionReader | null {
  return READER_BY_HARNESS.get(harnessId) ?? null
}
