import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { spawnAgent } from './agent-process'
import {
  ChildOutputDecoder,
  codePageToEncoding,
  decodeChildOutput,
  detectWindowsFallbackEncoding,
  localeToWindowsEncoding,
  parseWindowsCodePageRegOutput,
} from './stderr-decode'

// Exact GBK bytes emitted by Chinese Windows `cmd.exe` for "命令行太长。" (Issue #7456).
const GBK_CMD_TOO_LONG = Buffer.from('c3fcc1eed0d0ccabb3a4a1a3', 'hex')
const GBK_CMD_TOO_LONG_CRLF = Buffer.from('c3fcc1eed0d0ccabb3a4a1a30d0a', 'hex')

describe('Windows code-page detection and mapping', () => {
  it('maps Windows ANSI/OEM code pages to WHATWG TextDecoder labels', () => {
    expect(codePageToEncoding(936)).toBe('gb18030')
    expect(codePageToEncoding(54936)).toBe('gb18030')
    expect(codePageToEncoding(950)).toBe('big5')
    expect(codePageToEncoding(932)).toBe('shift_jis')
    expect(codePageToEncoding(949)).toBe('euc-kr')
    expect(codePageToEncoding(866)).toBe('ibm866')
    expect(codePageToEncoding(874)).toBe('windows-874')
    expect(codePageToEncoding(1251)).toBe('windows-1251')
    expect(codePageToEncoding(1252)).toBe('windows-1252')
    expect(codePageToEncoding(65001)).toBe('utf-8')
    expect(codePageToEncoding(437)).toBeNull()
    expect(codePageToEncoding(0)).toBeNull()
  })

  it('parses reg.exe HKLM\\...\\Nls\\CodePage output in decimal or hex', () => {
    const regSz = [
      '',
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage',
      '    OEMCP    REG_SZ    936',
      '',
    ].join('\r\n')
    expect(parseWindowsCodePageRegOutput(regSz)).toBe(936)

    const regDword = '    ACP    REG_DWORD    0x3a8\r\n'
    expect(parseWindowsCodePageRegOutput(regDword)).toBe(936)
    expect(
      parseWindowsCodePageRegOutput('ERROR: The system was unable to find the key.'),
    ).toBeNull()
  })

  it('maps locale tags to standard Windows ANSI encodings', () => {
    expect(localeToWindowsEncoding('zh-CN')).toBe('gb18030')
    expect(localeToWindowsEncoding('zh_CN.UTF-8')).toBe('gb18030')
    expect(localeToWindowsEncoding('zh-TW')).toBe('big5')
    expect(localeToWindowsEncoding('zh-HK')).toBe('big5')
    expect(localeToWindowsEncoding('ja-JP')).toBe('shift_jis')
    expect(localeToWindowsEncoding('ko-KR')).toBe('euc-kr')
    expect(localeToWindowsEncoding('ru-RU')).toBe('windows-1251')
    expect(localeToWindowsEncoding('en-US')).toBe('windows-1252')
  })

  it('prefers OEMCP then ACP from registry on Windows, falling back to locale', () => {
    expect(
      detectWindowsFallbackEncoding({
        hostPlatform: 'win32',
        queryRegistry: (name) => (name === 'OEMCP' ? '    OEMCP    REG_SZ    936\r\n' : null),
        locale: 'en-US',
      }),
    ).toBe('gb18030')

    // US/Western Windows has OEMCP 437 (unmapped in WHATWG) and ACP 1252.
    expect(
      detectWindowsFallbackEncoding({
        hostPlatform: 'win32',
        queryRegistry: (name) =>
          name === 'OEMCP' ? '    OEMCP    REG_SZ    437\r\n' : '    ACP    REG_SZ    1252\r\n',
        locale: 'zh-CN',
      }),
    ).toBe('windows-1252')

    // Russian cmd.exe uses OEMCP 866 (ibm866).
    expect(
      detectWindowsFallbackEncoding({
        hostPlatform: 'win32',
        queryRegistry: (name) =>
          name === 'OEMCP' ? '    OEMCP    REG_SZ    866\r\n' : '    ACP    REG_SZ    1251\r\n',
        locale: 'ru-RU',
      }),
    ).toBe('ibm866')

    // Falls back to locale when registry lookup fails or reports 65001 (UTF-8 beta).
    expect(
      detectWindowsFallbackEncoding({
        hostPlatform: 'win32',
        queryRegistry: () => '    ACP    REG_SZ    65001\r\n',
        locale: 'zh-CN',
      }),
    ).toBe('gb18030')
  })
})

describe('decodeChildOutput and ChildOutputDecoder', () => {
  it('decodes GBK cmd.exe error bytes cleanly without replacement-character mojibake', () => {
    const decoded = decodeChildOutput(GBK_CMD_TOO_LONG_CRLF, {
      platform: 'win32',
      fallbackEncoding: 'gb18030',
    })
    expect(decoded).toBe('命令行太长。\r\n')
    expect(decoded).not.toContain('\uFFFD')
  })

  it('leaves valid UTF-8 Chinese output completely untouched', () => {
    const utf8 = Buffer.from('请配置 API key，或用 OAuth 登录一个模型厂商。\n', 'utf8')
    const decoded = decodeChildOutput(utf8, {
      platform: 'win32',
      fallbackEncoding: 'gb18030',
    })
    expect(decoded).toBe('请配置 API key，或用 OAuth 登录一个模型厂商。\n')
  })

  it('decodes mixed UTF-8 and GBK lines in the same buffer without corrupting either', () => {
    const utf8Line = Buffer.from('请配置 API key。\n', 'utf8')
    const combined = Buffer.concat([utf8Line, GBK_CMD_TOO_LONG_CRLF])
    const decoded = decodeChildOutput(combined, {
      platform: 'win32',
      fallbackEncoding: 'gb18030',
    })
    expect(decoded).toBe('请配置 API key。\n命令行太长。\r\n')
  })

  it('preserves multi-byte UTF-8 sequences split across streaming chunks', () => {
    const decoder = new ChildOutputDecoder({
      platform: 'win32',
      fallbackEncoding: 'gb18030',
    })
    const bytes = Buffer.from('请配置 API key', 'utf8')
    // Split right inside the 3-byte UTF-8 character '请' (e8 af b7).
    const part1 = decoder.push(bytes.subarray(0, 2))
    const part2 = decoder.push(bytes.subarray(2))
    const tail = decoder.flush()
    expect(part1 + part2 + tail).toBe('请配置 API key')
  })

  it('preserves GBK sequences split mid-character across streaming chunks and flushes trailing lines', () => {
    const decoder = new ChildOutputDecoder({
      platform: 'win32',
      fallbackEncoding: 'gb18030',
    })
    // Split right after the first byte 0xc3 of GBK '命' (c3 fc).
    const out1 = decoder.push(GBK_CMD_TOO_LONG.subarray(0, 1))
    const out2 = decoder.push(GBK_CMD_TOO_LONG.subarray(1, 5))
    const out3 = decoder.push(GBK_CMD_TOO_LONG.subarray(5))
    const flushed = decoder.flush()
    expect(out1 + out2 + out3 + flushed).toBe('命令行太长。')
    // Second flush is idempotent.
    expect(decoder.flush()).toBe('')
  })

  it('keeps standard UTF-8 streaming behavior on POSIX platforms', () => {
    const decoder = new ChildOutputDecoder({ platform: 'darwin' })
    const bytes = Buffer.from('你好世界\n', 'utf8')
    expect(
      decoder.push(bytes.subarray(0, 2)) + decoder.push(bytes.subarray(2)) + decoder.flush(),
    ).toBe('你好世界\n')
  })

  it('decodes raw GBK stderr in spawnAgent while keeping child.stderr in raw Buffer mode (#7456)', async () => {
    const seenStderr: string[] = []
    const rawChunks: unknown[] = []
    const spawned = spawnAgent(
      {
        command: process.execPath,
        args: ['-e', 'process.stderr.write(Buffer.from("c3fcc1eed0d0ccabb3a4a1a30d0a", "hex"))'],
        env: {},
        shell: false,
        display: { command: process.execPath, args: [], env: {} },
      },
      {
        platform: process.platform as 'darwin' | 'linux' | 'win32',
        env: {},
        cwd: os.tmpdir(),
        stderrEncoding: 'gb18030',
        onStderr: (text) => seenStderr.push(text),
      },
    )
    spawned.child.stderr?.on('data', (chunk: unknown) => rawChunks.push(chunk))
    await spawned.exited
    expect(seenStderr.join('')).toBe('命令行太长。\r\n')
    expect(rawChunks.length).toBeGreaterThan(0)
    expect(rawChunks.every((chunk) => Buffer.isBuffer(chunk))).toBe(true)
  })
})
