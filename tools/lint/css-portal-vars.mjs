// @ts-check
// Dialogs, menus, popovers and tooltips open in a portal outside the app shell, where the color
// names .ui-as gives its own values (--ink, --line, --faint) do not exist. This follows the
// components drawn in each one and reports a style that uses such a name there without a fallback.
// A dialog that carries .ui-as itself, as SettingsDialogContent does, has the names.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { listFiles, locate, stripCssComments } from './css-vars.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SOURCE = 'src/renderer/src'
const SHELL = 'ui-as'
/** The parts of components/ui that draw their children in a portal. */
const PORTALS = new Set([
  'AlertDialogContent',
  'ComboboxContent',
  'ContextMenuContent',
  'ContextMenuSubContent',
  'DialogContent',
  'DropdownMenuContent',
  'DropdownMenuSubContent',
  'HoverCardContent',
  'PopoverContent',
  'SelectContent',
  'TooltipContent',
])
/** Surfaces that still use such names, all in #9317. Take a line out with its fix; add none. */
const KNOWN = new Set([
  `${SOURCE}/features/artifacts/pages-card.tsx`,
  `${SOURCE}/features/bots/grant-rows.tsx`,
  `${SOURCE}/features/session/composer/usage.tsx`,
  `${SOURCE}/features/settings/ssh-servers/ssh-add-dialog.tsx`,
  `${SOURCE}/features/settings/ssh-servers/ssh-edit-dialog.tsx`,
  `${SOURCE}/features/settings/ssh-servers/ssh-password-dialog.tsx`,
  `${SOURCE}/features/updates/release-notes-dialog.tsx`,
])
/** Names with another meaning outside the shell: there --muted is a pale fill, not a text color. */
const FILL_AS_TEXT_RE = /(?:^|[;\s])color:\s*var\(\s*(--muted)\s*\)/g
const RULE_RE = /([^{};]+)\{([^{}]*)\}/g
const CLASS_RE = /\.(-?[_a-zA-Z][\w-]*)/g
const VAR_RE = /var\(\s*(--[\w-]+)\s*\)/g
const DEFINITION_RE = /(?:^|;)\s*(--[\w-]+)\s*:/g

/** @typedef {{ path: string, offset: number, selectors: string[][], body: string, bodyOffset: number }} Rule */

/**
 * The style rules of a file, each selector as the classes it needs. Classes in :not() are not
 * needed.
 * @param {string} path
 * @param {string} text
 * @returns {Rule[]}
 */
export function rulesOf(path, text) {
  return [...stripCssComments(text).matchAll(RULE_RE)].map((match) => ({
    path,
    offset: match.index,
    selectors: match[1]
      .replace(/:not\((?:[^()]|\([^()]*\))*\)/g, '')
      .split(/,(?![^(]*\))/)
      .map((selector) => [...selector.matchAll(CLASS_RE)].map((name) => name[1])),
    body: match[2],
    bodyOffset: match.index + match[1].length + 1,
  }))
}

/**
 * The names only the shell defines: set on .ui-as and on nothing that every page has.
 * @param {Rule[]} rules
 * @returns {Set<string>}
 */
export function shellOnlyVars(rules) {
  const shell = new Set()
  const everywhere = new Set()
  for (const { selectors, body } of rules) {
    const isShell = selectors.some((names) => names.length > 0 && names.every((n) => n === SHELL))
    const isGlobal = selectors.some((names) => names.length === 0)
    if (!isShell && !isGlobal) continue
    for (const match of body.matchAll(DEFINITION_RE)) (isShell ? shell : everywhere).add(match[1])
  }
  return new Set([...shell].filter((name) => !everywhere.has(name)))
}

/**
 * Reads the renderer's components on demand and collects the classes a portal draws.
 * @param {string} root
 */
function createReader(root) {
  /** @type {Map<string, { source: ts.SourceFile, parts: Map<string, ts.Node>, imports: Map<string, { path: string, name: string}> }>} */
  const files = new Map()

  /** @param {string} from @param {string} specifier */
  const resolveImport = (from, specifier) => {
    const base = specifier.startsWith('@renderer/')
      ? join(SOURCE, specifier.slice('@renderer/'.length))
      : specifier.startsWith('.')
        ? join(dirname(from), specifier)
        : null
    return base && existsSync(join(root, `${base}.tsx`)) ? `${base}.tsx` : null
  }

  /** @param {string} path */
  const read = (path) => {
    const known = files.get(path)
    if (known !== undefined) return known
    const text = readFileSync(join(root, path), 'utf8')
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    /** @type {Map<string, ts.Node>} */
    const parts = new Map()
    /** @type {Map<string, { path: string, name: string }>} */
    const imports = new Map()
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        parts.set(statement.name.text, statement)
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) parts.set(declaration.name.text, declaration)
        }
      } else if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const target = resolveImport(path, statement.moduleSpecifier.text)
        const bindings = statement.importClause?.namedBindings
        if (!target || !bindings || !ts.isNamedImports(bindings)) continue
        for (const item of bindings.elements) {
          imports.set(item.name.text, { path: target, name: (item.propertyName ?? item.name).text })
        }
      }
    }
    const file = { source, parts, imports }
    files.set(path, file)
    return file
  }

  /** @param {string} path @param {string} name @returns {{ path: string, node: ts.Node } | null} */
  const find = (path, name) => {
    const file = read(path)
    const node = file.parts.get(name)
    if (node) return { path, node }
    const target = file.imports.get(name)
    if (!target) return null
    const found = read(target.path).parts.get(target.name)
    return found ? { path: target.path, node: found } : null
  }

  /** @param {ts.JsxOpeningLikeElement} element @returns {string[]} */
  const classesOf = (element) => {
    /** @type {string[]} */
    const names = []
    for (const attribute of element.attributes.properties) {
      if (!ts.isJsxAttribute(attribute) || !/classname$/i.test(attribute.name.getText())) continue
      /** @param {ts.Node} node */
      const visit = (node) => {
        if (
          ts.isStringLiteralLike(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddleOrTemplateTail(node)
        ) {
          names.push(...node.text.split(/\s+/).filter(Boolean))
        }
        ts.forEachChild(node, visit)
      }
      visit(attribute)
    }
    return names
  }

  /** Whether a component puts its children in the shell's scope. @param {string} path @param {string} name */
  const bringsShell = (path, name) => {
    const part = find(path, name)
    if (!part) return false
    let found = false
    /** @param {ts.Node} node */
    const visit = (node) => {
      if (found) return
      if (ts.isJsxOpeningElement(node) && classesOf(node).includes(SHELL)) found = true
      ts.forEachChild(node, visit)
    }
    visit(part.node)
    return found
  }

  /** @param {string} path @param {ts.Node} start @param {Set<string>} classes @param {Set<ts.Node>} seen */
  const collect = (path, start, classes, seen) => {
    if (seen.has(start)) return
    seen.add(start)
    /** @param {ts.Node} node */
    const visit = (node) => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node
        const tag = opening.tagName.getText()
        const names = classesOf(opening)
        if (names.includes(SHELL) || (/^[A-Z]/.test(tag) && bringsShell(path, tag))) return
        for (const name of names) classes.add(name)
        if (/^[A-Z]\w*$/.test(tag)) {
          const part = find(path, tag)
          if (part) collect(part.path, part.node, classes, seen)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(start)
  }

  return { read, classesOf, collect }
}

/**
 * @param {string} root
 * @returns {string[]} one `path:line:col message` for each use
 */
export function checkPortals(root) {
  const paths = listFiles(root)
  /** @type {Map<string, string>} */
  const texts = new Map()
  const rules = paths
    .filter((path) => path.endsWith('.css'))
    .flatMap((path) => {
      const text = readFileSync(join(root, path), 'utf8')
      texts.set(path, text)
      return rulesOf(path, text)
    })
  const shellOnly = shellOnlyVars(rules)
  const reader = createReader(root)
  /** @type {Map<string, string>} */
  const problems = new Map()

  for (const path of paths.filter((file) => file.endsWith('.tsx'))) {
    if (KNOWN.has(path) || path.startsWith(`${SOURCE}/components/ui/`)) continue
    const { source } = reader.read(path)
    /** @param {ts.Node} node */
    const visit = (node) => {
      if (ts.isJsxElement(node) && PORTALS.has(node.openingElement.tagName.getText())) {
        /** @type {Set<string>} */
        const classes = new Set()
        reader.collect(path, node, classes, new Set())
        const applied = rules.filter(({ selectors }) =>
          selectors.some((names) => names.length > 0 && names.every((name) => classes.has(name))),
        )
        const own = new Set(
          applied.flatMap(({ body }) => [...body.matchAll(DEFINITION_RE)].map((match) => match[1])),
        )
        for (const rule of applied) {
          const uses = [
            ...[...rule.body.matchAll(VAR_RE)].filter((match) => shellOnly.has(match[1])),
            ...rule.body.matchAll(FILL_AS_TEXT_RE),
          ]
          for (const match of uses) {
            const name = match[1]
            if (own.has(name)) continue
            const offset = rule.bodyOffset + match.index + match[0].indexOf(name)
            const at = locate(texts.get(rule.path) ?? '', offset)
            const where = `${rule.path}:${at.line}:${at.column}`
            const line = locate(source.text, node.getStart()).line
            const key = `${where} ${path}`
            if (!problems.has(key)) {
              const why = shellOnly.has(name) ? 'has no value' : 'is a fill, not a text color,'
              problems.set(
                key,
                `${where} var(${name}) ${why} outside .${SHELL}, where ${path}:${line} draws it`,
              )
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return [...problems.values()].sort()
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = checkPortals(ROOT)
  for (const problem of problems) console.log(problem)
  if (problems.length > 0) process.exitCode = 1
}
