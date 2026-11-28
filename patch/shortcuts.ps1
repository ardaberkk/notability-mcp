param([ValidateSet("status", "apply", "revert")][string]$Action = "status")

$Arguments = $env:NOTABILITY_LAUNCH_ARGS
if ($Action -eq "apply" -and -not $Arguments) { throw "NOTABILITY_LAUNCH_ARGS is not set" }

$shell = New-Object -ComObject WScript.Shell
$folders = @(
  [Environment]::GetFolderPath("Programs"),
  [Environment]::GetFolderPath("Desktop"),
  "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
)

$results = foreach ($folder in $folders) {
  if (-not (Test-Path $folder)) { continue }
  Get-ChildItem $folder -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
    $link = $shell.CreateShortcut($_.FullName)
    if ($link.TargetPath -notmatch "notability-desktop\\Notability\.exe$") { return }
    $before = $link.Arguments
    if ($Action -eq "apply" -and $before -ne $Arguments) { $link.Arguments = $Arguments; $link.Save() }
    if ($Action -eq "revert" -and $before -ne "") { $link.Arguments = ""; $link.Save() }
    [pscustomobject]@{ path = $_.FullName; before = $before; after = $shell.CreateShortcut($_.FullName).Arguments }
  }
}
@($results) | ConvertTo-Json -Compress
