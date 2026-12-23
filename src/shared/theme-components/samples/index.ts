// Data to draw a part with where there is none, such as in a preview of a theme. Loaded on demand.

import type { ComponentData, ComponentId } from '../catalog'
import { COMPOSER_SAMPLES } from './composer'
import { PAGES_SAMPLES } from './pages'
import { SETTINGS_SAMPLES } from './settings'
import { SIDEBAR_SAMPLES } from './sidebar'
import { THREAD_SAMPLES } from './thread'
import { TRAY_SAMPLES } from './tray'
import { UI_SAMPLES } from './ui'
import { WINDOW_SAMPLES } from './window'

export const COMPONENT_SAMPLES: { readonly [Id in ComponentId]: ComponentData<Id> } = {
  ...COMPOSER_SAMPLES,
  ...THREAD_SAMPLES,
  ...SIDEBAR_SAMPLES,
  ...WINDOW_SAMPLES,
  ...PAGES_SAMPLES,
  ...TRAY_SAMPLES,
  ...SETTINGS_SAMPLES,
  ...UI_SAMPLES,
}
