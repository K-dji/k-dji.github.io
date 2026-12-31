# 红包手速领取器 · 电脑端 ADB 命令脚本（Windows PowerShell）
# 用法示例：
#   .\rp-cmd.ps1 status
#   .\rp-cmd.ps1 watch
#   .\rp-cmd.ps1 claim
#   .\rp-cmd.ps1 auto on
#   .\rp-cmd.ps1 fake "相亲相爱一家人" "李四: [微信红包] 恭喜发财"
# 兼容版加 -Variant legacy，纯音效版加 -Variant sound
param(
  [Parameter(Position = 0)][string]$Command = "status",
  [Parameter(Position = 1)][string]$Value,
  [Parameter(Position = 2)][string]$Value2,
  [ValidateSet("modern", "legacy", "sound")][string]$Variant = "modern",
  [string]$Adb = "adb",
  [int]$Interval = 500,
  [switch]$Alert
)

[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$Package = switch ($Variant) {
  "legacy" { "com.kb.redpacket.legacy" }
  "sound"  { "com.kb.redpacket.sound" }
  default  { "com.kb.redpacket" }
}
$Component = "$Package/com.kb.redpacket.CmdReceiver"

function To-B64([string]$s) {
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s))
}

function Invoke-RpCmd {
  param([string]$Action, [string[]]$Extra = @())
  $argsList = @(
    "shell", "am", "broadcast",
    "-n", $Component,
    "-a", "com.kb.redpacket.CMD.$Action"
  ) + $Extra
  $raw = (& $Adb @argsList 2>&1 | Out-String)
  $m = [regex]::Match($raw, 'data="(.*)"')
  if ($m.Success) { return $m.Groups[1].Value.Trim() }
  if ($raw -match 'Broadcast completed: result=\d+') {
    $line = ($raw -split "`n" | Where-Object { $_ -match 'Broadcast completed' } | Select-Object -Last 1)
    return $line.Trim()
  }
  return ("ADB_ERROR " + ($raw.Trim() -replace "\s+", " "))
}

function Show([string]$text) {
  Write-Output $text
}

switch ($Command.ToLower()) {
  "status" { Show (Invoke-RpCmd "STATUS") }
  "last"   { Show (Invoke-RpCmd "LAST") }
  "red"    { Show (Invoke-RpCmd "RED") }
  "trace"  { Show (Invoke-RpCmd "TRACE") }
  "clear"  { Show (Invoke-RpCmd "CLEAR") }
  "claim"  { Show (Invoke-RpCmd "CLAIM") }
  "grab"   { Show (Invoke-RpCmd "CLAIM") }
  "auto" {
    $on = if ($Value -match '^(off|0|false|no)$') { "false" } else { "true" }
    Show (Invoke-RpCmd "AUTO" @("--ez", "on", $on))
  }
  "open" {
    $out = (& $Adb shell monkey -p com.tencent.mm -c android.intent.category.LAUNCHER 1 2>&1 | Out-String)
    if ($out -match 'No activities found') { Show "error=wechat_not_installed" }
    else { Show "ok=1 launched=com.tencent.mm" }
  }
  "fake" {
    $from = if ($Value) { $Value } else { "命令测试" }
    $text = if ($Value2) { $Value2 } else { "[微信红包] 恭喜发财，大吉大利" }
    $extra = @("--es", "from64", (To-B64 $from), "--es", "text64", (To-B64 $text))
    if ($Alert) { $extra += @("--ez", "alert", "true") }
    Show (Invoke-RpCmd "FAKE" $extra)
  }
  "watch" {
    Write-Output "正在监听微信通知（Ctrl+C 退出）… 变红即检测到红包"
    $lastAt = ""
    while ($true) {
      $r = Invoke-RpCmd "LAST"
      if ($r.StartsWith("ADB_ERROR")) {
        Write-Output $r
        Start-Sleep -Milliseconds ([Math]::Max($Interval, 1000))
        continue
      }
      $m = [regex]::Match($r, '(?:^|\s)at=(\S+)')
      $at = if ($m.Success) { $m.Groups[1].Value } else { "" }
      if ($at -ne "" -and $at -ne "-" -and $at -ne $lastAt) {
        $lastAt = $at
        $ts = Get-Date -Format "HH:mm:ss.fff"
        if ($r -match '(?:^|\s)red=1(?:\s|$)') {
          Write-Host "[$ts] 检测到红包！ $r" -ForegroundColor Red
        } else {
          Write-Host "[$ts] 微信通知：$r"
        }
      }
      Start-Sleep -Milliseconds $Interval
    }
  }
  default {
    Write-Output @"
用法：rp.cmd <命令> [参数] [-Variant modern|legacy|sound] [-Alert]（不带参数默认 status，rp.cmd help 看本说明）
  status                 环境、通知/无障碍/自动领取状态、已读条数、领取统计
  watch                  持续监听微信通知，出现 red=1 打印「检测到红包！」
  last | red             最近一条微信通知 / 最近一条红包通知
  auto on | auto off     开关自动领取
  claim                  立即扫描当前微信窗口并点击（红包气泡→开）
  open                   打开微信
  fake [发送人] [内容]     模拟一条微信通知（默认含 [微信红包]，加 -Alert 触发响铃）
  trace | clear          查看自动领取动作轨迹 / 清空轨迹与实时日志
"@
  }
}
