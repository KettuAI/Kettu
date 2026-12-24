// What Claude Code's messages about a subagent leave out, read from the file it keeps of that
// subagent: the effort its requests ran at, and each request's final output tokens, which give
// its speed. The file is followed: a read takes only the lines written since the one before.

import { stat } from 'node:fs/promises'
import { addSpeedSample, latestTime, timeRequest, type OutputSpeed } from '@shared/output-speed'
import { claudeRecordFile, type ClaudeRecordDeps } from '../model-requests/claude'
import { isPrompt, num, obj, str, time } from '../model-requests/claude-transcript'
import type { RequestsTarget } from '../model-requests/reader'
import { TAIL_LIMIT } from '../prompt-cache'
import { eachLine, fileSource } from '../usage/lines'
import { SYNTHETIC_MODEL } from './mapper'

export interface SubagentRecord {
  /** The effort of its latest request; null when its model has none or the file names none. */
  effort: string | null
  speed: OutputSpeed | null
}

/** Null when the agent keeps no such file, or none is there yet. */
export type SubagentRecordReader = (target: RequestsTarget) => Promise<SubagentRecord | null>

interface Request {
  id: string
  sentAt: number | null
  endedAt: number
  tokens: number
}

/** The state of a subagent's file as far as it has been read. */
export class SubagentRecordState {
  private effort: string | null = null
  /** The speed of the requests before `latest`, which may still get lines. */
  private before: OutputSpeed | null = null
  private latest: Request | null = null
  /** When the model was last sent something: the prompt or a tool's result. */
  private sentAt: number | null = null
  private since: number | null = null

  add(text: string): void {
    let record: Record<string, unknown> | null
    try {
      record = obj(JSON.parse(text))
    } catch {
      return
    }
    const at = time(record?.timestamp)
    if (!record || at === null) return
    if (record.type === 'user') {
      this.sentAt = latestTime(this.sentAt, at)
      if (isPrompt(record)) this.since = at
      return
    }
    const message = record.type === 'assistant' ? obj(record.message) : null
    const id = str(message?.id)
    if (!message || id === null || message.model === SYNTHETIC_MODEL) return
    this.effort = str(record.effort)
    const tokens = num(obj(message.usage)?.output_tokens) ?? 0
    // One response is written a line per block, each with the time its block ended.
    if (this.latest?.id === id) {
      this.latest = { ...this.latest, endedAt: Math.max(this.latest.endedAt, at), tokens }
      return
    }
    this.before = this.speed()
    this.latest = { id, sentAt: this.sentAt, endedAt: at, tokens }
  }

  read(): SubagentRecord {
    return { effort: this.effort, speed: this.speed() }
  }

  private speed(): OutputSpeed | null {
    if (!this.latest) return this.before
    const { tokens, sentAt, endedAt } = this.latest
    const sample = timeRequest(tokens, sentAt, null, endedAt)
    return (sample && addSpeedSample(this.before, sample, this.since)) ?? this.before
  }
}

interface Followed {
  offset: number
  state: SubagentRecordState
}

const REMEMBERED = 100
/** The prompts, the tools' results and the responses; the rest of the file is skipped unread. */
const LINES = ['"type":"assistant"', '"type":"user"']

export function claudeSubagentRecord(deps: ClaudeRecordDeps): SubagentRecordReader {
  const fileOf = claudeRecordFile(deps)
  const followed = new Map<string, Followed>()
  // One at a time: a session opened after a restart may ask about dozens of them at once.
  let last: Promise<unknown> = Promise.resolve()

  const follow = async (target: RequestsTarget): Promise<SubagentRecord | null> => {
    const file = await fileOf(target)
    if (!file) return null
    const { size } = await stat(file)
    let known = followed.get(file)
    // Shorter than what was read of it: another file took its place.
    if (!known || size < known.offset) {
      known = { offset: Math.max(0, size - TAIL_LIMIT), state: new SubagentRecordState() }
    }
    if (size > known.offset) {
      const { state } = known
      known.offset = await eachLine(
        fileSource(file, size),
        known.offset,
        (text) => state.add(text),
        { contains: LINES },
      )
    }
    followed.delete(file)
    followed.set(file, known)
    if (followed.size > REMEMBERED) followed.delete(followed.keys().next().value!)
    return known.state.read()
  }

  return (target) => {
    const run = last.then(() => follow(target))
    last = run.catch(() => {})
    return run
  }
}
