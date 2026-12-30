!ifndef BUILD_UNINSTALLER
; Arguments are relative to the two roots, so the fallback can reuse the staged
; payload on a different volume and continue past individual locked files.
Function SlipUpOverwriteTree
  Exch $0
  Push $1
  Push $2
  Push $3
  CreateDirectory "$OUTDIR$0"
  ClearErrors
  FindFirst $1 $2 "$PLUGINSDIR\app-stage$0\*"
  IfErrors finished
  loop:
    StrCmp $2 "" close
    StrCmp $2 "." next
    StrCmp $2 ".." next
    StrCpy $3 "$0\$2"
    IfFileExists "$PLUGINSDIR\app-stage$3\*.*" directory
    System::Call 'kernel32::CopyFileW(w "$PLUGINSDIR\app-stage$3", w "$OUTDIR$3", i 0) i'
    Goto next
  directory:
    Push $3
    Call SlipUpOverwriteTree
  next:
    ClearErrors
    FindNext $1 $2
    IfErrors close loop
  close:
    FindClose $1
  finished:
    ClearErrors
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd
!endif

!macro slipUpExtractApp
  Push $OUTDIR
  SetOutPath "$PLUGINSDIR\app-stage"
  ClearErrors
  File /r "${SLIPUP_PAYLOAD_DIR}\*"
  Pop $R0
  IfErrors 0 extracted
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
    Quit
  extracted:
    SetOutPath $R0
    StrCpy $R1 0
  copy:
    IntOp $R1 $R1 + 1
    ClearErrors
    CopyFiles /SILENT "$PLUGINSDIR\app-stage\*" "$OUTDIR"
    IfErrors 0 done
    DetailPrint `Can't modify "${PRODUCT_NAME}"'s files.`
    ${If} $R1 < 5
      Sleep 1000
      Goto copy
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDRETRY IDCANCEL cancelled
    Push ""
    Call SlipUpOverwriteTree
    Goto done
  cancelled:
    Quit
  done:
    RMDir /r "$PLUGINSDIR\app-stage"
    ClearErrors
!macroend
