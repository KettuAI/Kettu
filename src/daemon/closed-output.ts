// What a `kettu` command does once nothing reads its output any more, as after `| head`, or when
// `kettu run` encounters any stdout/stderr write failure while running as a service or detached.

export type OutputStreamName = 'stdout' | 'stderr'

export interface OutputProcess {
  stdout: Pick<NodeJS.WriteStream, 'on'>
  stderr: Pick<NodeJS.WriteStream, 'on'>
  exit(code: number): void
}

export interface WritableOutputStream {
  write(text: string): unknown
}

const isClosed = (error: NodeJS.ErrnoException): boolean =>
  error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED'

/**
 * Ends the command without a word once its output is closed. One that `finishes` its work, as an
 * update that must not stop half way, goes on without output instead.
 */
export function endWithOutput(finishes: boolean, target: OutputProcess = process): void {
  target.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (!isClosed(error)) throw error
    if (!finishes) target.exit(0)
  })
  // Without its messages a command still has its output, or its exit code, to give.
  target.stderr.on('error', (error: NodeJS.ErrnoException) => {
    if (!isClosed(error)) throw error
  })
}

/**
 * Keeps the long-running `kettu run` daemon alive on any stdout or stderr stream error (`EPIPE`,
 * `EIO`, `ENOSPC`, `EBADF`, `ERR_STREAM_DESTROYED`, etc.) without rethrowing or calling `exit(0)`.
 */
export function ignoreOutputErrors(
  target: OutputProcess = process,
  onError?: (stream: OutputStreamName, error: NodeJS.ErrnoException) => void,
): void {
  const report = (stream: OutputStreamName, error: NodeJS.ErrnoException): void => {
    try {
      onError?.(stream, error)
    } catch {
      // Output diagnostics must never turn a stream error into an uncaught exception.
    }
  }
  target.stdout.on('error', (error: NodeJS.ErrnoException) => report('stdout', error))
  target.stderr.on('error', (error: NodeJS.ErrnoException) => report('stderr', error))
}

/** Writes text to an output stream without letting synchronous stream errors interrupt execution. */
export function writeOutputSafely(
  stream: WritableOutputStream,
  text: string,
  onError?: (error: unknown) => void,
): boolean {
  try {
    stream.write(text)
    return true
  } catch (error) {
    try {
      onError?.(error)
    } catch {
      // Ignore reporter errors so failed output never breaks control flow.
    }
    return false
  }
}

const MAX_REPORTED_OUTPUT_ERRORS = 32

/**
 * Deduplicates output-stream error reports per `(stream, code)` so a permanently broken stdout or
 * stderr does not flood the daemon log file.
 */
export function createOutputErrorRecorder(
  record: (stream: OutputStreamName, detail: string) => void,
): (stream: OutputStreamName, error: unknown) => void {
  const seen = new Set<string>()
  return (stream, error) => {
    const code =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
        ? error.code
        : null
    const detail = code ?? (error instanceof Error ? error.message : String(error))
    const key = `${stream}:${detail}`
    if (seen.has(key) || seen.size >= MAX_REPORTED_OUTPUT_ERRORS) return
    seen.add(key)
    record(stream, detail)
  }
}
