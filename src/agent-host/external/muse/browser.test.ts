import { describe, expect, it } from 'vitest'
import { defaultChromium } from './browser'

describe('defaultChromium on Linux', () => {
  const linux = (entry: string, bins: readonly string[]) => {
    const set = new Set(bins)
    return defaultChromium({
      platform: 'linux',
      env: { PATH: '/usr/bin:/snap/bin' },
      home: '/home/user',
      run: async (command, args) => {
        expect(command).toBe('xdg-settings')
        expect(args).toEqual(['get', 'default-web-browser'])
        return `${entry}\n`
      },
      isExecutable: async (file) => set.has(file),
    })
  }

  it('resolves reverse-DNS desktop entries to native commands when installed', async () => {
    await expect(linux('com.google.Chrome.desktop', ['/usr/bin/google-chrome'])).resolves.toBe(
      '/usr/bin/google-chrome',
    )
    await expect(linux('org.chromium.Chromium.desktop', ['/usr/bin/chromium'])).resolves.toBe(
      '/usr/bin/chromium',
    )
    await expect(
      linux('com.microsoft.Edge.desktop', ['/usr/bin/microsoft-edge-stable']),
    ).resolves.toBe('/usr/bin/microsoft-edge-stable')
    await expect(linux('com.brave.Browser.desktop', ['/usr/bin/brave-browser'])).resolves.toBe(
      '/usr/bin/brave-browser',
    )
    await expect(linux('com.vivaldi.Vivaldi.desktop', ['/usr/bin/vivaldi-stable'])).resolves.toBe(
      '/usr/bin/vivaldi-stable',
    )
  })

  it('returns null for Flatpak-only installs without a native command on PATH', async () => {
    await expect(linux('com.google.Chrome.desktop', ['/usr/bin/flatpak'])).resolves.toBeNull()
    await expect(linux('org.chromium.Chromium.desktop', [])).resolves.toBeNull()
  })

  it('maps beta, dev, unstable, and snapshot desktop entries to their own channel commands', async () => {
    const allBins = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome-beta',
      '/usr/bin/google-chrome-unstable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-beta',
      '/usr/bin/microsoft-edge-dev',
      '/usr/bin/brave-browser',
      '/usr/bin/brave-browser-beta',
      '/usr/bin/vivaldi',
      '/usr/bin/vivaldi-snapshot',
    ]
    await expect(linux('google-chrome-beta.desktop', allBins)).resolves.toBe(
      '/usr/bin/google-chrome-beta',
    )
    await expect(linux('google-chrome-unstable.desktop', allBins)).resolves.toBe(
      '/usr/bin/google-chrome-unstable',
    )
    await expect(linux('microsoft-edge-beta.desktop', allBins)).resolves.toBe(
      '/usr/bin/microsoft-edge-beta',
    )
    await expect(linux('microsoft-edge-dev.desktop', allBins)).resolves.toBe(
      '/usr/bin/microsoft-edge-dev',
    )
    await expect(linux('brave-browser-beta.desktop', allBins)).resolves.toBe(
      '/usr/bin/brave-browser-beta',
    )
    await expect(linux('vivaldi-snapshot.desktop', allBins)).resolves.toBe(
      '/usr/bin/vivaldi-snapshot',
    )
    // Must not silently fall back to stable when beta binary is missing.
    await expect(
      linux('google-chrome-beta.desktop', [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
      ]),
    ).resolves.toBeNull()
  })

  it('recognizes snap and existing standard desktop entries, and rejects unrelated ones', async () => {
    await expect(linux('chromium_chromium.desktop', ['/snap/bin/chromium'])).resolves.toBe(
      '/snap/bin/chromium',
    )
    await expect(linux('google-chrome.desktop', ['/usr/bin/google-chrome'])).resolves.toBe(
      '/usr/bin/google-chrome',
    )
    await expect(
      linux('google-chrome-stable.desktop', ['/usr/bin/google-chrome-stable']),
    ).resolves.toBe('/usr/bin/google-chrome-stable')
    await expect(linux('chromium-browser.desktop', ['/usr/bin/chromium-browser'])).resolves.toBe(
      '/usr/bin/chromium-browser',
    )
    await expect(linux('firefox.desktop', ['/usr/bin/google-chrome'])).resolves.toBeNull()
    await expect(linux('chromium-bsu.desktop', ['/usr/bin/chromium'])).resolves.toBeNull()
  })
})

describe('defaultChromium on Windows', () => {
  const windows = (
    openCommand: string,
    options: {
      env?: Record<string, string | undefined>
      type?: 'REG_SZ' | 'REG_EXPAND_SZ'
      executables?: readonly string[]
    } = {},
  ) => {
    const type = options.type ?? 'REG_SZ'
    const execs = new Set((options.executables ?? []).map((p) => p.toLowerCase()))
    const checked: string[] = []
    const result = defaultChromium({
      platform: 'win32',
      env: options.env ?? {},
      home: 'C:\\Users\\Alice',
      run: async (_command, args) => {
        if (args.includes('ProgId')) {
          return '    ProgId    REG_SZ    ChromeHTML\r\n'
        }
        return `    (Default)    ${type}    ${openCommand}\r\n`
      },
      isExecutable: async (file) => {
        checked.push(file)
        return execs.has(file.toLowerCase())
      },
    })
    return { result, checked }
  }

  it('parses quoted and unquoted open commands up to the first .exe boundary', async () => {
    const quoted = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    await expect(
      windows(`"${quoted}" --single-argument %1`, { executables: [quoted] }).result,
    ).resolves.toBe(quoted)

    await expect(
      windows(`${quoted} --single-argument %1`, { executables: [quoted] }).result,
    ).resolves.toBe(quoted)

    const bare = 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    await expect(windows(bare, { executables: [bare] }).result).resolves.toBe(bare)

    const trickyDir = 'C:\\Apps\\my.exe.dir\\brave.exe'
    await expect(
      windows(`${trickyDir} --flag other.exe`, { executables: [trickyDir] }).result,
    ).resolves.toBe(trickyDir)

    // Non-browser executable before a browser argument must be rejected.
    await expect(
      windows('C:\\Windows\\System32\\cmd.exe /c chrome.exe', {
        executables: ['C:\\Windows\\System32\\cmd.exe', 'chrome.exe'],
      }).result,
    ).resolves.toBeNull()
  })

  it('expands %VAR% case-insensitively from env and returns null when unresolvable', async () => {
    const resolved = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    await expect(
      windows('"%PROGRAMFILES%\\Google\\Chrome\\Application\\chrome.exe" -- "%1"', {
        type: 'REG_EXPAND_SZ',
        env: { ProgramFiles: 'C:\\Program Files' },
        executables: [resolved],
      }).result,
    ).resolves.toBe(resolved)

    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    await expect(
      windows(
        '%programfiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe --single-argument %1',
        {
          type: 'REG_EXPAND_SZ',
          env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
          executables: [edge],
        },
      ).result,
    ).resolves.toBe(edge)

    const missing = windows('"%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" -- "%1"', {
      type: 'REG_EXPAND_SZ',
      env: {},
      executables: [resolved],
    })
    await expect(missing.result).resolves.toBeNull()
    expect(missing.checked).toEqual([])
  })
})
