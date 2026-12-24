import type { ComponentData } from '../catalog'
import type { THREAD_COMPONENTS } from '../catalog/thread'

const AT = Date.UTC(2026, 0, 5, 9, 30)

export const THREAD_SAMPLES: {
  [Id in keyof typeof THREAD_COMPONENTS]: ComponentData<Id>
} = {
  'thread.user': { words: true, card: false, at: AT, canEdit: true, copied: false },
  'thread.reply': { agent: 'claude-code', agentName: 'Claude Code', writing: false, at: AT },
  'thread.footer': {
    shown: true,
    at: AT,
    took: '42s',
    cost: '$0.18',
    copied: false,
    canFork: true,
    forking: false,
  },
  'thread.working': {
    phase: 'thinking',
    label: 'Thinking',
    waiting: false,
    since: 42,
    tokens: 1840,
    thinkingTokens: 620,
  },
  'thread.latest': { mark: 'idle', label: 'Jump to the latest' },
  'thread.tool': {
    kind: 'read',
    name: 'Read',
    target: 'src/clock.ts',
    status: 'success',
    seconds: 1.2,
    rail: true,
    more: true,
    open: false,
  },
  'thread.thought': {
    label: 'Thought',
    title: 'Where the clock starts',
    thinking: false,
    seconds: 6,
    rail: true,
    more: true,
    open: false,
  },
  'thread.subagent': {
    state: 'done',
    said: 'Done',
    name: 'Find the slow test',
    about: 'Look for the test that takes longest',
    model: 'Haiku',
    effort: 'High',
    tools: 7,
    seconds: 72,
    meta: 'Haiku High · 7 tools · 1m 12s',
  },
  'thread.changes': {
    files: 3,
    label: '3 files changed',
    added: 42,
    removed: 7,
    open: true,
    undone: false,
    undo: 'Undo',
    review: 'Review',
    commit: 'Commit',
  },
  'thread.compaction': {
    state: 'completed',
    label: 'Conversation compacted',
    more: true,
    open: false,
    heading: 'Summary',
  },
  'thread.code': {
    language: 'ts',
    file: { folder: 'src/', name: 'clock.ts' },
    lines: 24,
    wrap: false,
    copied: false,
  },
  'thread.empty': { line: 'Good morning', period: 'morning', moment: 'morning' },
}
