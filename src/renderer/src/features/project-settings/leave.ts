import { createContext, useContext } from 'react'

/** Closes the dialog; what a page opens elsewhere in the window comes after it. */
export const CloseContext = createContext<() => void>(() => {})

/** Goes somewhere else in the window, which the dialog would lie over. */
export function useLeave(): (open: () => void) => void {
  const close = useContext(CloseContext)
  return (open) => {
    close()
    open()
  }
}
