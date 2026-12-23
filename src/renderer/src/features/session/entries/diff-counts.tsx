import type { DiffStats } from '../markdown/diff-stats'

/** An edit's added and removed lines, as a tool call's row shows them; nothing while uncounted. */
export function DiffCounts({ stats }: { stats: DiffStats | null }) {
  if (!stats || (stats.insertions === 0 && stats.deletions === 0)) return null
  return (
    <span className="ks-tool-stats tabular">
      {' '}
      <span className="ks-tool-add">+{stats.insertions}</span>{' '}
      <span className="ks-tool-del">−{stats.deletions}</span>
    </span>
  )
}
