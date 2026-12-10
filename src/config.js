import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { deepMerge, readEnv, sha256, stableStringify } from './util/misc.js';
import { parseConfluenceUrl } from './util/urls.js';
import { log } from './util/log.js';

export const DEFAULTS = {
  project: 'untitled',
  workspace: '.context-grill',
  sources: [],
  retrieval: {
    chunk: {
      code: { maxLines: 110, overlapLines: 12, maxChars: 6000 },
      doc: { maxChars: 2200, overlapChars: 220 },
    },
    glossaryBridge: true,
    hybrid: { mmrLambda: 0.72, final: 28, perQueryTop: 60 },
    boosts: { pathMatch: 0.35, sourcePriority: 0.15, kindPrior: 0.2 },
    embedding: {
      provider: 'none',          // none | openai | voyage | openai-compat
      model: 'text-embedding-3-small',
      dimensions: 512,
      baseUrl: null,
      apiKeyEnv: 'OPENAI_API_KEY',
      batch: 96,
    },
  },
  llm: {
    provider: 'anthropic',       // anthropic | openai | openai-compat | dry
    model: 'claude-sonnet-5',
    baseUrl: null,
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    temperature: 0,
    topP: null,
    maxOutputTokens: 8000,
    promptCache: true,
    timeoutMs: 180000,
  },
  budget: {
    evidenceTokens: 55000,
    staticFactsTokens: 6000,
    maxTotalTokensPerRun: 220000,
    maxRepairs: 2,
  },
  security: {
    networkMode: 'normal',        // normal | offline （offline は一切の外部通信を拒否）
    allowHosts: [],               // 追加で許可する送信先ホスト
    denySensitivePaths: true,     // .env / 秘密鍵 / .netrc 等を無条件に索引除外
    extraDenyPaths: [],
    redactSecrets: true,          // 証拠・静的解析結果からシークレットを墨消し
    allowEmbeddingUpload: false,  // 埋め込み API へ本文を送ることを明示的に許可する場合のみ true
    allowLlmUpload: true,         // false にすると ask / run_task をブロック（検索・静的解析のみ利用）
    auditLog: true,
    workspaceMode: 0o700,
  },
  policy: {
    requireCitations: true,
    minEvidencePerItem: 1,
    requireVerbatimQuote: true,
    dropUnverifiedItems: true,
    forbidSpeculativeLanguage: true,
  },
  presets: [],                   // 名前付きの調査テンプレート（形式は src/presets.js。effortPresets とは別物）
  effortPresets: {
    low:    { queries: 3, final: 14, evidenceTokens: 20000 },
    normal: { queries: 6, final: 28, evidenceTokens: 55000 },
    deep:   { queries: 12, final: 56, evidenceTokens: 110000 },
  },
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 真偽値として使われるキー。"false" のような文字列を通すと真偽判定が逆になる
const SECURITY_BOOL_FIELDS = ['allowEmbeddingUpload', 'allowLlmUpload', 'redactSecrets', 'denySensitivePaths', 'auditLog'];
const POLICY_BOOL_FIELDS = ['requireCitations', 'requireVerbatimQuote', 'forbidSpeculativeLanguage', 'dropUnverifiedItems'];
// 文字列の配列として使われる security のキー
const SECURITY_ARRAY_FIELDS = ['allowHosts', 'extraDenyPaths'];
// 数値として使われるキー [節, キー, 最小値]。文字列 "high" や "abc" を通すと、スコアが NaN になって順位が壊れたり、
// 上限の比較が常に false になって上限が効かなくなる。型が number で有限であることを要求する
// （"5" のような数値に変換できる文字列も拒否する）。最小値が null のものは範囲を検査しない（負の priority は許容）
const NUMERIC_FIELDS = [
  ['retrieval.boosts', 'pathMatch', null], ['retrieval.boosts', 'sourcePriority', null], ['retrieval.boosts', 'kindPrior', null],
  ['retrieval.hybrid', 'mmrLambda', null], ['retrieval.hybrid', 'final', 1], ['retrieval.hybrid', 'perQueryTop', 1],
  ['retrieval.embedding', 'dimensions', null], ['retrieval.embedding', 'batch', 1],
  ['budget', 'evidenceTokens', null], ['budget', 'staticFactsTokens', null],
  ['budget', 'maxTotalTokensPerRun', null], ['budget', 'maxRepairs', 0],
  ['llm', 'maxOutputTokens', null],
  ['policy', 'minEvidencePerItem', 0],
  // チャンク分割の設定。maxLines / maxChars が 0 以下だとチャンクが 0 件になるか進まなくなる
  ['retrieval.chunk.code', 'maxLines', 1], ['retrieval.chunk.code', 'overlapLines', 0], ['retrieval.chunk.code', 'maxChars', 1],
  ['retrieval.chunk.doc', 'maxChars', 1], ['retrieval.chunk.doc', 'overlapChars', 0],
];
// sources[] の中で数値として読まれるキー [キー, 最小値]（コネクタが実際に読むものだけ）。
// "abc" を通すと、Jira の limit は比較が常に false になって 0 件で成功し、local の maxFileBytes は上限が黙って無効になる
const SOURCE_NUMERIC_FIELDS = [
  ['limit', 0], ['maxFileBytes', 1], ['maxFiles', 0], ['depth', 0], ['pageSize', 0], ['maxDepth', 0], ['updatedWithinDays', 0],
];
// sources[].issues / sources[].pulls の中で数値として読まれるキー
const SOURCE_SUB_NUMERIC_FIELDS = [['issues', 'limit', 0], ['pulls', 'limit', 0]];
// ソース id に使えない名前。id はオブジェクトのキーとして引かれるため、prototype にある名前は
// 自分のキーでなくても引けてしまう（status が落ち、検索のスコアが NaN になる）
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const CONFIG_NAMES = ['context-grill.config.json', '.context-grill.config.json', 'context-grill.json'];

export function findConfigPath(startDir = process.cwd()) {
  let dir = path.resolve(startDir);
  for (;;) {
    for (const name of CONFIG_NAMES) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 依存ゼロの .env ローダ（既存の process.env を上書きしない） */
export function loadDotEnv(dir) {
  const p = path.join(dir, '.env');
  if (!fs.existsSync(p)) return;
  const text = fs.readFileSync(p, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim().replace(/^export\s+/, '');
    const rest = line.slice(eq + 1);
    let v = rest.trim();
    const q = v[0];
    const close = (q === '"' || q === "'") ? v.indexOf(q, 1) : -1;
    if (close > 0 && /^\s*(#.*)?$/.test(v.slice(close + 1))) {
      // 引用符で囲まれた値。閉じ引用符の後ろの行末コメントは捨て、中の # は保持する
      v = v.slice(1, close);
    } else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    } else {
      // 引用符なしの値は、空白の直後の # 以降を行末コメントとして捨てる（dotenv 互換）。abc#def は保持する
      v = rest.replace(/\s+#.*$/, '').trim();
    }
    if (!Object.hasOwn(process.env, k)) process.env[k] = v;
  }
}

/**
 * 文字列中の ${ENV_NAME} を展開する。
 * - 未定義の変数は黙って '' にせず、errs に「<JSON のパス> の ${NAME} は環境変数が未定義です」を積む
 *   （パスは sources[0].path のように示す。値は出さない）。定義済みで空文字の変数は '' に展開する。
 * - 定義の有無は Object.hasOwn で判定する（process.env[n] だと constructor などの prototype のキーを引く）。
 * - `_` で始まるキー（_comment / _README など）の配下は展開せず、文字のまま通す。
 */
function expandEnv(value, at = '', errs = [], names = null) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, n) => {
      if (Object.hasOwn(process.env, n)) { names?.add(n.toUpperCase()); return process.env[n]; }
      errs.push(`${at} の \${${n}} は環境変数が未定義です`);
      return m;
    });
  }
  if (Array.isArray(value)) return value.map((v, i) => expandEnv(v, `${at}[${i}]`, errs, names));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = k.startsWith('_') ? v : expandEnv(v, at ? `${at}.${k}` : k, errs, names);
    }
    return out;
  }
  return value;
}

/**
 * JSON.parse した直後の木から、自分のキーとしての "__proto__" を探してパスを返す。
 * JSON.parse は "__proto__" を own のプロパティとして作るが、後段の `out[k] = v` は
 * プロトタイプの設定になり、Object.entries / Object.keys から見えなくなる。
 * 黙って消えるうえ、配列要素の中では秘密値スキャンも迂回できてしまうため、読み込みの
 * 入口で拒否する。最上位の presets の配下は validatePresets の担当なので走査しない。
 */
function findProtoKeys(node, at = '', found = []) {
  if (Array.isArray(node)) {
    node.forEach((n, i) => findProtoKeys(n, `${at}[${i}]`, found));
  } else if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) {
      const here = at ? `${at}.${k}` : k;
      if (k === '__proto__') found.push(here);
      if (at === '' && k === 'presets') continue;
      findProtoKeys(node[k], here, found);
    }
  }
  return found;
}

// ---- 未知のキーの検出 --------------------------------------------------
// 削除済みの古いキー。古い設定を壊さないよう、既知として許容する（候補にも出さない）。
// パスは配列の添字を [] にした形で書く。
const LEGACY_KEYS = new Set([
  'language', 'policy.language',
  'retrieval.hybrid.bm25Top', 'retrieval.hybrid.vectorTop', 'retrieval.hybrid.rrfK',
  'retrieval.boosts.titleMatch', 'llm.plannerModel',
  'sources[].titleGlobs', 'sources[].spaceKeys',
]);
// sources[] の既知キー。コネクタ（src/connectors/*.js）が読むキーに合わせる。
// auth の内側（tokenEnv など）は検査しない。
const SOURCE_COMMON_KEYS = ['id', 'type', 'priority'];
const SOURCE_KEYS = {
  local: ['path', 'include', 'exclude', 'includeUnknownTypes', 'maxFileBytes'],
  github: ['repo', 'ref', 'mode', 'host', 'apiBaseUrl', 'depth', 'path', 'include', 'exclude', 'includeUnknownTypes',
    'maxFileBytes', 'maxFiles', 'auth', 'issues', 'pulls'],
  confluence: ['baseUrl', 'spaceKey', 'spaceId', 'pageUrls', 'pageIds', 'includeDescendants', 'maxDepth', 'limit', 'pageSize',
    'labels', 'titleContains', 'updatedWithinDays', 'status', 'cql', 'include', 'exclude', 'auth'],
  jira: ['baseUrl', 'jql', 'projectKey', 'fields', 'limit', 'auth'],
};
const SOURCE_KIND_KEYS = ['enabled', 'state', 'limit']; // github の issues / pulls
const EFFORT_KEYS = ['queries', 'final', 'evidenceTokens'];

const normKey = (k) => k.toLowerCase().replace(/[-_]/g, '');

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** 近い既知のキー: 大文字小文字・-/_ を無視した一致を優先し、なければ編集距離 2 以下で最小のもの */
function nearestKey(key, candidates) {
  const n = normKey(key);
  let best = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = editDistance(n, normKey(c));
    if (d < bestD) { best = c; bestD = d; }
  }
  return best !== null && bestD <= 2 && bestD < n.length ? best : null;
}

/**
 * 設定の生の JSON（環境変数の展開前）から、どこにも定義されていないキーを探す。
 * 打ち間違えた安全設定（"securty" など）が黙って無視されるのを防ぐための検査で、
 * loadConfig はエラーにせず警告する。
 * - `_` で始まるキー（説明用）、LEGACY_KEYS の古いキー、sources[].auth の内側は対象外。
 * - effortPresets の直下の名前は任意。presets の中は src/presets.js の validatePresets が検査する。
 * @returns {{path: string, key: string, suggestion: string|null}[]} suggestion は近い既知キーのパス
 */
export function findUnknownKeys(raw) {
  const found = [];
  if (!isObj(raw)) return found;
  const generic = (p) => p.replace(/\[\d+\]/g, '[]');
  const report = (parent, key, known) => {
    const hit = nearestKey(key, known.filter((k) => !LEGACY_KEYS.has(generic(parent ? `${parent}.${k}` : k))));
    found.push({ path: parent ? `${parent}.${key}` : key, key, suggestion: hit === null ? null : (parent ? `${parent}.${hit}` : hit) });
  };
  // 子のキーを調べる。known: 既知のキー名、next(key): 既知のキーの中身を調べる関数（なければ入らない）
  const scan = (node, parent, known, next) => {
    for (const key of Object.keys(node)) {
      if (key.startsWith('_')) continue;
      const here = parent ? `${parent}.${key}` : key;
      if (known.includes(key)) { if (next && isObj(node[key])) next(key, node[key], here); continue; }
      if (LEGACY_KEYS.has(generic(here))) continue;
      report(parent, key, known);
    }
  };
  const walkDefaults = (node, ref, parent) => {
    scan(node, parent, Object.keys(ref), (key, child, here) => {
      if (key === 'sources' || key === 'presets' || key === 'effortPresets') return;
      if (isObj(ref[key])) walkDefaults(child, ref[key], here);
    });
  };
  walkDefaults(raw, DEFAULTS, '');
  if (isObj(raw.effortPresets)) {
    for (const [name, p] of Object.entries(raw.effortPresets)) {
      if (name.startsWith('_') || !isObj(p)) continue;
      scan(p, `effortPresets.${name}`, EFFORT_KEYS);
    }
  }
  if (Array.isArray(raw.sources)) {
    raw.sources.forEach((s, i) => {
      if (!isObj(s)) return;
      const own = Object.hasOwn(SOURCE_KEYS, s.type) ? SOURCE_KEYS[s.type] : [...new Set(Object.values(SOURCE_KEYS).flat())];
      scan(s, `sources[${i}]`, [...SOURCE_COMMON_KEYS, ...own], (key, child, here) => {
        if (key === 'issues' || key === 'pulls') scan(child, here, SOURCE_KIND_KEYS);
      });
    });
  }
  return found;
}

/** 未知のキーの 1 件を「securty（security のことですか？）」の形にする */
export function describeUnknownKey(h) {
  return h.suggestion ? `${h.path}（${h.suggestion} のことですか？）` : h.path;
}

export async function loadConfig(explicitPath) {
  const configPath = explicitPath ? path.resolve(explicitPath) : findConfigPath();
  if (!configPath) {
    const e = new Error('context-grill.config.json が見つかりません。`context-grill init` で作成してください。');
    e.code = 'ENOCONFIG';
    throw e;
  }
  const rootDir = path.dirname(configPath);
  loadDotEnv(rootDir);
  let raw;
  try {
    raw = JSON.parse(await fsp.readFile(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`設定ファイルの JSON が不正です (${configPath}): ${e.message}`);
  }
  const protoKeys = findProtoKeys(raw);
  if (protoKeys.length) {
    throw new Error('設定エラー:\n  - ' + protoKeys.map((p) => `${p} は使えません（"__proto__" キーは読み込み時に消えてしまうため）`).join('\n  - '));
  }
  // 打ち間違えたキーは黙って無視される（安全設定を含む）ので警告する。互換性のため throw はしない
  for (const h of findUnknownKeys(raw)) log.warn(`未知の設定キー: ${describeUnknownKey(h)}`);
  // presets は環境変数展開の対象から外す。instruction 内の ${...} は文字のまま通す
  // （展開すると未定義の変数が黙って '' になり、指示文が欠ける）。
  // 実際の秘密値が貼られた場合は validate() の秘密値スキャンで拒否する。
  const rawIsObject = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  const rawPresets = rawIsObject && Object.hasOwn(raw, 'presets') ? raw.presets : undefined;
  let rest = raw;
  if (rawIsObject) {
    const { presets: _omit, ...others } = raw;
    rest = others;
  }
  const envErrs = [];
  const expandedNames = new Set();
  const expanded = expandEnv(rest, '', envErrs, expandedNames);
  if (envErrs.length) throw new Error('設定エラー:\n  - ' + envErrs.join('\n  - '));
  const merged = deepMerge(DEFAULTS, expanded);
  // 利用者が overlap を書かず max だけ小さくしたとき、既定の overlap が max の半分を超えることがある（max - 1 まで許すと窓が 1 行ずつしか進まずチャンクが爆発する）。
  // 既定値の調整なので、エラーにせず floor(max / 2) に丸める（明示した overlap は丸めず validate が検査する）
  for (const [sec, ov, mx] of [['code', 'overlapLines', 'maxLines'], ['doc', 'overlapChars', 'maxChars']]) {
    const userSec = isObj(expanded) && isObj(expanded.retrieval) && isObj(expanded.retrieval.chunk) ? expanded.retrieval.chunk[sec] : undefined;
    // null は deepMerge で既定値に戻るので「書いていない」扱い
    if (isObj(userSec) && Object.hasOwn(userSec, ov) && userSec[ov] !== null && userSec[ov] !== undefined) continue;
    const s = merged.retrieval?.chunk?.[sec];
    if (!isObj(s) || typeof s[mx] !== 'number' || !Number.isFinite(s[mx]) || s[mx] < 1) continue;
    // DEFAULTS のオブジェクトを書き換えないよう、コピーに差し替える
    if (s[ov] > Math.floor(s[mx] / 2)) merged.retrieval.chunk[sec] = { ...s, [ov]: Math.floor(s[mx] / 2) };
  }
  // DEFAULTS の配列を共有しない。形の検証は presets.js の validatePresets が行い、
  // ここでは throw しない（不正な preset があっても sync / search / MCP 起動は止めない）。
  merged.presets = rawPresets ?? [];
  merged.rootDir = rootDir;
  merged.configPath = configPath;
  merged.workspaceDir = path.resolve(rootDir, merged.workspace);
  // 配列を期待するフィールドに文字列が1つだけ書かれても動くようにする。
  // （文字列のまま for...of すると1文字ずつ反復してしまうため、ここで吸収する）
  const ARRAY_FIELDS = ['pageUrls', 'pageIds', 'labels', 'include', 'exclude'];
  for (const s of Array.isArray(merged.sources) ? merged.sources : []) {
    if (!isObj(s)) continue; // 形の検査は validate() が行う
    for (const f of ARRAY_FIELDS) {
      if (typeof s[f] === 'string') s[f] = [s[f]];
    }
  }
  // sources 以外で配列として使われるキーも、文字列 1 つなら配列に直す
  // （直さないと for...of が 1 文字ずつ反復し、許可ホストや除外パターンが壊れる）
  if (isObj(merged.security)) {
    for (const f of SECURITY_ARRAY_FIELDS) {
      if (typeof merged.security[f] === 'string') merged.security[f] = [merged.security[f]];
    }
  }

  validate(merged, { expandedNames });
  // 索引の再現性キー: ソース定義とチャンク設定のみが影響する
  // sources[] 直下の _ で始まるキー（_comment など）はコメントなので含めない。除外判定に使う security の設定
  // （extraDenyPaths / denySensitivePaths:false）は、既定のとき従来の値と変わらないよう、設定されたときだけ加える
  const keyInput = {
    sources: merged.sources.map((s) => (isObj(s) ? Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('_'))) : s)),
    chunk: merged.retrieval.chunk,
    embedding: { p: merged.retrieval.embedding.provider, m: merged.retrieval.embedding.model, d: merged.retrieval.embedding.dimensions },
  };
  if (Array.isArray(merged.security.extraDenyPaths) && merged.security.extraDenyPaths.length) keyInput.deny = merged.security.extraDenyPaths;
  if (merged.security.denySensitivePaths === false) keyInput.denySensitive = false;
  merged.indexKey = sha256(stableStringify(keyInput));
  // presets は調査の入口を名前で束ねただけで、索引にも設定の同一性にも影響させない
  merged.configHash = sha256(stableStringify({ ...merged, rootDir: undefined, configPath: undefined, workspaceDir: undefined, presets: undefined }));
  return merged;
}

function validate(c, { expandedNames = new Set() } = {}) {
  const errs = [];
  // 形の検査。object でない節を読むと後続の検査が生の TypeError で落ちるので、ここで止める
  const shape = [];
  const sectionAt = (p) => p.split('.').reduce((n, k) => (isObj(n) ? n[k] : undefined), c);
  for (const p of ['retrieval', 'retrieval.chunk', 'retrieval.chunk.code', 'retrieval.chunk.doc', 'retrieval.hybrid', 'retrieval.boosts', 'retrieval.embedding', 'llm', 'budget', 'security', 'policy']) {
    if (!isObj(sectionAt(p))) shape.push(`${p} はオブジェクトで指定してください`);
  }
  if (Array.isArray(c.sources)) {
    c.sources.forEach((s, i) => { if (!isObj(s)) shape.push(`sources[${i}] はオブジェクトで指定してください`); });
  }
  if (shape.length) throw new Error('設定エラー:\n  - ' + shape.join('\n  - '));
  if (!Array.isArray(c.sources)) errs.push('sources は配列である必要があります');
  const ids = new Set();
  for (const [i, s] of (c.sources || []).entries()) {
    const where = `sources[${i}]`;
    if (!s.id) errs.push(`${where}.id が必要です`);
    else if (typeof s.id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(s.id) || s.id === '.' || s.id === '..') {
      // id はキャッシュのディレクトリ名に使われる。../ を含むとワークスペースの外に書かれる
      errs.push(`${where}.id は英数字と . _ - だけで指定してください（. と .. 単体は不可）`);
    } else if (RESERVED_IDS.has(s.id) || s.id in Object.prototype) {
      errs.push(`${where}.id "${s.id}" は予約された名前のため使えません（別の id にしてください）`);
    }
    if (s.priority !== undefined && s.priority !== null && !(typeof s.priority === 'number' && Number.isFinite(s.priority))) {
      errs.push(`${where}.priority は有限の数値で指定してください（現在: ${typeof s.priority}）`);
    }
    const checkNum = (v, at, min) => {
      if (v === undefined || v === null) return;
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        errs.push(`${at} は有限の数値で指定してください（現在: ${typeof v}。文字列は "5" のような数字でも使えません）`);
      } else if (v < min) {
        errs.push(`${at} は ${min} 以上の数値で指定してください`);
      }
    };
    if (isObj(s)) {
      for (const [key, min] of SOURCE_NUMERIC_FIELDS) checkNum(s[key], `${where}.${key}`, min);
      for (const [sub, key, min] of SOURCE_SUB_NUMERIC_FIELDS) {
        if (isObj(s[sub])) checkNum(s[sub][key], `${where}.${sub}.${key}`, min);
      }
    }
    if (ids.has(s.id)) errs.push(`${where}.id "${s.id}" が重複しています`);
    ids.add(s.id);
    if (!['github', 'confluence', 'jira', 'local'].includes(s.type)) {
      errs.push(`${where}.type は github|confluence|jira|local のいずれかです (現在: ${s.type})`);
    }
    if (s.type === 'github' && !s.repo && !s.path) errs.push(`${where}.repo (org/name) が必要です`);
    if (s.type === 'confluence' && !s.baseUrl) errs.push(`${where}.baseUrl が必要です`);
    if (s.type === 'jira' && !s.baseUrl) errs.push(`${where}.baseUrl が必要です`);
    // baseUrl は API のルート。ブラウザのページ URL をそのまま貼ると /api/v2/... を
    // 連結した先が 404 になるため、実際に叩く前にここで弾く。
    if ((s.type === 'confluence' || s.type === 'jira') && s.baseUrl) {
      const bad = String(s.baseUrl).match(/\/(spaces|pages|display|browse|wiki\/spaces)\//);
      // Jira の API はサイトのルート直下にあり、/wiki は Confluence 側のパス
      const jiraWiki = s.type === 'jira' && String(s.baseUrl).match(/^(https?:\/\/[^/?#]+)\/wiki(?:[/?#]|$)/i);
      if (bad) {
        const m = String(s.baseUrl).match(s.type === 'jira' ? /^(https?:\/\/[^/]+)/ : /^(https?:\/\/[^/]+(?:\/wiki)?)/);
        const suggest = m ? m[1] : 'https://your-org.atlassian.net' + (s.type === 'confluence' ? '/wiki' : '');
        const field = s.type === 'confluence' ? 'pageUrls / spaceKey' : 'jql / projectKey';
        errs.push(
          `${where}.baseUrl にページのパスが含まれています（"${bad[1]}/" 以降は不要です）\n` +
          `      指定された値: ${s.baseUrl}\n` +
          `      正しい形式  : ${suggest}\n` +
          `      特定のページ・課題を対象にする場合は ${field} で指定してください`
        );
      } else if (jiraWiki) {
        errs.push(
          `${where}.baseUrl に /wiki が含まれています（Jira の API はサイトのルート直下にあり、/wiki は Confluence 用です）\n` +
          `      指定された値: ${s.baseUrl}\n` +
          `      正しい形式  : ${jiraWiki[1]}\n` +
          `      Confluence と同じサイトでも、Jira の baseUrl には /wiki を付けないでください`
        );
      }
    }
    if (s.type === 'local' && !s.path) errs.push(`${where}.path が必要です`);

    // repo / ref の形式（sync まで待たずにここで弾く）
    if (s.type === 'github' && s.repo && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(String(s.repo))) {
      const m = String(s.repo).match(/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/);
      errs.push(
        `${where}.repo は "org/name" 形式で指定してください（現在: ${s.repo}）` +
        (m ? `\n      URL ではなく "${m[1]}" と書いてください` : '')
      );
    }
    // host は "ホスト名" か "ホスト名:ポート" だけ。userinfo・パス・スキームを許すと、表示・許可リストと
    // 実際の接続先が食い違う（github.com@127.0.0.1:1 は 127.0.0.1 へ接続する）。値は出さない
    if (s.type === 'github' && s.host != null && s.host !== '' && !/^[A-Za-z0-9.-]+(:\d+)?$/.test(String(s.host))) {
      errs.push(`${where}.host の形式が不正です（"ホスト名" または "ホスト名:ポート" のみ。スキーム・ユーザー情報・パスは書けません）`);
    }
    if (s.type === 'github' && s.ref && !/^[A-Za-z0-9._\/-]{1,200}$/.test(String(s.ref))) {
      errs.push(`${where}.ref の形式が不正です: ${s.ref}`);
    }

    // 配列を期待するフィールドの型（文字列は上で配列化済みなので、ここに来るのは別の型）
    for (const f of ['pageUrls', 'pageIds', 'labels', 'include', 'exclude']) {
      if (s[f] !== undefined && !Array.isArray(s[f])) {
        errs.push(`${where}.${f} は配列で指定してください（現在: ${typeof s[f]}）\n      例: "${f}": ["..."]`);
      }
    }

    // Confluence の pageUrls が解釈できる形か
    if (s.type === 'confluence' && Array.isArray(s.pageUrls)) {
      for (const [j, u] of s.pageUrls.entries()) {
        const parsed = parseConfluenceUrl(u);
        if (parsed?.pageId) continue;
        if (parsed?.kind === 'shortlink') {
          errs.push(
            `${where}.pageUrls[${j}] は短縮リンクのため解決できません: ${u}\n` +
            `      ページを開いて /wiki/spaces/.../pages/<数字>/... 形式の URL をコピーしてください`
          );
        } else {
          errs.push(`${where}.pageUrls[${j}] を Confluence のページ URL として解釈できません: ${u}`);
        }
      }
    }
  }
  if (!['anthropic', 'openai', 'openai-compat', 'dry'].includes(c.llm.provider)) {
    errs.push(`llm.provider は anthropic|openai|openai-compat|dry のいずれかです`);
  }
  if (!['normal', 'offline'].includes(c.security.networkMode)) {
    errs.push('security.networkMode は normal|offline のいずれかです');
  }
  // 真偽値のキー: 文字列 "false" が有効のまま残る（送信の同意が開く）のを防ぐ。null / 未定義は既定値
  for (const [sec, fields] of [['security', SECURITY_BOOL_FIELDS], ['policy', POLICY_BOOL_FIELDS]]) {
    if (!isObj(c[sec])) continue;
    for (const f of fields) {
      const v = c[sec][f];
      if (v !== undefined && v !== null && typeof v !== 'boolean') {
        errs.push(`${sec}.${f} は true / false で指定してください（文字列 "false" は使えません）`);
      }
    }
  }
  if (isObj(c.security)) {
    for (const f of SECURITY_ARRAY_FIELDS) {
      const v = c.security[f];
      if (v === undefined || v === null) continue;
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
        errs.push(`security.${f} は文字列、または文字列の配列で指定してください`);
      }
    }
  }
  for (const [sec, key, min] of NUMERIC_FIELDS) {
    const v = sectionAt(sec)[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      errs.push(`${sec}.${key} は有限の数値で指定してください（現在: ${typeof v}。文字列は "5" のような数字でも使えません）`);
    } else if (min !== null && v < min) {
      errs.push(`${sec}.${key} は ${min} 以上の数値で指定してください`);
    }
  }
  // overlap が max 以上だと窓が進まず、チャンクが爆発する（10 行の窓に 10 行の重なりで 31 件 → 2991 件）
  for (const [sec, ov, mx] of [['retrieval.chunk.code', 'overlapLines', 'maxLines'], ['retrieval.chunk.doc', 'overlapChars', 'maxChars']]) {
    const o = sectionAt(sec)[ov], m = sectionAt(sec)[mx];
    if (typeof o === 'number' && typeof m === 'number' && Number.isFinite(o) && Number.isFinite(m) && o >= m) {
      errs.push(`${sec}.${ov} は ${mx}（${m}）未満で指定してください（現在: ${o}）`);
    }
  }
  // effortPresets: マージ後の値で検査する（既定の段階の部分指定は既定の値が残る）
  if (!isObj(c.effortPresets)) {
    errs.push('effortPresets はオブジェクトで指定してください');
  } else {
    const posInt = (v) => Number.isInteger(v) && v > 0;
    for (const [name, p] of Object.entries(c.effortPresets)) {
      if (!isObj(p)) { errs.push(`effortPresets.${name} はオブジェクトで指定してください`); continue; }
      for (const f of ['queries', 'final']) {
        if (!posInt(p[f])) errs.push(`effortPresets.${name}.${f} は正の整数で指定してください`);
      }
      if (p.evidenceTokens !== undefined && !posInt(p.evidenceTokens)) {
        errs.push(`effortPresets.${name}.evidenceTokens は正の整数で指定してください`);
      }
    }
  }
  // 展開後の設定値に秘密の実値が紛れ込んでいないか（URL 等への混入で外部に漏れるのを防ぐ）
  // 名前の集合は util/redact.js の redactMessage と意図的に違える。SESSION だけで一致する名前
  // （CLAUDE_CODE_SESSION_ID の UUID など）の値は、スクラッチ領域などの絶対パスに偶然含まれて
  // 誤検知になるため、設定が ${NAME} で実際に展開したときだけ対象にする。強い語に一致する名前は
  // 従来どおり、値が文字で含まれていれば拒否する。
  // expandedNames は大文字に寄せて持つ。Windows は環境変数名の大文字小文字を区別せず、設定の綴りと
  // process.env の綴りが食い違いうるため。POSIX で `${a}` を展開して別の変数 `A` が SESSION だけの名前のとき
  // 余分に拒否する側へ倒れるが、見逃すよりは安全。
  const STRONG = /TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|BEARER/i;
  // 値が実在する絶対パス（KEYCHAIN_DIR=/Users/x/... など）の変数は、設定のパスと部分一致しても秘密ではないので
  // 照合から外す。ただし tokenEnv / apiKeyEnv / bearerEnv で参照される名前は、下で値によらず検査に戻す。
  const isExistingAbsPath = (v) => path.isAbsolute(v) && fs.existsSync(v);
  const secretValues = Object.entries(process.env)
    .filter(([k, v]) => v && v.length >= 12 && (STRONG.test(k) || (/SESSION/i.test(k) && expandedNames.has(k.toUpperCase()))))
    .filter(([, v]) => !isExistingAbsPath(v))
    .map(([k, v]) => [k, v]);
  // 設定自身が tokenEnv / apiKeyEnv / bearerEnv で参照する環境変数は、名前の語によらず秘密として扱う（emailEnv は対象外）
  const referenced = new Set();
  const collectRefs = (node) => {
    if (Array.isArray(node)) node.forEach(collectRefs);
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if ((k === 'tokenEnv' || k === 'apiKeyEnv' || k === 'bearerEnv') && typeof v === 'string') referenced.add(v);
        else collectRefs(v);
      }
    }
  };
  collectRefs(c);
  for (const name of referenced) {
    const v = readEnv(name);
    if (v && v.length >= 12 && !secretValues.some(([k]) => k === name)) secretValues.push([name, v]);
  }
  const scan = (node, at) => {
    if (typeof node === 'string') {
      for (const [k, v] of secretValues) {
        if (node.includes(v) && !/^\s*$/.test(node)) {
          errs.push(`${at} に環境変数 ${k} の値が展開されています。認証情報は auth.*Env で参照し、URL 等に直接埋め込まないでください`);
        }
      }
    } else if (Array.isArray(node)) node.forEach((n, i) => scan(n, `${at}[${i}]`));
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) scan(v, `${at}.${k}`);
  };
  // マージ後の設定の全体を走査する（project / workspace / budget / policy / effortPresets と未知のキーも含む）。
  // loadConfig が後から足す実パスの導出値（rootDir / configPath / workspaceDir）は、元の値を走査済みなので除く
  for (const [k, v] of Object.entries(c)) {
    if (k === 'rootDir' || k === 'configPath' || k === 'workspaceDir') continue;
    scan(v, k);
  }
  if (errs.length) throw new Error('設定エラー:\n  - ' + errs.join('\n  - '));
}

export function paths(config) {
  const w = config.workspaceDir;
  return {
    workspace: w,
    cache: path.join(w, 'cache'),
    repos: path.join(w, 'repos'),
    index: path.join(w, 'index'),
    runs: path.join(w, 'runs'),
    embed: path.join(w, 'cache', 'embed'),
    sourceCache: (id) => path.join(w, 'cache', 'sources', id),
  };
}

export async function ensureDirs(config) {
  const p = paths(config);
  const mode = config.security?.workspaceMode ?? 0o700;
  for (const d of [p.workspace, p.cache, p.repos, p.index, p.runs, p.embed]) {
    await fsp.mkdir(d, { recursive: true, mode });
  }
  // 既存ディレクトリにも権限を適用（社内ソースを平文で保持するため他ユーザーから隔離する）
  if (process.platform !== 'win32') {
    try { await fsp.chmod(p.workspace, mode); } catch { /* 権限変更できない FS では無視 */ }
  }
  const gi = path.join(p.workspace, '.gitignore');
  if (!fs.existsSync(gi)) await fsp.writeFile(gi, '*\n');
  return p;
}
