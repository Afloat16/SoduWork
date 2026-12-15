; The native uninstaller owns shortcuts, registry entries and the final shallow
; removal. Its embedded runtime can clean deep paths even if Electron is broken.
; Silent fixture runs have no visible detail pane. Only the isolated builder
; provides a trace destination, outside the installation being verified.
!macro soduworkUninstallTrace message
  !ifdef SODUWORK_E2E_UNINSTALL_TRACE
    Push $9
    FileOpen $9 "${SODUWORK_E2E_UNINSTALL_TRACE}" a
    FileSeek $9 0 END
    FileWriteUTF16LE $9 "${message}$\r$\n"
    FileClose $9
    Pop $9
  !endif
!macroend

!macro soduworkUninstallRepair reason
  !insertmacro soduworkUninstallTrace "${reason}"
  DetailPrint "SoduWork uninstall: ${reason}"
  !insertmacro soduworkDataText $1 \
    "The installation could not be verified. No files were removed. Reinstall the same edition in the original folder, then uninstall again. (${reason})" \
    "无法核实安装目录，未删除任何文件。请在原目录重新安装同一发行版，再重试卸载。(${reason})" \
    "インストールを確認できなかったため、ファイルは削除されませんでした。元のフォルダーに同じエディションを再インストールしてから、アンインストールしてください。(${reason})" \
    "설치를 확인할 수 없어 파일을 삭제하지 않았습니다. 원래 폴더에 같은 에디션을 다시 설치한 후 제거를 다시 시도하세요. (${reason})"
  MessageBox MB_OK|MB_ICONEXCLAMATION "$1" /SD IDOK
  SetErrorLevel 2
  Quit
!macroend

!macro soduworkPrepareResourceUninstall
  ; Normal NSIS execution uses a temporary copy. In-place execution (_?=)
  ; must also agree with the directory of the actual uninstaller.
  ${If} $soduWorkRoot == ""
    !insertmacro soduworkUninstallRepair "SW-REG"
  ${EndIf}
  ${If} $EXEFILE == "${UNINSTALL_FILENAME}"
  ${AndIf} $EXEDIR != "$soduWorkRoot"
    !insertmacro soduworkUninstallRepair "SW-REG"
  ${EndIf}
  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ReadRegStr $7 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" SoduWorkInstallId
  !ifdef SODUWORK_PREVIOUS_INSTALL_GUID
    StrCpy $soduworkPreviousInstallMatched 0
    ; A failed migration can leave only the previous GUID. The upstream
    ; default folder is irrelevant here. Verify the original location,
    ; product, launcher and scope using the installer's migration checks.
    ${If} $0 == ""
    ${AndIf} $1 == ""
    ${AndIf} $7 == ""
      !insertmacro soduworkDetectPreviousInstall
      ${If} $soduworkPreviousInstallMatched != 1
        !insertmacro soduworkUninstallRepair "SW-REG"
      ${EndIf}
      StrCpy $INSTDIR "$soduWorkRoot"
    ${EndIf}
  !endif
  StrCpy $2 "/currentuser"
  ${If} $installMode == "all"
    StrCpy $2 "/allusers"
  ${EndIf}
  ${If} $soduWorkRoot != "$INSTDIR"
  ${OrIf} $0 != "$INSTDIR"
  ${OrIf} $1 != '"$INSTDIR\${UNINSTALL_FILENAME}" $2'
    !insertmacro soduworkUninstallTrace "registration mismatch, mode=$installMode, source=$soduWorkRoot, directory=$INSTDIR, registered=$0, command=$1"
    !insertmacro soduworkUninstallRepair "SW-REG"
  ${EndIf}

  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=$PLUGINSDIR\soduwork-uninstall-resources.cjs "${BUILD_RESOURCES_DIR}\uninstall-resources.cjs"
  File /oname=$PLUGINSDIR\soduwork-uninstall-node.exe "${SODUWORK_UNINSTALL_NODE}"
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_PATH", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_COMPILE_CACHE", p 0)'
  ; Always overwrite inherited values, including on legacy installations.
  System::Call 'kernel32::SetEnvironmentVariableW(w "SODUWORK_UNINSTALL_ID", w r7) i .r0'
  ${If} $0 == 0
    !insertmacro soduworkUninstallRepair "SW-ID"
  ${EndIf}
  ; Use Windows' native alias only for I/O; the helper validates its real root
  ; and every ancestor before accepting it. Systems without 8.3 names retain
  ; their original spelling, without requiring a machine policy change.
  GetFullPathName /SHORT $4 "$INSTDIR"
  ${If} $4 == ""
    StrCpy $4 "$INSTDIR"
  ${EndIf}
  StrCpy $5 ""
  ${If} $soduworkDeleteUserData == 1
  ${AndIfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
    StrCpy $5 "$soduworkCurrentAppData"
  ${EndIf}
  ; Keep Setup and version retirement out of the verified tree during cleanup.
  ; OPEN_EXISTING avoids writing to a directory before proving ownership.
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\.soduwork-update.lock", i 0x80000000, i 1, p 0, i 3, i 0x00200000, p 0) p .r6 ?e'
  Pop $0
  ${If} $6 == -1
  ${AndIf} $0 == 32
    !insertmacro soduworkUninstallTrace "update lock busy"
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(soduworkUpdateBusy)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${ElseIf} $6 == -1
  ${AndIf} $0 != 2
    !insertmacro soduworkUninstallRepair "SW-LOCK"
  ${EndIf}
  nsExec::ExecToStack /TIMEOUT=120000 '"$PLUGINSDIR\soduwork-uninstall-node.exe" "$PLUGINSDIR\soduwork-uninstall-resources.cjs" "$INSTDIR" "$4" "$5" "${PRODUCT_NAME}" "${APP_EXECUTABLE_FILENAME}" "${UNINSTALL_FILENAME}" "$installMode"'
  Pop $0
  Pop $1
  !insertmacro soduworkUninstallTrace "helper exit=$0, output=$1"
  ${If} $6 != -1
    System::Call 'kernel32::CloseHandle(p r6)'
  ${EndIf}
  SetOutPath "$TEMP"
  System::Call 'kernel32::SetEnvironmentVariableW(w "SODUWORK_UNINSTALL_ID", p 0)'
  ; The helper returns 73 only after successful cleanup. Silent runs can lose
  ; stdout. Treat it as diagnostics only and fail closed even on a plain zero.
  ${If} $0 != 73
    DetailPrint "$1"
    ${If} $0 == 3
      !insertmacro soduworkUninstallRepair "SW-OWNER"
    ${EndIf}
    ; The helper reserves exit code 5 for local-data EACCES/EPERM failures.
    ${If} $0 == 5
      !insertmacro soduworkDataText $1 \
        "Local data cleanup was denied. Run the uninstaller as administrator and retry.$\r$\n$\r$\nClose this wizard. Using the same Windows account, right-click the uninstaller and choose 'Run as administrator', then select local data cleanup again." \
        "清理本地数据时权限不足，请以管理员身份重新运行卸载程序。$\r$\n$\r$\n请关闭此向导，使用同一个 Windows 账户，右键卸载程序并选择“以管理员身份运行”，重新勾选清理本地数据后重试。" \
        "ローカルデータの削除権限がありません。アンインストーラーを管理者として実行し、再試行してください。$\r$\n$\r$\nこの画面を閉じ、同じ Windows アカウントでアンインストーラーを右クリックして「管理者として実行」を選び、ローカルデータの削除をもう一度選択してください。" \
        "로컬 데이터 정리 권한이 없습니다. 제거 프로그램을 관리자 권한으로 실행한 후 다시 시도하세요.$\r$\n$\r$\n이 마법사를 닫으세요. 같은 Windows 계정으로 제거 프로그램을 마우스 오른쪽 단추로 클릭하여 '관리자 권한으로 실행'을 선택한 다음 로컬 데이터 정리를 다시 선택하세요."
    ${Else}
      !insertmacro soduworkDataText $1 \
        "Installed resources or selected local data could not be safely removed. External workspaces and Hub service data are unchanged." \
        "无法安全删除安装资源或所选本地数据。外部工作区和 Hub 服务数据未更改。" \
        "インストール済みリソースまたは選択したローカルデータを安全に削除できませんでした。外部ワークスペースと Hub サービスのデータは変更されていません。" \
        "설치된 리소스 또는 선택한 로컬 데이터를 안전하게 삭제할 수 없습니다. 외부 작업 공간과 Hub 서비스 데이터는 변경되지 않았습니다."
    ${EndIf}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$1" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  !ifdef SODUWORK_PREVIOUS_INSTALL_GUID
    ; The upstream uninstaller removes only the current GUID. Recheck the
    ; old registration after cleanup before removing this migration's keys.
    ${If} $soduworkPreviousInstallMatched == 1
      !insertmacro soduworkDetectPreviousInstall
      ${If} $soduworkPreviousInstallMatched == 1
        DeleteRegKey SHELL_CONTEXT "${SODUWORK_PREVIOUS_UNINSTALL_KEY}"
        DeleteRegKey SHELL_CONTEXT "${SODUWORK_PREVIOUS_INSTALL_KEY}"
      ${EndIf}
    ${EndIf}
  !endif
!macroend
