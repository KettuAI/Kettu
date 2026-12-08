// 验证已卸载的 Harness 在前端原因与文案解析中统一表现为普通“未安装”。

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { i18n } from '@renderer/lib/i18n'
import { harnessProblem, harnessReason } from '@renderer/features/agents/harness-problem'

const initialLanguage = i18n.language

afterEach(async () => {
  if (i18n.language !== initialLanguage) {
    await i18n.changeLanguage(initialLanguage)
  }
})

function makeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'opencode',
    name: 'OpenCode',
    harnessId: 'opencode',
    harnessName: 'OpenCode',
    isDefault: true,
    registered: false,
    uninstalled: false,
    uninstallCommand: null,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'not-installed',
    version: null,
    package: null,
    release: null,
    signIn: 'unknown',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    reason: { kind: 'not-installed' },
    installNotice: null,
    installUrl: null,
    progress: [],
    launchCommand: '',
    binaryOverride: null,
    binaryCommand: null,
    program: null,
    unusedProgram: null,
    binaryPath: null,
    update: null,
    updateCheckedAt: null,
    automatic: null,
    versionWarning: null,
    failedVersion: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: null,
    capabilities: null,
    ...overrides,
  } as AgentStatus
}

describe('harnessProblem for uninstalled harnesses', () => {
  it('treats an uninstalled harness as ordinary not-installed in zh-CN and en', async () => {
    const uninstalled = makeStatus({
      uninstalled: true,
      state: 'not-installed',
      reason: { kind: 'not-installed' },
    })
    const staleAvailable = makeStatus({
      uninstalled: true,
      state: 'available',
      reason: null,
    })

    expect(harnessReason(uninstalled)).toEqual({ kind: 'not-installed' })
    expect(harnessReason(staleAvailable)).toEqual({ kind: 'not-installed' })

    await i18n.changeLanguage('zh-CN')
    expect(harnessProblem(uninstalled)).toEqual({
      reason: { kind: 'not-installed' },
      label: '未安装',
      text: '未安装',
      fix: 'install',
    })
    expect(harnessProblem(staleAvailable)?.text).toBe('未安装')

    await i18n.changeLanguage('en')
    expect(harnessProblem(uninstalled)).toEqual({
      reason: { kind: 'not-installed' },
      label: 'Not installed',
      text: 'Not installed',
      fix: 'install',
    })
    expect(harnessProblem(staleAvailable)?.text).toBe('Not installed')
  })
})
