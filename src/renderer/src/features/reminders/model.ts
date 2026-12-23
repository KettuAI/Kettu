// What asks for a time, in one menu and one dialog mounted once for the window, and what sets,
// cancels and handles reminders with the toasts that take it back.

import { Clock01Icon } from '@hugeicons/core-free-icons'
import { create } from 'zustand'
import { PortRequestError } from '@shared/port-rpc'
import { REMINDER_HANDLED, type SessionReminder } from '@shared/session-reminders'
import type { ToastId } from '@renderer/components/affect/toaster'
import { dismissToast, showToast, toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  cancelReminder,
  completeReminder,
  setReminder,
  undoReminder,
  useRemindersStore,
} from '@renderer/stores/reminders'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { reminderTime, type TimeChoice } from './times'

/** What a time is picked for. */
export interface TimeAsk {
  /** The session or message, which the dialog names. */
  subject: string
  /** The menu says the subject too, where what it opened from does not. */
  named?: boolean
  /** The time set now, which its item shows as picked. */
  current?: { at: number; wall?: string; note?: string }
  /** The dialog offers a note. */
  note: boolean
  pick(choice: TimeChoice): void
  cancel?: () => void
}

interface AskStore {
  menu: { ask: TimeAsk; anchor: { getBoundingClientRect(): DOMRect } } | null
  custom: TimeAsk | null
}

export const useTimeAsk = create<AskStore>(() => ({ menu: null, custom: null }))

/** Opens the times beside `at`, which may go while the menu is open. */
export function openTimeMenu(ask: TimeAsk, at: Element | null): void {
  const rect = at?.isConnected
    ? at.getBoundingClientRect()
    : new DOMRect(window.innerWidth / 2 - 90, 48, 180, 0)
  useTimeAsk.setState({
    menu: {
      ask,
      anchor: {
        getBoundingClientRect: () => (at?.isConnected ? at.getBoundingClientRect() : rect),
      },
    },
  })
}

export function askCustomTime(ask: TimeAsk): void {
  useTimeAsk.setState({ custom: ask })
}

const wasHandled = (error: unknown): boolean =>
  error instanceof PortRequestError &&
  (error.data as { reason?: unknown } | undefined)?.reason === REMINDER_HANDLED

function failed(error: unknown): void {
  toast(wasHandled(error) ? i18n.t('sidebar:remind.handled') : errorMessage(error))
}

const undo = (sessionId: string, left: Pick<SessionReminder, 'id' | 'updatedAt'>) => ({
  label: i18n.t('sidebar:row.undo'),
  onClick: () => void undoReminder(sessionId, left).catch(failed),
})

/** The last confirmation for each session; the next takes its place, since its undo is void. */
const told = new Map<string, ToastId>()

function confirm(
  sessionId: string,
  title: string,
  left: Pick<SessionReminder, 'id' | 'updatedAt'>,
): void {
  const last = told.get(sessionId)
  if (last !== undefined) dismissToast(last)
  told.set(sessionId, showToast(title, undo(sessionId, left), { icon: Clock01Icon }))
}

async function set(sessionId: string, choice: TimeChoice, due?: SessionReminder): Promise<void> {
  try {
    const { at, wall, note } = choice
    const reminder = await setReminder({
      sessionId,
      at,
      ...(wall !== undefined ? { wall } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(due ? { id: due.id } : {}),
    })
    const time = reminderTime(reminder.at)
    confirm(sessionId, i18n.t('sidebar:remind.set', { time }), reminder)
  } catch (error) {
    failed(error)
  }
}

export async function cancelWithUndo(sessionId: string): Promise<void> {
  try {
    const cancelled = await cancelReminder(sessionId)
    if (cancelled) confirm(sessionId, i18n.t('sidebar:remind.cancelled'), cancelled)
  } catch (error) {
    failed(error)
  }
}

/** Asks when to be reminded of a session, or changes its reminder, or puts a due one off. */
export function sessionTimeAsk(sessionId: string, subject: string): TimeAsk {
  const open = useRemindersStore.getState().openBySession[sessionId]
  const pending = open?.status === 'pending' ? open : undefined
  return {
    subject,
    note: true,
    ...(open
      ? {
          current: {
            at: open.at,
            ...(open.wall ? { wall: open.wall } : {}),
            ...(open.note ? { note: open.note } : {}),
          },
        }
      : {}),
    pick: (choice) => void set(sessionId, choice, open?.status === 'due' ? open : undefined),
    ...(pending ? { cancel: () => void cancelWithUndo(sessionId) } : {}),
  }
}

/** Handles a due reminder without going to its session. */
export async function finishReminder(reminder: SessionReminder): Promise<void> {
  try {
    const done = await completeReminder(reminder, 'done')
    confirm(reminder.sessionId, i18n.t('sidebar:remind.done'), done)
  } catch (error) {
    failed(error)
  }
}

/** Opens a reminder's session, which handles the reminder. */
export function openReminded(sessionId: string, id: string): void {
  const summary = useSessionsStore.getState().byId[sessionId]
  if (summary) openSession(summary.id, summary.projectPath)
  void completeReminder({ sessionId, id }, 'opened').catch(failed)
}

export function subjectOf(sessionId: string): string {
  const summary = useSessionsStore.getState().byId[sessionId]
  return summary ? sessionTitle(summary) : ''
}
