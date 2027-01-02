// The controls of Conversation.

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { REPLY_CARD_MODES } from '@shared/reply-cards'
import {
  AUTO_EXPAND_DEPTHS,
  AUTO_EXPAND_TOOLS,
  DEFAULT_SETTINGS,
  QUESTION_LAYOUTS,
  questionLayoutOf,
  RUNNING_SENDS,
  THOUGHT_EXPAND_MODES,
} from '@shared/settings'
import { formatShortcut, isMac } from '@renderer/lib/platform'
import { moveBoardPlacement } from '@renderer/features/shell/open-surfaces'
import { setNewSessionBoardMode, useViewStore } from '@renderer/stores/view'
import { loadSiteIcons, useDefaultBrowser } from '@renderer/stores/site-icons'
import { ControlError, Segmented, SettingSwitch } from './controls'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

export function ConfirmLinks({ label }: { label: string }) {
  const checked = useSettings().thread.confirmLinks
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { confirmLinks: v } })}
      />
    </>
  )
}

export function OpenLinksIn({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().thread.openLinksIn
  const browser = useDefaultBrowser()
  const [apply, error] = useApply()
  useEffect(loadSiteIcons, [])
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={[
          { value: 'browser', label: browser.name ?? t('browser.openLinksIn.defaultBrowser') },
          { value: 'session', label: t('browser.openLinksIn.session') },
          { value: 'ask', label: t('browser.openLinksIn.ask') },
        ]}
        onChange={(v) => apply({ thread: { openLinksIn: v } })}
      />
    </>
  )
}

export function OutlineSummaries({ label }: { label: string }) {
  const checked = useSettings().thread.outlineSummaries
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { outlineSummaries: v } })}
      />
    </>
  )
}

export function PromptCacheExpiryNotice({ label }: { label: string }) {
  const checked =
    useSettings().thread.promptCacheExpiryNotice ?? DEFAULT_SETTINGS.thread.promptCacheExpiryNotice
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { promptCacheExpiryNotice: v } })}
      />
    </>
  )
}

export function PromptCacheDropNotice({ label }: { label: string }) {
  const checked =
    useSettings().thread.promptCacheDropNotice ?? DEFAULT_SETTINGS.thread.promptCacheDropNotice
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { promptCacheDropNotice: v } })}
      />
    </>
  )
}

export function WebLinkPreviews({ label }: { label: string }) {
  const checked = useSettings().thread.webLinkPreviews ?? DEFAULT_SETTINGS.thread.webLinkPreviews
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { webLinkPreviews: v } })}
      />
    </>
  )
}

export function LoadRiskyLinks({ label }: { label: string }) {
  const checked = useSettings().thread.loadRiskyLinks ?? DEFAULT_SETTINGS.thread.loadRiskyLinks
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { loadRiskyLinks: v } })}
      />
    </>
  )
}

export function ReplyCardsChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().general.replyCards ?? DEFAULT_SETTINGS.general.replyCards
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={REPLY_CARD_MODES.map((mode) => ({
          value: mode,
          label: t(`conversation.replyCards.${mode}`),
        }))}
        onChange={(v) => apply({ general: { replyCards: v } })}
      />
    </>
  )
}

export function TableCards({ label }: { label: string }) {
  const checked = useSettings().thread.tableCards ?? DEFAULT_SETTINGS.thread.tableCards
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { tableCards: v } })}
      />
    </>
  )
}

export function ThoughtExpandChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().thread.thoughtExpand
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={THOUGHT_EXPAND_MODES.map((mode) => ({
          value: mode,
          label: t(`general.thoughtExpand.${mode}`),
        }))}
        onChange={(v) => apply({ thread: { thoughtExpand: v } })}
      />
    </>
  )
}

export function AutoExpandToolsChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().thread.autoExpandTools
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={AUTO_EXPAND_TOOLS.map((mode) => ({
          value: mode,
          label: t(`general.autoExpandTools.${mode}`),
        }))}
        onChange={(v) => apply({ thread: { autoExpandTools: v } })}
      />
    </>
  )
}

export function AutoExpandDepthChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const { autoExpandTools, autoExpandDepth } = useSettings().thread
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={autoExpandDepth}
        disabled={autoExpandTools === 'none'}
        options={AUTO_EXPAND_DEPTHS.map((depth) => ({
          value: depth,
          label: t(`general.autoExpandDepth.${depth}`),
        }))}
        onChange={(v) => apply({ thread: { autoExpandDepth: v } })}
      />
    </>
  )
}

export function AutoCollapseAfterTurn({ label }: { label: string }) {
  const checked =
    useSettings().thread.autoCollapseAfterTurn ?? DEFAULT_SETTINGS.thread.autoCollapseAfterTurn
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { autoCollapseAfterTurn: v } })}
      />
    </>
  )
}

export function SendKey() {
  const { t } = useTranslation('settings')
  const value = useSettings().general.sendKey
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('general.sendKey.name')}
        value={value}
        options={[
          { value: 'enter', label: 'Enter' },
          {
            value: 'mod-enter',
            label: isMac ? `${formatShortcut('Mod')} Enter` : formatShortcut('Mod+Enter'),
          },
        ]}
        onChange={(v) => apply({ general: { sendKey: v } })}
      />
    </>
  )
}

export function RunningSend() {
  const { t } = useTranslation('settings')
  const value = useSettings().general.runningSend ?? DEFAULT_SETTINGS.general.runningSend
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('general.runningSend.name')}
        value={value}
        options={RUNNING_SENDS.map((mode) => ({
          value: mode,
          label: t(`general.runningSend.${mode}`),
        }))}
        onChange={(v) => apply({ general: { runningSend: v } })}
      />
    </>
  )
}

export function ConversationWidth() {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.conversationWidth
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('appearance.conversationWidth.name')}
        value={value}
        options={[
          { value: 'standard', label: t('appearance.conversationWidth.standard') },
          { value: 'wide', label: t('appearance.conversationWidth.wide') },
        ]}
        onChange={(v) => apply({ appearance: { conversationWidth: v } })}
      />
    </>
  )
}

export function CodeBlockWrap({ label }: { label: string }) {
  const checked = useSettings().appearance.codeBlockWrap
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { codeBlockWrap: v } })}
      />
    </>
  )
}

export function CodeBlockExpand({ label }: { label: string }) {
  const checked = useSettings().appearance.codeBlockExpand
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { codeBlockExpand: v } })}
      />
    </>
  )
}

export function BoardPlacement() {
  const { t } = useTranslation('settings')
  const value = useViewStore((s) => s.boardPlacement)
  return (
    <Segmented
      label={t('conversation.boardPlacement.name')}
      value={value}
      options={[
        { value: 'floating', label: t('conversation.boardPlacement.floating') },
        { value: 'side', label: t('conversation.boardPlacement.side') },
      ]}
      onChange={(v) => moveBoardPlacement(v)}
    />
  )
}

export function AutoHideFloatingBoard({ label, disabled }: { label: string; disabled?: boolean }) {
  const checked =
    useSettings().thread.autoHideFloatingBoard ?? DEFAULT_SETTINGS.thread.autoHideFloatingBoard
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        disabled={disabled}
        onChange={(v) => apply({ thread: { autoHideFloatingBoard: v } })}
      />
    </>
  )
}

export function NewSessionBoard() {
  const { t } = useTranslation('settings')
  const value = useViewStore((s) => s.newSessionBoardMode)
  return (
    <Segmented
      label={t('conversation.newSessionBoard.name')}
      value={value}
      options={[
        { value: 'off', label: t('conversation.newSessionBoard.off') },
        { value: 'wide', label: t('conversation.newSessionBoard.wide') },
        { value: 'last', label: t('conversation.newSessionBoard.last') },
      ]}
      onChange={(v) => setNewSessionBoardMode(v)}
    />
  )
}

export function QuestionLayoutChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = questionLayoutOf(useSettings().thread.questionLayout)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={QUESTION_LAYOUTS.map((layout) => ({
          value: layout,
          label: t(`conversation.questionLayout.${layout}`),
        }))}
        onChange={(v) => apply({ thread: { questionLayout: v } })}
      />
    </>
  )
}

export function GuidedQuestions({ label }: { label: string }) {
  const checked = useSettings().thread.guidedQuestions ?? DEFAULT_SETTINGS.thread.guidedQuestions
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { guidedQuestions: v } })}
      />
    </>
  )
}

export function RestorePromptOnCancel({ label }: { label: string }) {
  const checked =
    useSettings().thread.restorePromptOnCancel ?? DEFAULT_SETTINGS.thread.restorePromptOnCancel
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { restorePromptOnCancel: v } })}
      />
    </>
  )
}

export function RestoreAttachmentsOnCancel({
  label,
  disabled,
}: {
  label: string
  disabled?: boolean
}) {
  const checked =
    useSettings().thread.restoreAttachmentsOnCancel ??
    DEFAULT_SETTINGS.thread.restoreAttachmentsOnCancel
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        disabled={disabled}
        onChange={(v) => apply({ thread: { restoreAttachmentsOnCancel: v } })}
      />
    </>
  )
}
