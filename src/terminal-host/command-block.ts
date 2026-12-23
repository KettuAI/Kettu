// Several lines run as one in a shell that takes no bracketed paste. PowerShell reads them from a
// file of ours and runs them in the terminal's own scope, so the folder, variables and functions
// they set stay. The text is read, not run as a script file, so no execution policy applies.

import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@shared/hosts-text'

function isPowerShell(shell: string): boolean {
  return /^(?:pwsh(?:-preview)?|powershell)$/i.test(shell)
}

/** cmd reads its commands line by line, and a batch file reads the same text differently. */
function runsOnlyLines(shell: string): boolean {
  return /^cmd$/i.test(shell)
}

/**
 * `text` as one literal PowerShell string. PowerShell takes the typographic single quotes for the
 * plain one, so they are doubled too.
 */
export function powerShellLiteral(text: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(text)) throw new Error('A path holds control characters')
  return `'${text.replace(/['\u2018-\u201b]/g, '$&$&')}'`
}

/** The line that reads the file, deletes it, and only then runs what it held. */
export function powerShellBlockLine(path: string): string {
  const file = powerShellLiteral(path)
  return (
    `. ([scriptblock]::Create((& { Get-Content -LiteralPath ${file} -Raw -Encoding UTF8 ` +
    `-ErrorAction Stop; Remove-Item -LiteralPath ${file} -Force })))`
  )
}

/** The files of blocks not read yet: the shell deletes its own, this one those it never read. */
export class BlockFiles {
  private readonly paths = new Map<string, string>()

  constructor(private readonly folder: () => string = tmpdir) {}

  /**
   * What to type into the terminal `id` for the lines of `block`: one line that runs them all in
   * PowerShell, else the block itself, to be pasted. Throws for a shell that cannot run them as one.
   */
  async prepare(id: string, shell: string, block: string): Promise<string> {
    if (runsOnlyLines(shell)) throw new Error(t('terminal.noMultiline', { shell }))
    if (!isPowerShell(shell)) return block
    const path = join(this.folder(), `kettu-block-${randomUUID()}.txt`)
    const line = powerShellBlockLine(path)
    this.paths.set(id, path)
    try {
      await writeFile(path, block, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (error) {
      await this.remove(id)
      throw error
    }
    return line
  }

  async remove(id: string): Promise<void> {
    const path = this.paths.get(id)
    if (path === undefined) return
    this.paths.delete(id)
    await rm(path, { force: true }).catch(() => undefined)
  }

  async removeAll(): Promise<void> {
    await Promise.all([...this.paths.keys()].map((id) => this.remove(id)))
  }
}
