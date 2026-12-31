// OpenCode runs a folder's own config, plugins and MCP servers as soon as a request names the
// folder, so its sessions run on a server started with the project config turned off, and only
// the sessions of folders whose own settings the user let apply run on a second server started
// without it.

import type { HostedContext } from '../driver'
import { FolderConnections } from '../folder-connections'
import { OpenCodeConnection } from './connection'
import { HELD_ENV, OPEN_CODE_FOLDERS } from './folder-access'
import { startServer, type StartServer } from './server'

export { HELD_ENV }

export class OpenCodeFolders extends FolderConnections<OpenCodeConnection> {
  readonly [OPEN_CODE_FOLDERS] = true

  constructor(
    context: HostedContext,
    start: StartServer = startServer,
    options?: ConstructorParameters<typeof OpenCodeConnection>[2],
  ) {
    super({
      make: (held) =>
        new OpenCodeConnection(
          held ? { ...context, env: { ...context.env, ...HELD_ENV } } : context,
          start,
          options,
        ),
      has: (connection, sessionId) => connection.has(sessionId),
    })
  }

  /** OpenCode's stored sessions, which both servers read alike. */
  get stored(): OpenCodeConnection['stored'] {
    return this.held.stored
  }

  /** Account requests never need a folder's project configuration. */
  get accountApi(): OpenCodeConnection['accountApi'] {
    return this.held.accountApi
  }

  refreshModels(): Promise<void> {
    this.invalidateOffers()
    return Promise.resolve()
  }

  /** Drops cached folder offers on every started OpenCode server. */
  invalidateOffers(cwd?: string): void {
    this.held.invalidateOffers(cwd)
    this.open?.invalidateOffers(cwd)
  }
}
