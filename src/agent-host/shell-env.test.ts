// Tests for defaultShell fallback when SHELL is absent (e.g. systemd services or containers).

import { describe, expect, it } from 'vitest'
import { defaultShell } from './shell-env'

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
