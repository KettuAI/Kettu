// Whether a plugin was stopped while one of its calls waited: what the call then opens or starts
// would be left behind, since the clean-up has already run.

export class PluginStops {
  private readonly counts = new Map<string, number>()

  /** `loaded` tells whether the plugin's script is loaded now. */
  constructor(private readonly loaded: (pluginId: string) => boolean) {}

  stopped(pluginId: string): void {
    this.counts.set(pluginId, (this.counts.get(pluginId) ?? 0) + 1)
  }

  /**
   * Called as a call begins. What it gives throws once the plugin was stopped since, unless it is
   * loaded again: a script still being loaded is told of as stopped whenever another one changes.
   */
  guard(pluginId: string): () => void {
    const before = this.counts.get(pluginId)
    return () => {
      if (this.counts.get(pluginId) !== before && !this.loaded(pluginId)) {
        throw new Error('The plugin was stopped')
      }
    }
  }
}
