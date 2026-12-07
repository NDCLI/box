import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { buildUpdaterScript, quotePS } = require('./updater-script.cjs');
const desktopDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(desktopDir, '..');

const baseOptions = {
  target: 'C:\\Users\\Test\\CVAT-Tools-1.2.15-portable-win-x64.exe',
  staged: 'C:\\Temp\\CVAT-Tools\\updates\\patch-1\\CVAT-Tools-1.2.16-portable-win-x64.exe',
  stagedDirectory: 'C:\\Temp\\CVAT-Tools\\updates\\patch-1',
  updateDirectory: 'C:\\Temp\\CVAT-Tools\\updates',
  temporaryAppDirectory: 'C:\\Temp\\CVAT-Tools',
  helperPath: 'C:\\Users\\Test\\AppData\\Roaming\\CVAT Tools\\updates\\apply-1.ps1',
  batchPath: 'C:\\Users\\Test\\AppData\\Roaming\\CVAT Tools\\updates\\apply-1.cmd',
  backup: 'C:\\Temp\\CVAT-Tools\\updates\\patch-1\\CVAT-Tools.backup',
  expectedHash: 'abc123',
  logPath: 'C:\\Users\\Test\\AppData\\Roaming\\CVAT Tools\\updates\\last-update.log',
  statusPath: 'C:\\Users\\Test\\AppData\\Roaming\\CVAT Tools\\updates\\status.json',
  fromVersion: '1.2.15',
  toVersion: '1.2.16',
  executableName: 'CVAT Tools.exe',
  pid: 12345,
  isPortable: true,
  stagedAndTargetShareVolume: true,
};

describe('updater-script', () => {
  it('escapes single quotes in PowerShell string literals', () => {
    expect(quotePS("C:\\O'Brien\\app.exe")).toBe("'C:\\O''Brien\\app.exe'");
  });

  it('waits for target unlock and retries file replacement in portable mode', () => {
    const script = buildUpdaterScript({ ...baseOptions, ppid: 54321 });
    expect(script).toContain('function Wait-FileUnlocked');
    expect(script).toContain('function Invoke-Retry');
    expect(script).toContain('Get-Process -Id 54321');
    expect(script).toContain('$ppidDeadline=(Get-Date).AddSeconds(20)');
    expect(script).toContain('Wait-FileUnlocked $target 45');
    expect(script).toContain('Invoke-Retry { Remove-Item -LiteralPath $target -Force }');
    expect(script).toContain('Invoke-Retry { Move-Item -LiteralPath $staged -Destination $target }');
    expect(script).toContain('Wait-FileUnlocked $target 15');
    expect(script).toContain('$updatedProcess=Invoke-Retry { Start-Process -FilePath $target -WorkingDirectory (Split-Path $target -Parent) -WindowStyle Normal -PassThru }');
    expect(script).toContain('if ($updatedProcess.HasExited -and $updatedProcess.ExitCode -ne 0)');
  });

  it('skips parent stub wait when ppid is omitted or matches pid', () => {
    const withoutPpid = buildUpdaterScript(baseOptions);
    const samePpid = buildUpdaterScript({ ...baseOptions, ppid: baseOptions.pid });
    expect(withoutPpid).not.toContain('$ppidDeadline');
    expect(samePpid).not.toContain('$ppidDeadline');
  });

  it('uses Copy-Item and checksum verification when staged and target are on different volumes', () => {
    const script = buildUpdaterScript({ ...baseOptions, stagedAndTargetShareVolume: false });
    expect(script).toContain('Invoke-Retry { Copy-Item -LiteralPath $staged -Destination $target }');
    expect(script).toContain('if ($actualHash -ne $expectedHash)');
  });

  it('generates zip extraction, file unlock waits, and retried directory copy for non-portable mode', () => {
    const script = buildUpdaterScript({ ...baseOptions, isPortable: false, ppid: 54321 });
    expect(script).not.toContain('$ppidDeadline');
    expect(script).toContain('Expand-Archive -LiteralPath $staged -DestinationPath $payload');
    expect(script).toContain("Wait-FileUnlocked (Join-Path $target 'CVAT Tools.exe') 45");
    expect(script).toContain("Wait-FileUnlocked (Join-Path $target 'resources\\app.asar') 45");
    expect(script).toContain("Invoke-Retry { Copy-Item -Path (Join-Path $payload '*') -Destination $target -Recurse -Force }");
    expect(script).toContain("Invoke-Retry { Start-Process -FilePath (Join-Path $target 'CVAT Tools.exe') -WorkingDirectory $target -WindowStyle Normal }");
    expect(script).not.toContain('Wait-FileUnlocked $target 45');
  });

  it('bundles updater-script.cjs and all non-generated relative requires from desktop/main.cjs in electron-builder.yml', () => {
    const builderConfig = readFileSync(resolve(repoRoot, 'electron-builder.yml'), 'utf8');
    const filesSectionMatch = builderConfig.match(/^files:\r?\n((?:\s+-\s+.*\r?\n?)*)/m);
    expect(filesSectionMatch).not.toBeNull();

    const bundledFiles = filesSectionMatch![1]
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean);

    expect(bundledFiles).toContain('desktop/updater-script.cjs');

    const mainSource = readFileSync(resolve(desktopDir, 'main.cjs'), 'utf8');
    const relativeRequires = Array.from(
      mainSource.matchAll(/require\(\s*['"](\.\/[^'"]+)['"]\s*\)/g),
      (match) => match[1],
    ).filter((relPath) => !relPath.startsWith('./generated/'));

    expect(relativeRequires.length).toBeGreaterThan(0);
    for (const relPath of relativeRequires) {
      const normalized = `desktop/${relPath.slice(2)}`;
      expect(bundledFiles).toContain(normalized);
    }
  });
});
