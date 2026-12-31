// @ts-check
// 扫描渲染器样式与组件源码中无回退值的未定义 CSS 自定义属性，防止拼写错误或失效 token 导致样式透明/失效。
// 零外部依赖；发现违规项时输出 file:line:col 详情并以退出码 1 结束。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SCANNED_FILE_RE = /\.(?:css|ts|tsx)$/i
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i

/** 运行时由前端框架（Tailwind v4、Base UI）自动注入的精确变量名。 */
const EXTERNAL_EXACT = new Set([
  // Tailwind v4 间距尺度基准变量
  '--spacing',
  // Base UI（@base-ui/react）浮层定位与折叠面板运行时变量
  '--anchor-width',
  '--available-height',
  '--available-width',
  '--transform-origin',
  '--collapsible-panel-height',
])

/** 第三方组件库与样式引擎内部管理的变量前缀。 */
const EXTERNAL_PREFIXES = [
  '--tw-',
  '--font-',
  '--xy-',
  '--rf-',
  '--diffs-',
  '--radix-',
  '--shiki-',
  '--katex-',
  '--cm-',
]

/** CSS / 内嵌样式 / 对象字面量中定义 CSS 自定义属性的匹配模式（如 `--foo:`、`--foo':`、`[--foo:`）。 */
const CSS_DEF_RE = /(?:^|[\s;{[("'`])(--[a-zA-Z0-9_-]+)['"`]?\s*:/gm
/** CSS `@property --foo` 注册声明。 */
const CSS_PROPERTY_RE = /@property\s+(--[a-zA-Z0-9_-]+)/g
/** 计算属性名定义（含 TS 类型断言写法，如 `['--foo']: value` 或 `['--foo' as string]: value`）。 */
const COMPUTED_KEY_DEF_RE = /\[\s*['"`](--[a-zA-Z0-9_-]+)['"`](?:\s+as\s+[^\]\n]+)?\s*\]\s*:/g
/** 运行时 `style.setProperty('--foo', ...)` 注入。 */
const SET_PROPERTY_RE = /\bsetProperty\(\s*['"`](--[a-zA-Z0-9_-]+)['"`]/g

/** 无回退值的 `var(--foo)` 调用（自动排除带 `,` 回退值及 `` var(--prefix-${x}) `` 模板拼接）。 */
const VAR_CALL_NO_FALLBACK_RE = /var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g
/** Tailwind v4 简写语法（如 `bg-(--foo)`、`w-(--foo)`、`max-h-(--foo)`）。 */
const TW_VAR_SHORTHAND_RE = /(?<![a-zA-Z0-9_-])[a-z][a-z0-9-]*-\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g

/**
 * 将匹配到的注释替换为空格并保留换行，保证后续行号与列号计算精确。
 * @param {string} text
 * @returns {string}
 */
const blankKeepingNewlines = (text) => text.replace(/[^\n]/g, ' ')

/**
 * 剥离 CSS 块注释（保留换行）。
 * @param {string} text
 * @returns {string}
 */
export function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, blankKeepingNewlines)
}

/**
 * 剥离 TS/TSX 中的块注释与单行注释，同时跳过单引号、双引号与反引号字符串，避免误伤 `https://` 等字面量。
 * @param {string} text
 * @returns {string}
 */
export function stripScriptComments(text) {
  let out = ''
  let i = 0
  const len = text.length
  while (i < len) {
    const ch = text[i]
    const next = text[i + 1]
    // 字符串字面量与模板字面量原样保留
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < len) {
        const c = text[i]
        if (c === '\\' && i + 1 < len) {
          out += c + text[i + 1]
          i += 2
          continue
        }
        out += c
        i += 1
        if (c === quote) break
      }
      continue
    }
    // 块注释
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? len : end + 2
      out += blankKeepingNewlines(text.slice(i, sliceEnd))
      i = sliceEnd
      continue
    }
    // 单行注释
    if (ch === '/' && next === '/') {
      const nl = text.indexOf('\n', i + 2)
      const sliceEnd = nl === -1 ? len : nl
      out += blankKeepingNewlines(text.slice(i, sliceEnd))
      i = sliceEnd
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * 将字符偏移转换为 1-based 行列号。
 * @param {string} text
 * @param {number} index
 * @returns {{ line: number, column: number }}
 */
export function locate(text, index) {
  const before = text.slice(0, index)
  const line = before.split('\n').length
  return { line, column: index - (before.lastIndexOf('\n') + 1) + 1 }
}

/**
 * 判断变量是否属于受信任的框架 / 第三方运行时注入变量。
 * @param {string} name
 * @returns {boolean}
 */
export function isExternalVar(name) {
  return EXTERNAL_EXACT.has(name) || EXTERNAL_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/**
 * 从全部源文件中收集已定义的 CSS 自定义属性名。
 * @param {Array<{ path: string, text: string }>} entries
 * @returns {Set<string>}
 */
export function collectDefinedVars(entries) {
  /** @type {Set<string>} */
  const defined = new Set()
  for (const { path, text } of entries) {
    const isCss = path.toLowerCase().endsWith('.css')
    const stripped = isCss ? stripCssComments(text) : stripScriptComments(text)
    for (const match of stripped.matchAll(CSS_DEF_RE)) {
      defined.add(match[1])
    }
    for (const match of stripped.matchAll(CSS_PROPERTY_RE)) {
      defined.add(match[1])
    }
    if (!isCss) {
      for (const match of stripped.matchAll(COMPUTED_KEY_DEF_RE)) {
        defined.add(match[1])
      }
      for (const match of stripped.matchAll(SET_PROPERTY_RE)) {
        defined.add(match[1])
      }
    }
  }
  return defined
}

/**
 * 检查单个文件中是否存在无回退值的未定义 CSS 自定义属性引用。
 * @param {string} path 相对仓库根目录的正斜杠路径
 * @param {string} text 文件原始内容
 * @param {Set<string>} defined 全局已定义变量集合
 * @returns {string[]} 每条违规对应一行 `path:line:col message`
 */
export function checkFile(path, text, defined) {
  const isCss = path.toLowerCase().endsWith('.css')
  const stripped = isCss ? stripCssComments(text) : stripScriptComments(text)
  /** @type {string[]} */
  const problems = []

  for (const match of stripped.matchAll(VAR_CALL_NO_FALLBACK_RE)) {
    const name = match[1]
    if (defined.has(name) || isExternalVar(name)) continue
    const varOffset = match.index + match[0].indexOf(name)
    const { line, column } = locate(text, varOffset)
    problems.push(`${path}:${line}:${column} undefined CSS variable var(${name}) without fallback`)
  }

  if (!isCss) {
    for (const match of stripped.matchAll(TW_VAR_SHORTHAND_RE)) {
      const name = match[1]
      if (defined.has(name) || isExternalVar(name)) continue
      const varOffset = match.index + match[0].indexOf(name)
      const { line, column } = locate(text, varOffset)
      problems.push(`${path}:${line}:${column} undefined CSS variable (${name}) without fallback`)
    }
  }

  return problems
}

/**
 * 列出需要扫描的渲染器源码文件（跳过 node_modules 与测试文件）。
 * @param {string} root
 * @returns {string[]}
 */
export function listFiles(root) {
  const dir = join(root, 'src', 'renderer', 'src')
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(
      (file) =>
        SCANNED_FILE_RE.test(file) &&
        !TEST_FILE_RE.test(file) &&
        !file.split(sep).includes('node_modules'),
    )
    .map((file) => relative(root, join(dir, file)).split(sep).join('/'))
    .sort()
}

const RENDERER_SRC = 'src/renderer/src'
const CSS_IMPORT_RE = /@import\s+(?:url\()?['"]([^'"]+)['"]\)?/g
const SIDE_EFFECT_IMPORT_RE = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g
const FROM_IMPORT_RE =
  /(?:^|\n)\s*(?:import\s+(?!type\b)[^;\n]*(?:\n[^;\n]*)*?|export\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}))\s+from\s+['"]([^'"]+)['"]/g

/**
 * 解析渲染器内的静态模块或样式表引用路径。
 * @param {string} root
 * @param {string} fromRel
 * @param {string} specifier
 * @returns {string | null}
 */
function resolveRendererImport(root, fromRel, specifier) {
  const srcAbs = join(root, RENDERER_SRC)
  let base
  if (specifier.startsWith('@renderer/')) {
    base = join(srcAbs, specifier.slice('@renderer/'.length))
  } else if (specifier.startsWith('.')) {
    base = resolve(dirname(join(root, fromRel)), specifier)
  } else {
    return null
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.css`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(root, candidate).split(sep).join('/')
    }
  }
  return null
}

/**
 * 检查冷启动 CSS 是否无回退地引用了仅在延迟加载 CSS 中定义的变量，防止按需拆包后首屏样式透明或失效。
 * @param {string} root
 * @param {Array<{ path: string, text: string }>} entries
 * @returns {string[]}
 */
export function checkColdBootCssVars(root, entries) {
  const mainPath = `${RENDERER_SRC}/main.tsx`
  const byPath = new Map(entries.map((entry) => [entry.path, entry]))
  if (!byPath.has(mainPath)) return []

  /** @type {Set<string>} */
  const coldBoot = new Set()
  const queue = [mainPath]
  while (queue.length > 0) {
    const current = queue.pop()
    if (!current || coldBoot.has(current)) continue
    const entry = byPath.get(current)
    if (!entry) continue
    coldBoot.add(current)

    if (current.toLowerCase().endsWith('.css')) {
      const stripped = stripCssComments(entry.text)
      for (const match of stripped.matchAll(CSS_IMPORT_RE)) {
        const target = resolveRendererImport(root, current, match[1])
        if (target) queue.push(target)
      }
    } else {
      const stripped = stripScriptComments(entry.text)
      for (const match of stripped.matchAll(SIDE_EFFECT_IMPORT_RE)) {
        const target = resolveRendererImport(root, current, match[1])
        if (target) queue.push(target)
      }
      for (const match of stripped.matchAll(FROM_IMPORT_RE)) {
        const target = resolveRendererImport(root, current, match[1])
        if (target) queue.push(target)
      }
    }
  }

  const coldBootEntries = entries.filter((entry) => coldBoot.has(entry.path))
  const coldDefined = collectDefinedVars(coldBootEntries)
  const deferredCssOnly = new Map()
  for (const entry of entries) {
    if (coldBoot.has(entry.path) || !entry.path.toLowerCase().endsWith('.css')) continue
    const stripped = stripCssComments(entry.text)
    for (const match of stripped.matchAll(CSS_DEF_RE)) {
      if (!coldDefined.has(match[1]) && !deferredCssOnly.has(match[1])) {
        deferredCssOnly.set(match[1], entry.path)
      }
    }
    for (const match of stripped.matchAll(CSS_PROPERTY_RE)) {
      if (!coldDefined.has(match[1]) && !deferredCssOnly.has(match[1])) {
        deferredCssOnly.set(match[1], entry.path)
      }
    }
  }

  /** @type {string[]} */
  const problems = []
  for (const entry of coldBootEntries) {
    if (!entry.path.toLowerCase().endsWith('.css')) continue
    const stripped = stripCssComments(entry.text)
    for (const match of stripped.matchAll(VAR_CALL_NO_FALLBACK_RE)) {
      const name = match[1]
      const owner = deferredCssOnly.get(name)
      if (!owner || isExternalVar(name)) continue
      const varOffset = match.index + match[0].indexOf(name)
      const { line, column } = locate(entry.text, varOffset)
      problems.push(
        `${entry.path}:${line}:${column} cold-boot CSS variable var(${name}) is only defined in lazy stylesheet ${owner}`,
      )
    }
  }
  return problems
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = listFiles(ROOT)
  const entries = paths.map((path) => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }))
  const defined = collectDefinedVars(entries)
  const problems = [
    ...entries.flatMap(({ path, text }) => checkFile(path, text, defined)),
    ...checkColdBootCssVars(ROOT, entries),
  ]
  for (const problem of problems) console.log(problem)
  if (problems.length > 0) process.exitCode = 1
}
