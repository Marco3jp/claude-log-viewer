import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SHELL_TOOLS } from './parse.js';

const FILES_MAX = 20;
// 長いヒアドキュメントや生成したコマンドで stat を打ちすぎないように、見る語の数を抑える
const WORDS_MAX = 400;
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export function expandHome(p) {
  return p.replace(/^~(?=[\\/]|$)/, os.homedir()).replace(/^\$HOME(?=[\\/]|$)/, os.homedir()).replace(/^\$\{HOME\}(?=[\\/]|$)/, os.homedir());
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
  if (!SHELL_TOOLS.has(toolName) || typeof i.command !== 'string') return [];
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
