// The parts of the interface the theme in use draws itself. Always loaded and tiny: what reads and
// draws templates comes in with the first theme that has some, so everyone else pays nothing.

import type { ComponentType, ReactElement, ReactNode, Ref } from 'react'
import { create } from 'zustand'
import type { ComponentAction, ComponentData, ComponentId } from '@shared/theme-components/catalog'
import type { Template } from '@shared/theme-components/template'

/** A template's element that opens a menu or a popover of Kettu's, in place of Kettu's button. */
export interface ThemedTrigger {
  element: ReactElement
  /** Whether it is a `<button>`, which brings its own keys and role. */
  native: boolean
}

/** What a press on an element with `k-action` does. */
export type ThemedAction =
  /** Runs at once. */
  | (() => void)
  /** Makes the element the trigger of a menu or a popover of Kettu's. */
  | { trigger: (trigger: ThemedTrigger) => ReactNode }

/** An action that opens what `render` gives, from the template's own element. */
export const opens = (render: (trigger: ThemedTrigger) => ReactNode): ThemedAction => ({
  trigger: render,
})

export type ThemedPart = ReactNode | ((size: number | undefined) => ReactNode)

/** The element around a template. */
export type ThemedRoot = Readonly<Record<string, unknown>> & {
  ref?: Ref<HTMLElement>
  /**
   * An element of Kettu's to draw in, such as a switch or a row, in place of a plain one. It keeps
   * what it does, its keys and its role; give it none of Kettu's classes.
   */
  render?: ReactElement
  /** Puts something of Kettu's beside what the template draws, such as a part it leaves out. */
  around?: (drawn: ReactNode) => ReactNode
}

export interface ThemedViewProps {
  of: ActiveComponent
  data: Readonly<Record<string, unknown>>
  actions?: Readonly<Record<string, ThemedAction | null | undefined>>
  /** Actions named by the data itself, such as the id of a list's entry. */
  actionOf?: (name: string) => ThemedAction | null | undefined
  parts?: Readonly<Record<string, ThemedPart>>
  /** Parts named by the data itself, such as the icon of a list's entry. */
  partOf?: (name: string) => ThemedPart
  /** Its buttons are no stops for the Tab key, as in a list's rows or in all its cards but one. */
  roving?: boolean
  /** Kettu's own drawing, should this one fail while it draws. */
  fallback: ReactNode
  root?: ThemedRoot
}

export interface ActiveComponent<Id extends ComponentId = ComponentId> {
  id: Id
  /** The theme that draws it. */
  by: string
  template: Template
  /** Its images by package path, ready to show. */
  images: ReadonlyMap<string, string>
  View: ComponentType<ThemedViewProps>
}

export type ThemedProps<Id extends ComponentId> = Omit<
  ThemedViewProps,
  'of' | 'data' | 'actions' | 'parts'
> & {
  of: ActiveComponent<Id>
  data: ComponentData<Id>
  parts?: ThemedViewProps['parts']
  actions?: { readonly [Name in ComponentAction<Id>]?: ThemedAction | null }
}

interface ThemeComponentsStore {
  active: Readonly<Partial<Record<ComponentId, ActiveComponent>>>
}

export const useThemeComponentsStore = create<ThemeComponentsStore>()(() => ({ active: {} }))
