import { lazyPart } from '@renderer/components/lazy-part'

// The rail's secondary pages, shared so that a prefetch from anywhere in the Marketplace serves
// the one that shows them.

export const InstalledView = lazyPart(() =>
  import('./installed').then((module) => ({ default: module.InstalledView })),
)
export const YourListingsPage = lazyPart(() =>
  import('./your-listings').then((module) => ({ default: module.YourListingsPage })),
)
