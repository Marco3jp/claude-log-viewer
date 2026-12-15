import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Claude Code の設定の permissions にある Bash のルールを読み、コマンドに当てる。
// 人に聞かずに許可するために使うので、迷うものは「当たらない」に倒し、Claude Code より緩くならないようにする

const HOME = os.homedir();
const USER_SETTINGS = path.join(HOME, '.claude', 'settings.json');
const MANAGED_DIR = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
// 組織がサーバーから配る設定は、Claude Code がここに控えを置く
const REMOTE_SETTINGS = path.join(HOME, '.claude', 'remote-settings.json');
const COMMAND_MAX = 10000;

// sandbox の外で動かすものを毎回確認にするルール。中身を見て答えを決めるのがビュワーの役目なので、これだけは人に回す理由にしない
const SANDBOX_PARAM = 'dangerouslyDisableSandbox';

// 渡されたものを実行するコマンドは、何が動くかがルールの文字列から分からない。* の付いたルールでは許可しない
const RUNS_OTHERS = /^(python[\d.]*|node|deno|bun|ruby|perl|php|bash|sh|zsh|fish|eval|exec|source|\.|env|sudo|xargs|watch|setsid|ionice|flock)$/;
const FIND_WRITES = /(^|\s)['"]?-(exec|execdir|ok|okdir|delete|rm|fprint\w*|fls|files0-from)\b/;

const KEYWORDS = /^(?:(?:do|then|else|elif|if|while|until|time|!|\{)\s+)+/;
const ASSIGNMENTS = /^(?:[A-Za-z_]\w*\+?=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+)+/;
const WRAPPERS = /^(?:(?:nohup|noglob|builtin|command|nice|stdbuf|timeout)\s+(?:-\S+\s+)*(?:\d[\d.]*[smhd]?\s+)?)+/;

// コマンドを、つなぎの記号で分ける。plain は、分けた文字列だけで何が動くかが決まるときだけ true
export function splitCommand(command) {
  const parts = [];
  let plain = command.length <= COMMAND_MAX;
  let cur = '';
  let quote = null;
  let dangling = false;
  const push = (operator) => {
    const t = cur.trim();
    if (t) parts.push(t);
    else if (operator) plain = false;
    dangling = operator && operator !== '&';
    cur = '';
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const rest = command.slice(i);
    if (quote === "'") {
      cur += c;
      if (c === "'") quote = null;
      continue;
    }
    if (c === '\\') {
      if (command[i + 1] !== '\n') cur += rest.slice(0, 2);
      i++;
      continue;
    }
    if (c === '`' || /^\$[([]/.test(rest) || (c === '$' && command[i + 1] === '{' && !/^\$\{\w+\}/.test(rest))) {
      plain = false;
      push();
      if (c === '$') i++;
      continue;
    }
    if (quote === '"') {
      cur += c;
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      // $'…' は中の \' の扱いが普通の引用符と違う
      if (command[i - 1] === '$') plain = false;
      quote = c;
      cur += c;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;&|]/.test(command[i - 1]))) {
      plain = false;
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
      continue;
    }
    const harmless = /^(?:[012]?>{1,2}\s*\/dev\/null|&>{1,2}\s*\/dev\/null|<\s*\/dev\/null|[012]?>&[012])(?=[\s;&|]|$)/.exec(rest);
    if (harmless && (/^[<>&]/.test(rest) || i === 0 || /\s/.test(command[i - 1]))) {
      cur += ' ';
      i += harmless[0].length - 1;
      continue;
    }
    if (c === '<' || c === '>') {
      plain = false;
      cur += c;
      continue;
    }
    if (c === '(' || c === ')') {
      plain = false;
      push();
      continue;
    }
    if (c === '\n') {
      if (cur.trim()) push();
      continue;
    }
    const op = /^(?:&&|\|\||\|&|[;|&])/.exec(rest)?.[0];
    if (op) {
      // & の直後の > は、出力先の指定
      if (op === '&' && command[i + 1] === '>') {
        plain = false;
        cur += c;
        continue;
      }
      push(op === ';' ? '&' : op);
      i += op.length - 1;
      continue;
    }
    cur += c;
  }
  if (quote) plain = false;
  if (cur.trim()) push();
  else if (dangling) plain = false;
  return { parts, plain: plain && parts.length > 0 };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function globRe(pattern) {
  return pattern.split('*').map(escapeRe).join('[\\s\\S]*');
}

// 末尾の「 *」は引数なしにも当たる。ほかに * があるときは当たらない
function commandRe(body) {
  const b = body.replace(/:\*$/, ' *');
  const bare = b.endsWith(' *') && b.indexOf('*') === b.length - 1;
  return new RegExp(`^${bare ? `${escapeRe(b.slice(0, -2))}(?:\\s[\\s\\S]*)?` : globRe(b)}$`);
}

function parseRule(rule) {
  if (rule === 'Bash') return { rule, any: true };
  const body = typeof rule === 'string' ? /^Bash\(([\s\S]*)\)$/.exec(rule)?.[1].trim() : null;
  if (!body) return null;
  if (body === '*' || body === ':*') return { rule, any: true };
  const param = /^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(body);
  if (param && param[2] !== '*') return { rule, param: param[1], re: new RegExp(`^${globRe(param[2])}$`) };
  return { rule, wild: body.includes('*'), leading: body.startsWith('*'), re: commandRe(body) };
}

// 無ければ null。読めない・壊れているときは例外にして、呼び出し元で allow を使うのをやめる
function readSettings(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
  return JSON.parse(text);
}

function managedSettings() {
  let extra = [];
  try {
    extra = fs.readdirSync(path.join(MANAGED_DIR, 'managed-settings.d')).filter((f) => f.endsWith('.json'));
  } catch {}
  return [REMOTE_SETTINGS, path.join(MANAGED_DIR, 'managed-settings.json'), ...extra.map((f) => path.join(MANAGED_DIR, 'managed-settings.d', f))]
    .map(readSettings).filter(Boolean);
}

function gitRoot(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    // ワークツリーの .git はファイル。ディレクトリなら、git と同じく HEAD のあるものだけをリポジトリとみなす
    const st = fs.statSync(path.join(d, '.git'), { throwIfNoEntry: false });
    if (st?.isFile() || (st && fs.existsSync(path.join(d, '.git', 'HEAD')))) return d === HOME ? null : d;
    if (d === path.dirname(d)) return null;
  }
}

function trusted(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8')).projects?.[dir]?.hasTrustDialogAccepted === true;
  } catch {
    return false;
  }
}

// リポジトリに入っていない settings.local.json は本人が書いたものなので、ディレクトリを信頼していなくても使える
function ownLocalFile(root, file) {
  try {
    if (fs.lstatSync(path.dirname(file)).isSymbolicLink() || fs.lstatSync(file).isSymbolicLink()) return false;
    if (!root) return true;
    const out = execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', 'ls-files', '--', file], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim() === '';
  } catch {
    return false;
  }
}

function loadRules(projectDir) {
  const out = { allow: [], ask: [], deny: [] };
  const add = (s, useAllow) => {
    for (const kind of useAllow ? ['allow', 'ask', 'deny'] : ['ask', 'deny']) {
      const list = s?.permissions?.[kind];
      if (Array.isArray(list)) out[kind].push(...list.map(parseRule).filter(Boolean));
    }
  };
  const managed = managedSettings();
  for (const s of managed) add(s, true);
  const managedOnly = managed.some((s) => s.allowManagedPermissionRulesOnly === true);
  add(readSettings(USER_SETTINGS), !managedOnly);
  const root = gitRoot(projectDir);
  const trust = trusted(root ?? projectDir);
  add(readSettings(path.join(projectDir, '.claude', 'settings.json')), !managedOnly && trust);
  const local = path.join(root ?? projectDir, '.claude', 'settings.local.json');
  const localSettings = readSettings(local);
  if (localSettings) add(localSettings, !managedOnly && (trust || ownLocalFile(root, local)));
  if (root && root !== projectDir) add(readSettings(path.join(projectDir, '.claude', 'settings.local.json')), false);
  return out;
}

function matchesRestriction(r, parts, input) {
  if (r.param) return r.param !== SANDBOX_PARAM && r.param !== 'command' && input[r.param] != null && r.re.test(String(input[r.param]));
  if (r.any) return true;
  return parts.some((p) => {
    const bare = p.replace(KEYWORDS, '').replace(ASSIGNMENTS, '');
    return [p, bare, bare.replace(WRAPPERS, '').replace(ASSIGNMENTS, '')].some((x) => r.re.test(x));
  });
}

function matchesAllow(r, part) {
  if (r.any || r.param || r.leading || !r.re.test(part)) return false;
  if (!r.wild) return true;
  const name = path.basename(part.split(/\s/)[0].replace(/['"\\]/g, ''));
  return !RUNS_OTHERS.test(name) && !(name === 'find' && FIND_WRITES.test(part));
}

// { hold } は人に回す理由、{ allow } は当たった allow のルール。どちらでもなければ null
export function checkRules(input, projectDir) {
  const command = String(input?.command ?? '');
  if (!command.trim() || !projectDir) return null;
  let rules;
  try {
    rules = loadRules(projectDir);
  } catch {
    return null;
  }
  const { parts, plain } = splitCommand(command);
  for (const kind of ['deny', 'ask']) {
    const hit = rules[kind].find((r) => matchesRestriction(r, parts, input));
    if (hit) return { hold: `Claude Code の設定の ${kind} に当たります（${hit.rule}）` };
  }
  if (!plain) return null;
  const used = parts.map((p) => rules.allow.find((r) => matchesAllow(r, p))?.rule);
  return used.every(Boolean) ? { allow: [...new Set(used)] } : null;
}

// hook が渡す cwd は途中の cd で変わる。会話ログの置き場の名前は始めたディレクトリから決まるので、上にたどって一致するものを探す
export function projectDirOf(transcriptPath, cwd) {
  if (!transcriptPath || !cwd || !path.isAbsolute(cwd)) return null;
  const name = path.basename(path.dirname(transcriptPath));
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (d.replace(/[^a-zA-Z0-9]/g, '-') === name) return d;
    if (d === path.dirname(d)) return null;
  }
}
