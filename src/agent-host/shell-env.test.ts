// Tests for shell-env helpers: defaultShell fallback and loopback NO_PROXY merging under proxies.

import { describe, expect, it } from 'vitest'
import {
  applyProxy,
  defaultShell,
  ensureLoopbackNoProxy,
  EnvironmentService,
  mergeLoopbackNoProxy,
} from './shell-env'

describe('defaultShell', () => {
  it('prefers an absolute SHELL from the environment', () => {
    expect(defaultShell('linux', { SHELL: '/usr/bin/zsh' }, '/bin/bash')).toBe('/usr/bin/zsh')
  })

  it('falls back to the passwd login shell before /bin/sh when SHELL is missing', () => {
    expect(defaultShell('linux', {}, '/bin/bash')).toBe('/bin/bash')
    expect(defaultShell('darwin', {}, '/bin/bash')).toBe('/bin/bash')
  })

  it('ignores non-interactive or relative user shells and falls back to platform defaults', () => {
    expect(defaultShell('linux', {}, '/usr/sbin/nologin')).toBe('/bin/sh')
    expect(defaultShell('linux', {}, '/bin/false')).toBe('/bin/sh')
    expect(defaultShell('linux', {}, 'bash')).toBe('/bin/sh')
    expect(defaultShell('linux', {}, null)).toBe('/bin/sh')
    expect(defaultShell('darwin', {}, null)).toBe('/bin/zsh')
  })
})

describe('mergeLoopbackNoProxy', () => {
  it('补全缺失的回环地址并去重保留用户原有项顺序', () => {
    expect(mergeLoopbackNoProxy('')).toBe('localhost,127.0.0.1,::1')
    expect(mergeLoopbackNoProxy('.corp.local, 10.0.0.0/8')).toBe(
      '.corp.local,10.0.0.0/8,localhost,127.0.0.1,::1',
    )
    expect(mergeLoopbackNoProxy('LOCALHOST, .corp.local, 127.0.0.1, .CORP.LOCAL')).toBe(
      'localhost,.corp.local,127.0.0.1,::1',
    )
  })

  it('规范化 Windows 分号分隔、换行与 <local> 标记', () => {
    expect(mergeLoopbackNoProxy('<local>')).toBe('<local>,localhost,127.0.0.1,::1')
    expect(mergeLoopbackNoProxy('10.*; *.corp.local; <LOCAL>; ; 127.0.0.1\n::1')).toBe(
      '10.*,*.corp.local,<local>,127.0.0.1,::1,localhost',
    )
  })
})

describe('applyProxy 与 ensureLoopbackNoProxy', () => {
  it('无代理变量时不注入 NO_PROXY', () => {
    const base = { PATH: '/usr/bin', HTTP_PROXY: '   ' }
    expect(applyProxy(base, { mode: 'environment' }, 'darwin')).toBe(base)
    expect(applyProxy(base, { mode: 'environment' }, 'win32')).toBe(base)
    expect(ensureLoopbackNoProxy({ PATH: 'C:\\Windows' }, 'win32')).toEqual({
      PATH: 'C:\\Windows',
    })
  })

  it('自定义代理模式下强制合并回环 NO_PROXY，POSIX 双写大小写，Windows 仅写大写并去重旧键', () => {
    const posix = applyProxy(
      { http_proxy: 'http://old:1', no_proxy: '.old.local', KEEP: '1' },
      { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '.corp.local; <local>' },
      'darwin',
    )
    expect(posix).toEqual({
      KEEP: '1',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: '.corp.local,<local>,localhost,127.0.0.1,::1',
      no_proxy: '.corp.local,<local>,localhost,127.0.0.1,::1',
    })

    const win = applyProxy(
      { Http_Proxy: 'http://old:1', No_Proxy: '<local>', no_proxy: 'old.local', KEEP: '1' },
      { mode: 'custom', url: 'socks5://127.0.0.1:1080', noProxy: '' },
      'win32',
    )
    expect(win).toEqual({
      KEEP: '1',
      HTTP_PROXY: 'socks5://127.0.0.1:1080',
      HTTPS_PROXY: 'socks5://127.0.0.1:1080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    })
    expect(Object.keys(win).filter((key) => key.toUpperCase() === 'NO_PROXY')).toEqual(['NO_PROXY'])
  })

  it('继承系统代理（任意大小写 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY）时自动补全回环 NO_PROXY', () => {
    // Windows 下继承混合大小写代理且原有 NO_PROXY 仅为 <local> 或分号分隔。
    const win = applyProxy(
      {
        Http_Proxy: 'http://127.0.0.1:7897',
        No_Proxy: '<local>;*.internal.corp',
        no_proxy: '10.0.0.0/8',
      },
      { mode: 'environment' },
      'win32',
    )
    expect(win).toEqual({
      Http_Proxy: 'http://127.0.0.1:7897',
      NO_PROXY: '10.0.0.0/8,<local>,*.internal.corp,localhost,127.0.0.1,::1',
    })
    expect(Object.keys(win).filter((key) => key.toUpperCase() === 'NO_PROXY')).toEqual(['NO_PROXY'])

    // POSIX 下继承小写 all_proxy 且原 NO_PROXY 与 no_proxy 各有不同绕过项。
    const linux = applyProxy(
      {
        all_proxy: 'socks5://127.0.0.1:10808',
        NO_PROXY: '.corp.local',
        no_proxy: '.dev.local,.corp.local',
      },
      { mode: 'environment' },
      'linux',
    )
    expect(linux).toEqual({
      all_proxy: 'socks5://127.0.0.1:10808',
      NO_PROXY: '.corp.local,.dev.local,localhost,127.0.0.1,::1',
      no_proxy: '.corp.local,.dev.local,localhost,127.0.0.1,::1',
    })
  })

  it('EnvironmentService.agentEnv 在所有 Agent 环境下均补全回环 NO_PROXY', () => {
    const winService = new EnvironmentService({
      platform: 'win32',
      nodeRuntime: { command: 'C:\\Kettu\\Kettu.exe', env: {} },
      baseEnv: {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        no_proxy: '<local>;*.corp.local',
      },
    })
    const winEnv = winService.agentEnv('codex')
    expect(winEnv.NO_PROXY).toBe('<local>,*.corp.local,localhost,127.0.0.1,::1')
    expect(winEnv.no_proxy).toBeUndefined()

    const macService = new EnvironmentService({
      platform: 'darwin',
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      baseEnv: {},
    })
    macService.setProxy({ mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' })
    const macEnv = macService.agentEnv('codex')
    expect(macEnv.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(macEnv.no_proxy).toBe('localhost,127.0.0.1,::1')
  })
})
