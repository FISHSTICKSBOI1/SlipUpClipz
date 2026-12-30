!include "Win\COM.nsh"
!include "Win\Propkey.nsh"

!define CLSID_ApplicationDestinations {86c14003-4d6b-4ef3-a7b4-0506663b2e68}
!define IID_IApplicationDestinations {12337d35-94c6-48a0-bce7-6a9c69d4d600}
${NSISCOMIFACEDECL}IApplicationDestinations SetAppID 3 (w)i
${NSISCOMIFACEDECL}IApplicationDestinations RemoveAllDestinations 5 ()i
!define CLSID_DestinationList {77f10cf0-3db5-4966-b520-b7c54fd35ed6}
!define IID_ICustomDestinationList {6332debf-87b5-4670-90c0-5e57b408a49e}
${NSISCOMIFACEDECL}ICustomDestinationList DeleteList 10 (w)i

!macro slipUpShellFunctions prefix
Function ${prefix}SlipUpUnpin
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $1 0
  StrCpy $2 0
  System::Call 'ole32::CoInitialize(p 0)i.r3'
  ${If} $3 >= 0
    System::Call 'shell32::SHCreateItemFromParsingName(w r0, p 0, g "${IID_IShellItem}", *p .r1)i.r3'
    ${If} $3 == 0
      !insertmacro ComHlpr_CreateInProcInstance ${CLSID_StartMenuPin} ${IID_IStartMenuPinnedList} r2 .r3
      ${If} $3 == 0
        ${IStartMenuPinnedList::RemoveFromList} $2 '($1).r3'
      ${EndIf}
    ${EndIf}
    !insertmacro ComHlpr_SafeRelease $2
    !insertmacro ComHlpr_SafeRelease $1
    System::Call 'ole32::CoUninitialize()'
  ${EndIf}
  ClearErrors
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd
!macroend

!ifdef BUILD_UNINSTALLER
  !insertmacro slipUpShellFunctions un.
Function un.SlipUpClearJumpList
  Push $0
  Push $1
  System::Call 'ole32::CoInitialize(p 0)i.r1'
  ${If} $1 >= 0
    StrCpy $0 0
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ApplicationDestinations} ${IID_IApplicationDestinations} r0 .r1
    ${If} $1 == 0
      ${IApplicationDestinations::SetAppID} $0 '("${APP_ID}").r1'
      ${If} $1 == 0
        ${IApplicationDestinations::RemoveAllDestinations} $0 ''
      ${EndIf}
    ${EndIf}
    !insertmacro ComHlpr_SafeReleaseAndNull $0
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_DestinationList} ${IID_ICustomDestinationList} r0 .r1
    ${If} $1 == 0
      ${ICustomDestinationList::DeleteList} $0 '("${APP_ID}")'
    ${EndIf}
    !insertmacro ComHlpr_SafeRelease $0
    System::Call 'ole32::CoUninitialize()'
  ${EndIf}
  ClearErrors
  Pop $1
  Pop $0
FunctionEnd
!else
  !insertmacro slipUpShellFunctions ""
Function SlipUpSetShortcutId
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $1 0
  StrCpy $2 0
  StrCpy $3 0
  System::Call 'ole32::CoInitialize(p 0)i.r4'
  ${If} $4 < 0
    Goto finished
  ${EndIf}
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r1 .r4
  ${If} $4 != 0
    Goto release
  ${EndIf}
  ${IUnknown::QueryInterface} $1 '("${IID_IPersistFile}",.r2).r4'
  ${If} $4 != 0
    Goto release
  ${EndIf}
  ; 2 is STGM_READWRITE. SetValue fails with access denied on a read-only link.
  ${IPersistFile::Load} $2 '("$0",2).r4'
  ${If} $4 != 0
    Goto release
  ${EndIf}
  ${IUnknown::QueryInterface} $1 '("${IID_IPropertyStore}",.r3).r4'
  ${If} $4 != 0
    Goto release
  ${EndIf}
  System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.r5'
  System::Alloc 16
  Pop $6
  ${If} $6 P<> 0
    ; SHStrDupW allocates the string with the COM task allocator.
    System::Call '*$6(i 0, i 0, i 0, i 0)'
    IntOp $4 $6 + 8
    System::Call 'shlwapi::SHStrDupW(w "${APP_ID}", p r4)i.r4'
    ${If} $4 == 0
      System::Call '*$6(&i2 ${VT_LPWSTR})'
      ${If} $5 P<> 0
        ${IPropertyStore::SetValue} $3 '($5,$6).r4'
        ${If} $4 == 0
          ${IPropertyStore::Commit} $3 '.r4'
          ${If} $4 == 0
            ${IPersistFile::Save} $2 '("$0",1).r4'
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    System::Call 'ole32::PropVariantClear(p r6)i'
    System::Free $6
  ${EndIf}
  ${If} $5 P<> 0
    System::Free $5
  ${EndIf}
  release:
    !insertmacro ComHlpr_SafeRelease $3
    !insertmacro ComHlpr_SafeRelease $2
    !insertmacro ComHlpr_SafeRelease $1
    System::Call 'ole32::CoUninitialize()'
  finished:
    ClearErrors
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd
!endif
