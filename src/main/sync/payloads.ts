// Encrypts what is uploaded and decrypts what comes from the cloud. Each upload tells the name of
// its computer inside the encrypted item, so that a conflict can name it; versions before 0.1.99
// neither send nor read it.

import { CONFIG_SYNC_SCHEMA_VERSION, type ConfigSyncDomain } from '@shared/config-sync'
import { decryptSyncJson, encryptSyncJson } from './crypto'

const KEPT_NAMES = 100
const MAX_NAME_CHARS = 100

/** The names of computers by the device ids their uploads carry, the latest last. */
export type DeviceNames = Record<string, string>

const nameOf = (name: unknown): string =>
  typeof name === 'string' ? name.trim().slice(0, MAX_NAME_CHARS) : ''

function withSender(names: DeviceNames = {}, sentBy: unknown): DeviceNames {
  const { id, name } = (sentBy ?? {}) as Record<string, unknown>
  if (typeof id !== 'string' || !id || !nameOf(name)) return names
  const others = Object.entries(names).filter(([known]) => known !== id)
  return Object.fromEntries([...others.slice(1 - KEPT_NAMES), [id, nameOf(name)]])
}

export class SyncPayloads {
  constructor(
    private readonly options: {
      accountId: string
      deviceId: string
      getDeviceName?: () => string
    },
  ) {}

  /** Decrypts an item of the cloud, and notes in `state` the name of the computer that sent it. */
  open<T>(
    masterKey: Uint8Array,
    domain: ConfigSyncDomain,
    itemId: string,
    { schemaVersion, ciphertext }: { schemaVersion: number; ciphertext: Uint8Array },
    state: { deviceNames?: DeviceNames },
  ): T {
    const { accountId } = this.options
    const about = { masterKey, accountId, domain, schemaVersion, itemId }
    const payload = decryptSyncJson<T & { sentBy?: unknown }>({ ...about, ciphertext })
    state.deviceNames = withSender(state.deviceNames, payload.sentBy)
    return payload
  }

  seal(
    masterKey: Uint8Array,
    domain: ConfigSyncDomain,
    itemId: string,
    vaultGeneration: number,
    payload: object,
  ): ReturnType<typeof encryptSyncJson> {
    const { accountId, deviceId, getDeviceName } = this.options
    const name = nameOf(getDeviceName?.())
    return encryptSyncJson({
      masterKey,
      accountId,
      domain,
      schemaVersion: CONFIG_SYNC_SCHEMA_VERSION,
      itemId,
      vaultGeneration,
      payload: name ? { ...payload, sentBy: { id: deviceId, name } } : payload,
    })
  }
}
