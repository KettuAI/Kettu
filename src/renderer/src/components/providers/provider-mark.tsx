import type { CSSProperties } from 'react'
import { ComputerIcon, ServerStack01Icon } from '@hugeicons/core-free-icons'
import { presetIconSvgDataUrl } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { useProvidersStore } from '@renderer/stores/providers'
import { brandAgent, resolveBrandKey, useBrandAssets } from './brand-icons'

const LOCAL_COMPUTER_IDS = new Set(['cliproxy', 'cliproxyapi', 'local'])
const CUSTOM_SERVER_IDS = new Set(['custom', 'corp'])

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

function firstBrand(candidates: readonly (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    const key = resolveBrandKey(candidate)
    if (key) return key
  }
  return null
}

export interface ProviderMarkProps {
  id?: string | null
  name?: string
  icon?: string | null
  /** Optional inline static vector SVG icon from a signed remote preset manifest. */
  iconSvg?: string | null
  presetId?: string | null
  local?: boolean
  isLocal?: boolean
  plain?: boolean
  size?: number
  boxSize?: number
}

/** Renders a provider or model-maker vendor mark, falling back to a local/server icon or initials tile. */
export function ProviderMark({
  id,
  name = '',
  icon,
  iconSvg,
  presetId,
  local = false,
  isLocal = false,
  plain = false,
  size = 20,
  boxSize,
}: ProviderMarkProps) {
  const box = boxSize ?? size
  const boxStyle: CSSProperties = { width: box, height: box }
  const isLocalProxy = local || isLocal
  const candidates = [icon, id, presetId, name]
  const rawKey = (icon ?? id ?? presetId ?? '').trim().toLowerCase()
  const dynamicIconSrc = useProvidersStore((s) => {
    if (plain) return null
    for (const candidate of candidates) {
      if (!candidate) continue
      const key = candidate.trim().toLowerCase()
      const hit = key ? s.dynamicIcons[key] : undefined
      if (hit) return hit
    }
    return null
  })

  const brand = plain ? null : firstBrand(candidates)
  const agent = brand && brandAgent(brand)
  const assets = useBrandAssets(brand !== null && agent === null)

  if (!plain) {
    if (brand) {
      if (agent) {
        return (
          <span
            aria-hidden
            className="relative grid shrink-0 place-items-center text-primary"
            style={boxStyle}
          >
            <AgentMark agent={agent} size={size} dot={null} />
          </span>
        )
      }
      const asset = assets?.[brand]
      if (!asset) {
        // Its place is kept while the icons are read, so nothing moves when it shows.
        return <span aria-hidden className="relative grid shrink-0" style={boxStyle} />
      }
      if (asset.kind === 'img') {
        return (
          <span
            aria-hidden
            className="relative grid shrink-0 place-items-center text-primary"
            style={boxStyle}
          >
            <img
              src={asset.src}
              width={size}
              height={size}
              alt=""
              draggable={false}
              className={asset.tile ? 'kmp-brand kmp-brand--tile' : 'kmp-brand'}
            />
          </span>
        )
      }
      return (
        <span
          aria-hidden
          className="relative grid shrink-0 place-items-center text-primary"
          style={boxStyle}
        >
          <span
            className="kmp-brand-svg"
            style={{ width: size, height: size, fontSize: size }}
            dangerouslySetInnerHTML={{ __html: asset.svg }}
          />
        </span>
      )
    }

    const remoteSvgSrc = (iconSvg ? presetIconSvgDataUrl(iconSvg) : null) ?? dynamicIconSrc
    if (remoteSvgSrc) {
      return (
        <span
          aria-hidden
          className="relative grid shrink-0 place-items-center text-primary"
          style={boxStyle}
        >
          <img
            src={remoteSvgSrc}
            width={size}
            height={size}
            alt=""
            draggable={false}
            className="kmp-brand kmp-brand--tile"
          />
        </span>
      )
    }
  }

  const tileStyle = { '--kmp-s': `${size}px` } as CSSProperties
  const iconSize = Math.max(11, Math.round(size * 0.62))

  if (LOCAL_COMPUTER_IDS.has(rawKey) || (isLocalProxy && !name)) {
    return (
      <span
        aria-hidden
        className="relative grid shrink-0 place-items-center text-primary"
        style={boxStyle}
      >
        <span className="kmp-tile kmp-tile--plain" style={tileStyle}>
          <Icon icon={ComputerIcon} size={iconSize} />
        </span>
      </span>
    )
  }

  if (plain || CUSTOM_SERVER_IDS.has(rawKey) || !name.trim()) {
    return (
      <span
        aria-hidden
        className="relative grid shrink-0 place-items-center text-primary"
        style={boxStyle}
      >
        <span className="kmp-tile kmp-tile--plain" style={tileStyle}>
          <Icon icon={isLocalProxy ? ComputerIcon : ServerStack01Icon} size={iconSize} />
        </span>
      </span>
    )
  }

  return (
    <span
      aria-hidden
      className="relative grid shrink-0 place-items-center text-primary"
      style={boxStyle}
    >
      <span className={isLocalProxy ? 'kmp-tile' : 'kmp-tile kmp-tile--plain'} style={tileStyle}>
        {monogramOf(name)}
      </span>
    </span>
  )
}
