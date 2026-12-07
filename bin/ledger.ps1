# pi-foreman: `ledger` for Pi's powershell tool (Pi starts it with -ExecutionPolicy Bypass).
# Same binding as bin/ledger: PI_SESSION_ID -> CLAUDE_CODE_SESSION_ID, PI_FOREMAN_STATE_DIR -> TMPDIR.
$script = Join-Path $PSScriptRoot '..\core\scripts\ledger.py'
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
# parity recorder (temporary, ts move): record.on and the hook both present -> the direct run goes through the hook
$pfAgent = $env:PI_CODING_AGENT_DIR
if (-not $pfAgent) { $pfAgent = Join-Path $HOME '.pi\agent' } elseif ($pfAgent -eq '~') { $pfAgent = $HOME } elseif ($pfAgent.StartsWith('~/') -or $pfAgent.StartsWith('~\')) { $pfAgent = Join-Path $HOME $pfAgent.Substring(2) }
$pfPar = Join-Path $pfAgent 'pi-foreman\state\parity'
$pfHook = Join-Path $PSScriptRoot '..\scripts\parity_hook.py'
$pfRec = (Test-Path -LiteralPath (Join-Path $pfPar 'record.on')) -and (Test-Path -LiteralPath $pfHook)
$oldSid = $env:CLAUDE_CODE_SESSION_ID
$oldTmp = $env:TMPDIR
try {
    $env:CLAUDE_CODE_SESSION_ID = $env:PI_SESSION_ID
    if ($env:PI_FOREMAN_STATE_DIR) { $env:TMPDIR = $env:PI_FOREMAN_STATE_DIR }
    # the run holds the cross-process <ledger>.lock via bin\ledger-run.mjs (Node on PATH, 22.6+); no usable node: run unlocked
    $node = Get-Command node -ErrorAction SilentlyContinue
    $nodeOk = $false
    if ($node) {
        & $node.Source -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" 2>$null
        $nodeOk = ($LASTEXITCODE -eq 0)
    }
    if ($nodeOk) {
        & $node.Source --no-warnings --experimental-strip-types (Join-Path $PSScriptRoot 'ledger-run.mjs') $script $py @pre '--' @args
    } else {
        if ($pfRec) {
            & $py @pre -X utf8 -E -s $pfHook record --dir $pfPar --entry launcher:ledger -- $script @args
        } else {
            & $py @pre -X utf8 -E -s $script @args
        }
    }
    $code = $LASTEXITCODE
} finally {
    $env:CLAUDE_CODE_SESSION_ID = $oldSid
    $env:TMPDIR = $oldTmp
}
exit $code
