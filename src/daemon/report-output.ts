// Where `kettu report` saves its zip: what is wrong with the place, in one line, before the report
// is built where that can be known, and after it otherwise.

import { constants } from 'node:fs'
import { access, copyFile, lstat, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { tightenFile } from '@shared/log/make-folder'
import { escapeControlChars } from './terminal-text'

/** A report that cannot be saved where the owner said, told in a line of its own. */
export class ReportOutputError extends Error {}

const cannot = (output: string, reason: string): ReportOutputError =>
  new ReportOutputError(
    `Cannot save the report to ${escapeControlChars(output)}: ${escapeControlChars(reason)}`,
  )

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code

const REFUSALS = ['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT']

/** The system refused a file to any command: its one line says why, and a stack adds nothing. */
export function isDiskRefusal(error: unknown): boolean {
  return error instanceof Error && REFUSALS.includes(codeOf(error) ?? '')
}

/** Why the system refused, for the failures an owner can do something about; null for others. */
function reasonOf(code: string | undefined, output: string): string | null {
  switch (code) {
    case 'ENOENT':
      return `the folder ${path.dirname(output)} does not exist`
    case 'ENOTDIR':
      return `${path.dirname(output)} is not a folder`
    case 'EISDIR':
      return 'it is a folder; name a file in it with --output'
    case 'EACCES':
    case 'EPERM':
      return 'you have no permission to write there'
    case 'EROFS':
      return 'that disk is read-only'
    case 'ENOSPC':
      return 'the disk is full'
    case 'EDQUOT':
      return 'your disk quota is used up'
    case 'ENAMETOOLONG':
      return 'the name is too long'
    default:
      return null
  }
}

function failureOf(error: unknown, output: string): Error {
  const code = codeOf(error)
  if (code === 'EEXIST') {
    return new ReportOutputError(
      `${escapeControlChars(output)} already exists; name another file with --output`,
    )
  }
  return cannot(output, reasonOf(code, output) ?? (error as Error).message)
}

/** Refuses a place that cannot take the report, before the owner waits for one. Creates nothing. */
export async function checkReportOutput(output: string): Promise<void> {
  let there: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    there = await lstat(output)
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw failureOf(error, output)
  }
  if (there) {
    const folder = await stat(output).then(
      (found) => found.isDirectory(),
      () => false,
    )
    throw failureOf({ code: folder ? 'EISDIR' : 'EEXIST' }, output)
  }
  const parent = path.dirname(output)
  try {
    if (!(await stat(parent)).isDirectory()) throw failureOf({ code: 'ENOTDIR' }, output)
    await access(parent, constants.W_OK | constants.X_OK)
  } catch (error) {
    throw error instanceof ReportOutputError ? error : failureOf(error, output)
  }
}

/** Copies the built report to `output`, never over a file, and leaves no half of one behind. */
export async function saveReport(
  file: string,
  output: string,
  copy: typeof copyFile = copyFile,
): Promise<void> {
  // Whatever is there now is not this copy's to remove.
  await checkReportOutput(output)
  try {
    await copy(file, output, constants.COPYFILE_EXCL)
  } catch (error) {
    // Only a copy that ran out of room can have begun the file.
    if (['ENOSPC', 'EDQUOT'].includes(codeOf(error) ?? '')) {
      await rm(output, { force: true }).catch(() => {})
    }
    throw failureOf(error, output)
  }
  await tightenFile(output)
}
