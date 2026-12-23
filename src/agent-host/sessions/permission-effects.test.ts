import { describe, expect, it } from 'vitest'
import { OMP_MODES } from '../acp/omp-access'
import { GROK_MODES } from '../acp/grok-access'
import { withAgyModes } from '../acp/agy-access'
import { availableModes } from '../claude/config'
import { MODES as CLINE_MODES } from '../cline/options'
import { MODES as CODEX_MODES } from '../codex/config'
import { MODES as DSH_MODES } from '../dsh/options'
import { PI_MODES } from '../pi/options'
import { ZCODE_MODES } from '../zcode/connection'
import {
  FULL_ACCESS_MODES,
  HARNESS_IDS,
  UNRESTRICTED_SANDBOX_MODES,
  type HarnessId,
} from '@shared/agents'
import { BOT_GRANT_LEVELS } from '@shared/bots'
import {
  BOT_WORKSPACE_LEVEL,
  botRoutineLevel,
  capBotRoutinePermissionMode,
  grantLevelOfScope,
  grantLevelOfWorkflowPermission,
  minGrantLevel,
  scopeLevelOf,
} from '@shared/bot-grants'
import en from '@shared/locales/en/permissions.json'
import zh from '@shared/locales/zh-CN/permissions.json'
import {
  ASKS_EFFECTS,
  botLevelEffect,
  COMMANDS_EFFECTS,
  DESCRIBED_HARNESSES,
  describesMode,
  effectText,
  FILES_EFFECTS,
  hostPermissionsKnown,
  isAgentDecided,
  levelEffect,
  modeEffect,
  NETWORK_EFFECTS,
  PLUGIN_APPROVED,
  pluginsApprove,
  routineEffect,
  scopeEffect,
} from '@shared/permission-effects'
import { isRankedHarness, rankedModesOf, WORKFLOW_PERMISSION_MODES } from '@shared/permission-modes'
import { PLUGIN_CONTROLS_DEFAULT } from '@shared/plugin-controls'
import type { PluginContents } from '@shared/plugins'
import { askingModeForScope, type PermissionScope } from '@shared/routines'

const LEVELS: readonly PermissionScope['level'][] = ['read', 'edit', 'commands']

/** The menus themselves, so a mode added to one without an explanation fails here. */
const OFFERED: Partial<Record<HarnessId, readonly string[]>> = {
  'claude-code': availableModes(true),
  codex: [...CODEX_MODES.map((mode) => mode.id), ...UNRESTRICTED_SANDBOX_MODES],
  deepseek: DSH_MODES,
  antigravity: withAgyModes(
    [
      {
        id: 'mode',
        name: '',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: ['default', 'accept-edits', 'plan'].map((value) => ({ value, name: value })),
      },
    ],
    { full: false },
  ).flatMap((option) => (option.choices ?? []).map((choice) => choice.value)),
  grok: GROK_MODES,
  pi: PI_MODES,
  omp: OMP_MODES,
  zcode: ZCODE_MODES,
  cline: CLINE_MODES,
  opencode: ['build', 'plan'],
}

describe('permission explanations', () => {
  it('cover every mode Kettu offers', () => {
    expect([...DESCRIBED_HARNESSES].sort()).toEqual(Object.keys(OFFERED).sort())
    for (const harness of HARNESS_IDS) {
      const modes = new Set(OFFERED[harness] ?? [])
      if (isRankedHarness(harness)) for (const mode of rankedModesOf(harness)) modes.add(mode)
      if (OFFERED[harness]) expect(OFFERED[harness].length, harness).toBeGreaterThan(1)
      for (const mode of modes)
        expect(describesMode(harness, mode), `${harness} ${mode}`).toBe(true)
    }
  })

  it('have words in both languages for every code', () => {
    for (const texts of [en, zh]) {
      expect(Object.keys(texts.files).sort()).toEqual(
        [...FILES_EFFECTS, 'botFolders', 'label'].sort(),
      )
      expect(Object.keys(texts.commands).sort()).toEqual([...COMMANDS_EFFECTS].sort())
      expect(Object.keys(texts.network).sort()).toEqual([...NETWORK_EFFECTS].sort())
      expect(Object.keys(texts.asks).sort()).toEqual([...ASKS_EFFECTS, 'label', 'ownRules'].sort())
    }
    expect(en.files.any).toContain('outside this folder')
    expect(zh.files.any).toContain('可以改这个文件夹以外的文件')
  })

  it('name the rules of a plugin the user lets approve for them, and only then', () => {
    const plugin = (enabled: boolean, approves: boolean | undefined, permissions: string[]) => ({
      enabled,
      contents: { permissions } as PluginContents,
      controls: approves === undefined ? undefined : { ...PLUGIN_CONTROLS_DEFAULT, approves },
    })
    const decides = ['requests.decide']
    expect(pluginsApprove([])).toBe(false)
    expect(pluginsApprove([plugin(true, false, decides), plugin(false, true, decides)])).toBe(false)
    expect(pluginsApprove([plugin(true, undefined, decides), plugin(true, true, [])])).toBe(false)
    expect(pluginsApprove([plugin(true, false, decides), plugin(true, true, decides)])).toBe(true)

    const asking = modeEffect('pi', 'default')
    const waiting = { files: 'approval', commands: 'approval', network: 'approval' } as const
    expect(asking).toMatchObject(waiting)
    for (const line of ['files', 'commands', 'network'] as const) {
      expect(effectText(line, asking, false)).toBe(`${line}.approval`)
      expect(effectText(line, asking, true)).toBe(`pluginApproval.${line}.approval`)
      // What waits for no yes reads the same either way.
      const full = modeEffect('pi', 'full-access')
      expect(effectText(line, full, true)).toBe(`${line}.any`)
    }
    for (const [texts, users, rules] of [
      [en, /you approve|your approval/, 'you or a plugin’s rules approve'],
      [zh, /你同意|你先同意/, '你或插件的规则'],
    ] as const) {
      for (const line of ['files', 'commands', 'network'] as const) {
        const waits = Object.entries(texts[line]).filter(([, text]) => users.test(text))
        expect(waits.map(([code]) => code).sort()).toEqual([...PLUGIN_APPROVED[line]].sort())
        expect(Object.keys(texts.pluginApproval[line]).sort()).toEqual(
          [...PLUGIN_APPROVED[line]].sort(),
        )
        for (const text of Object.values(texts.pluginApproval[line])) expect(text).toContain(rules)
      }
    }
  })

  it('never word Full access as less than it is', () => {
    const full = { files: 'any', commands: 'any', network: 'any', asks: 'never' }
    for (const harness of HARNESS_IDS) {
      for (const mode of FULL_ACCESS_MODES) expect(modeEffect(harness, mode)).toEqual(full)
      expect(levelEffect(harness, 'full-access')).toEqual(full)
      expect(botLevelEffect(harness, 'full')).toEqual(full)
    }
    expect(modeEffect('codex', 'danger-full-access-ask').files).toBe('any')
    const auto = { id: 'auto_approve', name: '', category: 'other', type: 'boolean' } as const
    expect(modeEffect('cline', 'act', [{ ...auto, value: true }])).toEqual(full)
    expect(modeEffect('cline', 'act', [{ ...auto, value: false }]).files).toBe('approval')
  })

  it('leave what Kettu does not know to the agent', () => {
    expect(isAgentDecided(modeEffect('gemini', 'autoEdit'))).toBe(true)
    expect(isAgentDecided(modeEffect('opencode', 'my-agent'))).toBe(true)
    expect(isAgentDecided(modeEffect('cline', 'act'))).toBe(true)
    for (const harness of HARNESS_IDS) {
      if (DESCRIBED_HARNESSES.includes(harness)) continue
      for (const level of LEVELS) {
        expect(isAgentDecided(scopeEffect(harness, { level, web: false })), harness).toBe(true)
      }
      expect(isAgentDecided(botLevelEffect(harness, 'read')), harness).toBe(true)
    }
  })

  it('say what a run may do beyond the folder at the commands level', () => {
    for (const harness of ['claude-code', 'codex', 'antigravity', 'grok', 'pi'] as const) {
      expect(scopeEffect(harness, { level: 'commands', web: false }).commands).toBe('unsandboxed')
    }
  })

  it('name the setting a routine goes by, and what a grant lowers it to', () => {
    const base = { agentId: 'claude-code', scope: { level: 'commands', web: true } } as const
    expect(routineEffect({ ...base, permissionMode: null, bot: null })).toMatchObject({
      source: 'scope',
      lowered: null,
    })
    expect(routineEffect({ ...base, permissionMode: 'full-access', bot: null })).toMatchObject({
      source: 'mode',
      lowered: null,
      effect: { files: 'any' },
    })
    const read = { grantLevel: 'read', workspace: false } as const
    expect(routineEffect({ ...base, permissionMode: 'full-access', bot: read })).toMatchObject({
      source: 'mode',
      lowered: { mode: 'ask' },
      effect: { files: 'approval' },
    })
    expect(routineEffect({ ...base, permissionMode: null, bot: read })).toMatchObject({
      source: 'scope',
      lowered: { scope: 'read' },
      effect: { files: 'readOnly' },
    })
    const none = { grantLevel: null, workspace: false }
    expect(routineEffect({ ...base, permissionMode: null, bot: none })).toBeNull()
  })

  it('stay away from remote hosts that may follow other rules', () => {
    expect(hostPermissionsKnown('0.1.97')).toBe(false)
    expect(hostPermissionsKnown(null)).toBe(false)
    expect(hostPermissionsKnown(undefined)).toBe(false)
    expect(hostPermissionsKnown('0.1.98')).toBe(true)
  })
})

describe('the rules explained', () => {
  it('keep a Bot routine at the level it ran at before the explanations', () => {
    for (const grantLevel of BOT_GRANT_LEVELS) {
      for (const requested of [null, ...WORKFLOW_PERMISSION_MODES]) {
        for (const scopeLevel of LEVELS) {
          for (const workspace of [true, false]) {
            const permissionMode = capBotRoutinePermissionMode(requested, grantLevel)
            const level =
              permissionMode !== null
                ? grantLevelOfWorkflowPermission(permissionMode)
                : minGrantLevel(
                    workspace ? BOT_WORKSPACE_LEVEL : grantLevel,
                    grantLevelOfScope(scopeLevel),
                  )
            const scope = {
              level: scopeLevelOf(level === 'full' ? 'commands' : level),
              web: false,
            }
            expect(
              botRoutineLevel({
                permissionMode: requested,
                scope: { level: scopeLevel, web: false },
                grantLevel,
                workspace,
              }),
            ).toEqual({ permissionMode, level, scope })
          }
        }
      }
    }
  })

  it('still start each scope in the same mode', () => {
    const modes = Object.fromEntries(
      HARNESS_IDS.map((id) => [id, LEVELS.map((level) => askingModeForScope(id, level))]).filter(
        ([, values]) => (values as (string | null)[]).some(Boolean),
      ),
    )
    expect(modes).toEqual({
      'claude-code': ['default', 'default', 'default'],
      codex: ['read-only', 'workspace-write', 'workspace-write'],
      antigravity: ['default', 'default', 'default'],
      grok: ['default', 'default', 'default'],
      pi: ['default', 'default', 'default'],
      omp: ['plan', 'default', 'default'],
      deepseek: ['read-only', 'workspace-write', 'workspace-write'],
      opencode: ['plan', 'build', 'build'],
      zcode: ['plan', 'edit', 'build'],
      trae: ['plan', 'default', 'default'],
      cline: ['plan', null, null],
      'fake-agent': ['ask', 'ask', 'ask'],
    })
  })
})
