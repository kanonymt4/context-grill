import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256, retry, readEnv } from '../util/misc.js';
import { log } from '../util/log.js';
import { guardedFetch } from '../util/egress.js';
import { redactMessage } from '../util/redact.js';
import { isSensitivePath } from '../util/sensitive.js';

export const CODE_EXT = new Set(['js','mjs','cjs','jsx','ts','tsx','py','rb','go','rs','java','kt','kts','scala','c','h','cc','cpp','hpp','cs','php','swift','m','mm','sh','bash','zsh','sql','graphql','proto','tf','hcl','vue','svelte','dart','ex','exs','erl','pl','lua','r','groovy']);
export const DOC_EXT = new Set(['md','markdown','mdx','rst','txt','adoc']);
export const CONF_EXT = new Set(['json','yaml','yml','toml','ini','env','xml','properties','gradle','cfg','conf']);

export function classify(p) {
  const base = path.basename(p).toLowerCase();
  const ext = (p.split('.').pop() || '').toLowerCase();
  if (['dockerfile','makefile','jenkinsfile','procfile'].includes(base)) return { kind: 'config', lang: base };
  if (CODE_EXT.has(ext)) return { kind: 'code', lang: ext };
  if (DOC_EXT.has(ext)) return { kind: 'doc', lang: ext };
  if (CONF_EXT.has(ext)) return { kind: 'config', lang: ext };
  return { kind: 'other', lang: ext || 'txt' };
}

export function isProbablyBinary(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * UTF-8 として復号する。不正な UTF-8（Shift_JIS・EUC-JP・Latin-1 など）は null を返す。
 * 呼び出し側が skipped.badEncoding に数えて取り込まない（U+FFFD 入りの本文を索引に入れない）。
 * 先頭の BOM（U+FEFF）は外す。
 */
export function decodeText(buf) {
  try {
    // ignoreBOM: true は「BOM を外さず残す」指定。外すのは下の slice
    const s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
    return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
  } catch { return null; }
}

/** 取り込まなかったファイルの理由別の件数（挙動は変えず、数えるだけ） */
export function emptySkipped() {
  return { unknownType: 0, tooLarge: 0, binary: 0, badEncoding: 0 };
}

/** 除外したファイル名の警告に出す最大件数 */
const BAD_ENCODING_NAME_LIMIT = 5;

/**
 * UTF-8 として不正で除外したファイルのパスを警告する（最大 5 件、残りは「ほか N 件」）。
 * パスだけを出し、本文は出さない。件数は skipped.badEncoding 側が持つ。
 */
export function warnBadEncoding(sourceId, paths) {
  if (!paths || paths.length === 0) return;
  const shown = paths.slice(0, BAD_ENCODING_NAME_LIMIT);
  const rest = paths.length - shown.length;
  log.warn(`${sourceId}: UTF-8 ではないため取り込まなかったファイル: ${shown.join(', ')}${rest > 0 ? `（ほか ${rest} 件）` : ''}`);
}

/** sync の出力に添える内訳。0 の理由は省略し、全部 0 なら空文字を返す */
export function formatSkipped(skipped) {
  if (!skipped) return '';
  const parts = [];
  if (skipped.unknownType) parts.push(`種別不明で除外 ${skipped.unknownType} 件`);
  if (skipped.tooLarge) parts.push(`サイズ超過 ${skipped.tooLarge} 件`);
  if (skipped.binary) parts.push(`バイナリ ${skipped.binary} 件`);
  if (skipped.badEncoding) parts.push(`文字コード不明（UTF-8 ではない）${skipped.badEncoding} 件`);
  return parts.length ? `（${parts.join(' / ')}）` : '';
}

/**
 * 生ドキュメント（チャンク前）の正規形。
 * 索引はこのキャッシュから毎回決定的に再構築されるので、
 * 同期タイミングが違っても同じキャッシュなら同じ索引になる。
 */
export function makeDoc({ sourceId, sourceType, docPath, title, kind, lang, text, url, version, meta }) {
  return {
    docId: `${sourceId}:${docPath}`,
    sourceId, sourceType,
    path: docPath,
    title: title || docPath,
    kind: kind || 'other',
    lang: lang || 'txt',
    url: url || null,
    version: version || null,
    hash: sha256(text),
    meta: meta || {},
    text,
  };
}

/**
 * 一時ファイルは呼び出しごとに未使用の名前にする（索引側の世代番号つきファイル名と同じ方針）。
 * 固定名 `docs.jsonl.tmp` を共有すると、同じソースを 2 つの sync が同時に書いたときに
 * (1) 先に rename された側に名前を奪われ、後から rename する側が ENOENT で落ちて
 *     そのソースが「失敗」になる、
 * (2) 1 つのファイルを両者が別々の offset で書くため、公開後の docs.jsonl に両者の行が混ざる
 *     （`readDocsCache()` は壊れた行を黙って捨てるので、索引が静かに欠ける）
 * という 2 つの壊れ方が起きる。2026-12-11 実測（詳細は CLAUDE.md の履歴）。
 * 名前を再利用しないので、Windows で `unlink` した名前の作り直しが EPERM になる条件も踏まない。
 *
 * `state.json` も同じ方針で公開する。既存ファイルを直接 truncate 上書きしていたときは、
 * 2 者の JSON が途中で混ざって `readState()` が `catch` で `null` を返していた。
 * 2026-12-18 実測（Linux aarch64 / Node v22.24.0）: 同一プロセス 2 並行 × 25 回で **11 回**。
 * ただし**壊れるのは 1 回の write(2) に収まらない大きさのときだけ**で、現行コネクタが返す
 * 数百バイトの state（`syncedAt` / `count` / `sha` 等のスカラのみ）では 25 回中 0 回だった。
 * つまり現時点の実害は無く、**state に配列を持たせた時点で顕在化する**という性質の修正。
 * 別プロセス 2 並行 × 40 回では 1 回（既存名への上書きなので、プロセスをまたいでも起きる）。
 */
export async function writeDocsCache(dir, docs, state) {
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `docs.jsonl.${process.pid}.${randomUUID()}.tmp`);
  try {
    const out = fs.createWriteStream(tmp);
    for (const d of docs) out.write(JSON.stringify(d) + '\n');
    await new Promise((res, rej) => { out.on('finish', res); out.on('error', rej); out.end(); });
    await fsp.rename(tmp, path.join(dir, 'docs.jsonl'));
  } catch (e) {
    // 未使用の名前なので、失敗した一時ファイルは誰も拾わない。積み残さないよう消す
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  const stmp = path.join(dir, `state.json.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(stmp, JSON.stringify(state, null, 2));
    await fsp.rename(stmp, path.join(dir, 'state.json'));
  } catch (e) {
    await fsp.rm(stmp, { force: true }).catch(() => {});
    throw e;
  }
}

export async function readDocsCache(dir) {
  const f = path.join(dir, 'docs.jsonl');
  if (!fs.existsSync(f)) return [];
  const text = await fsp.readFile(f, 'utf8');
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 破損行はスキップ */ }
  }
  return out;
}

export async function readState(dir) {
  const f = path.join(dir, 'state.json');
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return null; }
}

export function requireEnv(name, hint) {
  const v = readEnv(name);
  if (!v) {
    const e = new Error(`環境変数 ${name} が未設定です。${hint || ''}`);
    e.noRetry = true;
    throw e;
  }
  return v;
}

/** 索引対象にしてよいパスか（include 設定より強い無条件の拒否リスト） */
export function isIndexable(p, security = {}) {
  if (security.denySensitivePaths === false) return true;
  return !isSensitivePath(p, security.extraDenyPaths || []);
}

export async function httpJson(url, opts = {}) {
  const purpose = opts.purpose || 'http';
  return retry(async () => {
    const res = await guardedFetch(url, opts, { purpose, timeoutMs: opts.timeoutMs ?? 60000 });
    const body = await res.text();
    if (!res.ok) {
      // 応答本文・URL にトークンが混ざる可能性があるため必ず墨消しする
      const safeUrl = url.split('?')[0];
      // 本文は「墨消ししてから」切る（切り口にまたがった秘密値は規則に一致せず断片が残る）。巨大な本文で墨消しが重くならないよう、先に 20000 字で打ち切る
      const err = new Error(`${redactMessage(`HTTP ${res.status} ${res.statusText} for ${safeUrl}\n`)}${redactMessage(body.slice(0, 20000)).slice(0, 600)}`);
      if (res.status === 401 || res.status === 403 || res.status === 404) err.noRetry = res.status !== 403;
      err.status = res.status;
      throw err;
    }
    if (!body) return null;
    try {
      return JSON.parse(body);
    } catch {
      // 2xx なのに JSON でない（ログインページ・プロキシのエラーページなど）。再送しても直らず、
      // 本文は載せない（URL もクエリを除く）
      const err = new Error(`JSON でない応答を受け取りました: ${url.split('?')[0]}（Content-Type: ${res.headers?.get?.('content-type') || '不明'}）`);
      err.noRetry = true;
      err.status = res.status;
      throw err;
    }
  }, { onRetry: (e, i, w) => log.warn(`再試行 ${i + 1}: ${redactMessage(e.message).split('\n')[0]} (${w}ms待機)`) });
}
