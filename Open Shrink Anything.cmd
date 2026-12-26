@echo off
setlocal
title Shrink Anything
node "%~dp0dist\launch.js" %*
if errorlevel 1 (
  echo.
  echo Check the project path and Node.js 26 installation.
  pause
  exit /b 1
)
