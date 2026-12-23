import { describe, expect, it } from 'vitest'
import { encodeAs } from '../testing/encode'
import { decodePatch, decodeSides, decodeText, passedOverIn, type EncodingChoice } from './decode'

const AUTO: EncodingChoice = { file: null, project: null }
const own = (file: EncodingChoice['file']): EncodingChoice => ({ file, project: null })
const project = (value: EncodingChoice['project']): EncodingChoice => ({
  file: null,
  project: value,
})

const SAMPLES = {
  gb18030: 'public void Init() {\r\n  // 初始化数据库连接，失败时返回错误信息\r\n}\r\n',
  big5: '<p>歡迎使用本系統，請輸入您的帳號與密碼</p>\n',
  shift_jis: '// ファイルを読み込んで、データを表示する\nint main() {}\n',
  'euc-jp': '# このスクリプトは設定ファイルを読み込みます\n',
  'euc-kr': '// 파일을 읽어서 데이터를 화면에 표시합니다\n',
} as const

describe('decodeText', () => {
  it.each(Object.entries(SAMPLES))('recognizes %s', (encoding, text) => {
    expect(decodeText(encodeAs(text, encoding), AUTO)).toEqual({
      text,
      encoding,
      chosen: null,
      exact: true,
    })
  })

  it.each(Object.entries(SAMPLES))('recognizes a comment of a few words in %s', (encoding) => {
    const words = {
      gb18030: '// 获取用户列表',
      big5: '// 取得使用者資料',
      shift_jis: '// データの取得',
      'euc-jp': '// データの取得',
      'euc-kr': '// 사용자 정보',
    }[encoding]!
    expect(decodeText(encodeAs(words, encoding), AUTO)).toMatchObject({ text: words, encoding })
  })

  it('keeps UTF-8 as it is, with its byte order mark', () => {
    const text = '\ufeffconst 名字 = "é"\n'
    expect(decodeText(Buffer.from(text), AUTO)).toEqual({
      text,
      encoding: 'utf-8',
      chosen: null,
      exact: true,
    })
    expect(decodeText(Buffer.alloc(0), AUTO)).toMatchObject({ text: '', encoding: 'utf-8' })
  })

  it('reads UTF-16 by its byte order mark, and only by it', () => {
    const text = 'name = 中文\r\n'
    for (const encoding of ['utf-16le', 'utf-16be'] as const) {
      const bytes = encodeAs(`\ufeff${text}`, encoding)
      expect(decodeText(bytes, AUTO)).toMatchObject({ text, encoding })
      // A byte order mark says more than a choice made for another version of the file.
      expect(decodeText(bytes, own('gb18030'))).toMatchObject({ text, encoding })
      expect(decodeText(encodeAs(text, encoding), AUTO)).toBeNull()
      expect(decodeText(encodeAs(text, encoding), own(encoding))).toMatchObject({ text, encoding })
    }
  })

  it('takes a UTF-8 mark over the choice kept for the file (#9818)', () => {
    const text = '\ufeffHello\r\n'
    for (const encoding of ['utf-16le', 'utf-16be', 'gb18030', 'windows-1252'] as const) {
      for (const insisted of [false, true]) {
        expect(decodeText(Buffer.from(text), { ...own(encoding), insisted })).toEqual({
          text,
          encoding: 'utf-8',
          chosen: null,
          exact: true,
        })
      }
    }
  })

  it('leaves a choice the text reads badly in aside, unless it was insisted on (#9818)', () => {
    const big5 = encodeAs(SAMPLES.big5, 'big5')
    expect(decodeText(big5, own('utf-8'))).toMatchObject({
      text: SAMPLES.big5,
      encoding: 'big5',
      chosen: null,
      passedOver: 'utf-8',
    })
    expect(decodeText(big5, { ...own('utf-8'), insisted: true })).toMatchObject({
      encoding: 'utf-8',
      chosen: 'utf-8',
    })
    // A few damaged characters are not a wrong encoding, and Automatic must do better.
    const damaged = Buffer.concat([Buffer.from([0xd6, 0x0a]), Buffer.from('读取配置文件\n')])
    expect(decodeText(damaged, own('utf-8'))).toMatchObject({ chosen: 'utf-8' })
    const controls = Buffer.from('\x01\x02\x03\x04\x05\x06 ok')
    expect(decodeText(controls, own('gb18030'))).toMatchObject({ chosen: 'gb18030' })
  })

  it('never takes binary data for text', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const utf32 = Buffer.from('fffe000041000000', 'hex')
    const oddMark = Buffer.from('fffe4100420043', 'hex')
    const nulText = Buffer.concat([encodeAs(SAMPLES.gb18030, 'gb18030'), Buffer.from([0])])
    for (const bytes of [png, utf32, nulText]) {
      expect(decodeText(bytes, AUTO)).toBeNull()
      expect(decodeText(bytes, own('gb18030'))).toBeNull()
      expect(decodeText(bytes, project('gb18030'))).toBeNull()
    }
    expect(decodeText(oddMark, AUTO)).toBeNull()
    expect(decodeText(png, own('utf-16le'))).toBeNull()
  })

  it('shows noise without a NUL byte as before, never as a legacy encoding', () => {
    // A linear congruential generator, so the noise is the same in every run.
    let seed = 7
    for (let round = 0; round < 50; round++) {
      const bytes = Buffer.from(
        Array.from({ length: 600 }, () => {
          seed = (seed * 1103515245 + 12345) % 2147483648
          return 1 + ((seed >> 16) % 255)
        }),
      )
      expect(decodeText(bytes, AUTO)).toMatchObject({
        text: bytes.toString('utf8'),
        encoding: 'utf-8',
        exact: false,
      })
    }
  })

  it('does not guess from too little, or from Western text', () => {
    const cases = [
      encodeAs('中', 'gb18030'),
      Buffer.from('caf\xe9', 'latin1'),
      Buffer.from('La cr\xe9ation \xe0 \xe9t\xe9 valid\xe9e par le syst\xe8me', 'latin1'),
      Buffer.from('Gr\xf6\xdfe \xe4ndern f\xfcr sp\xe4ter, \xfcber\xfcbt', 'latin1'),
    ]
    for (const bytes of cases) {
      expect(decodeText(bytes, AUTO)).toMatchObject({
        text: bytes.toString('utf8'),
        encoding: 'utf-8',
        exact: false,
      })
    }
  })

  it('keeps UTF-8 with a damaged character as UTF-8', () => {
    const bytes = Buffer.concat([
      Buffer.from('读取配置文件并返回结果\n'),
      Buffer.from([0xd6, 0x0a]),
    ])
    expect(decodeText(bytes, AUTO)).toMatchObject({ encoding: 'utf-8', exact: false })
  })

  it('recognizes a file cut in the middle of a character', () => {
    const bytes = encodeAs(SAMPLES.gb18030.trimEnd().slice(0, -3), 'gb18030')
    const cut = bytes.subarray(0, bytes.length - 1)
    const read = decodeText(cut, AUTO)
    expect(read).toMatchObject({ encoding: 'gb18030', exact: false })
    expect(read!.text.startsWith('public void Init() {\r\n  // 初始化数据库')).toBe(true)
  })

  it('finds the text of a large file wherever it is, from a bounded sample', () => {
    const line = '// 保存用户设置\n'
    const ascii = 'const value = 1\n'.repeat(60_000)
    const text = ascii + line.repeat(3)
    expect(decodeText(encodeAs(text, 'gb18030'), AUTO)).toMatchObject({ text, encoding: 'gb18030' })
    const long = line.repeat(40_000)
    expect(decodeText(encodeAs(long, 'gb18030'), AUTO)).toMatchObject({
      text: long,
      encoding: 'gb18030',
    })
  })

  it('follows the choice made for the file, even over valid UTF-8', () => {
    const big5 = encodeAs(SAMPLES.big5, 'big5')
    expect(decodeText(big5, own('gb18030'))).toMatchObject({
      text: new TextDecoder('gb18030').decode(big5),
      encoding: 'gb18030',
      chosen: 'gb18030',
    })
    expect(decodeText(big5, { ...own('utf-8'), insisted: true })).toMatchObject({
      text: big5.toString('utf8'),
      encoding: 'utf-8',
      chosen: 'utf-8',
      exact: false,
    })
    expect(decodeText(Buffer.from('é'), own('windows-1252'))).toMatchObject({ text: 'Ã©' })
  })

  it('prefers the project choice for what is not UTF-8, where the bytes allow it', () => {
    const short = encodeAs('中', 'gb18030')
    expect(decodeText(short, project('gb18030'))).toMatchObject({ text: '中', chosen: 'gb18030' })
    expect(decodeText(Buffer.from('中文'), project('gb18030'))).toMatchObject({
      text: '中文',
      encoding: 'utf-8',
      chosen: null,
    })
    const japanese = encodeAs(SAMPLES.shift_jis, 'shift_jis')
    expect(decodeText(japanese, project('euc-kr'))).toMatchObject({
      text: SAMPLES.shift_jis,
      encoding: 'shift_jis',
      chosen: null,
    })
  })
})

describe('decodeSides', () => {
  const text = SAMPLES.gb18030
  const legacy = encodeAs(text, 'gb18030')
  const utf8 = Buffer.from(text)

  it('recognizes each side by itself', () => {
    expect(decodeSides(legacy, utf8, AUTO)).toMatchObject({
      before: { text, encoding: 'gb18030' },
      after: { text, encoding: 'utf-8' },
    })
  })

  it('leaves the side that is UTF-8 alone when the other takes the choice', () => {
    const [before, after] = [encodeAs(SAMPLES.big5, 'big5'), Buffer.from(SAMPLES.big5)]
    for (const choice of [own('big5'), project('big5')]) {
      expect(decodeSides(before, after, choice)).toMatchObject({
        before: { text: SAMPLES.big5, encoding: 'big5' },
        after: { text: SAMPLES.big5, encoding: 'utf-8' },
      })
    }
  })

  it('says when one side left the choice aside, though the other was read by it (#9818)', () => {
    const sides = decodeSides(utf8, legacy, own('utf-8'))
    expect(sides).toMatchObject({ before: { chosen: 'utf-8' }, after: { text, chosen: null } })
    expect(passedOverIn(sides)).toEqual({ passedOver: 'utf-8' })
  })

  it('reads a side with too little to tell as the other one', () => {
    expect(decodeSides(encodeAs('中', 'gb18030'), legacy, AUTO)).toMatchObject({
      before: { text: '中', encoding: 'gb18030' },
      after: { text, encoding: 'gb18030' },
    })
  })
})

describe('decodePatch', () => {
  const head = 'diff --git a/a.cs b/a.cs\n--- a/a.cs\n+++ b/a.cs\n'

  it('knows a side by its mark although the patch does not have its first line', async () => {
    const plain = `${head}@@ -9 +9 @@\n-old\n+连接\n`
    const sample = async () => Buffer.from('\ufeffclass A\n')
    expect(await decodePatch(Buffer.from(plain), own('gb18030'), sample)).toMatchObject({
      patch: plain,
      before: 'utf-8',
      after: 'utf-8',
      chosen: null,
    })
  })

  it('decodes removed and added lines by the side each is of', async () => {
    const bytes = Buffer.concat([
      Buffer.from(`${head}@@ -1,2 +1,2 @@\n x\n-`),
      encodeAs('// 初始化数据库连接', 'gb18030'),
      Buffer.from('\n+// 初始化数据库连接\n'),
    ])
    expect(await decodePatch(bytes, AUTO, async () => null)).toMatchObject({
      patch: `${head}@@ -1,2 +1,2 @@\n x\n-// 初始化数据库连接\n+// 初始化数据库连接\n`,
      before: 'gb18030',
      after: 'utf-8',
    })
  })

  it('looks at more of the file only when the lines do not say', async () => {
    const asked: string[] = []
    const sample = async (side: 'before' | 'after'): Promise<Buffer> => {
      asked.push(side)
      return encodeAs(SAMPLES.gb18030, 'gb18030')
    }
    const plain = Buffer.from(`${head}@@ -1 +1 @@\n-a\n+中文\n`)
    expect((await decodePatch(plain, AUTO, sample)).patch).toBe(plain.toString())
    expect(asked).toEqual([])
    const short = Buffer.concat([
      Buffer.from(`${head}@@ -1 +1 @@\n-a\n+`),
      encodeAs('中', 'gb18030'),
      Buffer.from('\n'),
    ])
    expect(await decodePatch(short, AUTO, sample)).toMatchObject({
      patch: `${head}@@ -1 +1 @@\n-a\n+中\n`,
      after: 'gb18030',
    })
    expect(asked).toEqual(['after'])
  })
})
