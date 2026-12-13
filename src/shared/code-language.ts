// Shared file-extension and code-fence language resolution reused across file previews,
// CodeMirror, diffs, and Markdown code blocks.

/**
 * Custom file-extension aliases mapped onto existing built-in grammars so they gain syntax
 * highlighting with zero extra grammar bundle size.
 */
export const CUSTOM_CODE_LANGUAGE_ALIASES = {
  wxml: 'html',
  wxss: 'css',
  wxs: 'javascript',
  ets: 'typescript',
} as const satisfies Record<string, string>

/**
 * Additional Markdown code-fence language aliases (non-extension identifiers) mapped onto
 * existing built-in grammars.
 */
export const CUSTOM_FENCE_LANGUAGE_ALIASES = {
  arkts: 'typescript',
} as const satisfies Record<string, string>

export type CustomCodeLanguageAlias = keyof typeof CUSTOM_CODE_LANGUAGE_ALIASES
export type CustomFenceLanguageAlias = keyof typeof CUSTOM_FENCE_LANGUAGE_ALIASES
export type CustomCodeLanguage = (typeof CUSTOM_CODE_LANGUAGE_ALIASES)[CustomCodeLanguageAlias]

const EXTENSION_LANGUAGE: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'jsonc',
  json5: 'json5',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  go: 'go',
  rb: 'ruby',
  php: 'php',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'mdx',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  env: 'dotenv',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'fish',
  ps1: 'powershell',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  mk: 'makefile',
  diff: 'diff',
  patch: 'diff',
  lua: 'lua',
  r: 'r',
  dart: 'dart',
  ex: 'elixir',
  exs: 'elixir',
  zig: 'zig',
  vue: 'vue',
  svelte: 'svelte',
  astro: 'astro',
  prisma: 'prisma',
  proto: 'proto',
  tf: 'hcl',
  hcl: 'hcl',
  nix: 'nix',
  ...CUSTOM_CODE_LANGUAGE_ALIASES,
}

const BASENAME_LANGUAGE: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  gemfile: 'ruby',
  rakefile: 'ruby',
  podfile: 'ruby',
  justfile: 'makefile',
  '.bashrc': 'bash',
  '.zshrc': 'bash',
  '.env': 'dotenv',
  '.gitignore': 'ini',
  '.npmrc': 'ini',
  '.editorconfig': 'ini',
}

/** Extracts the trailing file name from a POSIX or Windows path. */
export function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/** Extracts the lowercased trailing extension (without dot) from a path, or null when absent. */
function fileExtensionFromPath(path: string): string | null {
  const fileName = fileNameFromPath(path)
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return null
  return fileName.slice(dot + 1).toLowerCase()
}

/**
 * Returns the file name with only its trailing extension lowercased so case-sensitive matchers
 * (such as CodeMirror's `LanguageDescription.matchFilename`) recognize uppercase extensions
 * without breaking case-sensitive basename patterns like `Dockerfile` or `CMakeLists.txt`.
 */
export function fileNameWithLowercaseExtension(path: string): string {
  const fileName = fileNameFromPath(path)
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return fileName
  return `${fileName.slice(0, dot + 1)}${fileName.slice(dot + 1).toLowerCase()}`
}

/** Maps a file path to a Shiki language id, falling back to `text`. */
export function languageFromFilePath(path: string): string {
  const fileName = fileNameFromPath(path).toLowerCase()
  if (!fileName) return 'text'
  if (Object.hasOwn(BASENAME_LANGUAGE, fileName)) return BASENAME_LANGUAGE[fileName]!
  if (fileName.startsWith('.env.')) return 'dotenv'
  if (fileName.startsWith('dockerfile.')) return 'dockerfile'
  const ext = fileExtensionFromPath(fileName)
  if (!ext) return 'text'
  return Object.hasOwn(EXTENSION_LANGUAGE, ext) ? EXTENSION_LANGUAGE[ext]! : 'text'
}

/**
 * Resolves a custom grammar override (such as `.wxml` -> `html`, `.wxss` -> `css`,
 * `.wxs` -> `javascript`, `.ets` -> `typescript`) for file-based highlighters like `@pierre/diffs`,
 * returning `undefined` for standard files so the highlighter's built-in detection remains untouched.
 */
export function customCodeLanguageFromFilePath(path: string): CustomCodeLanguage | undefined {
  const ext = fileExtensionFromPath(path)
  if (!ext || !Object.hasOwn(CUSTOM_CODE_LANGUAGE_ALIASES, ext)) return undefined
  return CUSTOM_CODE_LANGUAGE_ALIASES[ext as CustomCodeLanguageAlias]
}

/**
 * Normalizes a Markdown code-fence language identifier (trimmed and lowercased), resolving
 * custom aliases (with or without a leading dot for extension aliases, e.g. `wxml` / `.wxml` ->
 * `html`, `ets` / `.ets` / `arkts` -> `typescript`) before falling back to caller-provided aliases
 * such as Shiki's built-in alias table.
 */
export function normalizeCodeLanguage(
  language: string,
  aliases?: Readonly<Record<string, string>>,
): string {
  const lowered = language.trim().toLowerCase()
  if (!lowered) return ''
  const customKey = lowered.startsWith('.') ? lowered.slice(1) : lowered
  if (Object.hasOwn(CUSTOM_CODE_LANGUAGE_ALIASES, customKey)) {
    return CUSTOM_CODE_LANGUAGE_ALIASES[customKey as CustomCodeLanguageAlias]
  }
  if (Object.hasOwn(CUSTOM_FENCE_LANGUAGE_ALIASES, lowered)) {
    return CUSTOM_FENCE_LANGUAGE_ALIASES[lowered as CustomFenceLanguageAlias]
  }
  if (aliases && Object.hasOwn(aliases, lowered)) {
    return aliases[lowered]!
  }
  return lowered
}

/**
 * Returns custom lowercase extensions that reuse the grammar of `targetLanguage`
 * (e.g. `'HTML'` -> `['wxml']`, `'CSS'` -> `['wxss']`, `'JavaScript'` -> `['wxs']`,
 * `'TypeScript'` -> `['ets']`).
 */
export function customExtensionsForLanguage(targetLanguage: string): readonly string[] {
  const target = targetLanguage.trim().toLowerCase()
  const out: string[] = []
  for (const [ext, lang] of Object.entries(CUSTOM_CODE_LANGUAGE_ALIASES)) {
    if (lang === target) out.push(ext)
  }
  return out
}
