type Warn = { warn: (message: string) => void }
export function logExportWarnings(warnings: string[], prev: Set<string>, log?: Warn): Set<string> {
  const seen = new Set<string>()
  for (const w of warnings) {
    const local = w.startsWith('Skipped local/dev plugin: ')
    if (local && seen.has(w)) continue
    if (local) seen.add(w)
    if (!local || !prev.has(w)) log?.warn(`Config sync export warning: ${w}`)
  }
  return seen
}
