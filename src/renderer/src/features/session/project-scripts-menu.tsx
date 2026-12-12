import { PencilEdit02Icon, PlayIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import type { SessionWorkspaceModel } from './session-header-hooks'
import { runProjectScriptInTerminal, SCRIPT_ICON_GLYPH } from './project-scripts'

/**
 * The project's scripts in the session's More menu, each run in a terminal of the session, then
 * Manage, which opens the workspace popover where they are added and edited.
 */
export function ProjectScriptsMenu({
  summary,
  model,
  onManage,
}: {
  summary: SessionSummary
  model: SessionWorkspaceModel
  onManage: () => void
}) {
  const { t } = useTranslation('session')
  const scripts = model.canRunScripts ? model.scripts : []
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={PlayIcon} />
        {t('workspace.scripts.title')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-60">
        {scripts.map((script) => (
          <DropdownMenuItem
            key={script.id}
            title={script.command}
            onClick={() =>
              void runProjectScriptInTerminal(model, summary.projectPath, script).catch(
                (failure: unknown) => toast(errorMessage(failure)),
              )
            }
          >
            <MenuGlyph icon={script.icon ? SCRIPT_ICON_GLYPH[script.icon] : PlayIcon} />
            <span className="min-w-0 flex-1 truncate">{script.name}</span>
          </DropdownMenuItem>
        ))}
        {scripts.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem onClick={onManage}>
          <MenuGlyph icon={PencilEdit02Icon} />
          {t('workspace.scripts.manage')}
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
