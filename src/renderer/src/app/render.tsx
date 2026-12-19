import { StrictMode } from 'react'
import { createRoot, type Root as ReactRoot } from 'react-dom/client'
import { Root } from './root'

/** Shows the app in `container`, once the bootstrap has the settings and the themes. */
export function renderApp(container: HTMLElement): ReactRoot {
  const root = createRoot(container)
  root.render(
    <StrictMode>
      <Root />
    </StrictMode>,
  )
  return root
}
