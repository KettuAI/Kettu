import { lazyPart } from '@renderer/components/lazy-part'

export const EffortControl = lazyPart(() =>
  import('@renderer/features/agents/effort-control').then((m) => ({ default: m.EffortControl })),
)

export const EffortAmbientGlow = lazyPart(() =>
  import('@renderer/features/agents/effort-control').then((m) => ({
    default: m.EffortAmbientGlow,
  })),
)

export const UnifiedHead = lazyPart(() =>
  import('@renderer/features/agents/agent-picker-head').then((m) => ({ default: m.UnifiedHead })),
)
