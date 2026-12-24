# pi-foreman: `foreman setup|update-check|retro|sync|session|radar|config|bench|findings|close|worktree|machine|dialogs|prs|parity|watch|pages|share|rounds|doctor|reports|pane-resume|session-ops|features|knowledge|test-run [args]` for PowerShell. reports takes list|show|set|expire|import|migrate (import: a session reports.jsonl; migrate: old backlog import).
$sub = if ($args.Count -gt 0) { [string]$args[0] } else { '' }
$rest = @(if ($args.Count -gt 1) { $args[1..($args.Count - 1)] })
if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) {
    # a GUI app's PATH has no node: the Node of the last Pi session (nodepath.ts) joins PATH
    $agentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HOME '.pi/agent' }
    $rec = Join-Path $agentDir 'pi-foreman/state/node-path'
    $nbin = if (Test-Path -LiteralPath $rec) { (Get-Content -LiteralPath $rec -TotalCount 1) } else { $null }
    if ($nbin) {
        $ndir = Split-Path -Parent $nbin
        # only a folder that holds node(.exe) joins PATH (Pi may have run from a binary not named node)
        if ($ndir -and ((Test-Path -LiteralPath (Join-Path $ndir 'node.exe') -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $ndir 'node') -PathType Leaf))) { $env:PATH = $ndir + [IO.Path]::PathSeparator + $env:PATH }
    }
}
if ($sub -eq 'setup') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman setup needs Node >= 22.19'); exit 1 }
    & node (Join-Path $PSScriptRoot '..\setup.mjs') @rest
    $rc = $LASTEXITCODE
    if ($rc -eq 0) {
        & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\scripts\foreman_review_warn.mjs') @rest 2>$null
    }
    exit $rc
}
if ($sub -eq 'pane-resume') {
    # for hand use (the PowerShell hook runs node itself); a too-old Node is silent, no node exits 127, as bin/foreman
    if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) { exit 127 }
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { exit 0 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\paneresume-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'session-ops') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman session-ops needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\sessionops-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'features') {
    & node (Join-Path $PSScriptRoot '..\scripts\foreman_features.mjs') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'test-run') {
    & node (Join-Path $PSScriptRoot '..\scripts\foreman_test_run.mjs') --generic @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'knowledge') {
    & node (Join-Path $PSScriptRoot '..\scripts\foreman_knowledge.mjs') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'prs') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman prs needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\prs-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'parity') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman parity needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\parity-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'watch') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman watch needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\watch-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'pages') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman pages needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\pages-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'share') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman share needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\share-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'rounds') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman rounds needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\rounds-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'doctor') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman doctor needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\doctor-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'reports') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman reports needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\reports-cli.ts') @rest
    exit $LASTEXITCODE
}
if ($sub -eq 'dialogs') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman dialogs needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\extensions\core-adapter\dialogs-cli.ts') @rest
    exit $LASTEXITCODE
}
# the user's own packages; any other update-check is the Python report below
if ($sub -eq 'update-check' -and $rest.Count -gt 0 -and $rest[0] -eq '--packages') {
    & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('foreman update-check --packages needs Node >= 22.6 (--experimental-strip-types)'); exit 1 }
    & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot '..\scripts\foreman_pkg_updates.mjs') @rest
    exit $LASTEXITCODE
}
switch ($sub) {
    'update-check' { $name = 'foreman_update_check.py' }
    'retro' { $name = 'foreman_retro.py' }
    'sync' { $name = 'foreman_sync.py' }
    'session' { $name = 'foreman_session.py'; if (-not $env:PI_FOREMAN_START_CHECK_SECONDS) { $env:PI_FOREMAN_START_CHECK_SECONDS = '3' } }
    'radar' { $name = 'foreman_radar.py' }
    'config' { $name = 'foreman_config.py' }
    'bench' { $name = 'foreman_bench.py' }
    'findings' { $name = 'foreman_findings.py' }
    'close' { $name = 'foreman_close.py' }
    'worktree' { $name = 'foreman_worktree.py' }
    'machine' { $name = 'foreman_session.py'; $rest = @('machine') + @($rest) }
    default { if ("$sub" -eq 'backlog') { [Console]::Error.WriteLine('foreman backlog is retired: use foreman reports (list|show|set|expire|migrate)'); exit 2 }; [Console]::Error.WriteLine('usage: foreman setup|update-check|retro|sync|session|radar|config|bench|findings|close|worktree|machine|dialogs|prs|parity|watch|pages|share|rounds|doctor|reports|pane-resume|session-ops|features|knowledge|test-run [args]'); exit 2 }
}
$script = Join-Path $PSScriptRoot "..\scripts\$name"
# switch board (extensions/core-adapter/board.ts; temporary, ts move): only a key listed in board-keys.txt (empty now) starts Node; exit 97 (no entry, PI_FOREMAN_LEGACY_PYTHON, or "not ported") continues with the unchanged Python route
$bkFile = Join-Path $PSScriptRoot '..\extensions\core-adapter\board-keys.txt'
if ((Test-Path -LiteralPath $bkFile -PathType Leaf) -and (@(Get-Content -LiteralPath $bkFile) -contains [IO.Path]::GetFileNameWithoutExtension($name))) {
    if (Get-Command node -CommandType Application -ErrorAction SilentlyContinue) {
        & node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
        if ($LASTEXITCODE -eq 0) {
            & node --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot 'board-run.mjs') ([IO.Path]::GetFileNameWithoutExtension($name)) '--' @rest
            if ($LASTEXITCODE -ne 97) { exit $LASTEXITCODE }
        }
    }
}
$py = $env:PI_FOREMAN_PYTHON
$pre = @()
if (-not $py) {
    $found = 'none'
    foreach ($cand in @(@{ Name = 'py'; Pre = @('-3') }, @{ Name = 'python'; Pre = @() })) {
        if (-not (Get-Command $cand.Name -ErrorAction SilentlyContinue)) { continue }
        $ver = & $cand.Name @($cand.Pre) -c 'import sys; print(sys.version.split()[0])' 2>$null
        if ($found -eq 'none') { $found = "$($cand.Name) $ver" }
        & $cand.Name @($cand.Pre) -c 'import sys; sys.exit(sys.version_info < (3, 13))' 2>$null
        if ($LASTEXITCODE -eq 0) { $py = $cand.Name; $pre = $cand.Pre; break }
    }
    if (-not $py) {
        [Console]::Error.WriteLine("pi-foreman needs Python 3.13+; found $found. Set PI_FOREMAN_PYTHON or install Python 3.13 (macOS: brew install python@3.13).")
        exit 2
    }
}
# parity recorder (temporary, ts move): record.on and the hook both present -> the run goes through the hook
$pfAgent = $env:PI_CODING_AGENT_DIR
if (-not $pfAgent) { $pfAgent = Join-Path $HOME '.pi\agent' } elseif ($pfAgent -eq '~') { $pfAgent = $HOME } elseif ($pfAgent.StartsWith('~/') -or $pfAgent.StartsWith('~\')) { $pfAgent = Join-Path $HOME $pfAgent.Substring(2) }
$pfPar = Join-Path $pfAgent 'pi-foreman\state\parity'
$pfHook = Join-Path $PSScriptRoot '..\scripts\parity_hook.py'
$pfRec = (Test-Path -LiteralPath (Join-Path $pfPar 'record.on')) -and (Test-Path -LiteralPath $pfHook)
if ($pfRec) {
    & $py @pre -E -s $pfHook record --dir $pfPar --entry launcher:foreman -- $script @rest
} else {
    & $py @pre -E -s $script @rest
}
$rc = $LASTEXITCODE
if ($sub -eq 'update-check') {
    # update-check keeps its exit code; the knowledge nudge goes to stderr so --json stays clean (best effort)
    try { & node (Join-Path $PSScriptRoot '..\scripts\foreman_knowledge.mjs') nudge 2>$null | ForEach-Object { [Console]::Error.WriteLine($_) } } catch { }
}
exit $rc
