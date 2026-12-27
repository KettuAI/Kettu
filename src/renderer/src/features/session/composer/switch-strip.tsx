import { ArrowDataTransferHorizontalIcon, UserStar01Icon } from '@hugeicons/core-free-icons'
import { motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { decodeProviderModelChoice, isKettuManagedModelChoice } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, SessionProviderView } from '@shared/thread'
import type { PendingSwitch } from '@renderer/stores/agent-switch'
import { Button } from '@renderer/components/ui/button'
import { Switch } from '@renderer/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { fadeExit } from '@renderer/lib/motion'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  namedModelLine,
  ownModelName,
  providerModelOrigin,
  type NamedModel,
} from '@renderer/features/agents/model-origins'
import { useModelLine } from '@renderer/features/agents/model-line'
import { useLevelName } from './level-name'
import { type SelectOption } from './levels'
import { modelLists, resolveProviderModelName, shownChoice, splitChoiceName } from './model-list'
import { isSelect } from './options'
import { Notice } from './notice'

function shownOption(option: SelectOption | undefined): string | null {
  if (!option) return null
  const value = option.pending?.value ?? String(option.value)
  const choice = shownChoice(option.choices, value)
  return choice ? splitChoiceName(choice)[1] : value
}

function shownModel(config: readonly ConfigOption[]): NamedModel | null {
  const option = config.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
  if (!option) return null
  const value = option.pending?.value ?? String(option.value)
  return ownModelName(option.choices, value) ?? { origin: null, name: value }
}

function shown(config: readonly ConfigOption[], category: ConfigOption['category']): string | null {
  const option = config.find((o): o is SelectOption => o.category === category && isSelect(o))
  return shownOption(option)
}

function shownProviderModel(
  provider: SessionProviderView,
  providers: readonly ModelProvider[],
  config: readonly ConfigOption[],
): NamedModel | null {
  const record = providers.find((p) => p.id === provider.providerId)
  const rawModelId = provider.model.trim()
  if (!rawModelId) {
    const name = record?.name?.trim() || provider.providerId
    return name ? { origin: null, name } : null
  }
  const modelEntry = record?.models.find((m) => m.id === rawModelId)
  const modelOption = config.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
  const officialChoices = modelOption?.choices.filter(
    (c) => !isKettuManagedModelChoice(c) && decodeProviderModelChoice(c.value) === null,
  )
  const officialModels =
    officialChoices && officialChoices.length > 0
      ? modelLists(officialChoices, undefined).all
      : undefined
  const name = resolveProviderModelName(rawModelId, modelEntry?.name, officialModels)
  const origin = providerModelOrigin(providers, {
    providerId: provider.providerId,
    modelId: rawModelId,
  })
  return { origin: origin ?? { source: provider.providerId, upstream: '' }, name }
}

/**
 * The note at the top of the composer's box while another agent or role is staged to take the
 * session over from the next message, carrying the earlier conversation with it.
 */
export function SwitchStrip({
  currentAgentId,
  agentName,
  config,
  pending,
  provider = null,
  providers = [],
  leftProvider = null,
  leftUsable = false,
  effortOption,
  currentRoleTitle,
  onSummarize,
  onUndo,
}: {
  currentAgentId: AgentId
  agentName: string
  /** The options it will start with, as the menu shows them. */
  config: readonly ConfigOption[]
  pending: PendingSwitch
  /** Active third-party model provider staged for the next turn, matching the model menu. */
  provider?: SessionProviderView | null
  /** Host model providers used to resolve the staged provider and model display names. */
  providers?: readonly ModelProvider[]
  /** The session's provider the agent does not go on with, and whether it could. */
  leftProvider?: string | null
  leftUsable?: boolean
  /** Resolved effort option for the staged agent/provider (null when unsupported). */
  effortOption?: SelectOption | null
  /** Active role title on the session before this switch, if any. */
  currentRoleTitle?: string | null
  onSummarize: (on: boolean) => void
  /** Absent where the session cannot go on with its own agent. */
  onUndo?: () => void
}) {
  const { t } = useTranslation('composer')
  const levelName = useLevelName()
  const line = useModelLine()
  const agentChanged = pending.agentId !== currentAgentId
  const roleChanged = pending.role !== undefined
  const model = provider ? shownProviderModel(provider, providers, config) : shownModel(config)
  const levelOption =
    effortOption === undefined
      ? config.find((o): o is SelectOption => o.category === 'thought_level' && isSelect(o))
      : effortOption
  const effort =
    levelOption &&
    levelName(levelOption.pending?.value ?? String(levelOption.value), shownOption(levelOption))
  const mode = shown(config, 'mode')
  const settings = [model ? namedModelLine(line, model, effort) : effort, mode]
    .filter(Boolean)
    .join(' · ')
  const exitedRole = pending.prevRoleTitle ?? currentRoleTitle ?? ''

  const headline = pending.role
    ? agentChanged
      ? t('switchAgent.stripRoleWithAgent', { agent: agentName, role: pending.role.title })
      : t('switchAgent.stripRoleSameAgent', { role: pending.role.title })
    : pending.role === null
      ? agentChanged
        ? t('switchAgent.stripRoleExitWithAgent', { agent: agentName, role: exitedRole })
        : t('switchAgent.stripRoleExit', { role: exitedRole })
      : currentRoleTitle
        ? t('switchAgent.stripKeepRole', { agent: agentName, role: currentRoleTitle })
        : t('switchAgent.strip', { agent: agentName })

  const left = leftProvider
    ? t(leftUsable ? 'switchAgent.leavesProvider' : 'switchAgent.cannotUseProvider', {
        agent: agentName,
        provider: leftProvider,
      })
    : null

  const icon =
    roleChanged && !agentChanged ? (
      <Glyph icon={UserStar01Icon} className="size-4 shrink-0 text-accent-foreground" />
    ) : (
      <Glyph icon={ArrowDataTransferHorizontalIcon} className="size-4 shrink-0 text-tertiary" />
    )

  const summarize = (
    <Tooltip>
      <TooltipTrigger
        render={<label className="flex items-center gap-1.5 text-xs text-secondary" />}
      >
        <Switch size="sm" checked={pending.summarize} onCheckedChange={onSummarize} />
        {t('switchAgent.summarize')}
      </TooltipTrigger>
      <TooltipContent>{t('switchAgent.summarizeHint', { agent: agentName })}</TooltipContent>
    </Tooltip>
  )

  return (
    <Notice
      kind="switch-agent"
      place="box"
      icon={roleChanged && !agentChanged ? UserStar01Icon : ArrowDataTransferHorizontalIcon}
      title={headline}
      note={[
        ...(roleChanged ? [t('switchAgent.carryoverNote'), t('switchAgent.cacheRebuildNote')] : []),
        settings,
        left,
      ]
        .filter(Boolean)
        .join(' · ')}
      buttons={onUndo ? [{ id: 'undo', label: t('switchAgent.undo'), onPress: onUndo }] : undefined}
      control={summarize}
    >
      <motion.div
        exit={fadeExit}
        className="kettu-switch flex w-full animate-in flex-wrap items-center gap-x-2.5 gap-y-1.5 fade-in animation-duration-(--duration-fast)"
      >
        {icon}
        <div className="min-w-0 flex-[1_1_14rem] text-primary">
          <p>{headline}</p>
          {(roleChanged || settings) && (
            <p className="text-xs text-tertiary">
              {roleChanged && (
                <>
                  <span>{t('switchAgent.carryoverNote')}</span>
                  <span aria-hidden="true"> · </span>
                  <span className="text-warning">{t('switchAgent.cacheRebuildNote')}</span>
                  {settings && <span aria-hidden="true"> · </span>}
                </>
              )}
              {settings}
            </p>
          )}
          {left && <p className="text-xs text-warning">{left}</p>}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          {summarize}
          {onUndo && (
            <Button size="xs" variant="outline" onClick={onUndo}>
              {t('switchAgent.undo')}
            </Button>
          )}
        </div>
      </motion.div>
    </Notice>
  )
}
