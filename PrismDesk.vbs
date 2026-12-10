Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
portableNode = fso.BuildPath(root, "runtime\node.exe")

If fso.FileExists(portableNode) Then
  nodeCmd = """" & portableNode & """"
Else
  rc = shell.Run("cmd.exe /c where node >nul 2>nul", 0, True)
  If rc <> 0 Then
    ' Keep script pure ASCII so WSH never misreads UTF-8 under ANSI codepages (e.g. CP936).
    MsgBox DecodeHex("672A,68C0,6D4B,5230") & " Node.js 20+" & DecodeHex("3002,8BF7,5B89,88C5") & " Node.js 20.11+ " & DecodeHex("6216,5C06,7EFF,8272,7248") & " node.exe " & DecodeHex("653E,5165") & " runtime\node.exe " & DecodeHex("540E,91CD,8BD5,3002"), 48, "PrismDesk"
    WScript.Quit 1
  End If
  nodeCmd = "node"
End If

desktopScript = """" & fso.BuildPath(root, "desktop.mjs") & """"
shell.CurrentDirectory = root
shell.Run nodeCmd & " " & desktopScript, 0, False

Function DecodeHex(codes)
  Dim parts, i, result
  parts = Split(codes, ",")
  For i = 0 To UBound(parts)
    result = result & ChrW(CLng("&H" & parts(i)))
  Next
  DecodeHex = result
End Function
