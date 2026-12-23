// A harness's own program as the host found it, and why it does not run or update.

/**
 * Why Kettu runs no update for the user's own program: a manager it has no command for installed
 * it (`manager` names it), npm or pnpm installed it outside a global folder, as into the project
 * at `folder`, a desktop app brings it, a launcher of the user's starts it, its route has no update command, or
 * how it was installed cannot be told.
 */
export interface AgentCliManual {
  reason: 'manager' | 'not-global' | 'app' | 'launcher' | 'unsupported' | 'unknown'
  manager?: string
  folder?: string
}

export interface InstalledCli {
  path: string // as the adapter runs it, after resolving shims
  version: string | null
  variable: string | null // set by this variable in the environment, which then decides alone
  problem: InstalledCliProblem | null // why it cannot run
}

/**
 * Why a program that ends at its start does so, where what it prints tells: files of its install
 * are missing, or its Node.js is not one it runs on.
 */
export type ProgramFailureCause = 'incomplete' | 'node'

export type InstalledCliProblem =
  | { kind: 'unsupported'; reason?: 'windows-shim' } // cannot run without a shell, or Windows .cmd/.bat shim for a native-exe CLI
  // Its version could not be read: why, all it printed, and the cause that names.
  | { kind: 'failed'; reason: string; output?: string; cause?: ProgramFailureCause }
  | { kind: 'too-old'; minimum: string }

/**
 * Why detection found that a harness cannot run. `needs-node` carries the harness's own minimum
 * (null when it names none) and the version found (null when none was, or `unreadable` when
 * `node --version` did not answer); `needs-uv` the same for uv; `too-old` the user's program's;
 * `cannot-run` says why in the user's terms, with `missing` when the program picked in Settings is
 * no longer at `path`, and the one of its name `found` on PATH, if any, or with all the program
 * printed as `output` and the `cause` that names; `no-version` is no version for this computer.
 */
export type HarnessReason =
  | { kind: 'not-installed' }
  | { kind: 'needs-node'; minimum: string | null; installed: string | null; unreadable?: true }
  | { kind: 'needs-npm' }
  | { kind: 'needs-uv'; minimum: string | null; installed: string | null }
  | { kind: 'too-old'; minimum: string; installed: string | null }
  | {
      kind: 'cannot-run'
      why: string
      missing?: { path: string; found: string | null }
      output?: string
      cause?: ProgramFailureCause
    }
  | { kind: 'no-version' }

/**
 * Why the user's own program of a harness Kettu also installs does not run: its version is outside
 * `range`, the npm range of versions Kettu runs; Kettu's compatibility manifest says it does not
 * work; or it cannot be run or asked its version (`detail`, in the user's terms).
 */
export type UnusedProgramReason =
  { kind: 'range'; range: string } | { kind: 'manifest' } | { kind: 'unusable'; detail: string }
