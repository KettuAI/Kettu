import type { AgentInstallMethod } from '@shared/agent-host'
import {
  none,
  fields,
  agentId,
  optionalString,
  string,
  ID_CHARS,
  absolutePath,
  optionalFlag,
  TEXT_CHARS,
  flag,
  languageTag,
  sessionId,
  PATH_CHARS,
} from '../fields'
import { invalidParams } from '../../errors'
import { modelValues } from '../git'
import { validateGatewayUpdate } from '../../agent-gateway/validate'
import { REPORT_ORIGINS, REPORT_ERROR_MAX, type ReportOrigin } from '@shared/report'
import { optionalUsageFilterValue } from '../sessions'
import { dayStarts, range, clock } from '../usage'
import {
  validateProviderId,
  validateProviderCreate,
  validateProviderUpdate,
  validateApiKeyValue,
  validateEndpoints,
  validateProviderTest,
  validateProviderSyncApply,
  validateProviderRefreshBalances,
  validateProviderRefreshModels,
} from '../../providers/validate'
import {
  validateProvidersDiscover,
  validateAgentProviderImport,
  validateAgentProviderAgentParam,
  validateAgentProvidersSetSelected,
  validateAgentProviderUpdateBinding,
  validateAgentProviderDisconnect,
  validateAgentProviderSetDefault,
  validateAgentProviderSetOfficialDisabled,
} from '../../providers/agent-validate'
import type { ValidatorsOf } from './types'
import { requestShapes } from './shapes'
import type { Platform } from '@shared/platform'

const INSTALL_METHODS: ReadonlySet<unknown> = new Set<AgentInstallMethod['id']>([
  'archive',
  'brew',
  'script',
  'winget',
  'npm',
])

/** Checks the parameters of the `agents.*`, `proxy.*`, `usage.*`, `providers.*`, `agentProviders.*`, `protocolBridge.*` methods. */
export function agentsValidators(
  platform: Platform,
): ValidatorsOf<'agents' | 'proxy' | 'usage' | 'providers' | 'agentProviders' | 'protocolBridge'> {
  const { agent, agentWithForce } = requestShapes(platform)
  return {
    'agents.list': none,
    'agents.check': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      return o.agentId === undefined ? {} : { agentId: agentId(o) }
    },
    'agents.reloadEnvironment': none,
    'agents.detectedPrograms': none,
    'agents.environment': none,
    'proxy.status': none,
    'proxy.test': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const parsedAgentId = o.agentId === undefined ? undefined : agentId(o)
      const url = optionalString(o, 'url', 2048)
      if (url !== undefined && /[\r\n\0]/.test(url)) {
        throw invalidParams('url must be a single-line proxy URL')
      }
      return {
        ...(parsedAgentId !== undefined ? { agentId: parsedAgentId } : {}),
        ...(url !== undefined ? { url } : {}),
      }
    },
    'agents.authenticate': (params) => {
      const o = fields(params)
      return { agentId: agentId(o), methodId: string(o, 'methodId', ID_CHARS) }
    },
    'agents.cancelSignIn': agent,
    'agents.startAgyLogin': agent,
    'agents.finishAgyLogin': (params) => {
      const o = fields(params)
      const code = string(o, 'code', 8192)
      if (!code.trim() || /[\r\n\0]/.test(code)) {
        throw invalidParams('code must be a single-line authorization code or callback URL')
      }
      return { agentId: agentId(o), code }
    },
    'agents.cancelAgyLogin': agent,
    'agents.probeAgyFolder': (params) => {
      const o = fields(params)
      return { folder: absolutePath(o, 'folder', platform) }
    },
    'agents.logout': agent,
    'agents.clearCredentials': agent,
    'agents.checkSharedAccount': (params) => {
      const o = fields(params)
      return {
        agentId: agentId(o),
        ...(o.accept !== undefined ? { accept: string(o, 'accept', 512) } : {}),
      }
    },
    'agents.providerAction': (params) => {
      const o = fields(params)
      const providerId = string(o, 'providerId', ID_CHARS)
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(providerId)) {
        throw invalidParams('providerId contains invalid characters')
      }
      const action = o.action
      if (action !== 'logout' && action !== 'activate' && action !== 'set-key') {
        throw invalidParams('action must be logout, activate or set-key')
      }
      const base = { agentId: agentId(o), providerId, action }
      if (action === 'set-key') {
        if (o.credentialId !== undefined) throw invalidParams('set-key takes no credentialId')
        const key = string(o, 'key', 4096)
        if (/[\r\n\0]/.test(key) || !key.trim()) throw invalidParams('key is invalid')
        return { ...base, action, key }
      }
      if (o.key !== undefined) throw invalidParams('Only set-key accepts a key')
      return { ...base, action, credentialId: string(o, 'credentialId', ID_CHARS) }
    },
    'agents.retry': agent,
    'agents.reinstall': agent,
    'agents.checkUpdates': none,
    'agents.skipUpdate': agent,
    'agents.unskipUpdate': agent,
    'agents.update': agent,
    'agents.updateCli': agent,
    'agents.setApiKey': (params) => {
      const o = fields(params)
      const baseUrl = optionalString(o, 'baseUrl', 2048)
      const model = optionalString(o, 'model', 256)
      return {
        agentId: agentId(o),
        key: string(o, 'key', 4096),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(model !== undefined ? { model } : {}),
      }
    },
    'agents.clearApiKey': agent,
    'agents.install': (params) => {
      const o = fields(params)
      const method = o.method
      if (method !== undefined && !INSTALL_METHODS.has(method)) {
        throw invalidParams('method must be archive, brew, script, winget or npm')
      }
      return {
        agentId: agentId(o),
        ...(method !== undefined ? { method: method as AgentInstallMethod['id'] } : {}),
      }
    },
    'agents.installOffer': agent,
    'agents.cancelTask': agent,
    'agents.uninstall': (params) => {
      const o = fields(params)
      if (o.removeProgram !== undefined && typeof o.removeProgram !== 'boolean') {
        throw invalidParams('removeProgram must be a boolean')
      }
      return {
        agentId: agentId(o),
        ...(o.removeProgram !== undefined ? { removeProgram: o.removeProgram as boolean } : {}),
      }
    },
    'agents.readOptions': (params) => {
      const o = fields(params)
      return {
        agentId: agentId(o),
        projectPath: o.projectPath === null ? null : absolutePath(o, 'projectPath', platform),
      }
    },
    'agents.readFirstOptions': agent,
    'agents.refreshOptions': agent,
    'agents.checkOptions': none,
    'agents.gatewayModels': agent,
    'agents.refreshGateway': agentWithForce,
    'agents.updateGateway': (params) => validateGatewayUpdate(fields(params), agentId),
    'agents.refreshLimits': agentWithForce,
    'agents.spendReset': (params) => {
      const o = fields(params)
      const creditId = string(o, 'creditId', ID_CHARS)
      if (!/^[\w-]+$/.test(creditId)) throw invalidParams('creditId is not a credit id')
      const requestId = string(o, 'requestId', ID_CHARS)
      // The vendor's idempotency key is a UUID v4, so a retry carries the same one.
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)
      ) {
        throw invalidParams('requestId must be a UUID v4')
      }
      return { agentId: agentId(o), creditId, requestId }
    },
    'agents.details': agent,
    'agents.claudeSettings': agent,
    'agents.setClaudeSetting': (params) => {
      const o = fields(params)
      const change = fields(o.change)
      if (change.setting === 'promptCacheTtl') {
        const value = change.value
        if (value !== null && value !== '5m' && value !== '1h') {
          throw invalidParams('change.value must be 5m, 1h or null')
        }
        return { agentId: agentId(o), change: { setting: 'promptCacheTtl', value } }
      }
      if (change.setting !== 'autoCompactWindow') {
        throw invalidParams('change.setting must be autoCompactWindow or promptCacheTtl')
      }
      const value = change.value
      if (value !== null && typeof value !== 'number') {
        throw invalidParams('change.value must be a number or null')
      }
      return {
        agentId: agentId(o),
        change: {
          setting: 'autoCompactWindow',
          model: change.model === null ? null : string(change, 'model', 256),
          value,
        },
      }
    },
    'agents.autoCompact': agent,
    'agents.setAutoCompact': (params) => {
      const o = fields(params)
      const change = fields(o.change)
      const value = change.value
      if (value !== null && (typeof value !== 'number' || !Number.isInteger(value))) {
        throw invalidParams('change.value must be a whole number or null')
      }
      return {
        agentId: agentId(o),
        change: { model: change.model === null ? null : string(change, 'model', 256), value },
      }
    },
    'agents.codebuddySettings': agent,
    'agents.setCodebuddySite': (params) => {
      const o = fields(params)
      const change = fields(o.change)
      if (
        change.site !== 'automatic' &&
        change.site !== 'international' &&
        change.site !== 'china'
      ) {
        throw invalidParams('change.site must be international, china or automatic')
      }
      return { agentId: agentId(o), change: { site: change.site } }
    },
    'agents.refreshAccount': (params) => {
      const o = fields(params)
      const force = optionalFlag(o, 'force')
      const afterSignIn = optionalFlag(o, 'afterSignIn')
      return {
        agentId: agentId(o),
        ...(force !== undefined ? { force } : {}),
        ...(afterSignIn !== undefined ? { afterSignIn } : {}),
      }
    },
    'agents.options': none,
    'agents.pinModel': (params) => {
      const o = fields(params)
      return {
        agentId: agentId(o),
        model: string(o, 'model', TEXT_CHARS),
        pinned: flag(o, 'pinned'),
      }
    },
    'agents.setPinnedModels': (params) => {
      const o = fields(params)
      const reorder = optionalFlag(o, 'reorder')
      return {
        agentId: agentId(o),
        models: modelValues(o, 'models'),
        ...(reorder !== undefined ? { reorder } : {}),
      }
    },
    'agents.lightAgents': none,
    'agents.draftReport': (params) => {
      const o = fields(params)
      const absent = (key: string): boolean => o[key] === null || o[key] === undefined
      if (!absent('origin') && !(REPORT_ORIGINS as readonly unknown[]).includes(o.origin))
        throw invalidParams('origin is not a place reports open from')
      const error = o.error
      if (!absent('error') && (typeof error !== 'string' || error.length > REPORT_ERROR_MAX))
        throw invalidParams(`error must be text of at most ${REPORT_ERROR_MAX} characters`)
      const language = languageTag(o)
      return {
        origin: absent('origin') ? null : (o.origin as ReportOrigin),
        sessionId: absent('sessionId') ? null : sessionId(o),
        agentId: absent('agentId') ? null : agentId(o),
        error: absent('error') ? null : (error as string),
        language,
      }
    },
    'agents.listSessions': (params) => {
      const o = fields(params)
      const cursor = optionalString(o, 'cursor', TEXT_CHARS)
      return {
        agentId: agentId(o),
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(o.allFolders === true ? { allFolders: true } : {}),
      }
    },
    'usage.summary': (params) => {
      const o = fields(params)
      if (o.scope !== 'computer' && o.scope !== 'kettu') {
        throw invalidParams('scope must be computer or kettu')
      }
      const model = optionalUsageFilterValue(o, 'model', 512)
      const project = optionalUsageFilterValue(o, 'project', PATH_CHARS)
      return {
        dayStarts: dayStarts(o),
        ...range(o),
        scope: o.scope,
        ...(o.clock === undefined ? {} : { clock: clock(o.clock) }),
        ...(model === undefined ? {} : { model }),
        ...(project === undefined ? {} : { project }),
      }
    },
    'usage.total': (params) => range(fields(params)),
    'usage.status': none,
    'usage.sync': none,
    'usage.reimport': agent,
    'usage.clearRecord': none,
    'usage.externalQuotas': none,
    'usage.refreshExternalQuotas': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      const out: { sourceKey?: string; force?: boolean } = {}
      if (o.sourceKey !== undefined) {
        out.sourceKey = string(o, 'sourceKey', ID_CHARS)
      }
      if (o.force !== undefined) {
        if (typeof o.force !== 'boolean') throw invalidParams('force must be a boolean')
        out.force = o.force
      }
      return out
    },
    'providers.list': none,
    'providers.get': (params) => ({ providerId: validateProviderId(fields(params).providerId) }),
    'providers.presets': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      const refresh = optionalFlag(o, 'refresh')
      return refresh === undefined ? {} : { refresh }
    },
    'providers.create': validateProviderCreate,
    'providers.update': validateProviderUpdate,
    'providers.setKey': (params) => {
      const o = fields(params)
      return {
        providerId: validateProviderId(o.providerId),
        apiKey: validateApiKeyValue(o.apiKey),
      }
    },
    'providers.confirmKey': (params) => {
      const o = fields(params)
      return {
        providerId: validateProviderId(o.providerId),
        endpoints: validateEndpoints(o.endpoints, true),
      }
    },
    'providers.clearKey': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.remove': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.test': validateProviderTest,
    'providers.refreshBalance': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.refreshBalances': validateProviderRefreshBalances,
    'providers.syncModels': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.applyModelSync': validateProviderSyncApply,
    'providers.refreshModels': validateProviderRefreshModels,
    'providers.discover': validateProvidersDiscover,
    'providers.import': validateAgentProviderImport,
    'agentProviders.listAll': none,
    'agentProviders.get': validateAgentProviderAgentParam,
    'agentProviders.setSelected': validateAgentProvidersSetSelected,
    'agentProviders.updateBinding': validateAgentProviderUpdateBinding,
    'agentProviders.disconnect': validateAgentProviderDisconnect,
    'agentProviders.setDefault': validateAgentProviderSetDefault,
    'agentProviders.setOfficialDisabled': validateAgentProviderSetOfficialDisabled,
    'agentProviders.discover': validateAgentProviderAgentParam,
    'agentProviders.import': validateAgentProviderImport,
    'protocolBridge.ensure': none,
  }
}
