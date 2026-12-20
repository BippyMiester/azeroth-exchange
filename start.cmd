@echo off
setlocal
rem Azeroth Exchange start script (Windows).
rem - Creates the data directory when missing.
rem - Installs dependencies only when node_modules/ is missing.
rem - Loads a gitignored data\local.env (KEY=VALUE lines) into the environment when present.
rem - When the port is already listening: exits quietly with code 0 if it is OUR app
rem   (logon-triggered starts never double-run), or fails loudly when another program holds it.
rem - Opens the default browser after the server answers, unless AZEROTH_SILENT=1 is set
rem   (scheduled-task starts set that flag to stay headless).

cd /d "%~dp0"

if not exist "data" mkdir "data"

if not exist "node_modules" (
  echo First run: installing dependencies, please wait
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo npm install failed. Install Node.js 20 or newer, then run this script again.
    exit /b 1
  )
)

if exist "data\local.env" (
  for /f "usebackq eol=# tokens=1,* delims==" %%a in ("data\local.env") do set "%%a=%%b"
)

for /f "usebackq delims=" %%w in (`node scripts\probe-port.js`) do set "PROBE=%%w"

if "%PROBE%"=="OURS" (
  echo Azeroth Exchange is already running on http://localhost:4780
  exit /b 0
)
if "%PROBE%"=="OTHER" (
  echo PORT 4780 IS BUSY: another program is listening on it and it is not this app.
  echo Stop that program, or change the port on the settings page, then run this script again.
  exit /b 1
)

if not "%AZEROTH_SILENT%"=="1" (
  start "" /min powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command "for ($i = 0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 500; try { Invoke-WebRequest -Uri 'http://127.0.0.1:4780/setup' -UseBasicParsing -TimeoutSec 2 | Out-Null; break } catch { } }; try { Start-Process 'http://localhost:4780' -ErrorAction Stop } catch { }"
)

node src\server.js
exit /b %ERRORLEVEL%
