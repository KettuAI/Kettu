// Where each of the owner's devices last left each artifact, kept on the host in
// `state/artifact-positions.json`, so a viewer opened from a list comes back there after a restart.
// This computer's own windows count as one device.

import path from 'node:path'
import { parseArtifactPosition, type ArtifactPosition } from '@shared/artifact-positions'
import { JsonFile, type LogFn } from '../storage'

/** The device this computer's own windows are, apart from paired devices. */
export const LOCAL_DEVICE = 'local'

export interface KeptPosition extends ArtifactPosition {
  /** When it was kept, which the oldest ones are dropped by. */
  at: number
}

export interface PositionsFile {
  version: 1
  /** By device id, then by artifact id. */
  devices: Record<string, Record<string, KeptPosition>>
}

/** The most artifacts kept for one device, and the most devices; the oldest go first. */
export const POSITIONS_PER_DEVICE = 500
export const POSITION_DEVICES = 50

const ARTIFACT_ID = /^art_[0-9A-HJKMNP-TV-Z]{26}$/
const DEVICE_CHARS = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The newest `limit` entries of `record`, by when each was kept. */
function newest<T extends { at: number }>(record: Record<string, T>, limit: number) {
  return Object.fromEntries(
    Object.entries(record)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, limit),
  )
}

function lastAt(record: Record<string, KeptPosition>): number {
  return Math.max(0, ...Object.values(record).map((p) => p.at))
}

/** The file's data with every position checked; what does not read is dropped, not the file. */
export function parsePositionsFile(data: Record<string, unknown>): PositionsFile | string {
  if (!isRecord(data.devices)) return '"devices" must be an object'
  const devices: Record<string, Record<string, KeptPosition>> = {}
  for (const [device, kept] of Object.entries(data.devices)) {
    if (device === '' || device.length > DEVICE_CHARS || !isRecord(kept)) continue
    const positions: Record<string, KeptPosition> = {}
    for (const [id, value] of Object.entries(kept)) {
      if (!ARTIFACT_ID.test(id) || !isRecord(value)) continue
      const position = parseArtifactPosition(value)
      const at = value.at
      if (!position || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) continue
      positions[id] = { ...position, at }
    }
    if (Object.keys(positions).length > 0) {
      devices[device] = newest(positions, POSITIONS_PER_DEVICE)
    }
  }
  const kept = Object.entries(devices)
    .sort(([, a], [, b]) => lastAt(b) - lastAt(a))
    .slice(0, POSITION_DEVICES)
  return { version: 1, devices: Object.fromEntries(kept) }
}

export class ArtifactPositionStore {
  private readonly file: JsonFile<PositionsFile>
  private data: PositionsFile = { version: 1, devices: {} }
  readonly ready: Promise<void>

  constructor(
    userDataPath: string,
    log: LogFn,
    private readonly now: () => number = Date.now,
  ) {
    this.file = new JsonFile<PositionsFile>({
      file: path.join(userDataPath, 'state', 'artifact-positions.json'),
      version: 1,
      migrations: {},
      parse: parsePositionsFile,
      empty: () => ({ version: 1, devices: {} }),
      log,
      debounceMs: 2_000,
      compact: true,
    })
    this.ready = this.file.load().then(
      (data) => {
        this.data = data
      },
      () => undefined,
    )
  }

  /** Where `device` last left the artifact, or null when it never left it anywhere. */
  async get(device: string, id: string): Promise<ArtifactPosition | null> {
    await this.ready
    const kept = this.data.devices[device]?.[id]
    return kept ? { place: kept.place, camera: kept.camera } : null
  }

  async keep(device: string, id: string, position: ArtifactPosition): Promise<void> {
    await this.ready
    const was = this.data.devices[device] ?? {}
    const next = newest(
      { ...was, [id]: { place: position.place, camera: position.camera, at: this.now() } },
      POSITIONS_PER_DEVICE,
    )
    const devices = { ...this.data.devices, [device]: next }
    const shown = Object.entries(devices)
      .sort(([, a], [, b]) => lastAt(b) - lastAt(a))
      .slice(0, POSITION_DEVICES)
    this.data = { version: 1, devices: Object.fromEntries(shown) }
    this.file.save(this.data)
  }

  flush(): Promise<void> {
    return this.file.flush()
  }
}
