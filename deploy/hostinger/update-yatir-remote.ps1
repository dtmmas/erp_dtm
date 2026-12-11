# Despliegue de erp_dtm en produccion: SOLO /var/www/yatir (yatir-api).
# No ejecutar update-vps.sh ni este script contra otras carpetas del mismo VPS.

param(
  [string]$SshHost = '76.13.97.223',
  [string]$SshUser = 'agenteia',
  [int]$SshPort = 22,
  [string]$IdentityFile = "$env:USERPROFILE\.ssh\agente_vps",
  [string]$GitRef = 'main'
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path $IdentityFile)) {
  throw "No se encuentra la clave SSH: $IdentityFile"
}

$remoteBody = @"
set -euo pipefail
dir=/var/www/yatir
app=yatir-api
port=4103
echo '==> Actualizando SOLO yatir'
sudo git -C "`$dir" remote set-url origin https://github.com/dtmmas/erp_dtm.git
sudo git -C "`$dir" fetch origin $GitRef
sudo git -C "`$dir" checkout $GitRef 2>/dev/null || sudo git -C "`$dir" checkout -B $GitRef
sudo git -C "`$dir" reset --hard origin/$GitRef
sudo git -C "`$dir" rev-parse --short HEAD
cd "`$dir/client"
sudo npm install
sudo npm run build
cd "`$dir/server"
sudo npm install
sudo pm2 restart "`$app" --update-env
sleep 2
curl -sf "http://127.0.0.1:`${port}/api/health" && echo ' health OK yatir'
sudo pm2 save
echo DEPLOY_YATIR_DONE
"@

$sshArgs = @(
  '-i', $IdentityFile,
  '-p', $SshPort,
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=accept-new',
  "${SshUser}@${SshHost}",
  'bash -s'
)

Write-Host "==> Desplegando yatir en ${SshUser}@${SshHost}:${SshPort} (ref $GitRef)"
$remoteBody | & ssh @sshArgs
Write-Host "==> Listo"