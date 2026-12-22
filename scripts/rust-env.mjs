import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 补全 Cargo 与 MinGW-w64 的 PATH，避免新终端里找不到 rustc/gcc。 */
export function rustEnv() {
  const extraPaths = [path.join(os.homedir(), '.cargo', 'bin')];
  if (process.platform === 'win32') {
    const candidates = [
      process.env.MINGW_HOME && path.join(process.env.MINGW_HOME, 'bin'),
      path.join(os.homedir(), 'mingw64', 'bin'),
      'E:/mingw64/bin',
      'C:/msys64/mingw64/bin',
      'C:/mingw64/bin',
    ];
    const mingw = candidates.find((dir) => dir && existsSync(path.join(dir, 'gcc.exe')));
    if (mingw) extraPaths.push(mingw);
  }
  return {
    ...process.env,
    PATH: [...extraPaths, process.env.PATH || ''].join(path.delimiter),
  };
}
