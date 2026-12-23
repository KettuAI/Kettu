// Checks a parsed template against what its component gives: a name that is not there is found when
// the theme is written or installed, with its line, not as a blank in the interface.

import { TemplateError, type Expression } from './expression'
import { COMMON_FIELDS, type ComponentSpec, type Field, type Fields } from './schema'
import type { Mixed, Template, TemplateNode } from './template'

/** What is known of a value: its field, a plain value, or nothing, which is never complained about. */
type Known = Field['type'] | 'any'
type Scope = ReadonlyMap<string, Known>

const scopeOf = (fields: Fields): [string, Known][] =>
  Object.entries(fields).map(([name, field]) => [name, field.type])

/** The first mistake of each kind of name in `template`, in the order they stand. */
export function checkTemplate(template: Template, spec: ComponentSpec): TemplateError[] {
  const found: TemplateError[] = []

  const known = (node: Expression, scope: Scope): Known => {
    switch (node.type) {
      case 'value':
        return 'any'
      case 'field': {
        const type = scope.get(node.name)
        if (type === undefined) found.push(new TemplateError('unknown-field', node.line, node.name))
        return type ?? 'any'
      }
      case 'member': {
        const of = known(node.of, scope)
        if (of === 'any') return 'any'
        if (typeof of === 'object' && 'group' in of) {
          const field = of.group[node.name]
          if (field) return field.type
        } else if (node.name === 'length') return 'number'
        found.push(
          new TemplateError('unknown-field', lineOf(node), `${path(node.of)}.${node.name}`),
        )
        return 'any'
      }
      case 'index': {
        const of = known(node.of, scope)
        known(node.at, scope)
        if (typeof of === 'object' && 'list' in of) return { group: of.list }
        return of === 'texts' ? 'text' : of === 'numbers' ? 'number' : 'any'
      }
      case 'not':
      case 'negate':
        known(node.of, scope)
        return 'any'
      case 'binary': {
        const left = known(node.left, scope)
        const right = known(node.right, scope)
        return node.op === '||' || node.op === '&&' ? (left === 'any' ? right : left) : 'any'
      }
      case 'choice': {
        known(node.when, scope)
        const yes = known(node.yes, scope)
        const no = known(node.no, scope)
        return yes === 'any' ? no : yes
      }
      case 'format':
        known(node.of, scope)
        for (const arg of node.args) known(arg, scope)
        return 'any'
    }
  }

  const all = (value: Mixed, scope: Scope): void => {
    if (typeof value === 'string') return
    for (const part of Array.isArray(value) ? value : [value as Expression]) {
      if (typeof part !== 'string') known(part, scope)
    }
  }

  const visit = (nodes: readonly TemplateNode[], scope: Scope): void => {
    for (const node of nodes) {
      if (node.type === 'text') {
        all(node.value, scope)
        continue
      }
      if (node.when) known(node.when, scope)
      if (node.action !== undefined) {
        all(node.action, scope)
        if (typeof node.action === 'string' && !Object.hasOwn(spec.actions ?? {}, node.action)) {
          found.push(new TemplateError('unknown-action', node.line, node.action))
        }
      }
      if (node.tag === 'k-each') {
        const of = known(node.attributes['of'] as Expression, scope)
        const name = (node.attributes['as'] as string | undefined) ?? 'item'
        const item: Known =
          typeof of === 'object' && 'list' in of
            ? { group: of.list }
            : of === 'texts'
              ? 'text'
              : of === 'numbers'
                ? 'number'
                : 'any'
        const inner = new Map(scope)
        inner.set(name, item).set('index', 'number').set('first', 'flag').set('last', 'flag')
        visit(node.children, inner)
        continue
      }
      for (const value of Object.values(node.attributes)) all(value, scope)
      const part = node.tag === 'k-part' ? node.attributes['name'] : undefined
      if (node.tag === 'k-part' && typeof part !== 'object') {
        if (!part || !Object.hasOwn(spec.parts ?? {}, part)) {
          found.push(new TemplateError('unknown-part', node.line, part ?? ''))
        }
      }
      visit(node.children, scope)
    }
  }

  visit(template.children, new Map([...scopeOf(COMMON_FIELDS), ...scopeOf(spec.fields)]))
  return found
}

/** What stands on a `<k-each>` beyond `of`, `as` and `k-if`, which nothing is drawn from. */
export function eachAttributes(template: Template): { name: string; line: number }[] {
  const found: { name: string; line: number }[] = []
  const visit = (nodes: readonly TemplateNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') continue
      if (node.tag === 'k-each') {
        const names = Object.keys(node.attributes).filter((name) => name !== 'of' && name !== 'as')
        if (node.action !== undefined) names.push('k-action')
        if (node.fold !== undefined) names.push('k-fold')
        for (const name of names) found.push({ name, line: node.line })
      }
      visit(node.children)
    }
  }
  visit(template.children)
  return found
}

function lineOf(node: Expression): number {
  if (node.type === 'member' || node.type === 'index') return lineOf(node.of)
  return node.type === 'field' ? node.line : 1
}

function path(node: Expression): string {
  if (node.type === 'field') return node.name
  if (node.type === 'member') return `${path(node.of)}.${node.name}`
  return node.type === 'index' ? `${path(node.of)}[]` : '…'
}
