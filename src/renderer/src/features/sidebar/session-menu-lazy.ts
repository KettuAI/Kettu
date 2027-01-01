import { lazyPart } from '@renderer/components/lazy-part'

export const SessionMenuItems = lazyPart(() =>
  import('./session-menu').then((m) => ({ default: m.SessionMenuItems })),
)

export const SessionMenuHeader = lazyPart(() =>
  import('./session-menu').then((m) => ({ default: m.SessionMenuHeader })),
)

export const MultiSessionMenuItems = lazyPart(() =>
  import('./session-menu').then((m) => ({ default: m.MultiSessionMenuItems })),
)

export const DeleteSessionDialog = lazyPart(() =>
  import('./session-menu').then((m) => ({ default: m.DeleteSessionDialog })),
)
