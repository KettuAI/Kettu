// Settings catalog entry for the opt-in consecutive tool-call loop hard abort cap.

import { TOOL_LOOP_ABORT_CAPS, type ToolLoopAbortCap } from './tool-loop-guard'
import type { CatalogEntry } from './settings-catalog'

export const guardrailEntries = {
  'general.tool-loop-abort-cap': {
    section: 'agents',
    row: 'tool-loop-abort-cap',
    group: 'agents.groups.default',
    name: 'general.toolLoopAbortCap.name',
    description: 'general.toolLoopAbortCap.description',
    keywords: 'general.toolLoopAbortCap.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.toolLoopAbortCap',
    kind: 'choice',
    options: [
      { value: null, label: { key: 'general.toolLoopAbortCap.off' } },
      ...TOOL_LOOP_ABORT_CAPS.map((count) => ({
        value: count,
        label: { key: 'general.toolLoopAbortCap.option', params: { count: String(count) } },
      })),
    ],
    get: (file) => file.general.toolLoopAbortCap ?? null,
    patch: (value) => ({
      general: { toolLoopAbortCap: value as ToolLoopAbortCap | null },
    }),
  },
} satisfies Record<string, CatalogEntry>
