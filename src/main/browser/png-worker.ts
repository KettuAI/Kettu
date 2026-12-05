// 常驻无损 PNG 编码工作线程入口：接收主进程以 Transferable 零拷贝传入的 BGRA 原始像素，
// 在后台线程调用无损 PNG 编码并将结果以零拷贝或 Data URL 回传，避免阻塞主进程事件循环。

import { isMainThread, parentPort } from 'node:worker_threads'
import {
  encodeBgraToDataUrl,
  encodeBgraToPng,
  type PngEncodeReply,
  type PngEncodeRequest,
} from './png-codec.ts'

if (!isMainThread && parentPort) {
  const port = parentPort
  port.on('message', (request: PngEncodeRequest) => {
    try {
      const bgra = new Uint8Array(request.buffer)
      if (request.format === 'dataUrl') {
        const dataUrl = encodeBgraToDataUrl(bgra, request.width, request.height)
        port.postMessage({
          id: request.id,
          ok: true,
          format: 'dataUrl',
          dataUrl,
        } satisfies PngEncodeReply)
        return
      }
      const png = encodeBgraToPng(bgra, request.width, request.height)
      const transfer =
        png.byteOffset === 0 &&
        png.byteLength === png.buffer.byteLength &&
        png.buffer instanceof ArrayBuffer
          ? [png.buffer]
          : undefined
      if (transfer) {
        port.postMessage(
          { id: request.id, ok: true, format: 'png', png } satisfies PngEncodeReply,
          transfer,
        )
      } else {
        port.postMessage({ id: request.id, ok: true, format: 'png', png } satisfies PngEncodeReply)
      }
    } catch (error) {
      port.postMessage({
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies PngEncodeReply)
    }
  })
}

// 兼容 Vitest 直接导入 `./png-worker?modulePath` 时的默认导出占位；electron-vite 构建时会被替换为产物路径字符串。
export default ''
