// Resolves ZCode native model selections from personal/built-in provider configs and local
// SQLite session history, and renders private personal-config overlays when an imported or
// model-picked ZCode session needs `defaultModelSelection` populated before launch.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'
import {
  sqliteTableColumns,
  sqliteTables,
  sqlText,
  withReadOnlySqlite,
} from '../session-import/sqlite-readonly'
import {
  inspectZCodeSignIn,
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  zcodeDataBaseDir,
  zcodeProviderConfigFile,
} from './credentials'

type SqlRow = Record<string, SQLOutputValue>

export interface ZCodeModelSelection {
  providerId: string
  modelId: string
}

export interface ZCodeModelCandidate extends ZCodeModelSelection {
  name: string
  /** True when the candidate came from `provider_config.json` rather than built-in defaults. */
  personal: boolean
}

export interface ZCodeNativeModelInfo {
  personalConfigPath: string
  personalRaw: Record<string, unknown> | null
  explicitDefault: ZCodeModelSelection | null
  sessionSelection: ZCodeModelSelection | null
  candidates: ZCodeModelCandidate[]
  defaultSelection: ZCodeModelSelection | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function pathFor(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function pickColumn(
  cols: ReadonlyMap<string, string>,
  candidates: readonly string[],
): string | null {
  for (const name of candidates) {
    const exact = cols.get(name.toLowerCase())
    if (exact) return exact
  }
  return null
}

async function readJsonObject(file: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseSelection(raw: unknown): ZCodeModelSelection | null {
  if (!isRecord(raw)) return null
  const providerId = nonEmpty(raw.providerId) ?? nonEmpty(raw.provider_id)
  const modelId = nonEmpty(raw.modelId) ?? nonEmpty(raw.model_id)
  if (!providerId || !modelId) return null
  return { providerId, modelId }
}

function extractModelIdAndName(entry: unknown): { id: string; name: string } | null {
  const plain = nonEmpty(entry)
  if (plain) return { id: plain, name: plain }
  if (!isRecord(entry)) return null
  if (entry.enabled === false || entry.disabled === true) return null
  const id = nonEmpty(entry.modelId) ?? nonEmpty(entry.id) ?? nonEmpty(entry.model)
  if (!id) return null
  const name = nonEmpty(entry.name) ?? nonEmpty(entry.modelName) ?? nonEmpty(entry.label) ?? id
  return { id, name }
}

function collectProviderConfig(
  parsed: Record<string, unknown> | null,
  personal: boolean,
  add: (candidate: ZCodeModelCandidate) => void,
): ZCodeModelSelection | null {
  if (!parsed) return null
  const root = isRecord(parsed.config) ? parsed.config : parsed
  const explicit = parseSelection(root.defaultModelSelection)
  if (explicit) {
    add({ ...explicit, name: explicit.modelId, personal })
  }

  const providerConfigRules = isRecord(root.providerConfigRules) ? root.providerConfigRules : null
  const providerRules = Array.isArray(providerConfigRules?.providerRules)
    ? providerConfigRules.providerRules
    : []
  for (const rule of providerRules) {
    if (!isRecord(rule) || rule.enabled === false || rule.disabled === true) continue
    const providerId = nonEmpty(rule.providerId) ?? nonEmpty(rule.id)
    if (!providerId) continue
    const cfg = isRecord(rule.config) ? rule.config : rule
    if (cfg.enabled === false || cfg.disabled === true) continue
    const defaultModel = nonEmpty(cfg.defaultModel) ?? nonEmpty(cfg.defaultModelId)
    if (defaultModel) add({ providerId, modelId: defaultModel, name: defaultModel, personal })
    const lists = [cfg.personalModelIds, cfg.models, cfg.modelIds]
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const extracted = extractModelIdAndName(item)
        if (extracted) {
          add({ providerId, modelId: extracted.id, name: extracted.name, personal })
        }
      }
    }
  }

  const modelConfigRules = isRecord(root.modelConfigRules) ? root.modelConfigRules : null
  const modelRuleLists = [
    modelConfigRules?.providerModelRules,
    modelConfigRules?.manualProviderModelRules,
    modelConfigRules?.modelList,
  ]
  for (const list of modelRuleLists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!isRecord(item) || item.enabled === false || item.disabled === true) continue
      const providerId = nonEmpty(item.providerId) ?? nonEmpty(item.provider)
      const extracted = extractModelIdAndName(item)
      if (providerId && extracted) {
        add({ providerId, modelId: extracted.id, name: extracted.name, personal })
      }
    }
  }

  const providersField = root.providers
  if (Array.isArray(providersField)) {
    for (const entry of providersField) {
      if (!isRecord(entry) || entry.enabled === false || entry.disabled === true) continue
      const providerId = nonEmpty(entry.providerId) ?? nonEmpty(entry.id)
      if (!providerId) continue
      const defaultModel = nonEmpty(entry.defaultModel) ?? nonEmpty(entry.defaultModelId)
      if (defaultModel) add({ providerId, modelId: defaultModel, name: defaultModel, personal })
      if (Array.isArray(entry.models)) {
        for (const model of entry.models) {
          const extracted = extractModelIdAndName(model)
          if (extracted) {
            add({ providerId, modelId: extracted.id, name: extracted.name, personal })
          }
        }
      }
    }
  } else if (isRecord(providersField)) {
    for (const [key, entry] of Object.entries(providersField)) {
      if (!isRecord(entry) || entry.enabled === false || entry.disabled === true) continue
      const providerId = nonEmpty(entry.providerId) ?? nonEmpty(entry.id) ?? nonEmpty(key)
      if (!providerId) continue
      const defaultModel = nonEmpty(entry.defaultModel) ?? nonEmpty(entry.defaultModelId)
      if (defaultModel) add({ providerId, modelId: defaultModel, name: defaultModel, personal })
      if (Array.isArray(entry.models)) {
        for (const model of entry.models) {
          const extracted = extractModelIdAndName(model)
          if (extracted) {
            add({ providerId, modelId: extracted.id, name: extracted.name, personal })
          }
        }
      }
    }
  }

  return explicit
}

async function readSessionSqliteModel(input: {
  env: Env
  home: string
  platform: Platform
  remoteSessionId: string
}): Promise<{ providerId: string | null; modelId: string } | null> {
  const p = pathFor(input.platform)
  const dbPath = p.join(
    zcodeDataBaseDir(input.env, input.home, input.platform),
    '.zcode',
    'cli',
    'db',
    'db.sqlite',
  )
  const result = await withReadOnlySqlite(dbPath, (db) => {
    const tables = sqliteTables(db)
    if (tables.has('model_usage')) {
      const cols = sqliteTableColumns(db, 'model_usage')
      const sidCol = pickColumn(cols, ['session_id', 'sessionId'])
      const modelCol = pickColumn(cols, ['model_id', 'modelId', 'model'])
      const providerCol = pickColumn(cols, ['provider_id', 'providerId', 'provider'])
      const orderCol =
        pickColumn(cols, ['completed_at', 'started_at', 'created_at', 'timestamp']) ?? 'rowid'
      if (sidCol && modelCol) {
        const row = db
          .prepare(
            `SELECT ${providerCol ? `${providerCol} AS provider_id` : 'NULL AS provider_id'},
                    ${modelCol} AS model_id
             FROM model_usage
             WHERE ${sidCol} = ? AND ${modelCol} IS NOT NULL AND ${modelCol} != ''
             ORDER BY ${orderCol} DESC
             LIMIT 1`,
          )
          .get(input.remoteSessionId) as SqlRow | undefined
        const modelId = nonEmpty(sqlText(row?.model_id))
        if (modelId) {
          return { providerId: nonEmpty(sqlText(row?.provider_id)), modelId }
        }
      }
    }
    const sessionTable = tables.has('session')
      ? 'session'
      : tables.has('sessions')
        ? 'sessions'
        : null
    if (sessionTable) {
      const cols = sqliteTableColumns(db, sessionTable)
      const idCol = pickColumn(cols, ['id', 'session_id', 'sessionId'])
      const remoteCol = pickColumn(cols, [
        'remote_session_id',
        'remoteSessionId',
        'zcode_sid',
        'zcodeSid',
      ])
      const modelCol = pickColumn(cols, ['model_id', 'modelId', 'model', 'model_choice'])
      const providerCol = pickColumn(cols, ['provider_id', 'providerId', 'provider'])
      if (idCol && modelCol) {
        const whereClause = remoteCol ? `(${idCol} = ? OR ${remoteCol} = ?)` : `${idCol} = ?`
        const stmt = db.prepare(
          `SELECT ${providerCol ? `${providerCol} AS provider_id` : 'NULL AS provider_id'},
                  ${modelCol} AS model_id
           FROM ${sessionTable}
           WHERE ${whereClause}
           LIMIT 1`,
        )
        const row = (
          remoteCol
            ? stmt.get(input.remoteSessionId, input.remoteSessionId)
            : stmt.get(input.remoteSessionId)
        ) as SqlRow | undefined
        const modelId = nonEmpty(sqlText(row?.model_id))
        if (modelId) {
          return { providerId: nonEmpty(sqlText(row?.provider_id)), modelId }
        }
      }
    }
    return null
  })
  return result.value
}

function preferredBuiltinProviderIds(provider: string | null): readonly string[] {
  switch (provider) {
    case 'zai':
      return ['zai', 'z-ai', 'zai-coding-plan']
    case 'bigmodel':
      return ['bigmodel', 'zhipu', 'glm']
    case 'zai_cn':
      return ['zai_cn', 'zai-cn', 'bigmodel', 'zai']
    default:
      return []
  }
}

/**
 * Inspects ZCode's personal and built-in provider config files (plus optional local SQLite
 * history for a resumed/imported session) to discover concrete `{ providerId, modelId }` pairs.
 */
export async function inspectZCodeNativeModels(input: {
  env: Env
  home: string
  platform: Platform
  remoteSessionId?: string | null
}): Promise<ZCodeNativeModelInfo> {
  const personalConfigPath = zcodeProviderConfigFile(input.env, input.home, input.platform)
  const p = pathFor(input.platform)
  const explicitBuiltin = getEnv(
    input.env,
    ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
    input.platform,
  )?.trim()
  const builtinConfigPath =
    explicitBuiltin || p.join(p.dirname(personalConfigPath), 'zcode-builtin.json')

  const [personalRaw, builtinRaw, sessionRow, signIn] = await Promise.all([
    readJsonObject(personalConfigPath),
    readJsonObject(builtinConfigPath),
    input.remoteSessionId?.trim()
      ? readSessionSqliteModel({
          env: input.env,
          home: input.home,
          platform: input.platform,
          remoteSessionId: input.remoteSessionId.trim(),
        }).catch(() => null)
      : Promise.resolve(null),
    inspectZCodeSignIn({
      env: input.env,
      home: input.home,
      platform: input.platform,
    }).catch(() => null),
  ])

  const candidates: ZCodeModelCandidate[] = []
  const seen = new Set<string>()
  const add = (candidate: ZCodeModelCandidate): void => {
    const key = `${candidate.providerId}\0${candidate.modelId}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(candidate)
  }

  const explicitDefault = collectProviderConfig(personalRaw, true, add)
  const builtinDefault = collectProviderConfig(builtinRaw, false, add)

  let sessionSelection: ZCodeModelSelection | null = null
  if (sessionRow) {
    if (sessionRow.providerId) {
      sessionSelection = { providerId: sessionRow.providerId, modelId: sessionRow.modelId }
      add({ ...sessionSelection, name: sessionRow.modelId, personal: true })
    } else {
      const matched = candidates.find((item) => item.modelId === sessionRow.modelId)
      if (matched) {
        sessionSelection = { providerId: matched.providerId, modelId: matched.modelId }
      }
    }
  }

  const preferredProviders = preferredBuiltinProviderIds(signIn?.provider ?? null)
  const signInMatched =
    preferredProviders.length > 0
      ? (candidates.find((item) => preferredProviders.includes(item.providerId.toLowerCase())) ??
        null)
      : null

  const personalCandidate = candidates.find((item) => item.personal) ?? null
  const firstCandidate = candidates[0] ?? null
  const defaultSelection: ZCodeModelSelection | null =
    explicitDefault ??
    sessionSelection ??
    (personalCandidate
      ? { providerId: personalCandidate.providerId, modelId: personalCandidate.modelId }
      : null) ??
    (signInMatched
      ? { providerId: signInMatched.providerId, modelId: signInMatched.modelId }
      : null) ??
    builtinDefault ??
    (firstCandidate
      ? { providerId: firstCandidate.providerId, modelId: firstCandidate.modelId }
      : null)

  return {
    personalConfigPath,
    personalRaw,
    explicitDefault,
    sessionSelection,
    candidates,
    defaultSelection,
  }
}

/**
 * Resolves the concrete `{ providerId, modelId }` to write into `defaultModelSelection`, honoring
 * an explicit model choice first and falling back to session history or configured defaults.
 */
export function resolveZCodeNativeModelChoice(
  info: ZCodeNativeModelInfo,
  preferredModel?: string | null,
): ZCodeModelSelection | null {
  const wanted = preferredModel?.trim() || null
  if (wanted) {
    if (info.sessionSelection?.modelId === wanted) return info.sessionSelection
    if (info.explicitDefault?.modelId === wanted) return info.explicitDefault
    const personalMatch = info.candidates.find((item) => item.personal && item.modelId === wanted)
    if (personalMatch) {
      return { providerId: personalMatch.providerId, modelId: personalMatch.modelId }
    }
    const anyMatch = info.candidates.find((item) => item.modelId === wanted)
    if (anyMatch) return { providerId: anyMatch.providerId, modelId: anyMatch.modelId }
    const fallbackProviderId =
      info.sessionSelection?.providerId ??
      info.explicitDefault?.providerId ??
      info.defaultSelection?.providerId ??
      null
    if (fallbackProviderId) {
      return { providerId: fallbackProviderId, modelId: wanted }
    }
    return null
  }
  return info.sessionSelection ?? info.explicitDefault ?? info.defaultSelection
}

/**
 * Renders a personal `provider_config.json` overlay that preserves all existing user rules while
 * populating `config.defaultModelSelection` with `selection`.
 */
export function renderZCodeNativeOverlayConfig(
  personalRaw: Record<string, unknown> | null,
  selection: ZCodeModelSelection,
): string {
  const base: Record<string, unknown> = personalRaw ? { ...personalRaw } : { schemaVersion: 1 }
  const existingConfig = isRecord(base.config) ? { ...base.config } : {}
  const next = {
    schemaVersion: typeof base.schemaVersion === 'number' ? base.schemaVersion : 1,
    ...base,
    config: {
      ...existingConfig,
      defaultModelSelection: {
        providerId: selection.providerId,
        modelId: selection.modelId,
      },
    },
  }
  return `${JSON.stringify(next, null, 2)}\n`
}
