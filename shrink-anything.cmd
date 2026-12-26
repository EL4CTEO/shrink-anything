@echo off
setlocal
node "%~dp0dist\cli.js" %*
exit /b %errorlevel%
