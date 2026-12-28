; Only the destructive install section changes; wizard/registry/uninstaller stay upstream.
; Payloads are immutable. Launcher and shortcut targets never disappear.
; installer.nsh is already loaded by the standard install section.
InitPluginsDir
Var /GLOBAL soduworkInstallOrigin
Var /GLOBAL soduworkInstallId
Var /GLOBAL soduworkStageName
Var /GLOBAL soduworkLock
Var /GLOBAL soduworkOldPointer
Var /GLOBAL soduworkLauncherBackup
; Upstream addStartMenuLink/addDesktopLink access this exact global name.
Var /GLOBAL keepShortcuts
!insertmacro soduworkSelectIndependentDirectory
StrCpy $soduWorkRoot "$INSTDIR"
System::Call 'kernel32::GetTickCount64() l .r0'
StrCpy $soduWorkStartedAt $0
StrCpy $soduworkLock 0
StrCpy $keepShortcuts "false"
StrCpy $appExe "$soduWorkRoot\${APP_EXECUTABLE_FILENAME}"
!insertmacro setLinkVars
CreateDirectory "$soduWorkRoot"
; Housekeeping maintenance holds this lock exclusively for seconds while it
; retires and deletes old payloads (size-dependent). Retry briefly so an
; installer started inside that window succeeds instead of reporting a false
; "another update is running"; a genuinely concurrent installer still fails
; closed after the window.
System::Call 'kernel32::CreateFileW(w "$soduWorkRoot\.soduwork-update.lock", i 0xC0000000, i 0, p 0, i 4, i 0, p 0) p .r0'
StrCpy $1 0
${Do}
  ${If} $0 != -1
    ${Break}
  ${EndIf}
  IntOp $1 $1 + 1
  ${If} $1 > 60
    ${Break}
  ${EndIf}
  ${If} $1 == 1
    !insertmacro soduworkLog "lock-wait"
  ${EndIf}
  Sleep 500
  System::Call 'kernel32::CreateFileW(w "$soduWorkRoot\.soduwork-update.lock", i 0xC0000000, i 0, p 0, i 4, i 0, p 0) p .r0'
${Loop}
${If} $0 == -1
  MessageBox MB_OK|MB_ICONINFORMATION "$(soduworkUpdateBusy)" /SD IDOK
  SetErrorLevel 1618
  Quit
${EndIf}
StrCpy $soduworkLock $0
!insertmacro soduworkDetectPreviousInstall
; Record legacy continuity before touching the launcher or the uninstaller.
; A retained user profile alone cannot establish ownership of the old install.
StrCpy $soduworkInstallOrigin "fresh"
${If} ${FileExists} "$appExe"
${AndIf} ${FileExists} "$soduWorkRoot\${UNINSTALL_FILENAME}"
  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
    GetFullPathName $0 "$0"
    GetFullPathName $1 "$soduWorkRoot"
    ${If} $0 == $1
      StrCpy $soduworkInstallOrigin "inherited"
    ${EndIf}
  ${EndIf}
  !ifdef SODUWORK_PREVIOUS_INSTALL_GUID
    ${If} $soduworkPreviousInstallMatched == 1
      StrCpy $soduworkInstallOrigin "inherited"
    ${EndIf}
  !endif
${EndIf}
StrCpy $installContextRoot "$soduWorkRoot"
Call WriteInstallContext
${If} ${FileExists} "$appExe"
  ; Legacy clients passed /S only: still preserve their shortcuts.
  ${If} ${Silent}
  ${OrIf} ${isUpdated}
    StrCpy $keepShortcuts "true"
  ${EndIf}
${EndIf}
!insertmacro soduworkLog "staging"
; Do not let an interrupted transaction supply the phase for this transaction.
Delete "$soduWorkRoot\.soduwork-update-phase"
Delete "$soduWorkRoot\.soduwork-update-phase.next"
; Likewise discard the previous transaction's completion snapshot before the
; first phase is published. Otherwise a new transaction can briefly render
; 100% together with its old phase while the zero-progress snapshot is written.
Delete "$soduWorkRoot\.soduwork-update-progress"
Delete "$soduWorkRoot\.soduwork-update-progress.next"
!insertmacro soduworkPhase "preparing"
!insertmacro soduWorkProgress 0 0 0
; Persist the UI language the running client supplied via the environment so
; the observer and any shortcut opened mid-transaction render the same strings.
; A missing marker (legacy installers) keeps the default Chinese strings.
ReadEnvStr $0 "SODUWORK_UPDATE_LANG"
${If} $0 != ""
  FileOpen $1 "$soduWorkRoot\.soduwork-update-locale" w
  ${IfNot} ${Errors}
    FileWrite $1 "$0"
    FileClose $1
  ${EndIf}
${EndIf}
; Refresh the launcher before extraction, including already-versioned installs.
; Older launchers can bypass the install lock. Keep the same shortcut path and
; atomically replace its bytes; never unlink the live entry point.
SetOutPath "$PLUGINSDIR"
File /oname=soduwork-rollback.ps1 "${BUILD_RESOURCES_DIR}\rollback-stage.ps1"
File /oname=soduwork-launcher.exe "${PROJECT_DIR}\.runtime\installer\SoduWorkLauncher.exe"
!macro soduworkPrepareLauncher
  ClearErrors
  CopyFiles /SILENT "$PLUGINSDIR\soduwork-launcher.exe" "$soduWorkRoot\.soduwork-launcher.next"
  ${If} ${Errors}
    !insertmacro soduworkLog "launcher-prepare-failed"
    Goto installFailed
  ${EndIf}
!macroend
!macro soduworkMarkLauncher
  ClearErrors
  FileOpen $0 "$soduWorkRoot\.soduwork-launcher" w
  FileWrite $0 "1"
  FileClose $0
  ${If} ${Errors}
    !insertmacro soduworkLog "launcher-marker-write-failed"
    Goto installFailed
  ${EndIf}
!macroend
StrCpy $soduworkFreshEntry 1
${If} ${FileExists} "$appExe"
  StrCpy $soduworkFreshEntry 0
  !insertmacro soduworkPrepareLauncher
  ; Preserve the original pre-versioned application across launcher refreshes.
  StrCpy $soduworkLauncherBackup "$soduWorkRoot\SoduWork.previous.exe"
  ${If} ${FileExists} "$soduWorkRoot\.soduwork-launcher"
  ${OrIf} ${FileExists} "$soduWorkRoot\.soduwork-active"
  ${OrIf} ${FileExists} "$soduWorkRoot\.soduwork-previous"
    StrCpy $soduworkLauncherBackup "$soduWorkRoot\.soduwork-launcher.previous.exe"
  ${EndIf}
  !insertmacro soduworkReplaceLauncher "$appExe" "$soduWorkRoot\.soduwork-launcher.next" "$soduworkLauncherBackup"
  ${If} $0 == 0
    !insertmacro soduworkLog "launcher-swap-failed operation=$2 win32=$1"
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(soduworkLauncherUpdateFailed)" /SD IDOK
    Goto installFailed
  ${EndIf}
  !insertmacro soduworkMarkLauncher
${EndIf}
${If} ${Silent}
  ; Show a lightweight native progress window even when an old helper passed /S.
  ; Closing that window does not cancel the transaction.
  ; Run a separate observer so installer progress does not depend on a user
  ; opening the stable shortcut. Closing it never cancels the transaction.
  SetOutPath "$PLUGINSDIR"
  File /oname=soduwork-update-progress.exe "${PROJECT_DIR}\.runtime\installer\SoduWorkLauncher.exe"
  System::Call 'kernel32::SetEnvironmentVariableW(w "SODUWORK_UPDATE_ROOT", w "$soduWorkRoot")'
  Exec '"$PLUGINSDIR\soduwork-update-progress.exe" --soduwork-update-wait'
  System::Call 'kernel32::SetEnvironmentVariableW(w "SODUWORK_UPDATE_ROOT", p 0)'
${EndIf}
; Expensive IO happens in a fresh directory on the target volume.
; The stable entry is refreshed before any payload stage becomes visible.
CreateDirectory "$soduWorkRoot\.soduwork-versions"
SetOutPath "$soduWorkRoot"
GetTempFileName $soduworkStage "$soduWorkRoot\.soduwork-versions"
Delete "$soduworkStage"
System::Call 'kernel32::CreateDirectoryW(w "$soduworkStage", p 0) i .r0'
${If} $0 == 0
  Goto installFailed
${EndIf}
System::Call 'ole32::CoCreateGuid(g .r0) i .r1'
${If} $1 != 0
  RMDir "$soduworkStage"
  Goto installFailed
${EndIf}
StrCpy $soduworkStageToken $0
ClearErrors
FileOpen $0 "$soduworkStage\.soduwork-stage" w
FileWrite $0 "$soduworkStageToken"
FileClose $0
${If} ${Errors}
  Goto installFailed
${EndIf}
${GetFileName} "$soduworkStage" $soduworkStageName
SetOutPath "$soduworkStage"
StrCpy $INSTDIR "$soduworkStage"
ClearErrors
!insertmacro soduworkPhase "extracting"
!insertmacro soduWorkExtractPayload "$soduworkStage"
${If} ${Errors}
  StrCpy $INSTDIR "$soduWorkRoot"
  !insertmacro soduworkLog "native-extraction-failed"
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(soduworkExtractionFailed)" /SD IDOK
  Goto installFailed
${EndIf}
File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
StrCpy $INSTDIR "$soduWorkRoot"
${If} ${Errors}
${OrIfNot} ${FileExists} "$soduworkStage\${UNINSTALL_FILENAME}"
${OrIfNot} ${FileExists} "$soduworkStage\${APP_EXECUTABLE_FILENAME}"
${OrIfNot} ${FileExists} "$soduworkStage\resources\app.asar"
  !insertmacro soduworkLog "payload-incomplete"
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(soduworkPayloadIncomplete)" /SD IDOK
  Goto installFailed
${EndIf}
; Installation checks the Python bootstrap ZIP for existence only, as authorized.
; Other files and the default release/package verification remain unchanged.
; A failed runtime launch must not leave a previous attempt's diagnostics looking current.
Delete "$soduWorkRoot\.soduwork-update-details.json"
!insertmacro soduworkLog "verifying $soduworkStageName"
!insertmacro soduworkPhase "verifying"
; Incomplete DLL/runtime/Runner extraction cannot be mistaken for a successful install.
System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", w "1")'
nsExec::ExecToStack '"$soduworkStage\${APP_EXECUTABLE_FILENAME}" "$soduworkStage\.soduwork-verify.cjs" "$soduworkStage" "$soduWorkRoot\.soduwork-update-details.json" --installation --progress-file "$soduWorkRoot\.soduwork-update-progress" --result-log "$soduWorkRoot\.soduwork-update.log"'
Pop $0
Pop $1
System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", p 0)'
${If} $0 != 0
  !insertmacro soduworkLog "payload-verification-failed details=.soduwork-update-details.json"
  DetailPrint "$1"
  FileOpen $9 "$soduWorkRoot\.soduwork-update.log" a
  FileSeek $9 0 END
  FileWrite $9 "verifier-exit=$0$\r$\n$1$\r$\n"
  FileClose $9
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(soduworkVerificationFailed)$\r$\n$soduWorkRoot\.soduwork-update.log$\r$\n$soduWorkRoot\.soduwork-update-details.json" /SD IDOK
  Goto installFailed
${EndIf}
!insertmacro soduworkLog "payload-verification-passed details=.soduwork-update-details.json"
ClearErrors
FileOpen $0 "$soduworkStage\.soduwork-release" w
FileWrite $0 "${VERSION}"
FileClose $0
${If} ${Errors}
  !insertmacro soduworkLog "release-marker-write-failed"
  Goto installFailed
${EndIf}
!insertmacro soduworkLog "prepared"
!insertmacro soduworkPhase "activating"
!insertmacro soduWorkProgress 99 0 0
SetOutPath "$soduWorkRoot"
!ifdef UNINSTALLER_ICON
  File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"
!endif
; A first install has no live shortcuts. Publish its entry after verification.
${If} $soduworkFreshEntry == 1
  !insertmacro soduworkPrepareLauncher
  System::Call 'kernel32::MoveFileExW(w "$soduWorkRoot\.soduwork-launcher.next", w "$appExe", i 8) i .r0'
  ${If} $0 == 0
    !insertmacro soduworkLog "launcher-create-failed"
    Goto installFailed
  ${EndIf}
  StrCpy $soduworkFreshEntry 2
  !insertmacro soduworkMarkLauncher
${EndIf}
; A version switch keeps the local scheduler's installation identity. A new
; installation receives a new identity even if the user kept their profile.
!include "TextFunc.nsh"
StrCpy $6 0
${IfNot} ${FileExists} "$soduWorkRoot\.soduwork-install-id"
  System::Call 'ole32::CoCreateGuid(g .r1) i .r2'
  ${If} $2 != 0
    !insertmacro soduworkLog "install-id-create-failed"
    Goto installFailed
  ${EndIf}
  StrCpy $6 8 ; MOVEFILE_WRITE_THROUGH, never replace an unexpected file
${Else}
  ; Validate both lines before binding the on-disk ID to this registry hive.
  ; Only trim damaged trailing bytes if the existing registration agrees.
  System::Call 'kernel32::GetFileAttributesW(w "$soduWorkRoot\.soduwork-install-id") i .r0'
  IntOp $0 $0 & 0x410 ; directory or reparse point
  ${If} $0 != 0
    Goto invalidIdentity
  ${EndIf}
  ClearErrors
  FileOpen $0 "$soduWorkRoot\.soduwork-install-id" r
  FileRead $0 $1 64
  FileRead $0 $2 32
  FileSeek $0 0 END $5
  FileClose $0
  ${If} ${Errors}
    Goto invalidIdentity
  ${EndIf}
  ${TrimNewLines} "$1" $1
  ${TrimNewLines} "$2" $2
  ${If} $2 S!= "fresh"
  ${AndIf} $2 S!= "inherited"
    Goto invalidIdentity
  ${EndIf}
  StrCpy $soduworkInstallOrigin $2
  StrLen $3 $1
  ${If} $3 == 36
    StrCpy $3 "{$1}"
  ${ElseIf} $3 == 38
    StrCpy $3 $1 1
    ${If} $3 != "{"
      Goto invalidIdentity
    ${EndIf}
    StrCpy $3 $1
  ${Else}
    Goto invalidIdentity
  ${EndIf}
  System::Call 'ole32::CLSIDFromString(w r3, g .r4) i .r0'
  ${If} $0 != 0
    Goto invalidIdentity
  ${EndIf}
  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $3 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" SoduWorkInstallId
  ${If} $0 == "$soduWorkRoot"
  ${AndIf} $3 != ""
  ${AndIf} $3 S!= $1
    Goto invalidIdentity
  ${EndIf}
  ${If} $5 > 128
    ReadRegStr $4 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    StrCpy $2 "/currentuser"
    ${If} $installMode == "all"
      StrCpy $2 "/allusers"
    ${EndIf}
    ${If} $0 != "$soduWorkRoot"
    ${OrIf} $3 S!= $1
    ${OrIf} $4 != '"$soduWorkRoot\${UNINSTALL_FILENAME}" $2'
      Goto invalidIdentity
    ${EndIf}
    StrCpy $6 9 ; atomic replacement of the verified damaged marker only
  ${EndIf}
${EndIf}
StrCpy $soduworkInstallId $1
${If} $6 != 0
  ClearErrors
  FileOpen $0 "$soduworkStage\.soduwork-install-id.next" w
  FileWrite $0 "$1$\n$soduworkInstallOrigin"
  FileClose $0
  ${IfNot} ${Errors}
    System::Call 'kernel32::MoveFileExW(w "$soduworkStage\.soduwork-install-id.next", w "$soduWorkRoot\.soduwork-install-id", i r6) i .r2'
  ${Else}
    StrCpy $2 0
  ${EndIf}
  ${If} $2 == 0
    !insertmacro soduworkLog "install-id-write-failed"
    Goto installFailed
  ${EndIf}
  ${If} $6 == 8
    StrCpy $soduworkCreatedIdentity 1
  ${Else}
    !insertmacro soduworkLog "install-id-repaired"
  ${EndIf}
${EndIf}
; Move the embedded runtime just once, instead of retaining a second copy in
; every payload. Keep the previous uninstaller intact until the atomic rename.
${If} ${FileExists} "$soduWorkRoot\${UNINSTALL_FILENAME}"
  !insertmacro soduworkCopyLauncherDacl "$soduWorkRoot\${UNINSTALL_FILENAME}" "$soduworkStage\${UNINSTALL_FILENAME}"
  ${If} $0 == 0
    !insertmacro soduworkLog "uninstaller-permissions-failed win32=$1"
    Goto installFailed
  ${EndIf}
  !insertmacro soduworkMoveLauncher "$soduworkStage\${UNINSTALL_FILENAME}" "$soduWorkRoot\${UNINSTALL_FILENAME}"
${Else}
  ; A fresh install may roll back only a file that this transaction created.
  System::Call 'kernel32::MoveFileExW(w "$soduworkStage\${UNINSTALL_FILENAME}", w "$soduWorkRoot\${UNINSTALL_FILENAME}", i 8) i .r0 ?e'
  Pop $1
  StrCpy $soduworkCreatedUninstaller $0
${EndIf}
${If} $0 == 0
  !insertmacro soduworkLog "uninstaller-switch-failed win32=$1"
  Goto installFailed
${EndIf}
; Never delete the active pointer before the atomic switch.
StrCpy $soduworkOldPointer ""
${If} ${FileExists} "$soduWorkRoot\.soduwork-active"
  FileOpen $0 "$soduWorkRoot\.soduwork-active" r
  FileRead $0 $soduworkOldPointer
  FileClose $0
  CopyFiles /SILENT "$soduWorkRoot\.soduwork-active" "$soduWorkRoot\.soduwork-previous"
${EndIf}
ClearErrors
FileOpen $0 "$soduWorkRoot\.soduwork-active.next" w
FileWrite $0 "$soduworkStageName"
FileClose $0
${If} ${Errors}
  !insertmacro soduworkLog "pointer-write-failed"
  Goto installFailed
${EndIf}
System::Call 'kernel32::MoveFileExW(w "$soduWorkRoot\.soduwork-active.next", w "$soduWorkRoot\.soduwork-active", i 9) i .r0'
${If} $0 == 0
  !insertmacro soduworkLog "pointer-switch-failed"
  Goto installFailed
${EndIf}
StrCpy $soduworkStageToken "" ; the stage is now active
; Preserve the installation scope explicitly when both user and machine installs exist.
FileOpen $0 "$soduWorkRoot\.soduwork-install-mode" w
FileWrite $0 "$installMode"
FileClose $0
!insertmacro registryAddInstallInfo
; Register only the identity validated before activation.
ClearErrors
WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" SoduWorkInstallId "$soduworkInstallId"
${If} ${Errors}
  !insertmacro soduworkLog "uninstall-recovery-id-unavailable"
${EndIf}
!insertmacro addStartMenuLink $keepShortcuts
!insertmacro addDesktopLink $keepShortcuts
!insertmacro soduworkCommitPreviousInstall
StrCpy $launchLink "$appExe"
!insertmacro soduworkRegisterFileOpen
!ifmacrodef registerFileAssociations
  !insertmacro registerFileAssociations
!endif
; Commit is shared by ordinary and elevated installs.
!insertmacro soduworkLog "committed"
; Retired payload maintenance runs after the new client has started. Recursive
; deletion must never keep an already committed update locked or delay relaunch.
!insertmacro soduworkPhase "committed"
!insertmacro soduWorkProgress 100 0 0
; The locale marker is only meaningful while a transaction is in flight.
Delete "$soduWorkRoot\.soduwork-update-locale"
System::Call 'kernel32::CloseHandle(p $soduworkLock)'
StrCpy $soduworkLock 0
; Fire-and-forget maintenance inherits this installer's existing elevation.
; It waits until after launch, retires under the same native lock, then releases
; that lock before deletion. Current-user installs also retry at client startup.
System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", w "1")'
Exec '"$soduworkStage\${APP_EXECUTABLE_FILENAME}" "$soduworkStage\.soduwork-prune.cjs" --schedule'
System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", p 0)'
SetErrorLevel 0
; Helper owns silent relaunch; manual setup retains the standard finish page.
Goto installFinished
invalidIdentity:
  !insertmacro soduworkLog "install-id-invalid"
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(soduworkIdentityInvalid)" /SD IDOK
installFailed:
  Call soduworkRollbackStage
  SetErrorLevel 2
  Quit
installFinished:
