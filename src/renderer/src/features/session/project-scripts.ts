import {
  Bug01Icon,
  ComputerTerminal01Icon,
  LabsIcon,
  PackageIcon,
  PlayIcon,
  Rocket01Icon,
  SparklesIcon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { ProjectScript, ProjectScriptIcon } from '@shared/project-scripts'
import { toast } from '@renderer/components/ui/toast'
import { copyWithToast } from '@renderer/lib/clipboard'
import { errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { loadTerminals, revealTerminal, useTerminalsStore } from '@renderer/stores/terminals'
import { toggleTerminal } from '@renderer/stores/view'
import type { SessionWorkspaceModel } from './session-header-hooks'

export const SCRIPT_ICON_GLYPH: Record<ProjectScriptIcon, IconSvgElement> = {
  play: PlayIcon,
  terminal: ComputerTerminal01Icon,
  hammer: PackageIcon,
  test: LabsIcon,
  rocket: Rocket01Icon,
  wrench: Wrench01Icon,
  bug: Bug01Icon,
  spark: SparklesIcon,
}

/** Says why a script did not run, with its lines to copy when it has several. */
export function scriptFailed(script: ProjectScript, failure: unknown): void {
  const copy = {
    label: i18n.t('session:block.copy'),
    onClick: () => copyWithToast(script.command, i18n.t('session:command.copied')),
  }
  toast(errorMessage(failure), script.command.includes('\n') ? copy : undefined)
}

/** Runs a project script in a terminal of the session and brings that terminal into view. */
export async function runProjectScriptInTerminal(
  model: SessionWorkspaceModel,
  projectPath: string,
  script: ProjectScript,
): Promise<void> {
  await loadTerminals(projectPath)
  const result = await host('sessions.runProjectScript', {
    sessionId: model.sessionId,
    scriptId: script.id,
  })
  if (!useTerminalsStore.getState().byId[result.terminalId]) {
    await loadTerminals(projectPath)
  }
  toggleTerminal(model.sessionId, true)
  revealTerminal(result.terminalId)
}
