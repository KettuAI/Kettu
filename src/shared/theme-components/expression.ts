// The expressions of component templates: `{cache.left | clock}`. Parsed into a plain tree when a
// theme is read and walked when a component draws; nothing here is ever turned into code.

export type TemplateErrorCode =
  | 'syntax'
  | 'unknown-tag'
  | 'unknown-attribute'
  | 'event-handler'
  | 'unclosed'
  | 'stray-close'
  | 'expression'
  | 'too-deep'
  | 'unknown-format'
  | 'unknown-field'
  | 'unknown-part'
  | 'unknown-action'
  | 'image'

/** What is wrong with a template and where: `detail` is the tag, name or expression meant. */
export class TemplateError extends Error {
  constructor(
    readonly code: TemplateErrorCode,
    readonly line: number,
    readonly detail: string,
  ) {
    super(`${code} at line ${line}: ${detail}`)
    this.name = 'TemplateError'
  }
}

export const TEMPLATE_FORMATS = [
  'percent',
  'round',
  'number',
  'tokens',
  'money',
  'bytes',
  'clock',
  'span',
  'short',
  'time',
  'date',
  'ago',
  'upper',
  'lower',
  'min',
  'max',
  'repeat',
  'pad',
  'cut',
  'join',
] as const
export type TemplateFormat = (typeof TEMPLATE_FORMATS)[number]

const BINARY = {
  '||': 3,
  '&&': 4,
  '==': 5,
  '!=': 5,
  '<': 6,
  '>': 6,
  '<=': 6,
  '>=': 6,
  '+': 7,
  '-': 7,
  '*': 8,
  '/': 8,
  '%': 8,
} as const
export type BinaryOperator = keyof typeof BINARY
const FORMAT_POWER = 1
const CHOICE_POWER = 2
const MAX_TERMS = 200

export type Expression =
  | { type: 'value'; value: string | number | boolean | null }
  | { type: 'field'; name: string; line: number }
  | { type: 'member'; of: Expression; name: string }
  | { type: 'index'; of: Expression; at: Expression }
  | { type: 'not'; of: Expression }
  | { type: 'negate'; of: Expression }
  | { type: 'binary'; op: BinaryOperator; left: Expression; right: Expression }
  | { type: 'choice'; when: Expression; yes: Expression; no: Expression }
  | { type: 'format'; name: TemplateFormat; of: Expression; args: Expression[] }

type Token = { type: 'value'; value: string | number } | { type: 'name' | 'mark'; value: string }

const TOKEN =
  /\s*(?:(\d+(?:\.\d+)?)|'([^']*)'|"([^"]*)"|([A-Za-z_]\w*)|(&&|\|\||==|!=|<=|>=|[-+*/%<>!?:().,|[\]]))/y

function tokens(source: string, line: number): Token[] {
  const out: Token[] = []
  let at = 0
  while (source.slice(at).trim() !== '') {
    TOKEN.lastIndex = at
    const match = TOKEN.exec(source)
    if (!match) throw new TemplateError('expression', line, source.trim())
    at = TOKEN.lastIndex
    const [, number, single, double, name, mark] = match
    if (number !== undefined) out.push({ type: 'value', value: Number(number) })
    else if (single !== undefined) out.push({ type: 'value', value: single })
    else if (double !== undefined) out.push({ type: 'value', value: double })
    else if (name !== undefined) out.push({ type: 'name', value: name })
    else out.push({ type: 'mark', value: mark! })
  }
  return out
}

/** Parses one expression, without its braces. `line` is where it stands in the template. */
export function parseExpression(source: string, line: number): Expression {
  const list = tokens(source, line)
  if (list.length > MAX_TERMS) throw new TemplateError('too-deep', line, source.trim().slice(0, 80))
  let at = 0
  const fail = (): never => {
    throw new TemplateError('expression', line, source.trim())
  }
  const isMark = (value: string): boolean => {
    const token = list[at]
    return token?.type === 'mark' && token.value === value
  }
  const expect = (value: string): void => {
    if (!isMark(value)) fail()
    at++
  }
  const nameToken = (): string => {
    const token = list[at++]
    return token?.type === 'name' ? token.value : fail()
  }

  const operand = (): Expression => {
    const token = list[at++]
    if (!token) return fail()
    if (token.type === 'value') return { type: 'value', value: token.value }
    if (token.type === 'mark') {
      if (token.value === '!') return { type: 'not', of: operand() }
      if (token.value === '-') return { type: 'negate', of: operand() }
      if (token.value !== '(') return fail()
      const inner = expression(0)
      expect(')')
      return inner
    }
    if (token.value === 'true') return { type: 'value', value: true }
    if (token.value === 'false') return { type: 'value', value: false }
    if (token.value === 'null') return { type: 'value', value: null }
    let node: Expression = { type: 'field', name: token.value, line }
    for (;;) {
      if (isMark('.')) {
        at++
        node = { type: 'member', of: node, name: nameToken() }
      } else if (isMark('[')) {
        at++
        node = { type: 'index', of: node, at: expression(0) }
        expect(']')
      } else return node
    }
  }

  const expression = (power: number): Expression => {
    let left = operand()
    for (;;) {
      const token = list[at]
      if (token?.type !== 'mark') return left
      if (token.value === '|') {
        if (FORMAT_POWER <= power) return left
        at++
        const name = nameToken() as TemplateFormat
        if (!TEMPLATE_FORMATS.includes(name)) {
          throw new TemplateError('unknown-format', line, name)
        }
        const args: Expression[] = []
        if (isMark('(')) {
          at++
          while (!isMark(')')) {
            args.push(expression(0))
            if (isMark(',')) at++
            else if (!isMark(')')) fail()
          }
          at++
        }
        left = { type: 'format', name, of: left, args }
      } else if (token.value === '?') {
        if (CHOICE_POWER <= power) return left
        at++
        // `:` ends this branch, so a format in it is its own; one after the other is the whole's.
        const yes = expression(0)
        expect(':')
        left = { type: 'choice', when: left, yes, no: expression(FORMAT_POWER) }
      } else if (Object.hasOwn(BINARY, token.value)) {
        const op = token.value as BinaryOperator
        if (BINARY[op] <= power) return left
        at++
        left = { type: 'binary', op, left, right: expression(BINARY[op]) }
      } else return left
    }
  }

  const parsed = expression(0)
  if (at < list.length) fail()
  return parsed
}

export type TemplateScope = Readonly<Record<string, unknown>>
export type TemplateFormats = Readonly<
  Record<TemplateFormat, (value: unknown, ...args: unknown[]) => unknown>
>

/** A value's own field: never what an object or a string inherits. */
function own(value: unknown, name: string | number): unknown {
  if (Array.isArray(value)) {
    if (name === 'length') return value.length
    return typeof name === 'number' || /^\d+$/.test(name) ? value[Number(name)] : undefined
  }
  if (typeof value === 'string') return name === 'length' ? value.length : undefined
  if (typeof value !== 'object' || value === null) return undefined
  return Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined
}

export function evaluate(
  node: Expression,
  scope: TemplateScope,
  formats: TemplateFormats,
): unknown {
  switch (node.type) {
    case 'value':
      return node.value
    case 'field':
      return own(scope, node.name)
    case 'member':
      return own(evaluate(node.of, scope, formats), node.name)
    case 'index': {
      const at = evaluate(node.at, scope, formats)
      return typeof at === 'number' || typeof at === 'string'
        ? own(evaluate(node.of, scope, formats), at)
        : undefined
    }
    case 'not':
      return !evaluate(node.of, scope, formats)
    case 'negate':
      return -Number(evaluate(node.of, scope, formats))
    case 'choice':
      return evaluate(node.when, scope, formats)
        ? evaluate(node.yes, scope, formats)
        : evaluate(node.no, scope, formats)
    case 'format':
      return formats[node.name](
        evaluate(node.of, scope, formats),
        ...node.args.map((arg) => evaluate(arg, scope, formats)),
      )
    case 'binary': {
      const left = evaluate(node.left, scope, formats)
      if (node.op === '||') return left || evaluate(node.right, scope, formats)
      if (node.op === '&&') return left && evaluate(node.right, scope, formats)
      const right = evaluate(node.right, scope, formats)
      switch (node.op) {
        case '==':
          return left === right
        case '!=':
          return left !== right
        case '<':
          return Number(left) < Number(right)
        case '>':
          return Number(left) > Number(right)
        case '<=':
          return Number(left) <= Number(right)
        case '>=':
          return Number(left) >= Number(right)
        case '+':
          return typeof left === 'number' && typeof right === 'number'
            ? left + right
            : `${text(left)}${text(right)}`
        case '-':
          return Number(left) - Number(right)
        case '*':
          return Number(left) * Number(right)
        case '/':
          return Number(left) / Number(right)
        case '%':
          return Number(left) % Number(right)
      }
    }
  }
}

/** How a value reads in text: nothing for a missing one, and never an object's own rendering. */
export function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  return ''
}
