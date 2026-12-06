/**
 * 带容量上限的 LRU Map：写入超出上限时自动淘汰最久未使用的条目，
 * 用于替代模块级无界 Map 缓存，防止长时间运行和数百会话切换导致渲染进程内存持续上涨。
 */
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(private readonly maxSize: number) {
    super()
  }

  override get(key: K): V | undefined {
    const value = super.get(key)
    if (value !== undefined) {
      super.delete(key)
      super.set(key, value)
    }
    return value
  }

  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key)
    super.set(key, value)
    while (this.size > this.maxSize) {
      const oldest = this.keys().next().value
      if (oldest === undefined) break
      super.delete(oldest)
    }
    return this
  }
}
