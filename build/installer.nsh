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

    ; Extracts the file basename after the last backslash or slash from a Windows path.
    ; Stack input: fullPath. Stack output: fileName.
    Function kettuGetFileName
      Exch $R0 ; input path
      Push $R1 ; offset from end
      Push $R2 ; path length
      Push $R3 ; current char

      StrLen $R2 $R0
      StrCpy $R1 0
      ${DoWhile} $R1 < $R2
        IntOp $R1 $R1 + 1
        StrCpy $R3 $R0 1 -$R1
        ${if} $R3 == "\"
        ${orIf} $R3 == "/"
          IntOp $R1 $R1 - 1
          ${if} $R1 > 0
            StrCpy $R0 $R0 "" -$R1
          ${else}
            StrCpy $R0 ""
          ${endIf}
          Goto done
        ${endIf}
      ${Loop}

      done:
        Pop $R3
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    ; Resolves the executable basename for a Windows PID using QueryFullProcessImageNameW with
    ; CreateToolhelp32Snapshot fallback for elevated or protected processes.
    ; Stack input: pid. Stack output: executable basename or "".
    Function kettuGetProcessExeByPid
      Exch $R0 ; pid
      Push $R1 ; result executable basename
      Push $R2 ; process / snapshot handle
      Push $R3 ; buffer length / PROCESSENTRY32W pointer
      Push $R4 ; Win32 call status
      Push $0  ; entry pid
      Push $1  ; entry exe name / full path

      StrCpy $R1 ""
      ${if} $R0 <= 0
        Goto done
      ${endIf}

      ; PROCESS_QUERY_LIMITED_INFORMATION (0x1000) works across WoW64 and most integrity boundaries.
      System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i R0) p.R2'
      ${if} $R2 != "error"
      ${andIf} $R2 <> 0
        StrCpy $R3 512
        StrCpy $1 ""
        System::Call 'kernel32::QueryFullProcessImageNameW(p R2, i 0, w .r1, *i R3 R3) i.R4'
        System::Call 'kernel32::CloseHandle(p R2)'
        ${if} $R4 != "error"
        ${andIf} $R4 <> 0
        ${andIf} $1 != ""
          Push $1
          Call kettuGetFileName
          Pop $R1
          Goto done
        ${endIf}
      ${endIf}

      ; Fallback for protected/anti-cheat processes where OpenProcess returns ACCESS_DENIED.
      System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.R2'
      ${if} $R2 != "error"
      ${andIf} $R2 <> -1
      ${andIf} $R2 <> 0
        System::Alloc 1024
        Pop $R3
        ${if} $R3 <> 0
          ; sizeof(PROCESSENTRY32W) on 32-bit Unicode NSIS is 9*4 + 260*2 = 556 bytes.
          System::Call '*$R3(i 556)'
          System::Call 'kernel32::Process32FirstW(p R2, p R3) i.R4'
          ${DoWhile} $R4 <> 0
            System::Call '*$R3(i, i, i.r0, i, i, i, i, i, i, &w260.r1)'
            ${if} $0 = $R0
              StrCpy $R1 $1
              ${Break}
            ${endIf}
            System::Call 'kernel32::Process32NextW(p R2, p R3) i.R4'
          ${Loop}
          System::Free $R3
        ${endIf}
        System::Call 'kernel32::CloseHandle(p R2)'
      ${endIf}

      done:
        StrCpy $R0 $R1
        Pop $1
        Pop $0
        Pop $R4
        Pop $R3
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    ; Tests whether a file is currently locked against rename/delete by another process without
    ; mutating the filesystem, using CreateFileW(DELETE, share=0).
    ; Stack input: filePath. Stack output: "1" if locked (sharing/lock violation), "0" otherwise.
    Function kettuCheckFileLocked
      Exch $R0 ; file path
      Push $0  ; handle
      Push $1  ; GetLastError
      Push $2  ; result

      StrCpy $2 "0"
      ; DELETE (0x10000), dwShareMode=0 (exclusive), OPEN_EXISTING (3), FILE_ATTRIBUTE_NORMAL (0x80)
      System::Call 'kernel32::CreateFileW(w R0, i 0x10000, i 0, p 0, i 3, i 0x80, p 0) p.r0 ?e'
      Pop $1
      ${if} $0 == "error"
        ; Ignore probe failure.
      ${elseif} $0 = -1
      ${orIf} $0 = 0
        ${if} $1 = 32 ; ERROR_SHARING_VIOLATION
        ${orIf} $1 = 33 ; ERROR_LOCK_VIOLATION
          StrCpy $2 "1"
        ${endIf}
      ${else}
        System::Call 'kernel32::CloseHandle(p r0)'
      ${endIf}

      StrCpy $R0 $2
      Pop $2
      Pop $1
      Pop $0
      Exch $R0
    FunctionEnd

    ; Recursively searches $R9$R0 for the first file locked against rename/delete.
    ; Stack input: targetRoot ($R9), relativeSubpath ($R0). Stack output: locked file path or "".
    Function kettuFindLockedFileRec
      Exch $R0 ; relative subpath ("" at root)
      Exch 1
      Exch $R9 ; target root directory
      Push $R1 ; FindFirst handle
      Push $R2 ; current entry name
      Push $R3 ; search pattern / result
      Push $R4 ; probe result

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
          Push "$R9"
          Push "$R0\$R2"
          Call kettuFindLockedFileRec
          Pop $R3
          ${if} $R3 != ""
            Goto done
          ${endIf}
          Goto continue

        isNotDir:
          ${if} "$R0\$R2" == "\${UNINSTALL_FILENAME}"
            Goto continue
          ${endIf}
          Push "$R9$R0\$R2"
          Call kettuCheckFileLocked
          Pop $R4
          ${if} $R4 == "1"
            StrCpy $R3 "$R9$R0\$R2"
            Goto done
          ${endIf}

        continue:
          FindNext $R1 $R2
          Goto loop

      break:
        StrCpy $R3 ""

      done:
        FindClose $R1
        StrCpy $R0 $R3
        Pop $R4
        Pop $R3
        Pop $R2
        Pop $R1
        Pop $R9
        Exch $R0
    FunctionEnd

    ; Finds a locked file inside an installation directory, checking Kettu.exe and app.asar first.
    ; Stack input: installDir. Stack output: locked file path or "".
    Function kettuFindLockedFile
      Exch $R0 ; installDir
      Push $R1 ; probe result
      Push $R2 ; locked file path

      StrCpy $R2 ""
      ${if} $R0 == ""
        Goto done
      ${endIf}

      ${if} ${FileExists} "$R0\${APP_EXECUTABLE_FILENAME}"
        Push "$R0\${APP_EXECUTABLE_FILENAME}"
        Call kettuCheckFileLocked
        Pop $R1
        ${if} $R1 == "1"
          StrCpy $R2 "$R0\${APP_EXECUTABLE_FILENAME}"
          Goto done
        ${endIf}
      ${endIf}

      ${if} ${FileExists} "$R0\resources\app.asar"
        Push "$R0\resources\app.asar"
        Call kettuCheckFileLocked
        Pop $R1
        ${if} $R1 == "1"
          StrCpy $R2 "$R0\resources\app.asar"
          Goto done
        ${endIf}
      ${endIf}

      Push "$R0"
      Push ""
      Call kettuFindLockedFileRec
      Pop $R2

      done:
        StrCpy $R0 $R2
        Pop $R2
        Pop $R1
        Exch $R0
    FunctionEnd

    ; Queries Windows Restart Manager (rstrtmgr.dll) for processes holding handles to a file.
    ; Stack input: filePath. Stack output: formatted process list or "".
    Function kettuQueryLockingProcesses
      Exch $R0 ; filePath
      Push $R1 ; sessionKey / rgAffectedApps buffer pointer
      Push $R2 ; dwSessionHandle
      Push $R3 ; Win32 return code
      Push $R4 ; nProcInfoNeeded / filePath buffer
      Push $R5 ; nProcInfo
      Push $R6 ; rebootReasons / loop index
      Push $R7 ; current installer PID
      Push $R8 ; formatted output string
      Push $R9 ; count of listed processes
      Push $0  ; temp pointer / byte offset
      Push $1  ; entry PID
      Push $2  ; entry strAppName
      Push $3  ; entry strServiceShortName
      Push $4  ; entry executable basename
      Push $5  ; entry formatted label

      StrCpy $R8 ""
      StrCpy $R9 0
      StrCpy $R2 0
      StrCpy $R1 0

      ${if} $R0 == ""
        Goto done
      ${endIf}

      ; Start a Restart Manager session (session key buffer: 64 WCHARs = 128 bytes).
      System::Alloc 128
      Pop $R1
      ${if} $R1 = 0
        Goto done
      ${endIf}
      System::Call 'rstrtmgr::RmStartSession(*i .R2, i 0, p R1) i.R3'
      System::Free $R1
      StrCpy $R1 0
      ${if} $R3 == "error"
      ${orIf} $R3 <> 0
        Goto done
      ${endIf}

      ; Register the single target file path via a 1-element LPCWSTR array.
      System::Call '*(&w1024 R0) p.R4'
      ${if} $R4 == "error"
      ${orIf} $R4 = 0
        Goto endSession
      ${endIf}
      System::Call '*(p R4) p.r0'
      ${if} $0 == "error"
      ${orIf} $0 = 0
        System::Free $R4
        Goto endSession
      ${endIf}
      System::Call 'rstrtmgr::RmRegisterResources(i R2, i 1, p r0, i 0, p 0, i 0, p 0) i.R3'
      System::Free $0
      System::Free $R4
      ${if} $R3 == "error"
      ${orIf} $R3 <> 0
        Goto endSession
      ${endIf}

      ; Each RM_PROCESS_INFO is 668 bytes on both x86 and x64.
      StrCpy $R4 0
      StrCpy $R5 16
      StrCpy $R6 0
      System::Alloc 10688 ; 16 * 668
      Pop $R1
      ${if} $R1 = 0
        Goto endSession
      ${endIf}
      System::Call 'rstrtmgr::RmGetList(i R2, *i .R4, *i R5 R5, p R1, *i .R6) i.R3'

      ; Retry once with larger buffer on ERROR_MORE_DATA (234).
      ${if} $R3 = 234
      ${andIf} $R4 > 0
      ${andIf} $R4 <= 128
        System::Free $R1
        IntOp $R5 $R4 + 4
        IntOp $0 $R5 * 668
        System::Alloc $0
        Pop $R1
        ${if} $R1 = 0
          Goto endSession
        ${endIf}
        System::Call 'rstrtmgr::RmGetList(i R2, *i .R4, *i R5 R5, p R1, *i .R6) i.R3'
      ${endIf}

      ${if} $R3 == "error"
      ${orIf} $R3 <> 0
      ${orIf} $R5 <= 0
        Goto freeList
      ${endIf}

      System::Call 'kernel32::GetCurrentProcessId() i.R7'

      StrCpy $R6 0
      ${DoWhile} $R6 < $R5
        IntOp $0 $R6 * 668
        System::Int64Op $R1 + $0
        Pop $0
        ; RM_PROCESS_INFO: dwProcessId (+0), FILETIME (+4,+8), strAppName[256] (+12), strServiceShortName[64] (+524)
        System::Call '*$0(i.r1, i, i, &w256.r2, &w64.r3)'

        ${if} $1 > 0
        ${andIf} $1 <> $R7
          Push $1
          Call kettuGetProcessExeByPid
          Pop $4

          ${if} $4 != ""
          ${andIf} $2 != ""
          ${andIf} $2 != $4
          ${andIf} "$2.exe" != "$4"
            StrCpy $5 "$2 ($4, PID $1)"
          ${elseif} $4 != ""
            StrCpy $5 "$4 (PID $1)"
          ${elseif} $2 != ""
            StrCpy $5 "$2 (PID $1)"
          ${elseif} $3 != ""
            StrCpy $5 "$3 (PID $1)"
          ${else}
            StrCpy $5 "PID $1"
          ${endIf}

          ${if} $R9 < 5
            ${if} $R8 == ""
              StrCpy $R8 "$5"
            ${else}
              StrCpy $R8 "$R8, $5"
            ${endIf}
          ${endIf}
          IntOp $R9 $R9 + 1
        ${endIf}

        IntOp $R6 $R6 + 1
      ${Loop}

      ${if} $R9 > 5
        IntOp $0 $R9 - 5
        StrCpy $R8 "$R8 (+$0)"
      ${endIf}

      freeList:
        ${if} $R1 <> 0
          System::Free $R1
        ${endIf}

      endSession:
        System::Call 'rstrtmgr::RmEndSession(i R2)'

      done:
        StrCpy $R0 $R8
        Pop $5
        Pop $4
        Pop $3
        Pop $2
        Pop $1
        Pop $0
        Pop $R9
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

    ; Formats a localized locked-file prompt using active $LANGUAGE LCID without triggering
    ; makensis -WX missing-language LangString warnings across all bundled MUI language tables.
    ; Stack input: filePath ($R0), processList ($R1). Stack output: localized dialog text.
    Function kettuFormatLockedFileMessage
      Exch $R1 ; processList (may be "")
      Exch 1
      Exch $R0 ; filePath
      Push $R2 ; formatted message

      ${if} $R1 != ""
        ${if} $LANGUAGE == 2052
          StrCpy $R2 "无法更新 ${PRODUCT_NAME}，以下文件正被其他进程占用：$\r$\n$\r$\n文件：$R0$\r$\n进程：$R1$\r$\n$\r$\n请关闭该进程后点击“重试”继续，或点击“取消”退出。"
        ${elseif} $LANGUAGE == 1028
          StrCpy $R2 "無法更新 ${PRODUCT_NAME}，以下檔案正被其他處理程序佔用：$\r$\n$\r$\n檔案：$R0$\r$\n處理程序：$R1$\r$\n$\r$\n請關閉該處理程序後按「重試」繼續，或按「取消」結束。"
        ${else}
          StrCpy $R2 "Cannot update ${PRODUCT_NAME} because the following file is in use by another process:$\r$\n$\r$\nFile: $R0$\r$\nProcess: $R1$\r$\n$\r$\nClose this process and click Retry to continue, or click Cancel to abort."
        ${endIf}
      ${else}
        ${if} $LANGUAGE == 2052
          StrCpy $R2 "无法更新 ${PRODUCT_NAME}，以下文件正被其他进程占用：$\r$\n$\r$\n文件：$R0$\r$\n$\r$\n请关闭正在使用该文件的程序或安全软件后点击“重试”继续，或点击“取消”退出。"
        ${elseif} $LANGUAGE == 1028
          StrCpy $R2 "無法更新 ${PRODUCT_NAME}，以下檔案正被其他處理程序佔用：$\r$\n$\r$\n檔案：$R0$\r$\n$\r$\n請關閉正在使用該檔案的程式或安全軟體後按「重試」繼續，或按「取消」結束。"
        ${else}
          StrCpy $R2 "Cannot update ${PRODUCT_NAME} because the following file is locked by another process:$\r$\n$\r$\nFile: $R0$\r$\n$\r$\nClose any program or security software using this file and click Retry to continue, or click Cancel to abort."
        ${endIf}
      ${endIf}

      StrCpy $R1 $R2
      Pop $R2
      Pop $R0
      Exch $R1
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
    ; For both same-drive and cross-drive failures, inspect locked files and query Windows Restart
    ; Manager so users see which third-party process holds Kettu.exe / app.asar and can retry.
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    Push $R7
    Push $R8

    kettuUninstallRetry_${ROOT_KEY}:
      StrCpy $R6 ""
      StrCpy $R7 ""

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
      ${if} $R1 == ""
        StrCpy $R1 "$INSTDIR"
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
              StrCpy $R6 "$R4"
              DetailPrint "File is busy, aborting: $R4"
              Push "$R1"
              Push ""
              Call kettuRestoreFiles
              Pop $R4
              RMDir "$R1\._ku"
            ${endIf}
          ${endIf}
        ${endIf}

        ${if} $R0 != 0
          ${if} $R6 == ""
            Push "$R1"
            Call kettuFindLockedFile
            Pop $R6
          ${endIf}

          ${if} $R6 != ""
            Push "$R6"
            Call kettuQueryLockingProcesses
            Pop $R7
          ${else}
            ${if} ${FileExists} "$R1\${APP_EXECUTABLE_FILENAME}"
              Push "$R1\${APP_EXECUTABLE_FILENAME}"
              Call kettuQueryLockingProcesses
              Pop $R7
              ${if} $R7 != ""
                StrCpy $R6 "$R1\${APP_EXECUTABLE_FILENAME}"
              ${endIf}
            ${endIf}
            ${if} $R7 == ""
            ${andIf} ${FileExists} "$R1\resources\app.asar"
              Push "$R1\resources\app.asar"
              Call kettuQueryLockingProcesses
              Pop $R7
              ${if} $R7 != ""
                StrCpy $R6 "$R1\resources\app.asar"
              ${endIf}
            ${endIf}
          ${endIf}

          ${if} $R6 != ""
            DetailPrint "Uninstall blocked by locked file: $R6 ($R7)"
            Push "$R6"
            Push "$R7"
            Call kettuFormatLockedFileMessage
            Pop $R8
            MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$R8" IDRETRY kettuDoRetry_${ROOT_KEY}
            DetailPrint `Uninstall cancelled by user due to locked file: $R6.`
            Pop $R8
            Pop $R7
            Pop $R6
            Pop $R5
            Pop $R4
            Pop $R3
            Pop $R2
            Pop $R1
            SetErrorLevel 2
            Quit

            kettuDoRetry_${ROOT_KEY}:
              ClearErrors
              Push "${ROOT_KEY}"
              Call uninstallOldVersion
              ${if} ${Errors}
                DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
                Pop $R8
                Pop $R7
                Pop $R6
                Pop $R5
                Pop $R4
                Pop $R3
                Pop $R2
                Pop $R1
                Return
              ${endIf}
              ${if} $R0 != 0
                Goto kettuUninstallRetry_${ROOT_KEY}
              ${endIf}
          ${endIf}
        ${endIf}
      ${endIf}

    Pop $R8
    Pop $R7
    Pop $R6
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
