import { resolveModelMark } from '@shared/model-vendor'
import type { AgentColor } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import type { AgentMarkModule } from '@renderer/components/agents/marks'
import { cn } from '@renderer/lib/utils'
import type { ModelRead } from './model-list'
import { MODEL_VENDOR_MARKS, NEUTRAL_MODEL_MARK } from './vendor-marks'

function renderStandaloneMark({
  mark,
  size,
  mono,
  dot,
  className,
}: {
  mark: AgentMarkModule
  size: number
  mono: boolean
  dot: AgentColor | null
  className?: string
}) {
  const { viewBox, Body } = mark
  const svg = (
    <svg
      width={size}
      height={size}
      aria-hidden
      viewBox={viewBox}
      className={cn('block shrink-0', !dot && className)}
    >
      <Body mono={mono} />
    </svg>
  )
  return (
    <AgentDotWrap color={dot} size={size} className={className}>
      {svg}
    </AgentDotWrap>
  )
}

/**
 * A model's mark: its vendor's mark (from harness marks or the standalone vendor registry), a
 * restrained neutral model icon for unknown/stealth models under multi-vendor aggregators, or the
 * agent's own mark on single-vendor harnesses. Rows draw it without a dot; the model button passes
 * the agent's dot, which tells the accounts of one harness apart.
 */
export function ModelMark({
  read,
  agentId,
  size = 16,
  mono = false,
  dot = null,
  className,
}: {
  read: ModelRead | null
  agentId: AgentId
  size?: number
  mono?: boolean
  dot?: AgentColor | null
  className?: string
}) {
  const resolution = resolveModelMark(
    read
      ? {
          value: read.value,
          name: read.name,
          provider: read.provider,
          modelId: read.choice.modelId,
          canonicalId: read.choice.canonicalId,
          family: read.choice.family,
          isDefault: read.isDefault,
        }
      : null,
    agentId,
  )
  if (resolution.kind === 'harness') {
    return (
      <AgentMark
        agent={resolution.harness}
        size={size}
        mono={mono}
        dot={dot}
        className={className}
      />
    )
  }
  const mark =
    resolution.kind === 'vendor' ? MODEL_VENDOR_MARKS[resolution.vendor] : NEUTRAL_MODEL_MARK
  return renderStandaloneMark({ mark, size, mono, dot, className })
}
