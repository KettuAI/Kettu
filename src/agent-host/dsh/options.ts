// A DeepSeek Harness session's options: its model, which is one of the models its home configures,
// that model's reasoning level, its mode (permission preset or plan mode), and on DSH 0.4+
// (`--profile sdk-preset`) its agent preset. Its process starts with the model, level, and preset.

import { carriedEffort, formatEffortLabel } from '@shared/effort'
import type { ConfigOption } from '@shared/thread'
import { t } from '../i18n'
import type { Provider } from './credentials'
import type { ListedModel } from './listing'
import { isBuiltInPresetId, type DshAgentPreset } from './presets'
import type { Routes } from './routes'

export const CONFIG = {
  mode: 'mode',
  agentPreset: 'agent_preset',
  model: 'model',
  effort: 'effort',
} as const

/** The models dsh 0.2.2 ships for DeepSeek's own routes, which it lists until a file replaces them. */
const BUILT_IN = [
  { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', efforts: null },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', efforts: null },
] as const

/** The reasoning levels of DeepSeek's own models. */
export const DEEPSEEK_EFFORTS = ['off', 'low', 'high', 'max'] as const
const DEEPSEEK_EFFORT = 'high'
const DEEPSEEK_PROVIDERS: readonly string[] = ['deepseek-official', 'deepseek-account']
const DEEPSEEK_GROUP = 'DeepSeek'

/** The level that sends none, so another route's model runs at its endpoint's own. */
export const DEFAULT_LEVEL = 'default'

/** The modes, in the menu's order: plan mode, then the permission presets from narrow to broad. */
export const MODES = ['plan', 'read-only', 'workspace-write', 'danger-full-access'] as const

export type Mode = (typeof MODES)[number]

export const DEFAULT_PRESET = 'workspace-write'

export function isMode(value: string): value is Mode {
  return (MODES as readonly string[]).includes(value)
}

/** A model the session can run on, as the model menu offers it. */
export interface ModelChoice {
  /** The menu's value: the bare id on DeepSeek's own route, else the route and the id. */
  value: string
  /** The route's name in dsh; null for DeepSeek's own, which the sign-in picks. */
  provider: string | null
  model: string
  name: string
  group: string
  /** The levels its menu offers; empty when the model declares none. */
  efforts: readonly string[]
  /** The level a session starts it on; null when it has none. */
  effort: string | null
  /** dsh's own names for its levels, shown for a level Kettu has no name for. */
  effortNames?: Readonly<Record<string, string>>
}

/**
 * The models the home's files name, which stand in until dsh's own list is read. DeepSeek's own
 * need its sign-in, so a home that is not signed in to DeepSeek lists them only when it has no
 * other route, where they lead to the sign-in.
 */
export function modelChoices(routes: Routes, signedIn: Provider | null): ModelChoice[] {
  const choices: ModelChoice[] = []
  const add = (choice: ModelChoice): void => {
    if (!choices.some((listed) => listed.value === choice.value)) choices.push(choice)
  }
  // dsh saves the level chosen in its own pages with the model new sessions start on.
  const chosen = (provider: string | null, model: string, efforts: readonly string[]) => {
    const { selection } = routes
    if (!selection?.effort || selection.model !== model) return null
    const own = DEEPSEEK_PROVIDERS.includes(selection.provider)
    if (!(provider === null ? own : selection.provider === provider)) return null
    return carriedEffort(efforts, selection.effort)
  }
  if (signedIn !== null || routes.groups.length === 0) {
    // The account route takes its catalog from the account service, not from the key route's.
    const own = signedIn === 'deepseek-account' ? null : routes.deepseek
    const wanted = routes.deepseek?.effort ?? DEEPSEEK_EFFORT
    for (const model of own?.models ?? BUILT_IN) {
      const efforts: readonly string[] = model.efforts ?? DEEPSEEK_EFFORTS
      add({
        value: model.id,
        provider: null,
        model: model.id,
        name: model.name,
        group: DEEPSEEK_GROUP,
        efforts,
        effort:
          chosen(null, model.id, efforts) ?? carriedEffort(efforts, wanted) ?? efforts[0] ?? null,
      })
    }
  }
  for (const group of routes.groups) {
    for (const model of group.models) {
      const declared = model.efforts ?? []
      const efforts = declared.length > 0 ? [DEFAULT_LEVEL, ...declared] : []
      add({
        value: `${group.provider}/${model.id}`,
        provider: group.provider,
        model: model.id,
        // The menu sets a name's provider back and shows the model.
        name: `${group.name}/${model.name}`,
        group: group.name,
        efforts,
        effort:
          efforts.length === 0
            ? null
            : (chosen(group.provider, model.id, declared) ??
              (group.effort ? carriedEffort(declared, group.effort) : null) ??
              DEFAULT_LEVEL),
      })
    }
  }
  return choices
}

/**
 * The models dsh lists itself, as the menu offers them: the same models under the same names as
 * in dsh's own pickers. The models of the DeepSeek route the home is signed in on keep their bare
 * ids, as sessions before stored them; every other model is named with its route.
 */
export function listedModelChoices(
  listed: readonly ListedModel[],
  routes: Routes,
  signedIn: Provider | null,
): ModelChoice[] {
  const own: string = signedIn ?? 'deepseek-official'
  const level = (id: string): string => (id === '' ? DEFAULT_LEVEL : id)
  const choices: ModelChoice[] = []
  for (const model of listed) {
    const bare = model.provider === own
    const value = bare ? model.model : `${model.provider}/${model.model}`
    if (choices.some((choice) => choice.value === value)) continue
    const efforts = model.efforts.map((effort) => level(effort.id))
    const saved = routes.selection
    const chosen =
      saved?.effort && saved.provider === model.provider && saved.model === model.model
        ? saved.effort
        : null
    choices.push({
      value,
      provider: model.provider,
      model: model.model,
      name: bare ? model.name : `${model.group}/${model.name}`,
      group: model.group,
      efforts,
      effort:
        (chosen ? carriedEffort(efforts, chosen) : null) ??
        (model.effort === null
          ? null
          : (carriedEffort(efforts, level(model.effort)) ?? efforts[0] ?? null)),
      effortNames: Object.fromEntries(
        model.efforts.map((effort) => [level(effort.id), effort.name]),
      ),
    })
  }
  return choices
}

/** The choice a route and model of dsh's stand for, such as the ones its events name. */
export function choiceOf(
  choices: readonly ModelChoice[],
  provider: string,
  model: string,
): ModelChoice | undefined {
  const own = DEEPSEEK_PROVIDERS.includes(provider)
  return choices.find(
    (choice) =>
      choice.model === model && (choice.provider === provider || (own && choice.provider === null)),
  )
}

/** The model a new session starts on: the one dsh's own pages chose, else the first listed. */
export function startChoice(choices: readonly ModelChoice[], routes: Routes): ModelChoice | null {
  const chosen = routes.selection
  return (chosen && choiceOf(choices, chosen.provider, chosen.model)) || choices[0] || null
}

/** What the session's choices are now, which the mode, agent preset, model and effort menus show. */
export interface Choices {
  /** A model choice's value. */
  model: string
  effort: string | null
  /** Configured effort levels for a custom provider model (`[]` when none are tunable). */
  customEfforts?: readonly string[]
  preset: string
  plan: boolean
  /** Selected DSH 0.4+ agent preset id (`standard`, `ptc`, custom id, etc.); omitted on < 0.4. */
  agentPreset?: string | null
  /** True once a turn has started and DSH has fixed the session's agent preset. */
  agentPresetLocked?: boolean
}

export const MODE_KEYS = {
  plan: 'plan',
  'read-only': 'readOnly',
  'workspace-write': 'workspaceWrite',
  'danger-full-access': 'fullAccess',
} as const

/** A level's own name, the same in every interface language; only Default is Kettu's to name. */
function levelName(level: string, model?: ModelChoice): string {
  if (level === DEFAULT_LEVEL) return t('dsh.effort.default')
  return model?.effortNames?.[level] ?? formatEffortLabel(level) ?? level
}

function presetDisplay(preset: DshAgentPreset): { name: string; description?: string } {
  if (preset.builtIn && isBuiltInPresetId(preset.id)) {
    return {
      name: t(`dsh.agentPreset.builtIn.${preset.id}`),
      description: t(`dsh.agentPreset.builtIn.${preset.id}Description`),
    }
  }
  return {
    name: preset.name?.trim() || preset.id,
    ...(preset.description?.trim() ? { description: preset.description.trim() } : {}),
  }
}

/** Resolves a saved DeepSeek Harness agent preset for resuming an existing session. */
export function savedDshAgentPreset(
  harness: string,
  record: { acpSessionId: string; config?: Readonly<Record<string, unknown>> },
  liveConfig: readonly ConfigOption[] | undefined,
): { agentPreset: string } | undefined {
  if (harness !== 'deepseek' || record.acpSessionId === '') return undefined
  const raw =
    liveConfig?.find((option) => option.id === CONFIG.agentPreset)?.value ??
    record.config?.[CONFIG.agentPreset]
  return typeof raw === 'string' && raw.trim() !== '' ? { agentPreset: raw.trim() } : undefined
}

export function configOptions(
  choices: Choices,
  models: readonly ModelChoice[],
  agentPresets?: readonly DshAgentPreset[],
): ConfigOption[] {
  const model =
    choices.customEfforts === undefined
      ? models.find((choice) => choice.value === choices.model)
      : undefined
  const efforts = choices.customEfforts ?? model?.efforts ?? []
  const grouped = new Set(models.map((choice) => choice.group)).size > 1
  const options: ConfigOption[] = [
    {
      id: CONFIG.mode,
      name: t('dsh.mode.name'),
      category: 'mode',
      type: 'select',
      value: choices.plan ? 'plan' : choices.preset,
      choices: MODES.map((mode) => ({
        value: mode,
        name: t(`dsh.mode.${MODE_KEYS[mode]}`),
        description: t(`dsh.mode.${MODE_KEYS[mode]}Description`),
      })),
    },
  ]
  if (agentPresets && agentPresets.length > 0 && choices.agentPreset) {
    const activePreset = choices.agentPreset
    const hasCurrent = agentPresets.some((preset) => preset.id === activePreset)
    const roster: readonly DshAgentPreset[] = hasCurrent
      ? agentPresets
      : [...agentPresets, { id: activePreset, builtIn: false }]
    const builtInGroup = t('dsh.agentPreset.group.builtIn')
    const customGroup = t('dsh.agentPreset.group.custom')
    options.push({
      id: CONFIG.agentPreset,
      name: t('dsh.agentPreset.name'),
      description: t('dsh.agentPreset.description'),
      category: 'model_config',
      type: 'select',
      value: activePreset,
      choices: roster.map((preset) => {
        const copy = presetDisplay(preset)
        return {
          value: preset.id,
          name: copy.name,
          ...(copy.description ? { description: copy.description } : {}),
          group: preset.builtIn ? builtInGroup : customGroup,
        }
      }),
      idleOnly: true,
      ...(choices.agentPresetLocked
        ? { locked: true, lockedReason: t('dsh.agentPreset.locked') }
        : {}),
    })
  }
  options.push({
    id: CONFIG.model,
    name: t('dsh.model'),
    category: 'model',
    type: 'select',
    value: choices.model,
    choices: models.map((choice) => ({
      value: choice.value,
      name: choice.name,
      modelId: choice.model,
      ...(grouped ? { group: choice.group } : {}),
    })),
    idleOnly: true,
  })
  if (efforts.length > 0 && choices.effort !== null) {
    options.push({
      id: CONFIG.effort,
      name: t('dsh.effort.name'),
      category: 'thought_level',
      type: 'select',
      value: choices.effort,
      choices: efforts.map((effort) => ({ value: effort, name: levelName(effort, model) })),
      idleOnly: true,
    })
  }
  return options
}

/** The commands that take a running session from one mode to the next, in order. */
export function modeCommands(
  from: { preset: string; plan: boolean },
  to: { preset: string; plan: boolean },
): string[] {
  const commands: string[] = []
  if (from.preset !== to.preset) commands.push(`/permission ${to.preset}`)
  if (from.plan !== to.plan) commands.push(to.plan ? '/plan' : '/plan off')
  return commands
}
