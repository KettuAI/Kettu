// Shared types for smart local/GitHub asset inspection, multi-package discovery,
// and publish staging (GitHub snapshots, local themes, and .zip archives).

import type { MarketProblem, PublishableKind } from './market-publish'
import type { ThemeGithubSource, ThemeMode } from './themes'

/** Structured facts attached to an inspected package so UI rows can show concise metadata. */
export interface MarketInspectSummary {
  /** Plugin: whether it runs a sandbox script. Skill: whether it brings something to run. */
  script?: boolean
  /** Skill: the tools it lets an agent use without asking, as it names them. */
  allowedTools?: string[]
  /** Plugin: number of declared agent tools. */
  tools?: number
  /** Plugin: number of declared views / side panels. */
  views?: number
  /** Plugin: declared permission strings (e.g. `network:api.atlassian.com`). */
  permissions?: string[]
  /** Theme: manifest format version (1 or 2). */
  format?: 1 | 2
  /** Theme: supported color modes. */
  modes?: ThemeMode[]
  /** Theme: number of declarative theme options. */
  options?: number
  /** Theme: whether the package bundles custom font faces. */
  hasFonts?: boolean
  /** Theme: whether the package includes validated `theme.css`. */
  hasCss?: boolean
  /** Theme: preview accent/background colors for a compact swatch tile. */
  swatch?: { bg?: string; fg?: string }
  /** Workflow: total number of steps. */
  steps?: number
  /** Workflow: number of steps waiting for user review or action. */
  waits?: number
  /** File count & byte size when available. */
  fileCount?: number
  bytes?: number
}

const PROGRAM = /\.(?:py|js|mjs|cjs|ts|tsx|sh|bash|zsh|rb|pl|php|ps1|bat|cmd|go|rs|swift|exe|jar)$/i

/** Whether a file is something an agent can run, by its name. */
export const isProgramFile = (path: string): boolean => PROGRAM.test(path)

/** One valid or partially-valid candidate discovered inside a GitHub repo or local path. */
export interface MarketInspectItem {
  /** Stable selection key within an inspection result (e.g. `agent-plugin:plugins/jira`). */
  key: string
  kind: PublishableKind
  name: string
  slug?: string | null
  version: string | null
  description: string | null
  /** Relative path inside the inspected repository or folder (`''` for the root itself). */
  subpath: string
  /** Canonical GitHub URL suitable for the matching installer RPC. */
  githubUrl?: string
  /** Absolute path on the host suitable for the matching local installer or checkFolder RPC. */
  localPath?: string
  /**
   * For a skill or plugin in a `.zip`: where it is in the archive. `localPath` is then a copy of
   * the checked files, which `market.releaseLocal` removes when it is not installed.
   */
  unpackedFrom?: string
  /** True when this item is a single file (`.yaml`, `.json`, `.zip`, `.mcpb`). */
  isFile?: boolean
  /** Verified YAML contents for local workflow files so the UI can hand off to `workflows.add`. */
  workflowText?: string
  /** Verified `server.json` contents for MCP servers so SmartAdd opens `McpAddDialog` for confirmation. */
  mcpConfigText?: string
  summary?: MarketInspectSummary
  /**
   * Skill-only, when `name` is not a valid skill name: the name it installs under, or null when
   * the user has to give one.
   */
  installName?: string | null
  /** Whether the manifest passed structural validation. */
  valid: boolean
  /** Concise error message if `valid` is false. */
  problem?: string | null
}

/** Answer of `market.inspectGithub`. */
export interface MarketInspectGithubResult {
  owner: string
  repo: string
  ref: string | null
  commit: string | null
  rootPath: string
  canonicalUrl: string
  items: MarketInspectItem[]
}

/** Answer of `market.inspectLocal`. */
export interface MarketInspectLocalResult {
  path: string
  isFile: boolean
  items: MarketInspectItem[]
  /** Why nothing was found, when there is more to say than that. */
  problem?: string
}

/** One publishable subpackage discovered inside a multi-package local folder or GitHub repo. */
export interface PublishCandidate {
  kind: PublishableKind
  name: string
  slug?: string | null
  version?: string | null
  description?: string | null
  /** Relative path inside the chosen root folder or repository. */
  subpath: string
  /** Absolute path on the host for local multi-package folders. */
  path?: string
}

/** Local user-installed theme that can be sent straight into Publish Wizard Step 2. */
export interface LocalThemePublishCandidate {
  id: string
  name: string
  version: string | null
  format: 1 | 2
  optionsCount: number
  hasCss: boolean
  /** Absolute path on the host (`themes/<id>` folder or `themes/<id>.json` file). */
  path: string
  /** Optional GitHub metadata if originally installed from GitHub. */
  github?: ThemeGithubSource
  /** Compact preview colors (background / text) for rendering the theme tile. */
  swatch?: { bg?: string; fg?: string }
}

/** Rich theme pre-flight summary rendered in Publish Wizard Step 2. */
export interface PublishThemeCheckSummary {
  format: 1 | 2
  optionsCount: number
  fontCount: number
  imageCount: number
  hasCss: boolean
  contrastIssues: number
  /** Advice on the parts it draws, which never keeps it from being published. */
  hints?: MarketProblem[]
  modes: ThemeMode[]
  swatch?: { bg?: string; fg?: string }
}

/**
 * Where a field of a listing published from a GitHub repository came from: a file, by its path in
 * the item's folder or else in the repository, or GitHub itself, by its release or its page.
 */
export type ListingOrigin = { file: string } | { release: string } | { repository: true }

/** By field; a field nothing gave has none. */
export interface ListingOrigins {
  name?: ListingOrigin
  description?: ListingOrigin
  readme?: ListingOrigin
  category?: ListingOrigin
  tags?: ListingOrigin
  version?: ListingOrigin
  license?: ListingOrigin
  homepage?: ListingOrigin
  examples?: ListingOrigin
  screenshots?: ListingOrigin
  notes?: ListingOrigin
  /** The name and one line, and the README, by language. */
  locales?: Record<string, ListingOrigin>
  readmes?: Record<string, ListingOrigin>
}

/** Combines one or more validated `server.json` texts for `McpAddDialog` confirmation. */
export function combineMcpConfigTexts(configs: readonly string[]): string {
  if (configs.length === 0) return ''
  if (configs.length === 1) return configs[0]!
  return JSON.stringify({ servers: configs.map((text) => JSON.parse(text) as unknown) }, null, 2)
}
