// In-app events between parts of the interface that do not share a store.

import type { Incoming } from '@renderer/features/files/upload'

/** What a composer did with a captured area of the screen, or why it could not take it. */
export type CaptureAnswer = { kind: 'attached' } | { kind: 'refused'; reason: string }

export type AppEvent =
  | { kind: 'focus-composer'; sessionId?: string | null; paneId?: string | null }
  | { kind: 'focus-browser-address'; sessionId: string } // Mod+L typed in a session's browser page
  | { kind: 'ask-selection' } // Mod+L with text selected in the terminal
  | { kind: 'new-terminal'; panel?: string }
  | { kind: 'rename-side-tab'; panel: string; sideId: string }
  | { kind: 'close-side-tab' } // Mod+W with the side panel used last
  | { kind: 'close-bottom-terminal-tab' } // Mod+W with the bottom terminal dock used last
  | { kind: 'close-host-file-browser' } // Mod+W while the remote host file browser dialog is open
  | { kind: 'edit-folder-path' } // Mod+L while the folder dialog is open
  | { kind: 'new-browser-tab' } // Mod+T with the browser used last
  | { kind: 'insert-into-composer'; sessionId: string | null; text: string; paneId?: string | null }
  // A selected passage quoted into the session's composer as an inline quote chip.
  | {
      kind: 'quote-into-composer'
      sessionId: string
      paneId: string | null
      quote: {
        text: string
        entryId?: string
        start?: number
        end?: number
        turnNumber?: number
      }
    }
  // Inline text (such as a dragged GitHub reference) inserted right after the active caret.
  | { kind: 'insert-at-caret'; sessionId: string | null; text: string }
  // One or more session references inserted at the active caret (or end) as inline chips.
  | {
      kind: 'session-into-composer'
      draft: string
      paneId?: string | null
      sessions: readonly {
        sessionId: string
        hostId: string | null
        clientHostId?: string | null
        hostName?: string
        projectPath: string
        projectName: string
        title: string
        status?: import('@shared/agent-host').SessionSummary['status']
      }[]
    }
  // A mention, such as a terminal's, put after the text of the composer of `draft`.
  | { kind: 'mention-into-composer'; draft: string; mention: string }
  | { kind: 'command-into-composer'; sessionId: string; name: string; skill?: boolean } // a sent command or skill, clicked
  // Sends what the session's composer holds, comments included, in the pane `paneId` or any.
  | { kind: 'send-composer'; sessionId: string; paneId: string | null }
  // Scrolls the thread to the passage a comment in the composer is on.
  | { kind: 'reveal-comment'; sessionId: string; paneId: string | null; commentId: string }
  // Scrolls the thread to a quoted passage and briefly highlights it.
  | {
      kind: 'reveal-passage'
      sessionId: string
      paneId: string | null
      entryId: string
      start: number
      end: number
      passage: string
    }
  // Scrolls the thread to a specific entry (e.g. an escalated Bot work request card).
  | { kind: 'reveal-entry'; sessionId: string; entryId: string }
  // Opens and focuses a specific comment thread inside an artifact viewer.
  | { kind: 'focus-artifact-thread'; artifactId: string; threadId: string }
  // Written from outside its composer, which reloads it, and with `focus` takes the focus.
  | { kind: 'draft-written'; draft: string; focus?: true }
  // The draft's message had arrived after all, though no answer to it came in time.
  | { kind: 'send-arrived'; draft: string }
  // The draft's unanswered send changed state (still checking, gave up unconfirmed, or dismissed).
  | { kind: 'send-state'; draft: string; state: 'checking' | 'unconfirmed' | null }
  | { kind: 'add-attachments' } // Mod+U: the composer's Add files or photos…
  // A captured area of the screen: the composer in use passes `take` what it does with it.
  | { kind: 'attach-capture'; file: File; take: (decide: () => CaptureAnswer) => void }
  | { kind: 'open-add-menu' } // Mod+Shift+A: the composer's plus menu
  | { kind: 'stash-prompt' } // Alt+Shift+S: stash focused draft or toggle its composer's stash menu
  | {
      kind: 'stash-menu'
      scopeKey: string
      paneId: string | null
      action: 'toggle' | 'open' | 'close'
    }
  | { kind: 'find-in-session' } // Mod+F: the find bar of the session in focus
  | { kind: 'find-in-terminal'; terminalId?: string } // Cmd+F / Ctrl+Shift+F: the find bar of the focused terminal
  | { kind: 'find-in-browser'; sessionId?: string | null } // Mod+F: the find bar of the built-in browser
  | { kind: 'find-in-file'; target: string } // Mod+F: the find bar of the active Markdown preview in Files
  | { kind: 'find-in-diff'; target: string } // Mod+F: the find bar of the active Git diff tab
  | { kind: 'find-in-code'; target: string } // Mod+F: the find row of a long text in a code block
  | { kind: 'toggle-browser-devtools'; sessionId?: string | null } // Alt+Cmd+I / Ctrl+Shift+I: built-in browser DevTools
  | { kind: 'focus-files-search'; panel: string } // Mod+P: expand and focus search in the active Files workspace
  | { kind: 'toggle-outline' } // Mod+Shift+J: the message outline's list of the session in focus
  | { kind: 'drop-attachments'; draft: string; files: File[]; items?: Incoming[] } // a session's id, or New session's draft
  // To the side panel `panel` names, a session's or New session's, once it shows.
  | { kind: 'run-in-terminal'; panel: string; command: string }
  // A new terminal starting in `folder`, relative to the side panel's project.
  | { kind: 'open-terminal'; panel: string; folder: string; projectPath?: string }
  | { kind: 'sign-in-terminal'; panel: string; command: string; agentId: string }
  // The sign-in command's terminal exited, on the host `hostId` (null for this computer).
  | { kind: 'sign-in-finished'; agentId: string; hostId: string | null }
  // The account was read again after it, or could not be.
  | { kind: 'sign-in-checked'; agentId: string; hostId: string | null }

const listeners = new Set<(event: AppEvent) => void>()

export function emitAppEvent(event: AppEvent): void {
  for (const listener of listeners) listener(event)
}

export function onAppEvent(listener: (event: AppEvent) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
