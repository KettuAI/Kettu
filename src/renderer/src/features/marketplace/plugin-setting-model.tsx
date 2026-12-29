// The control of a plugin's `model` setting: a model of one of the user's model providers, or one
// an agent offers, from a menu with a list for each.

import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { encodeProviderModelChoice, supportsModelProviders } from '@shared/agent-providers'
import { harnessOf, type AgentId } from '@shared/agents'
import {
  allowAgentModelsInPluginSetting,
  isPluginModelChoiceSupported,
  modelAskOfferedProviders,
} from '@shared/plugin-model-ask'
import { modelChoice, type PluginModelChoice } from '@shared/plugin-settings'
import { settingTitle } from '@shared/plugins'
import { offeredProviderModels } from '@shared/providers'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { listedOrigins, providerModelOrigin } from '@renderer/features/agents/model-origins'
import { UpstreamWord } from '@renderer/features/agents/model-words'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { ControlError, SelectFace } from '@renderer/features/settings/controls'
import {
  modelGroups,
  modelName,
  pinnedFace,
  rowValue,
} from '@renderer/features/settings/model-picker-options'
import { ModelRadioGroups } from '@renderer/features/settings/model-radio-groups'
import { currentLocale } from '@renderer/lib/i18n'
import { agentKey, optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName, menuAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import type { FieldProps } from './plugin-setting-fields'

const NONE = 'none'
const keyOf = (choice: PluginModelChoice | null): string =>
  choice === null
    ? NONE
    : 'provider' in choice
      ? `provider\0${choice.provider}\0${choice.model}`
      : `agent\0${choice.agent}\0${choice.model}`

export function ModelSetting({ setting, value, onCommit, pluginPermissions }: FieldProps) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const { hostId, useAgentsStore } = useHostScope()
  const allowAgents = allowAgentModelsInPluginSetting(pluginPermissions)
  const agents = useAgentsStore(useShallow((s) => (allowAgents ? menuAgents(s.order, s.byId) : [])))
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const firstReads = useAgentOptionsStore((s) => s.firstReads)
  const { providers, configs } = useHostModelProviders(hostId)
  const choice = modelChoice(value)
  const unsupported =
    choice !== null && !isPluginModelChoiceSupported(choice, { providers, allowAgents })
  const current = keyOf(
    choice && 'agent' in choice
      ? { ...choice, model: rowValue(options[choice.agent as AgentId], choice.model) }
      : choice,
  )

  const contextOf = (agentId: AgentId) => ({
    agentId,
    providers,
    config: configs[agentId],
    account: agents.find(({ id }) => id === agentId)?.account,
    officialLabel: t('settings:agents.modelProviders.officialDefault'),
  })
  // An agent's models are read only once the menu opens, since a first read starts the agent.
  const readModels = useCallback(() => {
    for (const { id } of agents) {
      const official = !(
        supportsModelProviders(harnessOf(id)) && configs[id]?.officialDisabled === true
      )
      if (official) void readFirstOptions(hostId, id)
    }
  }, [agents, configs, hostId])

  const provider =
    choice && 'provider' in choice ? providers.find((item) => item.id === choice.provider) : null
  const agent = choice && 'agent' in choice ? (choice.agent as AgentId) : null
  const face =
    choice === null
      ? { value: t('plugin.field.notSet') }
      : 'provider' in choice
        ? pinnedFace(
            '',
            {
              origin: providerModelOrigin(providers, {
                providerId: choice.provider,
                modelId: choice.model,
              }) ?? { source: choice.provider, upstream: '' },
              name:
                provider?.models.find((model) => model.id === choice.model)?.name || choice.model,
            },
            choice.model,
          )
        : pinnedFace(
            agentName(agent!, hostId),
            modelName(options[agent!], choice.model, contextOf(agent!)),
            choice.model,
          )
  const pick = (next: PluginModelChoice | null): void => {
    if (keyOf(next) !== current) void onCommit(next)
  }
  const offered = allowAgents
    ? providers
        .map((item) => ({ provider: item, models: offeredProviderModels(item) }))
        .filter(({ models }) => models.length > 0)
    : modelAskOfferedProviders(providers)
  const origins = listedOrigins({ lists: null, account: null, ownName: '', bound: offered })
  const originOf = (providerId: string, modelId: string) =>
    origins.get(encodeProviderModelChoice(providerId, modelId))

  return (
    <>
      <ControlError error={unsupported ? t('plugin.field.unsupportedModel') : null} />
      <DropdownMenu onOpenChange={(open) => open && readModels()}>
        <DropdownMenuTrigger
          className="ui-ss-select k-select"
          aria-label={settingTitle(setting, currentLocale())}
          aria-invalid={unsupported || undefined}
        >
          <SelectFace
            mark={
              choice === null ? undefined : 'provider' in choice ? (
                <ProviderMark
                  id={choice.provider}
                  name={provider?.name}
                  icon={provider?.icon}
                  presetId={provider?.presetId}
                  size={15}
                />
              ) : (
                <AgentMark agent={agent!} hostId={hostId} />
              )
            }
            {...face}
            placeholder={choice === null}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuRadioGroup value={current} onValueChange={() => pick(null)}>
            <DropdownMenuRadioItem value={NONE} closeOnClick>
              {t('plugin.field.notSet')}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          {unsupported && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled className="whitespace-normal text-hint text-warning">
                {t('plugin.field.unsupportedModel')}
              </DropdownMenuItem>
            </>
          )}
          {offered.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('plugin.field.providers')}</DropdownMenuLabel>
                {offered.map(({ provider: item, models }) => (
                  <DropdownMenuSub key={item.id}>
                    <DropdownMenuSubTrigger>
                      <ProviderMark
                        id={item.id}
                        name={item.name}
                        icon={item.icon}
                        presetId={item.presetId}
                        size={15}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {originOf(item.id, models[0]!.id)?.source ?? item.name}
                      </span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-w-80">
                      <DropdownMenuRadioGroup value={current}>
                        {models.map((model) => {
                          const next = { provider: item.id, model: model.id }
                          return (
                            <DropdownMenuRadioItem
                              key={model.id}
                              value={keyOf(next)}
                              title={model.id}
                              closeOnClick
                              onClick={() => pick(next)}
                            >
                              <span className="min-w-0 flex-1 truncate">
                                {model.name || model.id}
                              </span>
                              <UpstreamWord upstream={originOf(item.id, model.id)?.upstream} />
                            </DropdownMenuRadioItem>
                          )
                        })}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                ))}
              </DropdownMenuGroup>
            </>
          )}
          {!allowAgents && offered.length === 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled className="whitespace-normal text-hint text-tertiary">
                {t('plugin.field.noAskProviders')}
              </DropdownMenuItem>
            </>
          )}
          {allowAgents && agents.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('plugin.field.agents')}</DropdownMenuLabel>
                {agents.map((item) => {
                  const groups = modelGroups(options[item.id], contextOf(item.id))
                  const mark = <AgentMark agent={item.id} size={15} hostId={hostId} />
                  if (groups.length === 0) {
                    const reading = firstReads[agentKey(hostId, item.id)]?.reading === true
                    return (
                      <DropdownMenuItem key={item.id} disabled>
                        {mark}
                        <span className="min-w-0 flex-1 truncate">{item.name}</span>
                        <span className="shrink-0 pl-4 text-hint text-tertiary">
                          {t(
                            reading
                              ? 'settings:general.lightModel.reading'
                              : 'settings:general.lightModel.noModels',
                          )}
                        </span>
                      </DropdownMenuItem>
                    )
                  }
                  return (
                    <DropdownMenuSub key={item.id}>
                      <DropdownMenuSubTrigger>
                        {mark}
                        <span className="min-w-0 flex-1 truncate">{item.name}</span>
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="max-w-80">
                        <DropdownMenuRadioGroup value={current}>
                          <ModelRadioGroups
                            groups={groups}
                            valueOf={(model) => keyOf({ agent: item.id, model: model.value })}
                            onPick={(model) => pick({ agent: item.id, model: model.value })}
                          />
                        </DropdownMenuRadioGroup>
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  )
                })}
              </DropdownMenuGroup>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
