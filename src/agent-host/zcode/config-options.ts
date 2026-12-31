import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { inspectZCodeNativeModels } from './model-selection'

export const ZCODE_MODES = ['build', 'edit', 'plan', 'guarded', 'yolo'] as const
export type ZCodeMode = (typeof ZCODE_MODES)[number]

export function modeConfigOption(current: ZCodeMode): ConfigOption {
  return {
    id: 'mode',
    name: t('zcode.mode.name'),
    category: 'mode',
    type: 'select',
    value: current,
    choices: [
      {
        value: 'build',
        name: t('zcode.mode.build'),
        description: t('zcode.mode.buildDescription'),
      },
      { value: 'edit', name: t('zcode.mode.edit'), description: t('zcode.mode.editDescription') },
      { value: 'plan', name: t('zcode.mode.plan'), description: t('zcode.mode.planDescription') },
      {
        value: 'guarded',
        name: t('zcode.mode.guarded'),
        description: t('zcode.mode.guardedDescription'),
      },
      { value: 'yolo', name: t('zcode.mode.yolo'), description: t('zcode.mode.yoloDescription') },
    ],
  }
}

/** Builds ZCode's mode option and native model option from personal/built-in provider configs. */
export async function buildZCodeConfigOptions(input: {
  env: Env
  home: string
  platform: Platform
  mode?: ZCodeMode
  selectedModel?: string | null
  remoteSessionId?: string | null
  allowFallback?: boolean
}): Promise<ConfigOption[]> {
  const info = await inspectZCodeNativeModels({
    env: input.env,
    home: input.home,
    platform: input.platform,
    remoteSessionId: input.remoteSessionId,
  })
  const options: ConfigOption[] = [modeConfigOption(input.mode ?? 'build')]
  const activeModel =
    input.selectedModel?.trim() ||
    info.explicitDefault?.modelId ||
    (input.allowFallback || input.remoteSessionId
      ? info.sessionSelection?.modelId || info.defaultSelection?.modelId || null
      : null)
  if (activeModel) {
    const choices: { value: string; name: string }[] = []
    const seen = new Set<string>()
    const push = (id: string, name?: string): void => {
      const trimmed = id.trim()
      if (!trimmed || seen.has(trimmed)) return
      seen.add(trimmed)
      choices.push({ value: trimmed, name: name?.trim() || trimmed })
    }
    for (const item of info.candidates) push(item.modelId, item.name)
    push(activeModel)
    options.push({
      id: 'model',
      name: t('zcode.model.name'),
      category: 'model',
      type: 'select',
      value: activeModel,
      choices,
    })
  }
  return options
}
