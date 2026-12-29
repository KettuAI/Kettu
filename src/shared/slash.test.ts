import { describe, expect, it, vi } from 'vitest'
import type { KettuCommand } from './agent-host'
import {
  parseCommandInvocation,
  qualifiedCommandName,
  type CommandOrigin,
  type SlashCommand,
} from './thread'
import {
  activeSideChatCommands,
  applySlashChoice,
  botDraftSlashCommands,
  isMultiAgentSlashCommand,
  keepsCompletedSlash,
  leadingCommands,
  leadingNames,
  mergeCommands,
  nextSlashPopoverState,
  orderSlashMatches,
  parseSideChatCommand,
  runRunningQueueAction,
  SIDE_CHAT_ALIAS,
  SIDE_CHAT_COMMAND,
  slashAt,
  slashKeys,
  slashMatchName,
  slashPopoverAt,
  SlashPopoverTracker,
  type RunningQueueAction,
  type SlashPopoverTrackerState,
} from './slash'

const COMPACT: SlashCommand = { name: 'compact', description: 'Compact context' }
const CS_SKILL: SlashCommand = {
  name: 'cs',
  description: 'Run code stability skill',
  kind: 'skill',
}
const CS_PLAN_SKILL: SlashCommand = {
  name: 'cs-plan',
  description: 'Plan code stability task',
  kind: 'skill',
}
const REVIEW_SKILL: SlashCommand = {
  name: 'code-review',
  description: 'Review changes',
  kind: 'skill',
}

const COMMANDS: readonly SlashCommand[] = [COMPACT, CS_SKILL, CS_PLAN_SKILL, REVIEW_SKILL]

describe('slashPopoverAt and active-typing slash completion (#6165)', () => {
  it('keeps the popover open while typing an exact skill or leading command before existing whitespace', () => {
    const existing = ' review codestable/issues/320.md'
    const tracker = new SlashPopoverTracker('draft-1', existing, 0)

    // Typing `/`, `c`, `s` at index 0 right before existing leading whitespace.
    expect(tracker.sync('draft-1', `/${existing}`, 1, COMMANDS, null)).toEqual({
      start: 0,
      query: '',
    })
    expect(tracker.sync('draft-1', `/c${existing}`, 2, COMMANDS, null)).toEqual({
      start: 0,
      query: 'c',
    })
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })
    // Idempotent repeated reads (e.g. React re-renders or command refreshes) stay open.
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })

    // Same for a leading exclusive command typed right before existing whitespace.
    const cmdTracker = new SlashPopoverTracker('draft-cmd', existing, 0)
    expect(cmdTracker.sync('draft-cmd', `/compac${existing}`, 7, COMMANDS, null)).toEqual({
      start: 0,
      query: 'compac',
    })
    expect(cmdTracker.sync('draft-cmd', `/compact${existing}`, 8, COMMANDS, null)).toEqual({
      start: 0,
      query: 'compact',
    })

    // Mid-sentence skill typed right before existing whitespace also stays open while typing.
    const midTracker = new SlashPopoverTracker('draft-mid', 'please  review', 7)
    expect(midTracker.sync('draft-mid', 'please /c review', 9, COMMANDS, null)).toEqual({
      start: 7,
      query: 'c',
    })
    expect(midTracker.sync('draft-mid', 'please /cs review', 10, COMMANDS, null)).toEqual({
      start: 7,
      query: 'cs',
    })
    // Moving past and back onto the mid-sentence skill stays closed.
    expect(midTracker.sync('draft-mid', 'please /cs review', 11, COMMANDS, null)).toBeNull()
    expect(midTracker.sync('draft-mid', 'please /cs review', 10, COMMANDS, null)).toBeNull()
  })

  it('opens when /cs is inserted in one step (paste or IME commit) before existing whitespace', () => {
    const prev: SlashPopoverTrackerState = {
      text: ' review doc.md',
      caret: 0,
      activeStart: null,
    }
    const next = nextSlashPopoverState(prev, '/cs review doc.md', 3, COMMANDS, null)
    expect(next.slash).toEqual({ start: 0, query: 'cs' })
    expect(next.state.activeStart).toBe(0)
  })

  it('keeps the popover open when backspacing from a longer prefix onto an exact skill before whitespace', () => {
    const tracker = new SlashPopoverTracker('draft-1', '/cs-plan review doc.md', 8)
    // Editing from /cs-plan -> /cs- -> /cs keeps the popover active.
    expect(tracker.sync('draft-1', '/cs- review doc.md', 4, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs-',
    })
    expect(tracker.sync('draft-1', '/cs review doc.md', 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })
  })

  it('closes once the user moves past the trailing space and does not reopen when moving back', () => {
    const existing = ' review doc.md'
    const tracker = new SlashPopoverTracker('draft-1', existing, 0)

    expect(tracker.sync('draft-1', `/c${existing}`, 2, COMMANDS, null)).toEqual({
      start: 0,
      query: 'c',
    })
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })

    // Moving past the existing space (or typing a space) closes the popover.
    expect(tracker.sync('draft-1', `/cs${existing}`, 4, COMMANDS, null)).toBeNull()

    // Moving the cursor back onto the trailing edge of `/cs| ` must not reopen it.
    expect(tracker.sync('draft-1', `/cs${existing}`, 3, COMMANDS, null)).toBeNull()
  })

  it('does not reopen when moving the cursor onto an already-committed command or skill edge', () => {
    // Direct static checks preserve historical behavior when not actively typing.
    expect(slashPopoverAt('/code-review ', 12, COMMANDS, null)).toBeNull()
    expect(slashPopoverAt('/compact ', 8, COMMANDS, null)).toBeNull()
    expect(slashPopoverAt('/cs review doc.md', 3, COMMANDS, null)).toBeNull()
    expect(slashPopoverAt('/cs review doc.md', 3, COMMANDS, null, true)).toEqual({
      start: 0,
      query: 'cs',
    })

    // Caret-only move from the end of existing text onto `/code-review| fix`.
    const tracker = new SlashPopoverTracker('draft-1', '/code-review fix this', 21)
    expect(tracker.sync('draft-1', '/code-review fix this', 12, COMMANDS, null)).toBeNull()

    // Deleting an extra trailing space after an already-committed token does not reopen either.
    const spaceTracker = new SlashPopoverTracker('draft-2', '/cs  review', 4)
    expect(spaceTracker.sync('draft-2', '/cs review', 3, COMMANDS, null)).toBeNull()

    // Switching drafts onto an existing committed `/cs review` at caret 3 stays closed.
    expect(tracker.sync('draft-other', '/cs review', 3, COMMANDS, null)).toBeNull()
  })

  it('still suppresses a chosen slash token and still opens when editing in the middle or at end of text', () => {
    const completed = { start: 0, name: REVIEW_SKILL.name }
    expect(slashPopoverAt('/code-review ', 13, COMMANDS, completed)).toBeNull()
    expect(slashPopoverAt('/code-review ', 12, COMMANDS, completed, true)).toBeNull()
    expect(slashPopoverAt('/code-review', 12, COMMANDS, completed, true)).toBeNull()
    expect(keepsCompletedSlash('/code-review ', completed, slashAt('/code-review ', 13))).toBe(true)
    expect(keepsCompletedSlash('/code-review', completed, slashAt('/code-review', 12))).toBe(true)

    // Typing a second slash clears completed suppression for the first token.
    const secondText = '/code-review /cs'
    expect(keepsCompletedSlash(secondText, completed, slashAt(secondText, secondText.length))).toBe(
      false,
    )
    expect(slashPopoverAt(secondText, secondText.length, COMMANDS, completed)).toEqual({
      start: 13,
      query: 'cs',
    })

    // Caret at end of text (no trailing space) or in the middle of a slash word opens cleanly.
    expect(slashPopoverAt('/code-review', 12, COMMANDS, null)).toEqual({
      start: 0,
      query: 'code-review',
    })
    expect(slashPopoverAt('/code-review ', 5, COMMANDS, null)).toEqual({
      start: 0,
      query: 'code-review',
    })

    // Resetting after picking from the popover closes immediately even if caret lands at edge.
    const tracker = new SlashPopoverTracker('draft-1', ' review', 0)
    expect(tracker.sync('draft-1', '/cs review', 3, COMMANDS, null)).toEqual({
      start: 0,
      query: 'cs',
    })
    tracker.reset('draft-1', '/cs review', 4)
    expect(tracker.sync('draft-1', '/cs review', 3, COMMANDS, { start: 0, name: 'cs' })).toBeNull()
    expect(tracker.sync('draft-1', '/cs review', 3, COMMANDS, null)).toBeNull()
  })
})

describe('mergeCommands and command invocation disambiguation (#7487)', () => {
  const alphaOrigin: CommandOrigin = {
    kind: 'plugin',
    id: 'p111111111111',
    name: 'kit',
    title: 'Alpha',
  }
  const betaOrigin: CommandOrigin = {
    kind: 'plugin',
    id: 'p222222222222',
    name: 'kit',
    title: 'Beta',
  }
  const otherOrigin: CommandOrigin = {
    kind: 'plugin',
    id: 'p333333333333',
    name: 'other',
    title: 'Other',
  }

  it('parses bare, qualified, disambiguated, and malformed slash invocations safely', () => {
    expect(parseCommandInvocation('review')).toEqual({
      qualifier: null,
      name: 'review',
      pluginId: null,
    })
    expect(parseCommandInvocation('kit:review')).toEqual({
      qualifier: 'kit',
      name: 'review',
      pluginId: null,
    })
    expect(parseCommandInvocation('kit:review#p222222222222')).toEqual({
      qualifier: 'kit',
      name: 'review',
      pluginId: 'p222222222222',
    })
    expect(parseCommandInvocation('kit:review#')).toEqual({
      qualifier: 'kit',
      name: 'review#',
      pluginId: null,
    })
    expect(parseCommandInvocation('kit:#p222222222222')).toEqual({
      qualifier: 'kit',
      name: '#p222222222222',
      pluginId: null,
    })
    expect(parseCommandInvocation(':review')).toEqual({
      qualifier: null,
      name: ':review',
      pluginId: null,
    })
    expect(qualifiedCommandName('review', alphaOrigin, false)).toBe('kit:review')
    expect(qualifiedCommandName('review', alphaOrigin, true)).toBe('kit:review#p111111111111')
    expect(qualifiedCommandName('review', { kind: 'user' }, true)).toBe('user:review')
  })

  it('only appends #pluginId when multiple commands share qualifier:name or collide with agent/builtin', () => {
    const kettu: KettuCommand[] = [
      { name: 'review', description: 'Alpha', origin: alphaOrigin },
      { name: 'review', description: 'Beta', origin: betaOrigin },
      { name: 'review', description: 'Other', origin: otherOrigin },
      { name: 'deploy', description: 'Unique deploy', origin: alphaOrigin },
    ]
    const merged = mergeCommands({ builtin: [], kettu, agent: [] })
    expect(merged.map((c) => c.name)).toEqual([
      'kit:review#p111111111111',
      'kit:review#p222222222222',
      'other:review',
      'deploy',
    ])
    expect(new Set(slashKeys(merged).values()).size).toBe(merged.length)

    // When an agent already owns both `review` and `kit:review`, a single plugin `kit` still
    // disambiguates so it is not shadowed by the agent's `kit:review`.
    const agentShadowed = mergeCommands({
      builtin: [],
      kettu: [{ name: 'review', description: 'Alpha', origin: alphaOrigin }],
      agent: [
        { name: 'review', description: 'Agent review' },
        { name: 'kit:review', description: 'Agent namespaced review' },
      ],
    })
    expect(agentShadowed.map((c) => c.name)).toEqual([
      'kit:review#p111111111111',
      'review',
      'kit:review',
    ])
  })

  it('replaces a previously chosen disambiguated command cleanly when switching plugins via applySlashChoice', () => {
    const kettu: KettuCommand[] = [
      { name: 'review', description: 'Alpha', origin: alphaOrigin },
      { name: 'review', description: 'Beta', origin: betaOrigin },
    ]
    const merged = mergeCommands({ builtin: [], kettu, agent: [] })
    const [alpha, beta] = merged
    const pickedAlpha = applySlashChoice('/rev', { start: 0, query: 'rev' }, alpha!, merged)
    expect(pickedAlpha.text).toBe('/kit:review#p111111111111 ')

    const withMidSlash = `${pickedAlpha.text}check /rev`
    const switchedToBeta = applySlashChoice(
      withMidSlash,
      { start: withMidSlash.indexOf('/rev'), query: 'rev' },
      beta!,
      merged,
    )
    expect(switchedToBeta.text).toBe('/kit:review#p222222222222 check ')
  })

  it('merges agent skills and Kettu commands for blank Bot draft chats while omitting /btw (#7486)', () => {
    const merged = botDraftSlashCommands({
      kettu: [
        { name: 'btw', description: 'User btw', origin: { kind: 'user' } },
        { name: 'deploy', description: 'Deploy flow', origin: alphaOrigin },
      ],
      agent: [
        { name: 'btw', description: 'Side question' },
        { name: 'compact', description: 'Compact context' },
        { name: 'my-skill', description: 'Agent skill', kind: 'skill' },
        {
          name: 'kettu-skill',
          description: 'Kettu tool skill',
          kind: 'skill',
          source: { kind: 'kettu' },
        },
      ],
    })
    expect(merged.map((c) => c.name)).toEqual(['deploy', 'compact', 'my-skill', 'kettu-skill'])
    expect(merged.filter((c) => c.kind === 'skill').map((c) => c.name)).toEqual([
      'my-skill',
      'kettu-skill',
    ])

    // Even when a host has no Kettu user/plugin commands, blank Bot chats still expose skills.
    const skillsOnly = botDraftSlashCommands({
      kettu: [],
      agent: [
        { name: '$codex-skill', description: 'Codex skill', kind: 'skill' },
        { name: 'btw', description: 'Side question' },
      ],
    })
    expect(skillsOnly).toEqual([
      { name: '$codex-skill', description: 'Codex skill', kind: 'skill' },
    ])
  })
})

describe('commands that stack at the start of a message', () => {
  const stack = (name: string): SlashCommand => ({ name, description: name, stackable: true })
  const PLAN = stack('plan')
  const GRILL = stack('grill-me')
  const LEARN = stack('learn')
  const USAGE: SlashCommand = { name: 'usage', description: 'Usage' }
  const AGY = [PLAN, GRILL, LEARN, COMPACT, USAGE, REVIEW_SKILL]
  const NAMES = ['plan', 'grill-me', 'learn', 'compact', 'usage']
  const STACKABLE = ['plan', 'grill-me', 'learn']

  /** `text` with the word at `|` replaced by the choice, and `|` where the caret goes. */
  const pick = (text: string, chosen: SlashCommand, commands: readonly SlashCommand[] = AGY) => {
    const caret = text.indexOf('|')
    const typed = text.replace('|', '')
    const next = applySlashChoice(typed, slashAt(typed, caret)!, chosen, commands)
    expect(next.text.startsWith(`/${chosen.name}`, next.start)).toBe(true)
    return `${next.text.slice(0, next.caret)}|${next.text.slice(next.caret)}`
  }
  const leading = (text: string, stackable: readonly string[] = STACKABLE) =>
    leadingCommands(text, NAMES, stackable).map((command) => {
      expect(text.slice(command.from, command.to)).toBe(`/${command.name}`)
      return command.name
    })

  it('reads the leading commands of a typed or pasted text in order', () => {
    expect(leading('/plan /grill-me add a cache')).toEqual(['plan', 'grill-me'])
    expect(leading('/grill-me  /plan')).toEqual(['grill-me', 'plan'])
    expect(leading('/plan /plan x')).toEqual(['plan', 'plan'])
    expect(leading('/plan\n/grill-me x')).toEqual(['plan'])
    expect(leading('/plan first /grill-me x')).toEqual(['plan'])
    expect(leading('/plan /compact x')).toEqual(['plan'])
    expect(leading('/compact /plan x')).toEqual(['compact'])
    expect(leading('/plan /grill-meow x')).toEqual(['plan'])
    expect(leading('/plan /grill-me x', [])).toEqual(['plan'])
    expect(leading('add /plan x')).toEqual([])
  })

  it('adds a chosen command after those already there and keeps the task', () => {
    expect(pick('/pl|', PLAN)).toBe('/plan |')
    expect(pick('/plan /gri|', GRILL)).toBe('/plan /grill-me |')
    expect(pick('/plan /gri| add a cache', GRILL)).toBe('/plan /grill-me |add a cache')
    expect(pick('/gri| /plan add a cache', GRILL)).toBe('/grill-me |/plan add a cache')
    expect(pick('/plan add a cache /gri|', GRILL)).toBe('/plan /grill-me add a cache |')
    expect(pick('/plan /grill-me add /le| tests', LEARN)).toBe('/plan /grill-me /learn add |tests')
    expect(pick('/plan\n/gri|', GRILL)).toBe('/plan /grill-me\n|')
    expect(pick('add a cache /pl|', PLAN)).toBe('/plan add a cache |')
    expect(pick('/plan /code-review /gri|', GRILL)).toBe('/plan /grill-me /code-review |')
  })

  it('adds a command that is already there only once', () => {
    expect(pick('/plan /pl|', PLAN)).toBe('/plan |')
    expect(pick('/plan /grill-me /pl|', PLAN)).toBe('/plan /grill-me |')
    expect(pick('/plan add a cache /pl|', PLAN)).toBe('/plan add a cache |')
    expect(pick('/pla|n /grill-me x', PLAN)).toBe('/plan |/grill-me x')
  })

  it('keeps a command that does not stack alone, whichever is chosen first', () => {
    expect(pick('/compact /pl|', PLAN)).toBe('/plan |')
    expect(pick('/pl| /compact keep the API', PLAN)).toBe('/plan |keep the API')
    expect(pick('/plan /grill-me keep the API /comp|', COMPACT)).toBe('/compact keep the API |')
    expect(pick('/comp| /plan /grill-me keep the API', COMPACT)).toBe('/compact |keep the API')
    expect(pick('/plan /us| /grill-me', USAGE)).toBe('/usage |')
  })

  it('replaces only the first command for an agent that stacks none', () => {
    const plain = AGY.map((command): SlashCommand => ({
      name: command.name,
      description: command.description,
    }))
    expect(pick('/plan /gri|', plain[1]!, plain)).toBe('/grill-me |')
    expect(pick('/plan /grill-me x /us|', plain[4]!, plain)).toBe('/usage /grill-me x |')
  })

  it('does not reopen the list on a stacked command the caret moves back to', () => {
    const text = '/plan /grill-me x'
    expect(slashPopoverAt(text, '/plan /grill-me'.length, AGY)).toBeNull()
    expect(slashPopoverAt('/plan x /grill-me y', '/plan x /grill-me'.length, AGY)).not.toBeNull()
  })
})

describe('commands whose name holds a space', () => {
  const BOARD: SlashCommand = { name: 'swarm board', description: 'Open the board' }
  const SWARM: SlashCommand = { name: 'swarm', description: 'Start a swarm' }
  const BTW: SlashCommand = { name: 'btw', description: 'Side question' }
  const ALONE = [BOARD, BTW, REVIEW_SKILL]
  const BOTH = [BOARD, BTW, SWARM, REVIEW_SKILL]
  const pick = (text: string, chosen: SlashCommand, commands: readonly SlashCommand[]) => {
    const caret = text.indexOf('|')
    const typed = text.replace('|', '')
    return applySlashChoice(typed, slashAt(typed, caret)!, chosen, commands).text
  }

  it('reads the longest name the text starts with', () => {
    for (const names of [
      ['swarm', 'swarm board'],
      ['swarm board', 'swarm'],
    ]) {
      const read = (text: string) => leadingCommands(text, names).map((command) => command.name)
      expect(read('/swarm board')).toEqual(['swarm board'])
      expect(read('/swarm board x')).toEqual(['swarm board'])
      expect(read('/swarm boards')).toEqual(['swarm'])
      expect(read('/swarm fix it')).toEqual(['swarm'])
      expect(read('/swarms')).toEqual([])
    }
  })

  it('replaces the whole command with the one chosen next (#9510)', () => {
    for (const commands of [ALONE, BOTH]) {
      expect(pick('/swarm board /bt|', BTW, commands)).toBe('/btw ')
      expect(pick('/swarm board why /bt|', BTW, commands)).toBe('/btw why ')
      expect(pick('/swarm| board', BTW, commands)).toBe('/btw ')
      expect(pick('/swa|rm board why', BTW, commands)).toBe('/btw why')
      expect(pick('/swarm| board', BOARD, commands)).toBe('/swarm board ')
      expect(pick('/swarm| board why', REVIEW_SKILL, commands)).toBe('/code-review why')
    }
    expect(pick('/swarm| board', SWARM, BOTH)).toBe('/swarm ')
    expect(pick('/swarm| the board', BTW, BOTH)).toBe('/btw the board')
  })

  it('keeps each group of the list together, the best match first (#9511)', () => {
    const list = [BOARD, BTW, SWARM, { name: 'debug', description: 'Debug' }]
    const shown = (query: string) =>
      orderSlashMatches(list, query).map((command) => [
        command.name,
        isMultiAgentSlashCommand(command),
      ])
    expect(shown('b')).toEqual([
      ['btw', false],
      ['debug', false],
      ['swarm board', true],
    ])
    expect(shown('sw')).toEqual([
      ['swarm board', true],
      ['swarm', true],
    ])
    expect(shown('').map(([name]) => name)).toEqual(['swarm board', 'swarm', 'btw', 'debug'])
    expect(shown('none')).toEqual([])
  })
})

describe('side-chat command aliases (/btw and /side) and running-turn interception', () => {
  const BUILTIN_SIDE: SlashCommand = {
    name: SIDE_CHAT_COMMAND,
    aliases: [SIDE_CHAT_ALIAS],
    description: 'Ask in a side chat',
    source: { kind: 'kettu' },
  }
  const PLUGIN_ORIGIN: CommandOrigin = {
    kind: 'plugin',
    id: 'p111111111111',
    name: 'kit',
    title: 'Kit',
  }

  it('parses /btw and /side with empty, single-line, and multiline questions while ignoring longer names', () => {
    expect(parseSideChatCommand('/btw')).toEqual({ command: 'btw', question: '' })
    expect(parseSideChatCommand('/side')).toEqual({ command: 'side', question: '' })
    expect(parseSideChatCommand('  /side   ')).toEqual({ command: 'side', question: '' })
    expect(parseSideChatCommand('/btw why did this fail?')).toEqual({
      command: 'btw',
      question: 'why did this fail?',
    })
    expect(parseSideChatCommand('/side quick check')).toEqual({
      command: 'side',
      question: 'quick check',
    })
    expect(parseSideChatCommand('/side\nfirst line\nsecond line')).toEqual({
      command: 'side',
      question: 'first line\nsecond line',
    })
    expect(parseSideChatCommand('  /btw line 1\n\nline 2  ')).toEqual({
      command: 'btw',
      question: 'line 1\n\nline 2',
    })

    // Longer words sharing a prefix are never side-chat commands.
    expect(parseSideChatCommand('/sidebar')).toBeNull()
    expect(parseSideChatCommand('/sidebar open')).toBeNull()
    expect(parseSideChatCommand('/side-by-side')).toBeNull()
    expect(parseSideChatCommand('/side-by-side diff')).toBeNull()
    expect(parseSideChatCommand('/btw2 check')).toBeNull()
    expect(parseSideChatCommand('ask /side now')).toBeNull()

    // When /side yields to a user command, only /btw is accepted.
    expect(parseSideChatCommand('/side check', [SIDE_CHAT_COMMAND])).toBeNull()
    expect(parseSideChatCommand('/btw check', [SIDE_CHAT_COMMAND])).toEqual({
      command: 'btw',
      question: 'check',
    })
  })

  it('yields /side to user, project, plugin, skill, and unknown-origin commands while overriding agent built-ins', () => {
    // Agent built-in /side does not claim the alias and is replaced by Kettu's side chat.
    const agentBuiltinSide: SlashCommand = {
      name: 'side',
      description: 'Agent built-in side',
      agentBuiltin: true,
    }
    expect(activeSideChatCommands([], [agentBuiltinSide])).toEqual(['btw', 'side'])
    const withAgentBuiltin = mergeCommands({
      builtin: [BUILTIN_SIDE],
      kettu: [],
      agent: [agentBuiltinSide, { name: 'compact', description: 'Compact' }],
    })
    expect(withAgentBuiltin.map((c) => c.name)).toEqual(['btw', 'compact'])
    expect(withAgentBuiltin[0]?.aliases).toEqual(['side'])

    // User folder command keeps its bare name `side` (no prefix) and claims /side.
    const userSide: KettuCommand = {
      name: 'side',
      description: 'My side command',
      origin: { kind: 'user' },
    }
    expect(activeSideChatCommands([userSide], [agentBuiltinSide])).toEqual(['btw'])
    const withUserSide = mergeCommands({
      builtin: [BUILTIN_SIDE],
      kettu: [userSide],
      agent: [agentBuiltinSide],
    })
    expect(withUserSide.map((c) => c.name)).toEqual(['btw', 'side'])
    expect(withUserSide[0]?.aliases).toBeUndefined()
    expect(withUserSide[1]?.source).toEqual({ kind: 'user' })

    // Plugin command keeps its bare name `side` (no prefix) and claims /side.
    const pluginSide: KettuCommand = {
      name: 'side',
      description: 'Plugin side command',
      origin: PLUGIN_ORIGIN,
    }
    expect(activeSideChatCommands([pluginSide], [])).toEqual(['btw'])
    const withPluginSide = mergeCommands({
      builtin: [BUILTIN_SIDE],
      kettu: [pluginSide],
      agent: [],
    })
    expect(withPluginSide.map((c) => c.name)).toEqual(['btw', 'side'])
    expect(withPluginSide[0]?.aliases).toBeUndefined()
    expect(withPluginSide[1]?.source).toEqual(PLUGIN_ORIGIN)

    // Agent-reported skill or unknown-origin command named `side` counts as user-owned.
    const agentSkillSide: SlashCommand = { name: 'side', description: 'Side skill', kind: 'skill' }
    const agentUnknownSide: SlashCommand = { name: 'side', description: 'Project side command' }
    for (const candidate of [agentSkillSide, agentUnknownSide]) {
      expect(activeSideChatCommands([], [candidate])).toEqual(['btw'])
      const merged = mergeCommands({
        builtin: [BUILTIN_SIDE],
        kettu: [],
        agent: [candidate],
      })
      expect(merged.map((c) => c.name)).toEqual(['btw', 'side'])
      expect(merged[0]?.aliases).toBeUndefined()
    }

    // /btw keeps its existing precedence: Kettu owns /btw and user `btw` is qualified.
    const userBtw: KettuCommand = {
      name: 'btw',
      description: 'User btw',
      origin: { kind: 'user' },
    }
    const withUserBtw = mergeCommands({
      builtin: [BUILTIN_SIDE],
      kettu: [userBtw],
      agent: [{ name: 'btw', description: 'Agent btw' }],
    })
    expect(withUserBtw.map((c) => c.name)).toEqual(['btw', 'user:btw'])
    expect(withUserBtw[0]?.aliases).toEqual(['side'])
  })

  it('keeps user /side while omitting side-chat commands in new sessions, Bot drafts, and side chats', () => {
    const userSide: KettuCommand = {
      name: 'side',
      description: 'User side',
      origin: { kind: 'user' },
    }
    const agentBuiltinSide: SlashCommand = {
      name: 'side',
      description: 'Agent built-in side',
      agentBuiltin: true,
    }
    const agentBtw: SlashCommand = { name: 'btw', description: 'Agent btw' }
    const projectSide: SlashCommand = { name: 'side', description: 'Project side' }

    // Bot draft omits /btw and agent built-in /side, but keeps user /side unprefixed.
    expect(
      botDraftSlashCommands({
        kettu: [userSide],
        agent: [agentBtw, agentBuiltinSide, { name: 'compact', description: 'Compact' }],
      }).map((c) => c.name),
    ).toEqual(['side', 'compact'])

    // New session / side-chat merge (`omitSideChat`) omits /btw and agent built-in /side,
    // while keeping user/project/skill /side intact.
    expect(
      mergeCommands({
        builtin: [],
        kettu: [],
        agent: [agentBtw, agentBuiltinSide],
        omitSideChat: true,
      }),
    ).toEqual([])
    expect(
      mergeCommands({
        builtin: [],
        kettu: [],
        agent: [agentBtw, projectSide],
        omitSideChat: true,
      }).map((c) => c.name),
    ).toEqual(['side'])
  })

  it('shows one slash menu row switching between /btw and /side and highlights /side like /btw', () => {
    const list: SlashCommand[] = [BUILTIN_SIDE, { name: 'status', description: 'Status' }]
    expect(orderSlashMatches(list, '').map((c) => slashMatchName(c, ''))).toEqual(['btw', 'status'])
    expect(orderSlashMatches(list, 'b').map((c) => slashMatchName(c, 'b'))).toEqual(['btw'])
    expect(orderSlashMatches(list, 's').map((c) => slashMatchName(c, 's'))).toEqual([
      'side',
      'status',
    ])
    expect(orderSlashMatches(list, 'si').map((c) => slashMatchName(c, 'si'))).toEqual(['side'])

    // Choosing the row when matching `side` inserts `/side `.
    const matched = orderSlashMatches(list, 'si')[0]!
    const applied = applySlashChoice('/si', { start: 0, query: 'si' }, matched, list)
    expect(applied.text).toBe('/side ')
    expect(applied.name).toBe('side')

    // Highlighting and popover boundary rules recognize `/side` but not `/sidebar`.
    const { names } = leadingNames(list)
    expect(leadingCommands('/side hello', names).map((t) => t.name)).toEqual(['side'])
    expect(leadingCommands('/sidebar hello', names)).toEqual([])
    expect(leadingCommands('/side-by-side hello', names)).toEqual([])
    expect(slashPopoverAt('/side hello', 5, list)).toBeNull()
  })

  it('intercepts /btw and /side across Queue, Steer, and QuickReply buttons during a running turn (#14023)', () => {
    const actions: RunningQueueAction[] = ['queue', 'steer', 'quickReply']

    for (const draft of ['/btw check this', '/btw', '/side check this', '/side']) {
      for (const action of actions) {
        const opened: string[] = []
        const queue = vi.fn()
        const blockedByHandoff = vi.fn(() => true)
        const outcome = runRunningQueueAction(action, {
          interceptLocal: () => {
            const parsed = parseSideChatCommand(draft)
            if (!parsed) return false
            opened.push(`${parsed.command}:${parsed.question}`)
            return true
          },
          blockedByHandoff,
          queue,
          hasPendingModelSwitch: false,
        })
        expect(outcome).toBe('intercepted')
        expect(opened).toHaveLength(1)
        expect(queue).not.toHaveBeenCalled()
        expect(blockedByHandoff).not.toHaveBeenCalled()
      }
    }

    // Normal prompts (and /side when yielded to a user command) still queue/steer/quickReply as usual.
    const normalModes: [RunningQueueAction, boolean, boolean | 'quickReply'][] = [
      ['queue', false, false],
      ['steer', false, true],
      ['steer', true, false],
      ['quickReply', false, 'quickReply'],
      ['quickReply', true, false],
    ]
    for (const [action, hasPendingModelSwitch, expectedMode] of normalModes) {
      const queue = vi.fn()
      const outcome = runRunningQueueAction(action, {
        interceptLocal: () => parseSideChatCommand('/side user cmd', [SIDE_CHAT_COMMAND]) !== null,
        blockedByHandoff: () => false,
        queue,
        hasPendingModelSwitch,
      })
      expect(outcome).toBe('queued')
      expect(queue).toHaveBeenCalledWith(expectedMode)
    }

    // Staged provider handoff blocks non-local prompts across all three actions.
    for (const action of actions) {
      const queue = vi.fn()
      const outcome = runRunningQueueAction(action, {
        interceptLocal: () => false,
        blockedByHandoff: () => true,
        queue,
        hasPendingModelSwitch: false,
      })
      expect(outcome).toBe('blocked')
      expect(queue).not.toHaveBeenCalled()
    }
  })
})
