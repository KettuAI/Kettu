// One change at a time for each plugin: adding something and turning the plugin off never cross.

export class PluginQueue {
  private readonly last = new Map<string, Promise<unknown>>()

  run<T>(pluginId: string, change: () => Promise<T>): Promise<T> {
    const next = (this.last.get(pluginId) ?? Promise.resolve()).then(change)
    const settled = next
      .catch(() => {})
      .then(() => {
        if (this.last.get(pluginId) === settled) this.last.delete(pluginId)
      })
    this.last.set(pluginId, settled)
    return next
  }
}
