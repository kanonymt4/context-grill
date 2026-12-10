import { test } from 'node:test';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import * as redact from '../src/util/redact.js';

// END の無い BEGIN の扱い。「本文に見える行が続く範囲だけ」を伏せ、普通のコードや散文は残す。
// 鍵は実行時に生成する（リポジトリに鍵の文字列を書かない）。

const pemBlocks = (t) => redact.redactPemBlocks(t);
const pemText = (t) => redact.redactText(t).text;
const composed = (t) => redact.redactText(redact.redactPemBlocks(t)).text;
// 鍵の見出しは分割結合で組み立てる（秘密情報スキャナの誤検知を避ける）
const BEGIN = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
const END = '-----END RSA ' + 'PRIVATE KEY-----';
const SENTINEL = 'const nextStep = runAfterKey(arg, 2);';

// ---- 伏せてはいけないもの -------------------------------------------------

test('END の無い BEGIN: 文字列リテラルの後ろのコードは残る', () => {
  const code = [
    `const H = "${BEGIN}";`,
    'const x = 1;',
    'function f(a) {',
    '  return a + x;',
    '}',
    'export default f;',
  ];
  const keep = code.slice(1).join('\n');
  for (const fn of [pemBlocks, pemText, composed]) {
    const out = fn(code.join('\n'));
    assert.equal(out.split('\n').length, code.length, fn.name);
    assert.ok(out.endsWith(keep), `${fn.name}: 後ろのコードが残らない\n${out}`);
    assert.ok(!out.includes(BEGIN), fn.name);
  }
});

test('END の無い BEGIN: Markdown で BEGIN を説明した行の後の節が残る', () => {
  const md = [
    '# 鍵の貼り方',
    `PEM は ${BEGIN} で始まります。`,
    '',
    '## 次の節',
    'ここは別の説明です。',
    '- 箇条書き 1',
    '- 箇条書き 2',
  ];
  for (const fn of [pemBlocks, pemText, composed]) {
    const out = fn(md.join('\n'));
    assert.equal(out.split('\n').length, md.length, fn.name);
    assert.ok(out.includes('## 次の節') && out.includes('ここは別の説明です。') && out.includes('- 箇条書き 2'), `${fn.name}\n${out}`);
    assert.ok(!out.includes(BEGIN), fn.name);
  }
});

test('END の無い BEGIN: 日本語の行が続く文書は伏せない（日本語の行を空行扱いにしない）', () => {
  const doc = [`鍵は ${BEGIN} から始まる`, '日本語の行が続きます', 'もう一行あります', '三行目です'];
  for (const fn of [pemBlocks, pemText, composed]) {
    const out = fn(doc.join('\n'));
    assert.ok(out.includes('日本語の行が続きます') && out.includes('もう一行あります') && out.includes('三行目です'), `${fn.name}\n${out}`);
  }
});

// ---- 伏せるべきもの（漏れ 0） ---------------------------------------------

function wrapTo(s, w) { const o = []; for (let i = 0; i < s.length; i += w) o.push(s.slice(i, i + w)); return o; }

function opensshKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const seed = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const str = (x) => { const b = Buffer.from(x); return Buffer.concat([u32(b.length), b]); };
  const check = crypto.randomBytes(4);
  let priv = Buffer.concat([check, check, str('ssh-ed25519'), str(pub), str(Buffer.concat([seed, pub])), str('test-key')]);
  for (let i = 1; priv.length % 8 !== 0; i++) priv = Buffer.concat([priv, Buffer.from([i])]);
  const blob = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), u32(1), str(Buffer.concat([str('ssh-ed25519'), str(pub)])), str(priv)]);
  return ['-----BEGIN OPENSSH ' + 'PRIVATE KEY-----', ...wrapTo(blob.toString('base64'), 70), '-----END OPENSSH ' + 'PRIVATE KEY-----'].join('\n');
}

/** PEM 文字列を { begin, pre（ヘッダ・空行）, body, end } に分ける */
function splitPem(pem) {
  const lines = pem.trim().split('\n');
  const mid = lines.slice(1, -1);
  let i = 0;
  while (i < mid.length && (mid[i] === '' || /^[A-Za-z-]+:/.test(mid[i]))) i++;
  return { begin: lines[0], pre: mid.slice(0, i), body: mid.slice(i), end: lines[lines.length - 1] };
}

function makeKeys() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const enc8 = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'pw' });
  const enc1 = privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-128-cbc', passphrase: 'pw' });
  // 前提: ヘッダ付きの暗号化 pkcs1 であること（含まれなければ空のテストになる）
  assert.ok(enc1.includes('Proc-Type'), 'pkcs1 + cipher の PEM に Proc-Type が含まれない');
  return { rsaPkcs8: splitPem(pkcs8), encPkcs8: splitPem(enc8), encPkcs1: splitPem(enc1), ed25519Openssh: splitPem(opensshKey()) };
}

// 貼り方。raw（BEGIN・ヘッダ・本文・END の各行）を文書の行にする。
const mapLines = (raw, f) => raw.map((l, i) => f(l, i, i === raw.length - 1));
const STYLES = {
  plain: (raw) => ({ lines: raw }),
  indented: (raw) => ({ lines: mapLines(raw, (l) => `    ${l}`) }),
  tabbed: (raw) => ({ lines: mapLines(raw, (l) => `\t${l}`) }),
  js: (raw) => ({ lines: mapLines(raw, (l, i, last) => `${i === 0 ? 'const k = ' : '    '}"${l}\\n"${last ? ';' : ' +'}`) }),
  java: (raw) => ({ lines: mapLines(raw, (l, i, last) => (i === 0 ? `String k = "${l}\\n"` : `    + "${l}\\n"${last ? ';' : ''}`)) }),
  python: (raw) => ({ lines: mapLines(raw, (l, i, last) => `${i === 0 ? 'k = (' : '     '}"${l}\\n"${last ? ')' : ''}`) }),
  c: (raw) => ({ lines: mapLines(raw, (l, i, last) => `${i === 0 ? '#define K ' : '  '}"${l}\\n"${last ? '' : ' \\'}`) }),
  yaml: (raw) => ({ lines: ['key: |', ...raw.map((l) => `  ${l}`)] }),
  quoted: (raw) => ({ lines: mapLines(raw, (l) => `"${l}"`) }),
  singleQuoted: (raw) => ({ lines: mapLines(raw, (l) => `'${l}',`) }),
  hash: (raw) => ({ lines: mapLines(raw, (l) => `# ${l}`) }),
  slash: (raw) => ({ lines: mapLines(raw, (l) => `// ${l}`) }),
  star: (raw) => ({ lines: ['/*', ...raw.map((l) => ` * ${l}`), ' */'] }),
  dashes: (raw) => ({ lines: mapLines(raw, (l) => `-- ${l}`) }),
  semicolon: (raw) => ({ lines: mapLines(raw, (l) => `; ${l}`) }),
  bang: (raw) => ({ lines: mapLines(raw, (l) => `! ${l}`) }),
  numbered: (raw) => ({ lines: mapLines(raw, (l, i) => `${String(i + 1).padStart(3)}  ${l}`) }),
  crlf: (raw) => ({ lines: raw.map((l) => `${l}\r`) }),
  json: (raw, withEnd) => {
    const inner = raw.join('\\n');
    return { lines: [withEnd ? `{"key": "${inner}\\n", "id": 1}` : `{"key": "${inner}\\n`] };
  },
  wrap40: (_raw, withEnd, p) => ({ lines: [p.begin, ...p.pre, ...wrapTo(p.body.join(''), 40), ...(withEnd ? [p.end] : [])], body: wrapTo(p.body.join(''), 40) }),
  wrap76: (_raw, withEnd, p) => ({ lines: [p.begin, ...p.pre, ...wrapTo(p.body.join(''), 76), ...(withEnd ? [p.end] : [])], body: wrapTo(p.body.join(''), 76) }),
  blankMid: (_raw, withEnd, p) => {
    const body = [];
    p.body.forEach((l, i) => { body.push(l); if (i % 3 === 2) body.push(''); });
    return { lines: [p.begin, ...p.pre, ...body, ...(withEnd ? [p.end] : [])] };
  },
};

// 漏れの照合用の正規化。出力と本文の各行の両方にかける（接頭辞・引用符・\n・空白・印を除く）
const norm = (s) => s.replace(/«REDACTED:PRIVATE_KEY»/g, '').replace(/\\[nrt]/g, '').replace(/[^A-Za-z0-9+/]/g, '');

test('END の無い BEGIN・ありの BEGIN: 鍵 4 種 × 貼り方 22 通り × END あり/なしで、本文が 1 行も漏れない', () => {
  const keys = makeKeys();
  assert.equal(Object.keys(STYLES).length, 22);
  const leaks = [];
  let cases = 0;
  for (const [kname, p] of Object.entries(keys)) {
    for (const [sname, style] of Object.entries(STYLES)) {
      for (const withEnd of [true, false]) {
        const raw = [p.begin, ...p.pre, ...p.body, ...(withEnd ? [p.end] : [])];
        const built = style(raw, withEnd, p);
        const doc = [...built.lines, SENTINEL + (sname === 'crlf' ? '\r' : '')].join('\n');
        const body = (built.body ?? p.body).map(norm).filter((b) => b.length >= 4);
        assert.ok(body.length > 0);
        cases++;
        for (const fn of [pemBlocks, pemText, composed]) {
          const out = fn(doc);
          assert.equal(out.split('\n').length, doc.split('\n').length, `${kname}/${sname}/${withEnd}/${fn.name}: 行数が変わった`);
          const outNorm = out.split('\n').map(norm);
          for (const b of body) {
            if (outNorm.some((o) => o.includes(b))) leaks.push(`${kname}/${sname}/end=${withEnd}/${fn.name}: ${b.slice(0, 12)}…`);
          }
          // 後ろの普通のコードは残る（END の無い場合に伏せる範囲が止まること）
          assert.ok(out.includes(SENTINEL), `${kname}/${sname}/end=${withEnd}/${fn.name}: 後ろのコードが消えた`);
        }
      }
    }
  }
  assert.equal(cases, 4 * 22 * 2);
  assert.deepEqual(leaks, []);
});

test('行番号付き × 本文の途中の空行（行番号だけの行）でも本文が漏れない', () => {
  const leaks = [];
  for (const [kname, p] of Object.entries(makeKeys())) {
    for (const withEnd of [true, false]) {
      const { lines } = STYLES.blankMid(null, withEnd, p);
      const doc = [...lines.map((l, i) => `${String(i + 1).padStart(3)}  ${l}`), SENTINEL].join('\n');
      assert.ok(lines.includes(''), '前提: 本文の途中に空行がある');
      const body = p.body.map(norm).filter((b) => b.length >= 4);
      for (const fn of [pemBlocks, pemText, composed]) {
        const outNorm = fn(doc).split('\n').map(norm);
        for (const b of body) if (outNorm.some((o) => o.includes(b))) leaks.push(`${kname}/end=${withEnd}/${fn.name}: ${b.slice(0, 12)}…`);
      }
    }
  }
  assert.deepEqual(leaks, []);
});

// ---- 本文を 4 字ずつ空白で区切った貼り方 -----------------------------------

function spaced4(p, withEnd) {
  const body = p.body.map((l) => wrapTo(l, 4).join(' '));
  return { lines: [p.begin, ...p.pre, ...body, ...(withEnd ? [p.end] : [])], body: p.body };
}

function leaksOf(doc, bodyLines) {
  const body = bodyLines.map(norm).filter((b) => b.length >= 4);
  // 空白で区切られているので、出力側は空白を除いた上で 12 字の断片で数える
  const frag = [];
  for (const b of body) for (let i = 0; i + 12 <= b.length; i += 12) frag.push(b.slice(i, i + 12));
  const res = {};
  for (const fn of [pemBlocks, pemText, composed]) {
    const out = fn(doc).split('\n').map(norm).join('\n');
    res[fn.name] = frag.filter((f) => out.includes(f)).length;
  }
  return { frag: frag.length, res };
}

test('空白 4 字区切りの鍵: END があれば BEGIN〜END を全部伏せる（漏れ 0）', () => {
  for (const [kname, p] of Object.entries(makeKeys())) {
    const { lines, body } = spaced4(p, true);
    const doc = [...lines, SENTINEL].join('\n');
    const { frag, res } = leaksOf(doc, body);
    assert.ok(frag > 0);
    assert.deepEqual(res, { pemBlocks: 0, pemText: 0, composed: 0 }, kname);
    for (const fn of [pemBlocks, pemText, composed]) assert.ok(fn(doc).includes(SENTINEL), `${kname}/${fn.name}`);
  }
});

test('既知の限界: END が無く、本文を空白で区切って貼った鍵は伏せきれない（固定）', () => {
  const p = makeKeys().rsaPkcs8;
  const { lines, body } = spaced4(p, false);
  const { res } = leaksOf(lines.join('\n'), body);
  // 本文らしく見えない行（トークンが複数）で止まるため、漏れる。直したら README §10.3 の注記とこのテストを更新する
  assert.ok(res.pemBlocks > 0 && res.pemText > 0, JSON.stringify(res));
});

test('END のあるブロックの途中に普通のコード行があっても、END まで全部伏せる', () => {
  const doc = [BEGIN, 'AAAA'.repeat(10), 'const inner = 1;', 'plain prose line here', 'BBBB'.repeat(10), END, SENTINEL].join('\n');
  for (const fn of [pemBlocks, pemText, composed]) {
    const out = fn(doc);
    assert.ok(!out.includes('const inner') && !out.includes('plain prose') && !out.includes('BBBBBBBB'), fn.name);
    assert.ok(out.includes(SENTINEL), fn.name);
    assert.equal(out.split('\n').length, 7);
  }
});

// ---- 性能 -----------------------------------------------------------------

for (const withEnd of [false, true]) {
  test(`性能: BEGIN の行が 2 万行並ぶ文書（END ${withEnd ? '1 つ' : 'なし'}）が 200ms 以内`, () => {
    const lines = Array.from({ length: 20_000 }, () => BEGIN);
    if (withEnd) lines.push(END);
    const doc = lines.join('\n');
    for (const fn of [pemBlocks, pemText]) {
      const t0 = performance.now();
      fn(doc);
      const ms = performance.now() - t0;
      assert.ok(ms < 200, `${fn.name} に ${Math.round(ms)}ms かかった`);
    }
  });
}

const PERF_LINES = {
  空白: ' '.repeat(200_000),
  カンマと空白: ', '.repeat(100_000),
  '31 字の連なりと空白': `${'a'.repeat(31)} `.repeat(6250),
  '\\n の繰り返し': '\\n'.repeat(100_000),
};
for (const [name, line] of Object.entries(PERF_LINES)) {
  test(`性能: 開いたブロックの中の 20 万字の行（${name}）が 200ms 以内`, () => {
    const doc = ['x = 1', BEGIN, line, 'after = 2'].join('\n');
    for (const fn of [pemBlocks, pemText]) {
      const t0 = performance.now();
      fn(doc);
      const ms = performance.now() - t0;
      assert.ok(ms < 200, `${fn.name} に ${Math.round(ms)}ms かかった`);
    }
  });
}

// ---- 行数と 2 関数の一致 --------------------------------------------------

function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }

test('乱数入力: 行数が保たれ、redactPemBlocks と redactText が同じ行を伏せる', () => {
  const rand = rng(12345);
  const b64 = () => Array.from({ length: 8 + Math.floor(rand() * 60) }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'[Math.floor(rand() * 64)]).join('');
  const pool = [
    () => BEGIN, () => END, () => b64(), () => b64(), () => b64(), () => '', () => '   ',
    () => 'const a = 1;', () => 'function g(x) { return x; }', () => '日本語の説明です', () => '## 見出し',
    () => `k = "${BEGIN}\\n" +`, () => `  "${b64()}\\n" +`, () => 'Proc-Type: 4,ENCRYPTED', () => '}', () => `${Math.floor(rand() * 90)}  ${b64()}`,
  ];
  let masked = 0;
  for (let n = 0; n < 300; n++) {
    const lines = Array.from({ length: 5 + Math.floor(rand() * 25) }, () => pool[Math.floor(rand() * pool.length)]());
    const doc = lines.join('\n');
    const a = pemBlocks(doc).split('\n');
    const b = pemText(doc).split('\n');
    assert.equal(a.length, lines.length);
    assert.equal(b.length, lines.length);
    lines.forEach((l, i) => {
      // 空行と END 行は 2 関数で表現が違う（印か空か、END を残すか）ので比べない
      if (l.trim() === '' || l.includes('-----END ')) return;
      const x = a[i] !== l;
      const y = b[i] !== l;
      if (x) masked++;
      assert.equal(x, y, `行 ${i + 1} で 2 関数の判定が食い違う: ${JSON.stringify(l)}\n${doc}`);
    });
  }
  assert.ok(masked > 100, `伏せた行が少なすぎて検査が空に近い: ${masked}`);
});
