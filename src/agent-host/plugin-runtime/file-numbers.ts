// Which file or folder a path leads to, by the number the disk gave it. A file with two names has
// one number, but a disk also gives the number of a deleted file to a new one, on Linux at once.

import { stat } from 'node:fs/promises'

/** What a path leads to. */
export interface FileNumber {
  id: string
  /** When it was made, in nanoseconds; null where the disk does not say. */
  born: bigint | null
}

/** What a path leads to; null when nothing is there. */
export async function numberOf(target: string): Promise<FileNumber | null> {
  try {
    const info = await stat(target, { bigint: true })
    // Some network drives give no number.
    if (info.ino === 0n) return null
    const told = info.birthtimeNs > 0n && (await tellsBirth())
    return { id: `${info.dev}:${info.ino}`, born: told ? info.birthtimeNs : null }
  } catch {
    return null
  }
}

let birth: Promise<boolean> | undefined

/**
 * Whether the time a file was made is one. On a Linux kernel without `statx` Node.js gives the time
 * of the last change in its place, also for what is in `/proc`, which has no such time.
 */
function tellsBirth(): Promise<boolean> {
  return (birth ??=
    process.platform === 'linux'
      ? stat('/proc/self', { bigint: true }).then(
          (info) => info.birthtimeNs === 0n,
          () => false,
        )
      : Promise.resolve(true))
}

/** The names some files and folders had when they were looked at. */
export class NamesByNumber {
  private readonly ids = new Map<string, Map<string, bigint | null>>()

  add(file: FileNumber, name: string): void {
    const names = this.ids.get(file.id) ?? new Map<string, bigint | null>()
    const before = names.get(name)
    // Seen twice, the one that takes more for the same file counts.
    const born =
      before === undefined
        ? file.born
        : before === null || file.born === null
          ? null
          : before > file.born
            ? before
            : file.born
    names.set(name, born)
    this.ids.set(file.id, names)
  }

  /**
   * The names of `file`. One is left out only when `file` was made after what the name led to, and
   * the name does not lead to it now. Neither is enough alone: a program can set the time a file
   * was made, and a file that lost one of its names is still the same file.
   */
  async of(file: FileNumber): Promise<string[]> {
    const names = [...(this.ids.get(file.id) ?? [])]
    const same = await Promise.all(
      names.map(async ([name, born]) => {
        if (born === null || file.born === null || file.born <= born) return true
        return (await numberOf(name))?.id === file.id
      }),
    )
    return names.flatMap(([name], i) => (same[i] ? [name] : []))
  }
}
