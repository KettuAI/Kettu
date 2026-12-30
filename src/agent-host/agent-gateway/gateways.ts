// The gateways the agents' own configurations name, and the models each lists. Kettu reads a list
// with the address and key it finds there and keeps it, without the key, by the rules a model
// provider's list follows.

import path from 'node:path'
import type {
  AgentGateway,
  AgentGatewayModels,
  AgentGatewayTrouble,
  AgentGatewayUpdate,
} from '@shared/agent-gateway'
import { isAgentId } from '@shared/agents'
import { addLogSecret } from '@shared/log/process-log'
import { providerNewModels } from '@shared/provider-new-models'
import { applyProviderModelsBatchSet } from '@shared/provider-mutation-queue'
import {
  PROVIDER_NEW_MODELS,
  isLoopbackUrl,
  isModelMissingUpstream,
  offeredProviderModels,
  providerModelsCleared,
  type ProviderModel,
  type ProviderNewModels,
} from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { hostLabelOf } from '../providers/backup'
import { knownModels } from '../providers/model-facts'
import { fetchProviderModels } from '../providers/probe'
import { mergeUpstreamModels } from '../providers/upstream-models'
import type { Fetch } from '../proxy-fetch'
import { isObject } from '../settings-file'
import { JsonFile, type LogFn } from '../storage'
import type { ConfiguredGateway } from './config'
import { servedIds, type GatewayModelList } from './listing'

/** A list read more recently than this is not asked for again, unless the user does. */
const FRESH_MS = 30_000
/** Ticks set in a row are told of once. */
const TELL_MS = 500
/** How long a session that starts waits for a gateway that never listed its models yet. */
const FIRST_LIST_MS = 4_000

interface StoredGateway {
  /** Its address without credentials: another one is another gateway, with a list of its own. */
  address: string
  models: ProviderModel[]
  /** The user ticked or unticked a model. */
  picked?: boolean
  /** Those the agent's configuration names that the user took out of the menu. */
  unticked?: string[]
  newModels?: ProviderNewModels
  checkedAt: number
}

export interface AgentGatewaysFile {
  version: 1
  agents: Partial<Record<AgentId, StoredGateway>>
}

export interface AgentGatewaysDeps {
  file: JsonFile<AgentGatewaysFile>
  fetch: Fetch
  /** The gateway the agent's configuration names now, or null when it names none. */
  configured(agentId: AgentId): Promise<ConfiguredGateway | null>
  /** The agents that may have one. */
  agents(): readonly AgentId[]
  /** Whether the agent uses it: the user can switch an agent's own models off. */
  inUse(agentId: AgentId): boolean
  /** What `view` tells of the agent's gateway changed. */
  changed(agentId: AgentId): void
  /** The models in the agent's menu changed after they were last handed out. */
  menuChanged(agentId: AgentId): void
  now?(): number
  firstListMs?: number
  tellMs?: number
}

interface Live {
  configured: ConfiguredGateway
  address: string
  trouble: AgentGatewayTrouble | null
  askedAt: number | null
  revision: number
  reading: Promise<void> | null
  /** The key its models were last read with. */
  readWith?: string | null
  /** The menu's models as last handed out or told of. */
  menu: string
  telling?: ReturnType<typeof setTimeout>
}

function parseStored(value: unknown): StoredGateway | null {
  if (!isObject(value) || typeof value.address !== 'string' || !Array.isArray(value.models)) {
    return null
  }
  const models = value.models.filter(
    (model: unknown): model is ProviderModel =>
      isObject(model) && typeof model.id === 'string' && typeof model.enabled === 'boolean',
  )
  const policy = PROVIDER_NEW_MODELS.find((one) => one === value.newModels)
  return {
    address: value.address,
    models,
    ...(value.picked === true ? { picked: true } : {}),
    ...(Array.isArray(value.unticked)
      ? { unticked: value.unticked.filter((id: unknown) => typeof id === 'string') }
      : {}),
    ...(policy ? { newModels: policy } : {}),
    checkedAt: typeof value.checkedAt === 'number' ? value.checkedAt : 0,
  }
}

export function agentGatewaysFile(userDataPath: string, log: LogFn): JsonFile<AgentGatewaysFile> {
  return new JsonFile<AgentGatewaysFile>({
    file: path.join(userDataPath, 'state', 'agent-gateways.json'),
    version: 1,
    migrations: {},
    parse: (data) => {
      if (!isObject(data.agents)) return 'agents is not an object'
      const agents: AgentGatewaysFile['agents'] = {}
      for (const [agentId, value] of Object.entries(data.agents)) {
        const stored = isAgentId(agentId) ? parseStored(value) : null
        if (stored) agents[agentId as AgentId] = stored
      }
      return { version: 1, agents }
    },
    empty: () => ({ version: 1, agents: {} }),
    log,
  })
}

/** The gateway's ids of the models `ids` stand for. */
function servedOf(ids: Iterable<string>, models: readonly ProviderModel[]): Set<string> {
  const served = servedIds(models.map((model) => model.id))
  return new Set([...ids].flatMap((id) => served(id) ?? []))
}

/** A context length from public data goes: the agent's configuration or the agent decides it. */
function asListed({ contextFilled, ...model }: ProviderModel): ProviderModel {
  return contextFilled ? { ...model, contextWindow: null } : model
}

/** What the gateway listed; what the configuration names is in the menu until the user unticks it. */
function modelsIn({ named }: ConfiguredGateway, kept: StoredGateway): ProviderModel[] {
  const configured = servedOf(named, kept.models)
  for (const id of kept.unticked ?? []) configured.delete(id)
  return kept.models
    .map(asListed)
    .map((model) =>
      configured.has(model.id) && !model.enabled ? { ...model, enabled: true } : model,
    )
}

/** A menu the configuration spells out is the one to start from, instead of Kettu's own choice. */
function startingMenu(
  { menu, named }: ConfiguredGateway,
  models: readonly ProviderModel[],
): ProviderModel[] {
  if (servedOf(menu, models).size === 0) return [...models]
  const configured = servedOf(named, models)
  return models.map((model) => ({ ...model, enabled: configured.has(model.id) }))
}

/** What the menu shows of the gateway, to tell whether it changed. */
function menuOf({ configured }: Live, kept: StoredGateway | null): string {
  const shown = kept
    ? modelsIn(configured, kept).filter((model) => !isModelMissingUpstream(model))
    : []
  return JSON.stringify(shown.map((model) => [model.id, model.enabled, model.isNew === true]))
}

export class AgentGateways {
  private readonly live = new Map<AgentId, Live>()
  private stored: AgentGatewaysFile['agents'] = {}
  private revision = 0

  constructor(private readonly deps: AgentGatewaysDeps) {}

  async load(): Promise<void> {
    this.stored = (await this.deps.file.load()).agents
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  /** The agent's gateway as last seen, or null while its configuration names none. */
  view(agentId: AgentId): AgentGateway | null {
    const live = this.live.get(agentId)
    if (!live) return null
    return {
      address: live.address,
      file: live.configured.file,
      checkedAt: this.keptFor(agentId, live)?.checkedAt ?? null,
      trouble: live.trouble,
      revision: live.revision,
    }
  }

  models(agentId: AgentId): AgentGatewayModels {
    const live = this.live.get(agentId)
    const kept = live && this.keptFor(agentId, live)
    const models = live && kept ? modelsIn(live.configured, kept) : []
    return { models, newModels: providerNewModels({ models, newModels: kept?.newModels }) }
  }

  /**
   * The models to list for a session of the agent; null leaves the agent's own. A gateway that
   * never listed any is asked now, for as long as a start can wait.
   */
  async offered(agentId: AgentId): Promise<GatewayModelList | null> {
    const live = await this.sync(agentId)
    if (!live) return null
    if (!this.keptFor(agentId, live)) {
      const waitMs = this.deps.firstListMs ?? FIRST_LIST_MS
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        this.read(agentId, live),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs))),
      ]).finally(() => clearTimeout(timer))
    }
    const kept = this.keptFor(agentId, live)
    live.menu = menuOf(live, kept)
    if (!kept || kept.models.length === 0) return null
    const offered = offeredProviderModels({
      models: modelsIn(live.configured, kept),
      modelsPicked: kept.picked === true,
      disabled: false,
    })
    return {
      address: live.address,
      offered: [
        ...offered.filter((model) => model.isNew),
        ...offered.filter((model) => !model.isNew),
      ],
      known: new Set(kept.models.map((model) => model.id)),
      named: live.configured.named,
      menu: live.configured.menu,
    }
  }

  /**
   * Reads the agent's configuration again, and its gateway's models when they are not fresh.
   * Without `tell` the caller reads the menu again itself.
   */
  async refresh(agentId: AgentId, force = false, tell = true): Promise<void> {
    const live = await this.sync(agentId)
    if (!live) return
    const since = live.askedAt === null ? Infinity : this.now() - live.askedAt
    if (!force && live.trouble === null && since >= 0 && since < FRESH_MS) return
    await this.read(agentId, live)
    if (tell) this.tellMenu(agentId, live)
  }

  /** Reads the agents' configurations again, without asking any gateway. */
  async syncAll(): Promise<void> {
    await Promise.all(this.deps.agents().map((agentId) => this.sync(agentId)))
  }

  async refreshDueModels(localMs: number, remoteMs: number): Promise<void> {
    await Promise.all(
      this.deps.agents().map(async (agentId) => {
        const live = await this.sync(agentId)
        if (!live || !this.deps.inUse(agentId)) return
        const every = isLoopbackUrl(live.configured.baseUrl) ? localMs : remoteMs
        if (live.askedAt !== null && this.now() - live.askedAt < every) return
        await this.refresh(agentId, true)
      }),
    )
  }

  update({ agentId, ticks, newModels }: AgentGatewayUpdate): AgentGatewayModels {
    const live = this.live.get(agentId)
    const kept = live && this.keptFor(agentId, live)
    if (!live || !kept) return this.models(agentId)
    const others = (kept.unticked ?? []).filter((id) => !ticks?.ids.includes(id))
    this.keep(agentId, live, {
      ...kept,
      ...(ticks
        ? {
            models: applyProviderModelsBatchSet(
              modelsIn(live.configured, kept),
              ticks.ids,
              ticks.enabled,
            ),
            picked: true,
            unticked: ticks.enabled ? others : [...others, ...ticks.ids],
          }
        : {}),
      ...(newModels ? { newModels } : {}),
    })
    this.deps.changed(agentId)
    this.tellMenu(agentId, live)
    return this.models(agentId)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** What the gateway listed before; nothing of the gateway an earlier address stood for. */
  private keptFor(agentId: AgentId, live: Live): StoredGateway | null {
    const kept = this.stored[agentId]
    return kept?.address === live.address ? kept : null
  }

  private keep(agentId: AgentId, live: Live, kept: StoredGateway): void {
    this.stored = { ...this.stored, [agentId]: kept }
    live.revision = ++this.revision
    this.deps.file.save({ version: 1, agents: this.stored })
  }

  /** The agent's gateway as its configuration names it now. */
  private async sync(agentId: AgentId): Promise<Live | null> {
    const configured = await this.deps.configured(agentId).catch(() => null)
    const before = this.live.get(agentId)
    if (!configured) {
      if (this.live.delete(agentId)) this.deps.changed(agentId)
      return null
    }
    const address = hostLabelOf(configured.baseUrl)
    if (configured.key) addLogSecret(configured.key)
    if (before && before.address === address) {
      // Another key may be let in where the last one was refused.
      if (before.configured.key !== configured.key) before.askedAt = null
      before.configured = configured
      return before
    }
    const live: Live = {
      configured,
      address,
      trouble: null,
      askedAt: null,
      revision: ++this.revision,
      reading: null,
      menu: '',
    }
    // The options kept from the last run hold the models kept with them.
    live.menu = menuOf(live, this.keptFor(agentId, live))
    clearTimeout(before?.telling)
    this.live.set(agentId, live)
    this.deps.changed(agentId)
    return live
  }

  private read(agentId: AgentId, live: Live): Promise<void> {
    live.reading ??= this.readNow(agentId, live)
      // An answer that cannot be read leaves the models as they are.
      .catch(() => {})
      .finally(() => {
        live.reading = null
      })
    return live.reading
  }

  private async readNow(agentId: AgentId, live: Live): Promise<void> {
    const { baseUrl, protocol, authKind, key, headers } = live.configured
    live.askedAt = this.now()
    const answer = await fetchProviderModels({
      endpoints: { [protocol]: baseUrl },
      authKind,
      headers,
      apiKey: key,
      fetch: this.deps.fetch,
    })
    if (this.live.get(agentId) !== live) return
    const kept = this.keptFor(agentId, live)
    if (answer.outcome !== 'ok') {
      const trouble: AgentGatewayTrouble | null =
        answer.errorKind === 'not_running'
          ? 'not-running'
          : answer.errorKind === 'timeout'
            ? 'unreachable'
            : answer.errorKind === 'auth_invalid' && key !== null
              ? 'key-refused'
              : null
      if (trouble === live.trouble) return
      live.trouble = trouble
      this.deps.changed(agentId)
      return
    }
    live.trouble = null
    const now = this.now()
    const before = kept ? modelsIn(live.configured, kept) : []
    const { models } = mergeUpstreamModels(before, answer.models, {
      isLocal: isLoopbackUrl(baseUrl),
      complete: answer.modelsComplete !== false,
      cleared: providerModelsCleared({ models: before, modelsPicked: kept?.picked === true }),
      picked: kept?.picked === true,
      newModels: kept?.newModels ?? null,
      reconnected: live.readWith !== undefined && live.readWith !== key,
      now,
    })
    live.readWith = key
    if (models.length > 0 || kept) {
      this.keep(agentId, live, {
        address: live.address,
        ...(kept?.picked ? { picked: true } : {}),
        ...(kept?.unticked ? { unticked: kept.unticked } : {}),
        ...(kept?.newModels ? { newModels: kept.newModels } : {}),
        models: knownModels(kept ? models : startingMenu(live.configured, models)),
        checkedAt: now,
      })
    }
    this.deps.changed(agentId)
  }

  private tellMenu(agentId: AgentId, live: Live): void {
    const menu = menuOf(live, this.keptFor(agentId, live))
    if (menu === live.menu) return
    live.menu = menu
    clearTimeout(live.telling)
    live.telling = setTimeout(() => {
      if (this.live.get(agentId) === live) this.deps.menuChanged(agentId)
    }, this.deps.tellMs ?? TELL_MS)
    live.telling.unref?.()
  }
}
