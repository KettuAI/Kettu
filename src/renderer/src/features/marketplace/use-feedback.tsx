// The way to give feedback on something, wherever a page offers it.

import { useState, type ReactNode } from 'react'
import { ElsewhereDialog, FeedbackDialog } from './feedback-dialog'
import type { TalkAbout } from './item-social'
import { usePeople } from './people-data'
import { publisherHandleOf } from './published-keys'

/** Whether its maker hears nothing here: they are not on Kettu, or chose their own repository. */
export function useElsewhere(about: TalkAbout): boolean {
  const handle = about.maker?.page ? publisherHandleOf(about.maker.page) : null
  const asks = about.listing !== null && about.repository !== null && handle !== null
  const { data } = usePeople(asks ? { do: 'author', handle } : null)
  return about.listing === null || data?.author.feedback === 'repository'
}

/** Opens the form to give feedback, or says where its maker takes it. */
export function useGiveFeedback(about: TalkAbout): { open: () => void; dialog: ReactNode } {
  const [shown, setShown] = useState(false)
  const Dialog = useElsewhere(about) ? ElsewhereDialog : FeedbackDialog
  return {
    open: () => setShown(true),
    dialog: <Dialog open={shown} onOpenChange={setShown} about={about} />,
  }
}
