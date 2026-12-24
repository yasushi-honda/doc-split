# 2026-12 の記録(LATEST.mdから移動)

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
