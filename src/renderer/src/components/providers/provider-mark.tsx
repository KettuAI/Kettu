import { ServerStack01Icon } from '@hugeicons/core-free-icons'
import type { HarnessId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AGENT_MARKS } from '@renderer/components/agents/marks'

const PRESET_TO_HARNESS: Record<string, HarnessId> = {
  anthropic: 'claude-code',
  claude: 'claude-code',
  openai: 'codex',
  deepseek: 'deepseek',
  kimi: 'kimi',
  moonshot: 'kimi',
  glm: 'glm',
  zhipu: 'glm',
  minimax: 'minimax',
  qwen: 'qwen',
  grok: 'grok',
  xai: 'grok',
  gemini: 'gemini',
  google: 'gemini',
}

function monogramOf(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return 'P'
  const words = trimmed.split(/[\s._/-]+/).filter(Boolean)
  if (words.length >= 2) {
    const a = words[0]?.[0] ?? ''
    const b = words[1]?.[0] ?? ''
    const pair = `${a}${b}`
    if (/^[a-zA-Z0-9]{2}$/.test(pair)) return pair[0]!.toUpperCase() + pair[1]!.toLowerCase()
  }
  const letters = [...trimmed]
  if (letters.length >= 2 && /^[a-zA-Z]$/.test(letters[0]!) && /^[a-zA-Z]$/.test(letters[1]!)) {
    return `${letters[0]!.toUpperCase()}${letters[1]!.toLowerCase()}`
  }
  return letters[0]!.toUpperCase()
}

/**
 * Renders a provider's brand mark when a known vendor mark exists, a neutral server tile for
 * custom/incompatible rows without a mark, or a monogram tile for local gateways and custom ones.
 */
export function ProviderMark({
  name,
  icon,
  presetId,
  local = false,
  plain = false,
  size = 24,
}: {
  name: string
  icon?: string | null
  presetId?: string | null
  local?: boolean
  plain?: boolean
  size?: number
}) {
  const iconKey = (icon ?? '').trim().toLowerCase()
  const presetKey = (presetId ?? '').trim().toLowerCase()
  const byKnown =
    (iconKey ? PRESET_TO_HARNESS[iconKey] : undefined) ??
    (presetKey ? PRESET_TO_HARNESS[presetKey] : undefined)
  const byName =
    byKnown ??
    Object.entries(PRESET_TO_HARNESS).find(([token]) => name.toLowerCase().includes(token))?.[1]

  if (byName && !plain) {
    const { viewBox, Body } = AGENT_MARKS[byName]
    return (
      <span
        aria-hidden
        className="relative grid shrink-0 place-items-center text-primary"
        style={{ width: size, height: size }}
      >
        <svg
          width={Math.round(size * 0.8)}
          height={Math.round(size * 0.8)}
          viewBox={viewBox}
          className="block shrink-0"
        >
          <Body mono={false} />
        </svg>
      </span>
    )
  }

  if (plain && !local) {
    return (
      <span
        aria-hidden
        className="kp-tile kp-tile--plain shrink-0"
        style={{ ['--kp-s' as string]: `${size}px` }}
      >
        <Icon icon={ServerStack01Icon} size={Math.max(12, Math.round(size * 0.56))} />
      </span>
    )
  }

  return (
    <span
      aria-hidden
      className={local ? 'kp-tile shrink-0' : 'kp-tile kp-tile--plain shrink-0'}
      style={{ ['--kp-s' as string]: `${size}px` }}
    >
      {monogramOf(name)}
    </span>
  )
}
