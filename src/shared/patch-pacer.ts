// 隐藏窗口的补丁节流合批器：在 pace > 0 时按会话合并连续的 session.patches，
// 保持 session.summary 等实时状态事件零延迟穿透；恢复可见或 RPC 读会话前立即冲刷。

import type { HostEvent } from './agent-host'
import { MAX_PACE_MS } from './remote/protocol'
import { coalescePatches, sameEpoch, type Patch, type PatchBatch } from './thread'

/** 单个会话合批缓冲的粗略字节上限，超限时提前发送避免长时间积压。 */
const DEFAULT_MAX_BUFFERED_BYTES = 256 * 1024

/** 单个会话合批缓冲的补丁条数上限，避免高吞吐流式下在内存堆积过大数组。 */
const DEFAULT_MAX_BUFFERED_PATCHES = 2048

interface PendingBatch {
  sessionId: string
  from: number
  seq: number
  epoch?: string
  patches: Patch[]
  bytes: number
}

export interface PatchPacerOptions {
  /** 单会话缓冲字节上限，默认 256 KiB。 */
  maxBufferedBytes?: number
  /** 单会话缓冲补丁数上限，默认 2048。 */
  maxBufferedPatches?: number
  /** 当前时间戳读取函数，便于单元测试注入假时钟。 */
  now?: () => number
  /** Optional perf hook invoked whenever a session.patches batch is emitted. */
  onEmit?: (stats: { rawPatches: number; coalescedPatches: number; bytes: number }) => void
}

function firstSeq(batch: PatchBatch): number {
  return batch.from ?? batch.seq
}

/** 估算一批补丁的内存体积，避免在热路径频繁 JSON.stringify。 */
function estimatePatchesBytes(patches: readonly Patch[]): number {
  let bytes = 0
  for (const patch of patches) {
    switch (patch.op) {
      case 'entry.appendText':
        bytes += patch.text.length * 2 + 48
        break
      case 'entry.appendOutput':
        bytes += patch.text.length * 2 + 48
        break
      case 'entry.add':
      case 'entry.update':
        bytes += 256
        break
      default:
        bytes += 64
        break
    }
  }
  return bytes
}

export class PatchPacer {
  private readonly pending = new Map<string, PendingBatch>()
  private readonly maxBufferedBytes: number
  private readonly maxBufferedPatches: number
  private readonly now: () => number
  private readonly onEmit: PatchPacerOptions['onEmit']
  private paceMs = 0
  private lastSentAt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(
    private readonly emit: (event: HostEvent) => void,
    options: PatchPacerOptions = {},
  ) {
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES
    this.maxBufferedPatches = options.maxBufferedPatches ?? DEFAULT_MAX_BUFFERED_PATCHES
    this.now = options.now ?? (() => Date.now())
    this.onEmit = options.onEmit
  }

  get currentPaceMs(): number {
    return this.paceMs
  }

  get hasPending(): boolean {
    return this.pending.size > 0
  }

  /** 更新节拍毫秒数；设为 0 时立刻取消定时并同步冲刷所有积压补丁。 */
  setPace(ms: number): void {
    if (this.disposed) return
    const next = Number.isFinite(ms) ? Math.max(0, Math.min(MAX_PACE_MS, Math.round(ms))) : 0
    if (next === this.paceMs) return
    this.paceMs = next
    this.stopTimer()
    if (next === 0) {
      this.flushAll()
      return
    }
    if (this.pending.size > 0) this.schedule()
  }

  /** 发送一条宿主事件：仅对 session.patches 做合批节流，其余事件实时直发。 */
  enqueue(event: HostEvent): void {
    if (this.disposed) return
    if (event.type !== 'session.patches') {
      if (event.type === 'session.removed') {
        this.pending.delete(event.sessionId)
        if (this.pending.size === 0) this.stopTimer()
      }
      this.emit(event)
      return
    }

    const batch = event.batch
    if (this.paceMs === 0 && !this.pending.has(batch.sessionId)) {
      this.lastSentAt = this.now()
      this.onEmit?.({
        rawPatches: batch.patches.length,
        coalescedPatches: batch.patches.length,
        bytes: estimatePatchesBytes(batch.patches),
      })
      this.emit(event)
      return
    }

    const from = firstSeq(batch)
    const seq = batch.seq
    const approx = estimatePatchesBytes(batch.patches)
    const existing = this.pending.get(batch.sessionId)

    if (existing) {
      if (existing.seq + 1 === from && sameEpoch(existing, batch)) {
        existing.seq = seq
        for (const patch of batch.patches) existing.patches.push(patch)
        existing.bytes += approx
      } else {
        // 序号不连续时先冲刷旧段，再缓存新段，保持严格顺序语义。
        this.flushSession(batch.sessionId)
        this.pending.set(batch.sessionId, {
          sessionId: batch.sessionId,
          from,
          seq,
          ...(batch.epoch === undefined ? {} : { epoch: batch.epoch }),
          patches: batch.patches.slice(),
          bytes: approx,
        })
      }
    } else {
      this.pending.set(batch.sessionId, {
        sessionId: batch.sessionId,
        from,
        seq,
        ...(batch.epoch === undefined ? {} : { epoch: batch.epoch }),
        patches: batch.patches.slice(),
        bytes: approx,
      })
    }

    const current = this.pending.get(batch.sessionId)
    if (
      current &&
      (this.paceMs === 0 ||
        current.bytes >= this.maxBufferedBytes ||
        current.patches.length >= this.maxBufferedPatches)
    ) {
      this.flushSession(batch.sessionId)
      return
    }

    this.schedule()
  }

  /** 立即冲刷单个会话的积压补丁（常用于该会话 RPC 响应写出前的保序冲刷）。 */
  flushSession(sessionId: string): void {
    if (this.disposed) return
    const entry = this.pending.get(sessionId)
    if (!entry) return
    this.pending.delete(sessionId)
    if (this.pending.size === 0) this.stopTimer()
    this.emitEntry(entry)
  }

  /** 立即按入队顺序冲刷所有会话的积压补丁。 */
  flushAll(): void {
    if (this.disposed) return
    this.stopTimer()
    if (this.pending.size === 0) return
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      this.emitEntry(entry)
    }
  }

  /** 端口关闭时停止定时器并丢弃未发缓冲。 */
  dispose(): void {
    this.disposed = true
    this.stopTimer()
    this.pending.clear()
  }

  private emitEntry(entry: PendingBatch): void {
    this.lastSentAt = this.now()
    const patches = coalescePatches(entry.patches)
    this.onEmit?.({
      rawPatches: entry.patches.length,
      coalescedPatches: patches.length,
      bytes: entry.bytes,
    })
    const batch: PatchBatch = {
      sessionId: entry.sessionId,
      seq: entry.seq,
      ...(entry.from < entry.seq ? { from: entry.from } : {}),
      ...(entry.epoch === undefined ? {} : { epoch: entry.epoch }),
      patches,
    }
    this.emit({ type: 'session.patches', batch })
  }

  private schedule(): void {
    if (this.timer || this.paceMs <= 0 || this.pending.size === 0) return
    const elapsed = this.now() - this.lastSentAt
    const wait = this.lastSentAt > 0 ? Math.max(0, this.paceMs - elapsed) : this.paceMs
    this.timer = setTimeout(() => {
      this.timer = null
      this.flushAll()
    }, wait)
  }

  private stopTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }
}
