// The transports behind what plugins' scripts reach over http, all with the same proxy settings.

import { createHttpOpener, type HttpOpener, type HttpsTransportOptions } from './http-open'
import {
  createBinaryHttpsTransport,
  createCustomBinaryTransport,
  createCustomHttpTransport,
  createHttpsTransport,
  type BinaryHttpTransport,
  type HttpTransport,
} from './network'

export interface PluginTransports {
  /** Opens a request whose body is read or written in parts. */
  open: HttpOpener
  /** To public addresses. */
  text: HttpTransport
  binary: BinaryHttpTransport
  /** To the origins the user typed into a plugin's settings, which may be on this computer. */
  customText: HttpTransport
  customBinary: BinaryHttpTransport
}

/** Whether plain http may be used is for the check of the plugin's permission, before these. */
export function createPluginTransports(options: HttpsTransportOptions): PluginTransports {
  const plain = { ...options, allowHttp: true }
  return {
    open: createHttpOpener(plain),
    text: createHttpsTransport(plain),
    binary: createBinaryHttpsTransport(plain),
    customText: createCustomHttpTransport(options),
    customBinary: createCustomBinaryTransport(options),
  }
}
