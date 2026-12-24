# ADR-0034: 利用者名の旧字体は、表示用の別の欄(`officialName`)に持つ

## Status
Accepted (2026-12-22、decision-maker承認)。PR1(本番調査、#1272)・PR2(欄の追加と収集)・PR3(表示・検索=PR3a、ファイル名=PR3b)まで実装済み。kanameoneへの反映はPR3b のマージ後にまとめて行う。

## Context
kanameoneの相談⑤。カイポケの利用者名は旧字体だが、DocSplitは保存時に新字体へ書き換える。先方は画面とGoogleドライブの利用者フォルダ名を旧字体にすることを希望した。

`name`そのものを旧字体で保存する案は、クロスレビューで却下した。照合・同姓同名判定・検索・グループ集計・既存書類のすべてに影響し、一括移行が必要になるため。

## Decision
`masters/customers/items` に任意項目 `officialName` を追加する。`name` と `documents.customerName` は今のまま照合・集計・同姓同名判定に使う。`officialName` は表示、表示ファイル名、Drive出力、検索の入力の読み替えだけに使い、照合側へ渡さない。未設定なら今と同じ。対象は利用者名だけで、出力済みのDriveフォルダとファイルは改名する。

## 実装の段階(各1PR。kanameoneへ反映してから次へ)
### PR1: 本番の調査(読み取り専用)
`scripts/audit-customer-official-name.ts`(`run-ops-script.yml` に追加)。**出力は件数と氏名を含まないIDだけ**(公開リポジトリ)。
- 件数: 候補の利用者 / その書類 / `customerId` なしの書類 / Drive出力済み / 1人で複数フォルダ / 改名先の同名フォルダ / 他利用者の同居 / 同名の利用者の組
- `settings/drive`(テンプレート、`furiganaFallback`)と `settings/features` の現在値を確認
- 結果で、PR4の範囲(IDなし書類、フォルダ統合の要否)を確定する

### PR2: 欄の追加と収集
- `shared/types.ts` に `officialName?`。`useMasters.ts` の `mapCustomerMastersSnapshot`・追加・編集・CSV取込
- 値はCSV・入力の原表記(空白の整理だけ。新字体化もNFKCもしない)
- CSV取込の自動設定は、`normalizeName(原表記) === 保存名` かつ対象が1人に定まる行だけ(ID一致の行も同じ条件)。原表記は `originalName` を使う
- 取込画面の「完全一致」(既定skip)でも、`officialName` が未設定か相違する行は取り込む(`CsvImportModal.tsx`)
- 編集画面に「正式表記」欄。`name` を変えて欄を触らなければ消す。他の項目の編集では不変
- 変換表にない字で合わない行は、手入力の対象として取込結果に出す
- 反映後、先方にカイポケCSVを取り込み直してもらう(ファイルは受け取らない)

PR2で決めた点(2026-12-22、decision-maker承認):
- **同じ方かもしれない行は、既定で取り込まない**。(a)名前は違うがフリガナが同じ行(変換表にない字)、(b)名前が一致しても1人に定まらず、同じ読みの既存がいる行。今までの動作ではどちらも新規追加になり、再取込で二重登録が起きうるため
- 正式表記だけが差分の行は `officialName` だけを書く(`name`・`furigana`・`aliases` は書き直さない)
- IDなしの旧字体の行でフリガナが食い違う場合は、付けず、既定では上書きもしない(上書きするとフリガナが揃い、再取込で付いてしまうため)。手入力対象として取込結果に出す
- プレビューから書込みまでの間の他の利用者による修正は検知しない(書込み時に確かめるのは保存名だけ)
- 限界: フリガナが空欄・違う行は(a)(b)を検出できない。同じ名前・同じ読みの未登録の別人は区別できない

### PR3: 画面の表示と検索
- 共通の解決関数を1つ(`customerId` → `officialName`。IDなしは同名が1人のときだけ)。BEの出力・監査スクリプトでも使う
- 適用先: 書類一覧、詳細、利用者グループ見出し(担当CM別を含む)、検索結果(APIに `customerId` を追加)、OCR候補とポップオーバー、選択欄、分割・複製、利用者マスター一覧、エラー履歴、処理履歴
- 選択欄は表示が正式表記、保存値は `name`
- `displayFileName`: 生成する各箇所(OCR、分割、手動編集、複製)に渡す。OCRは `loadMasterData.ts` と `sanitizeMasterData.ts` に項目を足し、照合に使わないことをテストで固定
- 既存分の再生成は専用モード(`backfill-display-filename.ts`): 対象利用者限定、旧値が「現在の情報+新字体名」の生成結果と一致する書類だけ、ログはIDと件数。通常の `--force` も正式表記を参照させる
- 検索: 入力が `officialName` に当たれば `name` も検索語・完全一致の照合に加える(利用者名だけに効かせる。変換表にない字もこれで当たる)。一覧・選択欄の絞り込みは両方を対象

PR3で決めた点(2026-12-23、decision-maker承認):
- 検索の読み替えは画面の表示と同じ解決規則を使う。同姓同名は、正式表記を持つ方の書類だけが旧字体で当たる(利用者IDで判定)。そのため検索は利用者マスター全件の `name`・`officialName` を読む(10分キャッシュ)
- 読み替えは完全一致の照合だけに効かせ、緩い一致と切り詰めは変えない
- 姓も名も1文字の語を空白で区切った検索(例「林 惠」)は当たらない。新字体でも同じ、以前からの制約
- 同じ方が二重登録され片方だけに正式表記がある場合、もう片方の書類は旧字体では当たらない

PR3bで決めた点(2026-12-23):
- 表示ファイル名の生成4箇所(OCR・分割・手動複製・手動編集)が正式表記を使う。保存する `customerName` は変えない
- 利用者が未確定の同姓同名の書類は、ファイル名を保存名で作る。画面の表示は利用者IDの表記のまま(「同姓同名」「選択待ち」の表示が出る)
- 「確認済み」操作だけで確定した同姓同名の書類は、ファイル名が保存名のまま残る(再生成の専用モードで直る)
- 正式表記を後から訂正した場合、古い正式表記で作ったファイル名は再生成の対象外(不一致として残る)
- 既存分は `backfill-display-filename.ts --official-name`(Run Operations Script)で作り直す。**実行は先方の取込後**、dry-runの件数を見て承認を得てから

### PR4: Drive出力と改名
- マスターに `driveFolderName?`(**氏名部分だけ**。頭文字は今どおりフリガナから)。出力は `driveFolderName ?? customerName`。改名が済んだ利用者だけ値が入るので、反映だけでは何も変わらない
- IDなしの書類は、先に `backfill-customer-id-link.ts` で紐づける。残りは同名が1人なら解決し、複数なら出力を止める
- 初回出力時の自動設定はしない。未出力の利用者は改名スクリプトが設定し、新規の利用者は登録時に設定する
- `name` を変えたら `driveFolderName` を消す(改姓・誤字修正は新しい名前で出力)
- 同じ名前解決を `classify-drive-export-drift.ts`、`classify-drive-folder-duplicates.ts`、`investigate-caremanager-folder-duplicate.ts`、`merge-notation-duplicate-masters.ts`(引き継ぎ)にも適用
- `scripts/rename-drive-customer-folders.ts`(dry-run既定、ログはIDと件数、認証は `execute-drive-folder-merge.ts` を再利用)

PR4で変えた点(2026-12-24、decision-maker承認。下の図と、上の「出力停止」「新規の利用者」「IDなし」「統合」の記述より優先する):
- 出力の停止は `driveExport` のOFFではなく `settings/features.driveExportPaused`(実行ID)。停止中の確認分は `error` で残り、解除後に定期リトライが出し直す。定期リトライは停止中は何もしない。実行中の処理が終わるのを10分待ってから改名する
- 新規の利用者は、登録時に `driveFolderName` を設定せず、改名スクリプトの再実行で扱う
- IDなし書類の「複数なら出力を止める」は実装しない。IDなしはフリガナを取得できず、`furiganaFallback: stop` では出力前に失敗する(この設定を改名の実行条件にする)
- `driveFolderName` を持つマスターは自動統合しない(手動確認)
- 今回の改名の対象は、今 `officialName` がある利用者。取込後は表示ファイル名を作り直してから再実行する
- 改名は `scripts/rename-drive-customer-folders.ts`(Run Operations Script)。`driveFolderName` を持つ利用者も毎回検査し、正式表記を消した場合は元の名前に戻す。未完了の利用者が残る間は停止を解除しない
- dev(2026-12-24): 改名・再dry-runで変更なし・巻き戻し・再適用・改名後の出力が同じフォルダに入ることを確認。中断からの再開は自動テストのみ。改名直後の `files.list` の反映時間は未計測(claimで重複作成を防ぐ)

```mermaid
sequenceDiagram
  participant S as 改名スクリプト
  participant F as Firestore
  participant D as Drive
  S->>F: driveExportをOFF、exportingが0件になるまで待つ
  S->>F: 確認対象の書類IDを控える
  S->>D: テンプレートに沿って親を遡り、利用者の全フォルダを確定
  S->>D: 事前検査(改名先の有無・他利用者の同居)
  S->>F: 対象と変更前後の値を記録
  S->>D: 全フォルダと対象ファイルを改名
  S->>F: 旧claimを無効化し、次に新名のresolved claimを書く
  S->>F: 表示ファイル名を再生成し、driveFolderNameを設定
  S->>F: driveExportをON、停止中の確認分だけを回収
```

- 1人の全フォルダの改名が済んだときだけ `driveFolderName` を設定する
- ファイルは、今のDrive名が旧生成名と一致するものだけ改名し、残りは報告
- claimは `invalidated` からも書き直せる専用関数を `driveFolderClaim.ts` に追加し、改名と巻き戻しで使う
- 検査に通らない利用者は飛ばす。再実行は記録の続きから、巻き戻しも同じ記録から現在値を照合して行う
- 後で正式表記が変わった利用者は、再実行で改名する
- 実装前にdevで、改名直後に `files.list` が新名を返すかを実測する

### 受け入れ条件
1. `officialName` を設定しても、OCRの割り当て・同姓同名判定・グループ分けが変わらない(証明: `cd functions && npm test`、`cd frontend && npm test` → 全PASS)
2. 適用先すべてで旧字体が表示され、保存後も `customerName` は新字体のまま。旧字体・新字体の両方で検索できる(証明: dev実画面と読み戻し)
3. devのDriveで、フォルダが増えずに改名され、以後の出力が同じフォルダに入る。中断後の再実行と巻き戻しができる(証明: 合成データのリハーサルと、記録の全対象の再読込)
4. スクリプトのログに氏名が出ない(証明: 出力内容のテスト)

### 検証
各PR: テスト、型チェック、lint、`npm run test:integration`、codex review。画面はdevの実画面。kanameoneの改名は、dry-runの件数を見て承認をいただいてから実行する。

### 限界
- 変換表にない字・同じ読みの別字は、手入力が必要(先方の一覧の約3割が別原因)
- 同名の利用者がいる場合、IDなしの書類とグループ見出しは新字体のまま
- 過去の編集履歴、Storage上のファイル名、要約本文は変えない

## 本番調査の結果(PR1、kanameone、2026-12-22、run `51030174676`、件数のみ)
- 利用者1,494人。別表記から旧字体を回収できる71人(候補が複数は0)、旧字体がありうる字を含む220人(上限の目安)、同名の組32(新旧を同じ字にしても32)。
- 候補の書類4,227件(利用者IDなし9件、すべて1人に特定可能)。Drive出力済み2,693件・128人。担当ケアマネが2人以上の利用者2人(Firestore上の推定)。
- Drive設定: 担当ケアマネ → 利用者 → 書類分類、`furiganaFallback: stop`、`driveExport`・`driveFolderClaimRead`は有効。
- 改名先の同名フォルダ・他利用者の同居は未確認(PR4の改名スクリプトのdry-runでDriveを走査して確認する。当初計画のPR1からの変更)。
