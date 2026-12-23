import { keptPerArtifact } from './artifact-kept'

// The version the dot by an artifact's version counts from, kept on this device while it shows, so
// that it is still there after a restart; 0 once the user has looked.

const since = keptPerArtifact<number>(
  'artifact-dot-since',
  0,
  (value): value is number => Number.isInteger(value) && (value as number) > 0,
)

export const useDotSince = since.use
export const keepDotSince = since.set
