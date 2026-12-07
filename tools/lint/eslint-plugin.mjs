// @ts-check
// Kettu 本地 ESLint 插件：
// 1. no-color-literals：禁止渲染层字符串与模板字面量中硬编码颜色值。
// 2. no-unstable-store-selector：禁止在未包裹 useShallow 的 Zustand selector 中直接返回新分配的对象/数组/集合引用，避免 React 19 下触发 #185 无限更新循环。
import { colorLiteralMessage, findColorLiterals } from './color-literals.mjs'

/** @type {import('eslint').Rule.RuleModule} */
const noColorLiterals = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow color literals outside the token file' },
    schema: [],
    messages: { literal: '{{ message }}' },
  },
  create(context) {
    const { sourceCode } = context

    /**
     * @param {import('eslint').Rule.Node} node
     * @param {string} text the cooked or raw text that was scanned
     * @param {number} offset where `text` starts in the source, or -1 when it cannot be mapped
     */
    function check(node, text, offset) {
      for (const { index, match } of findColorLiterals(text)) {
        const loc = offset < 0 ? node.loc : sourceCode.getLocFromIndex(offset + index)
        context.report({
          node,
          loc: loc ?? node.loc ?? undefined,
          messageId: 'literal',
          data: { message: colorLiteralMessage(match) },
        })
      }
    }

    return {
      Literal(node) {
        if (typeof node.value !== 'string') return
        // The offset only maps when the source holds the value as written, without escapes.
        const raw = node.raw ?? ''
        const plain = raw.length === node.value.length + 2
        check(node, node.value, plain && node.range ? node.range[0] + 1 : -1)
      },
      TemplateElement(node) {
        check(node, node.value.raw, node.range ? node.range[0] + 1 : -1)
      },
    }
  },
}

const STORE_HOOK_RE = /^use\w*Store$/
const UNSTABLE_CONSTRUCTORS = new Set(['Set', 'Map', 'Array', 'Date'])
const UNSTABLE_ARRAY_METHODS = new Set([
  'map',
  'filter',
  'flatMap',
  'toSorted',
  'toReversed',
  'flat',
  'split',
])
const UNSTABLE_OBJECT_STATIC_METHODS = new Set(['keys', 'values', 'entries', 'fromEntries'])

/**
 * 剥离 TypeScript 类型断言与可选链外层节点，还原真实值表达式。
 * @param {any} node
 * @returns {any}
 */
function unwrapExpression(node) {
  let current = node
  while (
    current &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'ChainExpression')
  ) {
    current = current.expression
  }
  return current
}

/**
 * 检查表达式是否可能在每次调用时分配新的引用值（导致 useSyncExternalStore 快照不稳定）。
 * @param {any} raw
 * @returns {{ node: any; label: string } | null}
 */
function findUnstableReturn(raw) {
  const expr = unwrapExpression(raw)
  if (!expr) return null
  if (expr.type === 'ObjectExpression') return { node: expr, label: 'an inline object literal' }
  if (expr.type === 'ArrayExpression') return { node: expr, label: 'an inline array literal' }
  if (
    expr.type === 'NewExpression' &&
    expr.callee?.type === 'Identifier' &&
    UNSTABLE_CONSTRUCTORS.has(expr.callee.name)
  ) {
    return { node: expr, label: `new ${expr.callee.name}()` }
  }
  if (expr.type === 'ConditionalExpression') {
    return findUnstableReturn(expr.consequent) ?? findUnstableReturn(expr.alternate)
  }
  if (expr.type === 'LogicalExpression') {
    return findUnstableReturn(expr.left) ?? findUnstableReturn(expr.right)
  }
  if (
    expr.type === 'CallExpression' &&
    expr.callee?.type === 'MemberExpression' &&
    !expr.callee.computed &&
    expr.callee.property?.type === 'Identifier'
  ) {
    const prop = expr.callee.property.name
    const obj = unwrapExpression(expr.callee.object)
    if (
      obj?.type === 'Identifier' &&
      obj.name === 'Object' &&
      UNSTABLE_OBJECT_STATIC_METHODS.has(prop)
    ) {
      return { node: expr, label: `Object.${prop}()` }
    }
    if (obj?.type === 'Identifier' && obj.name === 'Array' && prop === 'from') {
      return { node: expr, label: 'Array.from()' }
    }
    if (UNSTABLE_ARRAY_METHODS.has(prop)) {
      return { node: expr, label: `.${prop}()` }
    }
  }
  return null
}

/**
 * 收集函数体顶层（不跨入嵌套函数/类）的所有 return 表达式。
 * @param {any} node
 * @param {any[]} out
 * @param {Record<string, readonly string[]>} visitorKeys
 */
function collectReturnExpressions(node, out, visitorKeys) {
  if (!node || typeof node !== 'object') return
  if (
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'ClassDeclaration' ||
    node.type === 'ClassExpression'
  ) {
    return
  }
  if (node.type === 'ReturnStatement') {
    if (node.argument) out.push(node.argument)
    return
  }
  const keys = visitorKeys[node.type] ?? []
  for (const key of keys) {
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) collectReturnExpressions(item, out, visitorKeys)
    } else if (child && typeof child === 'object') {
      collectReturnExpressions(child, out, visitorKeys)
    }
  }
}

/** @type {import('eslint').Rule.RuleModule} */
const noUnstableStoreSelector = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow returning newly allocated references directly from Zustand store selectors without useShallow (prevents React error #185)',
    },
    schema: [],
    messages: {
      unstable:
        'Store selector returns {{ label }}, which allocates a new reference on every snapshot and can trigger React error #185. Hoist a stable module-level empty constant or wrap the selector with useShallow().',
    },
  },
  create(context) {
    const visitorKeys = context.sourceCode.visitorKeys
    return {
      CallExpression(node) {
        const callee = node.callee
        let hookName = null
        if (callee.type === 'Identifier') hookName = callee.name
        else if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property.type === 'Identifier'
        ) {
          hookName = callee.property.name
        }
        if (!hookName || !STORE_HOOK_RE.test(hookName)) return

        const selector = node.arguments[0]
        if (!selector) return
        if (
          selector.type === 'CallExpression' &&
          selector.callee.type === 'Identifier' &&
          selector.callee.name === 'useShallow'
        ) {
          return
        }
        if (selector.type !== 'ArrowFunctionExpression' && selector.type !== 'FunctionExpression') {
          return
        }

        /** @type {any[]} */
        const returned = []
        if (selector.body.type !== 'BlockStatement') {
          returned.push(selector.body)
        } else {
          for (const stmt of selector.body.body) {
            collectReturnExpressions(stmt, returned, visitorKeys)
          }
        }

        for (const expr of returned) {
          const hit = findUnstableReturn(expr)
          if (hit) {
            context.report({
              node: hit.node,
              messageId: 'unstable',
              data: { label: hit.label },
            })
            break
          }
        }
      },
    }
  },
}

export const rules = {
  'no-color-literals': noColorLiterals,
  'no-unstable-store-selector': noUnstableStoreSelector,
}

export default { meta: { name: 'kettu' }, rules }
