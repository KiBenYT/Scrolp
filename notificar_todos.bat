@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

REM ============================================================================
REM CONFIGURACOES DO BROADCAST ADMIN - SCROLP
REM Altere SERVER_URL para o endereco da Wispbyte quando estiver em producao
REM ============================================================================
set "SERVER_URL=http://localhost:3000"
set "ADMIN_KEY=scrolp-admin-secret-2026"

echo ==================================================
echo   SCROLP - Enviar Notificacao Global (Admin)
echo ==================================================
echo Servidor: %SERVER_URL%
echo.

set "NOTIF_TITLE="
set /p "NOTIF_TITLE=1. Titulo da notificacao: "
if "!NOTIF_TITLE!"=="" (
  echo [Erro] O titulo nao pode ficar vazio.
  pause
  exit /b 1
)

set "NOTIF_MESSAGE="
set /p "NOTIF_MESSAGE=2. Mensagem da notificacao: "
if "!NOTIF_MESSAGE!"=="" (
  echo [Erro] A mensagem nao pode ficar vazia.
  pause
  exit /b 1
)

echo.
echo Enviando notificacao para todos os usuarios...

set "RESP_FILE=%TEMP%\scrolp_broadcast_resp.txt"
set "HTTP_STATUS="

for /f "delims=" %%i in ('curl.exe -s -o "%RESP_FILE%" -w "%%{http_code}" -X POST "%SERVER_URL%/api/admin/broadcast" -H "x-admin-key: %ADMIN_KEY%" --data-urlencode "title=!NOTIF_TITLE!" --data-urlencode "message=!NOTIF_MESSAGE!"') do set "HTTP_STATUS=%%i"

echo.
if "!HTTP_STATUS!"=="201" (
  echo [SUCESSO] Notificacao enviada para todos os usuarios!
  if exist "%RESP_FILE%" type "%RESP_FILE%"
  echo.
) else if "!HTTP_STATUS!"=="200" (
  echo [SUCESSO] Notificacao enviada para todos os usuarios!
  if exist "%RESP_FILE%" type "%RESP_FILE%"
  echo.
) else (
  echo [FALHA] Nao foi possivel enviar a notificacao. Codigo HTTP: !HTTP_STATUS!
  if exist "%RESP_FILE%" type "%RESP_FILE%"
  echo.
  echo Verifique se o servidor esta online e se a ADMIN_KEY confere com server.js.
)

if exist "%RESP_FILE%" del /f /q "%RESP_FILE%" >nul 2>&1
echo.
pause
