// Lazy entry points so side-chat UI modules stay out of the main startup bundle.

import { createElement, type ComponentType } from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { useSideChat } from './side-context'
import type { SideComposer } from './use-side-composer'

export type { SideComposer }

type BridgeLoader = () => Promise<typeof import('./side-composer-bridge')>

const defaultBridgeLoader: BridgeLoader = () => import('./side-composer-bridge')
let SideComposerBridge = lazyPart(defaultBridgeLoader)

/** Overrides the lazy SideComposerBridge loader in tests without mutating module mocks. */
export function setSideComposerBridgeLoaderForTest(loader: BridgeLoader | null): void {
  SideComposerBridge = lazyPart(loader ?? defaultBridgeLoader)
}

export const LazySideMarks = lazyPart(() =>
  import('./side-marks').then((module) => ({ default: module.SideMarks })),
)
export const SideRead = lazyPart(() =>
  import('./side-thread').then((module) => ({ default: module.SideRead })),
)
export const BringBack = lazyPart(() =>
  import('./side-thread').then((module) => ({ default: module.BringBack })),
)
export const HeldBack = lazyPart(() =>
  import('./side-thread').then((module) => ({ default: module.HeldBack })),
)
export const SideReplyMeta = lazyPart(() => import('./side-reply-meta'))

export function withSideComposer<P extends { side: SideComposer | null }>(
  Inner: ComponentType<P>,
): ComponentType<Omit<P, 'side'>> {
  return function SideAware(props: Omit<P, 'side'>) {
    const sideChat = useSideChat()
    if (!sideChat) return createElement(Inner, { ...props, side: null } as P)
    return createElement(SideComposerBridge, {
      render: (side: SideComposer | null) => createElement(Inner, { ...props, side } as P),
    })
  }
}
