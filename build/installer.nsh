; Custom NSIS hooks for Kettu's Windows assisted installer.
; Included by electron-builder via nsis.include in electron-builder.yml.

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    ; Populate NSIS's compile-time install_directory_auto_append ("${APP_FILENAME}") so clicking
    ; Browse... on MUI_PAGE_DIRECTORY and picking a drive root (e.g. D:\) or custom folder
    ; (e.g. D:\Apps) automatically appends \${APP_FILENAME} instead of leaving $INSTDIR at D:\ and
    ; disabling the Install button (AllowRootDirInstall remains false for safety).
    ; Runtime defaults, registry InstallLocation, and /D= overrides still apply in initMultiUser.
    InstallDir "$LOCALAPPDATA\Programs\${APP_FILENAME}"

    ; Stages files from $R9$R0 into same-volume $R9\._ku$R0 to verify nothing is locked before
    ; running a legacy uninstaller.
    ; Stack input: targetRoot ($R9), relativeSubpath ($R0). Stack output: 0 or busy file path.
    Function kettuAtomicRMDir
      Exch $R0 ; relative subpath ("" at root)
      Exch 1
      Exch $R9 ; target root directory
      Push $R1 ; FindFirst handle
      Push $R2 ; current entry name
      Push $R3 ; return value / search pattern

      StrCpy $R3 "$R9$R0\*.*"
      FindFirst $R1 $R2 $R3

      loop:
        StrCmp $R2 "" break
        StrCmp $R2 "." continue
        StrCmp $R2 ".." continue
        ${if} $R0 == ""
        ${andIf} $R2 == "._ku"
          Goto continue
        ${endIf}

        IfFileExists "$R9$R0\$R2\*.*" isDir isNotDir

        isDir:
          ClearErrors
          CreateDirectory "$R9\._ku$R0\$R2"
          ${if} ${Errors}
            StrCpy $R3 "$R9$R0\$R2"
            Goto done
          ${endIf}

          Push "$R9"
          Push "$R0\$R2"
          Call kettuAtomicRMDir
          Pop $R3

          ${if} $R3 != 0
            Goto done
          ${endIf}

          Goto continue

        isNotDir:
          ; Leave the uninstaller binary in place in case TryInPlace needs to execute it.
          ${if} "$R0\$R2" == "\${UNINSTALL_FILENAME}"
            Goto continue
          ${endIf}

          ClearErrors
          Rename "$R9$R0\$R2" "$R9\._ku$R0\$R2"
          ${if} ${Errors}
            StrCpy $R3 "$R9$R0\$R2"
            Goto done
          ${endIf}

        continue:
          FindNext $R1 $R2
          Goto loop

      break:
        StrCpy $R3 0

      done:
        FindClose $R1
        StrCpy $R0 $R3
        Pop $R3
        Pop $R2
        Pop $R1
        Pop $R9
        Exch $R0
    FunctionEnd

    ; Restores files moved by kettuAtomicRMDir from $R9\._ku back into $R9 and removes empty
    ; staging subdirectories bottom-up without ever using RMDir /r on non-empty folders.
    ; Stack input: targetRoot ($R9), relativeSubpath ($R0). Stack output: 0.
    Function kettuRestoreFiles
      Exch $R0 ; relative subpath
      Exch 1
      Exch $R9 ; target root directory
      Push $R1 ; FindFirst handle
      Push $R2 ; current entry name
      Push $R3 ; search pattern / recursion result

      StrCpy $R3 "$R9\._ku$R0\*.*"
      FindFirst $R1 $R2 $R3

      loop:
        StrCmp $R2 "" break
        StrCmp $R2 "." continue
        StrCmp $R2 ".." continue

        IfFileExists "$R9\._ku$R0\$R2\*.*" isDir isNotDir

        isDir:
          CreateDirectory "$R9$R0\$R2"
          Push "$R9"
          Push "$R0\$R2"
          Call kettuRestoreFiles
          Pop $R3
          RMDir "$R9\._ku$R0\$R2"
          Goto continue

        isNotDir:
          Rename "$R9\._ku$R0\$R2" "$R9$R0\$R2"

        continue:
          FindNext $R1 $R2
          Goto loop

      break:
        StrCpy $R0 0
        FindClose $R1
        Pop $R3
        Pop $R2
        Pop $R1
        Pop $R9
        Exch $R0
    FunctionEnd

    ; Reads a 2-byte little-endian unsigned integer from the open file handle on the stack.
    ; Stack input: fileHandle. Stack output: value (0..65535) or -1 on error.
    Function kettuReadU16LE
      Exch $R0 ; file handle
      Push $R1 ; low byte
      Push $R2 ; high byte

      ClearErrors
      FileReadByte $R0 $R1
      ${if} ${Errors}
        StrCpy $R0 -1
        Goto done
      ${endIf}
      FileReadByte $R0 $R2
      ${if} ${Errors}
        StrCpy $R0 -1
        Goto done
      ${endIf}

      IntOp $R2 $R2 << 8
      IntOp $R0 $R1 | $R2

      done:
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    ; Reads a 4-byte little-endian integer from the open file handle on the stack.
    ; Stack input: fileHandle. Stack output: value or -1 on error.
    Function kettuReadU32LE
      Exch $R0 ; file handle
      Push $R1 ; low 16 bits
      Push $R2 ; high 16 bits

      Push $R0
      Call kettuReadU16LE
      Pop $R1
      ${if} $R1 < 0
        StrCpy $R0 -1
        Goto done
      ${endIf}

      Push $R0
      Call kettuReadU16LE
      Pop $R2
      ${if} $R2 < 0
        StrCpy $R0 -1
        Goto done
      ${endIf}

      IntOp $R2 $R2 << 16
      IntOp $R0 $R1 | $R2

      done:
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    ; Validates that the extracted Windows executable exists, has valid DOS "MZ" and PE\0\0
    ; headers, and is at least as large as the end of every section in its PE section table.
    ; Prevents silent 0-byte or truncated extractions from finishing and triggering Windows'
    ; ERROR_BAD_EXE_FORMAT ("This app can't run on your PC") dialog on launch.
    ; Stack input: path to .exe. Stack output: "ok" or "fail".
    Function kettuVerifyInstalledExe
      Exch $R0 ; exe path
      Push $R1 ; file handle
      Push $R2 ; file size
      Push $R3 ; e_lfanew / loop counter
      Push $R4 ; numSections / temp
      Push $R5 ; section table offset / sizeOfOptionalHeader
      Push $R6 ; section offset / sizeOfRawData
      Push $R7 ; pointerToRawData / section end
      Push $R8 ; result ("ok" or "fail")

      StrCpy $R8 "fail"
      StrCpy $R1 ""

      IfFileExists "$R0" 0 done
      ClearErrors
      FileOpen $R1 "$R0" r
      ${if} ${Errors}
        StrCpy $R1 ""
        Goto done
      ${endIf}

      ; Must be at least 1 MiB (Electron main executables are > 100 MiB); rejects 0-byte/stubs.
      ClearErrors
      FileSeek $R1 0 END $R2
      ${if} ${Errors}
      ${orIf} $R2 < 1048576
        Goto done
      ${endIf}

      ; Verify DOS "MZ" magic (0x4D, 0x5A -> little-endian 0x5A4D = 23117) at offset 0.
      FileSeek $R1 0 SET
      Push $R1
      Call kettuReadU16LE
      Pop $R3
      ${if} $R3 != 23117
        Goto done
      ${endIf}

      ; Read e_lfanew at offset 0x3C (60).
      FileSeek $R1 60 SET
      Push $R1
      Call kettuReadU32LE
      Pop $R3
      ${if} $R3 < 64
        Goto done
      ${endIf}
      IntOp $R4 $R3 + 24
      ${if} $R4 < 0
      ${orIf} $R4 > $R2
        Goto done
      ${endIf}

      ; Verify PE\0\0 signature (0x00004550 = 17744) at e_lfanew.
      FileSeek $R1 $R3 SET
      Push $R1
      Call kettuReadU32LE
      Pop $R4
      ${if} $R4 != 17744
        Goto done
      ${endIf}

      ; Read NumberOfSections at e_lfanew + 6.
      IntOp $R6 $R3 + 6
      FileSeek $R1 $R6 SET
      Push $R1
      Call kettuReadU16LE
      Pop $R4
      ${if} $R4 < 1
      ${orIf} $R4 > 96
        Goto done
      ${endIf}

      ; Read SizeOfOptionalHeader at e_lfanew + 20.
      IntOp $R6 $R3 + 20
      FileSeek $R1 $R6 SET
      Push $R1
      Call kettuReadU16LE
      Pop $R5
      ${if} $R5 < 96
        Goto done
      ${endIf}

      ; Section table starts at e_lfanew + 24 + SizeOfOptionalHeader; each header is 40 bytes.
      IntOp $R5 $R3 + $R5
      IntOp $R5 $R5 + 24
      IntOp $R6 $R4 * 40
      IntOp $R7 $R5 + $R6
      ${if} $R7 < 0
      ${orIf} $R7 > $R2
        Goto done
      ${endIf}

      ; Confirm every section with raw data lies completely within the file size.
      StrCpy $R3 0
      ${DoWhile} $R3 < $R4
        IntOp $R6 $R3 * 40
        IntOp $R6 $R5 + $R6
        IntOp $R6 $R6 + 16 ; SizeOfRawData (+16) followed by PointerToRawData (+20)
        FileSeek $R1 $R6 SET

        Push $R1
        Call kettuReadU32LE
        Pop $R6 ; SizeOfRawData

        Push $R1
        Call kettuReadU32LE
        Pop $R7 ; PointerToRawData

        ${if} $R6 < 0
        ${orIf} $R7 < 0
          Goto done
        ${endIf}

        ${if} $R6 > 0
          IntOp $R7 $R7 + $R6
          ${if} $R7 < 0
          ${orIf} $R7 > $R2
            Goto done
          ${endIf}
        ${endIf}

        IntOp $R3 $R3 + 1
      ${Loop}

      StrCpy $R8 "ok"

      done:
        ${if} $R1 != ""
          FileClose $R1
        ${endIf}
        StrCpy $R0 $R8
        Pop $R8
        Pop $R7
        Pop $R6
        Pop $R5
        Pop $R4
        Pop $R3
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd
  !else
    ; Same-volume atomic file staging for non-C-drive uninstalls during --updated.
    ; Upstream un.atomicRMDir moves files into $PLUGINSDIR\old-install (usually on C: %TEMP%),
    ; which fails across volumes with ERROR_NOT_SAME_DEVICE when $INSTDIR is on D:/E:/etc.
    Function un.kettuAtomicRMDir
      Exch $R0 ; relative subpath ("" at root)
      Push $R1 ; FindFirst handle
      Push $R2 ; current entry name
      Push $R3 ; return value / search pattern

      StrCpy $R3 "$INSTDIR$R0\*.*"
      FindFirst $R1 $R2 $R3

      loop:
        StrCmp $R2 "" break
        StrCmp $R2 "." continue
        StrCmp $R2 ".." continue
        ${if} $R0 == ""
        ${andIf} $R2 == "._ku"
          Goto continue
        ${endIf}

        IfFileExists "$INSTDIR$R0\$R2\*.*" isDir isNotDir

        isDir:
          ClearErrors
          CreateDirectory "$INSTDIR\._ku$R0\$R2"
          ${if} ${Errors}
            StrCpy $R3 "$INSTDIR$R0\$R2"
            Goto done
          ${endIf}

          Push "$R0\$R2"
          Call un.kettuAtomicRMDir
          Pop $R3

          ${if} $R3 != 0
            Goto done
          ${endIf}

          Goto continue

        isNotDir:
          ClearErrors
          Rename "$INSTDIR$R0\$R2" "$INSTDIR\._ku$R0\$R2"

          ; Ignore errors when renaming the uninstaller binary itself (if executed in-place).
          ${if} "$R0\$R2" == "\${UNINSTALL_FILENAME}"
            ClearErrors
          ${endIf}

          ${if} ${Errors}
            StrCpy $R3 "$INSTDIR$R0\$R2"
            Goto done
          ${endIf}

        continue:
          FindNext $R1 $R2
          Goto loop

      break:
        StrCpy $R3 0

      done:
        FindClose $R1
        StrCpy $R0 $R3
        Pop $R3
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    ; Restores files moved by un.kettuAtomicRMDir from $INSTDIR\._ku back into $INSTDIR.
    Function un.kettuRestoreFiles
      Exch $R0 ; relative subpath
      Push $R1 ; FindFirst handle
      Push $R2 ; current entry name
      Push $R3 ; search pattern / recursion result

      StrCpy $R3 "$INSTDIR\._ku$R0\*.*"
      FindFirst $R1 $R2 $R3

      loop:
        StrCmp $R2 "" break
        StrCmp $R2 "." continue
        StrCmp $R2 ".." continue

        IfFileExists "$INSTDIR\._ku$R0\$R2\*.*" isDir isNotDir

        isDir:
          CreateDirectory "$INSTDIR$R0\$R2"
          Push "$R0\$R2"
          Call un.kettuRestoreFiles
          Pop $R3
          RMDir "$INSTDIR\._ku$R0\$R2"
          Goto continue

        isNotDir:
          Rename "$INSTDIR\._ku$R0\$R2" "$INSTDIR$R0\$R2"

        continue:
          FindNext $R1 $R2
          Goto loop

      break:
        StrCpy $R0 0
        FindClose $R1
        Pop $R3
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd
  !endif
!macroend

!macro preInit
  !ifndef BUILD_UNINSTALLER
    ; installer.nsi calls SetOutPath $INSTDIR at the start of .onInit before initMultiUser.
    ; Because customHeader sets InstallDir so Browse auto-appends \${APP_FILENAME}, that early
    ; SetOutPath eagerly creates the default per-user directory on C:. Switch CWD away and remove
    ; it only if empty (RMDir without /r) so cancelling, picking All Users, or installing on
    ; another drive never leaves an orphaned empty folder on C:.
    ${if} "$INSTDIR" == "$LOCALAPPDATA\Programs\${APP_FILENAME}"
      SetOutPath $TEMP
      RMDir "$INSTDIR"
      ClearErrors
    ${endIf}
  !endif
!macroend

!macro customRemoveFiles
  ${if} ${isUpdated}
    InitPluginsDir

    ; Compare drive prefix of $INSTDIR vs $PLUGINSDIR (case-insensitive).
    ; UNC paths start with "\\" so $R3 != ":" and also take the same-volume staging branch.
    StrCpy $R1 "$INSTDIR" 2
    StrCpy $R2 "$PLUGINSDIR" 2
    StrCpy $R3 "$R1" 1 1

    ${if} $R3 == ":"
    ${andIf} $R1 == $R2
      ; Same drive: keep upstream un.atomicRMDir / un.restoreFiles behavior (and keep both
      ; upstream functions referenced under makensis -WX).
      CreateDirectory "$PLUGINSDIR\old-install"

      Push ""
      Call un.atomicRMDir
      Pop $R0

      ${if} $R0 != 0
        DetailPrint "File is busy, aborting: $R0"

        Push ""
        Call un.restoreFiles
        Pop $R0

        Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
      ${endIf}
    ${elseif} ${FileExists} "$INSTDIR\*.*"
      ; Different drive / volume: stage inside $INSTDIR\._ku on the same volume so Win32
      ; MoveFileW succeeds without ERROR_NOT_SAME_DEVICE while keeping atomic busy-file rollback.
      ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        RMDir /r "$INSTDIR\._ku"
      ${endIf}

      ClearErrors
      CreateDirectory "$INSTDIR\._ku"
      ${if} ${Errors}
        Abort `Can't create staging directory in "$INSTDIR".`
      ${endIf}

      Push ""
      Call un.kettuAtomicRMDir
      Pop $R0

      ${if} $R0 != 0
        DetailPrint "File is busy, aborting: $R0"

        Push ""
        Call un.kettuRestoreFiles
        Pop $R0
        RMDir "$INSTDIR\._ku"

        Abort `Can't rename "$INSTDIR" files for update.`
      ${endIf}
    ${endIf}
  ${endIf}

  ; Move out of $INSTDIR so it can be removed completely.
  SetOutPath $TEMP
  RMDir /r $INSTDIR
!macroend

!macro _kettuHandleUninstallResult ROOT_KEY
  ${if} ${Errors}
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return
  ${endIf}

  ${if} $R0 != 0
    ; Legacy Kettu uninstallers (<= v0.1.61) always stage into C: %TEMP% ($PLUGINSDIR\old-install)
    ; when invoked with --updated, failing across drives with exit code 2 (ERROR_NOT_SAME_DEVICE).
    ; If the previous installation lives on another drive, verify no files are locked via
    ; same-volume staging inside <oldDir>\._ku, then re-run the legacy uninstaller without
    ; --updated. Kettu does not define DELETE_APP_DATA_ON_UNINSTALL, so omitting --updated
    ; preserves AppData while skipping the broken cross-drive Rename.
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5

    !insertmacro readReg $R1 "${ROOT_KEY}" "${INSTALL_REGISTRY_KEY}" InstallLocation
    !insertmacro readReg $R2 "${ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${if} $R2 == ""
      !ifdef UNINSTALL_REGISTRY_KEY_2
        !insertmacro readReg $R2 "${ROOT_KEY}" "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
      !endif
    ${endIf}
    !insertmacro GetInQuotes $R3 "$R2"
    ${if} $R1 == ""
    ${andIf} $R3 != ""
      Push $R3
      Call GetFileParent
      Pop $R1
    ${endIf}

    ${if} $R1 != ""
    ${andIf} ${FileExists} "$R1\*.*"
      StrCpy $R4 "$R1" 2
      StrCpy $R5 "$PLUGINSDIR" 2
      StrCpy $0 "$R4" 1 1

      ${if} $0 != ":"
      ${orIf} $R4 != $R5
        ${if} ${FileExists} "$R1\${APP_EXECUTABLE_FILENAME}"
          RMDir /r "$R1\._ku"
        ${endIf}

        ClearErrors
        CreateDirectory "$R1\._ku"
        ${ifNot} ${Errors}
          Push "$R1"
          Push ""
          Call kettuAtomicRMDir
          Pop $R4

          ${if} $R4 == 0
            ${if} $installMode == "CurrentUser"
            ${orIf} "${ROOT_KEY}" == "HKEY_CURRENT_USER"
              StrCpy $0 "/currentuser"
            ${else}
              StrCpy $0 "/allusers"
            ${endIf}

            ${if} $isTryToKeepShortcuts == "true"
              !insertmacro readReg $R5 "${ROOT_KEY}" "${INSTALL_REGISTRY_KEY}" KeepShortcuts
              ${if} $R5 == "true"
              ${andIf} ${FileExists} "$appExe"
                StrCpy $0 "$0 --keep-shortcuts"
              ${endIf}
            ${endIf}

            ${if} ${isDeleteAppData}
              StrCpy $0 "$0 --delete-app-data"
            ${endIf}

            ClearErrors
            ExecWait '"$PLUGINSDIR\old-uninstaller.exe" /S /KEEP_APP_DATA $0 _?=$R1' $R0
            ${if} ${Errors}
            ${andIf} $R3 != ""
              ClearErrors
              ExecWait '"$R3" /S /KEEP_APP_DATA $0 _?=$R1' $R0
            ${endIf}

            ${if} $R0 != 0
              Push "$R1"
              Push ""
              Call kettuRestoreFiles
              Pop $R4
              RMDir "$R1\._ku"
            ${endIf}
          ${else}
            DetailPrint "File is busy, aborting: $R4"
            Push "$R1"
            Push ""
            Call kettuRestoreFiles
            Pop $R4
            RMDir "$R1\._ku"
          ${endIf}
        ${endIf}
      ${endIf}
    ${endIf}

    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
  ${endIf}

  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${endIf}
!macroend

!macro customUnInstallCheck
  !insertmacro _kettuHandleUninstallResult SHELL_CONTEXT
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro _kettuHandleUninstallResult HKEY_CURRENT_USER
!macroend

!macro customInstall
  ; Verify the extracted application binary and archive before finalizing shortcuts and relaunch.
  ; Nsis7z::Extract does not reliably set NSIS's error flag on disk-full or interrupted writes,
  ; which could otherwise leave a 0-byte or truncated Kettu.exe on disk and fail at launch with
  ; Windows' ERROR_BAD_EXE_FORMAT banner.
  Push "$appExe"
  Call kettuVerifyInstalledExe
  Pop $R0

  ${if} $R0 == "ok"
    ${if} ${FileExists} "$INSTDIR\resources\app.asar"
      ClearErrors
      FileOpen $R1 "$INSTDIR\resources\app.asar" r
      ${ifNot} ${Errors}
        FileSeek $R1 0 END $R2
        FileClose $R1
        ${if} $R2 <= 0
          StrCpy $R0 "fail"
        ${endIf}
      ${else}
        StrCpy $R0 "fail"
      ${endIf}
    ${else}
      StrCpy $R0 "fail"
    ${endIf}
  ${endIf}

  ${if} $R0 != "ok"
    DetailPrint "Installation integrity check failed for $appExe"
    ${if} $keepShortcuts == "false"
      !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
        WinShell::UninstShortcut "$newDesktopLink"
        Delete "$newDesktopLink"
      !endif
      !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
        WinShell::UninstShortcut "$newStartMenuLink"
        Delete "$newStartMenuLink"
      !endif
      DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"
      !ifdef UNINSTALL_REGISTRY_KEY_2
        DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"
      !endif
      DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"
    ${endIf}
    MessageBox MB_OK|MB_ICONSTOP "$(decompressionFailed)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${endIf}

  ; When updating in place with keepShortcuts=true, electron-builder skips recreating shortcuts
  ; whose filename did not change. Refresh the Start Menu shortcut and any existing Desktop
  ; shortcut so their target executable, working directory, icon, and AppUserModelId stay in sync
  ; with the newly installed binary.
  SetOutPath "$INSTDIR"

  ${if} $keepShortcuts == "true"
    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    !endif

    !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
      ${ifNot} ${isNoDesktopShortcut}
        ${if} ${FileExists} "$newDesktopLink"
          CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
          ClearErrors
          WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
        ${endIf}
      ${endIf}
    !endif
  ${endIf}

  ; In per-machine mode, electron-builder uninstalls any previous per-user copy via
  ; uninstallOldVersion HKEY_CURRENT_USER. Because installUtil.nsh checks FileExists "$appExe"
  ; (the per-machine path), it can pass --keep-shortcuts to the per-user uninstaller, leaving
  ; broken per-user shortcuts pointing at the removed per-user executable. Remove those stale links.
  !ifndef INSTALL_MODE_PER_ALL_USERS
    !ifndef ONE_CLICK
      ${if} $installMode == "all"
      ${andIf} $hasPerUserInstallation == "1"
        SetShellVarContext current
        !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
          ${if} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
            WinShell::UninstShortcut "$DESKTOP\${SHORTCUT_NAME}.lnk"
            Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
          ${endIf}
        !endif
        !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
          !ifdef MENU_FILENAME
            ${if} ${FileExists} "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
              WinShell::UninstShortcut "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
              Delete "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
              RMDir "$SMPROGRAMS\${MENU_FILENAME}"
            ${endIf}
          !else
            ${if} ${FileExists} "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
              WinShell::UninstShortcut "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
              Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
            ${endIf}
          !endif
        !endif
        SetShellVarContext all
      ${endIf}
    !endif
  !endif

  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'

  ; Launch the freshly installed executable directly rather than through the Start Menu .lnk.
  ; Passing --updated to a .lnk via StdUtils.ExecShellAsUser can fail or resolve a stale target
  ; on Windows, leaving the app closed after a silent update.
  StrCpy $launchLink "$appExe"
!macroend
