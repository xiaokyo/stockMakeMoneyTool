import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rustEnv } from './rust-env.mjs';

// 启动 Tauri CLI 的薄封装：补全 Cargo 与 MinGW-w64 的 PATH，避免新终端里找不到 rustc/gcc。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { cwd: root, env: rustEnv(), stdio: 'inherit' });
process.exit(result.status ?? 1);
