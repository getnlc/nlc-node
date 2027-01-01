# NLC Node installer for Windows. Paste into PowerShell:  irm __NLC_ORIGIN__/downloads/nlc-node/install.ps1 | iex
# It installs for your user only (no administrator rights), starts NLC Node and opens its window.
# Remove it again:  $env:NLC_NODE_UNINSTALL='1'; irm __NLC_ORIGIN__/downloads/nlc-node/install.ps1 | iex
# Your own folders and the NLC Trash folder are never touched.
param([switch]$Uninstall, [switch]$NoCentralAttach, [switch]$AttachCentral)

$Origin = '__NLC_ORIGIN__'
$LinkDefault = '__NLC_LINK__'

function Say([string]$Text) { Write-Host $Text }
function Fail([string]$Text) { throw "NLC Node could not be installed: $Text" }

function Install-NlcNode {
  param([bool]$Remove)
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
  if (-not $env:LOCALAPPDATA) { Fail 'no user profile was found.' }

  $InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\NLC Node'
  $StateDir = Join-Path $env:LOCALAPPDATA 'NLC Node'
  $Launcher = Join-Path $InstallDir 'NLC Node.exe'
  $HostExe = Join-Path $InstallDir 'NLC Node Host.exe'
  $RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

  function Get-ProcessCommandLine([int]$ProcessId) {
    try {
      $proc = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
      return [string]$proc.CommandLine
    } catch { return '' }
  }

  function Stop-Node {
    param([switch]$ForUpdate)
    if (Test-Path -LiteralPath $HostExe) {
      $stopArgs = if ($ForUpdate) { @('--stop', '--for-update') } else { @('--stop') }
      try { Start-Process -FilePath $HostExe -ArgumentList $stopArgs -WindowStyle Hidden -Wait | Out-Null } catch { }
    }
    Get-Process -Name 'NLC Node', 'NLC Node Host' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Launcher -or $_.Path -eq $HostExe } | ForEach-Object {
      if ($ForUpdate -and $_.Path -eq $HostExe) {
        # Leave IDE-owned stdio --opensky-mcp children running during updates so IDEs do not race to respawn and re-lock
        # NLC Node Host.exe; the lock-resilient swap below renames any open binary aside without wiping the install folder.
        $cmdLine = Get-ProcessCommandLine $_.Id
        if ($cmdLine -match '--opensky-mcp(\s|$)') { return }
      }
      try { Stop-Process -Id $_.Id -Force -ErrorAction Stop } catch { }
    }
  }

  function Install-UnpackedPayload {
    param([string]$UnpackedDir, [string]$TargetDir, [string]$WorkDir)
    $stamp = [Guid]::NewGuid().ToString('N').Substring(0, 8)
    if (-not (Test-Path -LiteralPath $TargetDir)) {
      Move-Item -LiteralPath $UnpackedDir -Destination $TargetDir -Force -ErrorAction Stop
      return
    }
    # First attempt a whole-folder atomic swap (succeeds when no process holds a handle inside $TargetDir).
    $prevDir = Join-Path $WorkDir 'previous'
    $wholeSwapped = $false
    try {
      Move-Item -LiteralPath $TargetDir -Destination $prevDir -Force -ErrorAction Stop
      try {
        Move-Item -LiteralPath $UnpackedDir -Destination $TargetDir -Force -ErrorAction Stop
        $wholeSwapped = $true
      } catch {
        if (-not (Test-Path -LiteralPath $TargetDir) -and (Test-Path -LiteralPath $prevDir)) {
          try { Move-Item -LiteralPath $prevDir -Destination $TargetDir -Force -ErrorAction SilentlyContinue } catch { }
        }
        throw
      }
    } catch {
      if (-not (Test-Path -LiteralPath $TargetDir)) { throw }
    }
    if ($wholeSwapped) {
      # Remove old copy immediately; if a running child (e.g. --opensky-mcp) still locks a binary inside $prevDir,
      # park that locked binary inside $TargetDir as *.old.<stamp> so $Work cleans up cleanly with no orphan sibling folder.
      Remove-Item -LiteralPath $prevDir -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $prevDir) {
        Get-ChildItem -LiteralPath $prevDir -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
          $parked = Join-Path $TargetDir ($_.Name + ".old." + $stamp)
          try { Move-Item -LiteralPath $_.FullName -Destination $parked -Force -ErrorAction Stop } catch { }
        }
        Remove-Item -LiteralPath $prevDir -Recurse -Force -ErrorAction SilentlyContinue
      }
      return
    }

    # Fallback when a running child (e.g. --opensky-mcp) locks a binary inside $TargetDir:
    # NEVER run Remove-Item $TargetDir -Recurse -Force (which would wipe central-transport\plugs before hitting the locked .exe).
    # Instead, clean stale backups best-effort and swap every item in place using NTFS rename-aside with full rollback on failure.
    Get-ChildItem -LiteralPath $TargetDir -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '\.(old|new|rollback)\.[0-9a-f]{8}$' } |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }

    $swapped = New-Object System.Collections.Generic.List[object]
    try {
      foreach ($item in (Get-ChildItem -LiteralPath $UnpackedDir -Force)) {
        $dst = Join-Path $TargetDir $item.Name
        $backup = "$dst.old.$stamp"
        $hadDst = Test-Path -LiteralPath $dst
        if ($item.PSIsContainer) {
          $staged = "$dst.new.$stamp"
          Move-Item -LiteralPath $item.FullName -Destination $staged -Force -ErrorAction Stop
          try {
            if ($hadDst) { Move-Item -LiteralPath $dst -Destination $backup -Force -ErrorAction Stop }
            Move-Item -LiteralPath $staged -Destination $dst -Force -ErrorAction Stop
            $swapped.Add([pscustomobject]@{ Dst = $dst; Backup = $backup; HadBackup = $hadDst })
          } catch {
            if (-not (Test-Path -LiteralPath $dst) -and $hadDst -and (Test-Path -LiteralPath $backup)) {
              try { Move-Item -LiteralPath $backup -Destination $dst -Force -ErrorAction SilentlyContinue } catch { }
            }
            if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Recurse -Force -ErrorAction SilentlyContinue }
            throw
          }
        } else {
          if ($hadDst) { Move-Item -LiteralPath $dst -Destination $backup -Force -ErrorAction Stop }
          try {
            Move-Item -LiteralPath $item.FullName -Destination $dst -Force -ErrorAction Stop
            $swapped.Add([pscustomobject]@{ Dst = $dst; Backup = $backup; HadBackup = $hadDst })
          } catch {
            if (-not (Test-Path -LiteralPath $dst) -and $hadDst -and (Test-Path -LiteralPath $backup)) {
              try { Move-Item -LiteralPath $backup -Destination $dst -Force -ErrorAction SilentlyContinue } catch { }
            }
            throw
          }
        }
      }
    } catch {
      for ($i = $swapped.Count - 1; $i -ge 0; $i--) {
        $entry = $swapped[$i]
        if (Test-Path -LiteralPath $entry.Dst) {
          $rb = "$($entry.Dst).rollback.$stamp"
          try { Move-Item -LiteralPath $entry.Dst -Destination $rb -Force -ErrorAction Stop } catch { Remove-Item -LiteralPath $entry.Dst -Recurse -Force -ErrorAction SilentlyContinue }
          if (Test-Path -LiteralPath $rb) { Remove-Item -LiteralPath $rb -Recurse -Force -ErrorAction SilentlyContinue }
        }
        if ($entry.HadBackup -and (Test-Path -LiteralPath $entry.Backup)) {
          try { Move-Item -LiteralPath $entry.Backup -Destination $entry.Dst -Force -ErrorAction SilentlyContinue } catch { }
        }
      }
      Get-ChildItem -LiteralPath $TargetDir -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like "*.new.$stamp" } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
      throw
    }

    foreach ($entry in $swapped) {
      if ($entry.HadBackup -and (Test-Path -LiteralPath $entry.Backup)) {
        Remove-Item -LiteralPath $entry.Backup -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }

  if ($Remove) {
    Say 'Removing NLC Node from this computer...'
    # Remove wired agent hooks and local OpenSky MCP registrations before stopping and removing the host.
    if (Test-Path -LiteralPath $HostExe) { try { Start-Process -FilePath $HostExe -ArgumentList '--cleanup-hooks' -WindowStyle Hidden -Wait | Out-Null } catch { } }
    # Take the restart supervisor away first, or it would start NLC Node again right after it is stopped.
    if (Test-Path -LiteralPath $HostExe) { try { Start-Process -FilePath $HostExe -ArgumentList '--remove-supervision' -WindowStyle Hidden -Wait | Out-Null } catch { } }
    try { Start-Process -FilePath 'schtasks.exe' -ArgumentList @('/Delete', '/TN', 'NLC Node', '/F') -WindowStyle Hidden -Wait | Out-Null } catch { }
    Stop-Node
    Remove-ItemProperty -Path $RunKey -Name 'NLC Node' -ErrorAction SilentlyContinue
    $menuDirGone = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\NLC Node'
    if (Test-Path -LiteralPath $menuDirGone) { Remove-Item -LiteralPath $menuDirGone -Recurse -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 500
    if (Test-Path -LiteralPath $InstallDir) { Remove-Item -LiteralPath $InstallDir -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $StateDir) { Remove-Item -LiteralPath $StateDir -Recurse -Force -ErrorAction SilentlyContinue }
    Say 'NLC Node is removed. Your folders and the NLC Trash folder were left exactly as they were.'
    return
  }

  Say 'Installing NLC Node for this computer (no administrator rights needed)...'
  # Not in Temp: what is moved from there keeps Temp's permissions, so whoever may write to Temp could change the installed programs.
  # Beside the program folder, the download and what is unpacked from it have the permissions the installed files are to have.
  $Work = Join-Path (Split-Path -Parent $InstallDir) ('.nlc-node-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $Work -Force | Out-Null
  try {
    if ($env:NLC_NODE_HANDOFF -eq '1' -and $env:NLC_NODE_PREUNPACKED_DIR -and (Test-Path -LiteralPath $env:NLC_NODE_PREUNPACKED_DIR) -and $env:NLC_NODE_PREUNPACKED_SHA) {
      $want = $env:NLC_NODE_PREUNPACKED_SHA.Trim().ToLowerInvariant()
      if ($env:NLC_NODE_EXPECT_SHA -and $env:NLC_NODE_EXPECT_SHA.ToLowerInvariant() -ne $want) { Fail 'the published build is not the one that was announced. Nothing was installed.' }
      $unpacked = $env:NLC_NODE_PREUNPACKED_DIR
      if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'NLC Node Host.exe'))) { Fail 'the download did not hold NLC Node.' }
      Say '2/5  Putting it in place...'
    } else {
      Say '1/5  Downloading NLC Node...'
      $zip = Join-Path $Work 'payload.zip'
      $payloadUrl = "$Origin/downloads/nlc-node/payload/win-x64.zip"
      $shaUrl = "$Origin/downloads/nlc-node/payload/win-x64.zip.sha256"
      if ($env:NLC_NODE_DOWNLOAD_BASE) {
        $dlBase = $env:NLC_NODE_DOWNLOAD_BASE.Trim()
        $hostLabel = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
        $validHttps = $dlBase -cmatch "\Ahttps://$hostLabel(?:\.$hostLabel)*(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/-]*)?\z"
        $validLoopback = $dlBase -cmatch '\Ahttp://(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?/[A-Za-z0-9._~/-]*\z'
        $hasDotDot = $dlBase -match '(?:^|/)\.\.(?:/|$)'
        if ((-not $validHttps -and -not $validLoopback) -or $hasDotDot) {
          Fail 'the download address is not allowed. Nothing was installed.'
        }
        $dlBase = $dlBase.TrimEnd('/')
        $payloadUrl = "$dlBase/payload-win-x64.zip"
        $shaUrl = "$dlBase/payload-win-x64.zip.sha256"
      }
      try {
        $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
        $got = $false
        if (Test-Path -LiteralPath $curl) {
          # A connection that crawls (under 200 KB/s for 8 seconds) is dropped and the download carries on from where it was on a fresh one.
          # Silent and with its messages dropped: a native program's messages must never become a PowerShell error here.
          try { & $curl -s -L --retry 200 --retry-all-errors --retry-delay 1 --speed-limit 204800 --speed-time 8 -C - -o $zip $payloadUrl 2>$null; $got = ($LASTEXITCODE -eq 0) } catch { $got = $false }
        }
        if (-not $got) { Invoke-WebRequest -UseBasicParsing -Uri $payloadUrl -OutFile $zip }
        $shaText = (New-Object Net.WebClient).DownloadString($shaUrl)
      } catch { Fail 'the download did not work. NLC may still be preparing it; please try again in a few minutes.' }
      $want = ($shaText.Trim() -split '\s+')[0].ToLowerInvariant()
      $sha = [Security.Cryptography.SHA256]::Create()
      $stream = [IO.File]::OpenRead($zip)
      try { $got = ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant() } finally { $stream.Dispose(); $sha.Dispose() }
      if (-not $want -or $want -ne $got) { Fail 'the download is damaged (its check did not match). Nothing was installed. Please try again.' }
      # A self-update names the build the server announced; anything else is refused.
      if ($env:NLC_NODE_EXPECT_SHA -and $env:NLC_NODE_EXPECT_SHA.ToLowerInvariant() -ne $want) { Fail 'the published build is not the one that was announced. Nothing was installed.' }

      Say '2/5  Putting it in place...'
      $unpacked = Join-Path $Work 'unpacked'
      Expand-Archive -LiteralPath $zip -DestinationPath $unpacked -Force
      if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'NLC Node Host.exe'))) { Fail 'the download did not hold NLC Node.' }
      # Hand off to the installer bundled inside the release payload so self-updates never depend on a stale server or older install copy.
      $payloadInstaller = Join-Path $unpacked 'node-install\install.ps1'
      if ($env:NLC_NODE_HANDOFF -ne '1' -and (Test-Path -LiteralPath $payloadInstaller)) {
        $payloadRaw = Get-Content -Raw -LiteralPath $payloadInstaller -ErrorAction SilentlyContinue
        if ($payloadRaw -and $payloadRaw.Contains('Install-NlcNode')) {
          $tokOrigin = '__NL' + 'C_ORIGIN__'
          $tokLink = '__NL' + 'C_LINK__'
          $handoffPath = Join-Path $Work 'handoff-install.ps1'
          [IO.File]::WriteAllText($handoffPath, $payloadRaw.Replace($tokOrigin, $Origin).Replace($tokLink, $LinkDefault))
          $prevHandoff = $env:NLC_NODE_HANDOFF
          $prevDir = $env:NLC_NODE_PREUNPACKED_DIR
          $prevSha = $env:NLC_NODE_PREUNPACKED_SHA
          try {
            $env:NLC_NODE_HANDOFF = '1'
            $env:NLC_NODE_PREUNPACKED_DIR = $unpacked
            $env:NLC_NODE_PREUNPACKED_SHA = $want
            $handoffArgs = @{}
            if ($NoCentralAttach) { $handoffArgs['NoCentralAttach'] = $true }
            if ($AttachCentral) { $handoffArgs['AttachCentral'] = $true }
            & $handoffPath @handoffArgs
          } finally {
            $env:NLC_NODE_HANDOFF = $prevHandoff
            $env:NLC_NODE_PREUNPACKED_DIR = $prevDir
            $env:NLC_NODE_PREUNPACKED_SHA = $prevSha
          }
          return
        }
      }
    }
    $expectPlugs = Test-Path -LiteralPath (Join-Path $unpacked 'central-transport\plugs')
    Stop-Node -ForUpdate
    Start-Sleep -Milliseconds 500
    Install-UnpackedPayload -UnpackedDir $unpacked -TargetDir $InstallDir -WorkDir $Work
    if (-not (Test-Path -LiteralPath $HostExe)) { Fail 'NLC Node Host.exe was missing after update.' }
    if ($expectPlugs) {
      $plugsDir = Join-Path $InstallDir 'central-transport\plugs'
      $plugFiles = @(Get-ChildItem -LiteralPath $plugsDir -Filter '*-plug.cjs' -File -ErrorAction SilentlyContinue)
      if ($plugFiles.Count -eq 0) { Fail 'NLC Node central-transport plugs were missing after update.' }
    }
    Get-ChildItem -LiteralPath $InstallDir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { try { Unblock-File -LiteralPath $_.FullName } catch { } }
    New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
    foreach ($toolName in @('ffmpeg', 'whisper')) {
      $srcTool = Join-Path $InstallDir $toolName
      if (Test-Path -LiteralPath $srcTool) {
        $toolsRoot = Join-Path $StateDir 'tools'
        New-Item -ItemType Directory -Path $toolsRoot -Force | Out-Null
        $dstTool = Join-Path $toolsRoot $toolName
        $tmpTool = Join-Path $toolsRoot ($toolName + '.new')
        if (Test-Path -LiteralPath $tmpTool) { Remove-Item -LiteralPath $tmpTool -Recurse -Force -ErrorAction SilentlyContinue }
        Copy-Item -LiteralPath $srcTool -Destination $tmpTool -Recurse -Force
        if (Test-Path -LiteralPath $dstTool) { Remove-Item -LiteralPath $dstTool -Recurse -Force -ErrorAction SilentlyContinue }
        Move-Item -LiteralPath $tmpTool -Destination $dstTool -Force
      }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $StateDir 'origin.txt'))) { [IO.File]::WriteAllText((Join-Path $StateDir 'origin.txt'), "$Origin`n") }
    [IO.File]::WriteAllText((Join-Path $InstallDir 'install.complete'), "nlc-node.install/v1`r`n")
    # The build now in place (the payload's checksum): the Node reports it, and the server only announces a build that differs.
    [IO.File]::WriteAllText((Join-Path $StateDir 'installed-build.txt'), "$want`n")
    # Installing is a deliberate start: an earlier Quit (or the Stop just above) must not keep the new copy off.
    Remove-Item -LiteralPath (Join-Path $StateDir 'user-stopped.json') -Force -ErrorAction SilentlyContinue

    Say '3/5  Setting it to start when you log in...'
    New-ItemProperty -Path $RunKey -Name 'NLC Node' -Value ('"{0}" --background' -f $Launcher) -PropertyType String -Force | Out-Null
    Say '     Setting it to start again by itself if it ever stops...'
    try { Start-Process -FilePath $HostExe -ArgumentList '--install-supervision' -WindowStyle Hidden -Wait | Out-Null } catch { Say '     (It will still start when you log in.)' }

    try {
      $menuDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\NLC Node'
      New-Item -ItemType Directory -Path $menuDir -Force | Out-Null
      $shell = New-Object -ComObject WScript.Shell
      $lnk = $shell.CreateShortcut((Join-Path $menuDir 'NLC Node.lnk'))
      $lnk.TargetPath = $Launcher
      $lnk.WorkingDirectory = $InstallDir
      $lnk.Save()
    } catch { }

    Say '4/5  Starting NLC Node...'
    Start-Process -FilePath $Launcher -ArgumentList '--background' -WindowStyle Hidden
    $ready = Wait-NodeReady $StateDir 60
    if (-not $ready) {
      Start-Process -FilePath $HostExe -ArgumentList @('--launch-id', "install-$PID") -WindowStyle Hidden
      $ready = Wait-NodeReady $StateDir 60
    }
    if (-not $ready) { Fail 'NLC Node did not start. Please run the same line again; if it still fails, tell your assistant.' }
    # Ensure the tray app is resident even if cold-start took longer than its initial wait or the host fallback started it.
    $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $trayRunning = @(Get-Process -Name 'NLC Node' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $sessionId -and $_.Path -eq $Launcher }).Count -gt 0
    if (-not $trayRunning) {
      Start-Process -FilePath $Launcher -ArgumentList '--background' -WindowStyle Hidden
    }
    $endpoint = Get-Content -Raw -LiteralPath (Join-Path $StateDir 'endpoint.json') | ConvertFrom-Json
    $port = [int]$endpoint.port

    $link = if ($env:NLC_NODE_LINK) { $env:NLC_NODE_LINK } else { $LinkDefault }
    if ($link -notmatch '^[A-Za-z0-9:/._-]+$') { $link = '' }
    $paired = $false
    if ($link -and -not (Test-Path -LiteralPath (Join-Path $StateDir 'node-token.bin')) -and (Test-Path -LiteralPath (Join-Path $StateDir 'token'))) {
      Say '     Connecting this computer to your assistant...'
      $key = (Get-Content -Raw -LiteralPath (Join-Path $StateDir 'token')).Trim()
      try {
        $answer = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/v1/window/pair" -Headers @{ Authorization = "Bearer $key" } -ContentType 'application/json' -Body (@{ code = $link } | ConvertTo-Json -Compress)
        if ($answer.ok -eq $true) { $paired = $true; Say '     Connected.' }
      } catch { }
      if (-not $paired) { Say '     The link did not work (it may have expired). Enter a fresh code in the NLC Node window instead.' }
    }

    if ($AttachCentral -and -not $NoCentralAttach) {
      $attach = Start-Process -FilePath $HostExe -ArgumentList '--attach-central' -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput (Join-Path $Work 'central-attach.json') -RedirectStandardError (Join-Path $Work 'central-attach-error.txt')
      if ($attach.ExitCode -ne 0) { Say '     Central kept its existing bridge; Node file tools are running.' }
    }
    Say '5/5  Done.'
    if ($env:NLC_NODE_NO_OPEN -ne '1' -and -not $paired) {
      Start-Process -FilePath $Launcher
      Say ''
      Say 'The NLC Node window is open. To finish, open NLC Central, go to Installations, and press Allow on your NLC card, where this computer shows wants to connect.'
      Say 'Only if you were given a code or link, type it in the window and click Connect instead.'
    }
    Say ''
    Say 'NLC Node is installed and running. It starts by itself when you log in.'
    Say 'If Windows asks whether NLC Node may run, choose More info, then Run anyway. To remove it later, run the same line again after setting  $env:NLC_NODE_UNINSTALL=''1'''
  } finally {
    Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# Waits until NLC Node says it is ready and its process is alive.
function Wait-NodeReady([string]$StateDir, [int]$Seconds) {
  $file = Join-Path $StateDir 'ready.json'
  for ($i = 0; $i -lt $Seconds; $i++) {
    if (Test-Path -LiteralPath $file) {
      try {
        $r = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
        if ($r.state -eq 'ready' -and (Get-Process -Id ([int]$r.pid) -ErrorAction SilentlyContinue)) { return $true }
      } catch { }
    }
    Start-Sleep -Seconds 1
  }
  return $false
}

Install-NlcNode -Remove ([bool]($Uninstall -or $env:NLC_NODE_UNINSTALL -eq '1'))
