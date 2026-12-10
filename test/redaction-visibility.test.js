import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../src/config.js';
import { syncSources, buildIndex } from '../src/index/ingest.js';
import { runTask } from '../src/llm/pipeline.js';

// 墨消し件数が利用者に見えること（dry-run の meta.json / bundle.md、MCP の evidence_pack）。
// 0 件のときは既存の出力を変えない。

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINE_RE = /^墨消し: (\d+) 箇所（種別: ([^）]*)）$/m;

async function makeProject(withSecret) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'context-grill-redvis-'));
  await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
  const lines = ['// 返金処理の設定', 'const RETRY = 3;'];
  // 実行時に組み立てる（秘密値風の文字列をそのまま書かない）
  if (withSecret) lines.push('DB_' + 'PASSWORD=' + 'Xk9mQ2pZ7wLrT4');
  lines.push('function refundPayment(id) { return id; }', '');
  await fsp.writeFile(path.join(dir, 'src', 'payment.js'), lines.join('\n'));
  const configPath = path.join(dir, 'context-grill.config.json');
  await fsp.writeFile(configPath, JSON.stringify({
    project: 'redvis',
    sources: [{ id: 'repo', type: 'local', path: dir, include: ['src/**'] }],
    llm: { provider: 'dry', model: 'dry' },
    retrieval: { embedding: { provider: 'none' } },
  }));
  const config = await loadConfig(configPath);
  await syncSources(config, {});
  await buildIndex(config, { embed: false });
  return { dir, configPath, config };
}

test('dry-run: 墨消しがあると meta.json に件数と種別が載り、bundle.md に 1 行出る', async () => {
  const { config } = await makeProject(true);
  const run = await runTask(config, { taskId: 'spec', instruction: 'refundPayment の設定を整理して', effort: 'low', dryRun: true });
  assert.ok(run.pack.redactedCount > 0, '前提: fixture で墨消しが起きる');
  const meta = JSON.parse(await fsp.readFile(path.join(run.runDir, 'meta.json'), 'utf8'));
  assert.equal(meta.redacted?.count, run.pack.redactedCount, 'meta.json の redacted.count');
  assert.deepEqual(meta.redacted?.kinds, run.pack.redactedKinds, 'meta.json の redacted.kinds');
  const bundle = await fsp.readFile(path.join(run.runDir, 'bundle.md'), 'utf8');
  const m = LINE_RE.exec(bundle);
  assert.ok(m, `bundle.md に墨消しの行があること:\n${bundle.slice(0, 300)}`);
  assert.equal(Number(m[1]), run.pack.redactedCount);
  assert.equal(m[2], run.pack.redactedKinds.join(', '));
});

test('dry-run: 墨消しが 0 件なら bundle.md に行を足さない', async () => {
  const { config } = await makeProject(false);
  const run = await runTask(config, { taskId: 'spec', instruction: 'refundPayment を整理して', effort: 'low', dryRun: true });
  assert.ok(run.pack.items.length > 0, '前提: 証拠がある');
  assert.equal(run.pack.redactedCount || 0, 0, '前提: 墨消しは起きない');
  const bundle = await fsp.readFile(path.join(run.runDir, 'bundle.md'), 'utf8');
  assert.ok(!/墨消し:/.test(bundle), '0 件のとき行が出ない');
  const meta = JSON.parse(await fsp.readFile(path.join(run.runDir, 'meta.json'), 'utf8'));
  assert.deepEqual(meta.redacted, { count: 0, kinds: [] });
});

/** MCP サーバーを子プロセスで起動し、1 件の tools/call の応答を返す */
function mcpCall(configPath, name, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'context-grill.js'), 'mcp', '-c', configPath], { stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(configPath) });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('タイムアウト: ' + out + err)); }, 20000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { err += c; });
    child.stdout.on('data', (c) => {
      out += c;
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) { clearTimeout(timer); child.kill('SIGKILL'); resolve(msg); return; }
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
}

for (const withSecret of [true, false]) {
  test(`MCP evidence_pack: redacted が常に付く（秘密値 ${withSecret ? 'あり' : 'なし'}）`, async () => {
    const { configPath } = await makeProject(withSecret);
    const res = await mcpCall(configPath, 'context_grill_evidence_pack', { instruction: 'refundPayment の設定', effort: 'low' });
    const body = JSON.parse(res.result.content[0].text);
    assert.ok(body.redacted, `redacted キーがあること: ${Object.keys(body)}`);
    assert.equal(typeof body.redacted.count, 'number');
    assert.ok(Array.isArray(body.redacted.kinds));
    if (withSecret) {
      assert.ok(body.redacted.count > 0);
      assert.ok(body.redacted.kinds.length > 0);
    } else {
      assert.deepEqual(body.redacted, { count: 0, kinds: [] });
    }
  });
}

test('report.md: 墨消しがあるときだけ 1 行が出る', async () => {
  const { renderMarkdown } = await import('../src/report/render.js');
  const mk = (redacted) => renderMarkdown({
    task: { id: 'spec', label: '仕様' }, instruction: 'x', result: { summary: 's' },
    pack: { items: [], tokens: 0, droppedCount: 0 },
    verification: { stats: { citedEvidence: 0, quotesChecked: 0, quotesFailed: 0, itemsAccepted: 0, itemsRejected: 0 } },
    meta: { startedAt: 't', project: 'p', effort: 'low', provider: 'a', model: 'm', promptHash: 'h', indexKey: 'k', indexChunks: 1, queries: [], usage: { input: 0, cacheRead: 0, output: 0 }, repairs: 0, redacted },
  });
  assert.match(mk({ count: 2, kinds: ['ENV_ASSIGNMENT', 'AWS_KEY'] }), /^墨消し: 2 箇所（種別: ENV_ASSIGNMENT, AWS_KEY）$/m);
  assert.ok(!/墨消し:/.test(mk({ count: 0, kinds: [] })));
  assert.ok(!/墨消し:/.test(mk(undefined)));
});
