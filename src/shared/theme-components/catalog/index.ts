// Every part of the interface a theme can redraw, by its public name `<region>.<part>`. Names are a
// promise to theme authors: a renamed one keeps its old name in `COMPONENT_ALIASES`.

import type { ComponentSpec, DataOf } from '../schema'
import { COMPOSER_COMPONENTS } from './composer'

export const COMPONENTS = {
  ...COMPOSER_COMPONENTS,
} as const satisfies Record<string, ComponentSpec>

export type ComponentId = keyof typeof COMPONENTS
export type ComponentData<Id extends ComponentId> = DataOf<(typeof COMPONENTS)[Id]['fields']>
export type ComponentAction<Id extends ComponentId> = (typeof COMPONENTS)[Id] extends {
  actions: infer A
}
  ? keyof A
  : never
export type ComponentPart<Id extends ComponentId> = (typeof COMPONENTS)[Id] extends {
  parts: infer P
}
  ? keyof P
  : never

export const COMPONENT_IDS = Object.keys(COMPONENTS) as ComponentId[]

/** Old names that still work. */
export const COMPONENT_ALIASES: Readonly<Record<string, ComponentId>> = {}

export function componentId(name: string): ComponentId | null {
  if (Object.hasOwn(COMPONENTS, name)) return name as ComponentId
  return Object.hasOwn(COMPONENT_ALIASES, name) ? COMPONENT_ALIASES[name]! : null
}

export const componentSpec = (id: ComponentId): ComponentSpec => COMPONENTS[id]
