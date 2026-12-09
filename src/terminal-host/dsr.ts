// 无前端 xterm 附着（headless 或 ports.size === 0）时的轻量 ANSI 光标追踪与 DSR 应答器。
// 解决 survey/v2（如 `gh auth login`）等交互式 CLI 发出 `\x1b[6n` 等待光标回执时永久卡死的问题。

const MAX_CARRY = 1024

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

/** 解析 CSI 单数字参数（缺省或 0 按标准视为 1）。 */
function parsePositiveParam(raw: string): number {
  if (raw === '') return 1
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** 解析 CUP/HVP 双参数 `row;col`（缺省或 0 按标准视为 1）。 */
function parseCursorCoords(raw: string): [number, number] {
  const sep = raw.indexOf(';')
  if (sep < 0) return [parsePositiveParam(raw), 1]
  return [parsePositiveParam(raw.slice(0, sep)), parsePositiveParam(raw.slice(sep + 1))]
}

/**
 * 追踪终端 PTY 输出流中的光标坐标并识别设备状态查询（DSR）：
 * - `\x1b[6n` -> `\x1b[row;colR`（CPR 光标位置回执）
 * - `\x1b[?6n` -> `\x1b[?row;colR`（DECXCPR 扩展光标位置回执）
 * - `\x1b[5n` -> `\x1b[0n`（终端工作状态正常回执）
 *
 * 完整支持跨 chunk 拆分的 ESC/CSI/OSC 序列，以及 DECSC/DECRC（`\x1b7`/`\x1b8`）与 CUP/HVP 钳位
 * （例如 `survey/v2` 的 `\x1b[?25l\x1b7\x1b[999;999f\x1b[6n` 将精确应答 `\x1b[rows;colsR`）。
 */
export class TerminalDsrResponder {
  private carry = ''
  private row = 1
  private col = 1
  private savedRow = 1
  private savedCol = 1

  reset(): void {
    this.carry = ''
    this.row = 1
    this.col = 1
    this.savedRow = 1
    this.savedCol = 1
  }

  /**
   * 扫描一段 PTY 输出并推进光标状态，返回本次输出中触发的所有 DSR 应答序列。
   * 调用方在无前端 xterm 附着（`ports.size === 0`）时写回 PTY；有前端附着时仅推进状态不回写。
   */
  scan(chunk: string, rawRows: number, rawCols: number): string[] {
    const rows = Math.max(1, Math.floor(rawRows))
    const cols = Math.max(1, Math.floor(rawCols))
    this.row = clamp(this.row, 1, rows)
    this.col = clamp(this.col, 1, cols)

    if (chunk.length === 0 && this.carry.length === 0) return []
    const text = this.carry + chunk
    this.carry = ''
    const replies: string[] = []

    let i = 0
    while (i < text.length) {
      const code = text.charCodeAt(i)

      if (code === 0x1b) {
        if (i + 1 >= text.length) {
          this.carry = text.slice(i)
          break
        }
        const next = text.charCodeAt(i + 1)

        // CSI 序列: ESC [ <params: 0x30..0x3f>* <intermediates: 0x20..0x2f>* <final: 0x40..0x7e>
        if (next === 0x5b) {
          let j = i + 2
          while (j < text.length) {
            const c = text.charCodeAt(j)
            if (c >= 0x40 && c <= 0x7e) break
            if (c < 0x20 || c > 0x3f) {
              // 遇到非 CSI 参数/中间字节（例如嵌入控制字符），放弃该不规范序列。
              j = -1
              break
            }
            j++
          }
          if (j === -1) {
            i += 2
            continue
          }
          if (j >= text.length) {
            if (text.length - i <= MAX_CARRY) {
              this.carry = text.slice(i)
              break
            }
            i += 2
            continue
          }
          const body = text.slice(i + 2, j)
          const final = text[j]!
          this.handleCsi(body, final, rows, cols, replies)
          i = j + 1
          continue
        }

        // OSC / DCS / APC / PM 字符串序列，以 BEL（仅 OSC）或 ST（ESC \）结束
        if (next === 0x5d || next === 0x50 || next === 0x5f || next === 0x5e) {
          const allowBel = next === 0x5d
          let j = i + 2
          let closed = false
          while (j < text.length) {
            const c = text.charCodeAt(j)
            if (allowBel && c === 0x07) {
              i = j + 1
              closed = true
              break
            }
            if (c === 0x1b) {
              if (j + 1 >= text.length) break
              if (text.charCodeAt(j + 1) === 0x5c) {
                i = j + 2
                closed = true
                break
              }
            }
            j++
          }
          if (!closed) {
            if (text.length - i <= MAX_CARRY) {
              this.carry = text.slice(i)
              break
            }
            i += 2
          }
          continue
        }

        // DECSC / DECRC 光标保存与恢复
        if (next === 0x37) {
          this.savedRow = this.row
          this.savedCol = this.col
          i += 2
          continue
        }
        if (next === 0x38) {
          this.row = clamp(this.savedRow, 1, rows)
          this.col = clamp(this.savedCol, 1, cols)
          i += 2
          continue
        }

        // 3 字节 ESC 序列（字符集指定 / DEC 行属性等）
        if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b || next === 0x23) {
          if (i + 2 >= text.length) {
            this.carry = text.slice(i)
            break
          }
          i += 3
          continue
        }

        // 其他 2 字节 ESC 序列
        i += 2
        continue
      }

      if (code === 0x0d) {
        this.col = 1
        i++
        continue
      }
      if (code === 0x0a || code === 0x0b || code === 0x0c) {
        this.row = clamp(this.row + 1, 1, rows)
        i++
        continue
      }
      if (code === 0x08) {
        this.col = clamp(this.col - 1, 1, cols)
        i++
        continue
      }
      if (code === 0x09) {
        this.col = clamp((((this.col - 1) >> 3) << 3) + 9, 1, cols)
        i++
        continue
      }
      if (code < 0x20 || code === 0x7f) {
        i++
        continue
      }

      // 跳过 UTF-16 高低代理对的低代理项，避免单个宽字符/Emoji 重复推进列位置。
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const low = text.charCodeAt(i + 1)
        if (low >= 0xdc00 && low <= 0xdfff) i++
      }

      this.col++
      if (this.col > cols) {
        this.col = 1
        this.row = clamp(this.row + 1, 1, rows)
      }
      i++
    }

    return replies
  }

  private handleCsi(
    body: string,
    final: string,
    rows: number,
    cols: number,
    replies: string[],
  ): void {
    if (final === 'n') {
      if (body === '6') {
        replies.push(`\x1b[${this.row};${this.col}R`)
      } else if (body === '?6') {
        replies.push(`\x1b[?${this.row};${this.col}R`)
      } else if (body === '5') {
        replies.push('\x1b[0n')
      }
      return
    }

    // 仅处理标准无私有前缀的光标控制序列（避免误解 DEC 私有模式如 `?25l`）。
    if (body.length > 0 && (body[0] === '?' || body[0] === '>' || body[0] === '=')) return

    switch (final) {
      case 'H':
      case 'f': {
        const [r, c] = parseCursorCoords(body)
        this.row = clamp(r, 1, rows)
        this.col = clamp(c, 1, cols)
        break
      }
      case 'A':
        this.row = clamp(this.row - parsePositiveParam(body), 1, rows)
        break
      case 'B':
        this.row = clamp(this.row + parsePositiveParam(body), 1, rows)
        break
      case 'C':
        this.col = clamp(this.col + parsePositiveParam(body), 1, cols)
        break
      case 'D':
        this.col = clamp(this.col - parsePositiveParam(body), 1, cols)
        break
      case 'E':
        this.row = clamp(this.row + parsePositiveParam(body), 1, rows)
        this.col = 1
        break
      case 'F':
        this.row = clamp(this.row - parsePositiveParam(body), 1, rows)
        this.col = 1
        break
      case 'G':
        this.col = clamp(parsePositiveParam(body), 1, cols)
        break
      case 'd':
        this.row = clamp(parsePositiveParam(body), 1, rows)
        break
      case 's':
        if (body === '') {
          this.savedRow = this.row
          this.savedCol = this.col
        }
        break
      case 'u':
        if (body === '') {
          this.row = clamp(this.savedRow, 1, rows)
          this.col = clamp(this.savedCol, 1, cols)
        }
        break
    }
  }
}
