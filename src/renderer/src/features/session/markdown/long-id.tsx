import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { copyOrTell } from '@renderer/lib/clipboard'
import { shortId, splitLongIds } from './table-columns'

/** The first characters of a long id. Its tooltip has all of it, and a click copies it. */
export function LongId({ id }: { id: string }) {
  const { t } = useTranslation(['session', 'common'])
  const [copied, setCopied] = useState(false)
  const copy = () => void copyOrTell(id, () => setCopied(true))
  return (
    <Tooltip onOpenChange={(open) => !open && setCopied(false)}>
      <TooltipTrigger
        closeOnClick={false}
        render={
          <span
            role="button"
            tabIndex={0}
            data-long-id=""
            onClick={copy}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              copy()
            }}
          />
        }
      >
        {shortId(id)}
      </TooltipTrigger>
      <TooltipContent className="flex-col items-start gap-0.5">
        <span className="font-mono">{id}</span>
        <span>{copied ? t('common:actions.copied') : t('session:block.copyLongId')}</span>
      </TooltipContent>
    </Tooltip>
  )
}

/** Code in a cell: its long ids are shortened, and a path breaks after a slash if it has to. */
export function CellCode({ text }: { text: string }) {
  const parts = splitLongIds(text) ?? [{ text, isId: false }]
  return parts.map((part, index) =>
    part.isId ? (
      <LongId key={index} id={part.text} />
    ) : (
      part.text.split('/').map((name, at) => (
        <Fragment key={`${index}-${at}`}>
          {at > 0 && (
            <>
              /<wbr />
            </>
          )}
          {name}
        </Fragment>
      ))
    ),
  )
}
