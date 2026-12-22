import { useId, useState } from 'react'
import { LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { githubReferenceOf } from '@shared/git'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { failureLinks, failureSentence } from '../sync'

/** Why a pull request could not be created: the reason, the links it names and the full output. */
export function CreateFailure({ log }: { log: string }) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const outputId = useId()
  const [open, setOpen] = useState(false)
  const output = log.trim()
  const sentence = failureSentence(output) || t('dialog.createPr.failure.unknown')
  const links = failureLinks(output)
  const hasMore = output !== '' && output !== sentence
  return (
    <div className="mt-3">
      <p
        role="alert"
        data-selectable=""
        className="text-small leading-normal text-danger [overflow-wrap:anywhere]"
      >
        {sentence}
      </p>
      {(links.length > 0 || hasMore) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {links.map((url) => {
            const ref = githubReferenceOf(url)
            return (
              <a
                key={url}
                {...sessionLinkProps(url, sessionId)}
                title={url}
                className={buttonVariants({
                  variant: 'outline',
                  size: 'sm',
                  className: 'max-w-full',
                })}
              >
                <Glyph icon={LinkSquare02Icon} size={14} />
                <span className="truncate">
                  {ref?.kind === 'pull'
                    ? t('dialog.createPr.failure.openPr', { number: ref.number })
                    : t('dialog.createPr.failure.openLink', { host: new URL(url).host })}
                </span>
              </a>
            )
          })}
          {hasMore && (
            <Button
              type="button"
              variant="quiet"
              size="sm"
              aria-expanded={open}
              aria-controls={outputId}
              onClick={() => setOpen((now) => !now)}
            >
              {open
                ? t('dialog.createPr.failure.hideOutput')
                : t('dialog.createPr.failure.showOutput')}
            </Button>
          )}
        </div>
      )}
      {hasMore && open && (
        <pre
          id={outputId}
          data-selectable=""
          className="mt-2 max-h-40 overflow-auto rounded-code border border-subtle bg-code-block px-3 py-2.5 font-mono text-code-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {output}
        </pre>
      )}
    </div>
  )
}
