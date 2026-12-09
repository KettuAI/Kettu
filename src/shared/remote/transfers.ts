// Shared types for built-in bidirectional file transfers and client-side port tunnels.
// Used across Desktop (main/preload/renderer), Web client, and Remote Host with zero Node.js deps.

export type RemoteTransferDirection = 'download' | 'upload'
export type RemoteTransferKind = 'file' | 'archive'
export type RemoteTransferState = 'running' | 'done' | 'error' | 'cancelled'

export interface RemoteTransferItem {
  id: string
  hostId: string
  direction: RemoteTransferDirection
  kind: RemoteTransferKind
  name: string
  bytesDone: number
  bytesTotal: number | null
  state: RemoteTransferState
  savedPath?: string
  error?: string
  startedAt: number
  updatedAt: number
}

export interface ClientForwardTunnel {
  id: string
  hostId: string
  localHost: '127.0.0.1'
  localPort: number
  remoteHost: string
  remotePort: number
  via: 'direct' | 'relay'
  createdAt: number
}

export interface DownloadRemoteFileInput {
  hostId: string
  path: string
  projectPath?: string
  suggestedName?: string
}

export interface DownloadRemoteArchiveInput {
  hostId: string
  paths: string[]
  projectPath?: string
  archiveName?: string
}

export interface UploadRemoteFileInput {
  hostId: string
  targetDir?: string
  projectPath?: string
  overwrite?: 'rename' | 'replace'
}

export interface OpenClientTunnelInput {
  hostId: string
  remoteHost?: string
  remotePort: number
  localPort?: number
}
