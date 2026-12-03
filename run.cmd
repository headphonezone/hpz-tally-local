@echo off
cd /d "%~dp0"
echo Starting HPZ Tally app (Material Out + Stock Journal)...
if not exist .env echo WARNING: no .env found - copy .env.example to .env, or the Stock Journal tab cannot reach RMS.
start "" http://localhost:7654
:again
node server.mjs
rem exit code 75 = the app updated itself from GitHub and wants to start again with the new code
if %errorlevel%==75 goto again
pause
