import { useContext } from 'react'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { SessionIdContext } from './grants'
import type { MessagePictureRef } from './picture-source'

/** A file a message names, as a picture to use again; for a component inside that message. */
export function useFilePicture(path: string, name: string): MessagePictureRef {
  const sessionId = useContext(SessionIdContext)
  const projectPath = useContext(ProjectPathContext)
  return { source: { kind: 'file', path }, sessionId, projectPath, name }
}
