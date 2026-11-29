# Kiseki

ブラウザから操作する、ローカルで動くAIコーディングエージェントです（Claude Code の簡易版）。

- PC上の Node.js サーバが、リポジトリの読み書きとコマンドの実行を担当します
- LLM は **Anthropic（Claude）** と **Google（Gemini）** に対応しています。画面上部で切り替えられ、会話の途中で切り替えても続きから話せます
- **npm パッケージは使っていません。** Node.js 18 以上の標準ライブラリだけで動くので、`npm install` は不要です
- Windows / macOS / Linux で動きます

## 必要なもの

- Node.js 18 以上（`node -v` で確認）
- Anthropic の API キー、または Gemini の API キーとモデル名（どちらか一方だけでも使えます）

## セットアップと起動

1. このフォルダを任意の場所に置きます（`npm install` は不要です）。
2. 環境変数に API キーを設定します（下の表と「Windows での起動例」を参照）。
3. 起動します。

   ```
   node server.js --repo <作業したいリポジトリのパス> [--port 3000]
   ```

4. コンソールに表示された URL（`http://127.0.0.1:3000/?token=...`）をブラウザで開きます。

   この URL には起動のたびに変わるトークンが含まれています。**他人に教えないでください。**

終了するには、コンソールで `Ctrl + C` を押します。

## 環境変数

| 変数 | 必須 | 説明 |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude を使う場合 | Anthropic の API キー |
| `ANTHROPIC_MODEL` | | Claude のモデル名。既定値は `claude-sonnet-5-5` |
| `ANTHROPIC_MAX_TOKENS` | | 1回の応答の最大出力トークン数。既定値は 64000 |
| `ANTHROPIC_EFFORT` | | `low` / `medium` / `high` / `xhigh` / `max`。未設定ならモデルの既定値を使います |
| `ANTHROPIC_FALLBACKS` | | `off` にすると、サーバ側のフォールバック（下の「Claude についての補足」）を使いません |
| `GEMINI_API_KEY` | Gemini を使う場合（※） | Gemini の API キー |
| `GEMINI_SERVICE_ACCOUNT_FILE` | Gemini を使う場合（※） | Google Cloud のサービスアカウントの JSON キーのパス。未設定なら `GOOGLE_APPLICATION_CREDENTIALS` を使います |
| `GEMINI_AUTH` | | `api_key` か `service_account`。未設定の場合、API キーがあれば API キー、なければサービスアカウントを使います |
| `GEMINI_OAUTH_SCOPES` | | サービスアカウントで要求する OAuth スコープ（カンマ区切り）。既定値は `https://www.googleapis.com/auth/cloud-platform` |
| `GEMINI_QUOTA_PROJECT` | | 課金・割り当てを付け替えるプロジェクト ID（`x-goog-user-project` ヘッダー）。通常は不要です |
| `GEMINI_MODEL` | Gemini を使う場合 | Gemini のモデル名（例: `gemini-2.5-pro`）。**未設定の場合、Gemini は選択できません** |
| `GEMINI_MAX_TOKENS` | | Gemini の最大出力トークン数。既定値は 65536 |
| `HTTPS_PROXY` / `HTTP_PROXY` | | 社内プロキシ（下の「社内プロキシの設定」） |
| `NO_PROXY` | | プロキシを経由しないホスト（カンマ区切り） |
| `AGENT_SHELL` | | `run_command` で使うシェル。既定値は Windows が `powershell`、それ以外は `sh`。ほかに `pwsh`、`cmd`、`bash` を指定できます |
| `AGENT_COMMAND_TIMEOUT` | | コマンドのタイムアウト（秒）。既定値は 120 |
| `AGENT_CONTEXT_TOKENS` | | 会話の長さの目安となる上限（トークン数）。既定値は 200000。この75%を超えると、古いツール結果から順に省略します |
| `AGENT_MAX_STEPS` | | 1回の依頼で、ツール実行を挟んでモデルを呼び出せる最大回数。既定値は 60 |

※ Gemini は API キーかサービスアカウントのどちらか一方を設定してください。

認証情報が設定されているプロバイダだけが、画面で選べます。

API キーはブラウザには送られず、ログにも出力されません。エラーメッセージに含まれていた場合も伏せ字にします。また、AI が実行するコマンドには API キーの環境変数を渡しません。

## サービスアカウントで使う

### Claude（Anthropic のサービスアカウント）

Anthropic Console でサービスアカウントを作り、そのサービスアカウントの API キーを `ANTHROPIC_API_KEY` に設定します。通常の API キーと同じように使えるので、ほかの設定は不要です。

### Gemini（Google Cloud のサービスアカウント）

サービスアカウントの JSON キーを使って OAuth 2.0 のアクセストークンを取得し、Gemini API（`generativelanguage.googleapis.com`）を呼び出します。トークンの取得は標準ライブラリで実装しています（JWT Bearer 方式）。トークンは自動で更新され、社内プロキシの設定もそのまま使われます。

1. Google Cloud コンソールで、使うプロジェクトの **Generative Language API** を有効にします。
2. サービスアカウントを作り、「キー」タブから JSON キーを作成してダウンロードします。
3. キーファイルのパスとモデル名を設定して起動します。

```powershell
$env:GEMINI_SERVICE_ACCOUNT_FILE = "C:\keys\kiseki-sa.json"
$env:GEMINI_MODEL = "gemini-2.5-pro"
node .\server.js --repo C:\work\my-project
```

起動時のメッセージで「Gemini: 利用可（gemini-2.5-pro / サービスアカウント（xxx@yyy.iam.gserviceaccount.com））」と表示されれば設定できています。

- `GEMINI_API_KEY` も設定されている場合は API キーが優先されます。サービスアカウントを使いたいときは `$env:GEMINI_AUTH = "service_account"` を設定してください。
- 403 エラーになる場合は、API が有効になっているか、サービスアカウントの権限、`GEMINI_OAUTH_SCOPES` を確認してください。
- JSON キーは秘密情報です。リポジトリの中や共有フォルダには置かないでください。秘密鍵とアクセストークンはログに出さず、ブラウザにも送りません。AI が実行するコマンドの環境変数からは `GEMINI_SERVICE_ACCOUNT_FILE` を除きます。ただし `GOOGLE_APPLICATION_CREDENTIALS` は、リポジトリのツールが使うことがあるため除きません。
- Vertex AI（`aiplatform.googleapis.com`）には対応していません。

## Windows での起動例

### PowerShell

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
# Gemini も使う場合
$env:GEMINI_API_KEY = "AIza..."
$env:GEMINI_MODEL = "gemini-2.5-pro"
# 社内プロキシがある場合
$env:HTTPS_PROXY = "http://proxy.example.co.jp:8080"
$env:NO_PROXY = "localhost,127.0.0.1"

node .\server.js --repo C:\work\my-project
```

### コマンドプロンプト（cmd.exe）

```bat
set ANTHROPIC_API_KEY=sk-ant-...
set HTTPS_PROXY=http://proxy.example.co.jp:8080
node server.js --repo C:\work\my-project --port 3000
```

### 毎回入力しないためのバッチファイル（例: `start-kiseki.bat`）

```bat
@echo off
set ANTHROPIC_API_KEY=sk-ant-...
set HTTPS_PROXY=http://proxy.example.co.jp:8080
node "%~dp0server.js" --repo "%~1"
pause
```

`start-kiseki.bat C:\work\my-project` のように実行します。このファイルには API キーが含まれるので、共有フォルダやリポジトリには置かないでください。

## 社内プロキシの設定

- `HTTPS_PROXY`（または `HTTP_PROXY`）を設定すると、Anthropic と Gemini の両方への通信がそのプロキシを経由します。Node の標準ライブラリで HTTP CONNECT トンネルを張って接続します。
- 書き方: `http://host:port`。認証が必要な場合は `http://ユーザー名:パスワード@host:port` です。記号は URL エンコードしてください（例: `@` は `%40`）。
- `NO_PROXY` には `localhost`、`.example.co.jp`（サブドメインも含む）、`host:port`、`*`（すべて直接接続）などを指定できます。
- 社内プロキシが TLS を復号して検査している場合は、社内のルート証明書を PEM 形式で保存し、`NODE_EXTRA_CA_CERTS` にそのパスを指定してください。

  ```powershell
  $env:NODE_EXTRA_CA_CERTS = "C:\certs\corp-root.pem"
  ```

- SOCKS プロキシと PAC ファイルには対応していません。

## 使い方

- 下部の入力欄から依頼を送ります。`Enter` で送信、`Shift + Enter` で改行です。
- AI は次のツールを使って作業します。

  | ツール | 内容 | 承認 |
  |---|---|---|
  | `list_files` | ディレクトリのツリー（`.git`、`node_modules`、`.gitignore` の対象は除く） | 不要 |
  | `read_file` | 行番号付きでファイルを読む（範囲を指定可能。大きいファイルは切り詰め） | 不要 |
  | `search` | 正規表現でリポジトリ内を検索 | 不要 |
  | `edit_file` | 完全一致する文字列を置換（一致が0件・複数件ならエラー） | **必要**（差分を表示） |
  | `write_file` | ファイルの新規作成・全体の上書き | **必要**（差分を表示） |
  | `run_command` | リポジトリをカレントディレクトリにしてシェルコマンドを実行 | **毎回必要** |

- 承認カードの「承認」「拒否」で操作を許可・却下します。拒否する理由を書くと、その理由が AI に伝わります。
- 上部の「編集を自動承認」をオンにすると、その会話ではファイルの編集・作成を確認なしで実行します。コマンドの実行は、オンにしても毎回確認します。
- 実行中は送信ボタンが停止ボタンに変わります。
- 会話の履歴はブラウザの localStorage に保存されます。サーバを再起動しても、続きから話せます。
- 右上のボタンで、トークン使用量（プロバイダ別）、会話のリセット、テーマ（OS設定に従う／ライト／ダーク）を操作できます。

## セキュリティ

- サーバは `127.0.0.1` にだけバインドします。同じ PC 以外からは接続できません。
- 起動のたびにランダムなトークンを生成し、すべての API でトークンを照合します。
- `Host` ヘッダーが `127.0.0.1` か `localhost` 以外のリクエストは拒否します（DNS リバインディング対策）。
- `Origin` が自分以外のリクエストは拒否します。状態を変える API では、`Origin` と `Content-Type: application/json` を必須にしています（CSRF 対策）。
- CSP（nonce 方式）、`X-Frame-Options: DENY` などのヘッダーを付けて返します。
- ファイル操作のパスは `realpath` で解決し、リポジトリの外を指すものは拒否します。シンボリックリンクやジャンクションで外に出るパスも同様です。`.git` ディレクトリ内への書き込みも禁止しています。
- 編集は承認を待っている間にファイルが変更された場合、適用しません。
- 正規表現の検索は別スレッドで実行し、タイムアウトしたら打ち切ります（極端に遅い正規表現への対策）。

**注意:** `run_command` は承認したコマンドを、あなたのユーザー権限でそのまま実行します。内容をよく確認してから承認してください。

## Claude についての補足

- プロンプトキャッシュを使います。システムプロンプト、ツール定義、会話の末尾にキャッシュの区切り（`cache_control`）を付けています。
- `claude-sonnet-5-5` など新しいモデルでは、adaptive thinking を使います。会話が長くなって古いツール結果を省略すると履歴が変わるため、該当する thinking ブロックは API 側で破棄されるよう設定しています（`thinking-binding-controls` beta）。
- 対応するモデルでは、安全性の判定で応答が拒否されたとき、API が別のモデルで自動的に再実行します（`fallbacks: "default"`）。不要な場合は `ANTHROPIC_FALLBACKS=off` を設定してください。
- `ANTHROPIC_MODEL` に古いモデル（例: `claude-sonnet-4-6`）を指定した場合は、これらの beta 機能を送りません。

## Gemini についての補足

- `streamGenerateContent?alt=sse` を使います。API キーは `x-goog-api-key` ヘッダー、サービスアカウントの場合は `Authorization: Bearer` ヘッダーで送り、URL には入れません。
- ツールは `functionDeclarations` で渡し、結果は `functionResponse` で返します。Gemini が受け付けない JSON Schema の書き方（`additionalProperties` など）は、変換時に取り除きます。
- 関数呼び出しに ID がない場合は、内部で一意の ID を振って結果と対応づけます。`thoughtSignature` は保存し、次のリクエストでそのまま送り返します。
- Claude で行ったツールのやり取りを Gemini に引き継ぐ場合、署名がないため検証をスキップするダミー署名を付けて送ります。それでも拒否された場合は、そのやり取りをテキストに変換して再送します。

## 開発

```
node --test
```

でテストを実行します（パス制限、トークン認証、Host/Origin チェック、`edit_file` の置換、各プロバイダのメッセージ変換、プロキシの判定、SSE の解析、エージェントのループと承認の流れ）。

### ファイル構成

```
server.js                 HTTPサーバ（ルーティング、認証、ブラウザ向けSSE）
lib/config.js             引数と環境変数
lib/security.js           トークン、Host/Origin、パス解決、伏せ字
lib/http-client.js        上流への HTTPS 接続（プロキシ / CONNECT）、SSE パーサ
lib/google-auth.js        Google サービスアカウントの OAuth トークン取得
lib/tools.js              ツール定義（1か所）と実装
lib/search-worker.js      検索の Worker
lib/gitignore.js          .gitignore マッチャ
lib/diff.js               行差分
lib/agent.js              エージェントループ、承認、コンテキスト圧縮、使用量
lib/providers/anthropic.js  内部形式 ⇔ Anthropic Messages API
lib/providers/gemini.js     内部形式 ⇔ Gemini API
lib/providers/schema.js     JSON Schema → Gemini の Schema
public/index.html         UI（素の HTML/CSS/JS、1ファイル）
test/                     node:test
```
