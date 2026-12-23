// How long a plugin's script stays loaded, as a signal: what is started for it takes the signal
// and ends with it, also what was still on its way when the script stopped.

export class PluginLives {
  private readonly loaded = new Map<string, AbortController>()

  /** Aborts once the script that is loaded now no longer is. */
  signal(pluginId: string): AbortSignal {
    let life = this.loaded.get(pluginId)
    if (!life) {
      life = new AbortController()
      this.loaded.set(pluginId, life)
    }
    return life.signal
  }

  end(pluginId: string): void {
    const life = this.loaded.get(pluginId)
    this.loaded.delete(pluginId)
    life?.abort(new Error('The plugin has stopped'))
  }

  dispose(): void {
    for (const pluginId of [...this.loaded.keys()]) this.end(pluginId)
  }
}
