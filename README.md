# copilot-cache-keepalive

GitHub Copilot CLI の plugin です。返事を待っている間にプロンプトキャッシュの期限が切れるのを、**AI クレジットの合計が減る見込みの時だけ**防ぎます。

キャッシュを保つこと自体は目的にしていません。保温にもクレジットがかかるので、使い方によっては合計が増えます。そのため既定の `auto` は、手元の過去の使用記録で損得を計算し、黒字と言える時しか動きません。

## 効く人、効かない人

| 使い方 | 見込み(合計クレジットの増減) |
| --- | --- |
| 長い会話を続け、5 分以上の中断がよくある。Claude 系のモデル | **約 13% 減** |
| 同じ使い方で GPT-6.1 Terra | 約 8% 減 |
| 同じ使い方で GPT-6 Luna | 約 3% 減 |
| 1 回の依頼で終わることが多い。`-p` で使う。文脈が短い | ほぼ 0。`auto` は動かない |

上の 3 行は、作者の Claude Code の履歴(約 650 セッション、待機 約 1.2 万件)に Copilot の単価と寿命を当てはめた**計算値**です。Copilot での実際の請求額ではありません。作者の Copilot CLI の履歴では、増減はゼロと区別できませんでした。根拠と計算の限界は [docs/verification.md](docs/verification.md) にあります。

1 回の中断だけを見れば、効果は実測で確かめています。6 万トークンの会話を 7 分半空けた時、保温の費用込みで 0.568 → 0.128 クレジットでした。ただし、戻って来なかった時は保温の分だけ損をします。合計が減るかどうかは、その割合で決まります。

自分の場合にどうなるかは、導入後に設定画面か `/cache-keepalive scan` で確かめられます(モデルを呼ばないので、クレジットは減りません)。

## 導入

必要なもの: GitHub Copilot CLI(1.0.127-1 で確認)。拡張は Copilot CLI の実験的な機能なので、有効にする必要があります。

```powershell
copilot plugin marketplace add noxitro/copilot-cache-keepalive
```

```powershell
copilot plugin install cache-keepalive@copilot-cache-keepalive
```

```powershell
copilot --experimental
```

`--experimental` は設定に保存されるので、2 回目からは不要です。

外す時は次の通りです。

```powershell
copilot plugin uninstall cache-keepalive@copilot-cache-keepalive
```

## 使い方

### 画面で設定する

<img src="docs/settings.png" width="360" alt="設定画面。今の状態、おまかせ・オン・オフの選択、直近 90 日の試算、これまでの実績が並ぶ">

- Copilot app: セッションの canvas の一覧から「キャッシュの保温」を開きます。
- Copilot CLI: `/cache-keepalive` と打つと、別の窓で開きます。

選ぶとその場で保存され、開いているほかのセッションにも効きます。迷ったら「おまかせ」のままで構いません。

### コマンドで設定する

| コマンド | 動き |
| --- | --- |
| `/cache-keepalive` | 設定画面を開き、今の状態とこれまでの収支を出す |
| `/cache-keepalive status` | 画面を開かずに、状態と収支だけを出す |
| `/cache-keepalive scan` | 直近 90 日の記録で、保温していたらいくら増減したかを計算する |
| `/cache-keepalive auto` | 記録で黒字と言える時だけ保温する(既定) |
| `/cache-keepalive on` | 記録による門を外す。1 回ごとの損得の判定と損失の上限は残る |
| `/cache-keepalive off` | 保温しない |

環境変数 `COPILOT_CACHE_KEEPALIVE` に `on` / `off` / `auto` を入れると、設定より優先します。その間は、画面でもコマンドでも変えられません。

画面の「おまかせ」は `auto` です。`auto` が保温するのは、次の 3 つがそろった時です。

- 期限の近くまで続いた待機が 20 件以上ある
- 過去の記録での差し引きが黒字
- 赤字になる確率の見積もりが 10% 未満

## 仕組み

1. 応答が終わったら、キャッシュの期限の 30 秒前にタイマーを置きます。
2. 時間が来たら「戻って来る割合 × 冷えた時の損 − 保温の費用 × 1.25」を計算します。正でなければ、そこで終わりです。戻って来る割合は、自分の過去の待機から数えます。
3. 正なら、短い一言を送ります。キャッシュ全体が安い単価で読まれ、期限が延びます。
4. その一言と返事を、会話の履歴から消します。
5. 次の期限の前に、2 から繰り返します。

止まる条件は次の通りです。

- 直近 7 日の「使った額 − 取り戻した額」が 5 クレジットに達した
- 保温がキャッシュに当たらなかった(その待機で停止。2 回続けばそのセッションで停止)
- モデルの変更、会話の圧縮、期限切れ、未処理の依頼がある
- Copilot CLI 自身がすでに期限を延ばしていた

## 対象外と制限

- **ツールの実行中は保温できません。** 5 分を超えるビルドなどの間に切れる分は、この plugin では防げません。
- Gemini など寿命が分からないモデル、自分の API キーを使うモデル(BYOK)、plan / autopilot モードは対象外です。
- 保温は本物の依頼として送られます。ほかの拡張やフック、完了の通知が、そのたびに動くことがあります。
- 保温の最中に続きを打つと、保温のやり取り(数十トークン)が履歴に残ることがあります。
- 過去の記録は Copilot CLI 内部のファイル(`session-store.db`)から読みます。公開された仕様ではないので、更新で読めなくなることがあります。その時 `auto` は保温しません。
- 設定画面は、Copilot CLI に SDK でつないで、開くことと保存されることを確かめました。Copilot app と CLI の対話画面での見え方は、まだ確かめていません。VS Code は未確認です。
- 設定画面(canvas)を使える環境では、モデルに渡る canvas の一覧の分だけ、依頼ごとの入力が増えます。ほかの canvas があれば約 40 トークン、これが最初の 1 つなら約 530 トークンです(実測。ほとんどはキャッシュから安く読まれます)。
- Copilot CLI 本体にも、キャッシュの寿命を調整する実験的な機能の名前が見つかっています。本体が対応したら、この plugin は要らなくなります。

## 記録の置き場所

`~/.copilot/cache-keepalive/` に、設定(`config.json`)と保温の収支(`ledger.jsonl`)を置きます。収支の記録には時刻、セッション ID、モデル名、トークン数、金額だけを書き、会話の本文は書きません。外部への送信もしません。

## 開発

```powershell
npm test
```

依存パッケージはありません。Node.js 22.13 以上で動きます。

| ファイル | 役割 |
| --- | --- |
| `extensions/cache-keepalive/policy.mjs` | 保温するかどうかの判定 |
| `extensions/cache-keepalive/replay.mjs` | 過去の記録での損得の計算 |
| `extensions/cache-keepalive/history.mjs` | 使用記録の読み取り |
| `extensions/cache-keepalive/controller.mjs` | 送信、履歴からの削除、安全装置 |
| `extensions/cache-keepalive/ledger.mjs` | 収支の記録 |
| `extensions/cache-keepalive/panel.mjs`、`ui/` | 設定画面 |

## ライセンス

[MIT](LICENSE)
