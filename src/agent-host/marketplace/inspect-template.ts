// Smart inspection helpers for Bot templates (`bot.yaml` + `ROLE.md`) and standalone Role
// templates (`ROLE.md`), matching the Marketplace's exact Tier 1 static checks.

import { lstat } from 'node:fs/promises'
import path from 'node:path'
import {
  BOT_TEMPLATE_LIMITS,
  BOT_TEMPLATE_MANIFEST,
  validateBotTemplateFiles,
} from '@shared/bot-templates'
import { CARD_LIMITS, CARD_MANIFEST } from '@shared/market-cards'
import type { MarketInspectItem } from '@shared/market-inspect'
import { toHandle } from '@shared/market-publish'
import {
  ROLE_TEMPLATE_LIMITS,
  ROLE_TEMPLATE_MANIFEST,
  validateRoleTemplateFiles,
} from '@shared/role-templates'
import { inspectCardFiles } from './inspect-card'

/** Inspects a Bot template folder (`bot.yaml` + `ROLE.md` + optional assets). */
export function inspectBotTemplateFiles(
  files: readonly { path: string; data: Buffer }[],
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
): MarketInspectItem {
  const base = {
    key: `bot-template:${subpath || '.'}`,
    kind: 'bot-template' as const,
    subpath,
    summary: {
      fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.data.length, 0),
    },
  }
  const checked = validateBotTemplateFiles(
    files.map((file) => ({ path: file.path, bytes: new Uint8Array(file.data) })),
  )
  if (linkFound !== null || !checked.ok) {
    const first = checked.ok ? undefined : checked.problems[0]
    return {
      ...base,
      name: fallbackName,
      version: null,
      description: null,
      valid: false,
      problem:
        linkFound !== null
          ? `Symlinks are not allowed (${linkFound})`
          : first
            ? `${first.message} (${first.path})`
            : 'Invalid Bot template',
    }
  }
  const { manifest } = checked
  return {
    ...base,
    name: manifest.name,
    slug: manifest.id ?? toHandle(manifest.name),
    version: manifest.version ?? null,
    description: manifest.description || null,
    valid: true,
  }
}

/** Inspects a standalone Role template folder (`ROLE.md` + optional README/icon). */
export function inspectRoleFiles(
  files: readonly { path: string; data: Buffer }[],
  subpath: string,
  fallbackName: string,
  linkFound: string | null,
): MarketInspectItem {
  const base = {
    key: `role:${subpath || '.'}`,
    kind: 'role' as const,
    subpath,
    summary: {
      fileCount: files.length,
      bytes: files.reduce((sum, file) => sum + file.data.length, 0),
    },
  }
  const checked = validateRoleTemplateFiles(
    files.map((file) => ({ path: file.path, bytes: new Uint8Array(file.data) })),
  )
  if (linkFound !== null || !checked.ok) {
    const first = checked.ok ? undefined : checked.problems[0]
    return {
      ...base,
      name: fallbackName,
      version: null,
      description: null,
      valid: false,
      problem:
        linkFound !== null
          ? `Symlinks are not allowed (${linkFound})`
          : first
            ? `${first.message} (${first.path})`
            : 'Invalid role template',
    }
  }
  const { manifest } = checked
  const name = manifest.name ?? fallbackName
  return {
    ...base,
    name,
    slug: toHandle(name),
    version: manifest.version ?? null,
    description: manifest.description || null,
    valid: true,
  }
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await lstat(filePath)).isFile()
  } catch {
    return false
  }
}

/** Checks a local directory for `card.json`, `bot.yaml` (before `ROLE.md`), or `ROLE.md`. */
export async function inspectLocalTemplateDir(
  dir: string,
  subpath: string,
  fallbackName: string,
  readDir: (
    dir: string,
    limits: { maxFiles: number; maxBytes: number },
  ) => Promise<{ files: { path: string; data: Buffer }[]; linkFound: string | null }>,
): Promise<MarketInspectItem | null> {
  if (await isRegularFile(path.join(dir, CARD_MANIFEST))) {
    const { files, linkFound } = await readDir(dir, {
      maxFiles: CARD_LIMITS.files,
      maxBytes: CARD_LIMITS.bytes,
    })
    const item = inspectCardFiles(files, subpath, fallbackName, linkFound)
    item.localPath = dir
    return item
  }
  if (await isRegularFile(path.join(dir, BOT_TEMPLATE_MANIFEST))) {
    const { files, linkFound } = await readDir(dir, {
      maxFiles: BOT_TEMPLATE_LIMITS.files,
      maxBytes: BOT_TEMPLATE_LIMITS.bytes,
    })
    const item = inspectBotTemplateFiles(files, subpath, fallbackName, linkFound)
    item.localPath = dir
    return item
  }
  if (await isRegularFile(path.join(dir, ROLE_TEMPLATE_MANIFEST))) {
    const { files, linkFound } = await readDir(dir, {
      maxFiles: ROLE_TEMPLATE_LIMITS.files,
      maxBytes: ROLE_TEMPLATE_LIMITS.bytes,
    })
    const item = inspectRoleFiles(files, subpath, fallbackName, linkFound)
    item.localPath = dir
    return item
  }
  return null
}

/** Checks a GitHub tarball directory for `card.json`, `bot.yaml` (before `ROLE.md`), or `ROLE.md`. */
export function inspectTarballTemplateDir(
  byBase: ReadonlyMap<string, unknown>,
  files: () => readonly { path: string; data: Buffer }[],
  dir: string,
  fallbackName: string,
  linkFound: string | null,
  publishing: boolean,
): MarketInspectItem | null {
  if (publishing && byBase.has(CARD_MANIFEST)) {
    return inspectCardFiles(files(), dir, fallbackName, linkFound)
  }
  if (byBase.has(BOT_TEMPLATE_MANIFEST)) {
    return inspectBotTemplateFiles(files(), dir, fallbackName, linkFound)
  }
  if (byBase.has(ROLE_TEMPLATE_MANIFEST)) {
    return inspectRoleFiles(files(), dir, fallbackName, linkFound)
  }
  return null
}
