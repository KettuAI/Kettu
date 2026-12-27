// How a model reads in one line, as the settings catalog lists its rows.

import { MODEL_LINE_SOURCES, type ModelLineSource } from './model-line'
import type { CatalogEntry } from './settings-catalog'

export const modelLineEntries = {
  'conversation.model-line': {
    section: 'conversation',
    row: 'model-line',
    group: 'conversation.groups.composer',
    name: 'conversation.modelLine.name',
    description: 'conversation.modelLine.description',
    keywords: 'conversation.modelLine.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'conversation.model-line-source': {
    section: 'conversation',
    row: 'model-line-source',
    group: 'conversation.groups.composer',
    name: 'conversation.modelLineSource.name',
    description: 'conversation.modelLineSource.description',
    keywords: 'conversation.modelLineSource.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'choice',
    options: MODEL_LINE_SOURCES.map((value) => ({
      value,
      label: { key: `conversation.modelLineSource.${value}` },
    })),
    get: (file) => file.appearance.modelLine.source,
    patch: (value, file) => ({
      appearance: { modelLine: { ...file.appearance.modelLine, source: value as ModelLineSource } },
    }),
  },
} satisfies Record<string, CatalogEntry>
