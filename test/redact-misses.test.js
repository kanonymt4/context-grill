import test from 'node:test';
import assert from 'node:assert/strict';

import { redactText } from '../src/util/redact.js';

// 伏せるべきなのに素通りしていた秘密の回帰テスト。値は実在しないダミー（分割結合）。

const V = 'Zq7' + 'mN2pL9xK';
const SIG = 'abcDEF123' + 'ghiJKL456%3D';

function assertRedacted(line, secret = V) {
  const r = redactText(line);
  assert.ok(!r.text.includes(secret), `値が残っている: ${JSON.stringify(line)} -> ${JSON.stringify(r.text)}`);
  assert.ok(r.text.includes('«REDACTED:'), line);
  assert.ok(r.count >= 1, line);
  return r;
}

function assertKept(line) {
  const r = redactText(line);
  assert.equal(r.text, line);
  assert.equal(r.count, 0, line);
}

test('redact: SECRET_KEY 系の代入を伏せる', () => {
  for (const key of ['SECRET_KEY', 'DJANGO_SECRET_KEY', 'SECRET_KEY_BASE', 'SECRETKEY', 'secret-key']) {
    assertRedacted(`${key}=${V}`);
  }
});

test('redact: PASS で終わるキーの代入を伏せる（直前が行頭か _ . -）', () => {
  for (const line of [`DB_PASS=${V}`, `  db_pass: ${V}`, `PASS=${V}`, `export PASS=${V}`, `- smtp.pass: ${V}`, `mail-pass: ${V}`]) {
    assertRedacted(line);
  }
});

test('redact: _PWD などで終わるキーの代入を伏せる（直前が _ . -）', () => {
  // コロン形は行の途中の規則に当たらないので、ENV_ASSIGNMENT の PWD だけを検査できる
  for (const line of [`MYSQL_PWD=${V}`, `mysql_pwd: ${V}`, `db.pwd=${V}`]) assertRedacted(line);
});

test('redact: PASS / PWD を含むだけのキーと作業ディレクトリは伏せない', () => {
  for (const line of [
    'BYPASS_CACHE=yes_please',
    'COMPASS_URL=https://compass.invalid/x',
    'PASSPORT_ID=A1234567',
    'BYPASS=yes_please',
    'COMPASS: northwest',
    'PWD=/home/u/p',
    'export PWD=/home/u/p',
    '    PWD=/home/u/p',
    'OLDPWD=/home/u/p',
    'env PWD=/home/u/p make',
  ]) assertKept(line);
});

test('redact: config["SECRET_KEY"] = "…" の形を伏せる', () => {
  for (const line of [
    `app.config["SECRET_KEY"] = "${V}"`,
    `settings['password'] = '${V}'`,
    `cfg["api_key"]="${V}"`,
  ]) assertRedacted(line);
});

test('redact: 行の途中の password= / pwd= を伏せる', () => {
  for (const line of [
    `psql "host=h password=${V}"`,
    `psql "password=${V}" -c x`,
    `Server=h;User Id=sa;Password=${V};`,
    `Driver=x;Uid=sa;Pwd=${V};`,
    `conn = "host=h  password=${V} port=5432"`,
    `dsn: host=h password=${V}`,
    `mysql -u root --password=${V} mydb`,
    `docker run -e DB_PASSWORD=${V} img`,
    `url = "jdbc:postgresql://h/db?user=app&password=${V}"`,
    `mount -o username=a,password=${V} //h/s /m`,
    `MYSQL_PWD=${V} mysqldump -u root db`,
  ]) assertRedacted(line);
});

test('redact: 行の途中の規則はコードやクエリ文字列を伏せない', () => {
  for (const line of [
    'https://h.invalid/?password=x&y=1',
    'https://h.invalid/?a=1&password=abcdef&y=1',
    'const password = userInput;',
    'const password=getPassword();',
    'if (form password==expected) {',
    'items.map(x, password=>value);',
    'connect(host, password=secret_var)',
    'connect(host, password=secret_var, port=1)',
    'psql "host=h password=$PGPASSWORD"',
    'psql "host=h password=${PGPASSWORD}"',
    'dsn = f"host=h password={password}"',
    'SELECT * FROM users WHERE password=:password',
    'connect --x password=password now',
    'run --password=password now',
    'run; pwd=pwd now',
    'if (ok) this.password=value;',
    '- 接続の `password=…`、`--password=…`、`DB_PASSWORD=…` を対象にする',
  ]) assertKept(line);
});

test('redact: 別の規則が付けた印を、行の途中の規則が付け直さない', () => {
  const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
  const r = redactText(`psql "host=h password=${token}"`);
  assert.equal(r.text, 'psql "host=h password=«REDACTED:GITHUB_TOKEN»"');
  assert.equal(r.count, 1);
});

test('redact: curl の -u / --user のパスワードを伏せる', () => {
  for (const line of [
    `curl -u admin:${V} https://h.invalid`,
    `curl -u "admin:${V}" https://h.invalid`,
    `curl --user admin:${V} https://h.invalid`,
    `curl --user=admin:${V} https://h.invalid`,
  ]) {
    const r = assertRedacted(line);
    assert.ok(r.text.includes('admin:'), 'ユーザー名は残す');
    assert.ok(r.text.includes('https://h.invalid'), line);
  }
});

test('redact: -u の数値・変数・URL・ユーザー名なしは伏せない', () => {
  for (const line of [
    'docker run -u 1000:1000 img',
    'docker run -u ${UID}:${GID} img',
    'curl -u "$API_USER:$API_PASS" https://h.invalid',
    'git push -u origin main',
    'mysqldump -u root mydb',
    'tool -u http://localhost:3000',
    'date -u +%H:%M:%S',
    'date -u "+%Y-%m-%dT%H:%M:%SZ"',
    'docker-u admin:abcdefgh',
    'curl -u admin:<password> https://h.invalid',
  ]) assertKept(line);
});

test('redact: auth=("u", "p") のパスワードを伏せる', () => {
  for (const line of [
    `requests.get(u, auth=("admin","${V}"))`,
    `requests.post(u, auth = ('admin', '${V}'), timeout=5)`,
  ]) {
    const r = assertRedacted(line);
    assert.ok(r.text.includes('admin'), 'ユーザー名は残す');
  }
  assertKept('requests.get(u, auth=("admin", password))');
  assertKept('requests.get(u, auth=("admin", "<password>"))');
});

test('redact: Azure SAS の sig= を伏せる', () => {
  const r = assertRedacted(`https://a.blob.core.windows.net/c/b?sv=2020&sig=${SIG}&se=1`, SIG);
  assert.ok(r.text.includes('sv=2020&sig=') && r.text.endsWith('&se=1'));
  assertRedacted(`https://a.invalid/c?sig=${SIG}`, SIG);
  assertKept('https://h.invalid/?sig=short');
  assertKept(`https://h.invalid/?design=${'a'.repeat(20)}`);
});

test('redact: 追加した規則が長い 1 行で二乗時間にならない', () => {
  const N = 200_000;
  const rep = (s) => s.repeat(Math.ceil(N / s.length));
  const cases = [
    rep('password=') + '&',
    'a ' + rep('password=') + '&',
    rep('a password=abcd&'),
    rep(';pwd=abcd('),
    'a' + ' '.repeat(N) + 'password=',
    rep('PASS'),
    rep('_PWD'),
    rep('_PASS') + '=',
    rep('SECRET_KEY_'),
    rep('--password=') + '&',
    rep('_password=abcd&'),
    rep('-u +'),
    rep('-u='),
    rep(' -u a'),
    '-u ' + 'a'.repeat(N),
    rep('--user '),
    rep('auth=("'),
    rep('auth=("a","'),
    'auth=(' + ' '.repeat(N),
    rep('?sig='),
    '?sig=' + 'a'.repeat(N),
    rep('secret"]'),
    'secret"]' + ' '.repeat(N),
  ];
  for (const s of cases) {
    const t0 = performance.now();
    redactText(s);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `${s.slice(0, 20)}: ${Math.round(ms)}ms`);
  }
});
