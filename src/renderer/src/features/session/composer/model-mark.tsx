import { harnessOf } from '@shared/agents'
import { matchModelVendor, resolveModelMark } from '@shared/model-vendor'
import type { AgentColor } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import type { AgentMarkModule } from '@renderer/components/agents/marks'
import { brandKeyForModelFamily } from '@renderer/components/providers/brand-icons'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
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
  if (resolution.kind === 'neutral' && read) {
    const fallbackBrand =
      (read.choice.canonicalId ? brandKeyForModelFamily(read.choice.canonicalId) : null) ??
      (read.choice.modelId ? brandKeyForModelFamily(read.choice.modelId) : null) ??
      brandKeyForModelFamily(read.value)
    if (fallbackBrand) {
      return (
        <AgentDotWrap color={dot} size={size} className={className}>
          <ProviderMark id={fallbackBrand} size={size} boxSize={size} />
        </AgentDotWrap>
      )
    }
  }
  const mark =
    resolution.kind === 'vendor' ? MODEL_VENDOR_MARKS[resolution.vendor] : NEUTRAL_MODEL_MARK
  return renderStandaloneMark({ mark, size, mono, dot, className })
}

/**
 * Unified mark for a model provided by a third-party Model API provider: matches the model's
 * upstream vendor to the exact same harness/vendor mark as official models (e.g. OpenAI / GPT
 * models use the Codex mark), falling back to the provider mark only for unrecognized custom models.
 */
export function ProviderModelMark({
  modelId,
  modelName,
  providerName,
  providerIcon,
  presetId,
  isLocal,
  agentId,
  size = 16,
  mono = false,
  dot = null,
  className,
}: {
  modelId: string
  modelName?: string
  providerName: string
  providerIcon?: string | null
  presetId?: string | null
  isLocal?: boolean
  agentId: AgentId
  size?: number
  mono?: boolean
  dot?: AgentColor | null
  className?: string
}) {
  const matched = matchModelVendor(
    {
      value: modelId,
      name: modelName ?? modelId,
      provider: presetId ?? providerName,
      modelId,
    },
    harnessOf(agentId),
  )
  if (matched) {
    if (matched.kind === 'harness') {
      return (
        <AgentMark
          agent={matched.harness}
          size={size}
          mono={mono}
          dot={dot}
          className={className}
        />
      )
    }
    return renderStandaloneMark({
      mark: MODEL_VENDOR_MARKS[matched.vendor],
      size,
      mono,
      dot,
      className,
    })
  }
  const modelBrand =
    brandKeyForModelFamily(modelId) ?? (modelName ? brandKeyForModelFamily(modelName) : null)
  if (modelBrand) {
    return (
      <AgentDotWrap color={dot} size={size} className={className}>
        <ProviderMark id={modelBrand} size={size} boxSize={size} />
      </AgentDotWrap>
    )
  }
  return (
    <AgentDotWrap color={dot} size={size} className={className}>
      <ProviderMark
        name={providerName}
        icon={providerIcon}
        presetId={presetId}
        local={isLocal}
        size={size}
        boxSize={size}
      />
    </AgentDotWrap>
  )
}
