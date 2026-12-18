import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeDocsCache, readDocsCache, readState } from '../src/connectors/base.js';

// 同じソースを 2 つの sync が同時に書いても、片方の成果物をもう片方が壊さないことを検査する。
// 固定名の一時ファイルを共有すると、(1) 後から rename する側が ENOENT で落ちる、
// (2) 公開された docs.jsonl に両者の行が混ざる、という 2 つの壊れ方が起きる。
//
// state.json も同じ理由で壊れる。こちらは一時ファイルを経由せず既存ファイルを直接
// truncate 上書きしていたため、2 者の JSON が途中で混ざり readState() が null を返した。

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'context-grill-docs-cache-'));
}

/** tag で区別できるドキュメント列。size を変えると行長が変わり、混在が壊れた行として現れる */
function docsOf(tag, count, size) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      docId: `${tag}:doc${i}`, sourceId: tag, sourceType: 'local', path: `doc${i}.md`,
      title: `doc${i}.md`, kind: 'doc', lang: 'md', url: null, version: '1',
      hash: String(i), meta: {}, text: tag.repeat(size),
    });
  }
  return out;
}

/**
 * 1 回の write で収まらない大きさの state。
 * **小さい state（数百バイト）では壊れない**。writeFile が 1 回の write(2) で書き切るため。
 * 実測（Linux aarch64 / Node v22.24.0）: 同一プロセス 2 並行 × 25 回で、
 * `{who,count}` だけの state は 0 回、下の大きさでは 11 回 readState() が null になった。
 */
function stateOf(tag, n) {
  return { who: tag, count: n, files: Array.from({ length: n }, (_, i) => `${tag}-file-${i}.md`) };
}

test('state.json(並行): 公開された state.json が片方の完全な内容になる（混ざらない）', async () => {
  // 1 回では当たらないことがあるため繰り返す
  for (let attempt = 0; attempt < 12; attempt++) {
    const dir = await tmpDir();
    try {
      await Promise.allSettled([
        writeDocsCache(dir, docsOf('A', 24, 9000), stateOf('A', 400)),
        writeDocsCache(dir, docsOf('B', 24, 13000), stateOf('B', 40)),
      ]);

      const raw = await fsp.readFile(path.join(dir, 'state.json'), 'utf8');
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch (e) { assert.fail(`${attempt} 回目: state.json が JSON として読めない（${raw.length} 文字）: ${e.message}`); }
      // readState() は壊れていると黙って null を返すので、そちらでも検査する
      assert.notEqual(await readState(dir), null, `${attempt} 回目: readState() が null を返した`);
      // 片方の完全な内容であること（who と files の件数が食い違わない）
      assert.ok(parsed.who === 'A' || parsed.who === 'B', `${attempt} 回目: who が壊れている: ${parsed.who}`);
      assert.equal(parsed.files.length, parsed.count, `${attempt} 回目: 2 者の state が混ざっている`);
      assert.ok(parsed.files.every((f) => f.startsWith(parsed.who)), `${attempt} 回目: files に両者の要素が混ざっている`);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
});

test('state.json: 公開に失敗したとき一時ファイルを積み残さない', async () => {
  const dir = await tmpDir();
  try {
    // 公開先をディレクトリにして rename だけを失敗させる。
    // docs.jsonl の公開は成功させたいので、state.json 側だけを塞ぐ
    await fsp.mkdir(path.join(dir, 'state.json'));
    await fsp.writeFile(path.join(dir, 'state.json', 'blocker'), 'x');
    await assert.rejects(writeDocsCache(dir, docsOf('A', 4, 100), stateOf('A', 4)));
    const left = (await fsp.readdir(dir)).filter((n) => n !== 'docs.jsonl' && n !== 'state.json');
    assert.deepEqual(left, [], '失敗した state.json の一時ファイルが残っている');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('docs キャッシュ(並行): 同じ dir への 2 つの writeDocsCache が両方成功する', async () => {
  const dir = await tmpDir();
  try {
    const results = await Promise.allSettled([
      writeDocsCache(dir, docsOf('A', 24, 9000), { who: 'A', count: 24 }),
      writeDocsCache(dir, docsOf('B', 24, 13000), { who: 'B', count: 24 }),
    ]);
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.deepEqual(rejected.map((r) => r.reason?.message), [], '一時ファイルを奪われた側が落ちている');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('docs キャッシュ(並行): 公開された docs.jsonl が片方の完全な内容になる（行が混ざらない）', async () => {
  // 行長の違う 2 者を競わせると、混在は「壊れた行」として現れる。
  // 1 回では当たらないことがあるため繰り返す
  for (let attempt = 0; attempt < 12; attempt++) {
    const dir = await tmpDir();
    try {
      const a = docsOf('A', 300, 9000);
      const b = docsOf('B', 60, 40000);
      await Promise.allSettled([
        writeDocsCache(dir, a, { who: 'A', count: a.length }),
        writeDocsCache(dir, b, { who: 'B', count: b.length }),
      ]);

      const text = await fsp.readFile(path.join(dir, 'docs.jsonl'), 'utf8');
      const lines = text.split('\n').filter((l) => l.length > 0);
      const tags = new Set();
      for (const line of lines) {
        let parsed;
        try { parsed = JSON.parse(line); }
        catch (e) { assert.fail(`${attempt} 回目: docs.jsonl に JSON として読めない行がある（${line.length} 文字）: ${e.message}`); }
        tags.add(parsed.sourceId);
      }
      assert.deepEqual([...tags].length, 1, `${attempt} 回目: docs.jsonl に両方のソースの行が混ざっている: ${[...tags]}`);
      // 勝った側の全ドキュメントが揃っている（途中で切れていない）
      const expected = tags.has('A') ? a.length : b.length;
      assert.equal(lines.length, expected, `${attempt} 回目: 行数が勝った側の件数と一致しない`);

      // readDocsCache は壊れた行を黙って捨てるため、件数でも検査する
      assert.equal((await readDocsCache(dir)).length, expected);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
});

test('docs キャッシュ: 公開に失敗したとき一時ファイルを積み残さない', async () => {
  const dir = await tmpDir();
  try {
    // 一時ファイルは呼び出しごとに違う名前なので、失敗した分を消さないと溜まり続ける。
    // 公開先をディレクトリにして rename だけを失敗させ、後片付けを検査する
    await fsp.mkdir(path.join(dir, 'docs.jsonl'));
    await fsp.writeFile(path.join(dir, 'docs.jsonl', 'blocker'), 'x');
    await assert.rejects(writeDocsCache(dir, docsOf('A', 4, 100), { who: 'A' }));
    assert.deepEqual(await fsp.readdir(dir), ['docs.jsonl'], '失敗した一時ファイルが残っている');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('docs キャッシュ(並行): 一時ファイルを残さない', async () => {
  const dir = await tmpDir();
  try {
    await Promise.allSettled([
      writeDocsCache(dir, docsOf('A', 24, 9000), { who: 'A', count: 24 }),
      writeDocsCache(dir, docsOf('B', 60, 40000), { who: 'B', count: 60 }),
    ]);
    const left = (await fsp.readdir(dir)).filter((n) => n !== 'docs.jsonl' && n !== 'state.json');
    assert.deepEqual(left, [], '一時ファイルが残っている');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
