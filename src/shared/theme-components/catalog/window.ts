// The parts of the window a theme can redraw.

import type { ComponentSpec } from '../schema'

export const WINDOW_COMPONENTS = {} as const satisfies Record<string, ComponentSpec>
