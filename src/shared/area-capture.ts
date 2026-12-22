// Capturing an area of the screen into the composer: what main tells the page about one capture.

/** A cancelled capture has no result: nothing changes then. */
export type AreaCaptureResult =
  | { kind: 'captured'; png: Uint8Array }
  /** Kettu may not record the screen, so nothing was captured. */
  | { kind: 'no-permission' }
  | { kind: 'failed' }
