import { describe, expect, it } from 'vitest'
import { parseBotAccountContext } from './bots'

describe('parseBotAccountContext', () => {
  it('提取主进程返回的标准字符串令牌与自定义主机名', () => {
    expect(
      parseBotAccountContext(
        {
          ok: true,
          data: {
            hostId: 'studio-mac',
            accessToken: 'kettu-access-token',
          },
        },
        'fallback-host',
      ),
    ).toEqual({
      hostId: 'studio-mac',
      accessToken: 'kettu-access-token',
    })
  })

  it('向下兼容误传 { token, expiresAt } 对象形态的 accessToken', () => {
    expect(
      parseBotAccountContext(
        {
          ok: true,
          data: {
            hostId: 'friendMac',
            accessToken: { token: 'legacy-object-token', expiresAt: 1796599999999 },
          },
        },
        'fallback-host',
      ),
    ).toEqual({
      hostId: 'friendMac',
      accessToken: 'legacy-object-token',
    })
  })

  it('空令牌、空主机名或未登录时安全回退', () => {
    expect(
      parseBotAccountContext(
        { ok: true, data: { hostId: '  ', accessToken: '   ' } },
        'fallback-host',
      ),
    ).toEqual({
      hostId: 'fallback-host',
      accessToken: null,
    })

    expect(
      parseBotAccountContext(
        { ok: true, data: { hostId: 'friendMac', accessToken: null } },
        'fallback-host',
      ),
    ).toEqual({
      hostId: 'friendMac',
      accessToken: null,
    })
  })

  it('桥接调用失败时返回未登录并回退主机名', () => {
    expect(
      parseBotAccountContext({ ok: false, code: 'offline', message: 'timeout' }, 'fallback-host'),
    ).toEqual({
      hostId: 'fallback-host',
      accessToken: null,
    })
  })
})
