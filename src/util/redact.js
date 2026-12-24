// シークレット墨消し。
// 機密ファイル自体は index 対象から除外するが、通常のコード内に
// 埋め込まれた認証情報が LLM や外部埋め込み API に渡るのを防ぐ多層防御。
// 行数を変えない（= コードの行番号と引用検証の整合を保つ）ことが必須要件。

const PLACEHOLDER = /^(?:\$\{|<|%|process\.env|os\.environ|ENV\[|System\.getenv|getenv|null|undefined|true|false|xxx+|your[_-]?|change[_-]?me|example|sample|dummy|placeholder|redacted|\*+)$/i;

// ENV_ASSIGNMENT / NETRC / x-api-key 用。上の PLACEHOLDER は「全体一致」なので、`process.env.X` のような
// 接頭辞の形の参照には効かない（CREDENTIAL 規則は別の正規表現で補っている）。ここでは語と接頭辞を分ける。
const PLACEHOLDER_WORD = /^(?:null|undefined|true|false|xxx+|your|change[_-]?me|example|sample|dummy|placeholder|redacted|\*+)$/i;
// `<` は `<your-key>` のように閉じたものだけ、`%` は `%VAR%` の形だけ、your- は英字と区切りだけの値（数字を含むものは本物の値とみなす）
const PLACEHOLDER_PREFIX = /^(?:\$\{|\$\(|<[^>]*>$|%[A-Za-z_]+%$|process\.env|os\.environ|os\.getenv|getenv\(|System\.getenv|ENV\[|your[_-][A-Za-z_-]*$)/i;
// 値が `this.x` / `self.x` のメンバー参照
const MEMBER_REF = /^(?:this|self)\./;
// TypeScript の型キーワード単独（`password: string;`）
const TS_TYPE = /^(?:string|number|boolean|any|unknown|never|void|object|bigint|symbol|String|Number|Boolean|Object)$/;
// ひらがな・カタカナ・漢字を含む値は説明文であってシークレットではない
const JAPANESE = /[぀-ゟ゠-ヿ一-鿿]/;
const JAPANESE_G = /[぀-ゟ゠-ヿ一-鿿]/g;
// 日本語を除いた残りに、秘密らしい ASCII の連なり（6 字以上）がある値は説明文とみなさない
const SECRET_RUN = /[A-Za-z0-9+/=_-]{6,}/;
// `password` の続きが散文でない（秘密らしい）値: 数字か記号を含み 6 字以上
const SECRETISH = /^(?=\S*[\d!@#$%^&*])\S{6,}$/;

/** 値の先頭の引用符と末尾の `,` `;` と引用符を外す */
function stripValue(v) {
  return String(v).trim().replace(/^["'`]+/, '').replace(/[,;]+$/, '').replace(/["'`]+$/, '');
}

/** 参照・プレースホルダ・説明文など、シークレットではない値か（keyword は代入のキーのキーワード） */
function isBenignValue(raw, keyword) {
  const v = stripValue(raw);
  if (PLACEHOLDER_WORD.test(v) || PLACEHOLDER_PREFIX.test(v) || MEMBER_REF.test(v) || TS_TYPE.test(v)) return true;
  if (JAPANESE.test(v) && !SECRET_RUN.test(v.replace(JAPANESE_G, ' '))) return true;
  if (keyword && v.toLowerCase().replace(/[_-]/g, '') === keyword.toLowerCase().replace(/[_-]/g, '')) return true;
  return false;
}

// ここから下は、ふつうのコードの式と UI の文言を秘密と誤検知しないための判定。守りを緩める方向なので、
// どれも全体一致で、長さの上限を超えたら伏せる側に倒す。
const BENIGN_MAX = 200;
const KEY_WORDS = new Set(['password', 'passwd', 'pwd', 'secret', 'token', 'key', 'credential', 'credentials']);
const SHELL_KEY_WORDS = new Set([...KEY_WORDS, 'pass']);
const PROSE_KEY_WORDS = new Set([...KEY_WORDS, 'passwords', 'secrets', 'tokens', 'keys', 'passphrase', 'passcode']);

const SHELL_VAR = /^\$([A-Z_][A-Z0-9_]*)$/;
/** `$MYSQL_PWD` のように、全部大文字で最後の単語が鍵の語のシェル変数（`$SUMMER2024` は値とみなす） */
function isShellVar(v) {
  if (v.length > BENIGN_MAX) return false;
  const m = SHELL_VAR.exec(v);
  return m !== null && SHELL_KEY_WORDS.has(m[1].split('_').pop().toLowerCase());
}

/** 名前の最後の単語（camelCase / snake_case の区切り）を小文字で返す */
function lastWord(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split('_').pop().toLowerCase();
}

const IDENT_AT = /[A-Za-z_]\w*/y;
const MEMBER_AT = /\??\./y;
// 内部に大文字か `_` がある小文字始まりの名前。小文字だけの語（`welcome(1)`）と数字入り（`myPass2024(x)`）は含めない
const COMPOUND_NAME = /^[a-z]+[A-Z_][A-Za-z_]*$/;
const PLAIN_NAME = /^[A-Za-z_]+$/;
const HAS_DIGIT = /\d/;

/** 添字・引数に許す文字列リテラルは、鍵の語で終わる名前だけ（`"access_token"`）。`"swordfish"` は値とみなす */
function isKeyLiteral(a) {
  const m = /^(["'])([A-Za-z_]+)\1$/.exec(a);
  return m !== null && KEY_WORDS.has(lastWord(m[2]));
}

/**
 * 呼び出しの引数が、値を埋め込んでいない形か。callee は最初の呼び出しの名前（ドット区切り）。
 * 引数の無い呼び出しは名前が小文字始まりのときだけ、引数のある呼び出しは名前が camelCase / snake_case のときだけ許す。
 * ドットの無い呼び出し（`getSecret(userId)`）は、引数も camelCase / snake_case に限る。
 * 数字を許すのは、引数の無い呼び出しの末尾の名前（`uuid.uuid4()`）と、ドット付きの数値引数（`randomBytes(32)`）だけ。
 */
function isBenignArgs(inside, callee) {
  if (inside === '') return /^[a-z]/.test(callee.at(-1)) && !callee.slice(0, -1).some((n) => HAS_DIGIT.test(n));
  if (callee.some((n) => HAS_DIGIT.test(n)) || !COMPOUND_NAME.test(callee.at(-1))) return false;
  const args = inside.split(',');
  // 識別子の引数は camelCase / snake_case だけ（`swordfish` のような語は値とみなす）
  return args.every((a) => COMPOUND_NAME.test(a) || (callee.length > 1 && (isKeyLiteral(a) || /^\d+$/.test(a))));
}

/** 引用符の無い値が、メンバー参照か関数呼び出しの式か。1 回の走査で読む（正規表現の後戻りを避ける） */
function isBenignPath(v) {
  const names = [];
  let pos = 0;
  const readName = () => {
    IDENT_AT.lastIndex = pos;
    const m = IDENT_AT.exec(v);
    if (!m) return null;
    pos = IDENT_AT.lastIndex;
    return m[0];
  };
  const first = readName();
  if (first === null) return false;
  names.push(first);
  let callee = null;
  let subscripted = false;
  let endsWithMember = false;
  while (pos < v.length) {
    // `summer().x` のように、ドットも camelCase / snake_case も無い呼び出しの後ろには何も続けない
    if (callee && callee.length === 1 && !COMPOUND_NAME.test(callee[0])) return false;
    MEMBER_AT.lastIndex = pos;
    if (MEMBER_AT.test(v)) {
      pos = MEMBER_AT.lastIndex;
      const name = readName();
      // 呼び出しの後ろのメンバーは数字を含まないもの（`abc().Xk9mQ2` を通さない）
      if (name === null || (callee && !PLAIN_NAME.test(name))) return false;
      names.push(name);
      endsWithMember = true;
    } else if (v[pos] === '(' || v[pos] === '[') {
      endsWithMember = false;
      const close = v.indexOf(v[pos] === '(' ? ')' : ']', pos + 1);
      if (close < 0) return false;
      const inside = v.slice(pos + 1, close);
      if (v[pos] === '(') {
        callee ??= names.slice();
        if (!isBenignArgs(inside, callee)) return false;
      } else {
        if (!(COMPOUND_NAME.test(inside) || isKeyLiteral(inside) || /^\d+$/.test(inside))) return false;
        subscripted = true;
      }
      pos = close + 1;
    } else return false;
  }
  // 呼び出しの後ろがメンバーで終わる式は、最後の名前が鍵の語のときだけ（`getToken().swordfish` を通さない）
  if (callee) return !endsWithMember || KEY_WORDS.has(lastWord(names.at(-1)));
  // 呼び出しの無い式は、メンバー参照（最後の名前が鍵の語で終わる）か Terraform の `random_password.<名前>.result` だけ
  if (subscripted || names.length < 2) return false;
  if (KEY_WORDS.has(lastWord(names.at(-1)))) return true;
  return names.length === 3 && /^random_(?:password|string)$/.test(names[0]) && names[2] === 'result';
}

/** 引用符で囲まれていない代入の値が、参照や呼び出しの式か。末尾の `;` `,` は式の一部とみなす */
function isBenignExpr(raw) {
  if (raw.length > BENIGN_MAX) return false;
  const v = raw.replace(/[;,]+$/, '');
  return isShellVar(v) || isBenignPath(v);
}

/** 値全体が二重引用符の `"$VAR"`（単一引用符の中は展開されないので値とみなす） */
function isQuotedShellVar(raw) {
  if (raw.length > BENIGN_MAX) return false;
  const m = /^"([^"]*)"[;,]*$/.exec(raw);
  return m !== null && isShellVar(m[1]);
}

/** UI の文言らしい英語の散文（3 語以上・鍵の語を含む・語は英字か数字だけ・文末記号で終わる） */
function isEnglishProse(v) {
  if (v.length > BENIGN_MAX) return false;
  const words = v.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.,?!:;]+$/, ''));
  if (!words.every((w) => /^(?:[A-Za-z]+(?:-[A-Za-z]+)*|\d+)$/.test(w))) return false;
  // 3 語は英字の語で数える（`Summer 2024 password!` のような値を通さない）
  if (words.filter((w) => !/^\d+$/.test(w)).length < 3) return false;
  if (!words.some((w) => PROSE_KEY_WORDS.has(w.toLowerCase()))) return false;
  // 大文字始まりだけでは免除しない（`Correct Horse Battery password` のようなパスフレーズを通さない）
  return /[.?!:]$/.test(v);
}

// 日本語の UI 文言とみなすのに必要な語（`ひみつのあいことば` のような合言葉を通さない）
const JAPANESE_KEY_WORD = /パスワード|暗証|秘密|トークン|認証|キー/;

/** 日本語の文（ひらがなと鍵の語を含む）。混ざってよい ASCII は大文字の略語（`API` `ID`）と区切り記号だけ */
function isJapaneseSentence(v) {
  if (v.length > BENIGN_MAX || !/[ぁ-ん]/.test(v) || !JAPANESE_KEY_WORD.test(v)) return false;
  return /^(?:[\s、。・「」（）？！：…()?!:.,]|[A-Z]{1,5}(?![A-Za-z]))*$/.test(v.replace(JAPANESE_G, ' '));
}

// NETRC は、同じ行に machine / login があるか、行全体が `password <値>` のときだけ対象にする（散文の password を伏せない）。
// 同じ行に対する判定を繰り返さない（password が何度も出る長い 1 行で二乗時間になるため）
let netrcLine = null;
let netrcLineOk = false;
function isNetrcLine(line) {
  if (line !== netrcLine) {
    netrcLine = line;
    netrcLineOk = /\b(?:machine|login)\b/i.test(line) || /^[^\S\r]*(?:[#;]+[^\S\r]*)?password[^\S\r]+\S+[^\S\r]*\r?$/i.test(line);
  }
  return netrcLineOk;
}

const RULES = [
  { kind: 'AWS_ACCESS_KEY', re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASCA)[0-9A-Z]{16}\b/g },
  { kind: 'GITHUB_TOKEN', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'SLACK_TOKEN', re: /\bxox[baprse]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'STRIPE_KEY', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g },
  { kind: 'ANTHROPIC_KEY', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'OPENAI_KEY', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'GOOGLE_API_KEY', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  // 先頭の条件を \b でなく否定後読みにするのは、`-eyJ` の繰り返しで開始位置ごとに長い走査が走る三乗級の遅さを避けるため
  // （`-` を直前に持つトークンは拾わない）
  { kind: 'JWT', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: 'SENDGRID_KEY', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'NPM_TOKEN', re: /\bnpm_[A-Za-z0-9]{30,}\b/g },
  // 接頭辞で確定できる現行トークン形式。下限は実際のトークンより短めにし、接頭辞だけの語や説明文は拾わない
  { kind: 'GITLAB_TOKEN', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  // Atlassian API トークン（このツール自身が使う形式）。末尾の `=` を含む
  { kind: 'ATLASSIAN_API_TOKEN', re: /\bATATT3[A-Za-z0-9_=-]{30,}/g },
  { kind: 'SLACK_APP_TOKEN', re: /\bxapp-\d-[A-Za-z0-9]{6,}-\d{6,}-[A-Za-z0-9]{16,}/g },
  { kind: 'HUGGINGFACE_TOKEN', re: /\bhf_[A-Za-z0-9]{30,}/g },
  { kind: 'DOCKER_PAT', re: /\bdckr_pat_[A-Za-z0-9_-]{20,}/g },
  { kind: 'STRIPE_WEBHOOK_SECRET', re: /\bwhsec_[A-Za-z0-9]{24,}/g },
  { kind: 'SLACK_WEBHOOK', re: /\bhttps:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,}/g },
  // Azure ストレージの接続文字列。キー名は残して値（base64）だけ伏せる
  { kind: 'AZURE_ACCOUNT_KEY', re: /(\bAccountKey=)[A-Za-z0-9+/]{40,}={0,2}/g, replace: (m, a) => `${a}«REDACTED:AZURE_ACCOUNT_KEY»` },
  // URL に埋め込まれたパスワード（DB 接続文字列など）。スキーム名に上限（32 字）を付けるのは、区切りのない長い 1 行での二乗バックトラックを防ぐため
  { kind: 'URL_PASSWORD', re: /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+):([^\s/:@]{3,})@/gi, replace: (m, a) => `${a}:«REDACTED:URL_PASSWORD»@` },
  // Authorization ヘッダ。空白の繰り返しは {0,8} に抑える（重なる \s* は長い空白の行で二乗時間になる）
  { kind: 'AUTH_HEADER', re: /((?:authorization|proxy-authorization)["']?\s{0,8}[:=]\s{0,8}["']?\s{0,8}(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{8,})/gi, replace: (m, a) => `${a}«REDACTED:AUTH_HEADER»` },
  // 引用符付きのハードコード認証情報（key = "..."）
  {
    kind: 'CREDENTIAL',
    re: /((?:pass(?:wo?rd)?|passwd|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|credential|token)["']?\]?\s*[:=>]{1,2}\s*)(["'`])([^"'`\n]{6,})\2/gi,
    replace: (m, head, q, val) => {
      const t = val.trim();
      if (PLACEHOLDER.test(t) || /^\$\{|^process\.env|^os\.environ|^<%/.test(t)) return m;
      // UI の文言（英語・日本語の文）と、二重引用符の中のシェル変数
      if (isEnglishProse(t) || isJapaneseSentence(t) || (q === '"' && isShellVar(val))) return m;
      return `${head}${q}«REDACTED:CREDENTIAL»${q}`;
    },
  },
  // 行頭から始まる key=value / key: value（.env / properties / YAML / docker-compose の `- KEY=value` / `X-Api-Key: value` ヘッダ）。
  // キーはキーワードだけでもよく、`.` や `-` を含んでよい。キーワードの後に英数字が続くキー（password_hash など）は対象外。
  // 行頭の空白は [^\S\r\u2028\u2029]（行終端を除く空白）にする。m フラグでは \r の直後も行頭なので、\s* だと \r の繰り返しで二乗時間になる。
  {
    kind: 'ENV_ASSIGNMENT',
    // PASS は単語の先頭（行頭・`_` `.` `-` の直後）だけ、PWD は `_` `.` `-` の直後だけ（`BYPASS` や作業ディレクトリの `PWD` を拾わない）
    re: /^([^\S\r\u2028\u2029]*(?:-[^\S\r\u2028\u2029]+)?(?:export\s+)?[A-Za-z0-9_.-]*?(PASSWORD|PASSWD|SECRET[_-]?KEY(?:[_-]?BASE)?|SECRET|TOKEN|APIKEY|API[_-]KEY|ACCESS[_-]KEY|PRIVATE[_-]KEY|CREDENTIALS?|(?<![A-Za-z0-9])PASS|(?<=[_.-])PWD)\s*[:=]\s*)(\S{6,})$/gim,
    // 参照・同名代入・型・説明文（isBenignValue）と、コードの式・`"$VAR"` は伏せない。それ以外の値は従来どおり伏せる
    replace: (m, head, kw, val) => (isBenignValue(val, kw) || isBenignExpr(val) || isQuotedShellVar(val) ? m : `${head}«REDACTED:CREDENTIAL»`),
  },
  // 行の途中の `password=値`（psql の接続文字列・ADO.NET・`--password=`・`DB_PASSWORD=`・URL のクエリなど）。
  // `pwd=` は `;` か引用符か `_` の後ろに限る（作業ディレクトリの PWD を避ける）。`.` の後ろは `this.password=` を避けるため含めない。
  // `=` の直後に空白を許さないので、`const password = x` のような普通の代入は対象外。値の直後が区切り（`;` 空白 引用符 バッククォート 行末）の
  // ときだけ伏せる（`&` `(` `,` `)` が続くクエリ文字列や関数呼び出しは残す）。終端は replace で見る
  {
    kind: 'CREDENTIAL',
    re: /((?:(?<=[;"']\s{0,8}|\S\s{1,8}|[-_&?,])(password)|(?<=[;"']\s{0,8}|_)(pwd))\s{0,8}=(?![=>]))([^;\s"'`&,()«]{4,})/gi,
    replace: (m, head, kw1, kw2, val, off, line) => {
      const next = line[off + m.length];
      if (next !== undefined && !/[;\s"'`]/.test(next)) return m;
      // 変数の参照（$NAME / {name}）と SQL の名前付きパラメータ
      if (/^(?:\$[A-Za-z_]\w*|\{.*\}|:[A-Za-z_]\w*)$/.test(val) || isBenignValue(val, kw1 ?? kw2) || isBenignExpr(val)) return m;
      return `${head}«REDACTED:CREDENTIAL»`;
    },
  },
  // curl の `-u` / `--user`（ユーザー名とパスワードを `:` で区切る形）。数字だけ（`docker run -u 1000:1000`）・変数・`//`（URL）は伏せない。長さの上限は `-u=` の繰り返しで二乗にしないため
  {
    kind: 'CREDENTIAL',
    // ユーザー名は `+` で始めない（`date -u +%H:%M:%S` の書式を避ける）
    re: /((?<![\w-])(?:-u|--user)[\s=]{1,8}["']?[^\s:"'=+][^\s:"'=]{0,63}:)([^\s"'«]+)/g,
    replace: (m, head, val) => (/^(?:\d+$|\$|\/\/)/.test(val) || isBenignValue(val) ? m : `${head}«REDACTED:CREDENTIAL»`),
  },
  // Python の requests などの auth 引数（ユーザー名とパスワードのタプル）。閉じ引用符は先読みにして残す
  {
    kind: 'CREDENTIAL',
    re: /(\bauth\s{0,8}=\s{0,8}\(\s{0,8}(["'])[^"'\n]{0,128}\2\s{0,8},\s{0,8}(["']))([^"'\n«]{1,256})(?=\3)/g,
    replace: (m, head, q1, q2, val) => (isBenignValue(val) ? m : `${head}«REDACTED:CREDENTIAL»`),
  },
  // Azure SAS の署名
  { kind: 'CREDENTIAL', re: /([?&]sig=)[A-Za-z0-9%+/=]{16,}/g, replace: (m, a) => `${a}«REDACTED:CREDENTIAL»` },
  // 行の途中にある X-Api-Key ヘッダ（curl -H "X-Api-Key: ..." など。行頭のものは上の規則が処理する）
  { kind: 'AUTH_HEADER', re: /(\bx-api-key["']?\s{0,8}[:=]\s{0,8}["']?)([A-Za-z0-9._~+/=-]{8,})/gi, replace: (m, a, val) => (isBenignValue(val) ? m : `${a}«REDACTED:AUTH_HEADER»`) },
  // .netrc 形式（同じ行に machine / login があるか、行全体が `password <値>` のときだけ）
  // それ以外でも、値が引用符で始まる・直前が `--`・値が秘密らしい（数字か記号を含む 6 字以上）なら散文ではないとみなす
  // （`WITH PASSWORD 'x'` / `--password x` / `enable password x`）
  { kind: 'NETRC', re: /(\bpassword\s+)(\S{4,})/gi, replace: (m, head, val, off, line) => ((isNetrcLine(line) || /^["'`]/.test(val) || line.slice(Math.max(0, off - 2), off) === '--' || SECRETISH.test(val)) && !isBenignValue(val) ? `${head}«REDACTED:CREDENTIAL»` : m) },
];

const PEM_BEGIN = /-----BEGIN (?:[A-Z ]*)?(?:PRIVATE KEY|RSA PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/;
const PEM_END = /-----END /;
// BEGIN の無い END 行（鍵の本文の続き + END）。END より前が base64 の文字だけで、種別が PEM_BEGIN と同じものに限る。
// 「-----END 」を含むだけの行（PEM を扱うコード・説明文・公開鍵・PGP 署名）を壊さない
const PEM_TAIL = /^[A-Za-z0-9+/=\s]*-----END (?:[A-Z ]*)?(?:PRIVATE KEY|RSA PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/;
const PEM_BEGIN_G = new RegExp(PEM_BEGIN.source, 'g');
const PEM_MARK = '«REDACTED:PRIVATE_KEY»';

const PEM_HEADER = /^[^A-Za-z0-9]*(?:\d+[^A-Za-z0-9]+)?(?:Proc-Type|DEK-Info|Comment|Version|Hash):/;

/** base64 の文字（A-Za-z0-9+/）が 32 字以上連なっているか。正規表現の `{32,}` と違い、確実に線形 */
function hasBodyRun(line) {
  let run = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 47) {
      if (++run >= 32) return true;
    } else run = 0;
  }
  return false;
}

/**
 * END の無い BEGIN の後ろの行が、まだ鍵の本文（または本文の前の空行・ヘッダ）として続くかを判定する。
 * `redactPemBlocks`（文書単位）と `redactText`（チャンク単位）の両方がこれを使う。片方だけ直すと
 * CLI の search と MCP の fetch で伏せる範囲が食い違う。
 * 上から順に判定する。正規表現の末尾一致は使わない（長い行で二乗時間になる）。
 * @param {string} line
 * @param {boolean} seenBody 本文の行をすでに見たか
 * @returns {'body' | 'skip' | null} body=本文 / skip=空行・ヘッダ（本文はまだ） / null=ブロックは終わり（通常の行に戻る）
 */
export function pemContinues(line, seenBody) {
  // 1. base64 が 32 字以上連なる行は本文
  if (hasBodyRun(line)) return 'body';
  // 2. 文字も数字も無い行は空行（`\n` `\r` `\t` のリテラルのエスケープは空白として扱う）。
  //    [A-Za-z0-9] で判定すると日本語の行が空行扱いになり、伏せる範囲が続いてしまう
  const plain = line.replace(/\\[nrt]/g, ' ');
  if (!/[\p{L}\p{N}]/u.test(plain)) return 'skip';
  // 3. 本文の前のヘッダ行（暗号化 pkcs1 の「ヘッダ → 空行 → 本文」）
  if (!seenBody && PEM_HEADER.test(line)) return 'skip';
  // 4. 英数字を含むトークンが（先頭の行番号を除いて）ちょうど 1 つで、base64 の形なら、短い最終行・折り返し行
  const tokens = plain.split(/[^A-Za-z0-9+/=]+/).filter((t) => /[A-Za-z0-9]/.test(t));
  if (tokens.length && /^\d+$/.test(tokens[0])) {
    tokens.shift();
    // 行番号だけの行は空行と同じ（行番号付きで貼った鍵の、ヘッダ後・本文の途中の空行）
    if (tokens.length === 0) return 'skip';
  }
  if (tokens.length === 1 && /^[A-Za-z0-9+/]+={0,2}$/.test(tokens[0])) return 'body';
  // 5. どれにも当たらなければ終わり
  return null;
}

/**
 * 1 行の中に BEGIN〜END が同居している PEM（JSON やコードの文字列リテラル。改行は `\n` のエスケープ）を置換する。
 * END が見つからない BEGIN は置換せず、`open` で「以降の行が鍵の本文」であることを伝える。
 * END の探索は indexOf で行う（END の無い BEGIN が並ぶ行で、正規表現の遅延量指定子による二乗時間を避ける）。
 * @returns {{line: string, found: boolean, open: boolean}}
 */
function redactInlinePem(line) {
  let found = false;
  let out = '';
  let pos = 0;
  PEM_BEGIN_G.lastIndex = 0;
  for (;;) {
    PEM_BEGIN_G.lastIndex = pos;
    const m = PEM_BEGIN_G.exec(line);
    if (!m) return { line: found ? out + line.slice(pos) : line, found, open: false };
    found = true;
    const afterBegin = m.index + m[0].length;
    const endAt = line.indexOf('-----END ', afterBegin);
    // END が無い BEGIN は、BEGIN 以降（鍵の本文）を出さず、前の部分と印だけにする
    if (endAt < 0) return { line: out + line.slice(pos, m.index) + PEM_MARK, found, open: true };
    const close = line.indexOf('-----', endAt + 9);
    const endTo = close < 0 ? line.length : close + 5;
    out += line.slice(pos, m.index) + PEM_MARK;
    pos = endTo;
  }
}

/**
 * @returns {{text: string, count: number, kinds: string[]}} 行数は入力と必ず一致する
 */
export function redactText(input) {
  if (!input) return { text: input ?? '', count: 0, kinds: [] };
  const lines = String(input).split('\n');
  const kinds = new Set();
  let count = 0;
  let inPem = false;
  let seenBody = false;
  // 後ろに END がある BEGIN は、従来どおり END まで全部伏せる（ヒューリスティックは END の無い BEGIN だけ）。
  // 最後の END の行を 1 回だけ求める（BEGIN ごとに先読みすると BEGIN が多い文書で二乗になる）
  let lastEndLine = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (PEM_END.test(lines[i])) { lastEndLine = i; break; }
  let terminated = false;

  const out = lines.map((line, idx) => {
    let l = line;
    if (inPem) {
      if (PEM_END.test(line)) { inPem = false; return line; }
      if (terminated) return PEM_MARK;
      const k = pemContinues(line, seenBody);
      if (k) { if (k === 'body') seenBody = true; return PEM_MARK; }
      // 本文らしくない行（普通のコード・散文）でブロックは終わり。この行は通常の行として扱う
      inPem = false;
    }
    if (PEM_BEGIN.test(line)) {
      const pem = redactInlinePem(line);
      kinds.add('PRIVATE_KEY'); count++;
      // END が同じ行にあれば、その行の中で置換して以降の行へは影響させない
      if (pem.open) { inPem = true; seenBody = false; terminated = idx < lastEndLine; return pem.line; }
      l = pem.line;
    } else if (PEM_TAIL.test(line)) {
      // BEGIN の無い END 行（チャンク境界などで本文の続きだけが来た）。END より前は鍵の本文なので印にし、後ろだけ残す
      const endAt = line.indexOf('-----END ');
      const close = line.indexOf('-----', endAt + 9);
      l = PEM_MARK + (close < 0 ? '' : line.slice(close + 5));
      kinds.add('PRIVATE_KEY'); count++;
    }
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      l = l.replace(rule.re, (...args) => {
        const replaced = rule.replace ? rule.replace(...args) : `«REDACTED:${rule.kind}»`;
        if (replaced !== args[0]) { kinds.add(rule.kind); count++; }
        return replaced;
      });
    }
    return l;
  });
  return { text: out.join('\n'), count, kinds: [...kinds] };
}

/** ログ・エラーメッセージ用。行数を保つ必要がないので環境変数の実値も落とす。 */
export function redactMessage(message, extraSecrets = []) {
  let s = String(message ?? '');
  for (const v of extraSecrets) {
    if (v && typeof v === 'string' && v.length >= 8) s = s.split(v).join('«REDACTED»');
  }
  // 実行時の環境変数値（トークン類）が混入していたら落とす
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || v.length < 12) continue;
    if (!/TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION|BEARER/i.test(k)) continue;
    if (s.includes(v)) s = s.split(v).join(`«REDACTED:${k}»`);
  }
  return redactText(s).text;
}

/**
 * PEM 秘密鍵ブロックの本文を伏せる（文書単位。チャンク分割の前に呼ぶ用）。
 * redactText はチャンク単位で状態（inPem）を持つため、BEGIN を含まない後続チャンクが素通りする。
 * 行数は保つ（チャンクの行番号とパーマリンクを壊さない）。BEGIN の位置に印を 1 つ置き、
 * 続く行は END まで空にする。1 行形式は BEGIN〜END を印に置き換え、前後の文字は残す。
 * END が無い BEGIN は、鍵の本文に見える行が続く範囲だけ伏せる（`pemContinues`）。公開鍵・証明書は対象外。
 * @param {string} text
 * @returns {string}
 */
export function redactPemBlocks(text) {
  const s = String(text ?? '');
  if (!s.includes('PRIVATE KEY')) return s;
  const begin = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
  const end = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
  let inBlock = false;
  let seenBody = false;
  const all = s.split('\n');
  // 後ろに END がある BEGIN は従来どおり END まで全部伏せる。最後の END の行は 1 回だけ求める（二乗を避ける）
  let lastEndLine = -1;
  for (let i = all.length - 1; i >= 0; i--) { end.lastIndex = 0; if (end.test(all[i])) { lastEndLine = i; break; } }
  let terminated = false;
  return all.map((line, idx) => {
    let out = '';
    let pos = 0;
    if (inBlock) {
      // 前の行から続くブロック。END が無く、本文らしくない行ならここで終わり（通常の行として BEGIN を探す）
      end.lastIndex = 0;
      if (!end.test(line)) {
        if (terminated) return '';
        const k = pemContinues(line, seenBody);
        if (k) { if (k === 'body') seenBody = true; return ''; }
        inBlock = false;
      }
    }
    for (;;) {
      if (inBlock) {
        end.lastIndex = pos;
        const e = end.exec(line);
        if (!e) return out;
        pos = e.index + e[0].length;
        inBlock = false;
      } else {
        begin.lastIndex = pos;
        const b = begin.exec(line);
        if (!b) return out + line.slice(pos);
        out += line.slice(pos, b.index) + '«REDACTED:PRIVATE_KEY»';
        pos = b.index + b[0].length;
        inBlock = true;
        seenBody = false;
        terminated = idx < lastEndLine;
      }
    }
  }).join('\n');
}
