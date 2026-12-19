$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    $packageJsonPath = Join-Path $repoRoot 'package.json'
    $packageJson = Get-Content -LiteralPath $packageJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $version = [string]$packageJson.version
    if ([string]::IsNullOrWhiteSpace($version)) {
        throw "Could not read version from $packageJsonPath"
    }

    Write-Host "Building Tauri portable release for version $version..."
    & npm run tauri:build
    if ($LASTEXITCODE -ne 0) {
        throw "npm run tauri:build failed with exit code $LASTEXITCODE"
    }

    $sourceExe = Join-Path $repoRoot 'src-tauri\target\release\cvat-tools.exe'
    if (-not (Test-Path -LiteralPath $sourceExe)) {
        throw "Built executable not found at $sourceExe"
    }

    $releaseDir = Join-Path $repoRoot 'release'
    if (-not (Test-Path -LiteralPath $releaseDir)) {
        New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
    }

    $assetName = "CVAT-Tools-$version-portable-win-x64.exe"
    $destExe = Join-Path $releaseDir $assetName
    Copy-Item -LiteralPath $sourceExe -Destination $destExe -Force

    $sha256 = (Get-FileHash -LiteralPath $destExe -Algorithm SHA256).Hash.ToLowerInvariant()
    $checksumPath = Join-Path $releaseDir "$assetName.sha256"
    $checksumLine = "$sha256  $assetName`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($checksumPath, $checksumLine, $utf8NoBom)

    Write-Host "Portable executable: $destExe"
    Write-Host "SHA-256 checksum:    $checksumPath"
    Write-Host "SHA-256:             $sha256"
}
finally {
    Pop-Location
}
