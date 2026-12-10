import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';

import { loadConfig } from '../src/config.js';

// 設定の秘密値スキャンが、実在する絶対パスの値（KEYCHAIN_DIR=/Users/x/... など）を
// 秘密と取り違えて全コマンドを止めないことを確かめる。
// 環境変数は process.env に直接入れ、終わったら戻す。一時ディレクトリに設定を置くので
// リポジトリ直下の .env は読まれない。外部通信は起こさない。

async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

async function loadWith(dir, cfg) {
  const file = path.join(dir, 'context-grill.config.json');
  await fsp.writeFile(file, JSON.stringify({ llm: { provider: 'dry', model: 'd' }, ...cfg }));
  return loadConfig(file);
}

async function tmp() {
  return fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'context-grill-secretpath-')));
}

test('実在する絶対パスの値は、パスの一部と部分一致しても拒否しない', async () => {
  const dir = await tmp();
  try {
    const sub = path.join(dir, 'sub');
    await fsp.mkdir(sub);
    await withEnv({ CG_TEST_KEYCHAIN_DIR: dir }, async () => {
      await loadWith(dir, { sources: [{ id: 'w', type: 'local', path: sub }] });
    });
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('実在しないパスの値は拒否する', async () => {
  const dir = await tmp();
  try {
    const ghost = path.join(dir, 'no-such-dir-xyz');
    await withEnv({ CG_TEST_KEYCHAIN_DIR: ghost }, async () => {
      await assert.rejects(
        () => loadWith(dir, { sources: [{ id: 'w', type: 'local', path: path.join(ghost, 'sub') }] }),
        /CG_TEST_KEYCHAIN_DIR/);
    });
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('パスでない 12 字以上の値は拒否する', async () => {
  const dir = await tmp();
  try {
    await withEnv({ CG_TEST_KEYCHAIN_VAL: 'abcdefghij1234567890' }, async () => {
      await assert.rejects(
        () => loadWith(dir, { sources: [{ id: 'w', type: 'local', path: '.', note: 'x-abcdefghij1234567890-y' }] }),
        /CG_TEST_KEYCHAIN_VAL/);
    });
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('tokenEnv が参照する変数は、値が実在するパスでも拒否する', async () => {
  const dir = await tmp();
  try {
    const sub = path.join(dir, 'sub');
    await fsp.mkdir(sub);
    await withEnv({ CG_TEST_PLAIN_NAME: dir }, async () => {
      await assert.rejects(
        () => loadWith(dir, { sources: [{ id: 'w', type: 'local', path: sub, auth: { tokenEnv: 'CG_TEST_PLAIN_NAME' } }] }),
        /CG_TEST_PLAIN_NAME/);
    });
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

