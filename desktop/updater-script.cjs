const path = require('node:path');

function quotePS(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function buildUpdaterScript({
  target,
  staged,
  stagedDirectory,
  updateDirectory,
  temporaryAppDirectory,
  helperPath,
  batchPath,
  backup,
  expectedHash,
  logPath,
  statusPath,
  fromVersion,
  toVersion,
  executableName,
  pid,
  ppid,
  isPortable,
  stagedAndTargetShareVolume,
}) {
  const waitForParentStub = isPortable && Number.isInteger(ppid) && ppid > 0 && ppid !== pid;
  return `$ErrorActionPreference='Stop'
$target=${quotePS(target)}
$staged=${quotePS(staged)}
$stagingDirectory=${quotePS(stagedDirectory)}
$updateDirectory=${quotePS(updateDirectory)}
$temporaryAppDirectory=${quotePS(temporaryAppDirectory)}
$helperScript=${quotePS(helperPath)}
$helperBatch=${quotePS(batchPath)}
$backup=${quotePS(backup)}
$expectedHash=${quotePS(expectedHash)}
$payload=$staged
$log=${quotePS(logPath)}
$statusFile=${quotePS(statusPath)}
function Write-UpdateStatus($state, $message) {
  @{ state=$state; message=$message; fromVersion=${quotePS(fromVersion)}; toVersion=${quotePS(toVersion)}; time=(Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $statusFile -Encoding UTF8
}
function Get-Sha256([string]$file) {
  $algorithm=[System.Security.Cryptography.SHA256]::Create()
  try {
    $stream=[System.IO.File]::OpenRead($file)
    try { [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose() }
  } finally { $algorithm.Dispose() }
}
function Wait-FileUnlocked([string]$file, [int]$timeoutSeconds = 20) {
  $deadline=(Get-Date).AddSeconds($timeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $stream=[System.IO.File]::Open($file, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
      $stream.Dispose()
      return
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  throw 'Tệp ứng dụng vẫn đang bị khóa bởi tiến trình khác.'
}
function Invoke-Retry([scriptblock]$action, [int]$maxAttempts = 10, [int]$delayMs = 500) {
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    try {
      return (& $action)
    } catch {
      if ($attempt -eq $maxAttempts) { throw }
      Start-Sleep -Milliseconds $delayMs
    }
  }
}
try {
  Write-UpdateStatus 'applying' 'Đang giải nén và cài bản vá.'
  ${isPortable ? '' : `
  $payload=Join-Path (Split-Path $staged -Parent) 'unpacked'
  Expand-Archive -LiteralPath $staged -DestinationPath $payload
  if (!(Test-Path -LiteralPath (Join-Path $payload 'resources\\app.asar')) -or !(Test-Path -LiteralPath (Join-Path $payload ${quotePS(executableName)}))) { throw 'ZIP không chứa app hợp lệ.' }
  `}
  while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }
  ${waitForParentStub ? `$ppidDeadline=(Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $ppidDeadline -and (Get-Process -Id ${ppid} -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 500 }
  ` : ''}Start-Sleep -Seconds 2
  ${isPortable ? `Wait-FileUnlocked $target 45
  Copy-Item -LiteralPath $target -Destination $backup
  $originalHash=Get-Sha256 $target
  $backupHash=Get-Sha256 $backup
  if ($originalHash -ne $backupHash) { throw 'Không tạo được bản dự phòng trong thư mục Temp.' }
  Invoke-Retry { Remove-Item -LiteralPath $target -Force }
  try {
    if (${stagedAndTargetShareVolume ? '$true' : '$false'}) { Invoke-Retry { Move-Item -LiteralPath $staged -Destination $target } }
    else {
      Invoke-Retry { Copy-Item -LiteralPath $staged -Destination $target }
      $actualHash=Get-Sha256 $target
      if ($actualHash -ne $expectedHash) { throw 'Checksum của file sau khi chép không khớp.' }
    }
    Wait-FileUnlocked $target 15
    $updatedProcess=Invoke-Retry { Start-Process -FilePath $target -WorkingDirectory (Split-Path $target -Parent) -WindowStyle Normal -PassThru }
    Start-Sleep -Seconds 3
    if ($updatedProcess.HasExited -and $updatedProcess.ExitCode -ne 0) { throw "Phiên bản mới thoát với mã lỗi $($updatedProcess.ExitCode)." }
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
  } catch {
    if (Test-Path -LiteralPath $backup) {
      Invoke-Retry { Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue }
      Invoke-Retry { Move-Item -LiteralPath $backup -Destination $target -Force }
    }
    throw
  }` : `Wait-FileUnlocked (Join-Path $target ${quotePS(executableName)}) 45
  Wait-FileUnlocked (Join-Path $target 'resources\\app.asar') 45
  Invoke-Retry { Copy-Item -Path (Join-Path $payload '*') -Destination $target -Recurse -Force }
  Invoke-Retry { Start-Process -FilePath (Join-Path $target ${quotePS(executableName)}) -WorkingDirectory $target -WindowStyle Normal }`}
  ${isPortable ? '' : `Remove-Item -LiteralPath (Join-Path $target 'CVAT Box Counter & Duplicate Inspector.exe') -Force -ErrorAction SilentlyContinue`}
  'Update completed' | Set-Content -LiteralPath $log
  Write-UpdateStatus 'success' 'Đã thay app và khởi động phiên bản mới.'
} catch {
  $_ | Out-String | Set-Content -LiteralPath $log
  Write-UpdateStatus 'failed' $_.Exception.Message
  throw
} finally {
  Remove-Item -LiteralPath $stagingDirectory -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $helperScript -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $helperBatch -Force -ErrorAction SilentlyContinue
  foreach ($directory in @($updateDirectory, $temporaryAppDirectory)) {
    if ((Test-Path -LiteralPath $directory -PathType Container) -and (Get-ChildItem -LiteralPath $directory -Force -ErrorAction SilentlyContinue | Measure-Object).Count -eq 0) {
      Remove-Item -LiteralPath $directory -Force -ErrorAction SilentlyContinue
    }
  }
}`;
}

module.exports = { buildUpdaterScript, quotePS };
