// What plugins' scripts say to their open pages, handed to the frame each page is in.

const pages = new Map<string, (json: string) => void>()

export function frameTold(frames: readonly string[], json: string): void {
  for (const frame of frames) pages.get(frame)?.(json)
}

/** Calls `listener` with what is said to the page `frame`, until it is taken back. */
export function onFrameTold(frame: string, listener: (json: string) => void): () => void {
  pages.set(frame, listener)
  return () => void (pages.get(frame) === listener && pages.delete(frame))
}
