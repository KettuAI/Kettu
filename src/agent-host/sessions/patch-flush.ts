import type { Patch } from '@shared/thread'
import type { SessionTimings } from './deps'

/** 会话列表增量同步保留的最大删除墓碑数；客户端落后超出该窗口时自动回退全量同步。 */
/** 判断补丁是否属于可按低频合批的纯流式文本/输出增量。 */
export function isStreamOnlyPatch(patch: Patch): boolean {
  return patch.op === 'entry.appendText' || patch.op === 'entry.appendOutput'
}

/** 计算待发队列的推送节流模式与间隔：纯流式增量对齐前端 32ms 步进，其余变更维持 `flushMs` 即时响应。 */
export function patchFlushPolicy(
  patches: readonly Patch[],
  timings: Pick<SessionTimings, 'flushMs' | 'streamFlushMs'>,
): { mode: 'normal' | 'stream'; intervalMs: number } {
  const streamOnly =
    timings.streamFlushMs > timings.flushMs &&
    patches.length > 0 &&
    patches.every(isStreamOnlyPatch)
  return streamOnly
    ? { mode: 'stream', intervalMs: timings.streamFlushMs }
    : { mode: 'normal', intervalMs: timings.flushMs }
}
