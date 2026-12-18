param(
    [string]$RouterHost = "192.168.1.1",
    [string]$User = "root",
    [int]$Port = 22
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Target = "$User@$RouterHost"

Write-Host "Deploying luci-app-taskmanager to $Target (port $Port)..." -ForegroundColor Cyan

# Ensure remote directories exist
ssh -p $Port $Target "mkdir -p /www/luci-static/resources/view/taskmanager /usr/share/rpcd/ucode /usr/share/rpcd/acl.d /usr/share/luci/menu.d"

# Upload files (use -O for Dropbear SCP compatibility on OpenWrt)
scp -O -P $Port "$ScriptDir\htdocs\luci-static\resources\view\taskmanager\index.js" "${Target}:/www/luci-static/resources/view/taskmanager/index.js"
scp -O -P $Port "$ScriptDir\htdocs\luci-static\resources\view\taskmanager\taskmanager.css" "${Target}:/www/luci-static/resources/view/taskmanager/taskmanager.css"
scp -O -P $Port "$ScriptDir\root\usr\share\rpcd\ucode\taskmanager.uc" "${Target}:/usr/share/rpcd/ucode/taskmanager.uc"
scp -O -P $Port "$ScriptDir\root\usr\share\rpcd\acl.d\luci-app-taskmanager.json" "${Target}:/usr/share/rpcd/acl.d/luci-app-taskmanager.json"
scp -O -P $Port "$ScriptDir\root\usr\share\luci\menu.d\luci-app-taskmanager.json" "${Target}:/usr/share/luci/menu.d/luci-app-taskmanager.json"

# Fix permissions, clear LuCI cache, restart rpcd, and verify ubus registration
Write-Host "Restarting rpcd and clearing LuCI cache..." -ForegroundColor Cyan
ssh -p $Port $Target "chmod 0644 /www/luci-static/resources/view/taskmanager/* /usr/share/rpcd/ucode/taskmanager.uc /usr/share/rpcd/acl.d/luci-app-taskmanager.json /usr/share/luci/menu.d/luci-app-taskmanager.json && rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache && /etc/init.d/rpcd restart && sleep 1 && ubus -v list luci.taskmanager"

Write-Host "Done! Open LuCI -> Status -> Task Manager (状态 -> 任务管理器)." -ForegroundColor Green
