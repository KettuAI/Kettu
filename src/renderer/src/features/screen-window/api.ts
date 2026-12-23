import type { ScreenWindowApi } from '@shared/screen-window'

/** The window's own preload exposes these calls alone, under the name the shared code reads. */
export const screenApi = window.kettu as unknown as ScreenWindowApi
