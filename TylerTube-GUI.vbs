' Silent launcher for TylerTube Control Center GUI (no console window flash).
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
repoDir = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = repoDir & "\scripts\tylertube_gui.py"
shell.CurrentDirectory = repoDir
shell.Run "pythonw """ & scriptPath & """ --auto-start", 0, False
