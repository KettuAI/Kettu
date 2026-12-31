// Question card layout and auto-advance choices, as the settings catalog lists them.

import { QUESTION_LAYOUTS, questionLayoutOf, type QuestionLayout } from './settings'
import type { CatalogEntry } from './settings-catalog'

export const questionSettingEntries = {
  'conversation.question-layout': {
    section: 'conversation',
    row: 'question-layout',
    group: 'conversation.groups.question',
    name: 'conversation.questionLayout.name',
    description: 'conversation.questionLayout.description',
    keywords: 'conversation.questionLayout.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'choice',
    options: QUESTION_LAYOUTS.map((value) => ({
      value,
      label: { key: `conversation.questionLayout.${value}` },
    })),
    get: (file) => questionLayoutOf(file.thread.questionLayout),
    patch: (value) => ({ thread: { questionLayout: value as QuestionLayout } }),
  },
  'conversation.guided-questions': {
    section: 'conversation',
    row: 'guided-questions',
    group: 'conversation.groups.question',
    name: 'conversation.guidedQuestions.name',
    description: 'conversation.guidedQuestions.description',
    keywords: 'conversation.guidedQuestions.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'switch',
    get: (file) => file.thread.guidedQuestions,
    patch: (value) => ({ thread: { guidedQuestions: value as boolean } }),
  },
} satisfies Record<string, CatalogEntry>
