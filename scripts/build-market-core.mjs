import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rustEnv } from './rust-env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(
  'cargo',
  ['build', '--manifest-path', path.join(root, 'src-tauri', 'Cargo.toml'), '--release', '--bin', 'market-core'],
  { cwd: root, env: rustEnv(), stdio: 'inherit' },
);
process.exit(result.status ?? 1);
