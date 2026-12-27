// What the cells of a card's table say: numbers with their units, and states in the words models use.

const CURRENCY_TOKEN = '(?:US\\$|HK\\$|[$¥￥€£₩₹])'
const LEADING_SIGNED = new RegExp(
  `^\\s*[~≈<>]*\\s*([-−])\\s*(?:${CURRENCY_TOKEN}\\s*)?([\\d,]*\\.?\\d+)`,
)
const ANY_NUMBER = new RegExp(`([-−](?:${CURRENCY_TOKEN}\\s*)?)?([\\d,]*\\.?\\d+)`)
const LEADING_CURRENCY = new RegExp(`^[~≈<>+\\-−\\s]*(${CURRENCY_TOKEN})\\s*[+\\-−]?$`)
const UNIT_PARTS = /^((?:(?!\.\d)[^\d])*)([\d,]*\.?\d+)\s*(\D.*)?$/
const NUMERIC = new RegExp(
  `^[~≈<>]*\\s*(?:[+\\-−]\\s*(?:${CURRENCY_TOKEN})?|(?:${CURRENCY_TOKEN})\\s*[+\\-−]?)?\\s*[\\d,]*\\.?\\d+\\s*(?:%|\\p{L}{1,3}|\\p{Script=Han}{1,2}|(?:min|mins|hours?|days?|weeks?|months?|times|items|users))?$`,
  'u',
)

/** The first number in `text`, or NaN. */
export function toNumber(text: string | undefined): number {
  const raw = text ?? ''
  const match = LEADING_SIGNED.exec(raw) ?? ANY_NUMBER.exec(raw)
  if (!match) return Number.NaN
  const value = Number.parseFloat(match[2]!.replaceAll(',', ''))
  return match[1] && value !== 0 ? -value : value
}

/** A number as a card writes it: grouped, and with fewer decimals the larger it is. */
export function formatNumber(value: number, digits?: number): string {
  if (!Number.isFinite(value)) return '—'
  const size = Math.abs(value)
  if (size >= 1e9) return `${(value / 1e9).toFixed(1).replace(/\.0$/, '')}B`
  if (size >= 1e6) return `${(value / 1e6).toFixed(1).replace(/\.0$/, '')}M`
  return value.toLocaleString('en-US', {
    maximumFractionDigits: digits ?? (size < 10 ? 2 : size < 100 ? 1 : 0),
  })
}

const CURRENCY = /^(?:[$¥￥€£₩₹]|US\$|HK\$)$/

export function isCurrency(unit: string): boolean {
  return CURRENCY.test(unit)
}

/** A formatted number with its unit where that unit goes. */
export function withUnit(value: string, unit = ''): string {
  if (isCurrency(unit)) {
    return value.startsWith('-') || value.startsWith('−')
      ? `${value[0]!}${unit}${value.slice(1)}`
      : unit + value
  }
  return unit === '' || unit === '%' ? value + unit : `${value} ${unit}`
}

/** What follows the number in `text`, such as `ms` in "180 ms", or its currency prefix. */
export function unitOf(text: string | undefined): string {
  const match = UNIT_PARTS.exec(text ?? '')
  if (!match) return ''
  const trailing = match[3]?.trim() ?? ''
  if (trailing !== '') return trailing
  return LEADING_CURRENCY.exec(match[1] ?? '')?.[1] ?? ''
}

/** Whether a cell is a number with at most a short unit, so its column is one of numbers. */
export function isNumeric(text: string): boolean {
  return NUMERIC.test(text.trim())
}

/** Units in which less is better: times, sizes and places to change. */
export const LESS_IS_BETTER =
  /^(?:ms|s|sec|seconds?|min|mins|minutes?|h|hours?|days?|秒|毫秒|分|分钟|小时|天|KB|MB|GB|TB|处)$/i

export type CardState = 'ok' | 'bad' | 'warn' | 'run' | 'wait'

// The words replies use for a state, in the languages people work in most. The order matters: a
// pass that comes with a "but" is a warning, and "not passed" is no pass.
const STATE_WORDS: readonly (readonly [RegExp, CardState])[] = [
  [/^(?:通过|完成|正常|pass|ok).*(?:但|变慢|慢了|slow|\bbut\b)/i, 'warn'],
  [
    /^(?:失败|未通过|没过|没通过|不通过|出错|错误|故障|异常|失敗|エラー|不合格|실패|오류|fail|error|broken|down\b|red\b|fall[oó]|erreur|échec|échoué|fehler|fehlgeschlagen|falhou|ошибка|провал)/i,
    'bad',
  ],
  [
    /^(?:通过|完成|已完成|正常|兼容|可以|支持|成功|健康|合格|完了|正常|통과|완료|성공|정상|pass|done|ok\b|success|succeeded|healthy|complete|supported|yes\b|green\b|aprobado|completado|hecho|réussi|terminé|bestanden|fertig|erledigt|concluído|aprovado|готово|пройден|успешно)/i,
    'ok',
  ],
  [
    /^(?:警告|注意|需改|要改|不稳|部分|有风险|要注意|경고|주의|warn|caution|partial|flaky|degraded|yellow\b|advertencia|avertissement|warnung|aviso|внимание)/i,
    'warn',
  ],
  [
    /^(?:进行中|运行中|正在|実行中|진행 ?중|running|active|in[ -]?progress|doing|current|building|en curso|en cours|läuft|in arbeit|em andamento|выполняется)|^\S{1,6}中$/i,
    'run',
  ],
  [
    /^(?:等待|待|未开始|未完成|还没|没跑|跳过|未着手|保留|待機|대기|건너|pending|skip|to[ -]?do|queued|waiting|blocked|not[ -]started|not run|pendiente|en attente|à faire|ausstehend|offen|wartet|pendente|ожидает|пропущен)/i,
    'wait',
  ],
]

const MARKS: Readonly<Record<string, CardState>> = {
  '\u2705': 'ok',
  '\u2714': 'ok',
  '\u2713': 'ok',
  '\u26a0': 'warn',
  '\u274c': 'bad',
  '\u2717': 'bad',
  '\u2718': 'bad',
  '\u23f3': 'run',
  '\u{1f504}': 'run',
  '\u2b1c': 'wait',
}
const MARK =
  /^(\u2705|\u2714|\u2713|\u26a0|\u274c|\u2717|\u2718|\u23f3|\u{1f504}|\u2b1c)\ufe0f?\s*/u

/** The state a cell names, by its mark or its first word; null when it names none. */
export function stateOf(text: string | undefined): CardState | null {
  const cell = (text ?? '').trim()
  const mark = MARK.exec(cell)?.[1]
  if (mark) return MARKS[mark] ?? null
  return STATE_WORDS.find(([words]) => words.test(cell))?.[1] ?? null
}

/** A state cell without the mark in front, whose place the card's own icon takes. */
export function withoutMark(text: string): string {
  return text.trim().replace(MARK, '')
}

/** The inline Markdown of a cell as plain text. */
export function plainCell(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim()
}
