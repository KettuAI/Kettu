import { describe, expect, it } from 'vitest'
import { platformName } from '@shared/platform'
import { devicePlatform, systemName, systemRelease } from './system-name'

describe('the name of Windows', () => {
  it.each([
    ['Windows Server 2022 Datacenter', '10.0.20348', 'Windows Server 2022 (20348)'],
    ['Windows Server 2022 Standard Evaluation', '10.0.20348', 'Windows Server 2022 (20348)'],
    ['Windows Server 2019 Standard', '10.0.17763', 'Windows Server 2019 (17763)'],
    ['Windows Server 2025 Datacenter Azure Edition', '10.0.26100', 'Windows Server 2025 (26100)'],
    ['Windows Server 2012 R2 Standard', '6.3.9600', 'Windows Server 2012 R2 (9600)'],
    ['Windows Server Datacenter', '10.0.25398', 'Windows Server (25398)'],
    ['Windows 10 Enterprise LTSC 2021', '10.0.19044', 'Windows 10 (19044)'],
    ['Windows 11 Pro', '10.0.26300', 'Windows 11 (26300)'],
    // The registry of Windows 11 keeps the old name.
    ['Windows 10 Pro', '10.0.26300', 'Windows 11 (26300)'],
    ['Windows 11 Pro', '10.0.26300.1234', 'Windows 11 (26300)'],
    // Not a name to go by, so nothing is guessed from the build.
    ['', '10.0.20348', 'Windows (20348)'],
    [null, '10.0.26300', 'Windows (26300)'],
    ['Hyper-V Server 2019', '10.0.17763', 'Windows (17763)'],
    ['Windows 11 Pro', '', 'Windows 11'],
    [null, '', 'Windows'],
  ])('is %s at %s: %s', (product, version, name) => {
    expect(systemRelease('win32', version, product)).toBe(name)
    // Devices send it on, and every list shows it through `platformName`.
    expect(devicePlatform('win32', version, product)).toBe(name)
    expect(platformName(name)).toBe(name)
  })

  it('has the architecture beside the build', () => {
    expect(systemName('win32', '10.0.20348', 'x64', 'Windows Server 2022 Datacenter')).toBe(
      'Windows Server 2022 (20348, x64)',
    )
    expect(systemName('win32', '10.0.20348', 'x64', null)).toBe('Windows (20348, x64)')
    expect(systemName('win32', '', 'x64', null)).toBe('Windows (x64)')
  })

  it('is not guessed for a server that an older version names by its build', () => {
    expect(platformName('Windows 10.0.20348')).toBe('Windows (20348)')
    expect(platformName('Windows 10.0.20348 (x64)')).toBe('Windows (20348, x64)')
    expect(platformName('Windows 10.0.19045')).toBe('Windows 10 (19045)')
    expect(platformName('Windows 10.0.26300')).toBe('Windows 11 (26300)')
  })
})

it('names the other systems as before', () => {
  expect(systemName('darwin', '27.3', 'arm64', null)).toBe('macOS 27.3 (arm64)')
  expect(systemName('linux', '6.8.0', 'x64', 'PRETTY_NAME="Ubuntu 24.04 LTS"\n')).toBe(
    'Ubuntu 24.04 LTS (x64)',
  )
  expect(systemRelease('linux', '6.8.0', null)).toBe('Linux 6.8.0')
})
