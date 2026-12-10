/** Collapses line breaks and repeated whitespace into a clean single-line preview. */
export function singleLineCommandPreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Whether a command string contains non-whitespace text worth showing in a full command block. */
export function hasCommandText(command: string | null | undefined): boolean {
  return typeof command === 'string' && command.trim().length > 0
}

/**
 * Whether a settled `ssh_exec` row can expand: allowed whenever command text exists (even with
 * zero node outcomes, such as denied, timed out, cancelled, or empty-output runs) or when node
 * outcomes are present.
 */
export function canExpandSshExecSettled(
  command: string | null | undefined,
  nodeCount: number,
): boolean {
  return hasCommandText(command) || nodeCount > 0
}
