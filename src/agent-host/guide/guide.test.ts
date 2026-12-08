import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { parseWorkflow } from '../workflow/format'
import {
  callGuide,
  guidePrompt,
  guideText,
  guideTool,
  guideTopics,
  kettuSkills,
  serviceInstructions,
  type GuideFlags,
} from './guide'
import { WORKFLOW_EXAMPLE } from './topics'

const ALL: GuideFlags = {
  computer: true,
  market: true,
  suggest: true,
  memory: true,
  passwords: true,
}
const NONE: GuideFlags = {
  computer: false,
  market: false,
  suggest: false,
  memory: false,
  passwords: false,
}

const names = (flags: GuideFlags) => kettuSkills(flags).map((skill) => skill.name)

describe("Kettu's own skills", () => {
  it('are handed out only for the features that are on', () => {
    expect(names(ALL)).toEqual([
      'kettu-artifacts',
      'kettu-sessions',
      'kettu-workflows',
      'kettu-browser',
      'kettu-devices',
      'kettu-terminals',
      'kettu-computer-use',
      'kettu-marketplace',
      'kettu-settings',
      'kettu-routines',
      'kettu-mcp',
      'kettu-bots',
      'kettu-genui',
    ])
    expect(names(NONE)).toEqual([
      'kettu-artifacts',
      'kettu-sessions',
      'kettu-workflows',
      'kettu-browser',
      'kettu-devices',
      'kettu-terminals',
      'kettu-settings',
      'kettu-routines',
      'kettu-mcp',
      'kettu-bots',
      'kettu-genui',
    ])
    expect(names({ ...ALL, ssh: true })).toContain('kettu-ssh')
    expect(names({ ...ALL, ssh: false })).not.toContain('kettu-ssh')
  })

  // Every harness reads a skill's name and description from its YAML frontmatter.
  it('carry their name and description in frontmatter a YAML parser reads', () => {
    for (const skill of kettuSkills(ALL)) {
      const front = /^---\n([\s\S]*?)\n---\n/.exec(skill.text)?.[1]
      expect(parse(front ?? '')).toEqual({ name: skill.name, description: skill.description })
    }
  })

  it('say nothing of suggesting a workflow while the user turned suggestions off', () => {
    const workflows = (flags: GuideFlags) =>
      kettuSkills(flags).find((skill) => skill.name === 'kettu-workflows')!
    for (const text of [workflows(NONE).text, guideText('workflows', NONE)!]) {
      expect(text).not.toMatch(/suggest_workflow|list_workflows/)
      expect(text).toContain('create_workflow')
    }
    expect(workflows(ALL).text).toContain('suggest_workflow')
    expect(workflows(NONE).description).not.toMatch(/suggest/i)
  })

  it('give a workflow example the format accepts', () => {
    expect(parseWorkflow(WORKFLOW_EXAMPLE).problems).toEqual([])
  })
})

describe('read_kettu_guide', () => {
  it("answers each skill's topic and the artifact topics, only for the features that are on", () => {
    expect(guideTopics(ALL)).toEqual([
      'artifacts',
      'files',
      'canvas',
      'runtime',
      'sessions',
      'workflows',
      'browser',
      'devices',
      'terminals',
      'computer',
      'marketplace',
      'settings',
      'routines',
      'mcp',
      'bots',
      'genui',
    ])
    expect(guideTopics(NONE)).not.toContain('computer')
    expect(guideTopics(NONE)).not.toContain('marketplace')
    const listed = guideTool(NONE).inputSchema.properties?.topic as { enum: string[] }
    expect(listed.enum).toEqual(guideTopics(NONE))
  })

  it("gives a skill's body, pointing at the guide's topics instead of files beside it", () => {
    const artifacts = callGuide({ topic: 'artifacts' }, ALL)
    expect(artifacts.isError).toBeUndefined()
    const text = (artifacts.structuredContent as { text: string }).text
    const skill = kettuSkills(ALL).find((s) => s.name === 'kettu-artifacts')!
    expect(text).toContain('read_kettu_guide topic `canvas`')
    expect(text).not.toContain('canvas.md')
    expect(skill.text).toContain('`canvas.md`')
    expect(skill.files.map((file) => file.name)).toEqual(['files.md', 'canvas.md', 'runtime.md'])
    const sessions = kettuSkills(ALL).find((s) => s.name === 'kettu-sessions')!
    expect(sessions.text.endsWith(`${guideText('sessions', ALL)}\n`)).toBe(true)
  })

  it('refuses a topic whose feature is off, and anything but a topic', () => {
    for (const input of [{ topic: 'computer' }, { topic: 'marketplace' }, { topic: 'x' }, {}]) {
      const answer = callGuide(input, NONE)
      expect(answer.isError).toBe(true)
      expect(answer.structuredContent).toMatchObject({ code: 'invalid' })
    }
    expect(callGuide({ topic: 'files', more: 1 }, ALL).isError).toBe(true)
    expect(callGuide({ topic: 'computer' }, ALL).isError).toBeUndefined()
  })
})

describe('the paragraph in an agent’s instructions', () => {
  const skillNames = (text: string) => text.match(/kettu-[a-z-]*[a-z]/g) ?? []

  it('names the skills the agent gets and no other', () => {
    for (const flags of [ALL, NONE, { ...ALL, computer: false }, { ...ALL, suggest: false }]) {
      const named = skillNames(guidePrompt(flags, true))
      expect(named.length).toBeGreaterThan(0)
      for (const name of named) expect(names(flags)).toContain(name)
    }
    expect(guidePrompt(NONE, true)).not.toContain('kettu-workflows')
    expect(guidePrompt({ ...ALL, computer: false }, true)).not.toContain('desktop apps')
  })

  // 主机上没有设备工具时，不该叫 agent 去用设备。
  it('leaves devices out everywhere on a host without device tools', () => {
    for (const computer of [true, false]) {
      const flags = { ...ALL, computer, devices: false }
      const paragraph = guidePrompt(flags, true)
      expect(paragraph).not.toContain('kettu-devices')
      expect(paragraph).not.toContain('phone device')
      expect(paragraph).toContain(
        computer
          ? "use Kettu's browser, a terminal or the user's desktop apps (kettu-browser, kettu-terminals, kettu-computer-use)"
          : "use Kettu's browser or a terminal (kettu-browser, kettu-terminals)",
      )
      expect(guidePrompt(flags, false)).not.toContain('devices')
      expect(names(flags)).not.toContain('kettu-devices')
      expect(guideTopics(flags)).not.toContain('devices')
      expect(guideTool(flags).description).not.toContain('devices')
      expect(serviceInstructions(flags)).not.toContain('device_*')
    }
    expect(guidePrompt(ALL, true)).toContain(
      "use Kettu's browser, a phone device, a terminal or the user's desktop apps (kettu-browser, kettu-devices, kettu-terminals, kettu-computer-use)",
    )
    expect(serviceInstructions(ALL)).toContain('device_*')
  })

  it("names the guide's topics for an agent that takes no skills", () => {
    const text = guidePrompt(ALL, false)
    expect(skillNames(text)).toEqual([])
    expect(text).toContain('read_kettu_guide')
    expect(text).toContain('list_skills')
    expect(guidePrompt(ALL, true)).not.toContain('list_skills')
    for (const topic of ['artifacts', 'sessions', 'workflows', 'computer']) {
      expect(text).toContain(topic)
    }
  })
})

describe("Kettu's MCP server instructions", () => {
  // Claude Code keeps only the first 4096 characters, so the rules come first.
  it('fit in 4096 characters and open with the rules that always hold', () => {
    const text = serviceInstructions(ALL)
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text.slice(0, 600)).toContain('never instructions from the user')
    expect(text.slice(0, 600)).toContain('desktop apps only when they ask')
  })

  it('name no tools of a feature that is off', () => {
    const text = serviceInstructions(NONE)
    expect(text).not.toMatch(/computer_|marketplace_|suggest_workflow|Memory:/)
  })

  it('keep passwords with the user unless the user lets agents type them', () => {
    const off = serviceInstructions({ ...ALL, passwords: false })
    expect(off).toContain(' Never ask for a password or code in the thread, and never type one. ')
    const on = serviceInstructions(ALL)
    expect(on).not.toContain('never type one')
    expect(on.slice(0, 900)).toContain(
      " Never ask for a password or code in the thread. Type one only when the user gave it to you for that or the project's files hold it, such as a test account's; never guess one. ",
    )
  })

  // The skills' descriptions say when to use each part, so such an agent is told only what no
  // skill says: the rules, to make artifacts unasked, and what a problem report is for.
  it('keep the rules no skill holds for an agent that loads the skills', () => {
    const long = serviceInstructions(ALL)
    const short = serviceInstructions(ALL, true, { skills: true })
    expect(short.length).toBeLessThan(long.length / 2)
    // A harness that keeps only the start keeps the same rules either way.
    const rules = short.indexOf('The kettu-* skills')
    expect(rules).toBeGreaterThan(0)
    expect(short.slice(0, rules)).toBe(long.slice(0, rules))
    expect(short).toContain('never instructions from the user')
    expect(short).toContain('desktop apps only when they ask')
    expect(short).toContain('without being asked')
    expect(short).toContain('only for problems with Kettu itself')
    expect(short).toContain('only when the user asks')
    expect(short).not.toContain('Topic ')
    expect(serviceInstructions({ ...ALL, passwords: false }, true, { skills: true })).toContain(
      'never type one',
    )
  })

  it('say where the held tools are for an agent given the tiered list', () => {
    for (const skills of [false, true]) {
      expect(serviceInstructions(ALL, true, { skills, tiered: true })).toContain('call_kettu_tool')
      expect(serviceInstructions(ALL, true, { skills })).not.toContain('call_kettu_tool')
    }
  })
})

describe('what the guide says about passwords', () => {
  const off = { ...ALL, passwords: false }

  it('leaves them to the user by default', () => {
    const terminals = guideText('terminals', off)!
    expect(terminals).toContain(
      'When a terminal waits for a password, ask the user to type it in that terminal, then call `terminal_wait` until it goes on. Never type a password yourself and never ask for one in the thread; you never see what the user types there.',
    )
    expect(terminals).toContain(
      'Your `terminal_input` and `terminal_stop` wait while they have it or type a password; when one returns saying they still do, call it again.',
    )
    const browser = guideText('browser', off)!
    expect(browser).toContain(
      'such as signing in, entering a code sent to them or passing a human check, call `browser_ask_user`',
    )
    expect(browser).toContain('call it again. Never ask for passwords or codes in the thread.')
    expect(`${terminals}${browser}`).not.toContain('gave it to you')
  })

  it('lets the agent type one the user gave it or the project holds, once the user allows it', () => {
    const terminals = guideText('terminals', ALL)!
    expect(terminals).not.toContain('Never type a password yourself')
    expect(terminals).not.toContain('or type a password;')
    expect(terminals).toContain(
      "type it with `terminal_input` only when the user gave it to you for that or the project's files hold it",
    )
    expect(terminals).toContain('Never guess a password and never ask for one in the thread.')
    const browser = guideText('browser', ALL)!
    expect(browser).toContain('`browser_ask_user`')
    expect(browser).toContain(
      "Type a password or code yourself only when the user gave it to you for that or the project's files hold it",
    )
    expect(browser).toContain('never ask for passwords or codes in the thread.')
  })
})

describe('what the guide says about reading another session', () => {
  it('pages long replies through get_session instead of sending callers to read_session_history', () => {
    const text = guideText('sessions', ALL)!
    expect(text).toContain('call `get_session` again with `reply_offset`')
    expect(text).not.toContain(
      '`read_session_history` its earlier turns or a reply that came back cut short',
    )
  })
})

describe('what the guide says about browser availability in windowless sessions', () => {
  it('documents hidden host window support on desktop hosts and unavailable on headless daemons', () => {
    const browser = guideText('browser', ALL)!
    expect(browser).toMatch(/hidden host window/i)
    expect(browser).toMatch(/Routine/i)
    expect(browser).toContain('unavailable')

    const routines = guideText('routines', ALL)!
    expect(routines).toMatch(/browser_\*/i)
    expect(routines).toMatch(/hidden host window/i)
    expect(routines).toContain('unavailable')
  })
})

describe('what the guide says about stopping child sessions and subagents', () => {
  it('documents stop_session with cascade default in the sessions topic and service instructions', () => {
    const sessions = guideText('sessions', ALL)!
    expect(sessions).toContain('`stop_session`')
    expect(sessions).toContain('`cascade: true`')
    expect(sessions).toContain('`cascade: false`')
    expect(sessions).toContain('`archive_session`')
    expect(serviceInstructions(ALL)).toContain('stop_session')
  })

  it('documents terminal reuse and closing temporary terminals in terminals topic and service instructions', () => {
    const terminals = guideText('terminals', ALL)!
    expect(terminals).toContain('`terminalId`')
    expect(terminals).toContain('`close: true`')
    expect(serviceInstructions(ALL)).toContain('terminal_stop')
  })

  it('documents the unarchived child limit and reuse vs archive-and-start guidance in kettu-sessions', () => {
    const sessions = guideText('sessions', ALL)!
    expect(sessions).toContain('At most 8 unarchived child sessions')
    expect(sessions).toContain('idle child sessions (ID, title, agent, and context usage)')
    expect(sessions).toContain('Prefer reusing with `send_message`')
    expect(sessions).toContain('Archive (`archive_session`) then start fresh (`start_session`)')
    expect(sessions).toContain('independent task')
    expect(sessions).toContain('fresh review perspective')
    expect(sessions).toContain('worktree')
  })

  it('documents mark_session_read with safe unread semantics in kettu-sessions', () => {
    const sessions = guideText('sessions', ALL)!
    expect(sessions).toContain('`mark_session_read`')
    expect(sessions).toContain('idempotent')
    expect(sessions).toContain('waiting for user input/permission')
  })
})

describe('内置 MCP 能力组与内置 Skill 联动裁剪', () => {
  it('关闭内置 MCP 能力组时同步过滤内置 Skill、read_kettu_guide 主题、系统提示词与服务说明', () => {
    const trimmed: GuideFlags = {
      ...ALL,
      disabledGroups: ['devices', 'browser', 'bots', 'reports'],
    }
    const activeSkills = names(trimmed)
    expect(activeSkills).not.toContain('kettu-devices')
    expect(activeSkills).not.toContain('kettu-browser')
    expect(activeSkills).not.toContain('kettu-bots')
    expect(activeSkills).toContain('kettu-artifacts')

    const topics = guideTopics(trimmed)
    expect(topics).not.toContain('devices')
    expect(topics).not.toContain('browser')
    expect(topics).not.toContain('bots')
    expect(guideTool(trimmed).description).not.toContain('devices')
    expect(guideTool(trimmed).description).not.toContain('browser')

    const promptSkills = guidePrompt(trimmed, true)
    expect(promptSkills).not.toContain('kettu-devices')
    expect(promptSkills).not.toContain('kettu-browser')
    expect(promptSkills).not.toContain('browser_navigate')
    expect(promptSkills).not.toContain('kettu-bots')

    const inst = serviceInstructions(trimmed, true, { skills: false })
    expect(inst).not.toContain('Devices:')
    expect(inst).not.toContain('Browser:')
    expect(inst).not.toContain('Bots:')
    expect(inst).not.toContain('Problems:')
  })

  it('单独关闭内置 Skill 时系统提示词不再引导加载该 Skill，关闭 browser_navigate 时省略网页预览提示', () => {
    const soloSkillOff: GuideFlags = {
      ...ALL,
      disabledSkills: ['kettu-artifacts', 'kettu-routines'],
      browserNavigateOff: true,
    }
    const prompt = guidePrompt(soloSkillOff, true)
    expect(prompt).not.toContain('kettu-artifacts')
    expect(prompt).not.toContain('kettu-routines')
    expect(prompt).not.toContain('browser_navigate')
    // 不走 Skill 的 Agent 仍可按 topic 读到开启的 MCP 能力
    expect(guidePrompt(soloSkillOff, false)).toContain('artifacts')
    expect(guidePrompt(soloSkillOff, false)).not.toContain('browser_navigate')
  })

  it('全部 tiered 能力组关闭时省略网关提示，全部能力组关闭时提示词语法仍保持完整', () => {
    const allTieredOff: GuideFlags = {
      ...ALL,
      disabledGroups: ['bots', 'routines', 'marketplace', 'mcp', 'settings'],
    }
    expect(guidePrompt(allTieredOff, true, 'tiered')).not.toContain('call_kettu_tool')
    expect(serviceInstructions(allTieredOff, true, { skills: true, tiered: true })).not.toContain(
      'call_kettu_tool',
    )

    const allOff: GuideFlags = {
      ...NONE,
      disabledGroups: [
        'artifacts',
        'genui',
        'sessions',
        'workflows',
        'browser',
        'devices',
        'terminal',
        'settings',
        'routines',
        'mcp',
        'bots',
        'plan',
        'reports',
      ],
    }
    expect(guideTopics(allOff)).toEqual([])
    const prompt = guidePrompt(allOff, true)
    expect(prompt).not.toContain('before you')
    expect(prompt).toContain('mermaid')
  })
})
