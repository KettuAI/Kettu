import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { DragDropVerticalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MAX_PINNED_MODELS, type AgentStatus } from '@shared/agent-host'
import {
  encodeProviderModelChoice,
  formatContextTokens,
  resolveProviderRoute,
  supportsModelProviders,
} from '@shared/agent-providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import {
  modelLists,
  resolveProviderModelName,
  splitQualifier,
} from '@renderer/features/session/composer/model-list'
import { ModelMark, ProviderModelMark } from '@renderer/features/session/composer/model-mark'
import { isSelect } from '@renderer/features/session/composer/options'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { errorMessage } from '@renderer/lib/host'
import { useHostHas } from '@renderer/lib/host-features'
import {
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { useAgentProviderConfig } from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton, SettingSwitch } from './controls'
import { FAVORITE_MODELS_ROW } from './host-sections'
import { GroupLabel, RowGroup, RowShell } from './rows'

interface FavoriteModelItem {
  value: string
  name: string
  short: string
  under: string
  sourceKey: string
  sourceLabel: string
  icon: ReactNode
}

const DEFERRED_MODEL_ROW_CLASS =
  'k-row shrink-0 [contain-intrinsic-size:auto_48px] [content-visibility:auto] focus-within:[content-visibility:visible] hover:[content-visibility:visible]'

/**
 * An agent's favorite models, which lead its model menu's first page in the order dragged here:
 * every official and enabled Model API model it offers with a switch, the favorites first.
 */
export const FavoriteModelsGroup = memo(
  function FavoriteModelsGroup({ status }: { status: AgentStatus }) {
    const { t } = useTranslation('settings')
    const { hostId, request } = useHostScope()
    const settable = useHostHas('pinnedModels') === true
    const entry = useAgentOptionsStore((s) => optionsOn(s, hostId)[status.id])
    const loaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
    const { providers, config: providerConfig } = useAgentProviderConfig(hostId, status.id)
    // Another host's options are read when a connection to it opens; Settings may come before.
    useEffect(() => {
      if (hostId === null || loaded) return
      readHostAgentOptions(hostId).catch((e: unknown) =>
        console.warn(`Could not read the agents' models: ${errorMessage(e)}`),
      )
    }, [hostId, loaded])
    const stored = entry?.pinned
    // What was last sent shows until the host's next word on the agent's options replaces it.
    const [sent, setSent] = useState<{
      over: readonly string[] | undefined
      next: string[]
    } | null>(null)
    const [error, setError] = useState<string | null>(null)
    const pinned = sent && sent.over === stored ? sent.next : stored
    const choices = entry?.config.find((o) => o.category === 'model' && isSelect(o))?.choices
    // Only `lists.all` and `lists.several` are read below; neither depends on `pinned`, so toggling
    // a favorite avoids recomputing every model item across multi-hundred-model catalogs.
    const lists = useMemo(
      () => (choices?.length ? modelLists(choices, undefined) : null),
      [choices],
    )

    const allItems = useMemo<FavoriteModelItem[]>(() => {
      const items: FavoriteModelItem[] = []
      const officialLabel =
        status.account && status.account.kind !== 'none' && status.account.label
          ? status.account.label
          : t('agents.modelProviders.officialDefault')

      const enabledProviders = supportsModelProviders(status.harnessId)
        ? providerConfig.bindings
            .map((binding) => {
              const provider = providers.find((p) => p.id === binding.providerId)
              if (!provider) return null
              const route = resolveProviderRoute(status.harnessId, provider, binding)
              if (route.kind === 'unavailable') return null
              return { provider, binding }
            })
            .filter((item): item is NonNullable<typeof item> => item !== null)
        : []

      const officialDisabled =
        supportsModelProviders(status.harnessId) && providerConfig.officialDisabled === true
      const hasOfficial = Boolean(!officialDisabled && lists && lists.all.length > 0)
      const multiSource = (hasOfficial ? 1 : 0) + enabledProviders.length > 1

      if (!officialDisabled && lists) {
        for (const read of lists.all) {
          const [short, qualifier] = read.isDefault ? [read.name, ''] : splitQualifier(read.name)
          const sourcePart = multiSource ? officialLabel : lists.several ? read.provider : ''
          const under = [qualifier, sourcePart].filter(Boolean).join(' · ')
          items.push({
            value: read.value,
            name: read.name,
            short,
            under,
            sourceKey: '__official__',
            sourceLabel: officialLabel,
            icon: <ModelMark read={read} agentId={status.id} />,
          })
        }
      }

      for (const { provider, binding } of enabledProviders) {
        const enabled = provider.models.filter((m) => m.enabled)
        const candidates = enabled.length > 0 ? [...enabled] : [...provider.models]
        if (candidates.length === 0 && binding.mainModel?.trim()) {
          candidates.push({
            id: binding.mainModel.trim(),
            name: binding.mainModel.trim(),
            contextWindow: null,
            price: null,
            enabled: true,
            source: 'custom',
          })
        }
        for (const model of candidates) {
          const displayName = resolveProviderModelName(model.id, model.name, lists?.all)
          const ctx = model.contextWindow ? formatContextTokens(model.contextWindow) : ''
          const idNote = displayName !== model.id ? model.id : ''
          const under = [provider.name, idNote, ctx].filter(Boolean).join(' · ')
          items.push({
            value: encodeProviderModelChoice(provider.id, model.id),
            name: displayName,
            short: displayName,
            under,
            sourceKey: provider.id,
            sourceLabel: provider.name,
            icon: (
              <ProviderModelMark
                modelId={model.id}
                modelName={displayName}
                providerName={provider.name}
                providerIcon={provider.icon}
                presetId={provider.presetId}
                isLocal={provider.isLocal}
                agentId={status.id}
              />
            ),
          })
        }
      }

      return items
    }, [
      lists,
      providerConfig.bindings,
      providerConfig.officialDisabled,
      providers,
      status.account,
      status.harnessId,
      status.id,
      t,
    ])

    const { favorites, values, others, showSourceHeaders, otherGroups } = useMemo(() => {
      const byValue = new Map(allItems.map((item) => [item.value, item]))
      // A favorite the agent no longer offers is skipped, and dropped once the list is saved again.
      const nextFavorites = (pinned ?? [])
        .flatMap((v) => byValue.get(v) ?? [])
        .slice(0, MAX_PINNED_MODELS)
      const favoriteSet = new Set(nextFavorites.map((item) => item.value))
      const nextOthers = allItems.filter((item) => !favoriteSet.has(item.value))
      const distinctSources = new Set(allItems.map((item) => item.sourceKey)).size
      const grouped = distinctSources > 1

      const groups: Array<{ key: string; label: string; items: FavoriteModelItem[] }> = []
      if (grouped) {
        const bySource = new Map<
          string,
          { key: string; label: string; items: FavoriteModelItem[] }
        >()
        for (const item of nextOthers) {
          let group = bySource.get(item.sourceKey)
          if (!group) {
            group = { key: item.sourceKey, label: item.sourceLabel, items: [] }
            bySource.set(item.sourceKey, group)
            groups.push(group)
          }
          group.items.push(item)
        }
      }

      return {
        favorites: nextFavorites,
        values: nextFavorites.map((item) => item.value),
        others: nextOthers,
        showSourceHeaders: grouped,
        otherGroups: groups,
      }
    }, [allItems, pinned])

    const storedRef = useRef(stored)
    const valuesRef = useRef(values)
    useLayoutEffect(() => {
      storedRef.current = stored
      valuesRef.current = values
    }, [stored, values])

    const save = useCallback(
      (next: string[]) => {
        setError(null)
        setSent({ over: storedRef.current, next })
        request('agents.setPinnedModels', { agentId: status.id, models: next }).catch(
          (e: unknown) => {
            setSent(null)
            setError(errorMessage(e))
          },
        )
      },
      [request, status.id],
    )

    const handleToggle = useCallback(
      (value: string, add: boolean) => {
        const current = valuesRef.current
        save(add ? [...current, value] : current.filter((v) => v !== value))
      },
      [save],
    )

    const move = useCallback(
      (from: number, to: number) => {
        const next = [...valuesRef.current]
        const [value] = next.splice(from, 1)
        if (value === undefined) return
        next.splice(to, 0, value)
        save(next)
      },
      [save],
    )

    if (!settable || allItems.length === 0) return null

    const full = favorites.length >= MAX_PINNED_MODELS
    const name = t('agents.favorites.name')
    return (
      <section className="k-group" aria-label={name}>
        <div data-setting-row={FAVORITE_MODELS_ROW}>
          <GroupLabel
            group={{
              id: FAVORITE_MODELS_ROW,
              label: name,
              description: t('agents.favorites.description'),
              ...(favorites.length > 0 && { count: favorites.length }),
              actions: (
                <SetButton
                  variant="ghost"
                  disabled={favorites.length === 0}
                  onClick={() => save([])}
                >
                  {t('agents.favorites.reset')}
                </SetButton>
              ),
            }}
          />
        </div>
        <RowGroup>
          {favorites.length > 0 && (
            <SortableList className="k-sort-rows" onMove={move}>
              {favorites.map((item, index) => (
                <SortableGroup
                  key={item.value}
                  id={item.value}
                  index={index}
                  disabled={false}
                  className="k-sort-row"
                >
                  {(handleRef) => (
                    <RowShell>
                      <ModelLine item={item} on handleRef={handleRef} onToggle={handleToggle} />
                    </RowShell>
                  )}
                </SortableGroup>
              ))}
            </SortableList>
          )}
          {showSourceHeaders
            ? otherGroups.map((group) => (
                <div key={group.key} className="kmp-fav-group">
                  <div className="kmp-fav-group__h">
                    <span>{group.label}</span>
                    <small>{group.items.length}</small>
                  </div>
                  {group.items.map((item) => (
                    <div key={item.value} className={DEFERRED_MODEL_ROW_CLASS}>
                      <ModelLine item={item} on={false} full={full} onToggle={handleToggle} />
                    </div>
                  ))}
                </div>
              ))
            : others.map((item) => (
                <div key={item.value} className={DEFERRED_MODEL_ROW_CLASS}>
                  <ModelLine item={item} on={false} full={full} onToggle={handleToggle} />
                </div>
              ))}
        </RowGroup>
        {error && (
          <p role="alert" className="ui-sg-hint k-error" data-wrap="">
            {error}
          </p>
        )}
      </section>
    )
  },
  (prev, next) =>
    prev.status.id === next.status.id &&
    prev.status.harnessId === next.status.harnessId &&
    prev.status.account?.kind === next.status.account?.kind &&
    prev.status.account?.label === next.status.account?.label,
)

/** A model's row: the handle of a favorite, the model's mark and name, and its switch. */
const ModelLine = memo(function ModelLine({
  item,
  on,
  full = false,
  handleRef,
  onToggle,
}: {
  item: FavoriteModelItem
  on: boolean
  /** Whether the favorites are full, so this one cannot be added. */
  full?: boolean
  handleRef?: (element: Element | null) => void
  onToggle: (value: string, add: boolean) => void
}) {
  const { t } = useTranslation('settings')
  const move = t('agents.favorites.move', { name: item.name })
  const control = (
    <SettingSwitch
      label={item.name}
      checked={on}
      disabled={full}
      onChange={() => onToggle(item.value, !on)}
    />
  )
  return (
    <div className="ui-sg-row k-sort-line">
      {handleRef ? (
        <button
          ref={handleRef}
          type="button"
          className="k-sort-handle"
          aria-label={move}
          title={move}
        >
          <Icon icon={DragDropVerticalIcon} size={16} />
        </button>
      ) : (
        <span aria-hidden className="k-sort-gap" />
      )}
      <span className="k-sort-icon" aria-hidden>
        {item.icon}
      </span>
      <span className="ui-sg-label">
        <b>{item.short}</b>
        {item.under && <small>{item.under}</small>}
      </span>
      <span className="ui-sg-control">
        {full ? (
          <Tooltip>
            {/* A disabled switch gets no pointer events, so a wrapper holds the tooltip. */}
            <TooltipTrigger render={<span className="flex" />}>{control}</TooltipTrigger>
            <TooltipContent>
              {t('agents.favorites.full', { count: MAX_PINNED_MODELS })}
            </TooltipContent>
          </Tooltip>
        ) : (
          control
        )}
      </span>
    </div>
  )
})
