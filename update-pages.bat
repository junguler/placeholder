@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0"
set "OUT=pages.txt"

> "%OUT%" (
    for /f "delims=" %%F in ('dir /b /a-d /on *.html 2^>nul') do (
        if /i not "%%F"=="index.html" (
            echo %%F
        )
    )
)

echo Updated %OUT%.
timeout /t 1 >nul