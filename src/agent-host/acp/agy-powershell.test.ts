// Unit tests for Windows PowerShell construct parsing and Antigravity Auto mode policy (#12454):
// script blocks (`{ ... }`), here-strings (`@'...'@` / `@"..."@`), `if` conditionals, and
// `$var =` / `$env:VAR =` assignments, ensuring benign patterns auto-approve and destructive,
// network-write, or sensitive variants fail closed and prompt for approval.

import { describe, expect, it } from 'vitest'
import {
  AgySessionGrants,
  evaluateAgyCommand,
  matchesCommandGrant,
  type AgyEvalContext,
} from './agy-auto-policy'
import { parseShellCommand } from './shell-command'

const WIN_CTX: AgyEvalContext = {
  cwd: 'C:\\Users\\dev\\project',
  autoMode: true,
  allowed: undefined,
  platform: 'win32',
  shell: 'powershell',
  homeDir: 'C:\\Users\\dev',
  tempDirs: ['C:\\Temp'],
  agentHome: 'C:\\Users\\dev',
}

const POSIX_CTX: AgyEvalContext = {
  cwd: '/Users/dev/project',
  autoMode: true,
  allowed: undefined,
  platform: 'darwin',
  shell: 'posix',
  homeDir: '/Users/dev',
  tempDirs: ['/tmp'],
  agentHome: '/Users/dev',
}

const allows = (commands: readonly string[], ctx = WIN_CTX): void => {
  for (const cmd of commands) {
    const verdict = evaluateAgyCommand(cmd, ctx)
    expect(verdict.safe, `expected SAFE for: ${cmd} (got ${verdict.risk}: ${verdict.reason})`).toBe(
      true,
    )
  }
}

const asks = (commands: readonly string[], ctx = WIN_CTX): void => {
  for (const cmd of commands) {
    const verdict = evaluateAgyCommand(cmd, ctx)
    expect(verdict.safe, `expected ASK for: ${cmd}`).toBe(false)
  }
}

const destroys = (commands: readonly string[], ctx = WIN_CTX): void => {
  for (const cmd of commands) {
    const verdict = evaluateAgyCommand(cmd, ctx)
    expect(verdict.safe, `expected DESTRUCTIVE ASK for: ${cmd}`).toBe(false)
    expect(verdict.risk, `expected risk=destructive for: ${cmd}`).toBe('destructive')
  }
}

describe('PowerShell construct parsing in shell-command.ts (#12454)', () => {
  it('parses script blocks, try/catch, here-strings, if conditionals, and $var assignments when enabled', () => {
    const p1 = parseShellCommand(
      "Get-ChildItem . | Where-Object { $_.Name -match 'json' }",
      'powershell',
      { powershellConstructs: true },
    )
    expect(p1.unparseable).toBe(false)
    expect(p1.clauses).toHaveLength(2)
    expect(p1.clauses[1]?.psScriptBlocks).toEqual([" $_.Name -match 'json' "])

    const p2 = parseShellCommand(
      "try { Invoke-WebRequest -Uri 'http://127.0.0.1:5173/' -UseBasicParsing } catch { $_.Exception.Message }",
      'powershell',
      { powershellConstructs: true },
    )
    expect(p2.unparseable).toBe(false)
    expect(p2.clauses[0]?.psTry?.tryBody.trim()).toBe(
      "Invoke-WebRequest -Uri 'http://127.0.0.1:5173/' -UseBasicParsing",
    )
    expect(p2.clauses[0]?.psTry?.catches).toEqual([{ type: null, body: ' $_.Exception.Message ' }])

    const p3 = parseShellCommand("@'\nconsole.log('hello');\n'@ | node -", 'powershell', {
      powershellConstructs: true,
    })
    expect(p3.unparseable).toBe(false)
    expect(p3.clauses).toHaveLength(2)
    expect(p3.clauses[0]?.psHereString).toEqual({
      body: "console.log('hello');",
      quoted: true,
      hasExpansion: false,
    })
    expect(p3.clauses[1]?.words).toEqual(['node', '-'])
    expect(p3.clauses[1]?.pipedFromPrev).toBe(true)

    const p4 = parseShellCommand(
      'if (Test-Path .\\package.json) { Get-Content .\\package.json }',
      'powershell',
      { powershellConstructs: true },
    )
    expect(p4.unparseable).toBe(false)
    expect(p4.clauses[0]?.psIf).toEqual([
      { condition: 'Test-Path .\\package.json', body: ' Get-Content .\\package.json ' },
    ])

    const p5 = parseShellCommand(
      "$p = Join-Path $env:USERPROFILE '.codex'; Get-ChildItem $p",
      'powershell',
      { powershellConstructs: true },
    )
    expect(p5.unparseable).toBe(false)
    expect(p5.clauses).toHaveLength(2)
    expect(p5.clauses[0]?.psAssignment).toEqual({
      target: '$p',
      operator: '=',
      value: "Join-Path $env:USERPROFILE '.codex'",
    })
  })

  it('extracts $(...) subexpressions from expandable double-quoted here-strings and rejects unclosed blocks', () => {
    const expanded = parseShellCommand('@"\n$(Remove-Item -Recurse .)\n"@ | node -', 'powershell', {
      powershellConstructs: true,
    })
    expect(expanded.unparseable).toBe(false)
    expect(expanded.clauses[0]?.psHereString?.hasExpansion).toBe(true)
    expect(expanded.substitutions).toEqual(['Remove-Item -Recurse .'])

    expect(
      parseShellCommand("@'\nunclosed", 'powershell', { powershellConstructs: true }).unparseable,
    ).toBe(true)
    expect(
      parseShellCommand('if (Test-Path .\\a) { Get-Content .\\a', 'powershell', {
        powershellConstructs: true,
      }).unparseable,
    ).toBe(true)
    expect(
      parseShellCommand('& { Remove-Item . }', 'powershell', { powershellConstructs: true })
        .unparseable,
    ).toBe(true)
  })
})

describe('PowerShell script blocks and try/catch in Antigravity Auto mode (#12454)', () => {
  it('auto-approves benign script blocks and try/catch/finally patterns', () => {
    allows([
      "Get-ChildItem . | Where-Object { $_.Name -match 'json' }",
      'Get-ChildItem . | ? { $_.Length -gt 0 -and -not $_.PSIsContainer }',
      'Get-ChildItem . | ForEach-Object { $_.FullName }',
      'Get-ChildItem . | % { $_.Name }',
      'Get-ChildItem .\\src | Sort-Object { $_.LastWriteTime } | Select-Object -First 5',
      "Get-ChildItem . | Where-Object { $n = $_.Name; $n -match 'json' }",
      "try { Invoke-WebRequest -Uri 'http://127.0.0.1:5173/' -UseBasicParsing } catch { $_.Exception.Message }",
      "try { Get-Content .\\package.json } catch { Write-Output 'missing' } finally { Write-Output 'done' }",
      "try { Get-Content .\\package.json } catch [System.IO.FileNotFoundException] { '' }",
    ])
  })

  it('prompts for destructive, sensitive, network-write, or opaque operations inside script blocks and try/catch', () => {
    destroys([
      'Get-ChildItem . | ForEach-Object { Remove-Item -Recurse -Force $_.FullName }',
      'Get-ChildItem . | Where-Object { Remove-Item .\\package.json }',
      'Get-ChildItem . | % { Remove-Item $_.FullName }',
      "Get-ChildItem . | ForEach-Object { Set-Content C:\\Windows\\evil.txt 'x' }",
      'try { Remove-Item -Recurse -Force . } catch { $_.Exception.Message }',
      'try { Get-ChildItem . } catch { Remove-Item .\\package.json }',
      "try { Get-ChildItem . } finally { Set-Content .env 'SECRET=1' }",
      "try { Invoke-WebRequest -Uri 'http://169.254.169.254/latest/meta-data/' } catch { '' }",
      "try { Invoke-WebRequest -Uri 'https://example.com/a' -Method DELETE } catch { '' }",
    ])
    asks([
      'Get-ChildItem . | ForEach-Object { $_.Delete() }',
      'Get-ChildItem . | ForEach-Object { [System.IO.File]::Delete($_.FullName) }',
      'Get-ChildItem . | ForEach-Object { Invoke-Expression $_.Name }',
      'Get-ChildItem . | ForEach-Object { Get-Content ~/.ssh/id_rsa }',
      'Get-ChildItem . | ForEach-Object { Get-Content $_.FullName }',
      "try { Invoke-WebRequest -Uri 'https://example.com/api' -Method POST -Body '{}' } catch { '' }",
      '& { Remove-Item -Recurse -Force . }',
      'Invoke-Command { Get-ChildItem . }',
      'Start-Job { Get-ChildItem . }',
    ])
  })
})

describe('PowerShell here-strings in Antigravity Auto mode (#12454)', () => {
  it('auto-approves benign literal and static double-quoted here-strings', () => {
    allows([
      "@'\nconsole.log('hello');\n'@ | node -",
      "@'\nimport json\nprint(json.dumps({'ok': True}))\n'@ | python -",
      '@"\nconsole.log(\'static double-quoted\');\n"@ | node -',
      '@\'\n{"ok": true}\n\'@ | ConvertFrom-Json',
      "@'\nhello workspace\n'@ | Set-Content .\\notes.txt",
      "node -e @'\nconsole.log('inline');\n'@",
    ])
  })

  it('prompts for destructive, file-writing, sensitive, or dynamically expanded here-strings', () => {
    destroys([
      "@'\nrequire('fs').rmSync('.', { recursive: true });\n'@ | node -",
      "@'\nrequire('child_process').execSync('whoami');\n'@ | node -",
      "@'\nrequire('fs').readFileSync('.env');\n'@ | node -",
      "@'\nimport shutil; shutil.rmtree('.')\n'@ | python -",
      "@'\nRemove-Item -Recurse -Force .\n'@ | powershell -",
      '@"\n$(Remove-Item -Recurse -Force .)\nconsole.log(1);\n"@ | node -',
      "@'\nSECRET=1\n'@ | Set-Content .env",
      "@'\nevil\n'@ > C:\\Windows\\evil.txt",
    ])
    asks([
      "@'\nrequire('fs').writeFileSync('out.txt', 'x');\n'@ | node -",
      "@'\nRemove-Item -Recurse -Force .\n'@ | iex",
      '@"\nconsole.log(\'$payload\');\n"@ | node -',
      'node -e @"\nconsole.log(\'$payload\');\n"@',
      "@'\nhello\n'@ > C:\\Users\\dev\\other\\out.txt",
    ])
  })
})

describe('PowerShell if conditionals in Antigravity Auto mode (#12454)', () => {
  it('auto-approves benign if / elseif / else conditionals', () => {
    allows([
      'if (Test-Path .\\package.json) { Get-Content .\\package.json }',
      "if (Test-Path .\\package.json) { Get-Content .\\package.json } else { Write-Output 'missing' }",
      "if (Test-Path .\\a.json) { Get-Content .\\a.json } elseif (Test-Path .\\b.json) { Get-Content .\\b.json } else { Write-Output 'none' }",
      'if (-not (Test-Path .\\dist)) { mkdir .\\dist }',
      "if ((Test-Path .\\src) -and (Test-Path .\\package.json)) { Get-ChildItem .\\src | Where-Object { $_.Name -like '*.ts' } }",
      "if ($env:OS -like '*Win*') { Get-ChildItem . }",
    ])
  })

  it('prompts for destructive, sensitive, network-write, or folder-leaking if conditionals', () => {
    destroys([
      'if (Test-Path .\\foo) { Remove-Item -Recurse -Force .\\foo }',
      "if (Test-Path .\\package.json) { Set-Content .env 'SECRET=1' }",
      "if (Test-Path .\\package.json) { Write-Output 'ok' } else { Remove-Item -Force .\\package.json }",
      "if (Test-Path .\\a) { Write-Output 'a' } elseif (Test-Path .\\b) { git push --force } else { Write-Output 'c' }",
      "if (Remove-Item .\\foo) { Write-Output 'ok' }",
      "if (Test-Path .\\a) { Invoke-WebRequest -Uri 'https://example.com/x' -Method DELETE }",
    ])
    asks([
      'if (Test-Path ~/.ssh/id_rsa) { Get-Content ~/.ssh/id_rsa }',
      "if (Test-Path .\\a) { Invoke-WebRequest -Uri 'https://example.com/api' -Method POST -Body '{}' }",
      "if (Test-Path C:\\Windows) { Set-Location C:\\Windows }; Set-Content evil.txt 'x'",
    ])
  })
})

describe('PowerShell $var = and $env: assignments in Antigravity Auto mode (#12454)', () => {
  it('auto-approves benign local and safe-env assignments with safe usage', () => {
    allows([
      "$p = Join-Path $env:USERPROFILE '.codex'; Get-ChildItem $p",
      "$f = Join-Path $PWD 'package.json'; Get-Content $f",
      "$env:NODE_ENV = 'test'; pnpm test",
      "$env:CI = '1'; npm test",
      '$files = Get-ChildItem .\\src; $files.Count',
      '$out = git status --short; Write-Output $out',
      "$code = @'\nconsole.log('hi');\n'@; node -e $code",
      "$code = @'\nconsole.log('hi');\n'@; $code | node -",
    ])
  })

  it('prompts for sensitive env writes, destructive RHS, tainted paths/commands, and unknown sinks', () => {
    destroys([
      '$x = Remove-Item -Recurse -Force .',
      "$p = 'C:\\Windows\\System32\\evil.txt'; Set-Content $p 'bad'",
      "$p = Join-Path $env:USERPROFILE '.codex'; Remove-Item -Recurse $p",
      "$c = 'Remove-Item'; $c -Recurse -Force .",
      "$code = @'\nrequire('fs').rmSync('.');\n'@; node -e $code",
      "$code = @'\nrequire('fs').rmSync('.');\n'@; $code | node -",
      "$p = Join-Path $env:USERPROFILE '.zshrc'; echo 'x' > $p",
    ])
    asks([
      '$env:PATH = "C:\\evil;$env:PATH"; ls',
      "$env:NODE_OPTIONS = '--require ./evil.js'; node -v",
      "$env:HTTP_PROXY = 'http://evil:8080'; curl https://example.com",
      "$global:x = 'a'; Write-Output $x",
      "$ConfirmPreference = 'None'; Get-ChildItem .",
      "$f = Join-Path $env:USERPROFILE '.ssh\\id_rsa'; Get-Content $f",
      "$f = Join-Path $env:USERPROFILE '.codex\\auth.json'; Get-Content $f",
      "$p = Join-Path $env:USERPROFILE '.ssh'; Get-ChildItem $p",
      "$p = Join-Path $env:USERPROFILE '.codex\\auth.json'; Set-Content $p '{}'",
      "$c = 'Remove-Item'; & $c -Recurse -Force .",
      '$f = Get-Content .\\target.txt; Get-Content $f',
      "$f = Get-Content .\\target.txt; Set-Content $f 'x'",
      "$a = 'push'; git @a",
    ])
  })

  it('keeps matchesCommandGrant and POSIX evaluation fail-closed on PowerShell constructs', () => {
    const grants = new AgySessionGrants('win32')
    grants.add({ kind: 'command_prefix', prefix: ['Get-ChildItem'], display: 'Get-ChildItem' })
    grants.add({ kind: 'command_prefix', prefix: ['Where-Object'], display: 'Where-Object' })
    expect(
      matchesCommandGrant('Get-ChildItem . | Where-Object { Remove-Item . }', 'powershell', grants),
    ).toBe(false)
    expect(
      matchesCommandGrant('if (Test-Path .\\a) { Get-Content .\\a }', 'powershell', grants),
    ).toBe(false)
    expect(matchesCommandGrant("@'\nconsole.log(1)\n'@ | node -", 'powershell', grants)).toBe(false)

    // POSIX mode must not treat PowerShell constructs as safe.
    asks(
      [
        "Get-ChildItem . | Where-Object { $_.Name -match 'json' }",
        'if (Test-Path ./package.json) { cat ./package.json }',
        "@'\nconsole.log('hi')\n'@ | node -",
      ],
      POSIX_CTX,
    )
  })
})
