import { CheckmarkCircle02Icon, CursorRectangleSelection01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { usePicks } from '@renderer/stores/tab-session'

/**
 * The line over a page while the user picks elements in it. In the page's own window it also says
 * where the last one went: a toast there would stand over the page and hold up the next pick.
 */
export function AnnotateBar({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation(['browser', 'shell'])
  const { count, title } = usePicks()
  return (
    <div role="status" className="kp-annotate-bar" data-browser-annotate-bar="">
      <span
        key={count}
        className="kp-annotate-bar__text motion-safe:animate-in motion-safe:fade-in"
      >
        <PaneIcon
          icon={count > 0 ? CheckmarkCircle02Icon : CursorRectangleSelection01Icon}
          size={14}
          className="kp-annotate-bar__icon"
        />
        <span className="truncate">
          {count > 0 ? t('shell:tabWindow.composed', { title }) : t('annotate.activeHint')}
        </span>
      </span>
      {count > 0 && (
        <button
          type="button"
          onClick={() => window.kettu.tabWindows?.showSession()}
          className="kp-link"
        >
          {t('shell:tabWindow.showSession')}
        </button>
      )}
      <button
        type="button"
        onClick={() =>
          void window.kettu.browser
            .setAnnotate(sessionId, false)
            .catch((error: unknown) => console.error('Could not exit page annotation', error))
        }
        className="kp-link"
      >
        {t('annotate.done')}
      </button>
    </div>
  )
}
