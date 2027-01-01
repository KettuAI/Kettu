// The system's own encryption, for what Kettu keeps secret on this computer. Its key lies in the
// macOS keychain, the Linux keyring or behind Windows' data protection.

import { safeStorage } from 'electron'
import type { IdentityCipher } from './remote-identity'
import type { TokenCipher } from './sharing/store'

export const identityCipher: IdentityCipher = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptStringAsync(text),
  decrypt: (encrypted) => safeStorage.decryptStringAsync(encrypted),
  plainText: () =>
    process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text',
}

/** The same with the encrypted text in base64. */
export const tokenCipher: TokenCipher = {
  encrypt: async (text) => (await identityCipher.encrypt(text)).toString('base64'),
  decrypt: async (encoded) => (await identityCipher.decrypt(Buffer.from(encoded, 'base64'))).result,
}
