@echo off
rem pi-foreman: `foreman setup|update-check|retro|sync|session|radar|config|bench|findings|close|worktree|machine|dialogs|prs|parity|watch|pages|share|rounds|doctor|reports|pane-resume|session-ops|features|knowledge|test-run [args]` for cmd. reports takes list|show|set|expire|import|migrate (import: a session reports.jsonl; migrate: old backlog import).
setlocal
set "PF_HERE=%~dp0"
rem a GUI app's PATH has no node: the Node of the last Pi session (nodepath.ts) joins PATH
where node >nul 2>nul
if errorlevel 1 call :nodefallback
if /i "%~1"=="setup" goto setup
if /i "%~1"=="dialogs" goto dialogs
if /i "%~1"=="prs" goto prs
if /i "%~1"=="parity" goto parity
if /i "%~1"=="watch" goto watch
if /i "%~1"=="pages" goto pages
if /i "%~1"=="share" goto share
if /i "%~1"=="rounds" goto rounds
if /i "%~1"=="doctor" goto doctor
if /i "%~1"=="reports" goto reports
if /i "%~1"=="pane-resume" goto paneresume
if /i "%~1"=="session-ops" goto sessionops
if /i "%~1"=="features" goto features
if /i "%~1"=="knowledge" goto knowledge
if /i "%~1"=="test-run" goto testrun
rem the user's own packages; any other update-check is the Python report below
if /i "%~1"=="update-check" if "%~2"=="--packages" goto updatepackages
set "PF_PY=%PI_FOREMAN_PYTHON%"
set "PF_PYARGS="
set "PF_SCRIPT="
if /i "%~1"=="update-check" set "PF_SCRIPT=foreman_update_check.py"
if /i "%~1"=="retro" set "PF_SCRIPT=foreman_retro.py"
if /i "%~1"=="sync" set "PF_SCRIPT=foreman_sync.py"
if /i "%~1"=="session" set "PF_SCRIPT=foreman_session.py"
if /i "%~1"=="session" if not defined PI_FOREMAN_START_CHECK_SECONDS set "PI_FOREMAN_START_CHECK_SECONDS=3"
if /i "%~1"=="radar" set "PF_SCRIPT=foreman_radar.py"
if /i "%~1"=="config" set "PF_SCRIPT=foreman_config.py"
if /i "%~1"=="bench" set "PF_SCRIPT=foreman_bench.py"
if /i "%~1"=="findings" set "PF_SCRIPT=foreman_findings.py"
if /i "%~1"=="close" set "PF_SCRIPT=foreman_close.py"
if /i "%~1"=="worktree" set "PF_SCRIPT=foreman_worktree.py"
set "PF_FIRST="
if /i "%~1"=="machine" (set "PF_SCRIPT=foreman_session.py" & set "PF_FIRST= machine")
if not defined PF_SCRIPT if /i "%~1" equ "backlog" (echo foreman backlog is retired: use foreman reports ^(list^|show^|set^|expire^|migrate^) 1>&2 & exit /b 2)
if not defined PF_SCRIPT (echo usage: foreman setup^|update-check^|retro^|sync^|session^|radar^|config^|bench^|findings^|close^|worktree^|machine^|dialogs^|prs^|parity^|watch^|pages^|share^|rounds^|doctor^|reports^|pane-resume^|session-ops^|features^|knowledge^|test-run [args] 1>&2 & exit /b 2)
shift
set "PF_ARGS=%PF_FIRST%"
:collect
if "%~1"=="" goto boardcheck
set PF_ARGS=%PF_ARGS% %1
shift
goto collect
:boardcheck
rem switch board (extensions/core-adapter/board.ts; temporary, ts move): only a key listed in board-keys.txt (empty now) starts Node; exit 97 (no entry, PI_FOREMAN_LEGACY_PYTHON, or "not ported") continues with the unchanged Python route
set "PF_BKEY=%PF_SCRIPT:.py=%"
if exist "%PF_HERE%..\extensions\core-adapter\board-keys.txt" for /f "usebackq delims=" %%k in ("%PF_HERE%..\extensions\core-adapter\board-keys.txt") do if /i "%%k"=="%PF_BKEY%" goto boardnode
:pick
if defined PF_PY goto run
set "PF_FOUND=none"
where py >nul 2>nul
if errorlevel 1 goto pickpython
set "PF_PY=py"
set "PF_PYARGS=-3"
call :check
if not errorlevel 1 goto run
:pickpython
set "PF_PY=python"
set "PF_PYARGS="
where python >nul 2>nul
if errorlevel 1 goto nopython
call :check
if not errorlevel 1 goto run
:nopython
echo pi-foreman needs Python 3.13+; found %PF_FOUND%. Set PI_FOREMAN_PYTHON or install Python 3.13 (macOS: brew install python@3.13). 1>&2
exit /b 2
:check
call "%PF_PY%" %PF_PYARGS% -c "import sys; sys.exit(sys.version_info < (3, 13))" >nul 2>nul
set "PF_RC=%ERRORLEVEL%"
if "%PF_FOUND%"=="none" for /f "delims=" %%v in ('call "%PF_PY%" %PF_PYARGS% -c "import sys; print(sys.version.split()[0])" 2^>nul') do if defined PF_PYARGS (set "PF_FOUND=%PF_PY% %PF_PYARGS% %%v") else (set "PF_FOUND=%PF_PY% %%v")
exit /b %PF_RC%
:boardnode
where node >nul 2>nul
if errorlevel 1 goto pick
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 goto pick
node --no-warnings --experimental-strip-types "%PF_HERE%board-run.mjs" %PF_BKEY% -- %PF_ARGS%
set "PF_RC=%ERRORLEVEL%"
if not "%PF_RC%"=="97" exit /b %PF_RC%
goto pick
:dialogs
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman dialogs needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\dialogs-cli.ts" "%~2"
exit /b %ERRORLEVEL%
:prs
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman prs needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectr
if "%~1"=="" goto runprs
set PF_ARGS=%PF_ARGS% %1
shift
goto collectr
:runprs
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\prs-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:parity
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman parity needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectp
if "%~1"=="" goto runparity
set PF_ARGS=%PF_ARGS% %1
shift
goto collectp
:runparity
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\parity-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:watch
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman watch needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectw
if "%~1"=="" goto runwatch
set PF_ARGS=%PF_ARGS% %1
shift
goto collectw
:runwatch
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\watch-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:pages
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman pages needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectpg
if "%~1"=="" goto runpages
set PF_ARGS=%PF_ARGS% %1
shift
goto collectpg
:runpages
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\pages-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:share
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman share needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectsh
if "%~1"=="" goto runshare
set PF_ARGS=%PF_ARGS% %1
shift
goto collectsh
:runshare
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\share-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:rounds
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman rounds needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectro
if "%~1"=="" goto runrounds
set PF_ARGS=%PF_ARGS% %1
shift
goto collectro
:runrounds
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\rounds-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:doctor
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman doctor needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectdoc
if "%~1"=="" goto rundoctor
set PF_ARGS=%PF_ARGS% %1
shift
goto collectdoc
:rundoctor
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\doctor-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:reports
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman reports needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectrp
if "%~1"=="" goto runreports
set PF_ARGS=%PF_ARGS% %1
shift
goto collectrp
:runreports
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\reports-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:paneresume
rem for hand use (the PowerShell hook runs node itself); a too-old Node is silent, no node exits 127, as bin/foreman
where node >nul 2>nul
if errorlevel 1 exit /b 127
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 exit /b 0
shift
set "PF_ARGS="
:collectpr
if "%~1"=="" goto runpr
set PF_ARGS=%PF_ARGS% %1
shift
goto collectpr
:runpr
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\paneresume-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:sessionops
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman session-ops needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectso
if "%~1"=="" goto runsessionops
set PF_ARGS=%PF_ARGS% %1
shift
goto collectso
:runsessionops
node --no-warnings --experimental-strip-types "%PF_HERE%..\extensions\core-adapter\sessionops-cli.ts" %PF_ARGS%
exit /b %ERRORLEVEL%
:setup
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman setup needs Node ^>= 22.19 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collects
if "%~1"=="" goto runsetup
set PF_ARGS=%PF_ARGS% %1
shift
goto collects
:runsetup
node "%PF_HERE%..\setup.mjs" %PF_ARGS%
set "PF_RC=%ERRORLEVEL%"
if not "%PF_RC%"=="0" exit /b %PF_RC%
node --no-warnings --experimental-strip-types "%PF_HERE%..\scripts\foreman_review_warn.mjs" %PF_ARGS% 2>nul
exit /b 0
:features
shift
set "PF_ARGS="
:collectf
if "%~1"=="" goto runfeatures
set PF_ARGS=%PF_ARGS% %1
shift
goto collectf
:runfeatures
node "%PF_HERE%..\scripts\foreman_features.mjs" %PF_ARGS%
exit /b %ERRORLEVEL%
:knowledge
shift
set "PF_ARGS="
:collectk
if "%~1"=="" goto runknowledge
set PF_ARGS=%PF_ARGS% %1
shift
goto collectk
:runknowledge
node "%PF_HERE%..\scripts\foreman_knowledge.mjs" %PF_ARGS%
exit /b %ERRORLEVEL%
:testrun
shift
set "PF_ARGS="
:collecttr
if "%~1"=="" goto runtestrun
set PF_ARGS=%PF_ARGS% %1
shift
goto collecttr
:runtestrun
node "%PF_HERE%..\scripts\foreman_test_run.mjs" --generic %PF_ARGS%
exit /b %ERRORLEVEL%
:updatepackages
rem cmd searches the current folder first: a node.exe in an untrusted project must not run
set "NoDefaultCurrentDirectoryInExePath=1"
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)" >nul 2>nul
if errorlevel 1 (echo foreman update-check --packages needs Node ^>= 22.6 ^(--experimental-strip-types^) 1>&2 & exit /b 1)
shift
set "PF_ARGS="
:collectup
if "%~1"=="" goto runupdatepackages
set PF_ARGS=%PF_ARGS% %1
shift
goto collectup
:runupdatepackages
node --no-warnings --experimental-strip-types "%PF_HERE%..\scripts\foreman_pkg_updates.mjs" %PF_ARGS%
exit /b %ERRORLEVEL%
:run
set "PF_REC="
set "PF_AGENT=%PI_CODING_AGENT_DIR%"
if not defined PF_AGENT set "PF_AGENT=%USERPROFILE%\.pi\agent"
if "%PF_AGENT%"=="~" set "PF_AGENT=%USERPROFILE%"
if "%PF_AGENT:~0,2%"=="~\" set "PF_AGENT=%USERPROFILE%\%PF_AGENT:~2%"
if "%PF_AGENT:~0,2%"=="~/" set "PF_AGENT=%USERPROFILE%\%PF_AGENT:~2%"
set "PF_PAR=%PF_AGENT%\pi-foreman\state\parity"
set "PF_HOOK=%PF_HERE%..\scripts\parity_hook.py"
if exist "%PF_PAR%\record.on" if exist "%PF_HOOK%" set "PF_REC=1"
if defined PF_REC "%PF_PY%" %PF_PYARGS% -E -s "%PF_HOOK%" record --dir "%PF_PAR%" --entry launcher:foreman -- "%PF_HERE%..\scripts\%PF_SCRIPT%" %PF_ARGS%
if not defined PF_REC "%PF_PY%" %PF_PYARGS% -E -s "%PF_HERE%..\scripts\%PF_SCRIPT%" %PF_ARGS%
set "PF_RC=%ERRORLEVEL%"
rem update-check keeps its exit code; the knowledge nudge goes to stderr so --json stays clean (best effort)
if "%PF_SCRIPT%"=="foreman_update_check.py" node "%PF_HERE%..\scripts\foreman_knowledge.mjs" nudge 1>&2 2>nul
exit /b %PF_RC%

:nodefallback
set "PF_NREC=%PI_CODING_AGENT_DIR%"
if not defined PF_NREC set "PF_NREC=%USERPROFILE%\.pi\agent"
set "PF_NREC=%PF_NREC%\pi-foreman\state\node-path"
if not exist "%PF_NREC%" exit /b 0
set "PF_NBIN="
set /p PF_NBIN=<"%PF_NREC%"
if not defined PF_NBIN exit /b 0
for %%i in ("%PF_NBIN%") do if exist "%%~dpinode.exe" set "PATH=%%~dpi;%PATH%"
exit /b 0
