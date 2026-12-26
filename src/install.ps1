# Registers the helper with Brave for your Windows user. Rerun it to update yt-dlp or after moving this folder.
# Remove it again with: .\install.ps1 -Uninstall
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$name = 'com.yt_summarize.helper'
$extensionId = 'dagnnmpmcpcmlfdlogodkogjcpcchoml'
$dir = Join-Path $env:LOCALAPPDATA 'yt-summarize'
# Brave reads native messaging hosts from Chrome's key on Windows.
$key = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$name"

if ($Uninstall) {
    if (Test-Path $key) { Remove-Item $key }
    if (Test-Path $dir) { Remove-Item $dir -Recurse }
    'Helper removed. Remove the extension itself on brave://extensions.'
    return
}

foreach ($tool in 'uv', 'node') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool isn't on your PATH. Install it, then rerun this script." }
}
$uv = (Get-Command uv -CommandType Application | Select-Object -First 1).Source
$script = Join-Path $PSScriptRoot 'helper\host.py'
& $uv sync --quiet --upgrade --script $script
if ($LASTEXITCODE) { throw 'Installing the helper dependencies failed.' }

New-Item -ItemType Directory -Force $dir | Out-Null
$bat = Join-Path $dir 'helper.bat'
Set-Content $bat -Encoding ASCII -Value "@`"$uv`" run --quiet --script `"$script`" %*"
$manifest = @{ name = $name; description = 'YT Summarize helper'; path = $bat; type = 'stdio'; allowed_origins = @("chrome-extension://$extensionId/") } | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $dir "$name.json"), $manifest)
New-Item -Path $key -Force -Value (Join-Path $dir "$name.json") | Out-Null

'Helper installed.'
"Now open brave://extensions, turn on Developer mode, choose Load unpacked, and pick: $(Join-Path $PSScriptRoot 'extension')"
