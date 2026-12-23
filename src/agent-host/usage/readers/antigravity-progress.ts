// How far the steps of an Antigravity conversation database count as read. Antigravity inserts a
// model step first and writes its usage into the same row when the model is done, so reading may
// resume only before the first step that still waits for its usage (#9935).

import type { AgyProtoStepMetadata } from '../../acp/agy-proto'

/** PLANNER_RESPONSE and CHECKPOINT, the steps that call a model. */
const MODEL_STEP_TYPES = new Set([15, 23])

/**
 * Model steps run one after another, so a step without usage has stopped, by an error or by the
 * user, once a later one is done. This is how long before the file's last write the later one must
 * have finished, in case the usage is written late.
 */
const STOPPED_AFTER_MS = 10 * 60_000

/** The most rows read again for a waiting step; with more after it, it counts as stopped. */
const MAX_REREAD_STEPS = 500

/** A place between two rows: the last row before it, and how many came before. */
export interface StepMark {
  idx: number
  /** Rows with metadata up to and including `idx`. */
  count: number
  /** Those of this scan that gave usage. */
  used: number
}

export class StepProgress {
  /** After the last row passed. */
  private mark: StepMark
  /** Before each step that waits for its usage, oldest first. */
  private waiting: StepMark[] = []
  private readonly stoppedBefore: number

  constructor(
    private readonly sessionId: string,
    from: { idx: number; count: number },
    /** When the file was last written, in ms. */
    private readonly writtenAt: number,
  ) {
    this.mark = { ...from, used: 0 }
    this.stoppedBefore = writtenAt - STOPPED_AFTER_MS
  }

  /** Passes the next row, in the order of `idx`; returns whether it has usage of this session. */
  pass(idx: number, stepType: unknown, meta: AgyProtoStepMetadata | null): boolean {
    const before = this.mark
    this.mark = { idx: Math.trunc(idx), count: before.count + 1, used: before.used }
    while (this.waiting[0] && this.mark.count - this.waiting[0].count > MAX_REREAD_STEPS) {
      this.waiting.shift()
    }
    // Steps cloned from a parent or side conversation are skipped to avoid double counting.
    if (!meta || (meta.originCascadeId && meta.originCascadeId !== this.sessionId)) return false
    const usage = meta.modelUsage
    if (usage && (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cacheReadTokens > 0)) {
      this.mark.used++
      if (stepTime(meta, this.writtenAt) <= this.stoppedBefore) this.waiting = []
      return true
    }
    if (MODEL_STEP_TYPES.has(Number(stepType))) this.waiting.push(before)
    return false
  }

  /** Where the next scan resumes. */
  get resume(): StepMark {
    return this.waiting[0] ?? this.mark
  }
}

/** When a step ended, or began while its end is not known. */
export function stepTime(meta: AgyProtoStepMetadata, fallbackAt: number): number {
  return meta.finishedGeneratingAtMs ?? meta.completedAtMs ?? meta.createdAtMs ?? fallbackAt
}
