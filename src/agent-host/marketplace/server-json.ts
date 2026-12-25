// Shared parser for MCP `server.json` files used by SmartAdd inspection (local folder, single
// file, `.zip`, and GitHub) and MCP paste preview (`parseMcpPaste`) so every path builds the same
// runnable draft without automatically enabling or executing any command.

import { displayTitle, serverName } from '@shared/marketplace'
import { toHandle } from '@shared/market-publish'
import { t } from '../i18n'
import type { ConfiguredMcp } from './mcp-config'
import { catalogServer } from './registry'

/** Matches `market.previewMcp`'s payload size limit (128 KiB). */
export const SERVER_JSON_MAX_BYTES = 131_072

const SIMPLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export type ParsedServerJson =
  | {
      ok: true
      name: string
      slug: string
      version: string
      description: string | null
      configured: ConfiguredMcp
      /** Serialized `server.json` passed into `McpAddDialog` for user confirmation. */
      configText: string
    }
  | {
      ok: false
      name: string
      slug?: string
      version: string | null
      description: string | null
      problem: string
    }

/**
 * Parses and validates an MCP `server.json` object into a runnable `ConfiguredMcp` draft.
 * Returns a user-facing reason when malformed or not runnable by Kettu.
 */
export function parseServerJson(raw: unknown, fallbackName = 'server'): ParsedServerJson {
  if (!isRecord(raw)) {
    return {
      ok: false,
      name: fallbackName,
      version: null,
      description: null,
      problem: 'server.json must be a JSON object',
    }
  }
  const rawName = cleanText(raw.name)
  const version = cleanText(raw.version)
  const description = cleanText(raw.description)
  const short = rawName ? (rawName.split('/').at(-1) ?? rawName) : fallbackName
  const slug = toHandle(short)
  const title = cleanText(raw.title) ?? displayTitle(slug || fallbackName)
  if (!rawName || !version) {
    return {
      ok: false,
      name: title,
      slug,
      version,
      description,
      problem: 'server.json requires name and version',
    }
  }
  // Registry manifests use `namespace/name`, while local manifests may use a bare name.
  const normalized =
    rawName.includes('/') || !SIMPLE_NAME.test(rawName) ? raw : { ...raw, name: `local/${rawName}` }
  const parsed = catalogServer({ server: normalized })
  if (!parsed) {
    return {
      ok: false,
      name: title,
      slug,
      version,
      description,
      problem: t('marketPublish.check.serverNotRunnable'),
    }
  }
  const pretty = JSON.stringify(raw, null, 2)
  const configText = pretty.length <= SERVER_JSON_MAX_BYTES ? pretty : JSON.stringify(raw)
  if (configText.length > SERVER_JSON_MAX_BYTES) {
    return {
      ok: false,
      name: title,
      slug,
      version,
      description,
      problem: 'server.json exceeds size limit.',
    }
  }
  const mcpName = serverName(slug || short, [])
  return {
    ok: true,
    name: title,
    slug,
    version,
    description,
    configured: {
      name: mcpName,
      spec: parsed.spec,
      secrets: Object.create(null) as Record<string, string>,
      source: { path: '' },
    },
    configText,
  }
}
