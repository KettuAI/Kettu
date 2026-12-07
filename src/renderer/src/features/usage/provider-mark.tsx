// Provider emblem component matching the vendor's agent mark, an initial tile, or a server glyph.

import { ComputerIcon, ServerStack01Icon } from '@hugeicons/core-free-icons'
import { Icon } from '@renderer/components/affect/app-shell'
import { AGENT_MARKS } from '@renderer/components/agents/marks'
import { PRESET_PROVIDERS } from './provider-meta'

export function ProviderMark({
  provider,
  icon,
  local = false,
  size = 16,
  boxSize = 18,
}: {
  provider: string
  icon?: string | null
  local?: boolean
  size?: number
  boxSize?: number
}) {
  const key = (icon || provider).toLowerCase()
  const preset = PRESET_PROVIDERS[key] ?? PRESET_PROVIDERS[provider.toLowerCase()]
  const harness = preset?.mark
  const markModule = harness ? AGENT_MARKS[harness] : null

  return (
    <span aria-hidden className="kp-pmark" style={{ width: boxSize, height: boxSize }}>
      {markModule ? (
        <svg width={size} height={size} viewBox={markModule.viewBox} className="block shrink-0">
          <markModule.Body mono={false} />
        </svg>
      ) : preset?.initials ? (
        <span
          className="kp-tile"
          data-tone={preset.tone ?? '1'}
          style={{ width: size, height: size, fontSize: Math.max(7, Math.round(size * 0.42)) }}
        >
          {preset.initials}
        </span>
      ) : (
        <span className="kp-tile kp-tile--plain" style={{ width: size, height: size }}>
          <Icon
            icon={local ? ComputerIcon : ServerStack01Icon}
            size={Math.max(10, Math.round(size * 0.62))}
          />
        </span>
      )}
    </span>
  )
}
