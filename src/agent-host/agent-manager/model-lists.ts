// When the model list kept for Claude Code, Codex or OpenCode has to be read again.
//
// Their configuration files are watched apart from this, but a vendor's new model changes none of
// them: it comes with a newer version of the agent's program, or from the same program asked again.

import type { AgentSessionHooks, AgentTimings } from './deps'
import type { Slot } from './slot'

/**
 * How long a list waits after `failures` reads in a row that gave nothing: twice as long each time,
 * up to as long as a list stays fresh, so an agent that is offline starts no more than any other.
 */
export function retryWait(
  timings: Pick<AgentTimings, 'optionsStaleMs' | 'optionsStaleRetryMs'>,
  failures: number,
): number {
  const { optionsStaleMs, optionsStaleRetryMs } = timings
  const wait = optionsStaleRetryMs * 2 ** Math.max(0, failures - 1)
  return Math.max(optionsStaleRetryMs, Math.min(wait, optionsStaleMs))
}

export interface ModelListCheck {
  /** The program the agent starts with now, or null when it cannot be told. */
  program: string | null
  /** The kept list came from another version of the program, or is hours old. */
  stale: boolean
  /** The running process is of another version of the program, so it still lists the old models. */
  oldProcess: boolean
}

/** What it needs of the agent manager. */
export interface ModelListsHost {
  readonly timings: AgentTimings
  hooks(): AgentSessionHooks
  /** `runtime:<version>|<file>` of the program found now. */
  programOf(slot: Slot): Promise<string | null>
}

/** The version and the file a program mark names; a part that is not known is empty. */
function partsOf(mark: string): { version: string; file: string } {
  const bar = mark.indexOf('|')
  if (!mark.startsWith('runtime:') || bar < 0) return { version: '', file: '' }
  const file = mark.slice(bar + 1)
  return {
    version: mark.slice('runtime:'.length, bar),
    file: /^(?:bin|adapter):/.test(file) ? file : '',
  }
}

/** Whether two marks are of different programs, going only by what both of them know. */
export function programChanged(before: string | null, now: string | null): boolean {
  if (before === null || now === null) return false
  const a = partsOf(before)
  const b = partsOf(now)
  return (
    (a.version !== '' && b.version !== '' && a.version !== b.version) ||
    (a.file !== '' && b.file !== '' && a.file !== b.file)
  )
}

export class ModelLists {
  /** The program's file as it was when a detection was first seen, by the detection. */
  private readonly detected = new WeakMap<object, string>()

  constructor(private readonly host: ModelListsHost) {}

  /** The program found now. */
  async program(slot: Slot): Promise<string | null> {
    const mark = await this.host.programOf(slot)
    const detection = slot.h.detection
    if (mark === null || detection === null) return mark
    const { file } = partsOf(mark)
    const first = this.detected.get(detection)
    if (first === undefined) this.detected.set(detection, file)
    // The program was replaced since it was asked for its version, so that version is not its own.
    return first === undefined || first === file ? mark : `runtime:|${file}`
  }

  async check(slot: Slot): Promise<ModelListCheck> {
    const program = await this.program(slot)
    // Claude Code starts its program anew for every session, so no process of it stays behind.
    const oldProcess =
      slot.runtime !== null &&
      slot.def.id !== 'claude-code' &&
      programChanged(slot.runtimeProgram, program)
    const hooks = this.host.hooks()
    const meta = hooks.optionsMeta?.(slot.id) ?? null
    if (!meta || meta.program === undefined || !hooks.optionsKnown(slot.id)) {
      return { program, stale: false, oldProcess }
    }
    const now = Date.now()
    const due =
      // A list kept by a version of Kettu that did not note the program.
      (meta.program === null && program !== null) ||
      programChanged(meta.program, program) ||
      (meta.observedAt > 0 && now - meta.observedAt >= this.host.timings.optionsStaleMs)
    const held = now < slot.modelListHeldUntil && !programChanged(slot.modelListHeldFor, program)
    return { program, stale: due && !held, oldProcess }
  }

  /** The agent's options were read, so the kept list is of the program that answered. */
  observed(slot: Slot, check: ModelListCheck): void {
    slot.modelListHeldUntil = 0
    slot.modelListHeldFor = null
    slot.optionsFailures = 0
    // The first read of an agent installs it, so only the process it started knows the program.
    const program = check.oldProcess ? slot.runtimeProgram : (check.program ?? slot.runtimeProgram)
    if (program !== null) this.host.hooks().optionsProgramSeen?.(slot.id, program)
  }

  /**
   * The program named its models and the kept options stay, since they hold more than names: they
   * are current for as long as a list that was read.
   */
  compared(slot: Slot, check: ModelListCheck): void {
    this.observed(slot, check)
    slot.modelListHeldUntil = Date.now() + this.host.timings.optionsStaleMs
    slot.modelListHeldFor = check.program
  }

  /** A read gave nothing: the next one waits, or never comes when this program answers none. */
  unread(slot: Slot, check: ModelListCheck | undefined, unsupported = false): void {
    if (!check?.stale) return
    slot.optionsFailures++
    slot.modelListHeldUntil = unsupported
      ? Number.POSITIVE_INFINITY
      : Date.now() + retryWait(this.host.timings, slot.optionsFailures)
    slot.modelListHeldFor = check.program
  }
}
