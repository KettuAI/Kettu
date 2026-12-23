// Reads a log as it grows: each read gives the whole lines written since the last one, and starts
// over once the file was written anew.

import { stat } from 'node:fs/promises'
import { eachLine, fileSource, resumeOffset, tailHash } from './lines'

export interface LineCursorOptions {
  /** Only lines holding one of these are passed on. */
  contains?: readonly string[]
  /** The most bytes one read takes in; of more, only the end counts. */
  limit?: number
  /** Called before the lines when they are read from the start, so what was made of them goes. */
  restart?: () => void
}

export class LineCursor {
  /** The file's identity, which changes when the agent writes it anew. */
  private ino = -1
  /** The end of the last whole line read. */
  private offset = 0
  private tail: number | null = null

  constructor(readonly file: string) {}

  async read(
    line: (text: string, end: number) => void,
    options: LineCursorOptions = {},
  ): Promise<void> {
    const { size, ino } = await stat(this.file)
    const source = fileSource(this.file, size)
    const from =
      ino === this.ino ? await resumeOffset(source, { offset: this.offset, tail: this.tail }) : 0
    if (from === 0) options.restart?.()
    // A read that fails half way starts over the next time.
    this.ino = -1
    const start = options.limit === undefined ? from : Math.max(from, size - options.limit)
    const { contains } = options
    const end = await eachLine(source, start, line, contains ? { contains } : {})
    // Without a whole line nothing was taken in, so the next read begins at the same place.
    this.offset = end > start ? end : from
    this.tail = await tailHash(source, this.offset)
    this.ino = ino
  }
}
