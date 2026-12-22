// Starts a type viewer: reads its config, then renders it, or a line saying it cannot show.

import { Component, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import i18next from 'i18next'
import type { ViewerConfig, ViewerView } from '@shared/artifact-types'
import { Empty, EmptyDescription, EmptyHeader } from '@renderer/components/ui/empty'
import { installScrollbars } from '@renderer/lib/scrollbars'
import { followColorMode, readConfig, readView, startI18n } from './boot'

class ViewerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override componentDidCatch(error: unknown): void {
    console.error('[ViewerBoundary]', error)
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <Empty className="h-full">
          <EmptyHeader>
            <EmptyDescription>{i18next.t('viewers:load.failed')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )
    }
    return this.props.children
  }
}

export function mount(
  render: (config: ViewerConfig, view: ViewerView) => ReactNode,
  { light = false }: { light?: boolean } = {},
): void {
  const root = document.getElementById('root')
  const config = readConfig()
  if (!root || !config) return
  startI18n(config)
  followColorMode(light)
  installScrollbars()
  createRoot(root).render(
    <StrictMode>
      <ViewerBoundary>{render(config, readView())}</ViewerBoundary>
    </StrictMode>,
  )
}
