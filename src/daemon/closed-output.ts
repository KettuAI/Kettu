// What a `kettu` command does once nothing reads its output any more, as after `| head`.

export interface OutputProcess {
  stdout: Pick<NodeJS.WriteStream, 'on'>
  stderr: Pick<NodeJS.WriteStream, 'on'>
  exit(code: number): void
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
