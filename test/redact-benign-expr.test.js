import test from 'node:test';
import assert from 'node:assert/strict';

import { redactText } from '../src/util/redact.js';

// ふつうのコードの式（メンバー参照・関数呼び出し・シェル変数）と UI の文言を秘密と誤検知しないことと、
// その緩和で本物の秘密を通さないことの回帰テスト。

const V = 'Xk9mQ2pZ7';

function assertKept(line) {
  const r = redactText(line);
  assert.equal(r.text, line);
  assert.equal(r.count, 0, line);
}

function assertRedacted(line) {
  const r = redactText(line);
  assert.ok(r.text.includes('«REDACTED:'), `伏せられていない: ${JSON.stringify(line)}`);
  assert.ok(r.count >= 1, line);
}

test('redact: メンバー参照は伏せない', () => {
  for (const line of [
    'nextPageToken = res?.nextPageToken;',
    '  secret: config.jwtSecret,',
    'password = settings.DB_PASSWORD',
    'password = var.db_password',
    'password = random_password.db.result',
    'psql "host=h password=config.dbPassword"',
  ]) assertKept(line);
});

test('redact: 関数呼び出しは伏せない', () => {
  for (const line of [
    'token=getToken();',
    'password = uuid()',
    'password = getpass.getpass()',
    'password = db.decryptValue("db_password")',
    'password = uuid.uuid4()',
    'password = getSecret(userId)',
    'secret = decrypt_value(encrypted_value)',
    'token = response.json()["access_token"]',
    'secret = crypto.randomBytes(32)',
    'token: store.getState().auth.token,',
  ]) assertKept(line);
});

test('redact: 引用符の中の "$VAR" と散文・日本語の文は伏せない', () => {
  for (const line of [
    '"forgotPassword": "Forgot your password?",',
    'mysql -u root --password="$MYSQL_PWD"',
    '--password="$MYSQL_PWD"',
    'PASSWORD="$MYSQL_PWD"',
    'export PASSWORD=$MYSQL_PWD',
    '"password": "パスワードを入力してください"',
    '"apiKey": "APIキーを入力してください"',
    'token: "Enter your API token:"',
    'password: "Re-enter the password to continue."',
    'password = "Enter your password."',
  ]) assertKept(line);
});

test('redact(対照): 引用符の中のパスフレーズは伏せる（大文字始まりやひらがなだけでは散文とみなさない）', () => {
  for (const phrase of [
    'Correct Horse Battery password',
    'I love my secret garden',
    'My dog has a secret name',
    'Summer is the token season',
    'My secret password is here',
    'ひみつのあいことば',
    'わたしのねこはたまです',
  ]) {
    for (const q of ['"', "'", '`']) {
      for (const head of ['password = ', 'secret = ', 'DB_PASSWORD=']) assertRedacted(`${head}${q}${phrase}${q}`);
    }
  }
});

test('redact: 単独の識別子は秘密と区別できないので伏せる（既知の誤検知）', () => {
  assertRedacted('password: hashedPassword,');
});

test('redact(対照): 緩和しても本物の秘密の形は伏せる', () => {
  for (const line of [
    `password = "${V}"`,
    `password: ${V}`,
    'secret: abc123def456',
    'token=' + 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2',
    'password = "my password is secret"',
    'password = Summer(2024)',
    'password = welcome(1)',
    'password = Pass(word)',
    'password = Abc(123)xyz',
    'password = $ecret123',
    'password = $Ecret123',
    'password = $SUMMER2024',
    "password = '$MYSQL_PWD'",
    "--password='$MYSQL_PWD'",
    'password = my.secret.value1',
    'password = my.monkey',
    'password = my.compass',
    'password = db.Password1',
    'password = my_password.db.Xk9mQ2',
    'password = Summer()',
    'password = sunShine(1)',
    'password = summerPass(word)',
    'password = summer.time(2024)',
    'password = pass()123456',
    'password = abc().Xk9mQ2',
    `password = getSecret("${V}")`,
    'password = config.get("abc123def456")',
    'password = config.get(secret,"abc123def456")',
    'password = response.json()["abc123def456"]',
    'password = "P@ss1!本番用"',
    'password = "パスワードabc123"',
    'password = "correct horse battery staple"',
    'password = "Xk9 the password now"',
    'password: "config.password"',
    'password: "getToken()"',
    'password = getToken(',
    'password = Summer.Summer()',
    'password = summer.summer(summer)',
    'password = summer().summer',
    'password = "Summer 2024 password!"',
    'password = "パスワードABC"',
    'password = "ABC（本番）"',
    'password = db.decryptValue("swordfish")',
    'password = config.getOrDefault("db_password","swordfish")',
    'password = response.json()["swordfish"]',
    'password = getSecret(xK9mQ2pZ7)',
    'password = myPass(myPass2024)',
    'password = summer_1(encrypted_value)',
    'password = summer1.getValue(userId)',
    'password = Xk9mQ2pZ7.abc()',
    'password = getToken().Xk9mQ2',
    'password = getToken().Xk9mQ2.token',
    'password = getToken().swordfish',
    'password = x.getValue(swordfish)',
    'password = a.json()[swordfish]',
    'password = pass()[123456]',
    'password = "Correct Horse Battery Staple"',
    'password = "Correct Horse Battery Staple."',
    'password = "秘密はP@ss1!です"',
  ]) assertRedacted(line);
});

test('redact: 式の判定が長い入力で二乗時間にならない', () => {
  const N = 200_000;
  const rep = (s) => s.repeat(Math.ceil(N / s.length));
  const cases = [
    'password = ' + rep('a.') + 'token',
    'password = ' + rep('a()') + '!',
    'password = ' + rep('a(') + ')',
    'password = a[' + rep('b') + ']',
    'password = ' + rep('A') + '.token',
    'password = $' + rep('A_'),
    'password = a.' + rep('b_') + 'token',
    'password = "' + rep('Ab ') + 'password?"',
    'password = "' + rep('あ1') + '"',
    'password = "' + rep('a') + ' password"',
    rep('password=a.token;'),
  ];
  for (const s of cases) {
    const t0 = performance.now();
    redactText(s);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `${s.slice(0, 40)}…: ${ms.toFixed(0)}ms`);
  }
});
