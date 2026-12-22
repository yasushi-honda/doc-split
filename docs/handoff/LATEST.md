# ハンドオフメモ

**更新日**: 2026-12-22(kanameone相談③の修正をkanameoneへ反映、⑤の計画承認と本番調査。結果は冒頭の節。同日、#1259の修正も反映・クローズ済み)

**以前の更新**: 2026-12-16(**kanameone相談①〜⑤の対応: ①②検索の完全一致優先(PR #1257)・④分割元の表示(PR #1256)・⑤CSV取込の文字コード/元の表記保持(PR #1264)を全てkanameoneへ反映済み、③は先方の返信待ち**。結果は冒頭の節)。2026-12-14(**kanameoneのlifecycle反映後の確認とdivergent backlog解消の確認を完了(PR #1253)**。結果は「2026-12-14の読み取り確認」の節)。2026-12-07(**kanameoneへ`ocr-checkpoints/`のlifecycle適用、divergent claim 2件の解決、classifyのログからフォルダ名を除去(PR #1250・#1251)**。結果は冒頭の節)。2026-12-02(**長尺PDF(57ページ)のOCRが900秒で打ち切られ完了しない問題を、ページ単位の途中保存と自主中断で修正し(ADR-0033、PR #1241・#1242)、dev実測(71・160ページ)・kanameone反映まで完了**。結果は冒頭の節。2026-12-01: **kanameoneの本番稼働を読み取りで確認し、Issue #1238を誤検知としてクローズ**。結果は冒頭の節。2026-11-14: **`processocr_stalled`アラートの誤発火(リビジョン切替で旧系列だけ欠落と判定)の原因を特定し、テンプレート修正(PR #1235)をマージ、dev・kanameoneのポリシーへ適用済み**。2026-11-13: **利用者Bの書類42件を契約中のマスターへ付け替え済み(決裁者の承認・独立再読み取りで確認)。CSV取込の二重登録の修正(PR #1231)をマージし、devの実画面確認・kanameone反映まで完了**。2026-11-12: 複数名が載るFAXの手動複製ボタンを実装し、PR #1227をマージ、dev検証・kanameone反映まで完了。利用者Aの同姓同名マスターを統合。マニュアル・アプリ内ヘルプを更新(PR #1228)。利用者Bで「契約終了のマスターに契約中の方の書類42件が紐づき一覧に出ない」原因を特定し、契約終了の非表示ルールを修正(PR #1229、kanameone反映済み)。利用者Bの書類の付け替えは2026-11-13に実施。先方が仕様案と同姓同名の進め方を了承し、同姓同名の確認にも回答。以前の更新は各節と`docs/handoff/archive/`を参照。直近: 2026-11-11 仕様案と調査結果の送付、2026-11-05 向き補正の対照実験、2026-11-04 FAX帳票の向き補正をkanameoneへ反映)

## kanameone相談③の修正と、⑤(旧字体表示)の計画・本番調査(2026-12-22、PR #1271・#1272)

### 1. 相談③(事業所マスターの検索): 不具合を修正し、kanameoneへ反映
- 原因: マスター一覧の行の`key`と、削除・編集の対象指定に名前を使っていた。同名があると検索語を変えたときに行が消え残り、削除・編集は1件目に当たる可能性があった。
- PR #1271(`9d7cf4a5`): 書類種別・事業所・ケアマネをドキュメントIDで指定。emulatorとdevの実画面で確認し(devのテスト用2件は削除済み)、2026-12-22 17:42以降にkanameoneのHostingへ反映(run `51013491111`)。配信物の文言を照合。本番の画面は操作していない。
- 挙動の変化: 書類詳細の「この表記を記憶」が書類種別でも働く。
- 未対応の既存課題: 削除、利用者の編集、別表記の保存は、失敗しても画面に出ない。

### 2. 相談⑤(旧字体): 計画承認と本番調査
- 決定と段階、調査の件数は`docs/adr/0034-customer-official-name.md`。
- PR #1272(`9c05bb95`): 読み取り専用の調査スクリプトを追加し、kanameoneで実行。

### 3. 先方への返信
- ③(本日修正、再読み込みの依頼)と⑤(進め方を検討中、当面は画面で名前を旧字体に直さない依頼)の返信案を提示し、decision-makerが「このまま送る」を選択。**送付の完了は未確認**。

### 4. その他の確認と学び
- `processocr_stalled`の本番確認(PR #1235、下の条件待ち11番)は完了。修正後にリビジョンが2回切り替わり(12-02 15:37、12-15 18:21 JST)、新規インシデントは0件。
- `ops-script-redirect.sh`は、ファイルに書く文面の実行例にも反応してBashを止める。該当するファイルは作成ツールで書く。
- `/deploy`の反映前の条件(devの実画面確認)を満たさずに反映の承認を求めた。承認を求める前に手順を読む。

### 5. Issue Net
Close 0件、起票0件、Net 0件。新しい不具合2件(相談③と削除・編集の対象違い)は同じセッションで修正したため起票していない。

## 次のアクション(2026-12-22 夜の時点。下の「次のアクション(2026-12-22)」の後継)

### 即着手タスク
| # | タスク | ROI | 工数の目安 | 完了条件 | 関連 |
|---|---|---|---|---|---|
| 1 | ADR-0034のPR2(正式表記の欄の追加と収集) | 先方の希望への本体対応。CSVの再取込を依頼できるようになる | 半日程度(レビュー込み) | テストPASS、dev実画面で確認、kanameone反映(反映は番号単位の承認) | `useMasters.ts`、`CsvImportModal.tsx`、`shared/types.ts` |

### 条件待ち
| # | 項目 | trigger | 充足時のタスク | 確認方法 |
|---|---|---|---|---|
| 1 | 相談③の解消確認 | 先方の返信 | 解消していなければ原因を再調査 | 返信 |
| 2 | 先方へのCSV再取込の依頼 | PR2のkanameone反映 | 依頼文を作り、取込後に調査を再実行して件数を確認 | Actionsの`audit-customer-official-name` |
| 3 | Deploy Cloud Functions / Firestore Rulesの初回実行確認 | 次の反映時 | 失敗したらNode 22と`firebase-tools@16`を疑う | `gh run list` |

以前からの条件待ちは、下の各節の表を参照(11番の`processocr_stalled`は完了)。

### 却下候補(記録のみ)
- 削除・利用者の編集・別表記の保存の失敗を画面に出す(既存課題。起点の指示なし)
- 名前IDの事業所を改名すると、書類の`officeId`参照が追随しない(以前からの挙動。起点の指示なし)

### 同根再発スキャン
名前を識別子に使う箇所が原因の不具合は、同名の利用者・事業所の対応で過去にも起きている(下の条件待ちの「氏名で1件に畳む箇所の棚卸し」)。今回はマスター画面の3一覧を直した。詳細画面の別表記学習、PDF分割の利用者の特定は、名前で引いたまま(ADR-0034のPR3で扱う範囲を含む)。

## 最終結論
✅ セッション終了可。OPEN PRはこのhandoffのPRのみ(マージ後0件)、未コミットは`.serena/project.yml`のみ(開始時から)。即着手1件(ADR-0034のPR2)は次のセッションで開始する。

## 書類一覧の絞り込みと並べ替えのインデックス不足(#1259)をkanameoneへ反映(2026-12-22、PR #1266・#1267)

### 1. 不具合と修正
- 画面の組み合わせ432通りをdevで読み取りクエリにより実測し、修正前は294通りが失敗(Issueの「登録日の期間+書類日付順」より広かった)。
- PR #1266(`090a9bf2`): 登録日・書類日付の並べ替え用に複合インデックス16本を追加。ファイル名・利用者名・事業所・ステータスの並べ替えは、書類種別・担当CM・期間の絞り込み中は無効(ステータス列は成功する一部の組み合わせも含め一律無効、決裁者が選択)。
- 確認: devは画面で使える168通りが全成功、実画面で再現手順がエラーなし。kanameoneは反映前に168通り中48通りが失敗していたことを実クエリで確認し、インデックス反映後13:00 JSTに168通り全成功(書類IDを最大1件取得するだけのクエリ)。その後Hostingを反映(run `50968206713`)、配信中のバンドルに新文言があることを確認。本番の画面は操作していない。
- タッチ端末・狭い画面では無効の理由(マウスを重ねた説明)が出ない。未確認。
- **#1259はクローズ済み**(2026-12-22、決裁者の承認後)。

### 2. CIの失敗の修正(PR #1267、`f49d78b2`)
- `firebase-tools` 16(2026-12-17公開)がJava 25未満とNode 20を非対応にし、版指定なしで入れていたCIがrulesテストで停止。CIをJava 25、デプロイ系workflowをNode 22にし、`firebase-tools@16`に固定。
- 変更後に実行したworkflow: CI、Deploy(dev)、Deploy Firestore Indexes、Deploy Firebase Hosting。**Deploy Cloud FunctionsとDeploy Firestore Rulesは未実行**(次回の反映時が初回)。

### 3. 学び
- **複合インデックスは一覧の状態が`READY`でも、クエリが「currently building」で失敗する時間がある**(devで観測)。インデックス→画面の順で反映し、実クエリが通ることを確認してから画面を出す。
- devの自動デプロイは`firebase deploy --force`のため、mainに無いインデックスは削除される(ブランチから先にdevへ入れた分は一旦消える)。
- `functions`のテストはNode 26ではmochaが起動せず、commit後のhookが失敗を出す。`PATH=/opt/homebrew/opt/node@20/bin:$PATH`で実行する(今回2717件PASS)。

### 4. Issue Net
Close 1件(#1259)・起票0件、Net 1件。

## 次のアクション(2026-12-22)

### 即着手タスク
なし(先方の返信と決裁者の判断待ちのみ)。

### 条件待ち
1. **Deploy Cloud Functions・Firestore Rulesの初回実行の確認** → trigger=次にfunctions/rulesを反映するとき。失敗したらNode 22・`firebase-tools@16`を疑う。
2. 以下は2026-12-16から継続: 先方の③の返信/先方の⑤の返信/変換表の拡張(決裁者の`summary4.md`確認)/後始末(`~/Downloads/漢字相違一覧.csv`の削除、ADC revokeの要否。ADCは2026-12-22時点でも有効)。`scripts/.synth-bench1.ids`は同日削除済み(devの該当書類は0件。#1262で作成IDが要る場合は`synth-bench1-00000`〜`synth-bench1-03199`で再現できる)。詳細は下の「kanameone相談①〜⑤」の節と、この文書の履歴(2026-12-16版)。

### 却下候補(記録のみ)
- 無効な列の理由をタッチ端末でも表示する/ステータス列の一部有効化。
- DocumentsPageの並べ替えの結線テスト(レビューの提案、未実施)。
- 他のworkflowのNode 20更新(`health-report`・`scheduled-audit`・`run-ops-script`等)。
- 以前の節の却下候補は継続。

## 最終結論(#1259の時点)
✅ **セッション終了可** — OPEN PRはこの文書のPRのみ、即着手0件。同根再発スキャン: 同じ層の連続修正なし。対症療法判定: 該当なし(インデックス不足を実測で特定し、実クエリで解消を確認。CIは外部の版変更が原因と確認)。


## kanameone相談①〜⑤の対応(2026-12-14〜16、PR #1256・#1257・#1260・#1261・#1264)

### 1. 対応状況(いずれもdev検証→kanameone反映の順。本番の画面は操作していない)
- **①②「ピース」「クリニック」で関係のない書類が出る**: PR #1257(検索を完全一致優先)。kanameoneへ2026-12-15反映(タグ`release-kanameone-20261215-search-split`@`cd6b0541`、Functions→Hosting)。
- **④分割元も表示**: PR #1256。同日反映。反映前の件数集計は`scripts/preflight-search-counts.ts`(PR #1261、Run Operations Scriptの選択肢)。走査上限の測定用に`scripts/synth-search-load.js`(PR #1260、dev専用の合成データ)。
- **⑤カイポケCSVの漢字の相違**: PR #1264(`b2fd96ab`、Issue #1263を修正)。kanameoneのHostingへ2026-12-16反映(run `49675464079`)、配信中のバンドルの新文言を`curl`で照合済み。
  - 原因(集計は概数、Gemini経由): 90行のうち約74%は、現行33字の`GAIJI_MAP`を通すと一致する(澤→沢・惠→恵・邉→辺・廣→広・國→国・髙→高)。取込が名前を新字体で保存し元の表記が残らないのが原因。残り約26%は同じ読みの別字(約12)・変換表にない旧字体や異体字(約5)など。外字(私用領域)・置換文字・IVS・補助漢字の行は0件。
  - 変更: 文字コードはUTF-8を厳密に判定(置換文字があってもShift_JISへ読み直さない)、UTF-16(BOM付き)対応、外字・置換文字は取込画面で警告。元の表記(旧字体)を別表記に保持(上書きは既存の別表記を消さず、追加のときは他人の別表記を引き継がない、完全一致でも原表記が未登録なら取込対象に残す)。NFKCで形が変わる表記(半角カナ等)は別表記に足さない(OCR照合の割り当てを変えないため)。
  - **既知の制約(未対応)**: UTF-8としてもShift_JISとしても読めるバイト列はUTF-8扱い/空欄の別表記セルは取込前の別表記から配列を作り直す(同一取込内の別行の変更を上書きしうる)/取込プレビューに保存時の別表記が出ない/警告の件数はCSVの物理行。
  - レビュー: codex 2回(上限)・Claude系3エージェント。ローカルのエミュレーターで修正後の取込画面を実画面確認(合成データ。devの実画面ではない)。
- **③事業所マスターが、kaname側の1名のPCで検索できない**: 未解決。そのアカウントの権限は「管理者」(設定のユーザー管理で確認、同じメールの重複行なし)で、仕様上は使える。マスター画面は`AdminRoute`で管理者のみ。残る可能性は、別アカウントでのログイン・古い画面(PWAの`autoUpdate`)・「検索できない」の意味の違い(画面が開けない/検索結果が出ない)。先方へ、画面右上のメールアドレス入りのスクリーンショットと再読み込みを依頼した。**`users`のドキュメントIDはログイン時のuidと一致する必要があり、「ユーザー追加」はランダムIDで仮登録する(`useSettings.ts`の`addUser`)点は未検証の疑い**(今回の一覧では重複行なしで証拠なし、Issue化していない)。

### 2. 先方への返信(2026-12-16、決裁者が送付済み)
①〜⑤をまとめた1通。質問は、③=スクリーンショットと再読み込み、⑤=相違に気づいた画面と、旧字体に合わせるか新字体のままか、の計3つ。

### 3. 起票・クローズ(Issue Net)
- Close: #1263(PR #1264で修正、手動クローズ)。起票: #1258・#1259・#1262・#1263(2026-12-15〜16)。Net: セッション全体で起票4・Close1。#1258(`deleteDocument`が分割済みを拒否)・#1259(dev上の登録日範囲+書類日付の並び替え用インデックス不足)・#1262(dev検索索引の合成書類の残骸)は未対応。

## 2026-12-16時点の条件待ちの詳細(現在の一覧は冒頭の「次のアクション」)

### 条件待ち
1. **先方(kaname)の③の返信** → trigger=返信。内容に応じて、別アカウント/古い画面なら案内のみ、画面が開けない/検索結果が出ないなら再現して原因調査。閲覧専用の画面が望まれた場合のみ設計(編集不可・閲覧と検索のみ。Firestoreのreadルールは既にホワイトリスト全員に許可)。
2. **先方の⑤の返信(相違に気づいた画面・旧字体に合わせるか)** → trigger=返信。「旧字体に合わせたい」なら案2(元の表記の表示面)を検討、「新字体のまま」なら変換表の拡張(案1)を検討。
3. **変換表の拡張(案1)** → trigger=decision-makerがCloud Consoleで`summary4.md`(変換表にない旧字体・異体字のペア)を確認し、足してよい字を決めた後。着手前に、kanameoneの実データで「拡張で同じ名前に畳まれるマスターの組」(フリガナ・別表記を含む)の件数を、公開ログに名前を出さない件数集計で確認する(CLAUDE.md「既存データへの新規ゲート」)。
4. **decision-maker側の後始末**: `~/Downloads/漢字相違一覧.csv`のローカル削除(バケットは1日で自動削除)、`gcloud auth application-default revoke`の要否(`scripts/.synth-bench1.ids`は2026-12-22に削除済み)。

### 却下候補(記録のみ。decision-makerの明示指示があるまで着手しない)
- 「ユーザー追加」のID不一致の修正(未検証の疑い、今回は証拠なし)。
- 「新しい版があります」の更新通知(キャッシュ対策)。
- 取込プレビューに保存時の別表記を出す、空欄の別表記をarrayUnionで追記する(codex指摘のP2、今回は制約として記録)。

## kanameoneのlifecycle適用・divergent claim 2件の解決・classifyのログのPII対策(2026-12-07、PR #1250・#1251)

### 1. kanameoneへ`ocr-checkpoints/`のlifecycleを適用(ADR-0033の手順、決裁者の番号単位の承認後)
- devのプローブ(`lifecycle-probe`側が通常の一覧から消えてソフト削除側に見え、`ocr-checkpoints-control`側が残る)で接頭辞の境界を確認してから適用した(読み取り)。
- 適用前のkanameoneバケットにlifecycleは無く(置換なし)、ソフト削除は7日。`scripts/storage-lifecycle/ocr-checkpoints.json`を機械検証(ルール1件・`age`=1・`matchesPrefix`=`ocr-checkpoints/`のみ)してから`gcloud storage buckets update --lifecycle-file`で適用。適用後の`describe`でルール1件・ソフト削除7日の不変を独立に確認。`--project`・`--account`を明示したためシェルの gcloud 設定は変わらず、「devへ戻す」操作は不要だった。
- **未実施**: 反映は最大24時間のため、`processed/`などが消えていないことの読み取り確認は反映後(条件待ち1)。`setup-tenant.sh`への組込みも未対応。ADR-0033の「適用状況」はPR #1251で更新済み。

### 2. `claim_divergent_backlog_stale`アラート(kanameone、12-05 23:43 UTC発火)→ divergent 2件を解決
- 原因: 日次の`driveFolderClaimDivergentSweep`が、3日以上未解決のdivergent claim 2件(件数は12-02の初回検知から2件のまま)を検知。2件とも`parents-mismatch`で、実体のフォルダはゴミ箱に無く、期待する親の2段下にあった(`inspect-drive-items`、ID単位・名前なし)。**12-02に発生した原因(誰が・いつ移動したか)は未調査**。
- **ローカル実行の落とし穴(私の案内の不備)**: ローカルで`classify-drive-claim-divergence`を実行したところ、シェルの`GCLOUD_PROJECT=doc-split-dev`が残っていて、Drive認証のSecretをdevのプロジェクトから取得し、kanameoneのフォルダを404(`actual-folder-unreachable`)と誤判定した。`GCLOUD_PROJECT`・`GOOGLE_CLOUD_PROJECT`・`FIREBASE_PROJECT_ID`を対象プロジェクトに揃えて再実行したら正しく判定された(書き込みはなく、誤った分類結果は破棄)。**教訓: Secret Manager経由でDrive認証を取るスクリプトをローカルで実行するときは、`GCLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT`を対象環境に揃える**。
- **公開ログのPII対策(PR #1250、`4eb90ee1`)**: `buildDivergencePlan.ts`が見出しログにDriveフォルダ名(利用者名等)を出し、リポジトリは公開のためActions経由だと実データ名が公開ログに残る状態だった。ID・reasonのみに変更し、「logコールバックにフォルダ名を渡さない」統合テストを追加(Red→Green、統合11件・scripts単体1001件PASS、CI success)。
- **解決(SOP: Actionsのclassify→dry-run→本実行)**: classify(run 47717730474)で2件とも自動解決候補(`restore-expected`、直下の子entry 13件・8件、claimグラフ衝突0)。決裁者がdry-run(run 47718153160、error/drift 0)を番号単位で承認後、本実行を番号単位で承認。`execute-drive-claim-resync --execute --requeue`(run 47718555554): executed=2、requeue成功2件・再度error 0件、rollback manifest(2件)をartifactに保存(90日)。**実行後にclassifyを再実行(run 47718828725)し、divergent 0件を独立に確認**。書類2件の`driveExportStatus`が`exported`へ遷移したかは直接読んでおらず、requeueの成功ログまでの確認。
- 先方のDriveでフォルダ2つを元の位置(期待する親の直下)へ戻した。先方が意図して整理した配置だった可能性は残る(未確認。決裁者は先方への確認なしの本実行を選択)。

### 3. ローカルのADC
- `gcloud auth application-default login`で取得し、作業後に`revoke --quiet`で失効済み(`--quiet`なしだと非対話で失敗する)。

## 2026-12-14の読み取り確認(kanameone、書き込みなし・件数のみ。条件待ち2件を完了)

- **lifecycle反映後の確認**: ルール1件(`ocr-checkpoints/`のみ)・ソフト削除7日は不変。`ocr-checkpoints/`は12-07〜12-14に毎日ソフト削除(計255件)で動作。`processed/`・`original/`にも12-07以降のソフト削除が38件あり、全件が現存しない削除。lifecycleの対象外で、日付が`deleteDocument`の実行日と一致するため書類削除によるものと考えられるが、Storage監査ログが無効で主体は直接確認できていない(状況証拠)。結果はADR-0033に追記済み(PR #1253)。
- **`claim_divergent_backlog_stale`の解消**: `divergent backlog stale`が出たのは12-06 23:39 UTCの1回のみ(解決前)。12-07以降は日次sweepが12-13まで毎日走り、該当文言は0件。解消を確認。

## cocoroの課金が続いているかの調査(2026-12-14、読み取りのみ・変更なし)

先方(cocoro)の担当者から「Google Cloudの請求が6月頭は数百円、10月頭は約4,000円、11月は約7,000円。解約してよいか」と連絡があり、停止後の課金源を調べた。**請求額そのものは見られていない**(請求アカウントを読む権限がなく、Billing Consoleも未確認)。

- **請求の紐付け**: cocoroのGCPプロジェクトは請求アカウントに紐付いたまま(`billingEnabled: true`)。
- **課金源になりにくいもの(確認済み)**: Cloud Schedulerは5ジョブとも`PAUSED`。Cloud Runのリクエストは過去7日で0件。`paddle-ocr`・`sarashina-summary`のCloud Runは削除済み。Compute Engineのインスタンス・固定IPは0件。
- **残っていて少額の課金が続きうるもの**: Firestore(書類1,923件)、Storage本体(約207MB)、ビルド用バケット(約44MB)、Artifact Registry(約800MB)、Secret Manager(6件)、Cloud Functions 26個(呼ばれなければ課金なし)。
- **見落としやすい点**: **Firestoreのネイティブバックアップが4月から動き続けている**(日次7日保持+週次8週保持、15世代が現存、最新の失効日は2027-02-07)。データ量が小さいため少額の見込みだが、実サイズは未取得。
- **説明がつかない点**: 先方の「11月約7,000円」は、今のリソースでは説明できない。10/26の停止前の利用(10月分)が11月に請求された可能性が高いが、**推測で未確認**。
- **先方への返信(決裁者が送付済み)**: 「解約は少し待ってほしい(今解約すると書類データが見られなくなる可能性)」「Billing Consoleの『レポート』(11月以降)のスクリーンショットをお願いしたい」と依頼した。
- **注意(私の説明の不備)**: 最初に「ごく少額のはず」と断定したが、確認できたのは課金源が減っていることまでで、請求額は未確認だった。断定せず「見込み」と書くこと。

## 次のアクション

### 即着手タスク
- なし(executorとして今すぐ進められる作業はゼロ。下はすべて時間経過・指示待ち)。

### 条件待ち(明示trigger付き)
| # | 項目 | trigger | 充足時のタスク |
|---|------|---------|--------------|
| 1 | `setup-tenant.sh`へのlifecycle組込み | 新規クライアントの納品、または決裁者の指示 | ADR-0033の手順を組み込むPR |
| 2 | 先方(かなめ様)の返信・「顧客」表記の残り・分割の操作性 | 先方からの連絡 | 内容に応じて対応 |
| 3 | 46ページ超の書類の流入確認 / 待ち行列の公平性 | 長尺書類の流入 / yieldした書類が後続を待たせる事象 | `ocrYield`・`ocrResume`のログ確認 / 別PRで判断(ADR-0033) |
| 4 | cocoroの請求内訳の確認(解約するか、データを残すかの判断材料) | 先方からBilling Consoleのレポート(11月以降、月別・サービス別)のスクリーンショットが届く | 11/1以降の日別料金がほぼ0円か、11月分の内訳(サービス別)を確認。0円に近ければ残りは保管料のみ。そうでなければサービス名から追加調査。解約・プロジェクト削除は決裁者と先方の判断(削除前にデータの書き出しが必要) |

### 却下候補(記録のみ)
- 12-02のdivergent発生原因の調査(誰がいつフォルダを移動したか): 起点指示なし。SOPの「月間3件超で根本原因レビュー」の基準に達した場合、または決裁者の指示があれば着手。
- `execute-drive-claim-resync`のrequeue時エラー文言(`error="..."`)にフォルダ名が出ないかの確認: 起点指示なし(今回は選択されなかった)。
- Issue #901・#956・#238: 起点指示なし。cocoro関連の再開・デプロイ: 2026-10-26に再開しないと決定済み。

### Issue Net変化
- Close 0件・起票 0件・Net 0(今回はIssue起票なし。PR #1250・#1251のみ)。

### 最終結論
✅ **セッション終了可** — OPEN PRゼロ(本ハンドオフPR除く)・Git clean・即着手0件・条件待ち5件(いずれも時間経過か指示待ち)。残留プロセスなし。同根再発スキャン: 候補0件(#1250はログのPII対策で、症状の遮断ではない)。対症療法判定: 該当なし(divergentの解決はSOPに沿ったデータ復旧。**発生原因は未調査**で、これは却下候補に記録)。

## 長尺PDFのOCRを複数tickにまたいで完了させる(2026-12-02、ADR-0033、PR #1241・#1242、dev実測済み・kanameone反映済み)

### 発端と原因
- 2026-12-02 01:23 UTC、kanameoneで`processocr_request_timeout`が発火(メールで通知)。**57ページのPDF1件の処理中に、`processOCR`が900秒で打ち切られた**。PaddleOCRは1ページ11〜35秒で、900秒では約46ページまでしか進まない。
- 原因: ページループが結果をメモリに積むだけで、保存は全ページ完了後の1回だけだった。打ち切られた書類は、再試行のたびに**1ページ目から**処理し直す(01:30 UTCの再試行でも1ページ目から始まったことをログで確認)。約46ページを超える書類は、処理が遅い日には完了しない。`rescueStuckProcessingDocs`が`retryCount`を毎回+1するため、5回目で`error`になりうる。
- 該当の57ページの書類は、その後の再試行で(ページ処理が速いときに)900秒に収まって`processed`になった(`retryCount`は2)。**救済は不要だった**。同じ問題は、長い書類で処理が遅い日に再発しうる。

### 対応(A+B。決裁者が方針を選択)
- **PR #1241**(`6ecd5fd4`): 8ページ以上(500ページ以下)のPDFは、1ページごとに`ocr-checkpoints/{docId}/{ocrRunId}/p{N}.json`へ保存し、再claim時に保存済みページの次から再開する。tickの時間予算が尽きたら(残り360秒未満はclaimしない、終了300秒前までに新規ページへ着手、60秒前にPaddleOCR呼出しを打ち切る)`pending`へ戻す(`retryCount`は消費しない)。詳細・状態遷移図・既知の制約は`docs/adr/0033-long-pdf-multi-tick-ocr.md`。
- **PR #1242**(`c89a449f`): ページ進捗ログ`Processing page N/total`の復元(#1241のループ切り出しで消えていた)。
- 品質ゲート: `codex review`を2回(合計10件の指摘、P1の1件=待ち行列の公平性を除き全て修正)、`pr-review-toolkit`3種+`evaluator`(判定APPROVE)、commit後の自動セキュリティレビュー(「進捗なしのyieldが`retryCount`を消費せず続くlivelock」を指摘→yield条件を「このrunで1ページ以上前進」に戻した)。

### 検証
- 単体2,702件・統合53件PASS、CI全PASS。
- **devの実測(2026-12-02、実画面からのアップロード、合成PDF)**:
  - 71ページ: 64/71で`ocrYield`→次のtickで`resumedFromPage: 64`→`processed`(2 tick)。
  - 160ページ: 66/160→133/160で`ocrYield`、66・133ページ目から再開→`processed`(3 tick)。
  - いずれも504/499 0件、ERRORログ0件、`retryCount`未設定、`ocr-checkpoints/`の残存0。
  - devには検証用の書類(元2件と、FAX自動複製の複製)が残っている(未削除)。
- **kanameone反映(2026-12-02 06:37 UTC、`/deploy kanameone --functions`、run `46825348910`)**: `processOCR`が`processocr-00098-qin`→`processocr-00099-jun`、`deleteDocument`も更新。新リビジョンでtick正常完了・ERROR 0件・504/499 0件(読み取りのみ。本番の画面操作はなし)。timeout 900秒・concurrency 1は従来どおり。

### 12-01の記述の訂正
- 12-01に「`processOCR`の900秒timeout 4件は、キュー待ちのまま実行されなかったtickの打ち切り」と書いたが、**12-02の発火は実行中の打ち切り(57ページの書類)だった**。12-01の4件が同じ原因だったかは、リクエスト単位の直接確認ができておらず**未確認**。次の節の「キュー待ち」の記述は、確定ではなく仮説として読むこと。

### 判断待ち・未実施(1は完了済み)
1. **監視アラート説明文の本番反映(2026-12-02、完了)**: `processocr_request_timeout`の説明文(`alert-processocr-request-timeout.yaml`)を、dev・kanameoneの既存ポリシーへ反映した(cocoroは停止中のため対象外)。**`gcloud alpha monitoring policies update <policy> --documentation-from-file=<説明文> --documentation-format=text/markdown`で説明文だけを差し替えた**(`--policy-from-file`は書かなかったフィールドを消すため使わない。11-14の手順ミスを避けられる)。更新前に現行定義(`describe`のJSON)を退避し、更新後に`describe`で比較: **差分は`documentation`のみ**(`name`・`displayName`・`enabled`・`combiner`・`alertStrategy`・`userLabels`・`notificationChannels`・`conditions`は全て一致)。dev→kanameoneの順、kanameoneは決裁者の番号単位の承認後。検知・通知の動作には影響しない。`setup-log-based-metrics.sh`は既存ポリシーを変更しないため、今後の説明文だけの変更も同じ手順で反映する。
2. **バケットのlifecycle**(2026-12-02、dev適用済み・kanameone未適用): 取り残されたcheckpoint(OCR本文を含む)の恒久削除のため、`scripts/storage-lifecycle/ocr-checkpoints.json`(`age`=1日、`matchesPrefix`=`ocr-checkpoints/`のみ)を、**dev**の`doc-split-dev.firebasestorage.app`へ適用した(`gcloud storage buckets update --lifecycle-file`。適用前に既存のlifecycleルールが無いことと、`matchesPrefix`の存在を機械的に検証、適用後に`describe`で確認)。公式ドキュメントで、`matchesPrefix`が使えること・`age`は日数・削除は非同期(設定の反映に最大24時間)・ソフト削除(7日)有効なバケットでは削除後も7日間復元可能、を確認。**kanameoneへの適用の前提(正例の確認)**: devのバケットに合成の試験用オブジェクト2つを置いた(2026-12-02 07:40 UTC作成。`ocr-checkpoints/lifecycle-probe/probe.json`=削除されるはず、`ocr-checkpoints-control/probe.json`=接頭辞の境界の対照で残るはず)。**2026-12-03の夜以降**に、前者が通常の一覧から消え(`gcloud storage ls --soft-deleted`で復元可能な状態として見える)、後者が残っていることを確認する。「`processed/`などが消えていない」だけでは、削除がまだ走っていない段階でも通るため(codex review指摘)。確認できたら、決裁者の番号単位の承認後にkanameoneへ適用する(`matchesPrefix`の抜けはバケット全体の削除につながるため)。手順はADR-0033の「適用手順」を参照(環境の切替・検証・戻しを含む)。新規クライアントの納品(`setup-tenant.sh`)への組込みは未対応。
2b. **ドキュメント・ヘルプの反映(2026-12-02、PR #1246、完了・dev/kanameone反映済み)**: `docs/context/monitoring-setup.md`(`processocr_request_timeout`の前提を更新)・`docs/context/error-handling-policy.md`(§5.3に自主中断(yield)と`retryCount`・rescueの関係を追記)・`docs/architecture.md`(OCR処理フロー図に途中保存・再開・yieldを追記)と、`HelpPage.tsx`(ページ数の多い書類は完了まで十数分以上かかりうる旨を2箇所に追記)を更新。ヘルプはローカルvite(devの認証)で実画面を確認(デスクトップ幅・390px幅、コンソールエラー0件)、`ui-verified`付与後にマージ(`222690fe`)。devはmainのpushで自動デプロイ、kanameoneは`Deploy Firebase Hosting`(run `46856676109`)で反映し、配信中のバンドル(`index-DDg4Q-mO.js`)に新文言があることを確認(本番の画面操作はなし)。**続けて PR #1248(`f23fe70d`)で、GitHub Pagesのマニュアル3本(`docs/operation/admin-guide.md`(処理間隔の注記と「処理中のまま進まない」の節に「まず確認」を追加)・`docs/operation/user-guide.md`・`docs/operation-guide.md`)にも同じ注記を追加。Pagesのbuild成功と、公開中の3ファイルに追記があることをcurlで確認済み。** **未更新(意図的)**: `docs/context/delivery-and-update-guide.md`と、`scripts/setup-tenant.sh`へのlifecycle組み込み。**2の正例確認(2026-12-03夜以降)の後**に、kanameone適用と同じPRで行う。組み込み先は`setup-tenant.sh`のStorage CORS設定の直後(Step 5末尾、約830行目)で、`STORAGE_BUCKET`確定済み・失敗時は`log_warn`で手動コマンドを表示して続行する形(CORSと同じ)。新規テナントのバケットには既存lifecycleがないため置換の心配は小さいが、適用前に既存ルールの有無を確認して、あれば上書きせず警告する。cocoroは対象外。
3. **待ち行列の公平性**: pendingの取得は`processedAt`昇順の先頭5件のため、yieldした書類が次のtickでも先頭で再開され、完了まで後ろの書類が待つ(例: 500ページ×35秒で約5時間)。従来は完了しない同じ書類が永久に先頭を占有していたため悪化ではない。対策案は、yield時に短い`retryAfter`を設定して1tickおきに他の書類へ譲ること(承認済み設計の変更になるため、発生が確認されてから別PRで判断する)。
4. **kanameoneの実運用での確認**: 次に46ページ超の書類が来たとき、`ocrYield`・`ocrResume`・`Processing page N/total`のログが出て、`processed`まで進むことを読み取りで確認する(trigger=長尺書類の流入)。
5. dev・kanameone以外(cocoro)は停止中のため対象外。

### 運用メモ
- 停止フックが表示する「test失敗」は、フックがNode 26でmochaを実行するためで、コードの失敗ではない(`PATH=/opt/homebrew/opt/node@20/bin:$PATH`でのテストは全PASS)。
- `/deploy`は決裁者自身の実行が必要(AIからは起動できない)。`switch-client.sh`は`.envrc.client`(direnv)を書き換える方式のため、AIのシェルのgcloud構成は戻らない。AIは`--project`を明示して実行する。

## kanameoneの本番稼働の読み取り確認とIssue #1238のクローズ(2026-12-01、読み取りのみ・書き込みなし)

### 結果
- **Issue #1238(短officeマスター検出)は誤検知としてクローズ**: 2026-11-19のrunでdevジョブが監査スクリプト到達前の`npm ci`(キャッシュ競合のEEXIST)で失敗し、通知ジョブが起票した。kanameone・cocoroはcollision 0件。以降の定期監査5回(11-27〜12-01)はすべてsuccess。
- **書類処理は健全**(12-01 21:40 JSTのヘルスレポート): 処理済み30,466・待機中0・処理中0・エラー0・分割済み2,135、Functions 27/27稼働中。
- **`duplicateDocumentForCustomers`**: 過去30日のERRORは0件(11-25に呼び出しの記録あり)。`processOCR`と共にACTIVE、`OCR_PROVIDER`=paddle・`SUMMARY_PROVIDER`=sarashina・`STORAGE_BUCKET`は`.firebasestorage.app`(`gcloud functions describe`で確認)。
- **`processOCR`の900秒request timeout**(2026-12-01にコードとログで再確認し訂正。**ただし2026-12-02の発火は57ページの書類の実行中の打ち切りで、12-01の4件が同じ原因かは未確認。上の節を参照**): 30日で9件(11-02に3・11-18に1・11-30に1・12-01に4)。当初「1回の起動が書類を連続処理して900秒で打ち切られる」と書いたのは誤り。実際は、`concurrency: 1`(`processOCR.ts`の65〜77行目)で前のtickが長引く間キューで待たされたtickが、一度も実行されないまま900秒で打ち切られたもの。12-01 08:28 UTCの打ち切りは、900秒前(08:13:01)に「Starting OCR processing」のログがなく(開始は07:57:01・08:08:01・08:18:01)、他4件もtickの到着時刻(:01秒)と一致。1回の起動は最大5件(`BATCH_SIZE`)を時間予算なしで順に処理し、約10分かかることがある。過去7日に開始した書類1,724件はすべて完了ログあり(未完了0件・再処理なし)で、書類の取りこぼしは確認されない(影響は処理が数分遅れる可能性)。Cloud Run側のキューの挙動はログからの判断で、直接は未確認。`processOCR.ts`の312〜320行目のコメントとADR-0023にも同じリスクの記載あり。
- **ヘルスレポートの`BucketNotFoundException`(`.appspot.com`)は無害**: `scripts/health-report/lib/gcp-collector.js`の`collectStorageSize`が2つのバケットを順に試し、2つ目で測れている(3.5GB)。修正不要。

### 未確認
- `processocr_request_timeout`アラートが上記の空振りtickで発火しているか(発火していれば誤報に近い)。キュー待ちのまま実行されないことの、Cloud Run側での直接確認。
- PR #1235の本番確認: `processOCR`のリビジョンは11-12の`processocr-00098-qin`のまま(切替が未発生)。

## 現在のフェーズ

**ミッション: 複数名が載るFAXの手動複製ボタンと、同姓同名の整理は、実装・dev検証・kanameone反映・データ整理まで完了(2026-11-13)**。先方への完了報告は2026-11-13に決裁者が送付済み(利用者ごとの文面)。残りは先方の返信待ちと、数日後のエラーログ確認のみ。詳細はGOAL.md冒頭と本ファイル冒頭の節を参照。Gemini完全廃止(ADR-0029)は完了済み。並行トラック(いずれも外部依存待ち): ①kanameone Drive Phase1(クライアントの入力待ち。顧客未確定約680件ほか) ②ADR-0027 Sarashina要約(S10ロールバック・PR6はdecision-maker指示待ち)。cocoroは2026-10-26に停止(再開しない、閲覧のみ)のため、cocoroのDrive連携Phase Cは対象外。

## 直近の変更（最近5件、新しい順）

- **2026-12-02（長尺PDFのOCR途中保存・自主中断、ドキュメント・ヘルプ・マニュアル反映）**: 冒頭の節参照。PR #1241〜#1248、ADR-0033。**Net 0**(Issueの起票・closeなし。アラート対応)。
- **2026-11-13（CSV取込の二重登録の修正・利用者Bの付け替え）**: `archive/2026-11-history.md`末尾(2026-12-02移動分)の「CSV取込の二重登録の修正」「利用者Bの調査結果」参照。PR #1231・#1232。**Net 0**(Issueの起票・closeなし。先方の依頼に基づくPR対応)。
- **2026-11-12（複数名FAXの複製ボタン・同姓同名の整理）**: `archive/2026-11-history.md`末尾(2026-12-02移動分)参照。PR #1227・#1228・#1229・#1230、ADR-0032。**Net 0**。
- **2026-11-11（仕様案と調査結果の先方への送付）**: `archive/2026-11-history.md`末尾(2026-12-02移動分)参照。
- **2026-11-04（FAX帳票の向き補正）**: `docs/handoff/archive/2026-11-history.md`参照。PR #1200〜#1202、ADR-0031。
- **2026-10-25〜10-29（大判PDFの画素数判定・かなめ様の依頼対応・249分割の実測・「顧客」→「利用者」の表記統一）**: `docs/handoff/archive/2026-10-history.md`の末尾の追記を参照。

2026-11-11〜11-14の詳細(手動複製ボタン・同姓同名・`processocr_stalled`の修正)は、2026-12-02に`docs/handoff/archive/2026-11-history.md`の末尾へ移動した。2026-10月以前の詳細も `docs/handoff/archive/` 参照。

## 次のアクション（3 分割・SKILL.md §2.5 参照、2026-12-02時点）

**即着手タスクなし(executor領分の作業ゼロ)。条件待ち14件(2番は2026-12-01に実施済み、12番は2026-12-02のADR-0033で原因側を対処済み)。却下候補あり。**

### 即着手タスク

なし。

### 条件待ち（明示 trigger 付き）

| # | 項目 | trigger（充足条件） | 充足時のタスク | 充足確認方法 |
|---|------|------------------|--------------|------------|
| 1 | 先方の返信(完了報告は2026-11-13に送付済み) | 先方の返信 | 担当山田側の書類が一覧に表示されているか等の返信を受ける。表示されないと報告があれば、画面を特定して原因を確認(読み取り) | 先方の返信 |
| 2 | kanameoneの`duplicateDocumentForCustomers`のエラーログ確認(**2026-12-01に実施済み**: 過去30日のERROR 0件。複製ボタンの利用が増えた時点で再確認) | 数日後(目安2026-11-16以降、複製ボタンの実利用が始まってから) | `gcloud logging read`でエラー・警告の有無と件数を確認(読み取りのみ、書類の内容は見ない)。本番の読み取りは自動モードの判定でAIの実行が拒否されるため、決裁者の`!`実行が前提 | 決裁者の実行結果 |
| 3 | 複製ボタンのdev実画面確認の残り(GOAL.md完了の定義の未完了1項目) | decision-makerが、残りの確認(dev一覧での複製書類の表示・3名以上の複製・同姓同名の見分け・回転)を行うか、間接確認(emulatorの実画面+作成記録)で足りるとして閉じるかの判断 | 行う場合: devに架空データを作成(番号単位の承認)→Playwrightで確認→削除。閉じる場合: 当該項目を`[x]`に | decision-makerの返答 |
| 4 | 同名の既存が1件だけでCSVに別人(担当違い)の行があると、既定で「上書き」になる挙動(2026-10-27のクライアント要望。PR #1231では未変更) | 先方から「取込で担当が書き換わった」等の報告、または決裁者の修正指示 | `CsvImportModal.tsx`の既定アクションの見直し案を提示(修正は指示後) | 先方の連絡・決裁者の指示 |
| 5 | 画像書類の実績確認(kanameoneのみ。cocoroは停止し再開しないため対象外) | 画像書類の流入 | `processedAt`>=2026-10-09T12:20Zの`status`・`ocrExtraction.version`の件数、`paddle-ocr`の`signal 9`・5xxが0件かを読み取りで確認（書類の内容は見ない） | Firestore集計クエリ、Cloud Logging |
| 6 | `docs/client/client-setup.md`の文言確認 | decision-makerの確認 | 確定した文言を反映 | decision-makerの返答 |
| 7 | 運用スクリプトの書類名出力の確認 | `run-ops-script.yml`で他スクリプトを実行する直前 | その1本に限り`fileName`・顧客名の`console`出力を確認し、出していれば実行せず報告 | 対象スクリプトのソース |
| 8 | 大判PDF・多ページPDFの不安定化 | 大判PDFの`error`・503、または書類が`error`化、または同種ERRORの複数回再発 | 原因確認。PDFのdpi変更はgolden再現性に影響するため決裁者判断。メモリ8GiB化の再検討 | `paddle-ocr`/`processocr`のERROR(両方、期間明示)、メモリ使用率(max) |
| 9 | kanameone Drive Phase1の残り | クライアントの返信・入力 | `drive-export-status-report --breakdown`の件数のみ確認 | status-report |
| 10 | 先方から「顧客」の文字が残る箇所の連絡 | かなめ様からの連絡 | 画面名を特定し、`customerName`の出力箇所の追跡で原因を確認して修正 | decision-makerからの転送 |
| 11 | 【完了・2026-12-22】`processocr_stalled`の誤発火解消の本番確認(PR #1235。2026-12-01時点でリビジョンは`processocr-00098-qin`のまま未切替) | 次回、kanameoneでprocessocrのリビジョンが切り替わるデプロイ(Functions反映)があった時 | 反映の約30分後に、`monitoring v3 alerts`で`processocr_stalled`の新規インシデントが立っていないことを読み取りで確認。立っていれば原因を再調査(`autoClose`の47時間の件も含む) | `curl`でMonitoring APIの`alerts`(ポリシー名で絞り込み、`orderBy=open_time desc`)、またはメールの有無 |
| 12 | `processOCR`の900秒request timeoutの再発(2026-12-02にADR-0033で長尺PDFの原因は対処済み。12-01の4件の原因は未確認) | 12-01に4件など件数が増える、または書類が`error`・処理中のまま残る、または処理の遅れの報告 | 1回の起動の書類数・時間の上限(`BATCH_SIZE`、時間予算)の設計案を決裁者に提示(修正は指示後) | `gcloud logging read`でtimeoutの件数・日別と、その900秒前の「Starting OCR processing」の有無(読み取り)、ヘルスレポートのエラー・処理中件数 |
| 13 | 長尺PDFのlifecycle(2026-12-02、dev適用済み・kanameone未適用)の正例確認と、kanameone適用・`setup-tenant.sh`・delivery guideへの組み込み | **2026-12-03の夜以降**(devの試験用オブジェクトの作成=2026-12-02 07:40 UTCから1日以上) | ①dev: `ocr-checkpoints/lifecycle-probe/probe.json`が通常の一覧から消え(`--soft-deleted`で見える)、`ocr-checkpoints-control/probe.json`と`processed/`が残ることを確認 ②決裁者の番号単位の承認後、kanameoneへ適用(ADR-0033「適用手順」) ③同じPRで`setup-tenant.sh`(Storage CORS設定の直後、Step 5末尾)とdelivery guideへ組み込み(上の長尺PDFの節の2・2b参照) | `gcloud storage ls`(`--soft-deleted`有無で比較、`--project=doc-split-dev`を明示) |
| 14 | kanameoneの実運用での長尺PDF処理の確認 | 46ページ超の書類の流入(2026-12-02時点で`ocrYield`・`ocrResume`は0件) | `ocrYield`→`ocrResume`→`processed`と、504/499・ERROR 0件を読み取りで確認。yieldした書類が先頭に居続ける公平性の問題が出たら、短い`retryAfter`の案を決裁者に提示(修正は指示後) | `gcloud logging read`(`--project=docsplit-kanameone`を明示) |

### 却下候補（記録のみ）

| # | 項目 | 分類 | 着手しない理由 |
|---|------|------|--------------|
| 1 | メモリ8GiB化（月約$26/環境） | 新規価値創出 | 縮小で$0のまま安定。再発時のみ |
| 2 | 503集中時刻と書類の突合 | 整理・点検 | 実害なしで判断が変わらない。decision-makerの指示があれば実施 |
| 3 | 切替前後の処理速度比較(Gemini時代のログ) | 整理・点検 | 運用が変わる見込みが薄い |
| 4 | GitHub Issue backlog(#956/#901/#238) | 新規価値創出 | 起点なし、trigger未成立 |
| 5 | 表示時置換の強制(lintルール、表示用コンポーネントへの一本化) | 新規価値創出 | 将来の置換漏れの予防案だが、起点なし。条件待ち10番(先方の連絡)で再発した場合に検討 |
| 6 | サーバー側検索で「不明利用者」が当たらない件 | 守り | UIから検索テキストを設定する経路が未確認で、影響は小さい見込み。実害の報告があれば対応 |
| 7 | 保存済みの旧Drive エラー文の表示変換 | 新規価値創出 | decision-makerが「足さない」と決定(2026-10-29)。再エクスポートで解消するまで旧表記が残る。先方からの指摘があれば再検討 |
| 8 | Drive親フォルダのDrive APIでの直接確認(複製ボタン) | 整理・点検 | 作成記録による間接確認があり、直接確認の方法(Driveへの権限・API呼び出し)も未確定。decision-makerの指示があれば実施 |
| 9 | CSV取込モーダル(`CsvImportModal.tsx`)との結合テスト | 新規価値創出 | `.tsx`のテストになり`ui-verified`の対象に変わる。dev実画面で確認済みのため見送り |
| 10 | 契約終了の非表示ルールと同姓同名の例外(PR #1229)・CSV取込の照合(PR #1231)のADR化 | 整理・点検 | 内容はコードのコメント・LATEST.md・GOAL.mdに記録済み。要ADR判断(軽微)はdecision-makerの判断 |
| 11 | 同名のマスターを氏名で1件に畳む箇所の棚卸し、OCRの同名先頭採用の見直し | 新規価値創出 | 下の「同根再発スキャン」参照。設計判断はdecision-maker領分で、起点なし |
| 12 | `setup-log-based-metrics.sh`に既存アラートポリシーの差分更新経路を足す | 新規価値創出 | スクリプトは既存ポリシーをskipするため、テンプレート変更が既存環境へ反映されない(今回は手作業で更新)。ただし設計から必要で規模が大きく、決裁者の起点指示がない。ポリシー変更が再び必要になった時に再検討 |

### 同根再発スキャンと対症療法判定（§4.6・§4.7、2026-11-13）

- **同根の候補あり(2件)**: PR #1229(一覧の契約終了の非表示ルール: 同姓同名で契約中があるとき未確定書類を隠さない)とPR #1231(CSV取込: 同名の既存が複数のとき最後の1件としか比べない)。共通点は、同名のマスターが複数あるとき、氏名の文字列で1件に畳む・先頭や最後の1件を採る処理が、経路ごとに散在していること。直近ではPR #1227(複製ボタン)の同姓同名の見分けも同じ領域。過去7日のhandoff archiveには同キーワードの記載なし(10月分は今回アーカイブ済み)。
- **同根の仮説(いずれも未検証。コードの該当行を確認しただけで、挙動は精読していない)**:
  - H1: OCRの顧客照合(`functions/src/utils/similarity.ts:284`の`customerMasters.find(c => c.name === ...)`)が、同名のマスターの先頭を採る。今回の42件のうち未確定32件の発端と推測(件ごとの確認はしていない)。確定10件の経緯は不明。
  - H2: 詳細モーダルの名前フォールバック(`frontend/src/components/DocumentDetailModal.tsx:645`の`customers?.find(c => c.name === ...)`)が、IDを持たない経路で同名の先頭を採る(コメント上は、IDがあればID優先)。
  - H3: 利用者別の一覧・グルーピングが氏名のキー(`normalizeGroupKey`)で束ねるため、同姓同名の別人の書類が1つのグループに混ざる。
- **もう1件同根が出るとしたら**: OCRが同名の契約終了のマスターを先頭に採った新しい書類が、確定されないまま一覧に残る経路(PR #1229で表示はされる。確定前はDrive出力されない既存のガードあり)、または詳細モーダルで、IDを持たない書類の保存で別人の先頭が選ばれる経路。
- **対症療法判定(§4.7)**: 基準3に該当(`frontend/src/lib/contractEnded.ts`を2026-10-27と2026-11-12の別PRが変更)。WebSearchを1回実行(「Firebase JS SDK Firestore query results missing documents regression November 2026」)し、2026年11月の外部要因(SDKの退行)の報告は見つからなかった(出てきたのは2022年頃の修正済みの古い件)。症状は、データ(書類42件が契約終了のマスターに紐づく)と表示ルールで直接説明がつき、外部要因の仮説は成り立たない。ただしPR #1229は表示ルールの例外で、根本(H1のOCRの同名先頭採用)は未変更のため、**対症療法の側面あり**。根本の見直しは設計判断でdecision-maker領分(却下候補11番)。

### 残留プロセス（マシン全体スコープ、現在のプロジェクトに限らない）

検出1件: 別プロジェクト(`sanwa-houkai-app`)のGitHub Actionsランナー配下の`vitest run`(2026-11-13 05:25起動、直近のため並行実行中の可能性)。当プロジェクト由来ではなく、停止は指示があるまで行わない（条件待ち、trigger=停止指示）。
