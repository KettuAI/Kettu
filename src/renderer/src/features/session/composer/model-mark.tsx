import { matchModelVendor, resolveModelMark, type ModelVendorMark } from '@shared/model-vendor'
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

/** The brand the model's own id names, which tells Sora or Nano Banana from their makers. */
function familyBrand(...ids: (string | undefined)[]): string | null {
  for (const id of ids) {
    const brand = id ? brandKeyForModelFamily(id) : null
    if (brand) return brand
  }
  return null
}

function BrandMark({
  brand,
  size,
  dot,
  className,
}: {
  brand: string
  size: number
  dot: AgentColor | null
  className?: string
}) {
  return (
    <AgentDotWrap color={dot} size={size} className={className}>
      <ProviderMark id={brand} size={size} boxSize={size} />
    </AgentDotWrap>
  )
}

function VendorMark({
  mark,
  family,
  mono,
  ...rest
}: {
  mark: ModelVendorMark
  family: string | null
  size: number
  mono: boolean
  dot: AgentColor | null
  className?: string
}) {
  if (mark.kind === 'brand') return <BrandMark brand={family ?? mark.brand} {...rest} />
  return renderStandaloneMark({ mark: MODEL_VENDOR_MARKS[mark.vendor], mono, ...rest })
}

/**
 * A model's mark: its vendor's own icon, as Settings > Model providers shows it, a
 * restrained neutral model icon for unknown/stealth models under multi-vendor aggregators, or the
 * agent's own mark for its default entry and for unknown models of single-vendor agents. Rows draw it without a dot; the model button passes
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
  const family = read ? familyBrand(read.choice.canonicalId, read.choice.modelId, read.value) : null
  if (resolution.kind === 'neutral') {
    if (family) return <BrandMark brand={family} size={size} dot={dot} className={className} />
    return renderStandaloneMark({ mark: NEUTRAL_MODEL_MARK, size, mono, dot, className })
  }
  return (
    <VendorMark
      mark={resolution}
      family={family}
      size={size}
      mono={mono}
      dot={dot}
      className={className}
    />
  )
}

/**
 * Unified mark for a model provided by a third-party Model API provider: matches the model's
 * upstream vendor to the same mark as official models, falling back to the provider mark only for
 * unrecognized custom models.
 */
export function ProviderModelMark({
  modelId,
  modelName,
  providerName,
  providerIcon,
  presetId,
  isLocal,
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
  size?: number
  mono?: boolean
  dot?: AgentColor | null
  className?: string
}) {
  const matched = matchModelVendor({
    value: modelId,
    name: modelName ?? modelId,
    provider: presetId ?? providerName,
    modelId,
  })
  const family = familyBrand(modelId, modelName)
  if (matched) {
    return (
      <VendorMark
        mark={matched}
        family={family}
        size={size}
        mono={mono}
        dot={dot}
        className={className}
      />
    )
  }
  if (family) return <BrandMark brand={family} size={size} dot={dot} className={className} />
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

/** The mark beside a model known only by the name shown for it. */
export function NamedModelMark({
  name,
  agentId,
  size,
}: {
  name: string
  agentId: AgentId
  size: number
}) {
  const mark = resolveModelMark({ value: name, name }, agentId)
  if (mark.kind === 'harness') return <AgentMark agent={mark.harness} size={size} />
  const family = familyBrand(name)
  if (mark.kind !== 'neutral') {
    return <VendorMark mark={mark} family={family} size={size} mono={false} dot={null} />
  }
  if (family) return <BrandMark brand={family} size={size} dot={null} />
  return renderStandaloneMark({ mark: NEUTRAL_MODEL_MARK, size, mono: false, dot: null })
}
