export interface TerminalTabTooltipInput {
  /** Explicit user- or agent-assigned terminal name (`terminal.name`), or null when unnamed. */
  name: string | null | undefined
  /** Automatic shell or foreground process title (`terminal.title || terminal.shell`). */
  automatic: string
  /** Active control-state label (overrides `owner` and `shared` when set), or null. */
  controlNote?: string | null
  /** Agent name that owns the terminal, or null for user-opened terminals. */
  owner?: string | null
  /** Shared-access label when the user shared their terminal with the session agent, or null. */
  shared?: string | null
  /** Status dot label (password prompt, new output, running), or null. */
  dotLabel?: string | null
}

/**
 * Builds the hover tooltip for a terminal tab in both the side panel and the bottom dock.
 * Leads with the terminal's explicit `name` (falling back to `automatic` when unnamed), appends
 * `automatic` when `name` is set and differs from `automatic`, then adds control/owner state and
 * any status dot label.
 */
export function terminalTabTooltip({
  name,
  automatic,
  controlNote,
  owner,
  shared,
  dotLabel,
}: TerminalTabTooltipInput): string {
  const explicit = name?.trim() || null
  const auto = automatic.trim() || null
  return [
    explicit ?? auto,
    explicit && auto && auto !== explicit ? auto : null,
    controlNote || owner || shared || null,
    dotLabel || null,
  ]
    .filter(Boolean)
    .join(' · ')
}
