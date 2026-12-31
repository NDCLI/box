import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = process.cwd();
const tauriConfig = JSON.parse(
  readFileSync(resolve(root, 'src-tauri/tauri.imageview.conf.json'), 'utf8'),
);
const cargoEnv = {
  ...process.env,
  TAURI_CONFIG: JSON.stringify(tauriConfig),
};
const shell = process.platform === 'win32';

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    shell,
    stdio: 'inherit',
    windowsHide: true,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(process.execPath, ['scripts/prepare-default-tokens.cjs']);
run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'desktop:build:imageview']);
run('cargo', [
  'build',
  '--release',
  '--manifest-path',
  'src-tauri/Cargo.toml',
  '--features',
  'custom-protocol,imageview-only',
], cargoEnv);
