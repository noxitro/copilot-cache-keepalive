# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

素の HTML / CSS / JavaScript(依存パッケージなし)。拡張が 127.0.0.1 に小さなサーバーを立て、その URL を canvas として返す。

## Users

GitHub Copilot を使う人。設定画面は、コマンドに不慣れな人が主な相手。作業の合間に Copilot app の右パネルで開き、設定を選んで閉じる。

## Product Purpose

待機中にプロンプトキャッシュの期限が切れるのを、AI クレジットの合計が減る見込みの時だけ防ぐ。設定画面の成功は、コマンドを知らなくても「今どうなっているか」「なぜか」が分かり、迷わず切り替えられること。

## Positioning

キャッシュを保つことではなく、合計の節約を目的にする。自分の過去の記録で得と言えない時は動かない。

## Operating Context

- 主な表示先は Copilot app の右パネル(幅 320〜640px)。Copilot CLI では別の窓で開く。
- 設定は端末で 1 つ。開いているすべてのセッションに効く。

## Capabilities and Constraints

- 設定は `auto`(おまかせ)、`on`(オン)、`off`(オフ)の 3 つ。`on` でも 1 回ごとの損得の判定と損失の上限は残る。
- 環境変数 `COPILOT_CACHE_KEEPALIVE` があれば、画面では変えられない。
- 画面はモデルを呼ばない。エージェントが呼べる操作も足さない。
- canvas の API は実験的な機能で、Copilot の更新で動かなくなることがある。

## Product Principles

- 節約できると言えないことを、できるように見せない。
- 選ぶのに要らない言葉や飾りは置かない。
- 計算の見込みと、実際の収支を混ぜない。

## Accessibility & Inclusion

キーボードだけで操作でき、色だけで意味を伝えない。
