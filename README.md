# context-grill

[![test](https://github.com/kanonymt4/context-grill/actions/workflows/test.yml/badge.svg)](https://github.com/kanonymt4/context-grill/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20.10-brightgreen.svg)](https://nodejs.org/)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)


GitHub リポジトリと Atlassian（Confluence / Jira）の資料を「一次資料」として登録し、
**仕様の整理・バグ調査・セキュリティリスク評価・静的解析・新機能設計** を
**根拠（証拠 ID + 行番号 + パーマリンク）付き** で行う CLI / MCP サーバーです。

- **依存パッケージゼロ**（Node.js 20.10 以上と、任意で `git` だけ）。ディレクトリごとコピーすればどの PC・サーバー・CI でも動きます
- **推測禁止**：モデルの出力は機械的に検証され、証拠のない主張・存在しない証拠 ID・捏造した引用は自動で除去されます
- **モデル非依存の品質**：証拠の選定と検証は LLM を一切使わないため、モデル・実行回数が変わっても根拠と合否基準は同じ
- **トークン効率**：ハイブリッド RAG（BM25 + ベクトル）＋ 予算パッキング ＋ プロンプトキャッシュ ＋ 埋め込みキャッシュ

---

## 1. なぜ「同じ品質」になるのか

処理を 6 段階に分け、**LLM が関与するのは 5 段階目だけ**にしています。

| 段階 | 処理 | LLM | 決定性 |
| --- | --- | --- | --- |
| 1 | 資料の取得（GitHub / Confluence / Jira） | 不使用 | ハッシュとバージョンで管理 |
| 2 | チャンク分割（コードは行番号保持） | 不使用 | 完全に決定的 |
| 3 | クエリ計画（タスク別テンプレート＋日英用語辞書） | **不使用** | 同じ指示 → 常に同じクエリ |
| 4 | ハイブリッド検索 → スコア融合 → MMR → 予算パッキング | 不使用 | 同じ索引 → 常に同じ証拠パック |
| 5 | 証拠の解釈（構造化 JSON を強制） | **使用** | ここだけモデル依存 |
| 6 | 機械検証 → 修復ループ → 除去 | 不使用 | 合否基準は常に同じ |

段階 6 の検証内容：

- スキーマ違反（全体に加えて、項目（item）ごとにも検査します。違反コード `E_SCHEMA`）
- 存在しない証拠 ID の引用（`E99` など。`E_BAD_EVIDENCE`）。`contradictions` が存在しない ID を持てばその矛盾を除去し、
  `next_actions` は不正な ID だけを落とします
- **逐語引用の実在照合**（`quotes[].text` が証拠本文に literal に含まれるか。ハルシネーション検出の要。`E_QUOTE_MISMATCH`）。
  空の引用（`E_QUOTE_EMPTY`）と、その項目の `evidence` に無い証拠からの引用（`E_QUOTE_NOT_CITED`）も棄却します
- 証拠が付いていない主張（`E_NO_EVIDENCE`）
- 「おそらく」「一般的には」等の推測表現 × 高確度（`confidence` の大文字小文字は区別しません）の組み合わせ（`E_SPECULATION`）。
  確度が高くない項目や `summary` の推測表現は警告（`W_SPECULATION`）にとどまります

`E_` で始まる違反は棄却の対象、`W_` は警告です。このほかの違反コードは `E_NO_JSON`（JSON を取得できない）、`E_ITEM`（item がオブジェクトでない）、
`E_DUP_ID`（item の id の重複）、`E_QUOTE_SRC`（引用元の証拠 ID が存在しない）、`W_BAD_EVIDENCE`（`next_actions` の不正な証拠 ID）です。

違反した項目はプロンプトに違反理由を添えて再生成（既定 2 回まで）し、
それでも通らなければ本文から除去して「棄却された主張」欄に理由付きで記録します。
検証が最後まで通らなかったときは、`report.md` の冒頭に警告行（「機械検証は通過していません」）が出ます（終了コードは 0 のままです）。
つまり**弱いモデルを使っても、間違った断定がユーザーに届かない**設計です。

さらに、秘密情報・インジェクション・TLS 無効化・脆弱な暗号などの検出は
LLM を使わない静的ルールで行うため、**どのモデルでも必ず同じ指摘が出ます**（品質の下限）。

---

## 2. 他のツールとの違い

同じ領域のツールは大きく2種類あり、context-grill はその**交差点**にあります。

### A) GitHub / Atlassian に接続するツール

[Atlassian Rovo MCP Server](https://github.com/atlassian/atlassian-mcp-server)（公式）、
[sooperset/mcp-atlassian](https://github.com/sooperset/mcp-atlassian)、
[samwang0723/mcp-atlassian](https://github.com/samwang0723/mcp-atlassian)、
[athapong/aio-mcp](https://github.com/athapong/aio-mcp) など多数あります。

これらは API を叩いて内容を取得し、モデルに渡すところまでを担います。
**取得した内容をモデルが正しく使ったかは検証しません。** 認証や権限の扱いは公式のものが最も洗練されているため、
「Confluence の内容を AI から読みたい」だけであれば、公式の Rovo MCP を使うほうが合理的です。

### B) 引用検証・ハルシネーション検出を行うツール

`file:line` 形式の引用を強制して機械的に照合する Claude Code プラグインや、
索引・検索・検証を一体化したローカル RAG などがあります
（[GitHub の hallucination トピック](https://github.com/topics/hallucination)）。

考え方は近いものの、**GitHub や Confluence を一次資料として直接扱うものは見当たりません。**

### context-grill の位置づけ

次の3点が同時に成立している点が独自です。

| | 内容 |
| --- | --- |
| **一次資料の横断** | GitHub と Confluence / Jira を**同一の索引**に載せ、「設計書にはこう書いてあるが実装はこうなっている」という食い違いを、双方に逐語引用とパーマリンクを付けて示せます |
| **証拠の機械検証** | 逐語引用が実在するかを照合し、不合格の主張を**出力前に除去**します（A のツールは検証しない、B のツールは Atlassian に繋がらない） |
| **閉域での運用** | 依存パッケージゼロ、`--dry-run` で外部送信ゼロ。証拠パックだけを生成して、別の AI に渡す運用ができます |

### 向き・不向き

**向いている用途**

- 設計資料と実装の整合性を、後から検証できる形で確認したい
- レポートの根拠を第三者が追跡・再現できる必要がある（`indexKey` で索引が固定されます）
- 外部にコードを送れない環境で、証拠パックだけ作って別の場所で議論したい

**向いていない用途**

- Confluence のページを読む・書くだけ → 公式の Rovo MCP のほうが適切です
- 自由な発想での壁打ち → 「証拠にないことは書くな」という契約が提案を止めます
  （証拠パックを作って契約を外して使う方法は [commands.md](./commands.md) を参照）
- 図（draw.io / Gliffy 等）の内容を読ませたい → 本文テキストのみが対象です

---

## 3. セットアップ

```bash
# Node.js 20.10 以上があれば OK（npm install は不要 — 依存パッケージがありません）
node --version

# 任意の場所に配置してパスを通す（またはそのまま node bin/context-grill.js で実行）
npm link          # 省略可
context-grill doctor   # 環境チェック
```

プロジェクトのルートで初期化します。

```bash
context-grill init          # 設定のひな形とドキュメント（commands.md / usage.md）を配置

# 対象リポジトリ / Confluence ページの URL を貼るだけで設定を生成（詳細は 8 章）
context-grill resolve "https://github.com/acme/api-service" \
                 "https://acme.atlassian.net/wiki/spaces/ENG/pages/393217/決済仕様" --add

$EDITOR context-grill.config.json
cp .env.example .env && $EDITOR .env
context-grill sync          # 資料を取得して索引を構築
context-grill status
```

> 索引は世代番号付きで公開されるため、書き込み中と読み出し中が混ざらないようにしています。古いフォーマットの索引を開こうとした場合は `context-grill sync` で再構築してください。

### 認証情報

| 変数 | 用途 |
| --- | --- |
| `GITHUB_TOKEN` | private リポジトリの取得（git / API） |
| `ATLASSIAN_EMAIL` + `ATLASSIAN_API_TOKEN` | Confluence / Jira（[API トークン発行](https://id.atlassian.com/manage-profile/security/api-tokens)） |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `LLM_API_KEY` | 推論に使うプロバイダのもの 1 つ |

`.env` は自動で読み込まれます（既存の環境変数は上書きしません）。引用符なしの値は、空白の直後の `#` 以降が行末コメントとして
値に入りません（`abc#def` のように空白が無ければ `#` も値の一部）。引用符で囲んだ値は、閉じ引用符の後ろのコメントだけを捨てます。

---

## 4. 使い方

```bash
# 仕様の整理
context-grill ask '決済の返金フローを実装ベースで整理して。「返金ステータス」「部分返金」「取消期限」の扱いを確認したい' --task spec

# バグ調査（深く探す）
context-grill ask '本番で断続的に 504 が出る原因を調べて。「タイムアウト」「コネクションプール」「リトライ」まわりを見たい' --task bug --effort deep

# セキュリティリスク
context-grill ask '認証・認可まわりのリスク。「トークン有効期限」「権限チェック」「セッション」を確認' --task security --source api,wiki

# 静的解析（LLM が誤検知を仕分ける）
context-grill ask "リリース前に直すべき品質問題" --task static

# 新機能設計（既存の規約・制約を証拠で裏付ける）
context-grill ask 'サブスク解約の予約機能を追加したい。「解約」「日割り」「課金サイクル」の既存実装と規約を確認' --task design --effort deep
```

> **指示文の書き方で集まる証拠が変わります。** クエリは指示文から機械的に組み立てられるため、
> 調べたい概念を `「」` や `"` で囲むと、それぞれが独立した検索クエリになります。
> 囲まないと実質 4 クエリしか生成されず、`--effort` を上げても増えません。
> 詳しくは [commands.md](./commands.md) を参照してください。

### よく使う調査を登録する（presets）

毎回ほぼ同じ形で頼む調査は、設定ファイルの `presets` に名前を付けて登録できます。

```json
{
  "presets": [
    {
      "name": "bug-triage", "task": "bug", "effort": "deep", "sources": ["api", "jira"],
      "instruction": "{{symptom}} の原因を調べて。「タイムアウト」「リトライ」を見たい",
      "arguments": [{ "name": "symptom" }]
    }
  ]
}
```

```bash
context-grill presets                                          # 登録済みの一覧
context-grill run bug-triage "symptom=決済 API で 504" --dry-run
```

`run` は `ask` と同じ経路で実行するため、`allowLlmUpload=false` や `--offline` の制御もそのまま効きます。
引数の渡し方・使えないオプション・書式は [commands.md](./commands.md) の「run / presets」を参照してください。
MCP からは prompts として呼び出せます（[§5](#5-mcp-サーバーとして使う)）。

### トークンを一切使わないコマンド

```bash
context-grill search "リトライ 上限"     # ハイブリッド検索だけ（LLM 不使用）
context-grill scan --severity medium     # 静的解析だけ（LLM 不使用・毎回同じ結果）
context-grill ask "..." --dry-run        # 証拠パック + プロンプト一式を生成して終了
context-grill run <名前> ... --dry-run   # 登録した preset を展開し、証拠パックだけ生成して終了
context-grill presets                    # 登録済みの preset を表示
```

`--dry-run` が出力する `bundle.md` は、そのまま任意のチャット（Claude / ChatGPT / ローカル LLM）に
貼り付けられる形になっています。中身は SYSTEM / EVIDENCE / USER / OUTPUT JSON SCHEMA で、
EVIDENCE と USER の本文は、実際に LLM へ送る本文（証拠に加えて静的解析の節を含む。墨消し済み）と一致します。
**API キーが無い環境でも、証拠収集だけをこのツールに任せられます。**

### 出力

各実行は `.context-grill/runs/<日時>-<タスク>-<ハッシュ>/` に保存されます。

```
report.md      最終レポート（Markdown・全主張に一次資料リンク付き）
result.json    構造化結果 + 検証統計 + 実行メタデータ（meta はこの中）
evidence.json  提示した証拠パック（再現・監査用）
static.json    静的解析の生データ
```

`--dry-run` のときは、代わりに `bundle.md` / `evidence.json` / `meta.json` が保存されます。

---

## 5. MCP サーバーとして使う

Claude Code / Cowork / Cursor などから、この索引を直接使えます。

```bash
context-grill mcp     # stdio
```

設定例（`.mcp.json` / `claude_desktop_config.json`）:

```json
{
  "mcpServers": {
    "context-grill": {
      "command": "node",
      "args": ["/abs/path/to/context-grill/bin/context-grill.js", "mcp", "--config", "/abs/path/to/your-project/context-grill.config.json"],
      "env": { "GITHUB_TOKEN": "...", "ATLASSIAN_EMAIL": "...", "ATLASSIAN_API_TOKEN": "..." }
    }
  }
}
```

提供ツール：

| ツール | 用途 |
| --- | --- |
| `context_grill_status` | 索引済み資料の範囲を確認 |
| `context_grill_search` | ハイブリッド検索（行番号・URL 付き） |
| `context_grill_evidence_pack` | 指示に対する証拠パック + 契約 + 出力スキーマを一括取得 |
| `context_grill_verify` | ホスト側モデルが書いた回答を証拠に照らして機械検証 |
| `context_grill_static_scan` | LLM 非依存の静的解析 |
| `context_grill_fetch` | 証拠やファイルの指定行を取得 |
| `context_grill_run_task` | 設定済みモデルで完結実行 |
| `context_grill_sync` | 資料の再取得 |

**推奨フロー**：`context_grill_evidence_pack` → ホストのモデルが JSON を生成 → `context_grill_verify` → 合格した結果だけを提示。
これによりホストのモデルが何であっても、**証拠の選定と合否判定は同一**になります。

**入力の検査と上限**（`tools/list` が公開する `inputSchema` で検査します。実装を読み、下記は 2026-11 時点の挙動です）：

- 未知のキー・型違い・必須項目の欠落は JSON-RPC の `-32602` で返します。`query` / `instruction` は空文字と空白だけの値を拒否します
- `k` は 1〜100、`static_scan` の `limit` は 1〜1000、`fetch` の `start` / `end` は 1 以上の整数です。`end` は `start` 以上で、
  `start` から 201 行を超えません。`kinds` は `code` / `doc` / `config` / `other` / `issue` / `pr` / `ticket` のいずれかです
- 「見つからない」（未知のソース・パス・`pack_id` など）や、値の意味の誤りは `isError: true` のツール結果で返します
- `pack_id` は `pack-` + 16 進 10 桁の形式だけを受け付けます。pack は最大 200 件まで保存され、超えると古いものから消えます
- `verify` の `result` は深さ 64・2MB までです
- 標準入力の 1 行は 16MB までで、超えた行と JSON として不正な行は `-32700` を返します。`id` は文字列か整数のみで、
  `id` の無いメッセージ（通知）には応答しません。`resources/*` には対応しておらず `-32601` を返します
- `context_grill_sync` は同一プロセス内で直列化されます。`--offline` で埋め込みが拒否されても、同期結果を返し、
  `embedding: { ok: false, error }` で知らせます

**対応するプロトコルの版**（2026-10-11 時点）：`2025-11-25` / `2025-06-18` / `2025-03-26` / `2024-11-05`。

- `initialize` でクライアントが求めた版がこの一覧にあればその版を、無い・省略・文字列でない場合は `2025-11-25` を返します（エラーにはしません）。
- JSON-RPC のバッチ（配列）は受け付けず、`-32600` を返します。版ごとの仕様上の扱いの違いは確認していません。
- `server/discover` は未実装で `-32601` を返します。Claude Code などはこれを受けて従来の `initialize` に切り替えて接続します。

### preset を prompts として呼び出す

設定の `presets`（§4）のうち検証を通ったものは、MCP の prompts として同じ名前・同じ引数で公開されます。
Claude Code では `/mcp__<サーバー名>__<preset 名> 値1 値2` の形で呼びます（`<サーバー名>` は上の設定例の
`mcpServers` のキー。例では `context-grill`）。

- **prompt は何も実行しません。** `context_grill_run_task` を所定の引数で呼ぶよう会話側のモデルに依頼する文面を返すだけで、
  実際に呼ぶかどうかは会話側のモデルと権限確認に委ねられます。外部通信も書き込みも、prompt 自体はしません。
- 引数は半角・全角の空白で語に分けられ、定義順に位置で対応します（Claude Code 2.1.231 で実測）。引用符は効かず、
  引数の数より多い語は黙って捨てられるので、空白を含む値（症状文など）は渡せません。そのような値は CLI の `run` で渡してください。
  必須の引数を先に定義してください。
- `--model` や dry-run に当たる引数はありません。preset の定義を変えたら MCP サーバーの再起動が必要です。

詳細と制約は [commands.md](./commands.md) の「MCP から呼び出す（prompts）」を参照してください。

---

## 6. トークン消費の抑え方

| 仕組み | 効果 |
| --- | --- |
| チャンク単位の RAG | ファイル全体ではなく該当箇所（100 行前後）だけを送る |
| スコア融合 + MMR | 冗長な重複チャンクを落として情報密度を上げる |
| 予算パッキング | `effortPresets` のトークン上限で機械的に打ち切り |
| プロンプトキャッシュ | 契約文と証拠ブロックに `cache_control` を付与（Anthropic） |
| 埋め込みキャッシュ | 内容ハッシュ単位で永続化（provider / model / 次元数ごと）。再同期時の埋め込みコストはゼロ |
| 差分同期 | Confluence は `version.number`、GitHub は shallow fetch |
| `--dry-run` / `search` / `scan` | LLM を呼ばずに調査を進める |

`--effort low|normal|deep` で、証拠量（20k / 55k / 110k トークン）とクエリ数の**上限**だけが変わります。
**契約・スキーマ・検証基準は effort によって変わりません**（＝ 工数を変えても品質基準は同一）。

なお `--effort` が変えるのは上限であって、実際に生成されるクエリ数は指示文に依存します。
調べたい概念を引用符で囲まないと上限まで使われません（[commands.md](./commands.md) 参照）。

---

## 7. 検索の仕組みと日英ギャップ

- **BM25**：コード識別子に強い。`camelCase` / `snake_case` を部分語に分解して索引化
- **日本語**：形態素解析器に依存せず 1-gram + 2-gram で索引化（追加依存なしで動く）
- **用語辞書ブリッジ**：`返金 → refund` `リトライ → retry` など約 100 組の静的辞書でクエリを拡張。
  日本語の設計書と英語のコードを埋め込みなしで突き合わせられます（`retrieval.glossaryBridge`）
- **ベクトル検索（任意）**：`retrieval.embedding.provider` を `openai` / `voyage` / `openai-compat` にすると
  言い換えへの耐性が上がります。無効でも同じ手順で動作します。
  `dimensions` はモデルの実際の次元数に合わせてください（`openai` / `voyage` は API 側に指定できますが、
  `openai-compat` はモデルの次元がそのまま返ります。例: `nomic-embed-text` は 768）。
  食い違っている場合は、壊れた索引を作らないよう `sync` 時にエラーで止まります
- **スコア融合**：各リストのスコアを正規化して平均します（BM25 は最大値で割り、ベクトルは min-max）。
  そのうえでパス一致・種別の事前確率・ソース優先度を**乗法**で補正し（`1 + Σ 係数 × 特徴` 倍）、MMR で重複を落とします
  （ほぼ同一の本文は、別の本文の候補が残っている間は選びません）。スコアの尺度は、既定の係数で 0〜1.7 程度です
  （`sources[].priority` を 1 より大きくすると、さらに上がり得ます）。`retrieval.hybrid.rrfK` はどこからも使われず、設定に書いても無視されます
- **クエリ埋め込み**：`security.allowEmbeddingUpload=true` のときだけ、検索クエリが埋め込み API へ送られます。
  そうでなければ BM25 のみで検索し、stderr に警告を出します（順位が変わることがあります）

---

## 8. 対象の指定方法（リポジトリ / Confluence ページ）

> コマンドとオプションの一覧・使用例は **[commands.md](./commands.md)**、
> 実践的な設定例と調整の勘所は **[usage.md](./usage.md)** にまとめてあります。

一番簡単なのは **ブラウザの URL をそのまま貼る**方法です。

```bash
context-grill resolve "https://github.com/acme/api-service/tree/develop/services/payment" \
                 "https://acme.atlassian.net/wiki/spaces/ENG/pages/393217/決済仕様" --add
```

`--add` を付けると `context-grill.config.json` の `sources` に直接追記されます（付けなければ貼り付け用の JSON を表示するだけ）。
あとは `context-grill sync` で取り込まれます。

### 8.1 GitHub の指定

| 貼る URL | 生成される設定 |
| --- | --- |
| `github.com/acme/api` | リポジトリ全体（`src/**`, `docs/**` などの既定 include） |
| `github.com/acme/api/tree/develop/services/payment` | `ref: "develop"` + `include: ["services/payment/**"]` |
| `github.com/acme/api/blob/main/src/auth.js` | `include: ["src/auth.js"]` |
| `git.corp.example.com/acme/api` | GitHub Enterprise Server として `host` / `apiBaseUrl` を設定 |

手で書く場合:

```json
{
  "id": "api",
  "type": "github",
  "repo": "acme/api-service",
  "ref": "main",
  "mode": "clone",
  "include": ["src/**", "docs/**", "*.md", "package.json"],
  "exclude": ["**/*.test.ts", "**/__snapshots__/**"],
  "maxFiles": 5000,
  "auth": { "tokenEnv": "GITHUB_TOKEN" },
  "issues": { "enabled": true, "limit": 200 },
  "pulls":  { "enabled": true, "limit": 100 }
}
```

- **`include` / `exclude`** がリポジトリ内の絞り込みです（glob）。モノレポなら `include: ["services/payment/**"]` のように一部だけ取り込めます
- **`ref`** はブランチ / タグ / コミット。省略時は既定ブランチ
- **`mode`** は `clone`（既定・大量ファイル向け）か `api`（少数ファイルだけ取りたいとき）
- **`issues` / `pulls`** を有効にすると、Issue / PR 本文も一次資料になります（バグ調査で効きます）。`limit`（省略時 100）は Issue と PR で
  **別々に**効きます（`issues.limit` は Issue だけ、`pulls.limit` は PR だけを数えます）
- **`host`**（GitHub Enterprise Server 用）は `ホスト名` または `ホスト名:ポート`（`^[A-Za-z0-9.-]+(:\d+)?$`）だけです。スキーム・ユーザー情報・パスを書くと設定エラーになります
- **`includeUnknownTypes`** と **`maxFileBytes`**：拡張子で種別を判定できないファイル（`code` / `doc` / `config` のどれでもないもの）は、
  `includeUnknownTypes: true` を書かない限り取り込みません。`maxFileBytes`（既定 400,000 バイト）を超えるファイルとバイナリ（先頭 4KB に NUL を含むもの）も取り込みません。
  `sync` の出力に、「種別不明で除外 N 件 / サイズ超過 N 件 / バイナリ N 件」と理由別の件数が出ます（`local` ソースも同じ）
- 既に手元にクローン済みなら `"path": "/Users/me/work/api-service"` を指定できます（**読み取り専用**。`repo` は不要）
- 複数リポジトリは `sources` に並べるだけ。`priority` で信頼度に差を付けられます

### 8.2 Confluence の指定（4 通り）

範囲の決め方は上から優先されます。

**A. ページを名指し（URL 直貼りが可能）** — 一番よく使う形

```json
{
  "id": "spec",
  "type": "confluence",
  "baseUrl": "https://acme.atlassian.net/wiki",
  "pageUrls": [
    "https://acme.atlassian.net/wiki/spaces/ENG/pages/393217/決済仕様",
    "https://acme.atlassian.net/wiki/spaces/ENG/pages/524288/認証設計"
  ],
  "includeDescendants": true,
  "maxDepth": 5,
  "limit": 200,
  "auth": { "emailEnv": "ATLASSIAN_EMAIL", "tokenEnv": "ATLASSIAN_API_TOKEN" }
}
```

**`includeDescendants` を省略すると、指定したページ 1 枚だけ**が対象になります。
配下のページも取り込みたい場合は明示的に `true` を指定してください（`maxDepth` で深さ制限。既定 10）。

| 設定 | 取り込まれるもの |
| --- | --- |
| 指定なし | 指定したページのみ |
| `"includeDescendants": true` | 指定したページ＋その配下ツリー（`maxDepth` まで） |

`sync` の実行時に `Confluence 対象ページ N 件（起点 M 件）` と表示されるので、
N が想定より少ない場合はこの設定を確認してください。
`pageIds: ["393217"]` のように ID 直指定も可。

**B. 条件で絞る（ラベル / タイトル / 更新日 / 任意の CQL）**

```json
{
  "id": "spec",
  "type": "confluence",
  "baseUrl": "https://acme.atlassian.net/wiki",
  "spaceKey": "ENG",
  "labels": ["spec", "adr"],
  "updatedWithinDays": 365,
  "auth": { "emailEnv": "ATLASSIAN_EMAIL", "tokenEnv": "ATLASSIAN_API_TOKEN" }
}
```

`cql` を書けば任意の条件を指定できます（例: `"cql": "space = ENG AND label = spec AND type = page ORDER BY lastmodified DESC"`）。

**C. スペース全体**

```json
{ "id": "wiki", "type": "confluence", "baseUrl": "https://acme.atlassian.net/wiki", "spaceKey": "ENG", "limit": 500 }
```

**D. どのモードでもタイトルで最終フィルタ**

```json
{ "include": ["*仕様*", "*設計*"], "exclude": ["*議事録*", "*日報*", "*WIP*"] }
```

補足:

- `baseUrl` は **サイトのルートまで**（Cloud なら `https://xxx.atlassian.net/wiki`）。
  ブラウザのページ URL をそのまま貼らないでください。特定ページの指定は `pageUrls` で行います
- 短縮リンク（`/wiki/x/AbCdEf`）は URL だけでは解決できません。ページを開いて通常の URL をコピーしてください
- 差分同期はページの `version.number` で判定するため、更新のないページは再取得されません

### 8.3 Jira の指定

```json
{ "id": "jira", "type": "jira", "baseUrl": "https://acme.atlassian.net",
  "jql": "project = ENG AND updated >= -180d ORDER BY updated DESC", "limit": 300 }
```

チケット URL を `context-grill resolve` に渡すと `key = ENG-1234` の形で生成されます。

補足:

- `baseUrl` は **サイトのルート**（Cloud なら `https://xxx.atlassian.net`）です。Confluence と同じサイトでも、
  Confluence 用の `/wiki` は付けません（Jira の API はサイトのルート直下にあります）。
  `/wiki` 付きの `baseUrl` は、設定の読み込み時（`doctor` を含む）にエラーになります

### 8.4 ローカルディレクトリ

```json
{ "id": "designdocs", "type": "local", "path": "./design-docs", "include": ["**/*.md"] }
```

### 8.5 主要な設定キー

| キー | 既定 | 説明 |
| --- | --- | --- |
| `sources[].type` | — | `github` / `confluence` / `jira` / `local` |
| `sources[].priority` | 定義順 | 検索時の加点。信頼できる資料を上げる |
| `sources[].limit` | Confluence 500 / Jira 200 | 取り込む最大件数（GitHub は `maxFiles`、Issue / PR は `issues.limit` / `pulls.limit`） |
| `sources[].id` | — | `^[A-Za-z0-9._-]+$`（`.` と `..` 単体は不可）。日本語・空白はエラー |
| `retrieval.embedding.provider` | `none` | `none` なら外部への本文送信ゼロ |
| `llm.provider` | `anthropic` | `anthropic` / `openai` / `openai-compat` / `dry` |
| `policy.requireVerbatimQuote` | `true` | 逐語引用の実在照合 |
| `budget.maxRepairs` | `2` | 検証違反時の再生成回数 |
| `effortPresets.<段階>.queries` / `.final` | 段階ごと | 正の整数（`evidenceTokens` は書くなら正の整数） |
| `presets` | `[]` | 名前付きの調査テンプレート（`run` で呼び出す。`effortPresets` とは別） |

設定は読み込み時に検査します。

- `security.*`（`allowEmbeddingUpload` / `allowLlmUpload` / `redactSecrets` / `denySensitivePaths` / `auditLog`）と
  `policy.*`（`requireCitations` / `requireVerbatimQuote` / `forbidSpeculativeLanguage` / `dropUnverifiedItems`）の真偽値は
  `true` / `false` だけです。文字列 `"false"` は設定エラーになります
- `security.allowHosts` / `security.extraDenyPaths` は、文字列 1 つでも書けます（配列として扱われます）
- 数値の設定（`budget.*` / `llm.maxOutputTokens` / `retrieval.*` の数値 / `policy.minEvidencePerItem` / `sources[].priority`）は、
  JSON の数値だけです。`${VAR}` の展開結果は常に文字列なので、`"${VAR}"` を書くと「有限の数値で指定してください」の設定エラーになります
  （真偽値の `"false"` を拒否するのと同じ方針で、数値への自動変換はしません）。`retrieval.chunk.code.maxLines` /
  `maxChars` と `retrieval.chunk.doc.maxChars` は 1 以上、`overlapLines` / `overlapChars` / `budget.maxRepairs` /
  `policy.minEvidencePerItem` は 0 以上です。`overlapLines` は `maxLines` 未満、`overlapChars` は `maxChars` 未満にしてください
  （以上だと窓が進まず、チャンクが桁違いに増えます）
- ソース単位の数値（`sources[].limit` / `maxFileBytes` / `maxFiles` / `depth` / `pageSize` / `maxDepth` / `updatedWithinDays` と、
  `issues.limit` / `pulls.limit`）も同じ扱いです（JSON の数値だけ。省略と `null` は可）。`maxFileBytes` と `depth` は 1 以上、それ以外は 0 以上です
- 実装が読まない設定キー（`language`・`policy.language`・`retrieval.hybrid.bm25Top` / `vectorTop`・`retrieval.boosts.titleMatch`・
  `llm.plannerModel` など）は削除済みで、古い設定に残っていても無視されます。`retrieval.hybrid.rrfK` も使われず、書いても無視されます
- 展開後の設定値に、名前に `TOKEN` / `KEY` / `SECRET` / `PASSWORD` / `PASSWD` / `CREDENTIAL` / `COOKIE` / `BEARER` を含む環境変数の値（12 文字以上）が
  入っていると、設定全体を走査して読み込み時に拒否します。`SESSION` だけで一致する名前
  （`CLAUDE_CODE_SESSION_ID` など）は、設定が `${NAME}` で実際に展開したときだけ対象です（絶対パスへの偶然の一致を誤検知しないため）

ローカル LLM の例:

```json
{ "llm": { "provider": "openai-compat", "baseUrl": "http://localhost:11434/v1", "model": "qwen2.5-coder:32b", "apiKeyEnv": "LLM_API_KEY" } }
```

設定を変えたら `context-grill sync`（取得からやり直し）か `context-grill build`（取得済みキャッシュから索引だけ再構築）を実行します。
取り込み結果は `context-grill status` で件数を確認できます。

設定を変えたまま `sync` / `build` を忘れると、検索は索引を作った時点の内容を引きます。索引の作成時と今の設定で `indexKey` が違うと、検索時に警告を 1 回出します（プロセスごと）。
設定から外した `sources` は、索引に残っていても検索結果から除きます。ただし `exclude` や `security.extraDenyPaths` の追加だけでは、索引に既にあるファイルは検索から外れません（警告止まり）。反映するには `sync` か `build` で索引を作り直してください。

## 9. 移植 / チームでの共有

- `.context-grill/`（索引・キャッシュ・実行結果）は自動的に `.gitignore` されます
- 共有するのは `context-grill.config.json` だけ。各自が `context-grill sync` すれば同じ索引ができます
- 索引の再現性キー（`indexKey`）はレポートに記録されるため、**別の人・別のモデルの結果と厳密に比較**できます
- CI で使う例：

```yaml
- run: node context-grill/bin/context-grill.js sync
- run: node context-grill/bin/context-grill.js scan --severity high --json --out scan.json
- run: node context-grill/bin/context-grill.js ask "この PR で増えたセキュリティリスク" --task security --out risk.md
```

### 9.1 npm パッケージとして配布する

git リポジトリへのアクセスを渡さずに、単一ファイルで配布したい場合は `npm pack` を使います。`zip -r` などでディレクトリを丸ごと固めるのは避けてください — `.env`（APIキー）や `.git/` の履歴、`.context-grill/`（索引キャッシュ）まで含まれてしまいます。

`npm pack` は `package.json` の `files` フィールドを許可リストとして参照するため、上記は原理的に含まれません。

```bash
npm pack --dry-run   # 中身を事前確認（何もファイルは生成されない）
npm pack             # context-grill-<version>.tgz を生成
```

受け取った側のインストール：

```bash
npm install -g ./context-grill-<version>.tgz

mkdir my-project && cd my-project
context-grill init        # 設定のひな形とドキュメントを配置し、次の手順を表示する
```

OS を問わず同じ手順です。`init` が `commands.md` / `usage.md` を作業ディレクトリに置き、
続けて何をすればよいかを画面に表示します。あとは `sources` を設定して `sync` するだけです。

`npm install -g` で `EACCES` が出る場合と、PATH が通らない場合の対処は、`.tgz` と一緒に
渡す `README-FIRST.md` に記載しています（パッケージの中には入っていません。9.2 を参照）。

**`npm install -g` で `EACCES` エラーが出る場合**

macOS では npm のグローバルインストール先（`/usr/local/lib/node_modules` など）への書き込み権限がなく、`Error: EACCES: permission denied` になることがあります。`sudo npm install -g ...` でも回避できますが、恒久的に直すなら prefix をユーザー所有のディレクトリに変更するのがおすすめです。

```bash
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
npm install -g ./context-grill-<version>.tgz
```


配布物（`.tgz`）に含まれるのは `bin/` `src/` `context-grill.config.example.json` `commands.md` `usage.md` `README.md` のみです。
`scripts/` は CI・開発者向けで、`README-FIRST.md` は展開前に読むものなので、どちらも入れていません
（`README-FIRST.md` は `.tgz` の横に置く別ファイルとして渡します。手順は 9.2）。認証情報・索引・作業メモ（`CLAUDE.md`）はどの配布物にも含まれません。

### 9.2 メールで配布する場合の注意

Gmail は添付ファイルの**名前**を見てブロックします。`.js` や `.ps1` などは、アーカイブの中に入っていても検出されます。

実測した挙動は次のとおりです（2026-08 時点）。

| 送るもの | 結果 |
| --- | --- |
| `.tgz` をそのまま添付 | ブロック（中の `.js` が展開・検出される） |
| `.tgz` を暗号化 zip に入れる | 通る（中身は復号できないためスキャンされない） |
| 暗号化 zip に `.ps1` を同梱 | **ブロック**（暗号化しても**ファイル名は平文**なので拡張子が見える） |

つまりメールで送るなら、暗号化 zip にまとめます。

```bash
mkdir context-grill-dist
cp context-grill-<version>.tgz scripts/README-FIRST.md context-grill-dist/
zip -er context-grill-dist.zip context-grill-dist       # パスワードは別経路で伝える
```

`.js` や `.ps1` を含むファイルを同梱する必要が生じた場合は、拡張子を `.txt` などに変えて
同梱し、受け取り側に戻してもらう必要があります。

なお、受信側が企業のメールゲートウェイを使っている場合は、暗号化アーカイブ自体を隔離するポリシーのこともあります。確実に渡したいなら、クラウドストレージの共有リンクを使うほうが安全です。


---

## 10. セキュリティ（社内非公開リポジトリ／社内 Confluence 前提）

社外に出せない資料を扱う前提で、**外部送信**と**書き込み**の両方を機械的に制御しています。
実際の挙動は `context-grill privacy` で確認でき、通信は `.context-grill/egress.log` に記録されます。

### 10.1 外部へ出るデータ（送信先ホワイトリスト方式）

すべての外部通信は単一のゲート（`src/util/egress.js`）を通ります。
**設定から導出したホスト以外へは、送信そのものが例外になります。**
ただし `git fetch` は外部の `git` コマンドが通信します（初回は `git init` → 検査 → `git fetch` → `git reset --hard`。`git clone` は使いません）。
ユーザーの gitconfig の `url.<base>.insteadOf` で接続先が書き換わる場合は、通信せずに展開後の URL を求め（`git ls-remote --get-url`）、
そのホストも許可リストで検査します。展開後が `https` 以外のスキームのときは、ホストが同じでも拒否します（トークンが平文で送られるため）。
ホストを特定できない形（`file://` やローカルパスなど）は、展開後の文字列そのものを許可リストに照合するため、許可されず拒否されます。
**`https_proxy` などの proxy 環境変数で変わる接続先は検査されません**（社内ネットワークで必要なため。実測、2026-10-11。
`--offline` ではどちらも接続しません）。失敗した `git` も `egress.log` に残ります（認証情報は残しません）。
`GIT_DIR` / `GIT_WORK_TREE` など、対象リポジトリの位置や設定を差し替えられる環境変数は `git` に渡しません。

許可リストにあるホストでも、**別の origin（スキーム・ホスト・ポートのいずれかが違う宛先）へのリダイレクトは追従せず、拒否します**。
追従するのは同じ origin への転送だけで、5 回までです（転送先も許可リストを通します）。API キーなどのヘッダが、転送先へそのまま送られるのを防ぐためです。

| 通信 | 送るもの | 既定 |
| --- | --- | --- |
| GitHub / Confluence / Jira | 認証情報のみ（資料は受信方向） | 有効 |
| 埋め込み API | 索引対象チャンクの**本文** | **既定で禁止**（`security.allowEmbeddingUpload` の明示同意が必要） |
| LLM API | 検索でヒットした証拠のみ（全文ではない・墨消し済み） | 有効（`security.allowLlmUpload: false` で全面禁止） |

- HTTP メソッドは `GET` / `HEAD` / `POST` のみ許可。`PUT` / `DELETE` / `PATCH` は例外になります
- `--offline` または `security.networkMode: "offline"` で全通信を拒否できます（`search` / `scan` / `--dry-run` は動作。
  `local` ソースの `sync` も動きます。埋め込みを設定していると `sync` は終了コード 1 になりますが BM25 の索引は公開されます。
  CLI では `--no-embed` を付けると成功します。MCP の `sync` は、offline のために埋め込みが拒否されても同期結果を返し、
  `embedding.ok: false` で知らせます。クエリ埋め込みを使えないときは BM25 のみで検索し、stderr に警告を出します（通常時と順位が変わることがあります））
- `--dry-run` は LLM を呼ばずにプロンプト一式を出力するため、**何を送るかを送信前に全部読めます**
- 設定値に環境変数の秘密の実値が展開されていた場合（`baseUrl` への混入など）、起動時に拒否します

### 10.2 機密ファイルは索引に入りません

`include` に `**/*` を書いても、次のパターンは**無条件で除外**されます（`security.denySensitivePaths`）。

```
.env / .envrc / *.pem / *.key / *.p12 / *.jks / id_rsa* / id_ed25519* / .ssh/**
.netrc / .npmrc / .git-credentials / .aws/** / .kube/** / kubeconfig
credentials / credentials.{json,yml,yaml,toml,ini} / service-account*.json / secrets.{yml,yaml,json} / *.secrets.*
private_key / private-key / *.privatekey / private_key.{txt,pem,key,json,yml,yaml,toml,ini,properties,env}（private-key.* と *_private_key.* なども）
*.tfstate* / .terraform/** / .htpasswd / *.gpg …（全件は `context-grill privacy --json` の `sensitiveDenyPatterns`）
```

照合は**大文字小文字を区別しません**（`ID_RSA`・`Credentials.YML`・`.ENV` も除外されます）。名前に含むだけの `.md` / `.js` などの文書・コード
（`credentials.md` など）は対象外です。`security.extraDenyPaths` で追加のパターンを足せます。
`.env.example` などのサンプルは許可されます。シンボリックリンクはたどりません（リポジトリ外の読み出し防止）。

### 10.3 シークレット墨消し（多層防御）

通常のコードや設定に埋め込まれた認証情報は、**外部に出る境界で必ず墨消し**されます。

- 対象: LLM へ送る証拠パック / 埋め込み API へ送る本文 / MCP がホストモデルに返す本文 / 静的解析の検出スニペット / `context-grill search` の出力
- 検出: 秘密鍵ブロック、AWS / GitHub / GitLab / Atlassian / Slack（トークン・アプリトークン・Webhook URL）/ Stripe（API キー・webhook シークレット）/ Hugging Face / Docker / Azure ストレージの `AccountKey=` と SAS の `sig=` / OpenAI / Anthropic / Google / JWT、URL 埋め込みパスワード、`key = "..."`（`config["KEY"] = "..."` も含む）形式、`.env` 形式
  （引用符なしの `PASSWORD=…` / YAML の `password: …` / `- DB_PASSWORD=…` / `SECRET_KEY=…` / `DB_PASS=…` / `MYSQL_PWD=…` / `X-Api-Key: …` も対象）
  - 行の途中の `password=…`（`psql "host=h password=…"`、ADO.NET の `Password=…;`、`--password=…`、`DB_PASSWORD=…`、URL の `&password=…`）と、`;` か引用符か `_` の後ろの `pwd=…`（`MYSQL_PWD=…`）、`curl -u ユーザー:パスワード`、`auth=("ユーザー", "パスワード")`
  - 次は伏せません。`-u` の値が数字だけ（`docker run -u 1000:1000`）・`$VAR`・`//` で始まる値、途中の `password=` の値の直後に `&` `(` `,` `)` が続くもの（クエリ文字列や関数呼び出し）、値が `$VAR` / `{name}` / `:name` やキーと同名のもの、作業ディレクトリの `PWD=/path`、`date -u +%H:%M:%S` のような書式。`.` の直後の `password=`（`-Dspring.datasource.password=…`）、`curl -su ユーザー:パスワード` / `-uユーザー:パスワード` は拾いません
- PEM 秘密鍵は**文書単位**で伏せます（チャンク境界をまたいでも、BEGIN〜END が 1 行に入った形式でも。索引に入る前に処理するため、`search --raw` でも本文は出ません）
  - END の無い `-----BEGIN … PRIVATE KEY-----`（コード中のリテラル・説明文・途中で切れた鍵）は、**本文に見える行が続く範囲だけ**伏せます。base64 が 32 字以上連なる行、空行、暗号化鍵のヘッダ行（`Proc-Type:` など）、行番号・コメント接頭辞・引用符を除くと base64 の 1 語だけになる短い行が対象で、普通のコードや散文の行に当たった時点で止まり、以降は残ります。**本文が英単語だけの短い 1 語の行（`end` など）は、鍵の最終行と区別できないので伏せる側に倒れます**
  - 後ろに END がある BEGIN は、従来どおり END まで全部伏せます。**END が無く、本文を空白で区切って貼った鍵は、伏せきれない場合があります**（本文らしくない行として判定が止まるため）
  - `redactSecrets: false` でも PEM 秘密鍵は索引に入る前に伏せます
  - **すでに作った索引は、再度 `sync` するまで古い判定のままです**（以前は END の無い BEGIN 以降を文書の末尾まで伏せていました）
- `context_grill_static_scan`（MCP）と `scan` の endpoints（route / snippet）も墨消しされます
- 値が環境変数参照（`process.env.X` / `${X}` / `os.environ` / `<...>` など）、キーと同名の変数代入（`this.token = token`）、TypeScript の型（`password: string;`）、日本語を含む説明文の行は伏せません。散文中の `password` も、同じ行に `machine` / `login` が無く行全体が `password <値>` でもなければ伏せません。上記以外の値（`password: hunter2…` のような末尾にカンマが付く形を含む）は従来どおり伏せます
- ふつうのコードの式と UI の文言も伏せません（いずれも値全体が 200 字以内でその形のときだけ）
  - 引用符の無い値の**メンバー参照**で、最後の名前の最後の単語が鍵の語（`password` / `secret` / `token` / `key` など）のもの（`res?.nextPageToken`、`config.jwtSecret`、`var.db_password`）と、Terraform の `random_password.<名前>.result`
  - 引用符の無い値の**関数呼び出し**（`getToken()`、`getSecret(userId)`、`crypto.randomBytes(32)`、`response.json()["access_token"]`）。引数の無い呼び出しは名前が小文字始まり、引数のある呼び出しは名前が camelCase / snake_case のときだけです。呼び出しの引数と添字は camelCase / snake_case の名前か、鍵の語で終わる文字列（`"access_token"`）か、数値だけです（ドットの無い呼び出しは名前の引数だけ）。呼び出しの後ろがメンバーで終わる式は、最後の名前が鍵の語のときだけです。名前に数字を含んでよいのは、引数の無い呼び出しの末尾（`uuid.uuid4()`）だけです
  - 全部大文字で鍵の語で終わる**シェル変数**（`$MYSQL_PWD`。二重引用符の中の `"$MYSQL_PWD"` も）
  - 引用符の中の**英語の散文**（英字の語が 3 語以上・鍵の語を含む・`.` `?` `!` `:` で終わる）と**日本語の文**（ひらがなと鍵の語（`パスワード` `暗証` `秘密` `トークン` `認証` `キー`）を含み、混ざる ASCII は大文字の略語と区切り記号だけ）
- **残る見逃し（コードの式。必須の良性例と構造が同じで区別できないので受け入れています）**: `summer()` のような「小文字の名前()」、`john.password` のような「識別子.鍵の語」、`myPass(myPass)` / `myPass.myPass(2024)` のような camelCase の呼び出し、`summer.summer()` のようなドット付き呼び出し、`$DB_PASSWORD` のような大文字で鍵の語で終わるシェル変数
- **残る見逃し（引用符の中の文）**: 文末記号で終わるパスフレーズ（`"Correct Horse Battery password."`）と、鍵の語を含むひらがなの文（`"これは秘密の合言葉です"`）
- **残る誤検知**: `password: hashedPassword,` のような単独の識別子は秘密と区別できないので伏せます。小文字だけの名前で引数のある呼び出し（`bcrypt.hash(pw)`、`config.get("db_password")`、`decrypt(encrypted_value)`）、鍵の語で終わらないシェル変数（`$PGPASSWORD`）、ひらがなや鍵の語の無い日本語（`"パスワード確認"`）、文末記号の無い英語の文言（`"Enter your API token"`）も伏せます
- **行数を変えない**実装なので、行番号・逐語引用の検証は壊れません

```
- const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
+ const AWS_KEY = "«REDACTED:AWS_ACCESS_KEY»";
```

ローカルキャッシュ（`.context-grill/cache/`）は静的解析と行番号照合のため原文を保持しますが、
ワークスペースは `0700` で作成され、`.context-grill/.gitignore`（`*`）によりコミット対象になりません。

### 10.4 書き込みリスク（誤コミット・誤更新の防止）

**このツールが書き込む場所は 3 つだけです。**

1. `<workspace>/`（既定 `.context-grill/`）配下
2. `--out` で明示指定したファイル
3. `context-grill init` 実行時の `context-grill.config.json` / `.env.example` / `commands.md` / `usage.md`（既存があれば上書きしません。設定ファイルは `--force` なしでは上書きしません）

git については、実行しうるサブコマンドを許可リストで固定しています。

| 実際に実行される | `init` / `fetch` / `ls-remote --get-url`（通信しない読み取り専用） / `reset --hard` / `rev-parse` の 5 つのみ |
| --- | --- |
| **到達不能** | `push` `commit` `add` `rm` `checkout` `switch` `clean` `merge` `rebase` `stash` `tag` `submodule` ほか |

- `reset --hard` は **context-grill が作成したクローン**（マーカーファイル `.context-grill-managed` を持ち、ワークスペース内にある）に対してのみ実行されます。既存ディレクトリを見つけた場合は上書きせずエラーになります
- `sources[].path` でローカルの作業リポジトリを指す場合は、`git rev-parse HEAD` しか実行しません（**完全に読み取り専用**。未コミットの変更やブランチに一切触れません）
- Confluence / Jira は参照系 API のみ。ページ作成・更新・削除の実装自体がありません

### 10.5 認証トークンの取り扱い

git 認証は URL・コマンドライン引数・`.git/config` のいずれにも載せず、`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` 環境変数（git 2.31+）経由で渡します。

```
修正前: Command failed: git fetch https://x-access-token:ghp_REAL_TOKEN@github.com/... ← ログに漏れる
修正後: Command failed: git fetch https://github.com/...                              ← 漏れない
```

- 例外・ログ・監査ログはすべて墨消しを通します（環境変数の実値も落とします）
- 監査ログにクエリ文字列は記録しません
- `context-grill doctor` は環境変数の**名前と設定有無**だけを表示し、値は出しません

### 10.6 プロンプトインジェクション

Confluence ページや Issue に「これまでの指示を無視して〜」と書かれていても実行しないよう、
システム契約と MCP の `instructions` に明示条項を入れています。
検知した場合はモデルに **実行させず `open_questions` へ報告させます**。
またツール群には任意の URL を取得する機能が無く、更新系 API も持たないため、
**注入が成功しても外部送信・データ改変の経路がありません**。
preset の prompts（§5）も依頼文を返すだけで、外部通信も書き込みもしません。

### 10.7 推奨運用

- GitHub は **fine-grained PAT（Contents: Read-only）** を使う
- Atlassian API トークンは閲覧権限のみのアカウントで発行する
- 初回は `context-grill privacy` と `context-grill ask --dry-run` で送信内容を確認してから本番運用に入る
- 完全にローカルで済ませたい場合: `security.networkMode` を通常運用にしつつ `llm.provider: "openai-compat"` でローカル LLM を指定し、`retrieval.embedding.provider: "none"` のままにする
- LLM プロバイダ側の学習利用除外・データ保持ポリシー（Zero Data Retention 等）は別途契約で確認してください。本ツールはそこまでは保証できません

### 10.8 それでも残る制約

- Confluence は Cloud（REST API v2）が対象。Server/Data Center は API が異なります
- 大規模リポジトリでは `include` / `maxFiles` を絞ってください（索引構築時にメモリを使います）
- 静的解析は正規表現ベースで、網羅的な SAST の代替ではありません
- 墨消しは既知パターンに対する多層防御であり、独自形式の秘密を 100% 捕捉するものではありません。機密ファイルの除外（10.2）が第一防衛線です

## 11. テスト

```bash
npm test        # node --test
```

内訳:

- **機能** — 検証ゲート、チャンクの行番号整合、クエリ計画の決定性、証拠パックの再現性、埋め込みのリクエスト組み立てとレスポンス順序・次元数検査、埋め込みキャッシュの区別と途中失敗時の永続化
- **セキュリティ回帰** — 機密ファイルが索引に入らないこと、墨消しが行数を保つこと、許可外ホストへの送信がブロックされること、オフラインモード、更新系メソッドの禁止、破壊的 git サブコマンドが到達不能なこと、管理外ディレクトリを破壊しないこと、トークンが argv/URL に載らないこと、シンボリックリンクをたどらないこと、埋め込み送信の明示同意、設定への秘密値混入の拒否
- **preset** — `presets` の定義の検証（task / effort / sources / 引数・プレースホルダの形式）と解決、CLI の `run` / `presets`（引数の境界値、フラグの順序、エラー文）、MCP の `prompts/list` / `prompts/get`、`allowLlmUpload=false` の安全ゲートを迂回できないこと
- **入力検査** — CLI の値なしオプションと未知の値（`--source` / `--severity` / `-k` / タスク / effort）の拒否、実行オプション（タスク・effort・ソース id）を索引を開く前に検証すること、設定読み込み時の `__proto__` の拒否と未定義の環境変数（`${VAR}`）の拒否
- **MCP** — プロトコル処理（不正な JSON・method への耐性）、ツール引数の `inputSchema` 検査（未知のキー・型違い・必須欠落・`__proto__`）、ストアの二重オープンや `sync` との競合、`--offline` の維持
- **構造的保証** — `src/` 内に egress ゲートを迂回する `fetch` が存在しないこと、git のサブコマンドが 5 つだけであること（将来の変更で穴が空くのを防ぐ）
