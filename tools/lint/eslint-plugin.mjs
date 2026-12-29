// @ts-check
// Kettu's local ESLint rules:
// 1. no-color-literals: no hard-coded colors in renderer strings and template literals.
// 2. no-unstable-store-selector: no Zustand selector whose snapshot is a new reference on every call,
//    which makes useSyncExternalStore loop until React throws error #185. Without useShallow that is
//    a returned object, array or collection; with useShallow, which compares one level deep with
//    Object.is, it is a new reference inside the returned object or array.
// 3. no-hook-as-state: no hook passed where React calls a function as an initializer or updater.
// 4. no-unguarded-window-contents: no use of a window's webContents in main without checking that
//    both are alive, which throws "Object has been destroyed" and ends the app.
// 5. no-raw-error-text: no caught error turned into text by hand in the renderer. A failed host
//    request rejects with a plain object, which String() shows as "[object Object]".
// 6. no-replacement-text: no text worked out at runtime as the second argument of replace() or
//    replaceAll(), which expand $&, $', $` and $$ in it, so content breaks the file it goes into.
//    It catches a variable, a call, and a template or sum holding one; a function, a written-out
//    string and a const that holds one pass. It does not see String.raw, or a replace() reached
//    through a computed name.
// 7. one-way-out: no request or socket the agent host or the daemon opens by itself, past the one
//    place that knows the proxy. It sees fetch, WebSocket and EventSource, request() and get() of
//    Node's http and https, undici, and the parts the network modules are made of.
//    child-env: no program the agent host starts without the environment that holds the proxy. It
//    sees Node's child_process called with no `env` or with the process's own, passed on under
//    another name, and `ownEnv()`, which leaves the system's proxy out. It does not see an options
//    object made elsewhere. Modules that start only this computer's own tools are left out in
//    eslint.config.mjs.
// 8. no-bare-watch: no fs.watch outside the module that ends a watch whose folder was deleted. On
//    Windows such a watch fires without end and keeps a core busy. It sees watch imported from fs
//    or fs/promises, and taken from the module as a whole, imported or required.
// 9. one-beat: nothing in the renderer that moves or counts without end by a clock of its own, which
//    has the whole window drawn on frames of its own. It sees an animation or transition that repeats
//    for Infinity, setInterval that sets a component's state, and a function that always asks for its
//    next animation frame. CSS animations need no rule: lib/loop-beat.ts finds them by itself.
//    It does not see a frame loop that can end; the GUI smoke test counts the frames of a running turn.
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
const HOOK_RE = /^use[A-Z]/
const SETTER_RE = /^set[A-Z]/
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

// Methods that return a new array, or for bind a new function, on every call.
const ALLOCATING_METHODS = new Set([
  'map',
  'filter',
  'flatMap',
  'flat',
  'slice',
  'concat',
  'toSorted',
  'toReversed',
  'toSpliced',
  'with',
  'split',
  'bind',
])
// Static methods that return a new object or array on every call.
/** @type {Record<string, Set<string>>} */
const ALLOCATING_STATICS = {
  Object: new Set(['keys', 'values', 'entries', 'fromEntries', 'groupBy']),
  Array: new Set(['from', 'of']),
}
// Array methods whose result holds the receiver's own elements, plus any the call adds.
const ELEMENT_KEEPING_METHODS = new Set([
  'filter',
  'slice',
  'sort',
  'reverse',
  'toSorted',
  'toReversed',
  'toSpliced',
  'with',
  'concat',
])
// Array methods whose result is an array, for telling an array a callback returns from a value.
const ARRAY_RESULT_METHODS = new Set([...ALLOCATING_METHODS, 'sort', 'reverse'])
ARRAY_RESULT_METHODS.delete('bind')
// Methods that put their arguments into a local array, Set or Map a selector returns.
const ADDING_METHODS = new Set(['push', 'unshift', 'splice', 'add', 'set'])
// Methods that return a string, whose slice() and concat() return strings rather than arrays.
const STRING_RESULT_METHODS = new Set([
  'join',
  'trim',
  'trimStart',
  'trimEnd',
  'toLowerCase',
  'toUpperCase',
  'padStart',
  'padEnd',
  'replace',
  'replaceAll',
  'substring',
  'normalize',
  'repeat',
  'toString',
  'toFixed',
])

/**
 * Strips TypeScript assertions and optional chains to reach the value expression.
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

/** @param {any} node */
function isFunction(node) {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression'
}

/**
 * The method name and receiver of a call such as `list.map(fn)`, or null for any other call.
 * @param {any} node
 * @returns {{ method: string; receiver: any } | null}
 */
function memberCall(node) {
  const call = unwrapExpression(node)
  if (call?.type !== 'CallExpression') return null
  const callee = unwrapExpression(call.callee)
  if (callee?.type !== 'MemberExpression' || callee.computed) return null
  if (callee.property?.type !== 'Identifier') return null
  return { method: callee.property.name, receiver: unwrapExpression(callee.object) }
}

/**
 * Whether an expression evidently holds a string. Without type information, a slice() or concat()
 * on anything else is taken for the array method.
 * @param {any} raw
 * @returns {boolean}
 */
function isStringExpression(raw) {
  const expr = unwrapExpression(raw)
  if (!expr) return false
  if (expr.type === 'Literal') return typeof expr.value === 'string'
  if (expr.type === 'TemplateLiteral') return true
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    return isStringExpression(expr.left) || isStringExpression(expr.right)
  }
  if (expr.type !== 'CallExpression') return false
  const callee = unwrapExpression(expr.callee)
  if (callee?.type === 'Identifier') return callee.name === 'String'
  const member = memberCall(expr)
  if (!member) return false
  if (member.method === 'slice' || member.method === 'concat') {
    return isStringExpression(member.receiver)
  }
  return STRING_RESULT_METHODS.has(member.method)
}

/**
 * Whether an expression may allocate a new reference on every call, which makes the
 * useSyncExternalStore snapshot unstable.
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
 * Collects every return expression of a function body, without entering nested functions or
 * classes.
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

/**
 * The expressions a function returns: its expression body, or each return of its block body.
 * @param {any} fn
 * @param {Record<string, readonly string[]>} visitorKeys
 * @returns {any[]}
 */
function returnedExpressions(fn, visitorKeys) {
  if (fn.body.type !== 'BlockStatement') return [fn.body]
  /** @type {any[]} */
  const out = []
  for (const stmt of fn.body.body) collectReturnExpressions(stmt, out, visitorKeys)
  return out
}

/**
 * Finds the variable a name refers to from a scope, as the scope chain resolves it.
 * @param {any} scope
 * @param {string} name
 * @returns {any}
 */
function findVariable(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name)
    if (variable) return variable
  }
  return null
}

/**
 * @param {any} outer
 * @param {any} inner
 */
function contains(outer, inner) {
  return outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1]
}

/**
 * The function a useShallow call wraps: an inline function, or a function declared in the same
 * file under the name it is given.
 * @param {import('eslint').SourceCode} sourceCode
 * @param {any} raw
 * @returns {any}
 */
function selectorFunction(sourceCode, raw) {
  const arg = unwrapExpression(raw)
  if (isFunction(arg)) return arg
  if (arg?.type !== 'Identifier') return null
  const def = findVariable(sourceCode.getScope(arg), arg.name)?.defs[0]
  if (def?.type === 'FunctionName') return def.node
  if (def?.type === 'Variable' && def.parent?.kind === 'const' && isFunction(def.node.init)) {
    return def.node.init
  }
  return null
}

/**
 * @typedef {{ node: any; noun: string; where: string }} ShallowHit
 */

/** @param {any} sc @param {any} call @param {Set<any>} seen */
function helperFn(sc, call, seen) {
  if (call.callee?.type !== 'Identifier' || seen.size >= 4) return null
  const fn = selectorFunction(sc, call.callee)
  return fn && !seen.has(fn) ? fn : null
}

/** @param {any} expr @param {any} sc @param {Set<any>} seen @returns {boolean} */
function helperReturnsFresh(expr, sc, seen) {
  const inner = unwrapExpression(expr)
  if (findUnstableReturn(inner)) return true
  const fn = inner?.type === 'CallExpression' ? helperFn(sc, inner, seen) : null
  if (!fn) return false
  const next = new Set([...seen, fn])
  return returnedExpressions(fn, sc.visitorKeys).some((ret) => helperReturnsFresh(ret, sc, next))
}

/**
 * Looks one level inside what a useShallow selector returns, where useShallow compares with
 * Object.is, for references the selector allocates on every call.
 * @param {import('eslint').SourceCode} sourceCode
 * @param {any} selector the selector function
 * @param {Set<any>} [seenFns]
 */
function shallowChecker(sourceCode, selector, seenFns = new Set([selector])) {
  const visitorKeys = sourceCode.visitorKeys
  /** @type {Set<any>} */
  const seenAsResult = new Set()
  /** @type {Set<any>} */
  const seenAsValue = new Set()

  /**
   * A variable declared inside the selector, with each value assigned to it as a whole.
   * @param {any} identifier
   * @param {Set<any>} seen
   * @returns {{ variable: any; values: any[] } | null}
   */
  function local(identifier, seen) {
    const variable = findVariable(sourceCode.getScope(identifier), identifier.name)
    if (!variable || seen.has(variable)) return null
    const def = variable.defs[0]
    if (def?.type !== 'Variable' || !contains(selector, def.name)) return null
    seen.add(variable)
    /** @type {any[]} */
    const values = []
    for (const ref of variable.references) {
      if (!ref.isWrite()) continue
      const parent = ref.identifier.parent
      if (parent?.type === 'VariableDeclarator' && parent.id === ref.identifier) {
        if (parent.init) values.push(parent.init)
      } else if (parent?.type === 'AssignmentExpression' && parent.left === ref.identifier) {
        values.push(parent.right)
      }
    }
    return { variable, values }
  }

  /**
   * Whether an expression is an array, so that a flatMap callback's result is spread.
   * @param {any} raw
   * @param {number} depth
   * @returns {boolean}
   */
  function isArray(raw, depth = 0) {
    const expr = unwrapExpression(raw)
    if (!expr || depth > 3) return false
    if (expr.type === 'ArrayExpression') return true
    if (expr.type === 'Identifier') {
      const variable = findVariable(sourceCode.getScope(expr), expr.name)
      const def = variable?.defs[0]
      if (def?.type !== 'Variable' || !contains(selector, def.name)) return false
      return def.node.init ? isArray(def.node.init, depth + 1) : false
    }
    const member = memberCall(expr)
    if (!member) return false
    const owner = member.receiver
    if (owner?.type === 'Identifier' && (owner.name === 'Object' || owner.name === 'Array')) {
      return owner.name === 'Array' || ['keys', 'values', 'entries'].includes(member.method)
    }
    return ARRAY_RESULT_METHODS.has(member.method)
  }

  /**
   * The label of a call that returns a new object, array or function on every call.
   * @param {any} call
   * @returns {string | null}
   */
  function allocatingCall(call) {
    const callee = unwrapExpression(call.callee)
    if (callee?.type === 'Identifier') {
      return callee.name === 'structuredClone' ? 'structuredClone()' : null
    }
    const member = memberCall(call)
    if (!member) return null
    const owner = member.receiver
    if (owner?.type === 'Identifier' && Object.hasOwn(ALLOCATING_STATICS, owner.name)) {
      return ALLOCATING_STATICS[owner.name].has(member.method)
        ? `${owner.name}.${member.method}()`
        : null
    }
    if (!ALLOCATING_METHODS.has(member.method)) return null
    if ((member.method === 'slice' || member.method === 'concat') && isStringExpression(call)) {
      return null
    }
    return `.${member.method}()`
  }

  /**
   * Whether a value inside the result is a new reference on every call.
   * @param {any} raw
   * @param {string} where
   * @returns {ShallowHit | null}
   */
  function newReference(raw, where) {
    const expr = unwrapExpression(raw)
    if (!expr) return null
    switch (expr.type) {
      case 'ObjectExpression':
        return { node: expr, noun: 'an object literal', where }
      case 'ArrayExpression':
        return { node: expr, noun: 'an array literal', where }
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
        return { node: expr, noun: 'an inline function', where }
      case 'NewExpression': {
        const name = expr.callee.type === 'Identifier' ? expr.callee.name : 'object'
        return { node: expr, noun: `new ${name}()`, where }
      }
      case 'ConditionalExpression':
        return newReference(expr.consequent, where) ?? newReference(expr.alternate, where)
      case 'LogicalExpression':
        return newReference(expr.left, where) ?? newReference(expr.right, where)
      case 'SequenceExpression':
        return newReference(expr.expressions.at(-1), where)
      case 'CallExpression': {
        const label = allocatingCall(expr)
        if (label) return { node: expr, noun: label, where }
        const fresh =
          expr.callee?.type === 'Identifier' && helperReturnsFresh(expr, sourceCode, seenFns)
        return fresh ? { node: expr, noun: `${expr.callee.name}()`, where } : null
      }
      case 'Identifier': {
        const found = local(expr, seenAsValue)
        if (!found) return null
        for (const value of found.values) {
          const hit = newReference(value, where)
          if (hit) return { node: expr, noun: `${expr.name} (${hit.noun})`, where }
        }
        return null
      }
      default:
        return null
    }
  }

  /**
   * @param {readonly any[]} elements
   * @returns {ShallowHit | null}
   */
  function elementsHit(elements) {
    for (const element of elements) {
      if (!element) continue
      const hit =
        element.type === 'SpreadElement'
          ? resultHit(element.argument)
          : newReference(element, 'as an array element')
      if (hit) return hit
    }
    return null
  }

  /**
   * A value a flatMap callback returns: an array is spread into the result, anything else is one
   * element of it.
   * @param {any} raw
   * @param {string} where
   * @returns {ShallowHit | null}
   */
  function flattenedHit(raw, where) {
    const expr = unwrapExpression(raw)
    if (!expr) return null
    if (expr.type === 'ConditionalExpression') {
      return flattenedHit(expr.consequent, where) ?? flattenedHit(expr.alternate, where)
    }
    if (expr.type === 'LogicalExpression') {
      return flattenedHit(expr.left, where) ?? flattenedHit(expr.right, where)
    }
    return isArray(expr) ? resultHit(expr) : newReference(expr, where)
  }

  /**
   * @param {any} raw the callback of map, flatMap or Array.from
   * @param {string} label
   * @param {boolean} flatten
   * @returns {ShallowHit | null}
   */
  function callbackHit(raw, label, flatten) {
    const fn = unwrapExpression(raw)
    if (!isFunction(fn)) return null
    const where = `from each ${label} callback`
    for (const returned of returnedExpressions(fn, visitorKeys)) {
      const hit = flatten ? flattenedHit(returned, where) : newReference(returned, where)
      if (hit) return hit
    }
    return null
  }

  /**
   * The elements of an array a call returns.
   * @param {any} call
   * @returns {ShallowHit | null}
   */
  function callResultHit(call) {
    const member = memberCall(call)
    if (!member) return null
    const { method, receiver } = member
    if (receiver?.type === 'Identifier' && receiver.name === 'Object') {
      return method === 'entries'
        ? { node: call, noun: 'Object.entries() pairs', where: 'as array elements' }
        : null
    }
    if (receiver?.type === 'Identifier' && receiver.name === 'Array') {
      if (method === 'of') return elementsHit(call.arguments)
      if (method !== 'from') return null
      if (call.arguments.length > 1) return callbackHit(call.arguments[1], 'Array.from()', false)
      return call.arguments[0] ? resultHit(call.arguments[0]) : null
    }
    if (method === 'map') return callbackHit(call.arguments[0], '.map()', false)
    if (method === 'flatMap') return callbackHit(call.arguments[0], '.flatMap()', true)
    if (method === 'flat') {
      if (memberCall(receiver)?.method === 'map') {
        return callbackHit(receiver.arguments[0], '.map()', true)
      }
      if (receiver?.type !== 'ArrayExpression') return null
      for (const element of receiver.elements) {
        const hit =
          element?.type === 'SpreadElement'
            ? resultHit(element.argument)
            : flattenedHit(element, 'as an array element')
        if (hit) return hit
      }
      return null
    }
    if (!ELEMENT_KEEPING_METHODS.has(method)) return null
    const kept = resultHit(receiver)
    if (kept) return kept
    if (method === 'concat') {
      for (const arg of call.arguments) {
        const hit = isArray(arg) ? resultHit(arg) : newReference(arg, 'as an array element')
        if (hit) return hit
      }
    }
    if (method === 'with' && call.arguments[1]) {
      return newReference(call.arguments[1], 'as an array element')
    }
    if (method === 'toSpliced') return elementsHit(call.arguments.slice(2))
    return null
  }

  /**
   * What a local array, object, Set or Map the selector returns is filled with.
   * @param {any} identifier
   * @returns {ShallowHit | null}
   */
  function localResultHit(identifier) {
    const found = local(identifier, seenAsResult)
    if (!found) return null
    for (const value of found.values) {
      const hit = resultHit(value)
      if (hit) return hit
    }
    for (const ref of found.variable.references) {
      const member = ref.identifier.parent
      if (member?.type !== 'MemberExpression' || member.object !== ref.identifier) continue
      const use = member.parent
      /** @type {ShallowHit | null} */
      let hit = null
      if (
        use?.type === 'CallExpression' &&
        use.callee === member &&
        !member.computed &&
        member.property.type === 'Identifier' &&
        ADDING_METHODS.has(member.property.name)
      ) {
        const name = member.property.name
        if (name === 'set') {
          hit = use.arguments[1] ? newReference(use.arguments[1], 'as a Map value') : null
        } else {
          hit = elementsHit(name === 'splice' ? use.arguments.slice(2) : use.arguments)
        }
      } else if (use?.type === 'AssignmentExpression' && use.left === member) {
        hit = newReference(use.right, 'as a property value')
      }
      if (hit) return hit
    }
    return null
  }

  /**
   * What the selector returns, looked at one level deep.
   * @param {any} raw
   * @returns {ShallowHit | null}
   */
  function resultHit(raw) {
    const expr = unwrapExpression(raw)
    if (!expr) return null
    switch (expr.type) {
      case 'ConditionalExpression':
        return resultHit(expr.consequent) ?? resultHit(expr.alternate)
      case 'LogicalExpression':
        return resultHit(expr.left) ?? resultHit(expr.right)
      case 'SequenceExpression':
        return resultHit(expr.expressions.at(-1))
      case 'ObjectExpression':
        for (const prop of expr.properties) {
          const hit =
            prop.type === 'SpreadElement'
              ? resultHit(prop.argument)
              : prop.kind === 'init'
                ? newReference(prop.value, 'as a property value')
                : null
          if (hit) return hit
        }
        return null
      case 'ArrayExpression':
        return elementsHit(expr.elements)
      case 'CallExpression': {
        const hit = callResultHit(expr)
        if (hit) return hit
        const fn = helperFn(sourceCode, expr, seenFns)
        if (!fn) return null
        const nested = shallowChecker(sourceCode, fn, new Set([...seenFns, fn]))
        return (
          returnedExpressions(fn, visitorKeys)
            .map((r) => nested.resultHit(r))
            .find(Boolean) ?? null
        )
      }
      case 'Identifier':
        return localResultHit(expr)
      default:
        return null
    }
  }

  return { resultHit }
}

/** @type {import('eslint').Rule.RuleModule} */
const noUnstableStoreSelector = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow Zustand store selectors whose snapshot is a new reference on every call (prevents React error #185)',
    },
    schema: [],
    messages: {
      unstable:
        'Store selector returns {{ label }}, which allocates a new reference on every snapshot and can trigger React error #185. Hoist a stable module-level empty constant or wrap the selector with useShallow().',
      unstableShallow:
        'useShallow selector returns {{ noun }} {{ where }}, a new reference on every call. useShallow compares only one level deep with Object.is, so the snapshot never settles and can trigger React error #185. Return primitives or values already in the store, or derive the value with useMemo outside the selector.',
    },
  },
  create(context) {
    const { sourceCode } = context
    const visitorKeys = sourceCode.visitorKeys

    /** @param {any} node the useShallow call */
    function checkShallowSelector(node) {
      const selector = selectorFunction(sourceCode, node.arguments[0])
      if (!selector) return
      const checker = shallowChecker(sourceCode, selector)
      for (const returned of returnedExpressions(selector, visitorKeys)) {
        const hit = checker.resultHit(returned)
        if (hit) {
          context.report({
            node: hit.node,
            messageId: 'unstableShallow',
            data: { noun: hit.noun, where: hit.where },
          })
          return
        }
      }
    }

    return {
      CallExpression(node) {
        const callee = node.callee
        if (callee.type === 'Identifier' && callee.name === 'useShallow') {
          checkShallowSelector(node)
          return
        }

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

        // A useShallow selector is checked where its own call is visited.
        const selector = node.arguments[0]
        if (!isFunction(selector)) return

        for (const expr of returnedExpressions(selector, visitorKeys)) {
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

/** @type {import('eslint').Rule.RuleModule} */
const noHookAsState = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow passing a hook as a state value, where React calls a function as an initializer or updater',
    },
    schema: [],
    messages: {
      hookAsState:
        'Hook {{ name }} is passed to {{ callee }}() as a state value, {{ effect }}. Call the hook at the top level and keep its result, or pass () => {{ name }} to keep the function itself.',
    },
  },
  create(context) {
    /**
     * @param {any} arg
     * @param {string} callee
     * @param {string} effect
     */
    function check(arg, callee, effect) {
      const expr = unwrapExpression(arg)
      if (expr?.type !== 'Identifier' || !HOOK_RE.test(expr.name)) return
      context.report({
        node: expr,
        messageId: 'hookAsState',
        data: { name: expr.name, callee, effect },
      })
    }

    return {
      CallExpression(node) {
        const callee = node.callee
        let name = null
        if (callee.type === 'Identifier') name = callee.name
        else if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.object.type === 'Identifier' &&
          callee.object.name === 'React' &&
          callee.property.type === 'Identifier'
        ) {
          name = callee.property.name
        }
        if (!name) return
        if (name === 'useState') {
          check(node.arguments[0], name, 'which calls it as the lazy initializer')
        } else if (name === 'useReducer') {
          check(node.arguments[1], name, 'which keeps the hook itself as state')
          check(node.arguments[2], name, 'which calls it as the initializer')
        } else if (callee.type === 'Identifier' && SETTER_RE.test(name)) {
          check(node.arguments[0], name, 'which calls a function it is given as an updater')
        }
      },
    }
  },
}

// Registering a listener is plain JavaScript, which a destroyed page does not reject.
const LISTENER_METHODS = new Set(['on', 'once', 'off', 'setWindowOpenHandler'])
// A view's page, which is not a window's: the browser's tabs and overlay own and check those.
const VIEW_NAME_RE = /view$/i

/** @type {import('eslint').Rule.RuleModule} */
const noUnguardedWindowContents = {
  meta: {
    type: 'problem',
    docs: {
      description: "Disallow using a window's webContents without checking that both are alive",
    },
    schema: [],
    messages: {
      unguarded:
        'A window can outlive its webContents, and using either once destroyed throws and ends the app. Read it with liveContents(window) from src/main/live-contents.ts, or keep it in a const as the window is created.',
    },
  },
  create(context) {
    return {
      /** @param {any} node */
      MemberExpression(node) {
        if (node.computed || node.property.name !== 'webContents') return
        const owner = unwrapExpression(node.object)
        const name = owner?.type === 'MemberExpression' ? owner.property.name : owner?.name
        if (typeof name === 'string' && VIEW_NAME_RE.test(name)) return
        let child = node
        let parent = node.parent
        while (
          parent.type === 'ChainExpression' ||
          parent.type === 'TSNonNullExpression' ||
          parent.type === 'TSAsExpression'
        ) {
          child = parent
          parent = parent.parent
        }
        if (parent.type === 'VariableDeclarator' && parent.init === child) return
        if (
          parent.type === 'MemberExpression' &&
          parent.object === child &&
          !parent.computed &&
          LISTENER_METHODS.has(parent.property.name)
        ) {
          return
        }
        context.report({ node, messageId: 'unguarded' })
      },
    }
  },
}

/**
 * Whether a name is bound to what was thrown or rejected: a catch clause's parameter, or the first
 * parameter of a callback given to `.catch()` or as the second argument of `.then()`.
 * @param {any} variable
 */
function isCaught(variable) {
  const def = variable?.defs[0]
  if (def?.type === 'CatchClause') return def.node.param === def.name
  if (def?.type !== 'Parameter' || !isFunction(def.node)) return false
  if (def.node.params[0] !== def.name) return false
  const call = def.node.parent
  if (call?.type !== 'CallExpression') return false
  const method = memberCall(call)?.method
  return (
    (method === 'catch' && call.arguments[0] === def.node) ||
    (method === 'then' && call.arguments[1] === def.node)
  )
}

/**
 * What an expression turns into text: `x` of `String(x)`, `x.toString()`, `${x}` alone and
 * `'' + x`, or null for any other expression.
 * @param {any} raw
 * @returns {any}
 */
function stringified(raw) {
  const expr = unwrapExpression(raw)
  if (expr?.type === 'TemplateLiteral') {
    return expr.expressions.length === 1 ? unwrapExpression(expr.expressions[0]) : null
  }
  if (expr?.type === 'BinaryExpression' && expr.operator === '+') {
    return isStringExpression(expr.left) ? unwrapExpression(expr.right) : null
  }
  if (expr?.type !== 'CallExpression') return null
  const callee = unwrapExpression(expr.callee)
  if (callee?.type === 'Identifier' && callee.name === 'String') {
    return unwrapExpression(expr.arguments[0])
  }
  const member = memberCall(expr)
  return member?.method === 'toString' ? member.receiver : null
}

/** @type {import('eslint').Rule.RuleModule} */
const noRawErrorText = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow turning a caught error into text without errorMessage' },
    schema: [],
    messages: {
      raw: 'A failed host request rejects with a plain object, which this shows as "[object Object]". Use errorMessage(error) from @renderer/lib/host, errorLogSummary(error) in a log line, or formatPortErrorMessage(error) from @shared/port-rpc on a page that cannot load the window\'s strings.',
    },
  },
  create(context) {
    const { sourceCode } = context
    /** Fallbacks reported with the conditional they are in. @type {Set<any>} */
    const reported = new Set()

    /** @param {any} node @param {any} raw */
    function checkText(node, raw) {
      const value = unwrapExpression(raw)
      if (value?.type !== 'Identifier' || reported.has(value)) return
      if (!isCaught(findVariable(sourceCode.getScope(value), value.name))) return
      context.report({ node, messageId: 'raw' })
    }

    return {
      // `x instanceof Error ? x.message : String(x)`, whatever x is.
      /** @param {any} node */
      ConditionalExpression(node) {
        const test = unwrapExpression(node.test)
        if (test.type !== 'BinaryExpression' || test.operator !== 'instanceof') return
        if (test.right.type !== 'Identifier' || test.right.name !== 'Error') return
        const subject = sourceCode.getText(unwrapExpression(test.left))
        let shown = unwrapExpression(node.consequent)
        if (shown.type === 'LogicalExpression') shown = unwrapExpression(shown.left)
        if (shown.type !== 'MemberExpression' || shown.property.name !== 'message') return
        if (sourceCode.getText(unwrapExpression(shown.object)) !== subject) return
        const fallback = stringified(node.alternate)
        if (!fallback || sourceCode.getText(fallback) !== subject) return
        reported.add(fallback)
        context.report({ node, messageId: 'raw' })
      },
      CallExpression(node) {
        const value = stringified(node)
        if (value) checkText(node, value)
      },
      TemplateLiteral(node) {
        if (node.parent.type === 'TaggedTemplateExpression') return
        for (const expression of node.expressions) checkText(expression, expression)
      },
      BinaryExpression(node) {
        if (node.operator !== '+') return
        if (isStringExpression(node.left)) checkText(node.right, node.right)
        if (isStringExpression(node.right)) checkText(node.left, node.left)
      },
    }
  },
}

/** The words of a class list as far as they are written out: strings, templates, `cn(…)`, a choice. */
/** @param {any} node @returns {string} */
function writtenClasses(node) {
  switch (node?.type) {
    case 'Literal':
      return typeof node.value === 'string' ? node.value : ''
    case 'JSXExpressionContainer':
      return writtenClasses(node.expression)
    case 'TemplateLiteral':
      return [
        ...node.quasis.map((/** @type {any} */ part) => part.value.cooked),
        ...node.expressions.map(writtenClasses),
      ].join(' ')
    case 'ConditionalExpression':
      return `${writtenClasses(node.consequent)} ${writtenClasses(node.alternate)}`
    case 'LogicalExpression':
      return writtenClasses(node.right)
    case 'CallExpression':
      return node.arguments.map(writtenClasses).join(' ')
    default:
      return ''
  }
}

/** One ring, bar, spinner and segmented control for the whole app, so a theme changes all of them. */
/** @type {import('eslint').Rule.RuleModule} */
const sharedParts = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      ring: 'A ring that fills is Ring or StepRing from @renderer/components/ui/ring, so it looks the same everywhere and a theme can redraw it.',
      bar: 'A bar that fills is Bar from @renderer/components/ui/bar, so it looks the same everywhere and a theme can redraw it.',
      spinner:
        'A spinner is Spinner or RingSpinner from @renderer/components/ui/spinner, and a refresh icon that turns is RefreshIcon from @renderer/components/refresh-icon, so they look the same everywhere and a theme can redraw them.',
      segmented:
        'A choice between segments is SegmentedControl from @renderer/components/affect/segmented-control, or from @renderer/components/segmented-control where segments wrap or have tooltips, so it looks the same everywhere and a theme can redraw it.',
    },
  },
  create(context) {
    return {
      /** @param {any} node */
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier' || !/^[a-z]/.test(node.name.name)) return
        /** @param {string} name */
        const attribute = (name) =>
          node.attributes.find((/** @type {any} */ item) => item.name?.name === name)?.value
        /** @param {string} name */
        const word = (name) => {
          const value = attribute(name)
          return value?.type === 'Literal' ? value.value : undefined
        }
        const dash = attribute('strokeDasharray')
        // The parts of a donut chart start where the one before ends, by an offset.
        if (
          node.name.name === 'circle' &&
          dash?.type === 'JSXExpressionContainer' &&
          dash.expression.type !== 'Literal' &&
          !attribute('strokeDashoffset')
        ) {
          context.report({ node, messageId: 'ring' })
        }
        if (word('role') === 'progressbar') context.report({ node, messageId: 'bar' })
        const classes = writtenClasses(attribute('className'))
        if (/(?:^|[\s:])animate-spin(?:\s|$)/.test(classes)) {
          context.report({ node, messageId: 'spinner' })
        }
        if (
          /^(?:radiogroup|tablist|group)$/.test(word('role') ?? '') &&
          /(?:^|[\s_-])seg(?:s|ment(?:s|ed)?)?(?:[\s_-]|$)/.test(classes)
        ) {
          context.report({ node, messageId: 'segmented' })
        }
      },
    }
  },
}

/**
 * What a replace() call puts in, when it is a text only known at runtime.
 * @param {any} argument
 * @param {import('eslint').Scope.Scope} scope
 * @returns {boolean}
 */
function isRuntimeText(argument, scope) {
  const node = unwrapExpression(argument)
  switch (node?.type) {
    case 'Literal':
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return false
    case 'TemplateLiteral':
      return node.expressions.some((/** @type {any} */ part) => isRuntimeText(part, scope))
    case 'BinaryExpression':
      return isRuntimeText(node.left, scope) || isRuntimeText(node.right, scope)
    case 'ConditionalExpression':
      return isRuntimeText(node.consequent, scope) || isRuntimeText(node.alternate, scope)
    case 'Identifier': {
      /** @type {import('eslint').Scope.Scope | null} */
      let at = scope
      while (at && !at.set.has(node.name)) at = at.upper
      const variable = at?.set.get(node.name)
      // A global such as encodeURIComponent is a function.
      if (!variable || variable.defs.length === 0) return false
      const [def] = variable.defs
      if (def?.type === 'FunctionName') return false
      if (def?.type !== 'Variable' || def.parent?.kind !== 'const' || !def.node.init) return true
      if (def.node.id.type !== 'Identifier') return true
      return isRuntimeText(def.node.init, variable.scope)
    }
    default:
      return true
  }
}

/** @type {import('eslint').Rule.RuleModule} */
const noReplacementText = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      text: "replace() expands $&, $' and $$ in the text it puts in. Pass a function: replace(pattern, () => text).",
    },
  },
  create(context) {
    return {
      /** @param {any} node */
      CallExpression(node) {
        const callee = unwrapExpression(node.callee)
        if (
          callee.type !== 'MemberExpression' ||
          callee.computed ||
          !/^replace(?:All)?$/.test(callee.property.name) ||
          node.arguments.length !== 2
        ) {
          return
        }
        const text = node.arguments[1]
        if (isRuntimeText(text, context.sourceCode.getScope(node))) {
          context.report({ node: text, messageId: 'text' })
        }
      },
    }
  },
}

// What only the network modules may import, since each takes a proxy without knowing the settings.
const PROXY_PARTS = new Set(['proxyFetch', 'createProxyAgent', 'resolveProxyForUrl'])
const NETWORK_GLOBALS = new Set(['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest'])
const HTTP_MODULES = new Set(['node:http', 'node:https', 'node:http2', 'http', 'https', 'http2'])
const HTTP_CALLS = new Set(['request', 'get', 'connect'])

/** @type {import('eslint').Rule.RuleModule} */
const oneWayOut = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      past: '{{ name }} goes out past the proxy. Take a fetch from HostNetwork in src/agent-host/network.ts, hostFetch, or proxiedFetch in the daemon.',
    },
  },
  create(context) {
    /** @param {any} node @param {string} name */
    const report = (node, name) => context.report({ node, messageId: 'past', data: { name } })
    /** @param {any} node */
    const inType = (node) => /^TS(?:TypeQuery|QualifiedName)$/.test(node.parent?.type ?? '')
    /** The names this file has for Node's http modules. @type {Set<string>} */
    const clients = new Set()
    return {
      /** @param {any} node */
      ImportDeclaration(node) {
        if (node.importKind === 'type') return
        const from = String(node.source.value)
        if (from === 'undici') report(node, from)
        for (const part of node.specifiers) {
          if (part.importKind === 'type') continue
          const name = part.type === 'ImportSpecifier' ? part.imported.name : null
          if (HTTP_MODULES.has(from)) {
            if (name === null || name === 'default') clients.add(part.local.name)
            else if (HTTP_CALLS.has(name)) report(part, name)
          } else if (name !== null && PROXY_PARTS.has(name)) report(part, name)
          else if (from === 'ws' && (name === null || name === 'WebSocket')) {
            for (const variable of context.sourceCode.getDeclaredVariables(part)) {
              for (const { identifier } of variable.references) {
                const { parent } = /** @type {any} */ (identifier)
                if (parent.type === 'NewExpression' && parent.callee === identifier) {
                  report(parent, 'WebSocket')
                }
              }
            }
          }
        }
      },
      /** @param {any} node */
      MemberExpression(node) {
        if (inType(node) || node.object.type !== 'Identifier') return
        const name = node.computed ? node.property.value : node.property.name
        const { name: object } = node.object
        if (clients.has(object) && HTTP_CALLS.has(name)) report(node, `${object}.${name}`)
        if ((object === 'globalThis' || object === 'global') && NETWORK_GLOBALS.has(name)) {
          report(node, name)
        }
      },
      'Program:exit'() {
        // Names no scope of the file declares are globals.
        const { globalScope } = context.sourceCode.scopeManager ?? {}
        const uses = [
          ...(globalScope?.through ?? []),
          ...(globalScope?.variables ?? [])
            .filter((variable) => variable.defs.length === 0)
            .flatMap((variable) => variable.references),
        ]
        for (const identifier of new Set(uses.map((use) => use.identifier))) {
          const { name } = /** @type {any} */ (identifier)
          if (NETWORK_GLOBALS.has(name) && !inType(identifier)) report(identifier, name)
        }
      },
    }
  },
}

const CHILD_MODULES = new Set(['child_process', 'node:child_process'])
const CHILD_CALLS = new Set([
  'exec',
  'execFile',
  'execFileSync',
  'execSync',
  'fork',
  'spawn',
  'spawnSync',
])

/** @type {import('eslint').Rule.RuleModule} */
const childEnv = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      bare: 'This program starts without the proxy. Give it `env` from EnvironmentService.agentEnv(), after ready().',
      own: 'ownEnv() leaves the system proxy out and is only for the requests of HostNetwork. Use agentEnv().',
    },
  },
  create(context) {
    /** The names this file has for child_process and its functions. @type {Set<string>} */
    const modules = new Set()
    /** @type {Set<string>} */
    const starts = new Set()
    /** @param {any} node */
    const nameOf = (node) => (node.computed ? node.property.value : node.property.name)
    /** @param {any} node @returns {boolean} */
    const isStart = (node) =>
      node?.type === 'Identifier'
        ? starts.has(node.name)
        : node?.type === 'MemberExpression' &&
          modules.has(node.object.name) &&
          CHILD_CALLS.has(nameOf(node))
    /** Whether a part of an expression is the process's own environment. @param {any} node */
    const ownProcess = (node) =>
      /\bprocess\s*(?:\.\s*env\b(?!\s*[.[])|\[)/.test(context.sourceCode.getText(node))
    return {
      /** @param {any} node */
      ImportDeclaration(node) {
        if (node.importKind === 'type' || !CHILD_MODULES.has(node.source.value)) return
        for (const part of node.specifiers) {
          if (part.importKind === 'type') continue
          if (part.type !== 'ImportSpecifier') modules.add(part.local.name)
          else if (CHILD_CALLS.has(part.imported.name)) starts.add(part.local.name)
        }
      },
      /** @param {any} node */
      CallExpression(node) {
        if (node.callee.type === 'MemberExpression' && nameOf(node.callee) === 'ownEnv') {
          context.report({ node, messageId: 'own' })
        }
        // One handed to promisify() is called where this cannot see it.
        for (const argument of node.arguments) {
          if (isStart(argument)) context.report({ node: argument, messageId: 'bare' })
        }
        if (!isStart(node.callee)) return
        const words = node.arguments.slice(1)
        const options = words.find((/** @type {any} */ part) => part.type === 'ObjectExpression')
        if (!options) {
          // Options under a name are made elsewhere; a call with none at all has no environment.
          const named = words.some(
            (/** @type {any} */ part, /** @type {number} */ index) =>
              index > 0 && /^(?:Identifier|MemberExpression|CallExpression)$/.test(part.type),
          )
          if (!named) context.report({ node, messageId: 'bare' })
          return
        }
        const env = options.properties.find(
          (/** @type {any} */ part) => part.type === 'Property' && part.key.name === 'env',
        )
        const spread = options.properties.some(
          (/** @type {any} */ part) => part.type === 'SpreadElement',
        )
        if (env ? ownProcess(env.value) : !spread) context.report({ node, messageId: 'bare' })
      },
    }
  },
}

const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises'])

/** @type {import('eslint').Rule.RuleModule} */
const noBareWatch = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      bare: 'On Windows fs.watch never stops firing for a deleted folder. Use watchUntilGone from src/agent-host/watch-until-gone.ts.',
    },
  },
  create(context) {
    /** The names this file has for a whole fs module. @type {Set<string>} */
    const modules = new Set()
    /** @param {any} node */
    const report = (node) => context.report({ node, messageId: 'bare' })
    /** @param {any} node @returns {boolean} whether it gives an fs module, or its promises */
    const isModule = (node) => {
      if (node?.type === 'Identifier') return modules.has(node.name)
      if (node?.type === 'AwaitExpression') return isModule(node.argument)
      if (node?.type === 'ImportExpression') return FS_MODULES.has(node.source.value)
      if (node?.type === 'CallExpression') {
        return node.callee.name === 'require' && FS_MODULES.has(node.arguments[0]?.value)
      }
      return (
        node?.type === 'MemberExpression' &&
        (nameOf(node) === 'promises' || nameOf(node) === 'default') &&
        isModule(node.object)
      )
    }
    /** @param {any} node */
    const nameOf = (node) => (node.computed ? node.property.value : node.property.name)
    return {
      /** @param {any} node */
      ImportDeclaration(node) {
        if (node.importKind === 'type' || !FS_MODULES.has(node.source.value)) return
        for (const part of node.specifiers) {
          if (part.importKind === 'type') continue
          const name = part.type === 'ImportSpecifier' ? part.imported.name : null
          if (name === 'watch') report(part)
          else if (name === null || name === 'default' || name === 'promises') {
            modules.add(part.local.name)
          }
        }
      },
      /** @param {any} node */
      ExportNamedDeclaration(node) {
        if (node.exportKind === 'type' || !FS_MODULES.has(node.source?.value)) return
        for (const part of node.specifiers) if (part.local.name === 'watch') report(part)
      },
      /** @param {any} node */
      VariableDeclarator(node) {
        if (!isModule(node.init)) return
        if (node.id.type === 'Identifier') modules.add(node.id.name)
        if (node.id.type !== 'ObjectPattern') return
        for (const part of node.id.properties) {
          if (part.type === 'Property' && part.key.name === 'watch') report(part)
        }
      },
      /** @param {any} node */
      MemberExpression(node) {
        if (nameOf(node) === 'watch' && isModule(node.object)) report(node)
      },
    }
  },
}

/** @type {import('eslint').Rule.RuleModule} */
const oneBeat = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep what moves or counts without end to the shared beat' },
    schema: [],
    messages: {
      endless:
        'This repeats without end by its own clock. Use a CSS animation, which lib/loop-beat.ts keeps to the beat.',
      timer:
        'A clock on screen ticks on the beat: use setBeatInterval from lib/beat, or useSeconds.',
      frames: "This draws without end at the display's rate. Use nextLoopFrame from lib/beat.",
    },
  },
  create(context) {
    /** @param {any} callee @param {string} name */
    const calls = (callee, name) =>
      callee.name === name ||
      (callee.type === 'MemberExpression' &&
        /^(window|globalThis)$/.test(callee.object.name) &&
        callee.property.name === name)
    /** Whether a function's own body calls a state setter. @param {any} fn */
    const setsState = (fn) => {
      const body = fn.body.type === 'BlockStatement' ? fn.body.body : [fn.body]
      return body.some((/** @type {any} */ part) => {
        const call = part.type === 'ExpressionStatement' ? part.expression : part
        return call.type === 'CallExpression' && SETTER_RE.test(call.callee.name ?? '')
      })
    }
    /** The function an argument is or names. @param {any} node @returns {any} */
    const functionOf = (node) => {
      if (/^(Arrow)?FunctionExpression$/.test(node?.type)) return node
      if (node?.type !== 'Identifier') return null
      let scope = /** @type {any} */ (context.sourceCode.getScope(node))
      while (scope && !scope.set.has(node.name)) scope = scope.upper
      const definition = scope?.set.get(node.name)?.defs[0]?.node
      if (definition?.type === 'FunctionDeclaration') return definition
      const init = definition?.init
      return /^(Arrow)?FunctionExpression$/.test(init?.type) ? init : null
    }
    return {
      /** @param {any} node */
      Property(node) {
        const name = node.key.name ?? node.key.value
        if ((name === 'repeat' || name === 'iterations') && node.value.name === 'Infinity') {
          context.report({ node, messageId: 'endless' })
        }
      },
      /** @param {any} node */
      CallExpression(node) {
        const fn = functionOf(node.arguments[0])
        if (!fn) return
        if (calls(node.callee, 'setInterval') && setsState(fn)) {
          context.report({ node, messageId: 'timer' })
        }
        if (!calls(node.callee, 'requestAnimationFrame') || fn.body.type !== 'BlockStatement')
          return
        const { body } = fn.body
        const at = body.findIndex(
          (/** @type {any} */ part) =>
            part.range[0] <= node.range[0] && node.range[1] <= part.range[1],
        )
        // Inside the function it asks for, in a plain statement no return can come before.
        if (
          at >= 0 &&
          body[at].type === 'ExpressionStatement' &&
          !body
            .slice(0, at)
            .some((/** @type {any} */ part) => /\breturn\b/.test(context.sourceCode.getText(part)))
        ) {
          context.report({ node, messageId: 'frames' })
        }
      },
    }
  },
}

export const rules = {
  'no-color-literals': noColorLiterals,
  'no-unstable-store-selector': noUnstableStoreSelector,
  'no-hook-as-state': noHookAsState,
  'no-unguarded-window-contents': noUnguardedWindowContents,
  'no-raw-error-text': noRawErrorText,
  'shared-parts': sharedParts,
  'no-replacement-text': noReplacementText,
  'one-way-out': oneWayOut,
  'child-env': childEnv,
  'no-bare-watch': noBareWatch,
  'one-beat': oneBeat,
}

export default { meta: { name: 'kettu' }, rules }
