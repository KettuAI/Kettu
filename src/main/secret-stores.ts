// The stores whose files hold secrets, as the system's encryption keeps them. They are loaded side
// by side, so that a start waits for the slowest of them and not for one after another.

import type { MarketServer } from '@shared/marketplace'
import type { SshSecretsPush, SshVaultSnapshot } from '@shared/ssh-vault'
import { createLogger } from './log'
import { MarketKeys, marketKeysFile, type MarketKeysPush } from './market-keys'
import { startupStep } from './perf'
import { OwnRelayAccessKeysStore } from './remote-identity'
import { SshSecretsStore, sshSecretsFile } from './ssh-secrets'
import { SshVault, sshVaultFile } from './ssh-vault'
import { identityCipher as cipher } from './system-cipher'

export interface SecretStores {
  marketKeys: MarketKeys
  sshSecrets: SshSecretsStore
  sshVault: SshVault
  /** Per-entry self-hosted relay access keys, kept encrypted under OS keychain/DPAPI/0600 file. */
  ownRelayKeyStore: OwnRelayAccessKeysStore
}

export interface SecretStoresDeps {
  marketServers(): readonly MarketServer[] | null
  marketKeysChanged(contents: MarketKeysPush): void
  sshSecretsChanged(secrets: SshSecretsPush): void
  sshVaultChanged(snapshot: SshVaultSnapshot): void
}

export async function loadSecretStores(
  userDataPath: string,
  deps: SecretStoresDeps,
): Promise<SecretStores> {
  const ssh = async (): Promise<Pick<SecretStores, 'sshSecrets' | 'sshVault'>> => {
    const sshSecrets = await startupStep('sshSecrets', () =>
      SshSecretsStore.load({
        file: sshSecretsFile(userDataPath),
        cipher,
        changed: (secrets) => deps.sshSecretsChanged(secrets),
        log: createLogger('ssh-secrets'),
      }),
    )
    const sshVault = await startupStep('sshVault', () =>
      SshVault.load({
        file: sshVaultFile(userDataPath),
        secrets: sshSecrets,
        changed: (snapshot) => deps.sshVaultChanged(snapshot),
        log: createLogger('ssh-vault'),
      }),
    )
    return { sshSecrets, sshVault }
  }
  const [marketKeys, sshStores, ownRelayKeyStore] = await Promise.all([
    startupStep('marketKeys', () =>
      MarketKeys.load({
        file: marketKeysFile(userDataPath),
        cipher,
        plainTextAllowed: false,
        servers: () => deps.marketServers(),
        changed: (contents) => deps.marketKeysChanged(contents),
        log: createLogger('market-keys'),
      }),
    ),
    ssh(),
    startupStep('relayKeys', () =>
      OwnRelayAccessKeysStore.load(userDataPath, cipher, (error: unknown) => {
        createLogger('main').error('The own relay access keys cannot be read', error)
      }),
    ),
  ])
  return { marketKeys, ...sshStores, ownRelayKeyStore }
}
