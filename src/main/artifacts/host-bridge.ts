// Routes main-process artifact operations between the local agent host and paired remote hosts.

import type { RuntimeAnswer } from '@shared/artifact-capabilities'
import type { ArtifactExportFormat } from '@shared/artifact-types'
import type { DiagramExportPictures } from '@shared/diagram-embed'
import type {
  ArtifactContentResult,
  ArtifactEmbeddedDiagramsResult,
  ArtifactExportResult,
} from '@shared/host-control'

export interface LocalArtifactHost {
  artifactContent(id: string, version: number | null): Promise<ArtifactContentResult>
  artifactRuntime(id: string, message: unknown, answer: (answer: RuntimeAnswer) => void): () => void
  artifactExport(
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
    diagrams?: DiagramExportPictures,
  ): Promise<ArtifactExportResult>
  artifactEmbeddedDiagrams(
    id: string,
    version: number | null,
  ): Promise<ArtifactEmbeddedDiagramsResult>
}

export interface RemoteArtifactHost {
  content(hostId: string, id: string, version: number | null): Promise<ArtifactContentResult>
  fetch(hostId: string, id: string, version: number, paths: string[] | null): Promise<void>
  runtime(
    hostId: string,
    id: string,
    message: unknown,
    answer: (answer: RuntimeAnswer) => void,
  ): () => void
  exportVersion(
    hostId: string,
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
    diagrams?: DiagramExportPictures,
  ): Promise<ArtifactExportResult>
  embeddedDiagrams(
    hostId: string,
    id: string,
    version: number | null,
  ): Promise<ArtifactEmbeddedDiagramsResult>
}

export function artifactsHostBridge(
  local: LocalArtifactHost,
  remote: RemoteArtifactHost,
  resolve: (ref: string) => { hostId: string | null; id: string },
) {
  return {
    content: (ref: string, version: number | null) => {
      const { hostId, id } = resolve(ref)
      return hostId === null
        ? local.artifactContent(id, version)
        : remote.content(hostId, id, version)
    },
    ready: (ref: string, version: number, paths: string[] | null) => {
      const { hostId, id } = resolve(ref)
      return hostId === null ? Promise.resolve() : remote.fetch(hostId, id, version, paths)
    },
    runtime: (ref: string, message: unknown, answer: (answer: RuntimeAnswer) => void) => {
      const { hostId, id } = resolve(ref)
      return hostId === null
        ? local.artifactRuntime(id, message, answer)
        : remote.runtime(hostId, id, message, answer)
    },
    exportVersion: (
      ref: string,
      version: number,
      format: ArtifactExportFormat,
      sheet?: number,
      results?: unknown,
      diagrams?: DiagramExportPictures,
    ) => {
      const { hostId, id } = resolve(ref)
      return hostId === null
        ? local.artifactExport(id, version, format, sheet, results, diagrams)
        : remote.exportVersion(hostId, id, version, format, sheet, results, diagrams)
    },
    embeddedDiagrams: (ref: string, version: number | null) => {
      const { hostId, id } = resolve(ref)
      return hostId === null
        ? local.artifactEmbeddedDiagrams(id, version)
        : remote.embeddedDiagrams(hostId, id, version)
    },
  }
}
