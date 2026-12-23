// The text encodings a file or a diff can be shown in. They change what is shown, never the file.

/** WHATWG encoding labels. `gb18030` reads GBK and GB2312 too, which are parts of it. */
export const TEXT_ENCODINGS = [
  'utf-8',
  'gb18030',
  'big5',
  'shift_jis',
  'euc-jp',
  'euc-kr',
  'utf-16le',
  'utf-16be',
  'windows-1252',
  'windows-1251',
] as const

export type TextEncoding = (typeof TEXT_ENCODINGS)[number]

/** Their names as other programs write them, the same in every language. */
export const TEXT_ENCODING_NAMES: Readonly<Record<TextEncoding, string>> = {
  'utf-8': 'UTF-8',
  gb18030: 'GB18030 (GBK)',
  big5: 'Big5',
  shift_jis: 'Shift_JIS',
  'euc-jp': 'EUC-JP',
  'euc-kr': 'EUC-KR',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
  'windows-1252': 'Windows-1252',
  'windows-1251': 'Windows-1251',
}

export function isTextEncoding(value: unknown): value is TextEncoding {
  return (TEXT_ENCODINGS as readonly unknown[]).includes(value)
}

/** How a file's text was read; a host too old to recognize encodings leaves it out. */
export interface ShownEncoding {
  /** Null for a file shown as binary. */
  used: TextEncoding | null
  /** The user's choice that led to it, or null when it was recognized. */
  chosen: TextEncoding | null
  /** The user's choice when it was left aside, since the text read badly in it. */
  passedOver?: TextEncoding
}

/** The same for a diff, whose two sides may differ; null for a side that is missing or binary. */
export interface ShownDiffEncoding {
  before: TextEncoding | null
  after: TextEncoding | null
  chosen: TextEncoding | null
  /** The user's choice when it was left aside, since the text read badly in it. */
  passedOver?: TextEncoding
}
