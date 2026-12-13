import fs from 'node:fs';
import path from 'node:path';

export const WIN = process.platform === 'win32';

// Windows の Claude Code はステータスラインや hook を Git Bash で動かすので、ビュワーも同じ bash で動かす。
// Git for Windows は PATH に cmd\git.exe しか入れず sh が見つからないため、git.exe の場所から bin\bash.exe を探す
function gitBash() {
  if (process.env.CLAUDE_CODE_GIT_BASH_PATH) return process.env.CLAUDE_CODE_GIT_BASH_PATH;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !fs.existsSync(path.join(dir, 'git.exe'))) continue;
    const bash = path.join(dir, '..', 'bin', 'bash.exe');
    if (fs.existsSync(bash)) return bash;
  }
  return 'C:\\Program Files\\Git\\bin\\bash.exe';
}

let bashPath = null;

// コマンド文字列をシェルに渡して動かすときの、実行ファイルと引数
export function shellArgs(command) {
  if (!WIN) return ['sh', ['-c', command]];
  bashPath ??= gitBash();
  return [bashPath, ['-c', command]];
}
