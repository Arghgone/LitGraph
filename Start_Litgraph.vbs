Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
If fso.FileExists(dir & "\.venv\Scripts\pythonw.exe") Then
    sh.Run """" & dir & "\.venv\Scripts\pythonw.exe"" launcher.py", 0, False
ElseIf fso.FileExists(dir & "\.venv\Scripts\python.exe") Then
    sh.Run """" & dir & "\.venv\Scripts\python.exe"" launcher.py", 0, False
Else
    sh.Run "pythonw launcher.py", 0, False
End If
