import {
  ArrowMoveDownRightIcon,
  AtIcon,
  Attachment01Icon,
  BubbleChatQuestionIcon,
  Camera01Icon,
  CommandLineIcon,
  ComputerIcon,
  FileUploadIcon,
  FolderAddIcon,
  StackStarIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  filterAddSectionsForAttachmentPolicy,
  isAttachmentAddAction,
} from '@shared/composer-attachments'
import type { SlashCommand } from '@shared/thread'
import type { ComposerAddSection } from '@renderer/components/affect/chat-composer'
import { formatShortcut, isWeb } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useBrowserStore } from '@renderer/stores/browser'
import { isHostOnline, useOtherHost } from '@renderer/stores/hosts'
import { shownSidePane, useViewStore } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { useComposerItems } from '@renderer/features/slots/composer-items'
import { insertSign } from './mentions'
import type { PromptBoxState } from './use-prompt-box'

/**
 * **+**: adds files, photos or a folder through the system dialog, a screenshot of the session's
 * browser, or starts a mention or a slash command, as the Chat Composer's plus menu. A row that
 * cannot be used says why beside its name.
 */
export function useAddMenu({
  box,
  agentName,
  commands,
  onDelegate,
  delegateDisabled,
  onCrossHostDelegate,
  crossHostDelegateDisabled,
  onSideChat,
}: {
  box: PromptBoxState
  agentName: string
  commands: readonly SlashCommand[]
  /** Opens the delegation agent picker; absent where this session cannot delegate. */
  onDelegate?: () => void
  /** Why delegation cannot be used right now (e.g. no agents available). */
  delegateDisabled?: string
  /** Opens the cross-host manual delegation dialog; absent when no paired same-account hosts exist. */
  onCrossHostDelegate?: () => void
  /** Why cross-host delegation cannot be used right now (e.g. all paired computers offline). */
  crossHostDelegateDisabled?: string
  /** Opens the session's side chat; absent where there is none. */
  onSideChat?: () => void
}): { sections: ComposerAddSection[]; onAttach: (id: string) => void; disabled?: string } {
  const { t } = useTranslation('composer')
  const sideChatShortcut = useFormattedShortcut('sideChat')
  const phone = usePhoneWindow()
  const { disabled, attachmentsDisabled, full, hostId, remote, source, editor, update, sidePanel } =
    box
  const isRemoteTarget = isWeb || remote
  const otherHost = useOtherHost(hostId)
  const webHost = useWebHostStore((s) => s.host)
  const webFolderAttachments = useWebHostStore((s) => s.info?.folderAttachments)
  const webFileAttachments = useWebHostStore((s) => s.info?.fileAttachments)
  const targetHost = hostId !== null ? otherHost : isWeb ? webHost : null
  const targetHostName = targetHost?.name?.trim() || ''
  const targetConnection = targetHost?.connection ?? null
  const targetOnline = isRemoteTarget ? isHostOnline(targetConnection) : true
  const targetConnecting = targetConnection?.state === 'connecting'
  // Only the page's own host is asked; another says no when it is too old, as in the desktop app.
  const onHome = isWeb && hostId === null
  const webFolderSupported = !onHome || webFolderAttachments !== false
  const webFileSupported = !onHome || webFileAttachments !== false
  const browserPanel = sidePanel
  const browserPage = useBrowserStore((s) => {
    const page = browserPanel ? s.bySession[browserPanel] : undefined
    // A released tab keeps its address for the pane, with no live page behind it.
    if (!page?.url || page.tabs.find((tab) => tab.id === page.selected)?.released) {
      return 'none' as const
    }
    if (page.loading) return 'loading' as const
    if (page.notice?.kind === 'unresponsive') return 'unresponsive' as const
    if (
      page.notice?.kind === 'crashed' ||
      page.notice?.kind === 'load-failed' ||
      page.notice?.kind === 'cert-error'
    ) {
      return 'unavailable' as const
    }
    if (page.pageReady === false) return 'none' as const
    return 'ready' as const
  })
  // Only a page in front draws a frame to capture; verify this session's browser is displayed.
  const pageShown = useViewStore(
    (s) => browserPanel !== null && shownSidePane(s, browserPanel) === 'browser',
  )
  const atMost = full ? t('attachments.atMost') : undefined
  const offlineReason =
    isRemoteTarget && !targetOnline
      ? targetConnecting
        ? t('attachments.remoteHostConnecting')
        : t('attachments.remoteHostOffline')
      : undefined
  const remoteFilesLabel = targetHostName
    ? t('attachments.addFilesFromHost', { host: targetHostName })
    : t('attachments.addRemoteFiles')
  const remoteFilesReason = offlineReason
    ? offlineReason
    : !webFileSupported
      ? targetHostName
        ? t('attachments.updateHostForFiles', { host: targetHostName })
        : t('attachments.updateRemoteHostForFiles')
      : atMost
  const remoteFilesDisabled = !targetOnline || !webFileSupported || full
  const folderLabel = isRemoteTarget
    ? targetHostName
      ? t('attachments.addFolderFromHost', { host: targetHostName })
      : t('attachments.addRemoteFolder')
    : t('attachments.addFolder')
  const folderReason = isRemoteTarget
    ? offlineReason
      ? offlineReason
      : !webFolderSupported
        ? targetHostName
          ? t('attachments.updateHostForFolder', { host: targetHostName })
          : t('attachments.updateRemoteHostForFolder')
        : atMost
    : atMost
  const folderDisabled = isRemoteTarget ? !targetOnline || !webFolderSupported || full : full
  const shot = full
    ? t('attachments.atMost')
    : browserPage === 'none'
      ? t('attachments.noPage')
      : !pageShown
        ? t('attachments.openBrowser')
        : browserPage === 'loading'
          ? t('attachments.pageLoading')
          : browserPage === 'unresponsive'
            ? t('attachments.pageUnresponsive')
            : browserPage === 'unavailable'
              ? t('attachments.pageUnavailable')
              : undefined
  const added = useComposerItems(box)
  const rawSections: ComposerAddSection[] = [
    {
      rows: [
        ...(isRemoteTarget
          ? [
              {
                id: 'files',
                label: t('attachments.uploadFromThisComputer'),
                icon: <Glyph icon={FileUploadIcon} />,
                shortcut: phone ? undefined : formatShortcut('Mod+U'),
                description: offlineReason ?? atMost,
                disabled: !targetOnline || full,
              },
              {
                id: 'remote-files',
                label: remoteFilesLabel,
                icon: <Glyph icon={Attachment01Icon} />,
                description: remoteFilesReason,
                disabled: remoteFilesDisabled,
              },
            ]
          : [
              {
                id: 'files',
                label: t('attachments.addFiles'),
                icon: <Glyph icon={Attachment01Icon} />,
                shortcut: phone ? undefined : formatShortcut('Mod+U'),
                description: atMost,
                disabled: full,
              },
            ]),
        {
          id: 'folder',
          label: folderLabel,
          icon: <Glyph icon={FolderAddIcon} />,
          description: folderReason,
          disabled: folderDisabled,
        },
        {
          id: 'artifact',
          label: t('attachments.attachArtifact'),
          icon: <Glyph icon={StackStarIcon} />,
        },
        // The session's (or New session draft's) own browser tab; the web client has none.
        ...(!isWeb && browserPanel
          ? [
              {
                id: 'screenshot',
                label: t('attachments.screenshot'),
                icon: <Glyph icon={Camera01Icon} />,
                description: shot,
                disabled: !!shot,
              },
            ]
          : []),
      ],
    },
    {
      rows: [
        {
          id: 'mention',
          label: t('attachments.mentionFile'),
          icon: <Glyph icon={AtIcon} />,
          shortcut: '@',
        },
        ...(commands.length > 0
          ? [
              {
                id: 'commands',
                label: t('attachments.slashCommands'),
                icon: <Glyph icon={CommandLineIcon} />,
                shortcut: '/',
              },
            ]
          : []),
      ],
    },
    ...(onDelegate || onCrossHostDelegate || onSideChat
      ? [
          {
            rows: [
              ...(onDelegate
                ? [
                    {
                      id: 'delegate',
                      label: t('delegation.menuItem'),
                      icon: <Glyph icon={ArrowMoveDownRightIcon} />,
                      description: delegateDisabled,
                      disabled: !!delegateDisabled,
                    },
                  ]
                : []),
              ...(onCrossHostDelegate
                ? [
                    {
                      id: 'cross-host-delegate',
                      label: t('crossHostDelegation.menuItem'),
                      icon: <Glyph icon={ComputerIcon} />,
                      description: crossHostDelegateDisabled,
                      disabled: !!crossHostDelegateDisabled,
                    },
                  ]
                : []),
              ...(onSideChat
                ? [
                    {
                      id: 'side-chat',
                      label: t('attachments.sideChat'),
                      icon: <Glyph icon={BubbleChatQuestionIcon} />,
                      shortcut: sideChatShortcut,
                    },
                  ]
                : []),
            ],
          },
        ]
      : []),
    ...(added.section ? [added.section] : []),
  ]
  const sections = filterAddSectionsForAttachmentPolicy(rawSections, attachmentsDisabled)
  /** Types `sign` at the caret, as a word of its own, which opens its list. */
  const startWord = (sign: '@' | '/') => {
    const current = editor.current?.text() ?? source.text
    const { from, to } = editor.current?.selection() ?? { from: current.length, to: current.length }
    const next = insertSign(current, from, to, sign)
    update(next.text, next.caret)
  }
  const onAttach = (id: string) => {
    if (added.pick(id) || (attachmentsDisabled && isAttachmentAddAction(id))) return
    if (id === 'files' || id === 'folder') box.pick(id)
    else if (id === 'remote-files') box.openRemoteFilePicker()
    else if (id === 'artifact') box.openArtifactPicker()
    else if (id === 'screenshot') box.screenshot()
    else if (id === 'mention') startWord('@')
    else if (id === 'commands') startWord('/')
    else if (id === 'delegate') onDelegate?.()
    else if (id === 'cross-host-delegate') onCrossHostDelegate?.()
    else if (id === 'side-chat') onSideChat?.()
    // The menu hands the focus back to its button; the text takes it after that.
    if (id === 'mention' || id === 'commands') requestAnimationFrame(() => box.focus())
  }
  return {
    sections,
    onAttach,
    ...(disabled ? { disabled: t('attachments.waitForAgent', { agent: agentName }) } : {}),
  }
}
