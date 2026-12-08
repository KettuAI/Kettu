import type { CSSProperties } from 'react'
import { ComputerIcon, ServerStack01Icon } from '@hugeicons/core-free-icons'
import type { HarnessId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AGENT_MARKS } from '@renderer/components/agents/marks'
import { currentLocale } from '@renderer/lib/i18n'

const VENDOR_HARNESS_MARK: Readonly<Record<string, HarnessId>> = {
  anthropic: 'claude-code',
  deepseek: 'deepseek',
  kimi: 'kimi',
  'kimi-coding': 'kimi',
  zhipu: 'glm',
  'zhipu-coding': 'glm',
  glm: 'glm',
  minimax: 'minimax',
  bailian: 'qwen',
  qwen: 'qwen',
  gemini: 'gemini',
  google: 'gemini',
}

interface TileSpec {
  label: string
  zhLabel?: string
  bgToken: string
}

const VENDOR_TILE: Readonly<Record<string, TileSpec>> = {
  openai: { label: 'OA', bgToken: 'var(--provider-tile-openai)' },
  openrouter: { label: 'OR', bgToken: 'var(--provider-tile-openrouter)' },
  siliconflow: { label: 'SF', bgToken: 'var(--provider-tile-siliconflow)' },
  ark: { label: 'VA', zhLabel: '方舟', bgToken: 'var(--provider-tile-ark)' },
  volcengine: { label: 'VA', zhLabel: '方舟', bgToken: 'var(--provider-tile-ark)' },
  mimo: { label: 'Mi', bgToken: 'var(--provider-tile-mimo)' },
}

export function ProviderMark({
  id,
  isLocal = false,
  size = 24,
  boxSize = 32,
}: {
  id: string | null | undefined
  isLocal?: boolean
  size?: number
  boxSize?: number
}) {
  const key = (id ?? '').toLowerCase()
  const harness = VENDOR_HARNESS_MARK[key]
  const boxStyle: CSSProperties = { width: boxSize, height: boxSize }

  if (harness) {
    const mark = AGENT_MARKS[harness]
    const Body = mark.Body
    return (
      <span
        aria-hidden
        className="relative grid shrink-0 place-items-center text-primary"
        style={boxStyle}
      >
        <svg
          width={size}
          height={size}
          aria-hidden
          viewBox={mark.viewBox}
          className="block shrink-0"
        >
          <Body mono={false} />
        </svg>
      </span>
    )
  }

  const tile = VENDOR_TILE[key]
  if (tile) {
    const label =
      tile.zhLabel && currentLocale().toLowerCase().startsWith('zh') ? tile.zhLabel : tile.label
    const tileStyle = {
      '--kmp-s': `${size}px`,
      '--kmp-bg': tile.bgToken,
    } as CSSProperties
    return (
      <span
        aria-hidden
        className="relative grid shrink-0 place-items-center text-primary"
        style={boxStyle}
      >
        <span className="kmp-tile" style={tileStyle}>
          {label}
        </span>
      </span>
    )
  }

  const plainStyle = { '--kmp-s': `${size}px` } as CSSProperties
  const iconSize = Math.round(size * 0.62)
  return (
    <span
      aria-hidden
      className="relative grid shrink-0 place-items-center text-primary"
      style={boxStyle}
    >
      <span className="kmp-tile kmp-tile--plain" style={plainStyle}>
        <Icon icon={isLocal ? ComputerIcon : ServerStack01Icon} size={iconSize} />
      </span>
    </span>
  )
}
