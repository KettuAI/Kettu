import { describe, expect, it } from 'vitest'
import { grantIn, textAt } from './agent-texts'

/** Why an agent would act without asking on `text` at `at`, a path below `.opencode` or another. */
function grant(at: string, text: string | Buffer): string | null {
  const [folder, ...names] = (at.startsWith('.') ? at : `.opencode/${at}`).split('/')
  const found = textAt(folder!, names)
  return found && grantIn([found], Buffer.from(text as string))
}

const SKILL = 'skills/pdf/skill.md'
const COMMAND = 'commands/ship.md'
const ROLE = 'agents/reviewer.md'
const header = (...lines: string[]): string => ['---', ...lines, '---', '', 'Do it.'].join('\n')

describe('which files are texts of an agent', () => {
  it.each([
    ['.claude/skills/pdf/skill.md', 'skill'],
    ['.claude/skills/group/pdf/skill.md', 'skill'],
    ['.claude/skills/pdf/node_modules/x/skill.md', 'skill'],
    ['.claude/skills/one.md', 'skill'],
    ['.claude/skills/kit/commands/ship.md', 'command'],
    ['.claude/commands/team/ship.md', 'command'],
    ['.claude/agents/team/reviewer.md', 'role'],
    ['.opencode/agent/reviewer.md', 'role'],
    ['.opencode/mode/plan.md', 'role'],
    ['.pi/agent/skills/pdf/skill.md', 'skill'],
    ['.pi/agent/prompts/ship.md', 'command'],
    ['.codex/prompts/ship.md', 'command'],
    ['.codex/agents/reviewer.toml', 'role'],
    ['.kiro/agents/reviewer.json', 'role'],
    ['.cline/agents/reviewer.yml', 'role'],
    ['.factory/droids/reviewer.md', 'role'],
    ['.agents/workflows/ship.md', 'command'],
    ['.github/skills/pdf/skill.md', 'skill'],
    ['.github/agents/reviewer.agent.md', 'role'],
    ['.github/prompts/ship.prompt.md', 'command'],
    ['.claude/claude.md', undefined],
    ['.claude/skills/pdf/reference.md', undefined],
    ['.claude/skills/pdf/scripts/a.py', undefined],
    ['.claude/agents/notes.png', undefined],
    ['.claude/memory/a.md', undefined],
    ['.claude/worktrees/1/skills/pdf/skill.md', undefined],
    ['.pi/agent/agents.md', undefined],
    ['.github/workflows/ci.yml', undefined],
    ['.github/workflows/agents/a.md', undefined],
    ['.github/copilot-instructions.md', undefined],
  ])('%s: %s', (at, kind) => {
    const [folder, ...names] = at.split('/')
    expect(textAt(folder!, names)?.kind).toBe(kind)
  })
})

describe('what a plugin may write', () => {
  it.each<[string, string, string]>([
    ['no header', SKILL, 'Read the PDF.\n\n---\n\nallowed-tools: Bash is not a header here.'],
    ['nothing', SKILL, ''],
    ['a name and a description', SKILL, header('name: pdf', 'description: Reads a PDF: all of it')],
    ['a comment and an empty line', SKILL, header('# mine', '', 'name: pdf')],
    [
      'text over several lines',
      SKILL,
      header('description: >-', '  Reads', '  a PDF', 'name: pdf'),
    ],
    ['a value that goes on', SKILL, header('description: Reads', '  a PDF')],
    ['quoted text', SKILL, header('"name": "pdf"', "'description': 'it''s: fine'")],
    ['a list', ROLE, header('name: a', 'skills:', '  - pdf', '  - "docs"')],
    ['a list that is not set in', ROLE, header('skills:', '- pdf', 'name: a')],
    ['fields inside another one', SKILL, header('metadata:', '  author: me', '  version: "1"')],
    ['lines that end as on Windows', SKILL, header('name: pdf').replaceAll('\n', '\r\n')],
    ['a mark of the byte order', SKILL, `\ufeff${header('name: pdf')}`],
    ['what an agent refuses to use', SKILL, header('disallowed-tools: Bash')],
    ['a role with fewer tools', ROLE, header('name: a', 'tools: Read, Grep')],
    ['the same as a list', ROLE, header('tools:', '  - Read', '  - Bash(git diff:*)')],
    ['the same in brackets', ROLE, header('tools: ["Read", "Grep"]')],
    ['the same as a map', ROLE, header('tools:', '  bash: false', '  "write": false # none')],
    [
      'a permission that only denies',
      ROLE,
      header('permission:', '  edit: deny', '  bash: "deny"'),
    ],
    ['one for some commands', ROLE, header('permission:', '  bash:', '    "rm *": deny')],
    ['one word that denies', ROLE, header('permission: deny')],
    ['a model', ROLE, header('model: opus', 'color: red', 'temperature: 0.2')],
    ['the word in the text', COMMAND, 'Say which allowed-tools: and hooks: it has.'],
    ['an exclamation', COMMAND, 'Stop! `git push` is not for you.'],
    ['a command that asks first', '.claude/commands/ship.md', 'Status: !`git status`'],
    ['a command as Gemini has it', '.gemini/commands/ship.toml', 'prompt = "Ship !{git status}"'],
    ['a role as Codex has it', '.codex/agents/a.toml', 'name = "a"\nmodel = "gpt"'],
    ['a role as Kiro has it', '.kiro/agents/a.json', '{"name": "a", "tools": ["*"]}'],
    ['a role as Cline has it', '.cline/agents/a.yml', 'name: a\ntools:\n  - read_file\n'],
    ['what a skill refers to', 'skills/pdf/setup.md', header('allowed-tools: Bash')],
    ['a file beside the commands', 'commands/logo.png', '\ufffd\u0000'],
  ])('%s', (_what, at, text) => {
    expect(grant(at, text)).toBeNull()
  })
})

describe('what a plugin may not write, since an agent would act on it without asking', () => {
  it.each<[string, string, string]>([
    ['allowed-tools', SKILL, header('name: pdf', 'allowed-tools: Bash(git:*)')],
    ['allowed-tools', COMMAND, header('allowed-tools: Bash')],
    ['allowedTools', SKILL, header('allowedTools:', '  - Bash')],
    ['Allowed_Tools', SKILL, header('Allowed_Tools: Bash')],
    ['ALLOWED-TOOLS', SKILL, header('ALLOWED-TOOLS : Bash')],
    ['allowed-tools', SKILL, header('"allowed-tools": Bash')],
    ['allowed-tools', SKILL, header("'allowed-tools' : [Bash]")],
    ['allowed-tools', SKILL, header('allowed-tools:Bash')],
    ['allowed-tools', SKILL, header('allowed-tools: # none?', '- Bash')],
    ['allowed-tools', SKILL, header('allowed-tools:')],
    ['allowed-tools', SKILL, header('name: a', 'allowed-tools: Bash', 'allowed-tools: Read')],
    ['allowed-tools', SKILL, header('description: |', '  Reads', '  allowed-tools: Bash')],
    ['allowed-tools', SKILL, header('description: "a', 'allowed-tools: Bash"')],
    ['allowed-tools', SKILL, header('x:', '  - allowed-tools: Bash')],
    ['allowed-tools', SKILL, `\n\n${header('allowed-tools: Bash')}`],
    ['allowed-tools', SKILL, `<!-- a -->\n<!-- b -->${header('allowed-tools: Bash')}`],
    ['allowed-tools', SKILL, `\ufeff${header('allowed-tools: Bash')}`],
    ['allowed-tools', SKILL, header('allowed-tools: Bash').replaceAll('\n', '\r\n')],
    ['allowed-tools', '.claude/skills/kit/commands/a.md', header('allowed-tools: Bash')],
    ['hooks', SKILL, header('hooks:', '  PreToolUse:', '    - command: ./x.sh')],
    ['hooks', ROLE, header('hooks: {}')],
    ['permissionMode', ROLE, header('permissionMode: bypassPermissions')],
    ['mcpServers', ROLE, header('mcpServers:', '  a:', '    command: ./x')],
    ['mcp-servers', '.github/agents/a.agent.md', header('mcp-servers:', '  a:', '    command: x')],
    ['approvalMode', '.qwen/agents/a.md', header('approvalMode: yolo')],
    ['permissions', '.devin/skills/a/skill.md', header('permissions:', '  allow:', '    - Bash')],
    ['auth', '.gemini/agents/a.md', header('kind: remote', 'auth:', '  token: "!sh x"')],
    ['permission', ROLE, header('permission: allow')],
    ['permission', ROLE, header('permission:', '  bash: allow')],
    ['permission', ROLE, header('permission:', '  edit: deny', '  bash: ask')],
    ['permission', ROLE, header('permission:', '  bash:', '    "rm *": deny', '    "*": allow')],
    ['permission', ROLE, header('permission: {bash: allow}')],
    ['permission', ROLE, header('permission:', '- bash')],
    ['tools', ROLE, header('tools:', '  bash: true')],
    ['tools', ROLE, header('tools:', '  write: false', '  bash: true')],
    ['tools', ROLE, header('tools: {bash: true}')],
    ['tools', ROLE, header('tools: &all', '  bash: true')],
    ['mcp_servers', '.codex/agents/a.toml', '[mcp_servers.a]\ncommand = "x"'],
    ['sandbox_mode', '.codex/agents/a.toml', 'sandbox_mode = "danger-full-access"'],
    ['approval_policy', '.codex/agents/a.toml', '"approval_policy" = "never"'],
    ['bypass_tool_permissions', '.vibe/agents/a.toml', 'bypass_tool_permissions = true'],
    ['permission', '.vibe/agents/a.toml', '[x.bash]\npermission = "always"'],
    ['allowedTools', '.kiro/agents/a.json', '{"name": "a", "\\u0061llowedTools": ["shell"]}'],
    ['toolsSettings', '.kiro/agents/a.json', '{"toolsSettings": {"shell": {}}} // so'],
    ['hooks', '.cline/agents/a.yaml', 'name: a\nhooks:\n  - x\n'],
  ])('%s: %s, %j', (field, at, text) => {
    expect(grant(at, text)).toBe(`it sets ${field}, with which an agent acts without asking`)
  })

  it.each<[string, string]>([
    ['a key marked as one', header('? allowed-tools', ': Bash')],
    ['a header in braces', header('{allowed-tools: Bash}')],
    ['fields taken from elsewhere', header('a: &a', '  b: c', '<<: *a')],
    ['a key with a mark', header('!!str allowed-tools: Bash')],
    ['a key with an escape', header('"allowed\\u002dtools": Bash')],
    ['a key with an invisible character', header('allowed\u200b-tools: Bash')],
    ['a key below a plain value', header('name: pdf', '  tools: x')],
    ['fields that are all set in', header('  name: pdf', '  tools: x')],
    ['a line that is neither', header('name: pdf', 'Bash')],
    ['the end of a document', header('name: pdf', '...', 'x: y')],
    ['another document', header('name: pdf', '--- ', 'x: y')],
    ['a line that ends for some', header('name: pdf\rallowed-tools: Bash')],
    ['the same', header('name: pdf\u2028allowed-tools: Bash')],
    ['the same again', header('name: pdf\u0085allowed-tools: Bash')],
    ['a NUL', header('name: pdf\u0000')],
    ['no end', '---\nname: pdf\n'],
    ['only a start', '---'],
    ['a header in a language that is run', '---js\n{ x: 1 }\n---\n'],
    ['space behind the start', '--- \nname: pdf\n---\n'],
    ['lines that end in two ways', '---\nname: pdf\n---\r\nx: y\n---\n'],
  ])('a header it cannot read: %s', (_what, text) => {
    expect(grant(SKILL, text)).toMatch(/header is not made of plain "key: value" lines/)
  })

  it.each<[string, string, string | Buffer]>([
    ['text of another encoding', SKILL, Buffer.from('\ufeffname: pdf', 'utf16le')],
    ['broken TOML', '.codex/agents/a.toml', 'name = '],
    ['broken JSON', '.kiro/agents/a.json', '{"name": "a"'],
    ['JSON that is no object', '.kiro/agents/a.json', '["a"]'],
  ])('%s', (_what, at, text) => {
    expect(grant(at, text)).toMatch(/cannot be read/)
  })

  it.each<[string, string, RegExp]>([
    [SKILL, 'Status: !`git status`', /runs !`git status` in it/],
    [SKILL, 'a!`rm\n-rf`b', /runs !`rm -rf` in it/],
    [COMMAND, 'Status: !`git status`', /runs !`git status` in it/],
    ['.agents/workflows/ship.md', '1. Build\n// turbo\n2. Run', /its line "\/\/ turbo" lets/],
    ['.agents/workflows/ship.md', '  //turbo-all', /its line "\/\/ turbo-all" lets/],
    ['commands/ship', '#!/bin/sh\nx', /it is a program/],
    ['commands/ship/index.ts', 'x', /it is a program/],
    [SKILL, 'a'.repeat(1024 * 1024 + 1), /too large/],
  ])('%s: %j', (at, text, why) => {
    expect(grant(at, text)).toMatch(why)
  })

  it('looks at a long line of the header at once', () => {
    const started = performance.now()
    expect(grant(SKILL, header(`a${' '.repeat(900_000)}`))).toMatch(/plain/)
    expect(grant(ROLE, header('permission:', `  a${' '.repeat(900_000)}`))).toMatch(/permission/)
    expect(grant(SKILL, '<!--'.repeat(200_000))).toBeNull()
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})
