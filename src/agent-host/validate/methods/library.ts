import { fields, sessionId, string, ID_CHARS, none, absolutePath, flag, agentId } from '../fields'
import { invalidParams } from '../../errors'
import {
  memoryListParams,
  memoryScope,
  memoryId,
  memoryDraft,
  memoryProviders,
  memoryBackendId,
} from '../memory'
import {
  isMigrationSourceId,
  MIGRATION_MAX_BOTS,
  MIGRATION_MAX_BOT_HANDLE_CHARS,
  MIGRATION_MAX_BOT_ID_CHARS,
  validateMigrationPlanV1,
  type MigrationApplyOptions,
  type MigrationBotImportOverride,
} from '@shared/migration-contract'
import { BOT_NAME_CHARS, normalizeBotAvatar } from '@shared/bots'
import { botGrants } from '../bots'
import type { ValidatorsOf } from './types'
import type { Platform } from '@shared/platform'

// What one import names: each agent's memory of each project, and the entries ticked for global.
const MEMORY_IMPORT_SOURCES = 1_000
const MEMORY_IMPORT_KEYS = 10_000

/** Checks the parameters of the `settings.*`, `memory.*`, `migration.*` methods. */
export function libraryValidators(
  platform: Platform,
): ValidatorsOf<'settings' | 'memory' | 'migration'> {
  return {
    'settings.answerChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'change' && o.decision !== 'keep') {
        throw invalidParams('decision must be change or keep')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'settings.undoChange': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'memory.overview': none,
    'memory.list': (params) => memoryListParams(params, platform),
    'memory.query': (params) => memoryListParams(params, platform),
    'memory.get': (params) => {
      const o = fields(params)
      return { scope: memoryScope(o.scope, platform), id: memoryId(o) }
    },
    'memory.save': (params) => {
      const o = fields(params)
      if (o.id !== null && o.id !== undefined && typeof o.id !== 'string') {
        throw invalidParams('id must be a memory id or null')
      }
      return {
        scope: memoryScope(o.scope, platform),
        id: o.id === null || o.id === undefined ? null : memoryId(o),
        draft: memoryDraft(o.draft),
      }
    },
    'memory.remove': (params) => {
      const o = fields(params)
      return { scope: memoryScope(o.scope, platform), id: memoryId(o) }
    },
    'memory.undo': (params) => ({ undo: string(fields(params), 'undo', ID_CHARS) }),
    'memory.moveToGlobal': (params) => {
      const o = fields(params)
      return { project: absolutePath(o, 'project', platform), id: memoryId(o) }
    },
    'memory.setEnabled': (params) => ({ enabled: flag(fields(params), 'enabled') }),
    'memory.setBotEnabled': (params) => ({ enabled: flag(fields(params), 'enabled') }),
    'memory.setProviders': (params) => memoryProviders(params),
    'memory.backendStatus': (params) => ({ backendId: memoryBackendId(fields(params)) }),
    'memory.importScan': none,
    'memory.import': (params) => {
      const o = fields(params)
      const { sources, global } = o
      if (!Array.isArray(sources) || sources.length > MEMORY_IMPORT_SOURCES) {
        throw invalidParams(`sources must be an array of at most ${MEMORY_IMPORT_SOURCES}`)
      }
      if (!Array.isArray(global) || global.length > MEMORY_IMPORT_KEYS) {
        throw invalidParams(`global must be an array of at most ${MEMORY_IMPORT_KEYS} keys`)
      }
      return {
        sources: sources.map((item: unknown) => {
          const source = fields(item)
          return {
            agentId: agentId(source),
            project: absolutePath(source, 'project', platform),
          }
        }),
        global: global.map((key: unknown) => string({ key }, 'key', ID_CHARS)),
      }
    },
    'migration.detect': none,
    'migration.cacheStatus': none,
    'migration.clearCache': none,
    'migration.scan': (params) => {
      const o = fields(params)
      const scanId = string(o, 'scanId', ID_CHARS)
      if (!isMigrationSourceId(o.source)) {
        throw invalidParams('source must be one of orca, t3, or paseo')
      }
      const sourceDir =
        o.sourceDir === undefined ? undefined : absolutePath(o, 'sourceDir', platform)
      return {
        scanId,
        source: o.source,
        ...(sourceDir !== undefined ? { sourceDir } : {}),
      }
    },
    'migration.cancelScan': (params) => {
      const o = fields(params)
      return { scanId: string(o, 'scanId', ID_CHARS) }
    },
    'migration.inspectOffline': (params) => {
      const o = fields(params)
      return {
        scanId: string(o, 'scanId', ID_CHARS),
        targetPath: absolutePath(o, 'targetPath', platform),
      }
    },
    'migration.apply': (params) => {
      const o = fields(params)
      const applyId = o.applyId === undefined ? undefined : string(o, 'applyId', ID_CHARS)
      const validated = validateMigrationPlanV1(o.plan)
      if (!validated.ok) throw invalidParams(validated.error)
      const offlineHandle =
        o.offlineHandle === undefined ? undefined : string(o, 'offlineHandle', ID_CHARS)
      const rawOpts = fields(o.options)
      let botOverrides: MigrationBotImportOverride[] | undefined
      if (rawOpts.botOverrides !== undefined) {
        if (
          !Array.isArray(rawOpts.botOverrides) ||
          rawOpts.botOverrides.length > MIGRATION_MAX_BOTS
        ) {
          throw invalidParams('botOverrides must be a bounded array')
        }
        botOverrides = rawOpts.botOverrides.map((entry) => {
          const item = fields(entry)
          const botId = string(item, 'botId', MIGRATION_MAX_BOT_ID_CHARS)
          const name = item.name === undefined ? undefined : string(item, 'name', BOT_NAME_CHARS)
          const handle =
            item.handle === undefined
              ? undefined
              : string(item, 'handle', MIGRATION_MAX_BOT_HANDLE_CHARS)
          let avatar = undefined
          if (item.avatar !== undefined) {
            const normalized = normalizeBotAvatar(item.avatar)
            if (!normalized || (normalized.kind !== 'preset' && normalized.kind !== 'monogram')) {
              throw invalidParams('botOverrides[].avatar must be a preset or monogram avatar')
            }
            avatar = normalized
          }
          const grants =
            item.grants === undefined
              ? undefined
              : botGrants(item.grants).filter((g) => g.kind === 'project')
          return {
            botId,
            ...(name !== undefined ? { name } : {}),
            ...(handle !== undefined ? { handle } : {}),
            ...(avatar !== undefined ? { avatar } : {}),
            ...(grants !== undefined ? { grants } : {}),
          }
        })
      }
      const options: MigrationApplyOptions = {
        importProjects: rawOpts.importProjects === true,
        importSessions: rawOpts.importSessions === true,
        importBots: rawOpts.importBots === true,
        importRepoInitScripts: rawOpts.importRepoInitScripts === true,
        ...(typeof rawOpts.clearCacheAfter === 'boolean'
          ? { clearCacheAfter: rawOpts.clearCacheAfter }
          : {}),
        ...(botOverrides !== undefined ? { botOverrides } : {}),
      }
      return {
        ...(applyId !== undefined ? { applyId } : {}),
        plan: validated.plan,
        ...(offlineHandle !== undefined ? { offlineHandle } : {}),
        options,
      }
    },
    'migration.cancelApply': (params) => {
      const o = fields(params)
      return { applyId: string(o, 'applyId', ID_CHARS) }
    },
  }
}
