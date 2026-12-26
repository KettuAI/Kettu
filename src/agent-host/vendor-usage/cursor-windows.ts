// Cursor's sign-in where its CLI keeps it with Windows itself: protected by DPAPI, or in the
// credential store. Read through Windows PowerShell, since Node.js reaches neither. A module of its
// own, loaded only when a Cursor user on Windows has such a sign-in: in one file with the rest of
// the host, it is what security software looks for in a password stealer (#11266).

import { spawn } from 'node:child_process'
import path from 'node:path'
import { powerShellScriptArgs } from '@shared/windows-shell'
import { t } from '../i18n'
import type { WindowsCredentialAnswer } from './cursor'
import { UsageReadError, variable, type SignInPlace } from './stored-sign-in'

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const WINDOWS_STORE_TIMEOUT_MS = 15_000
const WINDOWS_STORE_MAX_BYTES = 64 * 1024

// Both scripts use only single quotes so Windows argv quoting cannot alter them, and exchange
// secrets exclusively over stdin/stdout as ASCII base64 to avoid console codepage corruption.
const DPAPI_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  'Add-Type -AssemblyName System.Security',
  '$raw=[Console]::In.ReadToEnd().Trim()',
  '$blob=[Convert]::FromBase64String($raw)',
  '$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  "[Console]::Out.Write('OK:'+[Convert]::ToBase64String($plain))",
].join(';')

const WINDOWS_CREDENTIAL_READ_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  '$null=[Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]',
  '$req=[Console]::In.ReadToEnd()|ConvertFrom-Json',
  '$vault=New-Object Windows.Security.Credentials.PasswordVault',
  "try{$cred=$vault.Retrieve($req.resource,$req.user);$cred.RetrievePassword();[Console]::Out.Write('OK:'+[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($cred.Password)))}catch{$ex=$_.Exception;$missing=$false;while($null -ne $ex){if($ex.HResult -eq -2147023728){$missing=$true;break};$ex=$ex.InnerException};if($missing){[Console]::Out.Write('MISSING')}else{throw}}",
].join(';')

function systemPowerShell(place: SignInPlace): string {
  const root = variable(place, 'SystemRoot') ?? variable(place, 'windir') ?? 'C:\\Windows'
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^\u0020-\u007e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function runWindowsPowerShell(executable: string, script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (outcome: { ok: true; stdout: string } | { ok: false }) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (outcome.ok) resolve(outcome.stdout)
      else reject(new UsageReadError(t('usageRead.storedUnreadable')))
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, powerShellScriptArgs(script), {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      finish({ ok: false })
      return
    }
    const chunks: Buffer[] = []
    let stdoutBytes = 0
    const stop = () => {
      try {
        child.kill()
      } catch {
        // Already exited.
      }
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.unref()
    }
    timer = setTimeout(() => {
      stop()
      finish({ ok: false })
    }, WINDOWS_STORE_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > WINDOWS_STORE_MAX_BYTES) {
        stop()
        finish({ ok: false })
        return
      }
      chunks.push(chunk)
    })
    // Drain stderr without retaining or quoting it so the child never blocks on a full pipe.
    child.stderr?.resume()
    child.stdin?.on('error', () => {})
    child.stdin?.end(input, 'utf8')
    child.once('error', () => finish({ ok: false }))
    child.once('close', (code, signal) => {
      if (code === 0 && signal === null) {
        finish({ ok: true, stdout: Buffer.concat(chunks).toString('utf8') })
      } else {
        finish({ ok: false })
      }
    })
  })
}

/** Decodes the ASCII-prefixed base64 payload emitted by the Windows PowerShell secret helpers. */
export function decodePowerShellSecretResponse(
  stdout: string,
  options?: { allowMissing?: boolean },
): WindowsCredentialAnswer {
  const trimmed = stdout.replace(/^\uFEFF/, '').trim()
  if (options?.allowMissing && trimmed === 'MISSING') return { missing: true }
  if (!trimmed.startsWith('OK:')) {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  const payload = trimmed.slice(3)
  if (payload !== '' && (payload.length % 4 !== 0 || !BASE64_RE.test(payload))) {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  return { secret: Buffer.from(payload, 'base64').toString('utf8') }
}

/** Unprotects the CLI's `auth.dpapi` blob as the user who is signed in to Windows. */
export async function systemWindowsDpapiUnprotect(
  place: SignInPlace,
  base64Blob: string,
): Promise<string> {
  const stdout = await runWindowsPowerShell(
    systemPowerShell(place),
    DPAPI_UNPROTECT_SCRIPT,
    base64Blob,
  )
  const answer = decodePowerShellSecretResponse(stdout)
  if ('missing' in answer) throw new UsageReadError(t('usageRead.storedUnreadable'))
  return answer.secret
}

/** Reads the item the CLI keeps in Windows' credential store. */
export async function systemWindowsCredentialRead(
  place: SignInPlace,
  resource: string,
  user: string,
): Promise<WindowsCredentialAnswer> {
  const stdout = await runWindowsPowerShell(
    systemPowerShell(place),
    WINDOWS_CREDENTIAL_READ_SCRIPT,
    asciiJson({ resource, user }),
  )
  return decodePowerShellSecretResponse(stdout, { allowMissing: true })
}
