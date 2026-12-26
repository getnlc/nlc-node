' Starts the try without a command window and waits for its end. Then it takes the microphone mark away, however it ended,
' and looks whether anything of it still runs. It ends nothing itself.
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
here = files.GetParentFolderName(WScript.ScriptFullName)
run = """" & here & "\node.exe"" """ & here & "\scripts\nlc-node\opensky-try\try.cjs"""
code = shell.Run(run, 0, True)
If code = 3 Then WScript.Quit
rest = shell.Run(run & " --after", 0, True)
If rest = 4 Then
  MsgBox "A part of the try is still running. It was left alone, because it cannot be told for certain that it belongs to the try. Restarting the PC ends it.", 48, "Try OpenSky with voice"
ElseIf code <> 0 Then
  MsgBox "OpenSky with voice has ended because something went wrong. Your installed OpenSky was not changed.", 64, "Try OpenSky with voice"
End If
