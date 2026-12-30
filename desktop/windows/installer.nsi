Unicode true
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
Name "ConnBase Core"
OutFile "${OUTPUT}"
Icon "${ICON}"
UninstallIcon "${ICON}"
InstallDir "$LOCALAPPDATA\Programs\ConnBaseCore"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
ShowInstDetails show
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ConnBaseCore"
!define LINK "ConnBase Core.lnk"
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "ConnBase requires Windows x64." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File /r "${STAGE}\core\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/NOINTEGRATION" $1
  IfErrors 0 done
  CreateShortcut "$DESKTOP\${LINK}" "$INSTDIR\ConnBase.exe"
  CreateShortcut "$SMPROGRAMS\${LINK}" "$INSTDIR\ConnBase.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "ConnBase Core"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\ConnBase.exe"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  IfSilent done
  Exec '"$INSTDIR\ConnBase.exe"'
  done:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" 0 files
  Delete "$DESKTOP\${LINK}"
  Delete "$SMPROGRAMS\${LINK}"
  DeleteRegKey HKCU "${KEY}"
  files:
  !include "${STAGE}\files.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR\ui\assets"
  RMDir "$INSTDIR\ui"
  RMDir "$INSTDIR"
SectionEnd
