// The sessions a plugin works for right now: those whose agent called one of its tools, or where
// the user ran one of its actions, and only while that runs. A call of Kettu's own tools may name
// such a session, and no other, so a plugin never acts in a session that did not ask it to.

export class PluginSessionCalls {
  /** How many calls run, by plugin and session. */
  private readonly running = new Map<string, number>()

  private key(pluginId: string, sessionId: string): string {
    return `${pluginId}\n${sessionId}`
  }

  /** Runs what a session asked of the plugin, which may name the session until it is done. */
  async during<T>(pluginId: string, sessionId: string | null, run: () => Promise<T>): Promise<T> {
    if (sessionId === null) return run()
    const key = this.key(pluginId, sessionId)
    this.running.set(key, (this.running.get(key) ?? 0) + 1)
    try {
      return await run()
    } finally {
      const left = this.running.get(key)! - 1
      if (left > 0) this.running.set(key, left)
      else this.running.delete(key)
    }
  }

  has(pluginId: string, sessionId: string): boolean {
    return this.running.has(this.key(pluginId, sessionId))
  }
}
