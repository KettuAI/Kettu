// Whether the user is looking over the parts of the interface. Always loaded and tiny; what shows
// them comes in when it is turned on.

import { create } from 'zustand'

export const useInspectingStore = create<{ on: boolean }>()(() => ({ on: false }))
