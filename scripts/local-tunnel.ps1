# 本机 Clash → 服务器反向隧道（长期保持，断线自动重连）
# 服务器上的浏览器抓取走 127.0.0.1:17890 代理，出口即本机 Clash（可过 eloboard Turnstile）。
# 由 Windows 启动项 scplayer-events-tunnel.vbs 调用，也可手动运行。
$ErrorActionPreference = 'SilentlyContinue'
# 单实例：Startup 与 Run 注册表可能同时拉起，只保留一个重连循环
$mutex = New-Object System.Threading.Mutex($false, 'Local\scplayer-events-tunnel')
if (-not $mutex.WaitOne(0)) { exit }
while ($true) {
  ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=25 -o ServerAliveCountMax=3 -o ConnectTimeout=15 -R 127.0.0.1:17890:127.0.0.1:7890 -p 27168 root@199.180.116.188
  Start-Sleep -Seconds 5
}
