<#
ficsmap save watcher: uploads every new Satisfactory save in a folder to ficsmap, into your world of its session.

@@GENERATED@@
KEEP THIS FILE PRIVATE: it contains your account's API key. Anyone with it can upload saves to your worlds.
Revoke the key in your profile ("Automatic upload") if the file gets out.

Runs on Windows PowerShell 5.1 and PowerShell 7. Watches the folder (FileSystemWatcher) and also checks it every
PollSeconds. It sends nothing but the save file, its name and the key to ServerUrl. The server puts each save into
the world whose session it belongs to, among the worlds you own or administer.

Usage: powershell -ExecutionPolicy Bypass -File ficsmap-watch.ps1          watch until stopped (Ctrl+C)
       powershell -ExecutionPolicy Bypass -File ficsmap-watch.ps1 -Once    upload what is new and exit
Log and the list of uploaded saves: %LOCALAPPDATA%\ficsmap
#>
[CmdletBinding()]
param([switch]$Once)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

# --- Settings (written by ficsmap; FICSMAP_SAVE_DIR, FICSMAP_STATE_DIR, FICSMAP_POLL_SECONDS and
# FICSMAP_UPLOAD_INTERVAL_MINUTES override them) ---
$ServerUrl = @@SERVER_URL@@
$ApiKey = @@API_KEY@@
$SaveDir = @@SAVE_DIR@@
# Only saves whose file name starts with "<session>_" for one of these sessions, e.g. @('Letz Fetz', 'Second world')
# (empty @(): every save; the server still checks the session).
$SessionFilter = @(@@SESSION@@)
$PollSeconds = @@POLL_SECONDS@@
# At most one upload per this many minutes (0: no limit). A save that comes in sooner waits; when the time is up, the
# newest waiting save is uploaded and the ones in between are skipped. Duplicates and failed uploads do not count.
$UploadIntervalMinutes = @@INTERVAL_MINUTES@@
# newest: upload only the newest new save; all: upload every new save, oldest first (with an upload interval: the
# newest, and the skipped ones are logged).
$UploadMode = @@MODE@@
# Where the log and the list of uploaded saves are kept (empty: %LOCALAPPDATA%\ficsmap).
$StateDir = @@STATE_DIR@@
# A save counts as written once its size and time have not changed for this long.
$StableSeconds = 5
# --- End of settings ---

if ($env:FICSMAP_SAVE_DIR) { $SaveDir = $env:FICSMAP_SAVE_DIR }
if ($env:FICSMAP_STATE_DIR) { $StateDir = $env:FICSMAP_STATE_DIR }
if ($env:FICSMAP_POLL_SECONDS) { $PollSeconds = [int]$env:FICSMAP_POLL_SECONDS }
if ($env:FICSMAP_UPLOAD_INTERVAL_MINUTES) { $UploadIntervalMinutes = [int]$env:FICSMAP_UPLOAD_INTERVAL_MINUTES }

$SaveDir = [Environment]::ExpandEnvironmentVariables($SaveDir)
if ($SaveDir -eq '~' -or $SaveDir.StartsWith('~/') -or $SaveDir.StartsWith('~\')) {
    $SaveDir = Join-Path $HOME $SaveDir.Substring(1).TrimStart('/', '\')
}
if (-not $StateDir) {
    $base = $env:LOCALAPPDATA
    if (-not $base) { $base = Join-Path $HOME '.local/state' }
    $StateDir = Join-Path $base 'ficsmap'
}
$StateDir = [Environment]::ExpandEnvironmentVariables($StateDir)

function Stop-WithError([string]$Message) {
    Write-Host "ERROR: $Message" -ForegroundColor Red
    exit 1
}

if ($ServerUrl -notmatch '^https?://[^\s/]+(/\S*)?$') { Stop-WithError "ServerUrl is not an http(s) URL: $ServerUrl" }
if ($ApiKey -cnotmatch '^fsk_[0-9]+_[A-Za-z0-9_-]{43}$') { Stop-WithError 'ApiKey is not a ficsmap API key' }
if ($PollSeconds -lt 5) { Stop-WithError 'PollSeconds must be at least 5' }
if ($UploadIntervalMinutes -lt 0 -or $UploadIntervalMinutes -gt 1440) { Stop-WithError 'UploadIntervalMinutes must be from 0 to 1440' }
if ($UploadMode -ne 'newest' -and $UploadMode -ne 'all') { Stop-WithError 'UploadMode must be newest or all' }
$IntervalSeconds = [long]$UploadIntervalMinutes * 60
$Sessions = @($SessionFilter | Where-Object { $_ } | ForEach-Object { [string]$_ })

if ($PSVersionTable.PSVersion.Major -lt 6) {
    # Windows PowerShell 5.1 may still default to TLS 1.0.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$UploadUrl = $ServerUrl.TrimEnd('/') + '/api/saves'
$null = New-Item -ItemType Directory -Force -Path $StateDir
$StateFile = Join-Path $StateDir 'uploaded.txt'
$LogFile = Join-Path $StateDir 'watch.log'
$FirstRun = -not (Test-Path -LiteralPath $StateFile)
$Utf8 = New-Object System.Text.UTF8Encoding($false)

$Epoch = New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)
function Get-Epoch { return [long][Math]::Floor(([DateTime]::UtcNow - $Epoch).TotalSeconds) }

$Done = New-Object 'System.Collections.Generic.HashSet[string]'
# The state file lists the hash of every save done, and the time of each accepted upload ("last-upload <seconds>",
# the last line counts), so a restart keeps the upload interval.
$LastUpload = [long]0
$DueAt = [long]0    # when the save waiting for the upload interval may go (0: none waits)
$WaitLogged = ''    # the waiting save already logged, so the wait is logged once per save
if (-not $FirstRun) {
    foreach ($line in [IO.File]::ReadAllLines($StateFile)) {
        $l = $line.Trim()
        if ($l -match '^last-upload (\d+)$') { $LastUpload = [long]$Matches[1] }
        elseif ($l) { $null = $Done.Add($l) }
    }
} else {
    [IO.File]::WriteAllText($StateFile, '', $Utf8)
}
$HashOf = @{}    # "path|size|time" -> sha256, so unchanged files are hashed once
$RetryAt = @{}   # sha256 -> time before which a failed save is not tried again

function Write-Log([string]$Message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Write-Host $line
    try { [IO.File]::AppendAllText($LogFile, $line + [Environment]::NewLine, $Utf8) } catch { }
}

# True when a save's file name belongs to one of the sessions (or no session is set).
function Test-Session([string]$Name) {
    if ($Sessions.Count -eq 0) { return $true }
    foreach ($s in $Sessions) {
        if ($Name.StartsWith($s + '_', [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Get-Saves {
    if (-not (Test-Path -LiteralPath $SaveDir -PathType Container)) { return @() }
    # A dedicated server keeps its settings in ServerSettings.<port>.sav next to the saves.
    $all = @(Get-ChildItem -LiteralPath $SaveDir -Filter '*.sav' -File -Recurse -Depth 1 -ErrorAction SilentlyContinue)
    $all = @($all | Where-Object { $_.Extension -eq '.sav' -and -not $_.Name.StartsWith('ServerSettings.') -and (Test-Session $_.Name) })
    return @($all | Sort-Object LastWriteTimeUtc)
}

# True once a file's size and time stop changing (a file untouched for longer than StableSeconds counts as written).
function Wait-Stable([IO.FileInfo]$File) {
    $File.Refresh()
    if (-not $File.Exists) { return $false }
    if ($File.Length -gt 0 -and ((Get-Date).ToUniversalTime() - $File.LastWriteTimeUtc).TotalSeconds -gt $StableSeconds) { return $true }
    $before = '{0}:{1}' -f $File.Length, $File.LastWriteTimeUtc.Ticks
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Seconds $StableSeconds
        $File.Refresh()
        if (-not $File.Exists) { return $false }
        $after = '{0}:{1}' -f $File.Length, $File.LastWriteTimeUtc.Ticks
        if ($after -eq $before -and $File.Length -gt 0) { return $true }
        $before = $after
    }
    return $false
}

function Get-SaveHash([IO.FileInfo]$File) {
    $key = '{0}|{1}|{2}' -f $File.FullName, $File.Length, $File.LastWriteTimeUtc.Ticks
    if ($HashOf.ContainsKey($key)) { return $HashOf[$key] }
    if (-not (Wait-Stable $File)) { return $null }
    $key = '{0}|{1}|{2}' -f $File.FullName, $File.Length, $File.LastWriteTimeUtc.Ticks
    try { $hash = (Get-FileHash -LiteralPath $File.FullName -Algorithm SHA256).Hash.ToLowerInvariant() } catch { return $null }
    $HashOf[$key] = $hash
    return $hash
}

function Set-Done([string]$Hash) {
    $null = $Done.Add($Hash)
    [IO.File]::AppendAllText($StateFile, $Hash + "`n", $Utf8)
}

function Set-LastUpload {
    $script:LastUpload = Get-Epoch
    [IO.File]::AppendAllText($StateFile, "last-upload $($script:LastUpload)`n", $Utf8)
}

# One upload: @{ Code = HTTP status (0: no answer); Body = the answer's text }.
function Send-Save([IO.FileInfo]$File) {
    $params = @{
        Uri                = $UploadUrl
        Method             = 'Post'
        InFile             = $File.FullName
        ContentType        = 'application/octet-stream'
        Headers            = @{ 'Authorization' = "Bearer $ApiKey"; 'X-Save-Name' = [Uri]::EscapeDataString($File.Name) }
        UseBasicParsing    = $true
        TimeoutSec         = 900
        MaximumRedirection = 0
    }
    try {
        if ($PSVersionTable.PSVersion.Major -ge 7) {
            $r = Invoke-WebRequest @params -SkipHttpErrorCheck
        } else {
            $r = Invoke-WebRequest @params
        }
        return @{ Code = [int]$r.StatusCode; Body = [string]$r.Content }
    } catch [System.Net.WebException] {
        $resp = $_.Exception.Response
        if ($null -eq $resp) { return @{ Code = 0; Body = $_.Exception.Message } }
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream())
        try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
        return @{ Code = [int]$resp.StatusCode; Body = $body }
    } catch {
        return @{ Code = 0; Body = $_.Exception.Message }
    }
}

function Get-Field($Json, [string]$Name) {
    if ($null -ne $Json -and $Json.PSObject.Properties[$Name]) { return $Json.$Name }
    return ''
}

# 0 accepted (imported or added to the timeline), 3 done without counting as an upload (already in the world, or
# refused for good), 1 try again later, 2 the key was refused.
function Invoke-UploadOnce([IO.FileInfo]$File) {
    $res = Send-Save $File
    $json = $null
    try { $json = $res.Body | ConvertFrom-Json } catch { }
    $name = $File.Name
    $worldName = Get-Field (Get-Field $json 'world') 'name'
    switch ($res.Code) {
        { $_ -eq 200 -or $_ -eq 201 } {
            switch (Get-Field $json 'status') {
                'imported' { Write-Log ('Imported {0} into "{1}": {2} newly checked, factory snapshot {3}.' -f $name, $worldName, (Get-Field $json 'newlyChecked'), (Get-Field $json 'snapshot')) }
                'snapshot' { Write-Log ('Added {0} to the timeline of "{1}" (older than the last import).' -f $name, $worldName) }
                'duplicate' { Write-Log ('{0} is already in "{1}".' -f $name, $worldName) }
                default { Write-Log "Uploaded $name (HTTP $($res.Code))." }
            }
            if ($res.Code -eq 201) { return 0 }
            return 3
        }
        { $_ -in 400, 409, 413, 415 } {
            Write-Log ("Server refused {0} (HTTP {1}): {2} It is not tried again." -f $name, $res.Code, (Get-Field $json 'message'))
            return 3
        }
        { $_ -in 401, 403, 404 } {
            Write-Log "ERROR: the server refused the API key (HTTP $($res.Code)). It may have been revoked: create a new one in your profile (`"Automatic upload`") and download the script again."
            return 2
        }
        0 {
            Write-Log "Could not reach ${ServerUrl}: $($res.Body) Will try again."
            return 1
        }
        default {
            Write-Log ("Upload of {0} failed (HTTP {1}): {2} Will try again." -f $name, $res.Code, (Get-Field $json 'message'))
            return 1
        }
    }
}

# Uploads with retries (10 s, 30 s, 90 s); after that the save waits 10 minutes (an hour when the key was refused).
function Invoke-Upload([IO.FileInfo]$File, [string]$Hash) {
    Write-Log "Uploading $($File.Name) ..."
    for ($attempt = 1; $attempt -le 4; $attempt++) {
        $rc = Invoke-UploadOnce $File
        if ($rc -eq 0 -or $rc -eq 3) {
            Set-Done $Hash
            $RetryAt.Remove($Hash)
            if ($rc -eq 0) { Set-LastUpload }
            return
        }
        if ($rc -eq 2) { $RetryAt[$Hash] = (Get-Date).AddHours(1); return }
        if ($attempt -lt 4) { Start-Sleep -Seconds (10 * [Math]::Pow(3, $attempt - 1)) }
    }
    $RetryAt[$Hash] = (Get-Date).AddMinutes(10)
}

function Invoke-Scan {
    $script:DueAt = [long]0
    if (-not (Test-Path -LiteralPath $SaveDir -PathType Container)) {
        Write-Log "Waiting for the save folder $SaveDir to appear ..."
        return
    }
    $saves = @(Get-Saves)
    if ($saves.Count -eq 0) { $script:FirstRun = $false; return }
    if ($script:FirstRun) {
        # First start: older saves already there are left alone (add them with "Add older saves" in the browser).
        for ($i = 0; $i -lt $saves.Count - 1; $i++) {
            $h = Get-SaveHash $saves[$i]
            if ($h -and -not $Done.Contains($h)) { Set-Done $h }
        }
        if ($saves.Count -gt 1) { Write-Log "First start: $($saves.Count) saves found; only the newest is uploaded." }
        $script:FirstRun = $false
    }
    if ($UploadMode -eq 'newest') { $saves = @($saves[-1]) }
    # The saves to upload, oldest first: new, written, and not waiting after a failed upload.
    $pending = New-Object System.Collections.ArrayList
    foreach ($file in $saves) {
        $h = Get-SaveHash $file
        if (-not $h -or $Done.Contains($h)) { continue }
        if ($RetryAt.ContainsKey($h) -and (Get-Date) -lt $RetryAt[$h]) { continue }
        $null = $pending.Add(@{ File = $file; Hash = $h })
    }
    if ($pending.Count -eq 0) { return }
    if ($IntervalSeconds -eq 0) {
        foreach ($p in $pending) { Invoke-Upload $p.File $p.Hash }
        return
    }
    $now = Get-Epoch
    if ($script:LastUpload -gt $now) { $script:LastUpload = $now }   # the clock went back: wait one interval at most
    $newest = $pending[$pending.Count - 1]
    if ($now -lt $script:LastUpload + $IntervalSeconds) {
        $script:DueAt = $script:LastUpload + $IntervalSeconds
        if ($script:WaitLogged -ne $newest.Hash) {
            Write-Log ("{0} waits for the upload interval (one upload per {1} min); next upload in about {2} min." -f $newest.File.Name, $UploadIntervalMinutes, [Math]::Ceiling(($script:DueAt - $now) / 60))
            $script:WaitLogged = $newest.Hash
        }
        return
    }
    # Only the newest goes; the ones in between ("all" mode) are skipped for good.
    for ($i = 0; $i -lt $pending.Count - 1; $i++) {
        Write-Log "Skipped $($pending[$i].File.Name): a newer save came in within the upload interval."
        Set-Done $pending[$i].Hash
    }
    Invoke-Upload $newest.File $newest.Hash
}

$filterText = if ($Sessions.Count) { $Sessions -join ', ' } else { 'any session' }
$limitText = if ($IntervalSeconds -gt 0) { "at most one upload per $UploadIntervalMinutes min" } else { 'no upload interval' }
Write-Log "ficsmap save watcher: $SaveDir -> $ServerUrl ($filterText, $UploadMode, $limitText, watching and checking every ${PollSeconds}s)"

Invoke-Scan
if ($Once) { exit 0 }

$watcher = $null
try {
    while ($true) {
        if ($null -eq $watcher -and (Test-Path -LiteralPath $SaveDir -PathType Container)) {
            try {
                $watcher = New-Object System.IO.FileSystemWatcher($SaveDir, '*.sav')
                $watcher.IncludeSubdirectories = $true
                $watcher.NotifyFilter = [IO.NotifyFilters]'FileName, LastWrite, Size'
            } catch {
                $watcher = $null   # e.g. some network drives: keep checking every PollSeconds
            }
        }
        # A save waiting for the upload interval wakes the loop when its time is up.
        $wait = [long]$PollSeconds
        if ($DueAt -gt 0) {
            $left = $DueAt - (Get-Epoch) + 1
            if ($left -lt 1) { $left = 1 }
            if ($left -lt $wait) { $wait = $left }
        }
        if ($null -ne $watcher) {
            $null = $watcher.WaitForChanged([IO.WatcherChangeTypes]::All, [int]($wait * 1000))
        } else {
            Start-Sleep -Seconds $wait
        }
        Invoke-Scan
    }
} finally {
    if ($null -ne $watcher) { $watcher.Dispose() }
    Write-Log 'Stopped.'
}
