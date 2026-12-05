// @ts-check
// Enforces Kettu's test suite hygiene rules so the suite stays fast, focused on core boundaries,
// and safe to run in Vitest's non-isolated `unit` thread pool. Exits 1 when it finds violations.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INTEGRATION_TESTS, ISOLATED_UNIT_TESTS } from '../testing/projects.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'dist', '.worktrees'])
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

// Directories where tests are disallowed by AGENTS.md (UI rendering, styling, copy, wiring, tools).
const FORBIDDEN_TEST_PREFIXES = [
  'src/renderer/src/features/',
  'src/renderer/src/components/',
  'src/renderer/src/app/',
  'src/renderer/src/viewers/',
  'tools/',
]

const REACT_DOM_IMPORT_RE = /\bfrom\s+['"]react-dom(?:\/[^'"]+)?['"]/
const RENDERER_LOCALE_IMPORT_RE = /\bfrom\s+['"]@shared\/locales\//
const SOURCE_CSS_TSX_READ_RE = /\breadFile(?:Sync)?\([^)\n]*['"`][^'"`\n]*\.(?:tsx|css)['"`]/
const START_TEST_HOST_RE = /\bstartTestHost\s*\(/
const GLOBAL_MUTATION_RE =
  /\bvi\.(?:mock|doMock|resetModules|stubGlobal|stubEnv)\s*\(|\bprocess\.env(?:\s*\[|\.\w+\s*=)/

/**
 * Converts a simple Vitest glob pattern (supporting `**` and `*`) to a RegExp.
 * @param {string} pattern
 */
function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
  return new RegExp(`^${escaped}$`)
}

const INTEGRATION_PATTERNS = INTEGRATION_TESTS.map(globToRegExp)
const ISOLATED_PATTERNS = ISOLATED_UNIT_TESTS.map(globToRegExp)

/**
 * @param {string} dir
 * @param {string[]} out
 */
function collectTests(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectTests(full, out)
    else if (TEST_FILE_RE.test(entry.name)) out.push(relative(ROOT, full).split(sep).join('/'))
  }
}

/** @type {string[]} */
const files = []
for (const base of ['src', 'tools']) {
  const full = join(ROOT, base)
  if (existsSync(full)) collectTests(full, files)
}
files.sort()

/** @type {string[]} */
const errors = []

// 1. Verify declared ISOLATED_UNIT_TESTS entries still exist (prevent stale config drift).
for (const entry of ISOLATED_UNIT_TESTS) {
  if (!entry.includes('*') && !existsSync(join(ROOT, entry))) {
    errors.push(
      `${entry}: listed in ISOLATED_UNIT_TESTS (tools/testing/projects.mjs) but file does not exist`,
    )
  }
}

for (const rel of files) {
  // 2. Disallow UI/component/wiring/tooling test directories.
  const forbidden = FORBIDDEN_TEST_PREFIXES.find((prefix) => rel.startsWith(prefix))
  if (forbidden) {
    errors.push(
      `${rel}: tests under ${forbidden} are disallowed by AGENTS.md (cover core security, storage, protocol, or pure state logic instead)`,
    )
    continue
  }

  // 3. Keep src/agent-host/ root clean: root test files must pair 1:1 with a root source module.
  if (/^src\/agent-host\/[^/]+\.test\.ts$/.test(rel)) {
    const pairedSource = rel.replace(/\.test\.ts$/, '.ts')
    if (!existsSync(join(ROOT, pairedSource))) {
      errors.push(
        `${rel}: orphan test file in src/agent-host/ root (no matching ${pairedSource}); place under a domain subdir or src/agent-host/integration/`,
      )
    }
  }

  const text = readFileSync(join(ROOT, rel), 'utf8')

  // 4. Disallow React DOM rendering tests and renderer locale copy assertions.
  if (REACT_DOM_IMPORT_RE.test(text)) {
    errors.push(`${rel}: React DOM rendering tests are disallowed by AGENTS.md`)
  }
  if (rel.startsWith('src/renderer/') && RENDERER_LOCALE_IMPORT_RE.test(text)) {
    errors.push(`${rel}: locale copy assertions in renderer tests are disallowed by AGENTS.md`)
  }
  if (SOURCE_CSS_TSX_READ_RE.test(text)) {
    errors.push(`${rel}: source-text assertions on .tsx/.css files are disallowed`)
  }

  // 5. Enforce Vitest project boundaries so fast `unit` stays non-isolated and lightweight.
  const inIntegration = INTEGRATION_PATTERNS.some((re) => re.test(rel))
  const inIsolated = ISOLATED_PATTERNS.some((re) => re.test(rel))

  if (START_TEST_HOST_RE.test(text) && !inIntegration) {
    errors.push(
      `${rel}: calls startTestHost() and must be matched by INTEGRATION_TESTS in tools/testing/projects.mjs`,
    )
  }

  if (!inIntegration && !inIsolated && GLOBAL_MUTATION_RE.test(text)) {
    errors.push(
      `${rel}: mutates module mocks, globals, or process.env in the non-isolated unit pool; add it to ISOLATED_UNIT_TESTS in tools/testing/projects.mjs`,
    )
  }
}

if (errors.length > 0) {
  console.error(
    `Test hygiene check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):`,
  )
  for (const err of errors) console.error(`  - ${err}`)
  process.exit(1)
}
