// Worker 线程间二进制数据传输辅助：大块独占 Uint8Array 使用 Transferable 零拷贝传输，
// 小于 16KB 或共享底层 ArrayBuffer（如 Node 8KB Buffer slab 池）时安全规避误 detach。

/** 启用 Transferable 零拷贝的最小字节阈值（16KB，严格大于 Node 默认 8KB Buffer 池块大小）。 */
export const TRANSFER_THRESHOLD_BYTES = 16 * 1024

/**
 * 判断 `u8` 的底层 `ArrayBuffer` 是否可安全直接 detach 并作为 Transferable 零拷贝移交。
 * 仅当满足以下全部条件时返回其 `ArrayBuffer`，否则返回 `null`：
 * - 长度 >= 16KB（小块结构化拷贝开销极低，且避免误伤 8KB Buffer slab 池）
 * - 视图占据完整底层缓冲（byteOffset === 0 且 byteLength === buffer.byteLength）
 * - 底层缓冲为普通 `ArrayBuffer`（非 `SharedArrayBuffer`）
 */
export function detachableBuffer(u8: Uint8Array): ArrayBuffer | null {
  if (
    u8.byteLength >= TRANSFER_THRESHOLD_BYTES &&
    u8.byteOffset === 0 &&
    u8.byteLength === u8.buffer.byteLength &&
    u8.buffer instanceof ArrayBuffer
  ) {
    return u8.buffer
  }
  return null
}

/**
 * 为跨线程消息准备可安全传输的 `Uint8Array` 与可选 `Transferable`：
 * - < 16KB：直接原样返回，走常规结构化拷贝；
 * - >= 16KB 且独占：零拷贝直接移交底层 `ArrayBuffer`；
 * - >= 16KB 但非独占（切片或共享缓冲）：先拷贝为独占缓冲后再 transfer，防止 detach 外部共享内存。
 */
export function prepareTransferable(u8: Uint8Array): {
  view: Uint8Array
  transfer: ArrayBuffer | null
} {
  if (u8.byteLength < TRANSFER_THRESHOLD_BYTES) {
    return { view: u8, transfer: null }
  }
  const direct = detachableBuffer(u8)
  if (direct) {
    return { view: u8, transfer: direct }
  }
  // 注意：Node 的 `Buffer.prototype.slice()` 共享底层缓冲，必须显式分配新 Uint8Array 拷贝以确保独占。
  const isolated = new Uint8Array(u8.byteLength)
  isolated.set(u8)
  return { view: isolated, transfer: isolated.buffer }
}
