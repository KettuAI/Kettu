import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  WIN32_ERROR_CANCELLED,
  WIN32_ERROR_ELEVATION_REQUIRED,
  buildNsisArgs,
  isWindowsCancelError,
  isWindowsElevationRequired,
  runWindowsInstaller,
  type WindowsSpawn,
} from './windows-installer'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

function makeChildProcess(): ChildProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    unref: vi.fn(),
  }) as unknown as ChildProcess & EventEmitter
}

describe('buildNsisArgs', () => {
  it('places /D= as the final argument after --package-file= as required by NSIS', () => {
    const args = buildNsisArgs({
      isSilent: true,
      isForceRunAfter: true,
      installDirectory: 'D:\\Program Files\\Kettu',
      packagePath: 'C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\app-64.7z',
    })
    expect(args).toEqual([
      '--updated',
      '/S',
      '--force-run',
      '--package-file=C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\app-64.7z',
      '/D=D:\\Program Files\\Kettu',
    ])
  })

  it('trims trailing separators from normal install directories while preserving bare drive roots', () => {
    expect(
      buildNsisArgs({
        isSilent: false,
        isForceRunAfter: false,
        installDirectory: 'D:\\Apps\\Kettu\\\\',
      }),
    ).toEqual(['--updated', '/D=D:\\Apps\\Kettu'])

    expect(
      buildNsisArgs({
        isSilent: false,
        isForceRunAfter: false,
        installDirectory: 'D:\\',
      }),
    ).toEqual(['--updated', '/D=D:\\'])

    expect(
      buildNsisArgs({
        isSilent: true,
        isForceRunAfter: false,
        installDirectory: '   ',
      }),
    ).toEqual(['--updated', '/S'])
  })
})

describe('runWindowsInstaller', () => {
  it('launches direct installer with /D= last for writable non-C directories', async () => {
    const calls: { command: string; args: readonly string[] }[] = []
    const spawn: WindowsSpawn = (command, args) => {
      calls.push({ command, args })
      const child = makeChildProcess()
      queueMicrotask(() => child.emit('spawn'))
      return child
    }

    const result = await runWindowsInstaller({
      installerPath: 'C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\Kettu-setup.exe',
      isSilent: true,
      isForceRunAfter: true,
      isAdminRightsRequired: false,
      installDirectory: 'D:\\Apps\\Kettu\\',
      packagePath: 'C:\\Temp\\app.7z',
      canWriteDir: async () => true,
      spawn,
    })

    expect(result).toEqual({ kind: 'launched', elevated: false })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args.at(-1)).toBe('/D=D:\\Apps\\Kettu')
  })

  it('propagates the spawned NSIS child PID on direct launch for update handoff tracking', async () => {
    const spawn: WindowsSpawn = () => {
      const child = Object.assign(makeChildProcess(), { pid: 7890 })
      queueMicrotask(() => child.emit('spawn'))
      return child
    }

    const result = await runWindowsInstaller({
      installerPath:
        'C:\\Users\\me\\AppData\\Local\\kettu-updater\\pending\\Kettu-0.1.76-x64-setup.exe',
      isSilent: true,
      isForceRunAfter: true,
      isAdminRightsRequired: false,
      installDirectory: 'C:\\Users\\me\\AppData\\Local\\Programs\\Kettu',
      canWriteDir: async () => true,
      spawn,
    })

    expect(result).toEqual({ kind: 'launched', elevated: false, pid: 7890 })
  })

  it('falls back to elevate.exe when direct spawn requires elevation and reports UAC cancellation', async () => {
    let attempt = 0
    const onAwaitingHostConfirmation = vi.fn()
    const spawn: WindowsSpawn = () => {
      attempt += 1
      const child = makeChildProcess()
      if (attempt === 1) {
        queueMicrotask(() =>
          child.emit('error', Object.assign(new Error('requires elevation'), { code: 'EACCES' })),
        )
      } else {
        queueMicrotask(() => child.emit('close', WIN32_ERROR_CANCELLED))
      }
      return child
    }

    const result = await runWindowsInstaller({
      installerPath: 'C:\\Temp\\Kettu-setup.exe',
      isSilent: true,
      isForceRunAfter: true,
      isAdminRightsRequired: false,
      installDirectory: 'D:\\Kettu',
      resourcesPath: 'D:\\Kettu\\resources',
      canWriteDir: async () => true,
      onAwaitingHostConfirmation,
      spawn,
    })

    expect(onAwaitingHostConfirmation).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      kind: 'cancelled',
      code: 'host_confirmation_cancelled',
      exitCode: WIN32_ERROR_CANCELLED,
    })
  })

  it('recognizes Win32 elevation and cancellation errors', () => {
    expect(isWindowsElevationRequired({ errno: WIN32_ERROR_ELEVATION_REQUIRED })).toBe(true)
    expect(isWindowsCancelError(null, WIN32_ERROR_CANCELLED)).toBe(true)
    expect(isWindowsCancelError(new Error('operation was canceled by user'))).toBe(true)
  })
})

describe('Windows NSIS non-C-drive installer invariants', () => {
  const installerNsh = readFileSync(resolve(REPO_ROOT, 'build/installer.nsh'), 'utf8')
  const builderPatch = readFileSync(
    resolve(REPO_ROOT, 'patches/app-builder-lib@26.18.0.patch'),
    'utf8',
  )

  it('sets compile-time InstallDir without trailing backslash and cleans eager empty folder in preInit', () => {
    const match = installerNsh.match(/InstallDir\s+"([^"]+)"/)
    expect(match).not.toBeNull()
    expect(match![1]).toBe('$LOCALAPPDATA\\Programs\\${APP_FILENAME}')
    expect(match![1]!.endsWith('\\')).toBe(false)

    const preInitMatch = installerNsh.match(/!macro preInit([\s\S]*?)!macroend/)
    expect(preInitMatch).not.toBeNull()
    expect(preInitMatch![1]).toContain('RMDir "$INSTDIR"')
    expect(preInitMatch![1]).not.toMatch(/RMDir\s+\/r/)
  })

  it('handles cross-drive atomic uninstalls on the same volume and recovers legacy uninstallers', () => {
    expect(installerNsh).toContain('!macro customRemoveFiles')
    expect(installerNsh).toContain('Call un.atomicRMDir')
    expect(installerNsh).toContain('Call un.restoreFiles')
    expect(installerNsh).toContain('Call un.kettuAtomicRMDir')
    expect(installerNsh).toContain('Call un.kettuRestoreFiles')
    expect(installerNsh).toContain('!macro customUnInstallCheck')
    expect(installerNsh).toContain('!macro customUnInstallCheckCurrentUser')
  })

  it('verifies extracted PE completeness and app.asar before finishing installation', () => {
    expect(installerNsh).toContain('Function kettuVerifyInstalledExe')
    expect(installerNsh).toContain('Call kettuVerifyInstalledExe')
    expect(installerNsh).toContain('$INSTDIR\\resources\\app.asar')
    expect(installerNsh).toContain('$(decompressionFailed)')
  })

  it('patches app-builder-lib to strip trailing slashes and extract on the target drive', () => {
    expect(builderPatch).toContain('templates/nsis/assistedInstaller.nsh')
    expect(builderPatch).toContain('templates/nsis/include/extractAppPackage.nsh')
    expect(builderPatch).toContain('templates/nsis/include/installUtil.nsh')
    expect(builderPatch).toContain('Function _ebMoveExtractedDir')
    expect(builderPatch).toContain('$INSTDIR\\._app-64.${COMPRESSION_METHOD}')
    expect(builderPatch).toContain('$OUTDIR\\._7z')
  })

  it('detects locked files via CreateFileW and Windows Restart Manager in NSIS uninstall recovery', () => {
    expect(installerNsh).toContain('Function kettuCheckFileLocked')
    expect(installerNsh).toContain('kernel32::CreateFileW(')
    expect(installerNsh).toContain('Function kettuFindLockedFile')
    expect(installerNsh).toContain('Function kettuFindLockedFileRec')
    expect(installerNsh).toContain('Function kettuGetProcessExeByPid')
    expect(installerNsh).toContain('kernel32::QueryFullProcessImageNameW(')
    expect(installerNsh).toContain('kernel32::CreateToolhelp32Snapshot(')
    expect(installerNsh).toContain('Function kettuQueryLockingProcesses')
    expect(installerNsh).toContain('rstrtmgr::RmStartSession(')
    expect(installerNsh).toContain('rstrtmgr::RmRegisterResources(')
    expect(installerNsh).toContain('rstrtmgr::RmGetList(')
    expect(installerNsh).toContain('rstrtmgr::RmEndSession(')
    // RM_PROCESS_INFO is 668 bytes on both x86 and x64; ERROR_MORE_DATA is 234.
    expect(installerNsh).toContain('10688 ; 16 * 668')
    expect(installerNsh).toContain('${if} $R3 = 234')
    expect(installerNsh).toContain('Function kettuFormatLockedFileMessage')
    // Runtime $LANGUAGE check avoids makensis -WX missing-language LangString warnings.
    expect(installerNsh).toContain('${if} $LANGUAGE == 2052')
    expect(installerNsh).toContain('${elseif} $LANGUAGE == 1028')
    expect(installerNsh).not.toMatch(/^\s*LangString\s+/m)

    const handleMacro = installerNsh.match(
      /!macro _kettuHandleUninstallResult ROOT_KEY([\s\S]*?)!macroend/,
    )
    expect(handleMacro).not.toBeNull()
    const body = handleMacro![1]!
    expect(body).toContain('Call kettuFindLockedFile')
    expect(body).toContain('Call kettuQueryLockingProcesses')
    expect(body).toContain('Call kettuFormatLockedFileMessage')
    // Must not use /SD so silent --updated /S updates still display the locked-file prompt.
    expect(body).toContain('MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$R8" IDRETRY')
    expect(body).not.toMatch(/MessageBox MB_RETRYCANCEL[^\n]*\/SD/)
    // Must call uninstallOldVersion as a forward Function call, never an undefined forward macro.
    expect(body).toContain('Call uninstallOldVersion')
    expect(body).not.toContain('!insertmacro uninstallOldVersion')
  })
})
