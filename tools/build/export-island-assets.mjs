// @ts-check
// 从 Kettu 渲染层导出 Dynamic Island 所需的静态图标与暗色色板资产快照，
// 供独立仓库 `plugins/dynamic-island/assets/` 零依赖编译 Swift 原生二进制。
//
// 用法：
//   node tools/build/export-island-assets.mjs ../plugins/dynamic-island/assets

import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import console from 'node:console'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const MARKS_DIR = 'src/renderer/src/components/agents/marks'
const TOKENS = 'src/renderer/src/styles/tokens.css'
const BRAND_FOX = 'src/renderer/src/assets/kettu-fox.svg'
const TEXT_COLOR = '#f2f2f7'
const AGENT_DOTS = ['teal', 'violet', 'amber', 'rose', 'green', 'slate']
const TOKENS_USED = [
  'attention-dot',
  'attention',
  'danger',
  'success',
  'warning',
  'usage-red',
  'usage-green',
  'send',
  'shell-accent',
  'merged',
]
const NEEDS_CHROMIUM = /<(filter|mask)\b/
const FOX_KEY = '@fox'

/** @param {string} css @param {string} selector */
function block(css, selector) {
  const start = css.indexOf(`\n${selector} {`)
  if (start < 0) throw new Error(`${TOKENS} has no ${selector} block`)
  let depth = 0
  for (let i = css.indexOf('{', start); i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}' && --depth === 0) {
      /** @type {Record<string, string>} */
      const values = {}
      for (const m of css.slice(start, i).matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) {
        values[m[1]] = m[2].trim()
      }
      return values
    }
  }
  throw new Error(`${TOKENS}: the ${selector} block does not end`)
}

/** @param {string} root */
function darkTokens(root) {
  const css = readFileSync(join(root, TOKENS), 'utf8')
  const light = block(css, ":root,\n[data-theme='light']") ?? {}
  return { ...light, ...block(css, "[data-theme='dark']") }
}

/** @param {string} root */
async function loadMarks(root) {
  const requireFromRoot = createRequire(join(root, 'package.json'))
  const ts = requireFromRoot('typescript')
  const dir = join(root, MARKS_DIR)
  const packages = new Map()
  for (const name of readdirSync(dir)) {
    if (!/\.tsx?$/.test(name)) continue
    for (const m of readFileSync(join(dir, name), 'utf8').matchAll(
      /^import (?!type )[^'"]*['"]([^'"./][^'"]*)['"]/gm,
    )) {
      if (!packages.has(m[1])) {
        const mod = await import(m[1])
        packages.set(m[1], { __esModule: true, ...mod })
      }
    }
  }
  const cache = new Map()
  /** @param {string} file */
  const load = (file) => {
    if (cache.has(file)) return cache.get(file).exports
    const source = readFileSync(file, 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: file,
    })
    const module = { exports: {} }
    cache.set(file, module)
    /** @param {string} id */
    const req = (id) => {
      if (!id.startsWith('.')) return packages.get(id) ?? requireFromRoot(id)
      const base = join(dirname(file), id)
      const found = ['.tsx', '.ts'].map((ext) => base + ext).find((p) => existsSync(p))
      if (!found) throw new Error(`${file}: cannot find ${id}`)
      return load(found)
    }
    new Function('require', 'module', 'exports', outputText)(req, module, module.exports)
    return module.exports
  }
  return { marks: load(join(dir, 'index.ts')).AGENT_MARKS, requireFromRoot }
}

/** @param {string} d */
function separateArcFlags(d) {
  const command = /[\s,]*([A-Za-z])/y
  const number = /[\s,]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y
  const flag = /[\s,]*([01])/y
  const out = []
  let at = 0
  let arc = false
  let index = 0
  while (at < d.length) {
    command.lastIndex = at
    const c = command.exec(d)
    if (c) {
      out.push(c[1])
      arc = c[1] === 'A' || c[1] === 'a'
      index = 0
      at = command.lastIndex
      continue
    }
    const token = arc && (index % 7 === 3 || index % 7 === 4) ? flag : number
    token.lastIndex = at
    const m = token.exec(d)
    if (!m) {
      if (/^[\s,]*$/.test(d.slice(at))) break
      throw new Error(`Cannot read path data at ${at}: ${d.slice(at, at + 24)}`)
    }
    out.push(m[1])
    index += 1
    at = token.lastIndex
  }
  return out.join(' ')
}

/** @param {string} root */
async function renderMarks(root) {
  const tokens = darkTokens(root)
  const { marks, requireFromRoot } = await loadMarks(root)
  const { createElement } = requireFromRoot('react')
  const { renderToStaticMarkup } = requireFromRoot('react-dom/server')
  /** @param {string} svg */
  const resolveSvg = (svg) =>
    svg
      .replace(/var\((--[a-z0-9-]+)\)/g, (_, name) => {
        const value = tokens[name]
        if (!value) throw new Error(`No dark value for ${name}`)
        return value
      })
      .replaceAll('currentColor', TEXT_COLOR)
      .replace(/ d="([^"]*)"/g, (whole, d) =>
        /[Aa]/.test(d) ? ` d="${separateArcFlags(d)}"` : whole,
      )
  /** @type {Record<string, string>} */
  const out = {}
  for (const [harness, { viewBox, Body }] of Object.entries(marks)) {
    const markup = renderToStaticMarkup(
      createElement(
        'svg',
        { xmlns: 'http://www.w3.org/2000/svg', viewBox, width: 64, height: 64 },
        createElement(Body, { mono: false }),
      ),
    )
    out[harness] = resolveSvg(markup)
  }
  return { marks: out, tokens }
}

/** @param {Record<string, string>} tokens @param {string} name */
function hex(tokens, name, seen = new Set()) {
  const value = tokens[`--${name}`]
  const ref = value && /^var\(--([\w-]+)\)$/.exec(value)?.[1]
  if (ref && !seen.has(ref)) {
    seen.add(ref)
    return hex(tokens, ref, seen)
  }
  if (!/^#[0-9a-f]{6}$/i.test(value ?? '')) {
    throw new Error(`--${name} is not a plain color: ${value}`)
  }
  return value
}

/** @param {string} root @param {Record<string, string>} svgs */
function rasterize(root, svgs) {
  const electron = createRequire(join(root, 'package.json'))('electron')
  const work = mkdtempSync(join(tmpdir(), 'kettu-island-export-'))
  try {
    const input = join(work, 'input.json')
    const output = join(work, 'output.json')
    writeFileSync(input, JSON.stringify(svgs))
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const script = join(dirname(fileURLToPath(import.meta.url)), 'rasterize-island-assets.mjs')
    const result = spawnSync(electron, [script, input, output], { encoding: 'utf8', env })
    if (result.error || result.status !== 0) {
      const detail = result.error?.message ?? result.stderr.trim()
      throw new Error(`Chromium could not rasterize island assets: ${detail}`)
    }
    return JSON.parse(readFileSync(output, 'utf8'))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

async function main() {
  const outArg = process.argv[2]
  if (!outArg) {
    console.error('Usage: node tools/build/export-island-assets.mjs <output-assets-dir>')
    return 2
  }
  const kettuRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const outDir = resolve(outArg)
  const marksDir = join(outDir, 'marks')

  const { marks, tokens } = await renderMarks(kettuRoot)
  const vector = Object.entries(marks)
    .filter(([, svg]) => !NEEDS_CHROMIUM.test(svg))
    .sort(([a], [b]) => a.localeCompare(b))
  const needsPng = Object.entries(marks)
    .filter(([, svg]) => NEEDS_CHROMIUM.test(svg))
    .sort(([a], [b]) => a.localeCompare(b))
  const drawn = rasterize(kettuRoot, {
    ...Object.fromEntries(needsPng),
    [FOX_KEY]: readFileSync(join(kettuRoot, BRAND_FOX), 'utf8'),
  })
  const { [FOX_KEY]: foxBase64, ...pngs } = drawn

  rmSync(marksDir, { recursive: true, force: true })
  mkdirSync(marksDir, { recursive: true })

  for (const [harness, svg] of vector) {
    writeFileSync(join(marksDir, `${harness}.svg`), `${svg}\n`, 'utf8')
  }
  for (const [harness, b64] of Object.entries(pngs).sort(([a], [b]) => a.localeCompare(b))) {
    writeFileSync(join(marksDir, `${harness}.png`), Buffer.from(b64, 'base64'))
  }
  writeFileSync(join(outDir, 'brand-fox.png'), Buffer.from(foxBase64, 'base64'))

  const tokensPayload = {
    agentDotHex: Object.fromEntries(AGENT_DOTS.map((name) => [name, hex(tokens, `agent-${name}`)])),
    tokenHex: Object.fromEntries(TOKENS_USED.map((name) => [name, hex(tokens, name)])),
  }
  writeFileSync(join(outDir, 'tokens.json'), `${JSON.stringify(tokensPayload, null, 2)}\n`, 'utf8')

  console.log(
    `Exported island assets to ${outDir} (${vector.length} SVGs, ${Object.keys(pngs).length} PNG marks, brand-fox.png, tokens.json)`,
  )
  return 0
}

process.exitCode = await main()
