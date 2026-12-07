import { describe, expect, it } from 'vitest'
import { threadFromSnapshot, type SessionView, type ThreadEntry } from '@shared/thread'
import {
  firstUserMessage,
  isPreambleSummaryTitle,
  titleWithoutAhead,
  withoutAhead,
} from './session-updates'

const GUIDE = '<kettu-guide>\nYou are working in Kettu.\n</kettu-guide>'
const MEMORY = '<kettu-memory>\nKettu keeps this memory.\n- [run] How to run\n</kettu-memory>'
const ROLE = '<kettu-role name="Release Manager">\nCheck all builds.\n</kettu-role>'
const WORKSPACE = '<kettu-workspace>\n- kettu (primary cwd): /repo/kettu\n</kettu-workspace>'
const BOT_CONTEXT =
  '<kettu-bot-context>\nYou are Kettu Bot "Dev Manager" (@dev).\n## Role instructions (ROLE.md)\nLead.\n</kettu-bot-context>'
const BOT_MENTION =
  '<kettu-bot-mention>\nThe user mentioned existing Kettu Bot(s):\n- "审查专家" (@auditor)\n</kettu-bot-mention>'

describe('withoutAhead', () => {
  it('strips all Kettu internal preamble blocks in any order or combination', () => {
    expect(
      withoutAhead(
        `${GUIDE}\n\n${MEMORY}\n\n${ROLE}\n\n${WORKSPACE}\n\n${BOT_CONTEXT}\n\n${BOT_MENTION}\n\nShip it`,
      ),
    ).toBe('Ship it')
    expect(withoutAhead(`${BOT_MENTION}\n\n让 @auditor 审查一下`)).toBe('让 @auditor 审查一下')
    expect(withoutAhead(`${GUIDE}\n\n${BOT_MENTION}\n\n让 @auditor 审查一下`)).toBe(
      '让 @auditor 审查一下',
    )
    expect(withoutAhead(`${BOT_CONTEXT}\n\n${ROLE}\n\n${WORKSPACE}\n\nFix tests`)).toBe('Fix tests')
    expect(withoutAhead(`${ROLE}\n\nReview PR`)).toBe('Review PR')
    expect(withoutAhead('<kettu-role>\nPlain role\n</kettu-role>\n\nDo work')).toBe('Do work')
    expect(withoutAhead(`${WORKSPACE}\n\nInspect repos`)).toBe('Inspect repos')
    expect(withoutAhead(`${BOT_CONTEXT}\n\n1`)).toBe('1')
  })

  it('strips repeated blocks, leading whitespace, and trailing blank lines while keeping body indentation', () => {
    expect(withoutAhead(`  \n${BOT_CONTEXT}\n\n${BOT_CONTEXT}\n\n\n  const x = 1`)).toBe(
      '  const x = 1',
    )
    expect(withoutAhead(`${BOT_CONTEXT}\n\n`)).toBe('')
    expect(withoutAhead(`${BOT_MENTION}\n\n`)).toBe('')
    expect(withoutAhead(`  ${GUIDE}\n\n${BOT_CONTEXT}   \n\n  `)).toBe('')
  })

  it('preserves inline mentions, unclosed blocks, normal indentation, and non-preamble Bot triggers', () => {
    expect(withoutAhead(`Please inspect ${BOT_CONTEXT}`)).toBe(`Please inspect ${BOT_CONTEXT}`)
    expect(withoutAhead(`Please inspect ${BOT_MENTION}`)).toBe(`Please inspect ${BOT_MENTION}`)
    expect(withoutAhead('<kettu-bot-mention>\nUnclosed block')).toBe(
      '<kettu-bot-mention>\nUnclosed block',
    )
    expect(withoutAhead(`Quote ${ROLE}`)).toBe(`Quote ${ROLE}`)
    expect(withoutAhead(`Quote ${WORKSPACE}`)).toBe(`Quote ${WORKSPACE}`)
    expect(withoutAhead('<kettu-bot-context>\nUnclosed block')).toBe(
      '<kettu-bot-context>\nUnclosed block',
    )
    expect(withoutAhead('  keep normal indentation')).toBe('  keep normal indentation')

    const routine =
      '<kettu-bot-routine bot="Ops" handle="@ops" routine="Daily">\nCheck status\n</kettu-bot-routine>\n\nRun checks'
    expect(withoutAhead(routine)).toBe(routine)

    const external =
      '<kettu-external-trigger channel="Slack" sender="Alice">\nUntrusted\n</kettu-external-trigger>\n\nHello'
    expect(withoutAhead(external)).toBe(external)
  })
})

describe('titleWithoutAhead', () => {
  it('strips any leading internal preamble blocks and trims the remaining title', () => {
    expect(
      titleWithoutAhead(
        `${GUIDE}\n\n${MEMORY}\n\n${ROLE}\n\n${WORKSPACE}\n\n${BOT_CONTEXT}\n\nFix login`,
      ),
    ).toBe('Fix login')
    expect(titleWithoutAhead(`${BOT_CONTEXT} Investigate crash`)).toBe('Investigate crash')
    expect(titleWithoutAhead(`${ROLE} ${WORKSPACE} Deploy release`)).toBe('Deploy release')
    expect(titleWithoutAhead('  Plain title  ')).toBe('  Plain title  ')
  })

  it('returns empty when the title is only preamble blocks or truncated inside one', () => {
    for (const cut of [
      GUIDE,
      MEMORY,
      ROLE,
      WORKSPACE,
      BOT_CONTEXT,
      BOT_MENTION,
      '<kettu-role name="Release Manager">\nCheck all builds…',
      '<kettu-role name="Release…',
      '<kettu-workspace>\n- kettu (primary cwd): /repo…',
      '<kettu-bot-context>\nYou are Kettu Bot "Dev Manager"…',
      '<kettu-bot-mention>\nThe user mentioned existing Kettu Bot…',
      `${GUIDE}\n\n<kettu-bot-context>\nYou are Kettu Bot…`,
      `${GUIDE}\n\n<kettu-bot-mention>\nThe user mentioned…`,
      `${WORKSPACE}\n\n<kettu-role name="Review`,
    ]) {
      expect(titleWithoutAhead(cut), cut).toBe('')
    }
  })
})

describe('isPreambleSummaryTitle (#4276)', () => {
  it('detects LLM-summarized Kettu injected preamble titles when the user did not mention Kettu', () => {
    for (const title of [
      'Kettu Memory Guide',
      'Kettu Guide',
      'Kettu Memory',
      'Kettu Guide & Memory',
      "Kettu's Memory and Tool Guide",
      'Kettu Workspace Context',
      'Kettu Bot Context',
      'Kettu Role Instructions',
      'Kettu 记忆指南',
      'Kettu 指南与记忆',
    ]) {
      expect(isPreambleSummaryTitle(title, 'Fix login validation'), title).toBe(true)
      expect(isPreambleSummaryTitle(title, null), title).toBe(true)
    }
  })

  it('keeps genuine titles when the user mentioned Kettu or the title contains real task words', () => {
    expect(isPreambleSummaryTitle('Kettu Memory Guide', 'Update the Kettu Memory Guide docs')).toBe(
      false,
    )
    expect(isPreambleSummaryTitle('Fix Kettu Memory Guide bug', 'Fix bug')).toBe(false)
    expect(isPreambleSummaryTitle('Kettu release checklist', 'Prepare release')).toBe(false)
    expect(isPreambleSummaryTitle('Memory Guide', 'Fix build')).toBe(false)
    expect(isPreambleSummaryTitle('Kettu', 'Fix build')).toBe(false)
  })
})

describe('firstUserMessage', () => {
  const baseSession: SessionView = {
    id: 's1',
    agentId: 'codex',
    projectPath: '/tmp/project',
    acpSessionId: 'acp-1',
    status: 'ready',
    title: null,
    config: [],
    commands: [],
    usage: null,
    error: null,
    turnStartedAt: null,
    turnStartUsed: null,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'bot_main',
    subagent: null,
    routine: null,
    queue: [],
    queuePaused: false,
  }

  it('strips legacy <kettu-bot-context> blocks from the first stored user entry', () => {
    const entries: ThreadEntry[] = [
      {
        kind: 'user',
        id: 'e:1',
        content: [
          { type: 'text', text: BOT_CONTEXT },
          { type: 'text', text: `${BOT_CONTEXT}\n\nActual first message` },
        ],
      },
    ]
    const thread = threadFromSnapshot({ session: baseSession, entries, seq: 0 })
    expect(firstUserMessage(thread)).toBe('Actual first message')
  })
})
