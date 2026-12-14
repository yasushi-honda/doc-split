# ADR-0033: 長尺PDFのOCRを、ページ単位の途中保存と自主中断で複数のtickにまたいで完了させる

## Status
Accepted (2026-12-02)。ADR-0023(processOCRのtimeout)・ADR-0025(PaddleOCR移行)の運用上の補足。

## Context

### 発端
- 2026-12-02 01:23 UTC、kanameoneで`processocr_request_timeout`アラートが発火した。57ページのPDF1件を処理中に、`processOCR`が900秒のrequest timeoutで強制終了(HTTP 504)されたのが原因。
- PaddleOCRは1ページ11〜35秒かかり(同じ書類の実測)、900秒では約46ページまでしか進まない。
- ページループは結果をメモリに積むだけで、保存は全ページが終わった後の1回だけだった。そのため、打ち切られた書類は再試行のたびに**1ページ目から**処理し直す。01:30 UTCの再試行でも1ページ目から始まったことを実測で確認した。
- 結果として、約46ページを超える書類は何度再試行しても完了しない。`rescueStuckProcessingDocs`が`retryCount`を毎回+1するため、5回目(約2時間後)に`status:'error'`で確定する。その間、15分ごとにアラートが鳴り、`concurrency:1`のため他の書類の処理も止まる。
- 約46ページはこの書類の実測値で、コードから導ける固定の上限ではない。

### 12-01の記録について
2026-12-01に同アラートが4件あり、当時は「キュー待ちで実行されなかったtickの打ち切り」と記録した。リクエスト単位の直接確認はなく、今回と同じ原因だった可能性がある。原因は未確定として扱い、ログで裏付けが取れてから記録を訂正する。

## Decision
1. **ページ単位の途中保存(checkpoint)**: 8ページ以上500ページ以下のPDFは、1ページ処理するたびに、そのページの結果を独立したCloud Storageオブジェクトとして保存する。
   - パス: `ocr-checkpoints/{docId}/{ocrRunId}/p{N}.json`。内容は、ページ番号・入力PDFの`fileUrl`/`mimeType`/Storage generation・総ページ数・PaddleOCRの`modelVersion`・ページ結果・保存時刻。
   - 作成は`ifGenerationMatch: 0`のみ(上書きしない)。run単位・ページ単位で別オブジェクトなので、旧runの遅延書き込みが新runの進捗を後退させる競合が構造的に起きない。
   - Firestoreは使わない。新フィールドは#178の4点チェックとrulesの変更を要するため。8ページ未満は1つのtickで終わるため保存しない(Storage書き込みを省く)。
2. **再開**: 再claim時に`ocr-checkpoints/{docId}/`を1回listして読み、`modelVersion`ごとに、1ページ目から連続して揃う範囲が最長のグループを採用する。旧版の孤児が混在しても、新版の有効な進捗を捨てない。入力条件(`fileUrl`・`mimeType`・Storage generation・総ページ数)が違うものは使わない。有効期間は、採用範囲で最も新しい保存時刻から3時間(進捗全体で判定し、途中のページが古くても1ページ目に戻らない)。
3. **時間予算による自主中断(yield)**: tickの終了時刻は`min(scheduleTime, handler開始時刻) + 900秒`。
   - 書類をclaimする前に、残り360秒以上あることを確認する(足りなければclaimせずtickを終える)。
   - 新規ページの着手は、終了の300秒前までに限る。PaddleOCRの呼び出し(認証・各試行・バックオフ)は、終了の60秒前(ハード期限)で打ち切る。期限で短縮されたタイムアウトが原因の失敗は、通常のタイムアウトではなく`OcrDeadlineExceededError`として扱い、保存済みの進捗があればyieldに変換する(最終試行でも`retryCount`を消費しない)。
   - claim後は、**このrunで最低1ページは処理する**(先頭の書類が毎回0ページでyieldして飢える状態を防ぐ)。
   - yieldの条件は、直前までの保存がすべて成功しており、**このrunで1ページ以上前進していること**(新規ページの着手期限による中断も、ハード期限切れによる中断も同じ)。条件を満たせば`status:'pending'`へ戻す(`retryCount`・`retryAfter`は変えない)。再開直後(このrunで0ページ)の最初のページが期限切れになった場合は、yieldにせず一時的エラー(ETIMEDOUT)として投げ、`retryCount`を消費する。進捗なしのyieldを許すと、`retryCount`を消費しないまま毎tick空振りし続ける無音のlivelockになりうるため、失敗が見える方(最大5回で`error`、`fix-stuck-documents`で復旧可能)を選んだ。claim前の残り時間確認(360秒)により、この経路は通常起きない。yieldの状態更新に失敗(`failed`)した場合は、`ocrYieldFailed`をエラーログに残し、書類はprocessingのまま20分後にrescueが救済する。
   - 全ページが保存済みで、確定処理(マスター読み込み→結果保存→Firestore確定)の残り時間が90秒に満たないときも、確定せずyieldして次のtickで確定する。
4. **保存失敗・Storage障害は握りつぶさない**: 保存に失敗したら、yieldせずに元のエラーをそのまま投げる(既存の一時的/致命的の分類に任せる)。checkpointのlist・readが一時障害で失敗したときも、「checkpointなし」として1ページ目から処理するのではなく、エラーにする。読めたが破損していたオブジェクトだけを捨てる。
5. **modelVersionの照合**: 再開後の最初の新しいOCR結果の`modelVersion`がcheckpointと違えば、checkpointを破棄して1ページ目からやり直す(`ocrExtraction.version`を偽らない、ADR-0029)。**棄却したcheckpointはその場で削除する**(採用した複製だけでなく、同じ版の全オブジェクトを削除する): メモリ上だけで棄却すると、次のtickで同じ(長い)旧版の範囲が再び選ばれて棄却され、新版の進捗が積み上がらない。選ばれなかった古い複製が残っても同じことが起きる(codex reviewで指摘、再現確認済み)。削除に失敗しても処理は続行し、ログに残す。全ページ保存済みで確定だけを行う場合は、新しいOCR応答による照合ができない(下記の制約)。
6. **完了後の削除**: 確定のtransaction成功後に、この処理で採用・保存したcheckpointだけを名前で削除する(best-effort)。prefix全体は消さない(後続の再処理runが保存した進捗を巻き込まないため)。
   - **書類削除時**: `deleteDocument`が、`fileUrl`を持つ書類のcheckpointをdocId単位で全て削除する(OCR本文を含むため、書類が消えた後に残さない。Storageファイルの共有ガードとは無関係)。**書類のFirestore削除のcommitの後**に、並列数を制限して削除する: 書類が消えれば実行中のrunは保存前の所有権確認で止まるため、一覧取得の後に新しいcheckpointが作られる窓を狭められ、削除に時間がかかっても書類の削除自体は完了済みになる。失敗しても警告(warnings)として返す。
   - **保存前の所有権再確認**: ページのOCR後・保存の直前にも所有権を確認する。書類の削除・別runへの移行の後に、中断前のrunがページを保存して孤児を作る窓を、1ページ分の遅れまで狭める(完全には消せない)。
7. **stuck救済の再確認**: `rescueStuckProcessingDocs`のtransaction内で、「まだ`processing`で、`updatedAt`が閾値より古い」ことを再確認する。一覧取得の後にyield・完了・再claimで状態が変わった書類を上書きせず、`retryCount`も加算しない(`applyRescueTransaction`が`reset | fatal | noop`を返す)。

## 状態遷移
```mermaid
stateDiagram-v2
  pending --> processing: tryStartProcessing（残り360秒以上のときだけclaim）
  processing --> processed: 完了transaction成功（その後 自分が保存したcheckpointを削除）
  processing --> pending: yield（所有者・保存成功・1ページ以上前進。retryCountは変えない）
  processing --> pending: handleProcessingError（一時的エラー、retryCount+1）
  processing --> error: handleProcessingError（致命的エラー、または上限到達）
  processing --> pending: rescueStuck（20分滞留、retryCount+1。transaction内で再確認）
  processing --> error: rescueStuck（上限到達）
```

## Consequences
- ページ数に関係なく、長尺PDFが複数のtickをまたいで`processed`まで進む(1つのtickで進むのは、実測で約20〜30ページ)。
- `processocr_request_timeout`アラートは、例外時(1ページの処理が予備時間を超えた場合など)だけ発火する。保存済みのページは失われない。
- ログ本文に`ocrYield`(中断)・`ocrResume`(再開)・`ocrBudgetSkip`(claimせず終了)を含む。`textPayload:"ocrYield"`のようにテキストで検索して、複数tickの進行を追える。`console.log`にオブジェクトを渡した出力はテキストで、Cloud Loggingの`jsonPayload`のフィールドにはならない(`event`フィールドでは検索できない)。

## 計画からの追加(レビューで合意した範囲)
- `OCR_CHECKPOINT_MIN_PAGES=8`: 8ページ未満は1つのtickで終わるため、checkpointを保存しない(Storage書き込みを省く)。
- `OCR_MIN_ATTEMPT_MS=20秒`: PaddleOCRの1ページは実測11〜35秒のため、残りが20秒未満なら試行せずyieldへ倒す。
- 書類削除時のcheckpoint削除(`deleteDocument`)。OCR本文を含むため。

## 既知の制約・残るリスク
- **modelVersionが同じでも結果が同じとは限らない**: PaddleOCRの`modelVersion`は向き補正の設定・描画DPIを識別しない。`modelVersion`が同じで、向き補正等の設定だけが変わったデプロイをまたいだ再開では、互換性の無い結果が混ざりうる。有効期間を3時間に限ることで影響を限定している。全ページ保存済みの確定だけの再開では、新しいOCR応答による照合ができない。
- **手動再処理とcheckpoint**: FEの手動再処理は`pageResults`をクリアするが、3時間以内に残ったcheckpointは再利用されうる(通常、手動再処理は処理完了後のやり直しで、その時点ではcheckpointは削除済み)。手動再処理でcheckpointを無効化するには、バックエンドが見分ける印(新フィールド)とFEの`getReprocessClearFields`の変更が要るため、本ADRでは行わない。
- **1ページが予備時間を超えると504になりうる**: ハード期限で各試行を打ち切るが、Cloud Run側の遅延などで504になる可能性はゼロにならない。
- **取り残されたcheckpoint**: 失敗が続いて残ったオブジェクトは、3時間を過ぎると採用されないが、削除はされない(書類が削除された場合は`deleteDocument`が削除する)。checkpointはOCR本文を含み、`ocr-results`と同等の機微度。バケットのライフサイクルによる自動削除の設定は、別途確認する。

  **対策(2026-12-02)**: バケットのlifecycleで、`ocr-checkpoints/`配下の1日経過したオブジェクトを自動削除する(`scripts/storage-lifecycle/ocr-checkpoints.json`、`matchesPrefix`で`ocr-checkpoints/`のみ)。反映と削除は非同期(設定の反映に最大24時間)。ソフト削除(7日)が有効なバケットでは、削除後も7日間は復元可能な状態で残る。
  - **前提**: lifecycleはオブジェクト単位の作成時刻で削除し、書類単位の無活動は表現できない。1つの書類の処理が1日以上続くと、1ページ目のcheckpointが先に消えて再開できなくなりうる。設計上の最大(500ページ×35秒で約5時間)に対して十分な余裕があるため、1日とした。
  - **適用手順**(環境ごと。kanameoneは決裁者の番号単位の承認後。環境別gcloud操作の規約は`.claude/rules/gcloud-multi-client-ops.md`):
    1. 環境を切り替える(`./scripts/switch-client.sh <env>`、`gcloud config configurations list`で確認)。AIのシェルは`switch-client.sh`では切り替わらないため、`--project`・`--account`を明示する。
    2. 設定ファイルを機械的に検証する: ルールは1件、条件は`age`=1と`matchesPrefix`=`["ocr-checkpoints/"]`のみ(**`matchesPrefix`の抜けは、バケット全体の1日以上前のオブジェクトの削除につながる**)。
    3. 既存のlifecycleを確認する(`gcloud storage buckets describe gs://<バケット> --format="json(lifecycle_config)"`)。ルールがある場合は、置換されるかを確認し、既存ルールを含めた完全なファイルを渡す(公式ドキュメントに置換の記載なし)。
    4. 適用する: `gcloud storage buckets update gs://<バケット> --lifecycle-file=scripts/storage-lifecycle/ocr-checkpoints.json`。
    5. `describe`で設定内容と、ソフト削除設定が不変であることを確認する。
    6. 環境を戻す(`./scripts/switch-client.sh dev`)。
  - **正例の確認(積極的な確認、kanameone適用の前提)**: 「`processed/`などが消えていない」だけでは、削除がまだ走っていない段階でも通ってしまう。dev適用時に、試験用の合成オブジェクト2つを置いた(`ocr-checkpoints/lifecycle-probe/probe.json`=削除されるはず、`ocr-checkpoints-control/probe.json`=接頭辞の境界の対照で残るはず、2026-12-02 07:40 UTC作成)。作成から1日以上(翌日の夜以降)に、前者が通常の一覧から消え(`gcloud storage ls --soft-deleted`で復元可能な状態として見える)、後者が残っていることを確認してから、kanameoneへ適用する。
  - 適用状況: dev適用済み(2026-12-02)。kanameone適用済み(2026-12-07、決裁者の番号単位の承認後)。適用前のkanameoneバケットにlifecycleは無く(置換なし)、適用後の`describe`でルール1件(`age`=1・`matchesPrefix`=`ocr-checkpoints/`・Delete)とソフト削除7日の不変を確認した。**反映後の読み取り確認(2026-12-14、書き込みなし・件数のみ)**: lifecycleはルール1件のまま(`ocr-checkpoints/`のみ)・ソフト削除7日の不変を確認。`ocr-checkpoints/`は12-07〜12-14に毎日ソフト削除が出ており(計255件)、ルールは動作している。一方、`processed/`・`original/`にも12-07以降のソフト削除が計38件あった。38件とも現存せず(上書きの旧世代ではなく削除)、lifecycleの対象接頭辞に一致しないため、lifecycleによるものとは考えにくい。日付は`deleteDocument`(書類削除)の実行日(12-07〜09・11〜14)と一致し、実行のない12-10は削除もない。ただしStorageの監査ログが無効で削除の主体は直接確認できておらず、状況証拠にとどまる。ソフト削除の保持が7日のため、適用前との件数比較はできない。cocoroは停止中のため対象外。新規クライアントの納品(`setup-tenant.sh`)への組込みは未対応。
  - 正例の確認(dev、2026-12-07): `ocr-checkpoints/lifecycle-probe/probe.json`は通常の一覧から消えてソフト削除側に見え、`ocr-checkpoints-control/probe.json`は残った。接頭辞の境界は意図どおり。`processed/`など他領域への影響は、この確認では見ていない。
- 毎tick、入力PDF全体のダウンロードとパースは行う。
- 保存失敗に伴うエラー(Storageの権限不備など)は、元のエラーの分類に従う。恒久的な失敗は`status:'error'`になる。
- **長尺書類が待ち行列の先頭を占有する**: pendingの取得は`processedAt`の昇順で先頭5件のため、yieldした書類は`processedAt`も再試行条件も変わらず、次のtickでも先頭で再開される。その書類が完了するまで(例: 500ページ×35秒で約5時間)、後ろの新しい書類が待たされる。従来は、完了しない同じ書類が永久に先頭を占有していたため悪化ではないが、公平性は未対応。対策案(未実施): yield時に短い`retryAfter`を設定して1 tickおきに他の書類へ譲る。`retryAfter`の意味づけの変更を伴うため、決裁者の判断を待つ。

