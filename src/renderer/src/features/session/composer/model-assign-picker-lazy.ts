import { lazyPart } from '@renderer/components/lazy-part'

export const ModelAssignPopover = lazyPart(() =>
  import('./model-assign-picker').then((module) => ({ default: module.ModelAssignPopover })),
)

export const ModelChipModePopover = lazyPart(() =>
  import('./model-assign-picker').then((module) => ({ default: module.ModelChipModePopover })),
)
