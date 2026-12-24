import { createContext } from 'react'

/** What the sidebar's rows read about the hover layer around them. */
export interface HostHoverState {
  flat: boolean
  /** True when two or more computers are shown in the sidebar. */
  multiHost: boolean
  /** True inside the top cross-computer Pinned section. */
  inPins?: boolean
  /**
   * Flat and Pinned: the computer name to show after a folder's name, by its collapse key, for
   * projects whose name another shown computer also has, and other computers' No project groups.
   */
  dupHosts: ReadonlyMap<string, string>
}

export const HostHoverContext = createContext<HostHoverState | null>(null)
