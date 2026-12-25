import type { CSSProperties } from 'react'
import type { ExternalColor, ExternalProvider } from '@shared/external-bots'
import { ExternalMark } from '@renderer/components/agents/marks/external-service'
import './external.css'

/** The mark on its ground, filling an avatar; `away` while the service does not answer. */
export function ExternalFace({
  provider,
  color,
  away,
}: {
  provider: ExternalProvider
  color?: ExternalColor | null
  away?: boolean
}) {
  return (
    <span
      className="kxb-mark"
      data-tint={color ? '' : undefined}
      data-away={away ? '' : undefined}
      style={color ? ({ '--kxb-tint': `var(--agent-${color})` } as CSSProperties) : undefined}
    >
      <ExternalMark provider={provider} />
    </span>
  )
}
