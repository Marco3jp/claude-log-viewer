import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const FILES_MAX = 20;
// 長いヒアドキュメントや生成したコマンドで stat を打ちすぎないように、見る語の数を抑える
const WORDS_MAX = 400;
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export function expandHome(p) {
  return p.replace(/^~(?=\/|$)/, os.homedir()).replace(/^\$HOME(?=\/|$)/, os.homedir()).replace(/^\$\{HOME\}(?=\/|$)/, os.homedir());
}

// 相対パスを探す起点。`cd X && python3 y.py` の形もあるので、cd 先も入れる
export function commandBases(command, cwd) {
  return [cwd, ...[...command.matchAll(/\bcd\s+([^\s;&|]+)/g)].map((m) => path.resolve(cwd ?? '/', expandHome(m[1].replace(/^['"]|['"]$/g, ''))))].filter(Boolean);
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// ヒアドキュメントの中身はコマンドの引数ではないので外す
function stripHeredocs(command) {
  return command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '');
}

const INTERPRETER = /^(python[\d.]*|node|bash|sh|zsh|ruby|perl|php|deno|bun|tsx|ts-node)$/;
// この後ろはスクリプトのファイルではなく、その場で渡すコードかモジュール名
const INLINE_FLAGS = new Set(['-c', '-e', '-m', '-p', '-r', '--eval', '--print', '-']);
const WRAPPERS = new Set(['env', 'time', 'nohup', 'command', 'exec', 'nice', 'sudo']);
const SCRIPT_EXT = /\.(py|sh|bash|zsh|js|mjs|cjs|ts|rb|php|pl)$/;
const TOKEN = /(\n)|(\d*(?:>>?|<|&>)(?:&\d+|&-)?)|((?:[^\s'"|;&<>()`]+|'[^']*'|"(?:\\.|[^"\\])*")+)|([|;&()])/g;

function unquote(w) {
  return w.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, a, b) => a ?? b.replace(/\\(.)/g, '$1'));
}

// コマンドを `;`・`&&`・`|`・改行で区切り、それぞれの語と、リダイレクトで書き出す先に分ける
function simpleCommands(command) {
  const out = [];
  let cur = { words: [], writes: [] };
  let redirect = null;
  for (const m of stripHeredocs(command).matchAll(TOKEN)) {
    if (m[1] || m[4]) {
      if (cur.words.length || cur.writes.length) out.push(cur);
      cur = { words: [], writes: [] };
      redirect = null;
    } else if (m[2]) {
      // 2>&1 のように fd を付け替えるものは、後ろにファイルが来ない
      redirect = /&(\d+|-)$/.test(m[2]) ? null : m[2].includes('>') ? 'write' : 'read';
    } else if (redirect) {
      if (redirect === 'write') cur.writes.push(unquote(m[3]));
      redirect = null;
    } else {
      cur.words.push(unquote(m[3]));
    }
  }
  if (cur.words.length || cur.writes.length) out.push(cur);
  return out;
}

function expandVars(w, vars) {
  return expandHome(w).replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => vars.get(a ?? b) ?? all);
}

// コマンドで実行するスクリプトのファイル。`python3 x.py`・`node x.mjs`・`bash x.sh`・`./x.sh`・`source x.sh` の形を拾う。
// 同じコマンドの中で書き出してから動かすものは、中身がコマンドに入っているので外す。
// docker exec などで別の環境の中で動かすものは、手元のファイルではないので拾わない
export function commandScripts(command) {
  const vars = new Map();
  const written = new Set();
  const found = [];
  for (const { words, writes } of simpleCommands(command)) {
    for (const w of writes) written.add(expandVars(w, vars));
    let i = 0;
    for (; i < words.length; i++) {
      const w = words[i];
      const a = /^(\w+)=(.*)$/s.exec(w);
      if (a) {
        if (!/[$`*?]/.test(a[2])) vars.set(a[1], expandHome(a[2]));
        continue;
      }
      if (w === 'export') continue;
      if (WRAPPERS.has(w) || (i > 0 && WRAPPERS.has(words[i - 1]) && w.startsWith('-'))) continue;
      break;
    }
    const cmd = words[i];
    if (!cmd) continue;
    if (path.basename(cmd) === 'tee') words.slice(i + 1).filter((x) => !x.startsWith('-')).forEach((x) => written.add(expandVars(x, vars)));
    let script = null;
    if (cmd === 'source' || cmd === '.') {
      script = words[i + 1];
    } else if (INTERPRETER.test(path.basename(cmd))) {
      for (const w of words.slice(i + 1)) {
        if (INLINE_FLAGS.has(w)) break;
        if (w.startsWith('-') || (path.basename(cmd) === 'deno' && w === 'run')) continue;
        script = w;
        break;
      }
    } else if (SCRIPT_EXT.test(cmd)) {
      script = cmd;
    }
    if (!script) continue;
    const p = expandVars(script, vars);
    if (!written.has(p) && !found.includes(p)) found.push(p);
  }
  return found;
}

// 展開しないと分からない語（変数・グロブ・コマンド置換）は飛ばす
function words(command) {
  const out = [];
  for (const m of stripHeredocs(command).matchAll(/(?:[^\s'"|;&<>()`]+|'[^']*'|"[^"]*")+/g)) {
    const raw = expandHome(m[0].replace(/^(['"])(.*)\1$/, '$2'));
    const w = raw.replace(/'([^']*)'|"([^"]*)"/g, '$1$2');
    if (/[$*?[{`]/.test(w)) continue;
    // --file=x.sql や FOO=x.json のように、= の後ろにパスを書く形もある
    out.push(...(w.startsWith('-') ? [] : [w]), ...(w.includes('=') ? [w.slice(w.indexOf('=') + 1)] : []));
    if (out.length >= WORDS_MAX) break;
  }
  return out.filter((w) => w && w !== '.' && w !== '..');
}

// 許可の確認に出てくるファイルのうち、いまあるもの。答える前に中身を見られるようにする
export function requestFiles(toolName, input, cwd) {
  const i = input ?? {};
  if (FILE_TOOLS.has(toolName)) {
    const p = i.file_path ?? i.notebook_path;
    if (typeof p !== 'string' || !p) return [];
    const abs = path.resolve(cwd ?? '/', expandHome(p));
    return isFile(abs) ? [abs] : [];
  }
  if (toolName !== 'Bash' || typeof i.command !== 'string') return [];
  const bases = commandBases(i.command, cwd);
  const found = new Set();
  for (const w of words(i.command)) {
    const candidates = path.isAbsolute(w) ? [w] : bases.map((b) => path.resolve(b, w));
    const hit = candidates.find(isFile);
    if (hit) found.add(hit);
    if (found.size >= FILES_MAX) break;
  }
  return [...found];
}
