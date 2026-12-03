import { describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/lib/platform', () => ({
  isWeb: false,
  hostPlatform: () => 'win32',
}))

import { resolveHostPlatform } from './host-platform'

describe('resolveHostPlatform', () => {
  it('returns the local host platform for desktop local scope', () => {
    expect(
      resolveHostPlatform({
        hostId: null,
        otherPlatform: null,
        webPlatform: null,
        isWeb: false,
        localHostPlatform: 'win32',
      }),
    ).toBe('win32')
    expect(
      resolveHostPlatform({
        hostId: null,
        otherPlatform: null,
        webPlatform: 'linux',
        isWeb: false,
        localHostPlatform: 'darwin',
      }),
    ).toBe('darwin')
  })

  it('returns the selected remote host platform in desktop multi-host scope', () => {
    expect(
      resolveHostPlatform({
        hostId: 'wsl-host',
        otherPlatform: 'linux',
        webPlatform: null,
        isWeb: false,
        localHostPlatform: 'win32',
      }),
    ).toBe('linux')
    expect(
      resolveHostPlatform({
        hostId: 'win-host',
        otherPlatform: 'win32',
        webPlatform: null,
        isWeb: false,
        localHostPlatform: 'darwin',
      }),
    ).toBe('win32')
  })

  it('falls back to linux when a selected remote host is not yet known', () => {
    expect(
      resolveHostPlatform({
        hostId: 'unknown-host',
        otherPlatform: null,
        webPlatform: null,
        isWeb: false,
        localHostPlatform: 'win32',
      }),
    ).toBe('linux')
  })

  it('prefers the connected host platform in web mode and falls back before welcome', () => {
    expect(
      resolveHostPlatform({
        hostId: null,
        otherPlatform: null,
        webPlatform: 'linux',
        isWeb: true,
        localHostPlatform: 'win32',
      }),
    ).toBe('linux')
    expect(
      resolveHostPlatform({
        hostId: null,
        otherPlatform: null,
        webPlatform: 'win32',
        isWeb: true,
        localHostPlatform: 'darwin',
      }),
    ).toBe('win32')
    expect(
      resolveHostPlatform({
        hostId: null,
        otherPlatform: null,
        webPlatform: null,
        isWeb: true,
        localHostPlatform: 'win32',
      }),
    ).toBe('win32')
  })
})
