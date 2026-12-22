import {
  absolutePath,
  fields,
  optionalString,
  ID_CHARS,
  sessionId,
  agentId,
  optionalFlag,
  string,
  type Fields,
  PATH_CHARS,
} from '../fields'
import type { AgentId } from '@shared/thread'
import { artifactId } from '../artifacts'
import { invalidParams } from '../../errors'
import type { Platform } from '@shared/platform'

/** The parameters many methods share, read for the host's platform. */
export function requestShapes(platform: Platform) {
  const project = (params: unknown): { projectPath: string } => ({
    projectPath: absolutePath(fields(params), 'projectPath', platform),
  })
  const watching = (params: unknown): { projectPath: string; watcher?: string } => {
    const o = fields(params)
    const watcher = optionalString(o, 'watcher', ID_CHARS)
    return {
      projectPath: absolutePath(o, 'projectPath', platform),
      ...(watcher === undefined ? {} : { watcher }),
    }
  }
  const folder = (params: unknown): { path: string } => ({
    path: absolutePath(fields(params), 'path', platform),
  })
  const session = (params: unknown): { sessionId: string } => ({
    sessionId: sessionId(fields(params)),
  })
  const agent = (params: unknown): { agentId: AgentId } => ({ agentId: agentId(fields(params)) })
  const agentWithForce = (params: unknown): { agentId: AgentId; force?: boolean } => {
    const o = fields(params)
    const force = optionalFlag(o, 'force')
    return { agentId: agentId(o), ...(force !== undefined ? { force } : {}) }
  }
  const artifact = (params: unknown): { id: string } => ({ id: artifactId(fields(params)) })
  const queueItem = (params: unknown): { sessionId: string; itemId: string } => {
    const o = fields(params)
    return { sessionId: sessionId(o), itemId: string(o, 'itemId', ID_CHARS) }
  }
  const mediaFile = (o: Fields): { projectPath: string; path: string } => {
    const written = string(o, 'path', PATH_CHARS)
    if (written.includes('\0')) throw invalidParams('path contains a NUL character')
    return { projectPath: absolutePath(o, 'projectPath', platform), path: written }
  }
  return {
    project,
    watching,
    folder,
    session,
    agent,
    agentWithForce,
    artifact,
    queueItem,
    mediaFile,
  }
}
