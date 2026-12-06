param(
    [Parameter(Mandatory)][ValidateSet('Install', 'Restart', 'Stop', 'Remove')][string]$Action,
    [Parameter(Mandatory)][string]$Root
)
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sid = $owner.Value
$server = "Nuko-Server-$sid"
$update = "Nuko-Update-$sid"

if ($Action -eq 'Remove') {
    foreach ($name in $update, $server) {
        if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
            Disable-ScheduledTask -TaskName $name | Out-Null
            Stop-ScheduledTask -TaskName $name
            Unregister-ScheduledTask -TaskName $name -Confirm:$false
        }
    }
    return
}

# Stop leaves the task disabled, so its recovery trigger can't start it; Restart enables it again.
if ($Action -eq 'Restart' -or $Action -eq 'Stop') {
    # The server holds the Nuko home's ownership lock until its process exits, which can be well
    # after its port closes. A server started before then exits at once.
    $old = $null
    try {
        $runtime = Get-Content -LiteralPath (Join-Path $Root 'userdata/server-runtime.json') -Raw | ConvertFrom-Json
        $process = Get-Process -Id $runtime.pid -ErrorAction Stop
        $published = ([DateTime]$runtime.startedAt).ToUniversalTime()
        $started = $process.StartTime.ToUniversalTime()
        # A reused PID belongs to a process that did not start just before the server wrote this file.
        if ($process.ProcessName -eq 'node' -and $started -le $published -and $started -ge $published.AddMinutes(-5)) {
            $old = $process
        }
    } catch {}
    Disable-ScheduledTask -TaskName $server | Out-Null
    try {
        Stop-ScheduledTask -TaskName $server
        # windows-serve.ts ends a server that has not exited after 20 seconds.
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        while ((Get-ScheduledTask -TaskName $server).State -eq 'Running' -or
            ($old -and !$old.HasExited) -or
            (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 4773 -State Listen -ErrorAction SilentlyContinue)) {
            if ([DateTime]::UtcNow -ge $deadline) { throw 'The Nuko task did not stop.' }
            Start-Sleep -Milliseconds 250
        }
    } finally {
        if ($Action -eq 'Restart') { Enable-ScheduledTask -TaskName $server | Out-Null }
    }
} else {
    $maintenance = Join-Path $Root 'maintenance'
    $conhost = Join-Path $env:SystemRoot 'System32/conhost.exe'
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $powershell = Join-Path $PSHOME 'powershell.exe'
    $launch = Join-Path $maintenance 'windows-launch.ps1'
    $command = '--headless "{0}" -NoProfile -ExecutionPolicy Bypass -File "{1}"' -f $powershell, $launch
    $serverAction = New-ScheduledTaskAction -Execute $conhost -Argument "$command serve" -WorkingDirectory $maintenance
    $updateAction = New-ScheduledTaskAction -Execute $conhost -Argument "$command update" -WorkingDirectory $maintenance
    $serverSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $updateSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $signIn = New-ScheduledTaskTrigger -AtLogOn -User $user
    # conhost returns zero even if the server crashes. IgnoreNew keeps the running instance.
    $recover = New-ScheduledTaskTrigger -Once -At ([DateTime]::Today.AddDays(-1)) -RepetitionInterval (New-TimeSpan -Minutes 1)
    # Every 10 minutes: a new main installs soon, and a run skipped for a busy thread retries.
    $updateEvery = New-ScheduledTaskTrigger -Once -At ([DateTime]::Today.AddDays(-1)) -RepetitionInterval (New-TimeSpan -Minutes 10)
    Register-ScheduledTask -TaskName $server -Action $serverAction -Trigger @($signIn, $recover) -Settings $serverSettings -Principal $principal -Force | Out-Null
    Register-ScheduledTask -TaskName $update -Action $updateAction -Trigger $updateEvery -Settings $updateSettings -Principal $principal -Force | Out-Null

    # Tasks created through an elevated token still belong to this user's service.
    $identity = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        foreach ($name in $server, $update) {
            $registered = $scheduler.GetFolder('\').GetTask($name)
            $access = [Security.AccessControl.AccessControlSections]::Access
            $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($registered.GetSecurityDescriptor(4))
            $rights = [int][Security.AccessControl.FileSystemRights]::FullControl
            $ace = [Security.AccessControl.CommonAce]::new('None', 'AccessAllowed', $rights, $owner, $false, $null)
            if ($descriptor.DiscretionaryAcl -notcontains $ace) {
                $descriptor.DiscretionaryAcl.InsertAce($descriptor.DiscretionaryAcl.Count, $ace)
                $registered.SetSecurityDescriptor($descriptor.GetSddlForm($access), 0)
            }
        }
    }
}
if ($Action -ne 'Stop') { Start-ScheduledTask -TaskName $server }
