// Settings, Conversation as data.

import { BubbleChatIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { localizeUpstreamTitlesState } from '@shared/session-title-settings'
import { DEFAULT_SETTINGS, questionLayoutOf } from '@shared/settings'
import { useHostContext } from '@renderer/lib/host-features'
import { useHostScope } from '@renderer/stores/host-scope'
import { useViewStore } from '@renderer/stores/view'
import { useIdleArchiveChoice } from './idle-archive-choice'
import { IdleArchive } from './idle-archive-row'
import type { RowDef, SectionDef } from './model'
import {
  AutoTranslateThoughts,
  SessionTitleConstraintsField,
  ThinkingTranslationModelChoice,
} from './light-model-controls'
import {
  AutoHideFloatingBoard,
  BoardPlacement,
  GuidedQuestions,
  NewSessionBoard,
  QuestionLayoutChoice,
  ReplyCardsChoice,
  RestoreAttachmentsOnCancel,
  RestorePromptOnCancel,
  TableCards,
} from './conversation-controls'
import { GeneralSwitch } from './general-controls'
import { ModelLineChoice, ModelLineSourceChoice } from './model-line-rows'
import { UsageIndicatorsChoice } from './usage-section'
import { group } from './section-group'

export function useConversationSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { useSettingsStore } = useHostScope()
  const board = group('board', t('conversation.groups.board'))
  const questionGroup = group('question', t('conversation.groups.question'))
  const composer = group('composer', t('conversation.groups.composer'))
  const display = group('display', t('conversation.groups.display'))
  const sessionTitlesGroup = group('session-titles', t('conversation.groups.sessionTitles'))
  const boardPlacement = useViewStore((s) => s.boardPlacement)
  const questionLayout = useSettingsStore((s) => questionLayoutOf(s.settings.thread.questionLayout))
  const restorePromptOnCancel = useSettingsStore(
    (s) => s.settings.thread.restorePromptOnCancel ?? DEFAULT_SETTINGS.thread.restorePromptOnCancel,
  )
  const namesSource = useSettingsStore(
    (s) => !s.settings.appearance.modelLine.hidden.includes('source'),
  )
  const sessionTitles = useSettingsStore(
    (s) => s.settings.general.sessionTitles ?? DEFAULT_SETTINGS.general.sessionTitles,
  )
  const localizeUpstreamTitles = localizeUpstreamTitlesState({ sessionTitles })
  const idleArchive = useIdleArchiveChoice()
  return {
    id: 'conversation',
    title: t('sections.conversation'),
    description: t('pages.conversation', onHost),
    icon: BubbleChatIcon,
    rows: [
      {
        id: 'board-placement',
        setting: 'conversation.board-placement',
        group: board,
        render: () => <BoardPlacement />,
      },
      ...(boardPlacement === 'floating'
        ? [
            {
              id: 'auto-hide-floating-board',
              setting: 'conversation.auto-hide-floating-board',
              group: board,
              render: () => (
                <AutoHideFloatingBoard label={t('conversation.autoHideFloatingBoard.name')} />
              ),
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'new-session-board',
        setting: 'conversation.new-session-board',
        group: board,
        render: () => <NewSessionBoard />,
      },
      {
        id: 'question-layout',
        setting: 'conversation.question-layout',
        group: questionGroup,
        render: () => <QuestionLayoutChoice label={t('conversation.questionLayout.name')} />,
      },
      ...(questionLayout === 'steps'
        ? [
            {
              id: 'guided-questions',
              setting: 'conversation.guided-questions',
              group: questionGroup,
              render: () => <GuidedQuestions label={t('conversation.guidedQuestions.name')} />,
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'restore-prompt-on-cancel',
        setting: 'conversation.restore-prompt-on-cancel',
        group: composer,
        render: () => (
          <RestorePromptOnCancel label={t('conversation.restorePromptOnCancel.name')} />
        ),
      },
      ...(restorePromptOnCancel
        ? [
            {
              id: 'restore-attachments-on-cancel',
              setting: 'conversation.restore-attachments-on-cancel',
              group: composer,
              render: () => (
                <RestoreAttachmentsOnCancel
                  label={t('conversation.restoreAttachmentsOnCancel.name')}
                />
              ),
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'indicators',
        setting: 'usage.indicators',
        group: composer,
        render: () => <UsageIndicatorsChoice />,
      },
      {
        id: 'model-line',
        setting: 'conversation.model-line',
        group: composer,
        layout: 'block',
        render: (text) => <ModelLineChoice text={text} />,
      },
      ...(namesSource
        ? [
            {
              id: 'model-line-source',
              setting: 'conversation.model-line-source',
              group: composer,
              render: () => (
                <ModelLineSourceChoice label={t('conversation.modelLineSource.name')} />
              ),
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'prompt-suggestions',
        setting: 'general.prompt-suggestions',
        group: composer,
        render: () => (
          <GeneralSwitch field="promptSuggestions" label={t('general.promptSuggestions.name')} />
        ),
      },
      {
        id: 'thinking-translation-model',
        setting: 'general.thinking-translation-model',
        group: display,
        render: () => (
          <ThinkingTranslationModelChoice label={t('general.thinkingTranslationModel.name')} />
        ),
      },
      {
        id: 'auto-translate-thoughts',
        setting: 'conversation.auto-translate-thoughts',
        group: display,
        render: () => (
          <AutoTranslateThoughts label={t('conversation.autoTranslateThoughts.name')} />
        ),
      },
      {
        id: 'reply-cards',
        setting: 'conversation.reply-cards',
        group: display,
        render: () => <ReplyCardsChoice label={t('conversation.replyCards.name')} />,
      },
      {
        id: 'table-cards',
        setting: 'conversation.table-cards',
        group: display,
        render: () => <TableCards label={t('conversation.tableCards.name')} />,
      },
      {
        id: 'session-titles',
        setting: 'general.session-titles',
        group: sessionTitlesGroup,
        render: () => (
          <GeneralSwitch field="sessionTitles" label={t('general.sessionTitles.name')} />
        ),
      },
      {
        id: 'session-title-constraints',
        setting: 'general.session-title-constraints',
        group: sessionTitlesGroup,
        layout: 'block',
        render: (text) => (
          <SessionTitleConstraintsField
            text={text}
            label={t('general.sessionTitleConstraints.name')}
          />
        ),
      },
      {
        id: 'localize-upstream-titles',
        setting: 'general.localize-upstream-titles',
        description: localizeUpstreamTitles.descriptionKey
          ? t(localizeUpstreamTitles.descriptionKey)
          : undefined,
        group: sessionTitlesGroup,
        render: () => (
          <GeneralSwitch
            field="localizeUpstreamTitles"
            label={t('general.localizeUpstreamTitles.name')}
            disabled={localizeUpstreamTitles.disabled}
          />
        ),
      },
      {
        id: 'auto-archive-finished-bot-work',
        setting: 'conversation.auto-archive-finished-bot-work',
        group: group('archive', t('conversation.groups.archive')),
        render: () => (
          <GeneralSwitch
            field="autoArchiveFinishedBotWork"
            label={t('conversation.autoArchiveFinishedBotWork.name')}
          />
        ),
      },
      {
        id: 'auto-archive-finished-sessions',
        setting: 'conversation.auto-archive-finished-sessions',
        group: group('archive', t('conversation.groups.archive')),
        render: () => (
          <GeneralSwitch
            field="autoArchiveFinishedSessions"
            label={t('conversation.autoArchiveFinishedSessions.name')}
          />
        ),
      },
      {
        id: 'archive-inactive',
        setting: 'conversation.archive-inactive',
        description: idleArchive.waiting
          ? t('conversation.archiveInactive.waiting', { days: idleArchive.days })
          : undefined,
        group: group('archive', t('conversation.groups.archive')),
        render: () => <IdleArchive />,
      },
    ],
  }
}
