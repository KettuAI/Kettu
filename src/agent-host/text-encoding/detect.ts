// Tells which legacy East Asian encoding text that is not UTF-8 is in. The bytes are decoded as each
// candidate and as plain Western text, and each reading is scored by how likely its characters are
// in that language. One is taken only when it is clearly the likeliest, so a few bytes that could be
// anything stay unknown.

import type { TextEncoding } from '@shared/text-encoding'

/** The most bytes looked at, taken from the lines that are not plain ASCII. */
const SAMPLE_BYTES = 32 * 1024
/** How much likelier, in nats, a reading must be than any other: about 400 to 1. */
const MARGIN = 6
const CONTROL_SHARE = 0.01

const INVALID = Math.log(1e-5)
const ASCII = Math.log(1 / 60)
const HIGH_LETTER = Math.log(0.9 / 64)
const HIGH_OTHER = Math.log(0.1 / 64)

const SIMPLIFIED =
  '的一是不了在人有我他这中大来上个国到说们为子和你地出道也时年得就那要下以生会自着去之过家学对可她里后小么' +
  '心多天而能好都然没日于起还发成事只作当想看文无开手十用主行方又如前所本见经头面公同三已老从动两长知民样' +
  '现分将外但身些与高意进把法此实回二理美点月明其种声全工己话儿者向情部正名定女问力机给等几很业最间新什打' +
  '便位因重被走电四第门相次东政海口使教西再平真听世气信北少关并内加化由却代军产入先山五太水万市眼体别处总' +
  '才场师书比住员九笑性通目华报立马命张活难神数件安表原车白应路期叫死常提感金何更反合放做系计或司利受光王' +
  '果亲界及今京务制解各任至清物台象记边共风战干接它许八特觉望直服毛林题建南度统色字请交爱让认算论百吃义科' +
  '怎元社术结六功指思非流每青管夫连远资队跟带花快条院变联言权往展该领传近留红治决周保达办运武半候七必城父' +
  '强步完革深区即求品士转量空甚众技轻程告江语英基派满式李息写呢识极令黄德收脸钱党倒未持取设始版双历越史商' +
  '千片容研像找友孩站广改议形委早房音火际则首单据导影失拿网香似斯专石若兵弟谁校读志飞观争究包组造落视济喜' +
  '离虽坏兴切消符置获初串析参返显列错误户键值类配调试新增删除查询输存储文件态码注释函量默认启停止线程锁源' +
  '标签属编辑页按钮图标题链接登录密码验证权限服务器客端口协议块节点索引缓冲复制粘贴确取消保异常效状描述载更' +
  '接下载压缩解码库创销毁遍历循环判断条件如果否则跳继续执行完成功败检测处刷绘窗菜单选择项框滚屏幕像素颜'
const TRADITIONAL =
  '的一是不了在人有我他這中大來上個國到說們為子和你地出道也時年得就那要下以生會自著去之過家學對可她裡後小麼' +
  '心多天而能好都然沒日於起還發成事只作當想看文無開手十用主行方又如前所本見經頭面公同三已老從動兩長知民樣' +
  '現分將外但身些與高意進把法此實回二理美點月明其種聲全工己話兒者向情部正名定女問力機給等幾很業最間新什打' +
  '便位因重被走電四第門相次東政海口使教西再平真聽世氣信北少關並內加化由卻代軍產入先山五太水萬市眼體別處總' +
  '才場師書比住員九笑性通目華報立馬命張活難神數件安表原車白應路期叫死常提感金何更反合放做系計或司利受光王' +
  '果親界及今京務制解各任至清物台象記邊共風戰接它許特覺望直服題建南度統色字請交愛讓認算論百義科怎元社術結' +
  '功指思非流每青管連遠資隊帶花快條院變聯言權往展該領傳近留治決保達辦運武半候必城強步完深區即求品轉量空技' +
  '程告語英基滿式息寫識極令收錢未持取設始版雙歷商片容研像找站廣改議形委早房音則首單據導影失網似專若誰校讀' +
  '觀包組造落視離消符置獲初串析參返顯列錯誤戶鍵值類配調試增刪除查詢輸存儲檔案態碼註釋函默啟停止線程鎖源標' +
  '籤屬編輯頁按鈕圖題鏈連結登錄入密碼驗證權限服務器客戶端埠協議塊節點索引緩衝複製貼確歡迎系統帳號使用者料庫' +
  '建立銷毀迴圈判斷條件否則跳繼續執行完成功敗檢測處理視窗選單擇項目框捲螢幕顏色聯絡訊息資訊軟體程式'
const KANJI =
  '日一国会人年大十二本中長出三同時政事自行社見月分議後前民生連五発間対上部東者党地合市業内相方四定今回新' +
  '場金員九入選立開手米力学問高代明実円関決子動京全目表戦経通外最言氏現理調体化田当八六約主題下首意法不来' +
  '作性的要用制治度務強気小七成期公野協取都和統以機平総加山思家話世受区領多県続進正安設保改数記院女初北午' +
  '指権心界支第産結百派点教報済書府活原先共得解名交資予川向際査勝面委告軍文反元重近千考判認画海参売利組知' +
  '案道信策集在件団別物側任引使求所次水半品昨論計死官増係感特情投示変打男基私各始島直両朝革価式確村提運終' +
  '読込表示処理設定変更追加削除検索保存実行結果値配列関数引数戻文字列画面接続失敗成功開始終了処初期化取得' +
  '入力出力有効無効必要場合対象名前番号種類状態エラ一覧更新登録確認使用可能作成生成参照'
const HANGUL =
  '이다의는에을를가은한하고로지도서자사기인시대어나정리수해그아일전제들부과있보스장상주구조라으면원공안성' +
  '선여무비관만연경소용유중발세동국방위계생산학문게신요오우물화되니모적터내행거야미실통당없영회업개단마트' +
  '바현와간양금불결반각년재투금진작명식저외체말출입력데파읽설였습류오치합값표시함환변수객호출오류저장삭제추' +
  '음않같것할때까운러르드된될므포중분강법못또많남북등교육김박최민군심권월형배직집초급번회약감속달직접근검색록' +
  '새활성참실행화면코드테크세션줄열행테이블버튼클릭메뉴항목처사용자정보불러올바른'

interface Tier {
  chars: string
  /** The share of the language's text, ASCII left out, that these characters make up. */
  share: number
}

interface Candidate {
  encoding: TextEncoding
  /** From the likeliest to the least: a character counts in the first tier that has it. */
  tiers(): Tier[]
  /** How many other characters the encoding has. */
  rest: number
}

const chars = (from: number, to: number): string =>
  Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i)).join('')

const PUNCTUATION = '、。「」『』【】《》〈〉（）〔〕：；，．！？“”‘’…—－～·・　％＋＝／＊＃'
const FULL_WIDTH = chars(0xff01, 0xff5e)

/** The characters of the encoding's rows from `from` to `to`, two bytes each. */
function rows(encoding: TextEncoding, from: number, to: number, first = 0xa1, last = 0xfe): string {
  const bytes: number[] = []
  for (let lead = from; lead <= to; lead++) {
    for (let trail = first; trail <= last; trail++) {
      if (trail !== 0x7f) bytes.push(lead, trail)
    }
  }
  return new TextDecoder(encoding).decode(Uint8Array.from(bytes)).replaceAll('\ufffd', '')
}

const KANA: Tier[] = [
  { chars: chars(0x3041, 0x3093), share: 0.42 },
  { chars: chars(0x30a1, 0x30fc), share: 0.2 },
]

const CANDIDATES: readonly Candidate[] = [
  {
    encoding: 'gb18030',
    tiers: () => [
      { chars: SIMPLIFIED, share: 0.65 },
      { chars: PUNCTUATION, share: 0.1 },
      { chars: rows('gb18030', 0xb0, 0xd7), share: 0.22 },
      { chars: FULL_WIDTH + rows('gb18030', 0xd8, 0xf7), share: 0.02 },
    ],
    rest: 40_000,
  },
  {
    encoding: 'big5',
    tiers: () => [
      { chars: TRADITIONAL, share: 0.65 },
      { chars: PUNCTUATION, share: 0.1 },
      { chars: rows('big5', 0xa4, 0xc6, 0x40), share: 0.22 },
    ],
    rest: 10_000,
  },
  {
    encoding: 'shift_jis',
    tiers: () => [
      ...KANA,
      { chars: PUNCTUATION, share: 0.08 },
      { chars: KANJI, share: 0.2 },
      { chars: rows('shift_jis', 0x88, 0x97, 0x40, 0xfc), share: 0.08 },
      { chars: chars(0xff61, 0xff9f), share: 0.005 },
    ],
    rest: 6_000,
  },
  {
    encoding: 'euc-jp',
    tiers: () => [
      ...KANA,
      { chars: PUNCTUATION, share: 0.08 },
      { chars: KANJI, share: 0.2 },
      { chars: rows('euc-jp', 0xb0, 0xcf), share: 0.08 },
    ],
    rest: 10_000,
  },
  {
    encoding: 'euc-kr',
    tiers: () => [
      { chars: HANGUL, share: 0.72 },
      { chars: PUNCTUATION, share: 0.03 },
      { chars: rows('euc-kr', 0xb0, 0xc8), share: 0.22 },
    ],
    rest: 14_000,
  },
]

interface Model {
  encoding: TextEncoding
  decoder: InstanceType<typeof TextDecoder>
  likely: Map<string, number>
  rest: number
}

// Built once text that is not UTF-8 is met, which many projects never have.
let models: Model[] | null = null

function modelsOf(): Model[] {
  models ??= CANDIDATES.map(({ encoding, tiers, rest }) => {
    const likely = new Map<string, number>()
    let left = 1
    for (const tier of tiers()) {
      const fresh = new Set([...tier.chars].filter((char) => !likely.has(char)))
      for (const char of fresh) likely.set(char, Math.log(tier.share / fresh.size))
      left -= tier.share
    }
    return {
      encoding,
      decoder: new TextDecoder(encoding),
      likely,
      rest: Math.log(Math.max(left, 0.005) / rest),
    }
  })
  return models
}

function score(text: string, { likely, rest }: Model): number {
  let total = 0
  for (const char of text) {
    if (char < '\x80') total += ASCII
    else if (char === '\ufffd') total += INVALID
    else total += likely.get(char) ?? rest
  }
  return total
}

/** What the bytes score as Western text, or as noise: one character each, letters mostly. */
function westernScore(sample: Uint8Array): number {
  let total = 0
  for (const byte of sample) total += byte < 0x80 ? ASCII : byte < 0xc0 ? HIGH_OTHER : HIGH_LETTER
  return total
}

/**
 * The lines with bytes beyond ASCII, up to `SAMPLE_BYTES`. A line starts at a character in every
 * candidate, since none has a line feed inside one.
 */
export function sampleOf(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = []
  let size = 0
  let start = 0
  for (let i = 0; i < bytes.length && size < SAMPLE_BYTES; i++) {
    if (bytes[i] === 0x0a) start = i + 1
    if (bytes[i]! < 0x80) continue
    const feed = bytes.indexOf(0x0a, i)
    const end = feed === -1 ? bytes.length : feed + 1
    // What comes before the first such byte of a line is ASCII, so a long line can start late.
    const from = i - start > 256 ? i : start
    const part = bytes.subarray(from, Math.min(end, from + SAMPLE_BYTES - size))
    parts.push(part)
    size += part.length
    i = end - 1
    start = end
  }
  return Buffer.concat(parts)
}

/** Whether text that is not valid UTF-8 is UTF-8 all the same, with a few bytes damaged. */
function mostlyUtf8(sample: Uint8Array): boolean {
  let wide = 0
  let damaged = 0
  for (const char of new TextDecoder().decode(sample, { stream: true })) {
    if (char === '\ufffd') damaged++
    else if (char >= '\x80') wide++
  }
  return wide > damaged * 4
}

function isNoise(sample: Uint8Array): boolean {
  let control = 0
  for (const byte of sample) {
    if (byte === 0x7f || (byte < 0x20 && !(byte >= 0x09 && byte <= 0x0d) && byte !== 0x1b)) {
      control++
    }
  }
  return control > sample.length * CONTROL_SHARE
}

/** The legacy encoding of `bytes`, which are not valid UTF-8, or null when it is not clear. */
export function detectLegacyEncoding(bytes: Uint8Array): TextEncoding | null {
  const sample = sampleOf(bytes)
  if (sample.length === 0 || isNoise(sample) || mostlyUtf8(sample)) return null
  let best: TextEncoding | null = null
  let highest = westernScore(sample)
  let next = -Infinity
  for (const model of modelsOf()) {
    // Streaming, the sample may end in the middle of a character.
    const text = model.decoder.decode(sample, { stream: true })
    model.decoder.decode()
    const total = score(text, model)
    if (total > highest) {
      next = highest
      highest = total
      best = model.encoding
    } else if (total > next) next = total
  }
  return highest - next >= MARGIN ? best : null
}
