<#
.SYNOPSIS
  vc-commit.ps1 - Deterministic commit/push executor (replaces the `version-control` agent).

.DESCRIPTION
  Reads a pre-approved JSON manifest and executes it literally: no diff inspection,
  no invented messages, no questions. Prints ONE compact JSON line and uses a stable
  exit code (same convention as orq-git.ps1). Never force-pushes, resets, amends or retries.

  Manifest (UTF-8 JSON):
    { "push": true,
      "commits": [ { "msg": "feat: x", "files": ["src/a.ts", "docs/My File (1).md"] } ] }

  Steps: 1) sensitive-file check  2) clean-index pre-check  3) commit loop
         (git add -- <files> ; git commit -F <tmpfile>)  4) optional safe push.

  Exit codes: 0 OK | 2 BLOCKED (nothing changed) | 5 ERROR (git/remote error)
  Output    : {"status":"OK|BLOCKED|ERROR","commits":[{"hash","msg"}],"pushed":bool,"notes":"..."}

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File vc-commit.ps1 -ManifestFile "C:\tmp\commit-manifest.json"
  powershell -NoProfile -ExecutionPolicy Bypass -File vc-commit.ps1 -ManifestFile m.json -NoPush
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ManifestFile,
    [string]$Repo = (Get-Location).Path,
    [switch]$NoPush
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

$script:Created = New-Object System.Collections.ArrayList
$script:Pushed = $false

function Write-Result {
    param([string]$Status, [string]$Notes = 'none', [int]$Code = 0)
    $o = [ordered]@{
        status  = $Status
        commits = @($script:Created.ToArray())
        pushed  = $script:Pushed
        notes   = $Notes
    }
    Write-Output ($o | ConvertTo-Json -Depth 6 -Compress)
    exit $Code
}

function Invoke-Git {
    param([string[]]$GitArgs)
    # stdout/stderr kept apart so git warnings (CRLF notices, etc.) never corrupt parsed values.
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $all = @(& git -C $Repo @GitArgs 2>&1)
        $code = $LASTEXITCODE
    }
    finally { $ErrorActionPreference = $prev }
    $out = @($all | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] })
    $err = @($all | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.Exception.Message })
    [pscustomobject]@{ Code = $code; Out = ($out -join "`n").Trim(); Err = ($err -join "`n").Trim() }
}

$SensitiveRegex = '(^|/)\.env(\.[^/]*)?$|\.(key|pem|pfx|p12)$|(^|/)id_(rsa|ed25519)|credentials[^/]*\.json$|secrets[^/]*\.json$|secret[^/]*\.ya?ml$|secret[^/]*\.toml$|(^|/)\.npmrc$|(^|/)\.pypirc$'
$SafeEnvRegex = '(^|/)\.env\.(example|sample|template)$'

# ---- 0. manifest -----------------------------------------------------------
if (-not (Test-Path -LiteralPath $ManifestFile)) { Write-Result 'BLOCKED' "Manifest not found: $ManifestFile" 2 }
try {
    $m = Get-Content -LiteralPath $ManifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
}
catch { Write-Result 'BLOCKED' "Invalid manifest JSON: $($_.Exception.Message)" 2 }

$commits = @($m.commits)
if ($commits.Count -eq 0) { Write-Result 'BLOCKED' 'Manifest has no commits.' 2 }
$doPush = ($m.push -eq $true) -and (-not $NoPush)

foreach ($c in $commits) {
    if ([string]::IsNullOrWhiteSpace([string]$c.msg)) { Write-Result 'BLOCKED' 'A commit entry has an empty msg.' 2 }
    if (@($c.files).Count -eq 0) { Write-Result 'BLOCKED' "Commit '$($c.msg)' has no files." 2 }
    if (([string]$c.msg) -match "(?m)^'@") { Write-Result 'BLOCKED' "Commit msg has a line starting with '@." 2 }
}

$inRepo = Invoke-Git @('rev-parse', '--is-inside-work-tree')
if ($inRepo.Code -ne 0) { Write-Result 'BLOCKED' "Not a git repository: $Repo" 2 }

# ---- 1. sensitive-file check ------------------------------------------------
$bad = @()
foreach ($c in $commits) {
    foreach ($f in @($c.files)) {
        $p = ([string]$f).Replace('\', '/')
        if (($p -match $SensitiveRegex) -and ($p -notmatch $SafeEnvRegex)) { $bad += $p }
    }
}
if ($bad.Count -gt 0) { Write-Result 'BLOCKED' ('Sensitive files in manifest: ' + (($bad | Select-Object -Unique) -join ', ')) 2 }

# ---- 2. clean-index pre-check ----------------------------------------------
$staged = Invoke-Git @('diff', '--cached', '--name-only')
if ($staged.Code -ne 0) { Write-Result 'ERROR' "git diff --cached failed: $($staged.Err)" 5 }
if ($staged.Out) { Write-Result 'BLOCKED' ('Index not clean, pre-staged files: ' + (($staged.Out -split "`n") -join ', ')) 2 }

# ---- 3. commit loop ---------------------------------------------------------
foreach ($c in $commits) {
    $files = @($c.files | ForEach-Object { [string]$_ })
    $add = Invoke-Git (@('add', '--') + $files)
    if ($add.Code -ne 0) { Write-Result 'ERROR' "git add failed for '$($c.msg)': $($add.Err)" 5 }

    $tmp = [System.IO.Path]::GetTempFileName()
    try {
        [System.IO.File]::WriteAllText($tmp, ([string]$c.msg + "`n"), (New-Object System.Text.UTF8Encoding $false))
        $cm = Invoke-Git @('commit', '-F', $tmp)
    }
    finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    if ($cm.Code -ne 0) { Write-Result 'ERROR' "git commit failed for '$($c.msg)': $($cm.Err) $($cm.Out)" 5 }

    $h = Invoke-Git @('rev-parse', '--short', 'HEAD')
    [void]$script:Created.Add([ordered]@{ hash = $h.Out; msg = ([string]$c.msg -split "`n")[0] })
}

# ---- 4. push ----------------------------------------------------------------
if ($doPush) {
    $remotes = Invoke-Git @('remote')
    if ($remotes.Code -ne 0) { Write-Result 'ERROR' "git remote check failed (local commits kept): $($remotes.Err)" 5 }
    if (-not $remotes.Out) {
        Write-Result 'OK' 'No git remote configured; committed locally only.' 0
    }
    $br = Invoke-Git @('branch', '--show-current')
    if (-not $br.Out) { Write-Result 'ERROR' 'Detached HEAD; cannot push safely.' 5 }
    $up = Invoke-Git @('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')
    if ($up.Code -eq 0) { $ps = Invoke-Git @('push') }
    else {
        $firstRemote = ($remotes.Out -split "`n" | Where-Object { $_.Trim() } | Select-Object -First 1).Trim()
        $ps = Invoke-Git @('push', '-u', $firstRemote, 'HEAD')
    }
    if ($ps.Code -ne 0) { Write-Result 'ERROR' "git push failed (local commits kept): $($ps.Err)" 5 }
    $script:Pushed = $true
}

Write-Result 'OK'
