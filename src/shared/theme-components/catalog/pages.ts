// The parts of the pages a theme can redraw.

import type { ComponentSpec } from '../schema'

export const PAGES_COMPONENTS = {} as const satisfies Record<string, ComponentSpec>
