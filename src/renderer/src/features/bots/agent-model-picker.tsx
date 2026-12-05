// One picker for a Bot's main chat: the agents on a rail at the left, the viewed agent's models
// and its own effort levels on the Model Picker's card at the right. Viewing an agent changes
// nothing; picking one of its models switches the agent and the model together.

import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { modelHasNoLevels } from '@shared/effort'
import type { AgentId, ConfigOption } from '@shared/thread'
import { ModelPicker, Swap, type PickerModel } from '@renderer/components/affect/model-picker'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { SettingsGlyph } from '@renderer/features/account/avatar'
import { EffortDial } from '@renderer/features/session/composer/effort-dial'
import { dialStops, type SelectOption } from '@renderer/features/session/composer/levels'
import {
  defaultUses,
  matchesModel,
  modelLists,
} from '@renderer/features/session/composer/model-list'
import { pickerModels } from '@renderer/features/session/composer/picker-models'
import { isSelect } from '@renderer/features/session/composer/options'
import { agentTag, type AgentTag } from '@renderer/features/session/new-session/agent-tag'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { useStartModels } from '@renderer/features/session/new-session/use-start-config'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { errorMessage } from '@renderer/lib/host'
import { newestLimits } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  agentKey,
  optionsLoaded,
  optionsOn,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { agentsOn, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { useBackLayer } from '@renderer/stores/back-layers'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useSettingsStore } from '@renderer/stores/settings'
import { refreshLimits } from '@renderer/stores/usage'
import { openAgentSettings } from '@renderer/stores/view'
import { useBotAgentChoices } from './bot-page-model'

/** What a Bot's main chat runs: the agent, its model and effort, null for the agent's own. */
export interface AgentChoice {
  agentId: AgentId
  model: string | null
  effort: string | null
}

const isModel = (o: ConfigOption): o is SelectOption => o.category === 'model' && isSelect(o)
const isLevel = (o: ConfigOption): o is SelectOption =>
  o.category === 'thought_level' && isSelect(o)

/** The levels an agent offers on `model`, else on whatever model it starts on. */
function levelsOn(
  options:
    | { config?: ConfigOption[]; levels?: Record<string, ConfigOption>; noLevels?: string[] }
    | undefined,
  model: string | undefined,
): SelectOption | undefined {
  if (modelHasNoLevels(options?.noLevels, model)) return undefined
  const own = model ? options?.levels?.[model] : undefined
  return own && isLevel(own) ? own : options?.config?.find(isLevel)
}

/** The rail's agents: the Bot's own stays listed whatever its state, so it always shows. */
function useRailAgents(hostId: string | null, current: AgentId): AgentStatus[] {
  const listed = useBotAgentChoices(hostId)
  const own = useAgentsStore((s) => agentsOn(s, hostId).byId[current])
  return useMemo(
    () => (own && !listed.some((a) => a.id === own.id) ? [own, ...listed] : listed),
    [own, listed],
  )
}

export function AgentModelPicker({
  hostId,
  value,
  owner,
  onChange,
  side = 'top',
  align = 'end',
  className,
}: {
  /** The Bot's home host, null for this computer. */
  hostId: string | null
  value: AgentChoice
  /** Whose agent this is, as the picker names it: "Pick a model to switch Dev to Codex". */
  owner: string
  onChange: (next: AgentChoice) => void
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  className?: string
}) {
  const { t } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const [open, setOpen] = useState(false)
  const [viewed, setViewed] = useState<AgentId>(value.agentId)
  // An effort set on an agent only viewed, applied with the model picked there.
  const [viewEffort, setViewEffort] = useState<Partial<Record<AgentId, string | null>>>({})
  const [preview, setPreview] = useState<string | null>(null)
  const agents = useRailAgents(hostId, value.agentId)
  const shown = agents.find((a) => a.id === viewed) ?? agents.find((a) => a.id === value.agentId)
  const shownId = shown?.id ?? value.agentId
  const current = shownId === value.agentId
  const effortControl = useSettingsStore((s) => s.settings.appearance.effortControl)

  const ownOptions = useAgentOptionsStore((s) => optionsOn(s, hostId)[value.agentId])
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId)[shownId])
  const cacheRead = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  const firstRead = useAgentOptionsStore((s) => s.firstReads[agentKey(hostId, shownId)])
  // Until its first read has ended, unless it waits for a sign-in, which reads nothing.
  const reading =
    !options && shown?.signIn !== 'required' && (!cacheRead || !firstRead || firstRead.reading)

  useOverlayPresence(open, { dismissible: true })
  useBackLayer(open, () => setOpen(false))

  // An agent never read before reads its options once, in no session, when it is first viewed.
  useEffect(() => {
    if (open && cacheRead && !options) void readFirstOptions(hostId, shownId)
  }, [open, cacheRead, options, hostId, shownId])

  // The plan limits the rail's tags say, read again as the agent menu does on opening.
  useEffect(() => {
    if (!open) return
    for (const status of agents) {
      if (status.state !== 'ready' || !status.capabilities.reports) continue
      refreshLimits(status.id, hostId).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    // Only on opening; the agents' statuses change while it is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hostId])

  const changeOpen = (next: boolean) => {
    if (next) {
      setViewed(value.agentId)
      setViewEffort({})
    }
    setOpen(next)
  }

  const modelOf = (opts: typeof options, saved: string | null): string | undefined => {
    const option = opts?.config?.find(isModel)
    if (!saved) return typeof option?.value === 'string' ? option.value : undefined
    const choices = option?.choices ?? []
    if (choices.some((c) => c.value === saved)) return saved
    const byId = choices.filter((c) => c.modelId === saved)
    return byId.length === 1 ? byId[0]!.value : saved
  }
  const ownModel = modelOf(ownOptions, value.model)
  const listed = current ? ownModel : undefined
  const modelOption = options?.config?.find(isModel)
  const lists = useMemo(
    () =>
      modelLists(modelOption?.choices ?? [], listed, {
        pinned: options?.pinned,
        recent: options?.recent,
      }),
    [modelOption, listed, options?.pinned, options?.recent],
  )
  const rows = pickerModels(lists, shownId, tc)
  const { more, byValue } = rows
  // The card's heading names the agent, so the rows carry no strength bars without their columns.
  const models = rows.models.map((m): PickerModel => ({
    id: m.id,
    name: m.name,
    ...(m.short ? { short: m.short } : {}),
    ...(m.description ? { description: m.description } : {}),
    ...(m.icon ? { icon: m.icon } : {}),
  }))

  // The levels of the model in use, or of the one the viewed agent starts on.
  const levels = levelsOn(options, current ? ownModel : modelOf(options, null))
  const effortNow = current
    ? (value.effort ?? (levels?.value as string | undefined))
    : (viewEffort[shownId] ?? (levels?.value as string | undefined))
  const dial = levels ? dialStops(levels, effortNow) : null
  const efforts =
    dial?.stops.map((s) => ({
      id: s.value,
      label: s.name,
      ...(s.isDefault ? { trigger: false as const } : {}),
    })) ?? []
  const pickEffort = (next: string) => {
    const stop = dial?.stops.find((s) => s.value === next)
    const effort = !stop || stop.isDefault ? null : next
    if (current) onChange({ ...value, effort })
    else setViewEffort((all) => ({ ...all, [shownId]: effort }))
  }

  const pickModel = (id: string) => {
    const read = byValue.get(id)
    const model = !read || read.isDefault ? null : id
    // An effort carries over only to a model that offers the same level.
    const wanted = current ? value.effort : (viewEffort[shownId] ?? null)
    const offered = levelsOn(options, id)?.choices.some((c) => c.value === wanted)
    onChange({ agentId: shownId, model, effort: wanted && offered ? wanted : null })
  }

  // The trigger: the Bot's own agent, its model and a level other than the agent's Default.
  const ownLists = useMemo(
    () => modelLists(ownOptions?.config?.find(isModel)?.choices ?? [], ownModel),
    [ownOptions, ownModel],
  )
  const ownRead = ownLists.chosen
  const ownName =
    (ownRead?.isDefault ? defaultUses(ownRead, ownLists.all) : null) ??
    ownRead?.name ??
    agents.find((a) => a.id === value.agentId)?.name ??
    value.agentId
  const ownLevels = levelsOn(ownOptions, ownModel)
  const ownDial = ownLevels
    ? dialStops(ownLevels, value.effort ?? (ownLevels.value as string | undefined))
    : null
  // While the dial turns, the trigger follows the level at its mark.
  const ownShown = (current ? preview : null) ?? ownDial?.shown
  const ownStop = ownDial?.stops.find((s) => s.value === ownShown)
  const ownLevel = ownStop && !ownStop.isDefault ? ownStop.name : null
  const agentName = (id: AgentId) => agents.find((a) => a.id === id)?.name ?? id

  const now = useNow()
  const limitView = useLimitView()
  const readings = usePlanReadings()
  const ids = useMemo(() => agents.map((a) => a.id), [agents])
  const startModels = useStartModels(hostId, ids)
  const tags = useMemo(
    () =>
      new Map(
        agents.map((status) => [
          status.id,
          agentTag(status, {
            now,
            view: limitView,
            limits: newestLimits(readings, status),
            model: startModels.get(status.id),
          }),
        ]),
      ),
    [agents, now, limitView, readings, startModels],
  )
  const shownTag = tags.get(shownId) ?? null

  return (
    // Marks inside show this host's agents, the second-account dots included.
    <AgentMarkHost.Provider value={hostId}>
      <div data-composer-own className={cn('contents', className)}>
        <ModelPicker
          className="kettu-model-picker kettu-agent-picker"
          side={side}
          align={align}
          open={open}
          onOpenChange={changeOpen}
          trigger={
            <>
              <span className="ui-mdpc__glyph kettu-agent-picker__glyph" aria-hidden="true">
                <AgentMark agent={value.agentId} size={14} hostId={hostId} />
              </span>
              <span className="ui-mdpc__name" title={ownName}>
                <Swap id={`${value.agentId}:${ownName}`}>{ownName}</Swap>
              </span>
              {ownLevel && (
                <span className="ui-mdpc__detail">
                  <Swap id={ownLevel}>{ownLevel}</Swap>
                </span>
              )}
            </>
          }
          triggerLabel={t('picker.label', {
            agent: agentName(value.agentId),
            model: ownName,
          })}
          rail={
            <AgentRail
              agents={agents}
              viewed={shownId}
              current={value.agentId}
              tags={tags}
              hostId={hostId}
              onView={setViewed}
              onManage={() => {
                changeOpen(false)
                openAgentSettings(null)
              }}
            />
          }
          head={<RailHead status={shown} tag={shownTag} />}
          busy={reading ? t('picker.reading', { agent: agentName(shownId) }) : undefined}
          idleCaption={
            current ? undefined : t('picker.switchTo', { name: owner, agent: agentName(shownId) })
          }
          models={reading ? [] : models}
          more={reading ? [] : more}
          moreFilter={(m, query) => {
            const read = byValue.get(m.id)
            return read ? matchesModel(read, query) : m.name.toLowerCase().includes(query)
          }}
          // Viewing another agent checks none of its rows.
          value={current ? (lists.chosen?.value ?? '') : ''}
          onChange={pickModel}
          efforts={reading ? [] : efforts}
          effort={(current ? preview : null) ?? dial?.shown ?? ''}
          onEffortChange={pickEffort}
          effortLabel={levels?.name || tc('controls.effort')}
          effortSlot={
            !reading && levels && dial && effortControl === 'dial' ? (
              <EffortDial
                className="kettu-model-picker__dial"
                label={levels.name || tc('controls.effort')}
                stops={dial.stops}
                value={dial.shown}
                onChange={pickEffort}
                onPreview={current ? setPreview : undefined}
              />
            ) : undefined
          }
          toggles={[]}
          labels={{
            model: tc('controls.model'),
            settings: tc('controls.modelSettings'),
            speed: tc('controls.speed'),
            quality: tc('controls.quality'),
            cost: tc('controls.cost'),
            varies: tc('controls.varies'),
            moreModels: tc('controls.moreModels'),
            searchModels: tc('controls.searchModels'),
            noModels:
              firstRead?.error && !options
                ? t('picker.readFailed', { agent: agentName(shownId) })
                : tc('controls.noModels'),
            noMatch: tc('controls.noModelMatch'),
            choose: tc('controls.chooseModel'),
          }}
        />
      </div>
    </AgentMarkHost.Provider>
  )
}

/** The card's quiet heading: the viewed agent, its harness when it is an added one, and its tag. */
function RailHead({ status, tag }: { status: AgentStatus | undefined; tag: AgentTag | null }) {
  if (!status) return null
  const label = status.isDefault ? status.name : `${status.name} · ${status.harnessName}`
  return (
    <>
      <span className="kettu-agent-picker__head">
        {status.color && (
          <span
            aria-hidden
            className="kettu-agent-picker__head-dot"
            style={{ backgroundColor: `var(--agent-${status.color})` }}
          />
        )}
        <span className="kettu-agent-picker__head-name">{label}</span>
      </span>
      {tag && (
        <span
          className="kettu-agent-picker__tag"
          data-tone={tag.tone}
          title={tag.title ?? undefined}
        >
          {tag.text}
        </span>
      )}
    </>
  )
}

/** The agents, one mark each; the one in use keeps a bar at the edge while another is viewed. */
function AgentRail({
  agents,
  viewed,
  current,
  tags,
  hostId,
  onView,
  onManage,
}: {
  agents: AgentStatus[]
  viewed: AgentId
  current: AgentId
  tags: ReadonlyMap<AgentId, AgentTag | null>
  hostId: string | null
  onView: (id: AgentId) => void
  onManage: () => void
}) {
  const { t } = useTranslation('bots')
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const at = agents.findIndex((a) => a.id === viewed)
    const next = agents[(at + step + agents.length) % agents.length]
    if (!next) return
    onView(next.id)
    event.currentTarget
      .querySelector<HTMLElement>(`[data-agent="${CSS.escape(next.id)}"]`)
      ?.focus({ preventScroll: true })
  }
  return (
    <div className="kettu-agent-picker__rail">
      <div
        role="tablist"
        aria-orientation="vertical"
        aria-label={t('picker.agents')}
        className="kettu-agent-picker__agents"
        onKeyDown={onKeyDown}
      >
        {agents.map((status) => {
          const tag = tags.get(status.id)
          return (
            <Tooltip key={status.id}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    role="tab"
                    data-agent={status.id}
                    aria-selected={status.id === viewed}
                    tabIndex={status.id === viewed ? 0 : -1}
                    aria-label={status.name}
                    data-current={status.id === current ? '' : undefined}
                    className="kettu-agent-picker__agent"
                    onClick={() => onView(status.id)}
                  />
                }
              >
                <AgentMark agent={status.id} size={18} hostId={hostId} />
                {tag && tag.tone !== 'muted' && (
                  <span aria-hidden className="kettu-agent-picker__alert" data-tone={tag.tone} />
                )}
              </TooltipTrigger>
              <TooltipContent side="left">{status.name}</TooltipContent>
            </Tooltip>
          )
        })}
      </div>
      {/* Settings set up this computer's agents, not another host's. */}
      {hostId === null && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={t('picker.manage')}
                className="kettu-agent-picker__agent kettu-agent-picker__manage"
                onClick={onManage}
              />
            }
          >
            <SettingsGlyph />
          </TooltipTrigger>
          <TooltipContent side="left">{t('picker.manage')}</TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}
