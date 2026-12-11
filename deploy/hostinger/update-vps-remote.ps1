# Alias: el despliegue de este repo en el VPS compartido es SOLO Yatir.
# Ver deploy/hostinger/update-yatir-remote.ps1 y .cursor/rules/vps-deploy-yatir-only.mdc

param(
  [string]$SshHost = '76.13.97.223',
  [string]$SshUser = 'agenteia',
  [int]$SshPort = 22,
  [string]$IdentityFile = "$env:USERPROFILE\.ssh\agente_vps",
  [string]$GitRef = 'main'
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $here 'update-yatir-remote.ps1') @PSBoundParameters