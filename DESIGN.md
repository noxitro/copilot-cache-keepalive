---
name: cache-keepalive
description: 状態・設定・数字だけの、狭いパネル向けの設定画面
colors:
  paper: "#f3f6f7"
  paper-2: "#e6edf1"
  ink: "#17324d"
  ink-2: "#4b6072"
  rule: "#c9d6de"
  sea: "#2c69a8"
  warn: "#8f5600"
  night-paper: "#0d1823"
  night-paper-2: "#142433"
  night-ink: "#dbe6ee"
  night-ink-2: "#94a9b9"
  night-rule: "#233647"
  night-sea: "#6fb3e3"
  night-warn: "#e5a94f"
typography:
  title:
    fontFamily: "BIZ UDPGothic, Yu Gothic UI, Hiragino Sans, Noto Sans JP, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 700
    lineHeight: 1.4
  body:
    fontFamily: "BIZ UDPGothic, Yu Gothic UI, Hiragino Sans, Noto Sans JP, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.55
  small:
    fontFamily: "BIZ UDPGothic, Yu Gothic UI, Hiragino Sans, Noto Sans JP, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.55
spacing:
  base: "12px"
  edge: "20px"
  section: "24px"
---

# Design System: cache-keepalive

## Overview

右パネル(320〜640px)で、開いて、選んで、閉じるだけの画面。部品の選び方・保存のしかた・知らせの出し方は、GitHub Primer の [Saving](https://primer.style/product/ui-patterns/saving/)・[ActionMenu](https://primer.style/product/components/action-menu/)・[InlineMessage](https://primer.style/product/components/inline-message/) に合わせ、色・書体・角は、このファイルのとおりにする。冷たい白の地に紺の文字と細い罫。暗い配色は反転ではなく、同じ色相の紺地を別に選ぶ。

## Colors

- **sea**: 選択中の印とフォーカスだけ。
- **warn**: 失敗の知らせだけ。節約・増加の数字には色を付けず、言葉で書く。
- **ink / ink-2**: 文字。**rule**: 罫。**paper-2**: 選択肢とボタンに触れた時の地。

## Typography

書体は 1 つ、大きさは 3 段。太字は、今の状態と選択中の項目だけ。数字は桁をそろえる。

## Layout

縦一列、最大幅 480px。操作は、名前と説明を左、部品を右に置く行にして、罫で区切る。順番は、今の状態と理由 → 時間を決めた延長 → 設定 → 数字 2 行(延ばした会話では、前回の延長を足して 3 行)。区切りは余白と罫だけで、カード・影・アイコンは使わない。幅 320px でも 1 つだけ折り返さない。延長のボタンは横に並べたまま、数字は 380px 未満で全部の行を 2 段にそろえる。

## Components

- **ボタン**: 時間を決めた延長だけに使う。枠線だけで、高さ 44px 以上。延長の間は「取りやめる」1 つに入れ替わり、フォーカスもそこへ移る。同じ場所で入れ替わるので、ダブルクリックの 2 回目は受けない。
- **選択肢**: 左に、効く範囲と、保温が何を防ぐかを 1 行ずつ出す。右のボタンに今の設定を出し、押すとメニューが開く。選ぶとその場で保存する(ラジオボタンは、保存のボタンと組にするものなので使わない)。選択肢の説明は 1 行まで、名前で分かるものには付けない。メニューは罫で囲み、影は付けない。
- **注意**: 延長の間だけ、理由の下に別の行で、文字の色(ink)で出す。
- **知らせ**: 固定中・失敗・切断の時だけ、操作した行の中に 1 行で出す。

## Do's and Don'ts

- 状態には理由を 1 つだけ添える。理由が要らなければ出さない。
- 試算と実績は別の行に書く。
- 効く範囲と保温の意味の 2 行のほかに、説明文・見出し・図を足さない。詳しい話は README に書く。
