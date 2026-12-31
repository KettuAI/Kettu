import type { WebContents } from 'electron'
import { createLogger } from '../log'
import {
  ANNOTATE_BINDING,
  ANNOTATE_WORLD,
  buildAnnotateInstallScript,
  buildAnnotateTeardownScript,
} from './annotate'

const log = createLogger('browser')

export async function installAnnotationOverlay(
  contents: WebContents,
  token: string,
  region: boolean,
  current: () => boolean,
): Promise<{ contextId: number | null } | null> {
  const cdp = contents.debugger
  await cdp.sendCommand('Runtime.enable')
  const { frameTree } = (await cdp.sendCommand('Page.getFrameTree')) as {
    frameTree?: { frame?: { id?: string } }
  }
  const frameId = frameTree?.frame?.id
  const world = frameId
    ? ((await cdp.sendCommand('Page.createIsolatedWorld', {
        frameId,
        worldName: ANNOTATE_WORLD,
      })) as { executionContextId?: number })
    : null
  const contextId = world?.executionContextId ?? null
  if (region && contextId === null) throw new Error('No isolated world for region annotation')
  await cdp.sendCommand(
    'Runtime.addBinding',
    contextId === null
      ? { name: ANNOTATE_BINDING }
      : { name: ANNOTATE_BINDING, executionContextName: ANNOTATE_WORLD },
  )
  if (!current()) return null
  try {
    const installed = (await cdp.sendCommand('Runtime.evaluate', {
      expression: buildAnnotateInstallScript(token, region),
      ...(contextId !== null ? { contextId } : {}),
      returnByValue: true,
    })) as { result?: { value?: boolean }; exceptionDetails?: unknown }
    if (installed.exceptionDetails || installed.result?.value !== true) {
      throw new Error('Could not install annotation overlay')
    }
    if (current()) return { contextId }
  } catch (error) {
    await removeAnnotationOverlay(contents, contextId, token)
    throw error
  }
  await removeAnnotationOverlay(contents, contextId, token)
  return null
}

export async function removeAnnotationOverlay(
  contents: WebContents,
  contextId: number | null,
  token: string,
): Promise<void> {
  if (!contents.debugger.isAttached()) return
  try {
    await contents.debugger.sendCommand('Runtime.evaluate', {
      expression: buildAnnotateTeardownScript(token),
      ...(contextId !== null ? { contextId } : {}),
      returnByValue: true,
    })
  } catch (error) {
    // Chromium discards the DOM and listeners with a destroyed execution context.
    if (!contents.isDestroyed() && contents.debugger.isAttached()) {
      log.warn(`Could not remove annotation overlay: ${String(error)}`)
    }
  }
}
