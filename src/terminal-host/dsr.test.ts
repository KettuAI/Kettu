import { describe, expect, it } from 'vitest'
import { TerminalDsrResponder } from './dsr'

describe('TerminalDsrResponder (#4621)', () => {
  it('answers survey/v2 cursor-probe sequence with clamped terminal dimensions and restores saved cursor', () => {
    const dsr = new TerminalDsrResponder()
    // Issue #4621 实测 `gh auth login` 抓包原始字节序列：
    const probe =
      '\x1b[0;1;92m? \x1b[0m\x1b[0;1;99mAuthenticate Git with your GitHub credentials? \x1b[0m' +
      '\x1b[0;39m(Y/n) \x1b[0m\x1b[?25l\x1b7\x1b[999;999f\x1b[6n'
    expect(dsr.scan(probe, 24, 80)).toEqual(['\x1b[24;80R'])

    // DECRC (\x1b8) 恢复光标到探测前位置（55 字符后停在 1-based 第 56 列），再次查询应返回原光标位置。
    expect(dsr.scan('\x1b8\x1b[?25h\x1b[6n', 24, 80)).toEqual(['\x1b[1;56R'])
  })

  it('handles ESC/CSI DSR and HVP sequences split across arbitrary chunks', () => {
    const dsr = new TerminalDsrResponder()
    const payload = '\x1b[?25l\x1b7\x1b[999;999f\x1b[6n'
    const replies: string[] = []
    for (const ch of payload) {
      replies.push(...dsr.scan(ch, 30, 120))
    }
    expect(replies).toEqual(['\x1b[30;120R'])
  })

  it('supports DECXCPR (\\x1b[?6n), operating status (\\x1b[5n), relative moves, OSC skipping and reset', () => {
    const dsr = new TerminalDsrResponder()
    expect(
      dsr.scan('\x1b]0;gh auth login\x07\x1b[5;10H\x1b[2B\x1b[3C\x1b[?6n\x1b[5n', 24, 80),
    ).toEqual(['\x1b[?7;13R', '\x1b[0n'])

    // 缩小终端尺寸后自动钳位。
    expect(dsr.scan('\x1b[6n', 5, 8)).toEqual(['\x1b[5;8R'])

    dsr.reset()
    expect(dsr.scan('\x1b[6n', 24, 80)).toEqual(['\x1b[1;1R'])
  })
})
