param(
  [string]$Time = "07:30",
  [string]$TaskName = "FamilyCFO-DailySync"
)

$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$NpmPath = (Get-Command npm.cmd -ErrorAction Stop).Source

$Action = New-ScheduledTaskAction -Execute $NpmPath -Argument "run sync" -WorkingDirectory $ProjectDir
$Trigger = New-ScheduledTaskTrigger -Daily -At $Time
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Write-Host "Scheduled task '$TaskName' created: runs 'npm run sync' daily at $Time from $ProjectDir" -ForegroundColor Green
