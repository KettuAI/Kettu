// The macOS addon built from native/process-control: what the system does with a process when
// memory runs out, and whether it did it. Node.js only.

import { createRequire } from 'node:module'

export const PROCESS_CONTROL_FILE = 'process-control.node'

// The bits of pbi_flags in <sys/proc_info.h>: what is to happen (PC) and what did (PA).
const PROC_FLAG_PC_MASK = 0x600
const PROC_FLAG_PA_SUSP = 0x1000

export interface ProcessControl {
  /** Has macOS do nothing to this process when memory runs out; 0, or the errno. */
  setNoControl(): number
  /** A process's `pbi_flags`; null when they cannot be read. */
  flags(pid: number): number | null
}

/** Loads the addon; throws where the build has none. */
export function loadProcessControl(file: string): ProcessControl {
  return createRequire(file)(file) as ProcessControl
}

/** Whether macOS is to throttle, suspend or end the process when memory runs out. */
export function markedForMemory(flags: number): boolean {
  return (flags & PROC_FLAG_PC_MASK) !== 0
}

/** Whether macOS suspended the process because memory ran out. */
export function pausedForMemory(flags: number | null): boolean {
  return flags !== null && (flags & PROC_FLAG_PA_SUSP) !== 0
}
