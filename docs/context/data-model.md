---
title: "データモデル概要"
description: "DocSplit Firestoreスキーマ定義（実装準拠）"
purpose: "AI駆動開発時のコンテキストとして優先読込"
status: completed
updated: 2026-07-24
---

# データモデル概要

DocSplitのデータはすべてCloud Firestoreに格納される。
本ドキュメントは実装コード（`shared/types.ts`、`firestore.rules`、Cloud Functions）を参照元とした正確なスキーマ定義である。

## コレクション一覧

| コレクション | 説明 | 書き込み元 |
|-------------|------|-----------|
| `documents` | 書類管理（メインテーブル） | Cloud Functions / フロントエンド（一部フィールド） |
| `masters/{type}/items` | マスターデータ（documents/customers/offices/caremanagers） | 管理者（例外: customersの`isContractEnded`のみ全スタッフが更新可） |
| `documentGroups` | グループ別集計キャッシュ | Cloud Functions（onDocumentWriteトリガー） |
| `errors` | エラーログ（構造化） | Cloud Functions |
| `notifications` | エラー通知 | Cloud Functions |
| `gmailLogs` | Gmail受信ログ | Cloud Functions |
| `uploadLogs` | アップロードログ | Cloud Functions |
| `users` | ユーザー管理 | Firebase Auth連携 / 管理者 |
| `settings` | アプリ設定（app / auth / gmail / drive） | 管理者 |
| `search_index` | 検索インデックス（反転インデックス + TF-IDF） | Cloud Functions（onDocumentWriteSearchIndexトリガー） |
| `customerResolutionLogs` | 顧客解決監査ログ | フロントエンド |
| `officeResolutionLogs` | 事業所解決監査ログ | フロントエンド |
| `editLogs` | ドキュメント編集監査ログ | フロントエンド |
| `aliasLearningLogs` | エイリアス学習履歴 | Cloud Functions |
| `stats/gemini/daily/{YYYY-MM-DD}` | Gemini API使用量追跡（廃止済み・履歴データのみ、ADR-0029） | （書き込み元なし） |
| `_migrations` | マイグレーション状態 | Cloud Functions / 管理スクリプト |

---

## /documents/{docId}

書類管理のメインコレクション。Gmail取得またはアップロードで作成され、OCR処理後にメタ情報が付与される。

### 基本情報

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| id | string | Yes | ドキュメントID |
| fileName | string | Yes | ファイル名 |
| displayFileName | string | No | 表示用ファイル名（メタ情報から自動生成、ADR-0014） |
| fileId | string | Yes | Cloud Storageファイル識別子 |
| mimeType | string | Yes | MIMEタイプ |
| fileUrl | string | Yes | Cloud StorageプレビューURL |
| sourceType | SourceType | No | `gmail` \| `upload` |
| messageId | string | No | GmailメッセージID（重複チェック用、sourceType=gmail時に設定） |
| status | DocumentStatus | Yes | `pending` \| `processing` \| `processed` \| `error` \| `split` |
| processedAt | timestamp | Yes | 処理日時 |
| updatedAt | timestamp | No | 最終更新日時 |

### OCR結果

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| ocrResult | string | Yes | OCR全文テキスト（短い場合） |
| ocrResultUrl | string | No | Cloud Storage参照URL（長い場合） |
| summary | string | No | AI生成の要約 |
| summaryState | string | No | 要約の状態(`pending`/`processing`/`done`/`error`/`skipped`)。不在=要約を依頼・試行したことがない。OCR完了時には書かない(手動を基本、PR-C。`settings/features.autoSummaryOnOcr`が有効な環境のみ例外)。FEは書けない(Admin SDK専有) |
| summaryManualRequestedAt | timestamp | No | 手動依頼の受付時刻(PR-C)。手動依頼のキュー(`pending`〜生成中)の間だけ存在し、終端(`done`/`error`/`skipped`)で削除される。バッチはこの印のある文書を依頼順に優先して処理する。FEは読み取り専用(reprocessのdeleteFieldのみ可) |
| ocrExtraction | OcrExtraction | No | OCRフィールド抽出スナップショット（正解フィードバック用） |
| pageResults | PageOcrResult[] | No | ページ単位OCR結果（PDF分割用） |

### 書類情報

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| documentType | string | Yes | 書類種別（`/masters/documents`参照） |
| fileDate | timestamp | Yes | 書類日付（OCR抽出） |
| totalPages | number | Yes | 総ページ数 |
| targetPageNumber | number | Yes | 対象ページ番号 |
| category | string | No | 書類カテゴリ |

### 顧客確定（Phase 7）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| customerName | string | Yes | 顧客名（表示用） |
| customerId | string \| null | No | 顧客マスターID（「該当なし」選択時はnull） |
| customerCandidates | CustomerCandidateInfo[] | No | 構造化された候補リスト |
| customerConfirmed | boolean | No | 確定済みフラグ（デフォルト: true） |
| confirmedBy | string \| null | No | 確定者UID（システム自動確定時はnull） |
| confirmedAt | timestamp \| null | No | 確定日時（システム自動確定時はnull） |
| isDuplicateCustomer | boolean | Yes | 同姓同名フラグ |
| needsManualCustomerSelection | boolean | No | 後方互換用（Phase 6以前） |

### 事業所確定

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| officeName | string | Yes | 事業所名（表示用） |
| officeId | string \| null | No | 事業所マスターID（「該当なし」選択時はnull） |
| officeCandidates | OfficeCandidateInfo[] | No | 構造化された候補リスト |
| officeConfirmed | boolean | No | 確定済みフラグ（デフォルト: true） |
| officeConfirmedBy | string \| null | No | 確定者UID（システム自動確定時はnull） |
| officeConfirmedAt | timestamp \| null | No | 確定日時（システム自動確定時はnull） |
| suggestedNewOffice | string \| null | No | ファイル名から抽出された事業所名（登録提案用） |

### ケアマネ

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| careManager | string | No | ケアマネ名（顧客マスターから取得） |

### グループ化キー（Phase 8、onDocumentWriteトリガーで自動設定）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| customerKey | string | No | customerName正規化版 |
| officeKey | string | No | officeName正規化版 |
| documentTypeKey | string | No | documentType正規化版 |
| careManagerKey | string | No | careManager正規化版 |

### OCR確認ステータス

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| verified | boolean | No | 確認済みフラグ（デフォルト: false） |
| verifiedBy | string \| null | No | 確認者UID |
| verifiedAt | timestamp \| null | No | 確認日時 |

### Drive Export状態（ADR-0022、onDocumentWriteDriveExportトリガーで自動設定）

`verified` が false→true になった瞬間、Cloud Functions トリガーが `settings/features.driveExport` フラグ有効なテナントに限り自動エクスポートを開始する。Admin SDK専有フィールドであり、フロントエンドから直接書き込まない（`firestore.rules` の documents update 許可リストに含めない）。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| driveExportStatus | string | No | `pending` \| `exporting` \| `exported` \| `error`（outboxパターン） |
| driveFileId | string \| null | No | Drive上のfileId（重複防止・再送先の一意キー） |
| driveExportedAt | timestamp \| null | No | エクスポート完了日時 |
| driveExportError | string \| null | No | エラー一覧UI表示用の日本語メッセージ |
| driveExportRunId | string \| null | No | クレーム時に発行される所有権トークン(randomUUID)。並行実行時の書戻し保護に使用 |
| driveExportErrorKind | string \| null | No | `transient` \| `permanent`。エラーの機械可読分類（Issue #871計画書§7・Issue #881）。定期リトライの再試行閾値短縮に使用 |

### 複数人記載FAX（`settings/features` のクライアント別 feature flag で制御）

`functions/src/ocr/faxDuplication.ts`（複数顧客FAX複製機能、`settings/features.faxDuplication`）と
`shared/multiCustomerDetection.ts`（複数人記載検出、`settings/features.multiCustomerDetection`）は
同一の検出基準（exactマッチ2件以上・同姓同名衝突除外・customerIdでdedup）を共有する、直交する
2機能。前者は検出人数分docを複製し、後者は複製せず単一doc上にバッジ表示用フラグを立てる。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| distributionId | string | No | 複数顧客FAX複製機能（`faxDuplication`フラグ有効時）で、元doc・全コピーに同一値（元docのid）を付与する。`doc.id === doc.distributionId` で元doc判定。兄弟一覧は `where('distributionId','==',X)` で導出（双方向配列は削除時の孤児化を避けるため持たない）。手動分割で生成される子docへは伝播しない。**手動複製(ADR-0032、`duplicateDocumentForCustomers`)も同じキーを使う**: 元docに`distributionId`が無ければ元docのidを元docにも付与し、複製doc（id=`{元docId}_dup_{customerId}`）に同じ値を入れる。グループ合計は元docを含め最大5名 |
| multiCustomerDetected | boolean | No | 複数人記載検出機能（`multiCustomerDetection`フラグ有効時のみ書込み）。検出時true、非検出時も明示的にfalse（フィールド不在にしない）。フラグ無効テナントではキー自体が書き込まれない |
| multiCustomerCount | number | No | `multiCustomerDetected`の元になったdistinct-exact候補数。不変条件: `multiCustomerDetected === (multiCustomerCount >= 2)` |

### PDF分割・回転

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| splitSuggestions | SplitSuggestion[] | No | 分割候補 |
| splitInto | string[] | No | 分割で生成されたドキュメントIDリスト（元ドキュメントに設定） |
| isSplitSource | boolean | No | 分割元フラグ（重複チェック除外用） |
| parentDocumentId | string | No | 分割元ドキュメントID（Firestore tree 参照用、ADR-0016） |
| splitFromPages | {start: number, end: number} | No | 分割元のページ範囲（子に設定） |
| pageRotations | PageRotation[] | No | ページ回転情報（永続保存） |
| provenance | DocumentProvenance | No | 分割 PDF の identity / provenance fields（ADR-0016、Issue #445）。PR-D2 以降の新規分割で必須書込、PR-D4 で既存 docs に best-effort backfill。詳細は「埋め込み型定義 > DocumentProvenance」参照 |

### エラー情報

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| lastErrorId | string | No | 最新のエラーログID |
| lastErrorMessage | string | No | 最新のエラーメッセージ |

### 編集

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| editedBy | string \| null | No | 編集者UID |
| editedAt | timestamp \| null | No | 編集日時 |

### 検索メタデータ（onDocumentWriteSearchIndexトリガーで自動設定）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| search.version | number | No | インデックスバージョン |
| search.tokens | string[] | No | 実際に `search_index` へ登録できたトークン(文字列)のリスト。高頻度トークンが 1MiB 上限でスキップされた場合、そのトークンは含まない(ただし既にこの書類の posting が存在するトークンは残す) |
| search.tokenHash | string | No | トークンハッシュ（変更検知用）。**期待する全トークン**のハッシュで、スキップしたトークンも含む。したがって「tokenHash 保存済み = 全トークン登録済み」ではない |
| search.skippedTokens | string[] | No | 高頻度トークンの `search_index` 文書が 1MiB 上限に達して登録できなかったトークン(文字列)。無ければフィールド自体が無い。段階2(根本対応)で対象書類だけを再索引するための情報(Issue #984) |
| search.indexedAt | timestamp | No | インデックス日時 |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **create**: Cloud Functionsのみ（サービスアカウント経由、ルール適用外）
- **update**: ホワイトリスト登録ユーザー（許可フィールドのみ: 顧客/事業所解決、OCR編集、確認ステータス、再処理）
- **delete**: 管理者のみ

---

## /masters/{type}/items/{id}

マスターデータ。`type` は `documents` | `customers` | `offices` | `caremanagers` の4種。

### 共通フィールド

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| name | string | Yes | 名称 |
| aliases | string[] | No | 許容される別表記（エイリアス学習で追加） |
| createdAt | timestamp | No | 作成日時 |
| updatedAt | timestamp | No | 更新日時 |

### documents（書類種別）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| dateMarker | string | Yes | 日付抽出の目印（例: "発行日"） |
| category | string | Yes | 書類カテゴリ |
| keywords | string[] | No | 照合用キーワード（例: ["被保険者証", "介護保険"]） |

### customers（顧客）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| isDuplicate | boolean | Yes | 同姓同名フラグ |
| furigana | string | Yes | ふりがな（照合用） |
| officialName | string | No | 正式表記（旧字体など）。表示用で、OCR照合・同姓同名判定には使わない。CSV取込・利用者の追加/編集で設定（ADR-0034） |
| driveFolderName | string | No | Driveの利用者フォルダに使う氏名。フォルダの改名が済んだ利用者だけが持ち、出力は `driveFolderName ?? 書類の利用者名` を使う。`name` を変えると削除（ADR-0034） |
| kaipokeNames | string[] | No | カイポケ取込で同じ方と確認した元の名前。取込時の本人確認にだけ使う（ADR-0035） |
| careManagerName | string | No | 担当ケアマネジャー名 |
| notes | string | No | 区別用補足情報（例: "北名古屋在住"） |
| isContractEnded | boolean | No | 契約終了フラグ。未設定は契約中扱い。trueの場合、書類画面では既定で確認済み・未確認（選択待ち含む）を問わず書類が非表示になる（Issue #1033、`/settings/app`のshowContractEndedCustomersで既定値を切替可能）。このフィールドのみ全スタッフが更新可（書類画面の利用者別タブから切替。2026-10-27） |

### offices（事業所）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| isDuplicate | boolean | Yes | 同名フラグ |
| shortName | string | No | 短縮名（OCR照合用） |
| nameKey | string | No | 正規化キー（検索用） |
| notes | string | No | 区別用補足情報（例: "東部"） |

### caremanagers（ケアマネ）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| email | string | No | メールアドレス（Google Workspace） |
| notes | string | No | 補足情報 |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **write**: 管理者のみ。例外として、`customers`の`isContractEnded`のみを変更する更新（他フィールドの同時変更・create・deleteは不可）はホワイトリスト登録済みの全ユーザーが可能

---

## /documentGroups/{groupId}

グループ別集計キャッシュ。`onDocumentWrite` トリガーで自動更新される。

groupId = `{groupType}_{groupKey}`（例: `customer_やまだたろう`）

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| id | string | Yes | `{groupType}_{groupKey}` |
| groupType | GroupType | Yes | `customer` \| `office` \| `documentType` \| `careManager` |
| groupKey | string | Yes | 正規化キー |
| displayName | string | Yes | 表示名（元の値） |
| count | number | Yes | グループ内ドキュメント数 |
| latestAt | timestamp | Yes | 最新処理日時 |
| latestDocs | GroupPreviewDoc[] | Yes | プレビュー用（最新3件: {id, fileName, documentType, processedAt}） |
| updatedAt | timestamp | Yes | 集計更新日時 |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **write**: Cloud Functionsのみ

---

## /errors/{errorId}

構造化されたエラーログ。`errorLogger.ts` で記録される。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| id | string | Yes | エラーログID |
| createdAt | timestamp | Yes | 発生日時 |
| category | ErrorCategory | Yes | `transient` \| `recoverable` \| `fatal` \| `data` |
| severity | ErrorSeverity | Yes | `info` \| `warning` \| `error` \| `critical` |
| source | ErrorSource | Yes | `gmail` \| `ocr` \| `pdf` \| `storage` \| `auth` |
| functionName | string | Yes | 発生した関数名 |
| documentId | string | No | 関連ドキュメントID |
| fileId | string | No | 関連ファイルID |
| errorCode | string | Yes | エラーコード |
| errorMessage | string | Yes | エラーメッセージ |
| stackTrace | string | No | スタックトレース（開発環境のみ） |
| retryCount | number | Yes | リトライ回数 |
| status | string | Yes | `pending` \| `resolved` \| `ignored` |
| resolution | string | No | 解決方法 |
| resolvedBy | string | No | 解決者 |
| resolvedAt | timestamp | No | 解決日時 |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **write**: 管理者のみ

---

## /notifications/{notificationId}

エラー通知。致命的エラー発生時に `errorLogger.ts` の `sendNotification` で自動作成される。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| type | string | Yes | 通知タイプ（現在は `error` のみ） |
| errorId | string | Yes | 関連エラーログID |
| source | ErrorSource | Yes | エラー発生源 |
| severity | ErrorSeverity | Yes | 重要度 |
| message | string | Yes | 通知メッセージ |
| createdAt | timestamp | Yes | 作成日時 |
| read | boolean | Yes | 既読フラグ（デフォルト: false） |

---

## /gmailLogs/{logId}

Gmail添付ファイル取得ログ。重複検知用のMD5ハッシュを含む。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| fileName | string | Yes | ファイル名 |
| hash | string | Yes | MD5ハッシュ（重複検知用） |
| fileSizeKB | number | Yes | ファイルサイズ（KB） |
| emailSubject | string | Yes | メール件名 |
| processedAt | timestamp | Yes | 処理日時 |
| fileUrl | string | Yes | Cloud Storage URL |
| emailBody | string | Yes | メール本文 |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **write**: Cloud Functionsのみ

---

## /uploadLogs/{logId}

手動アップロードのログ。Cloud Functions（`uploadPdf`）で記録される。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| fileName | string | Yes | 最終ファイル名 |
| originalFileName | string | Yes | 元のファイル名（リネーム前） |
| hash | string | Yes | MD5ハッシュ（重複検知用） |
| fileSizeKB | number | Yes | ファイルサイズ（KB） |
| uploadedAt | timestamp | Yes | アップロード日時 |
| uploadedBy | string | Yes | アップロード者UID |
| uploadedByEmail | string | Yes | アップロード者メールアドレス |
| fileUrl | string | Yes | Cloud Storage URL |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **write**: Cloud Functionsのみ

---

## /users/{uid}

ユーザー管理。ドキュメントIDはFirebase Auth UID。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| uid | string | Yes | Firebase Auth UID |
| email | string | Yes | メールアドレス |
| displayName | string | No | 表示名 |
| role | UserRole | Yes | `admin` \| `user` |
| createdAt | timestamp | Yes | 作成日時 |
| lastLoginAt | timestamp | Yes | 最終ログイン日時 |

### Firestoreセキュリティルール

- **read（自分）**: 認証済みユーザー（`request.auth.uid == userId`）
- **create（自分）**: ドメイン許可リストによる自動登録用。次を**すべて**満たす場合のみ許可（2026-10-27、`role`と許可ドメインをルール側でも強制するよう修正。以前は認証済みなら誰でも`role: 'admin'`で自己登録できた）
  - `request.auth.uid == userId`
  - `role == 'user'`（管理者の作成はAdmin SDK経由=ルール適用外、または既存管理者の書き込み）
  - 認証トークンのメールが確認済み（`email_verified`）で、書き込む`email`と一致（大文字小文字は無視）
  - メールのドメインが`/settings/auth`の`allowedDomains`に含まれる（完全一致）。`settings/auth`や`allowedDomains`が無い場合は拒否（fail-closed）
- **read/write（全体）**: 管理者のみ

---

## /settings/{settingId}

アプリケーション設定。5つのサブドキュメントで構成される。

### /settings/app

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| targetLabels | string[] | Yes | 監視対象Gmailラベル |
| targetSenders | string[] | Yes | 監視対象送信元メールアドレス |
| labelSearchOperator | LabelSearchOperator | Yes | `AND` \| `OR` |
| errorNotificationEmails | string[] | Yes | エラー通知先メールアドレス |
| gmailAccount | string | No | 監視対象Gmailアカウント |
| delegatedUserEmail | string | No | Gmail委任対象メールアドレス |
| showContractEndedCustomers | boolean | No | 契約終了した利用者を書類画面で表示するか。未設定は`false`（非表示）扱い（Issue #1033） |

### /settings/auth

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| allowedDomains | string[] | Yes | 自動ログイン許可ドメイン |

### /settings/gmail

Gmail認証方式の設定。`gmailAuth.ts` が参照する。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| authMode | string | Yes | `oauth` \| `service_account` |
| serviceAccountEmail | string | No | Service Accountメールアドレス（本番環境用） |
| delegatedUserEmail | string | No | 対象Gmailアドレス（本番環境用） |

> OAuth認証情報（clientId, clientSecret, refreshToken）はSecret Managerに保存。Firestoreには格納しない。

### /settings/drive

Google Drive連携設定（ADR-0022、Phase 1）。Gmail連携（`settings/gmail`）とは独立した接続として管理する（同一Googleアカウントもデフォルトで選べるが、別アカウントでの接続も想定）。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| authMode | string | No | `oauth`（Phase2でservice_account拡張予定） |
| connectedEmail | string | No | 接続済みGoogleアカウント表示用 |
| rootFolderId | string | No | Google Picker で選択したエクスポート先ルートフォルダID |
| rootFolderName | string | No | 同上フォルダ名（UI表示用） |
| template | DriveFolderTemplate | No | フォルダ階層のセグメント定義（テナントごとに可変、`shared/types.ts` 参照） |
| furiganaFallback | string | No | `stop`（デフォルト、フリガナ欠損時はエクスポート停止） \| `useNameInitial`（氏名頭文字で代替、opt-in） |
| grantedScopes | string[] | No | バックエンド永続token(code flow)交換時に実際に付与されたOAuthスコープ一覧。`exchangeDriveAuthCode.ts`(Admin SDK専有)のみが書き込む（ADR-0028、Issue #1028対応） |

> OAuth認証情報（clientId, clientSecret, refreshToken）はSecret Manager (`drive-oauth-client-id`/`-secret`/`-refresh-token`) に保存。Firestoreには格納しない。
> スコープはバックエンド永続token(code flow)のみフルスコープ `drive` に拡張済み（[ADR-0028](../adr/0028-drive-full-scope.md)、Issue #1028対応）。Picker用token(`initTokenClient`)は引き続き `drive.file` のまま（ADR-0022 Decision 2、Google推奨のPicker併用スコープ、最小権限のため変更していない）。

### /settings/features

クライアント別 feature flag（ADR-0009）。`functions/src/utils/featureFlags.ts` が読む。**fail-closed**:
ドキュメント不在・フィールド不在・非boolean値（`'true'`文字列等）はいずれも無効(false)として扱う。書込みは
`scripts/set-feature-flag.js`（GitHub Actions「Run Operations Script」経由、ローカル実行は
`.claude/hooks/ops-script-redirect.sh` がブロック）のみ。フロントエンドはこのドキュメントを読まない
（各フラグの効果はBE側の書込み内容の差としてのみ現れる設計）。新規テナントは `scripts/setup-tenant.sh`
が全フラグ `false` で初期化する。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| faxDuplication | boolean | No | 複数顧客FAX複製機能。有効テナントのみ、1ファイルに複数人記載時に人数分docを複製する |
| multiCustomerDetection | boolean | No | 複数人記載検出機能。`faxDuplication`とは独立したフラグ（併走ステージを作れるようにするため）。有効テナントのみ`multiCustomerDetected`/`multiCustomerCount`を書き込む |
| driveExport | boolean | No | Google Drive連携（ADR-0022）のトリガー有効化 |
| driveExportAllowlist | string[] \| 不在 | No | Drive連携のtrigger専用allowlist。不在=制限なし、空配列=全docId拒否、詳細は `functions/src/utils/featureFlags.ts` の `getDriveExportGate()` 参照 |
| driveExportPaused | string \| 不在 | No | 利用者フォルダ名の整理中だけ実行IDが入る。値がある間はDriveへ出力せず、書類はtransientのerrorとして残り解除後に出し直す（ADR-0034） |

### Firestoreセキュリティルール（settings共通）

- **read（settings/auth）**: 認証済みユーザー（ドメイン許可チェック用、users未登録でも可）
- **read（settings/auth以外）**: ホワイトリスト登録ユーザー
- **write**: 管理者のみ

---

## /search_index/{tokenId}

反転インデックス + TF-IDFスコアリング。`onDocumentWriteSearchIndex` トリガーで自動更新。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| df | number | Yes | ドキュメント頻度（Document Frequency） |
| updatedAt | timestamp | Yes | 最終更新日時 |
| postings | map | Yes | `map<docId, {score, fieldsMask, updatedAt}>` |

**fieldsMask ビットフラグ**:
| ビット | フィールド |
|--------|-----------|
| 1 | customerName |
| 2 | officeName |
| 4 | documentType |
| 8 | fileName |
| 16 | date |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **write**: Cloud Functionsのみ

---

## /customerResolutionLogs/{logId}

顧客解決の監査ログ。フロントエンドで作成され、更新・削除は不可（イミュータブル）。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| documentId | string | Yes | 対象書類ID |
| previousCustomerId | string \| null | Yes | 変更前の顧客ID（初回確定時はnull） |
| newCustomerId | string \| null | Yes | 変更後の顧客ID（「該当なし」選択時はnull） |
| newCustomerName | string | Yes | 変更後の顧客名（「該当なし」時は"不明顧客"） |
| resolvedBy | string | Yes | 確定者UID |
| resolvedByEmail | string | Yes | 確定者メールアドレス |
| resolvedAt | timestamp | Yes | 確定日時 |
| reason | string | No | 任意のメモ（「該当なし」時は"該当なし選択"） |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **create**: ホワイトリスト登録ユーザー（resolvedBy == 自分のUID）
- **update/delete**: 禁止（監査ログは不変）

---

## /officeResolutionLogs/{logId}

事業所解決の監査ログ。構造は customerResolutionLogs と同等。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| documentId | string | Yes | 対象書類ID |
| previousOfficeId | string \| null | Yes | 変更前の事業所ID（初回確定時はnull） |
| newOfficeId | string \| null | Yes | 変更後の事業所ID（「該当なし」選択時はnull） |
| newOfficeName | string | Yes | 変更後の事業所名（「該当なし」時は"不明事業所"） |
| resolvedBy | string | Yes | 確定者UID |
| resolvedByEmail | string | Yes | 確定者メールアドレス |
| resolvedAt | timestamp | Yes | 確定日時 |
| reason | string | No | 任意のメモ |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **create**: ホワイトリスト登録ユーザー（resolvedBy == 自分のUID）
- **update/delete**: 禁止（監査ログは不変）

---

## /editLogs/{logId}

ドキュメント編集の監査ログ。フロントエンド（`useDocumentEdit.ts`）で作成。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| documentId | string | Yes | 対象書類ID |
| fieldName | string | Yes | 編集されたフィールド名 |
| oldValue | string \| null | Yes | 変更前の値 |
| newValue | string \| null | Yes | 変更後の値 |
| editedBy | string | Yes | 編集者UID |
| editedByEmail | string | Yes | 編集者メールアドレス |
| editedAt | timestamp | Yes | 編集日時 |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **create**: ホワイトリスト登録ユーザー（editedBy == 自分のUID）
- **update/delete**: 禁止（監査ログは不変）

---

## /aliasLearningLogs/{logId}

エイリアス学習の履歴ログ。Cloud Functions（`addMasterAlias`）で記録。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| id | string | Yes | ログID |
| masterType | AliasLearningMasterType | Yes | `office` \| `customer` \| `document` |
| masterId | string | Yes | マスターデータID |
| masterName | string | Yes | マスターデータ名称 |
| alias | string | Yes | 学習されたエイリアス |
| learnedBy | string | Yes | 学習者UID |
| learnedByEmail | string | Yes | 学習者メールアドレス |
| learnedAt | timestamp | Yes | 学習日時 |

### Firestoreセキュリティルール

- **read**: ホワイトリスト登録ユーザー
- **write**: Cloud Functionsのみ

---

## /stats/gemini/daily/{YYYY-MM-DD}

**廃止済み（ADR-0029、2026-10-06）**: Geminiの廃止に伴い書き込み元（`rateLimiter.ts`の`trackGeminiUsage`）を削除したため、新しいデータは書かれない。既存の日次ドキュメントは過去の使用量の履歴として残す（読み取り専用）。以下は過去データのスキーマ。

Gemini API使用量の日次追跡（過去データ）。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| date | string | Yes | 日付（YYYY-MM-DD形式） |
| inputTokens | number | Yes | 入力トークン数（累積、全source合計） |
| outputTokens | number | Yes | 出力トークン数（累積、全source合計） |
| thinkingTokens | number | Yes | thinkingトークン数（累積、全source合計。Issue #546。output単価で課金されるが可視化のため分離集計） |
| requestCount | number | Yes | リクエスト回数（累積、全source合計） |
| estimatedCostUsd | number | Yes | 推定コスト（USD、累積、全source合計） |
| bySource | map | Yes | 用途別内訳（Issue #546）。`ocr`/`summary` の2キー、各値は下表 |
| updatedAt | timestamp | Yes | 最終更新日時 |

**bySource.{ocr\|summary} の構造**（`GeminiSourceUsageStats`）:

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| inputTokens | number | Yes | 当該source分の入力トークン数（累積） |
| outputTokens | number | Yes | 当該source分の出力トークン数（累積） |
| thinkingTokens | number | Yes | 当該source分のthinkingトークン数（累積） |
| requestCount | number | Yes | 当該source分のリクエスト回数（累積） |
| estimatedCostUsd | number | Yes | 当該source分の推定コスト（USD、累積） |

Issue #546適用前に書き込まれた日次ドキュメントには `thinkingTokens`/`bySource` が存在しない。

---

## /_migrations/{migrationId}

マイグレーション状態管理。

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| status | string | Yes | `pending` \| `running` \| `completed` \| `failed` |
| processedCount | number | Yes | 処理済み件数 |
| errorCount | number | Yes | エラー件数 |

### Firestoreセキュリティルール

- **read**: 管理者のみ
- **write**: Cloud Functions / 管理スクリプトのみ

---

## 埋め込み型定義

`shared/types.ts` で定義されている主要な埋め込み型。

### OcrExtraction

OCRフィールド抽出スナップショット。正解フィードバック用にOCR処理時の推定結果を保存する。

```typescript
interface OcrExtraction {
  version: string;             // OCRモデルバージョン (例: "PP-OCRv6_medium/det:.../rec:...")。過去の文書には "gemini-*" が残る。OCRを実行せず継承元の版も欠ける再利用経路は "unknown"
  extractedAt: Timestamp;      // 抽出日時
  customer?: OcrFieldExtraction;
  office?: OcrFieldExtraction;
  documentType?: OcrFieldExtraction;
}

interface OcrFieldExtraction {
  suggestedValue: string;      // OCRが提案した値
  suggestedId?: string | null; // マッチしたマスターID
  confidence: number;          // 信頼度スコア (0-100)
  matchType: string;           // exact | partial | fuzzy | none
}
```

### CustomerCandidateInfo

顧客候補情報。processOCRで生成され、同姓同名解決モーダルで表示。

```typescript
interface CustomerCandidateInfo {
  customerId: string;
  customerName: string;
  customerNameKana?: string;
  isDuplicate: boolean;
  officeId?: string;
  officeName?: string;
  careManagerName?: string;
  score: number;               // 類似度スコア (0-100)
  matchType: 'exact' | 'partial' | 'fuzzy';
}
```

### OfficeCandidateInfo

事業所候補情報。processOCRで生成され、同名解決モーダルで表示。

```typescript
interface OfficeCandidateInfo {
  officeId: string;
  officeName: string;
  shortName?: string;
  isDuplicate: boolean;
  score: number;               // 類似度スコア (0-100)
  matchType: 'exact' | 'partial' | 'fuzzy';
}
```

### PageOcrResult / SplitSuggestion / PageRotation

PDF分割・回転に関する型。

```typescript
interface PageOcrResult {
  pageNumber: number;
  text: string;
  detectedDocumentType: string | null;
  detectedCustomerName: string | null;
  detectedOfficeName: string | null;
  detectedDate: Date | null;
  matchScore: number;          // 0-100
  matchType: 'exact' | 'partial' | 'none';
}

interface SplitSuggestion {
  afterPageNumber: number;     // このページの後で分割
  reason: 'new_customer' | 'new_document_type' | 'content_break' | 'manual';
  confidence: number;          // 0-100
  newDocumentType: string | null;
  newCustomerName: string | null;
}

interface PageRotation {
  pageNumber: number;
  rotation: 0 | 90 | 180 | 270;
}
```

### DocumentProvenance

分割 PDF の identity / provenance fields（ADR-0016 / Issue #445）。親 PDF identity（`source*` 5 個）+ 子 object identity（`derived*` 4 個）+ audit（`createdAt`）の **10 fields**。

| フィールド | 型 | 説明 |
|-----------|-----|------|
| sourceGeneration | string | 親 Storage object generation（split 時点の同一 read snapshot で取得） |
| sourceMetageneration | string | 親 Storage object metageneration |
| sourceSha256 | string | 親 PDF bytes の sha256（hex）。**実際に split に使用した buffer から計算**（ADR-0016 MUST 5） |
| sourcePath | string | 親 Storage **bucket 内 object name**（split 時点、`gs://` prefix は含まない） |
| sourceBucket | string | 親 Storage bucket 名 |
| derivedObjectPath | string | 子（本 doc）の canonical Storage path（`processed/{docId}/{fileName}`） |
| derivedGeneration | string | 子 Storage object 書込後の generation（bit-perfect 照合用、ADR-0016 MUST 2） |
| derivedMetageneration | string | 子 Storage object 書込後の metageneration |
| derivedSha256 | string | 子 PDF bytes の sha256（hex）、子 object 書込後に compute / metadata 取得 |
| createdAt | Timestamp | provenance 書込時刻（= split 完了時刻）。**audit field**、bytes identity 照合対象ではない。既存 `processedAt` / `fileDate` と同じ慣習で、`shared/types.ts` は `firebase/firestore` 由来 `Timestamp` を使用、admin SDK 側（functions/）では構造的に互換な admin Timestamp を書込む |

```typescript
interface DocumentProvenance {
  // 親 PDF identity (split に使用した parent PDF の bit-perfect 証拠)
  sourceGeneration: string;
  sourceMetageneration: string;
  sourceSha256: string;
  sourcePath: string;
  sourceBucket: string;
  // 子 object identity (子 Storage object の bit-perfect 証拠)
  derivedObjectPath: string;
  derivedGeneration: string;
  derivedMetageneration: string;
  derivedSha256: string;
  // audit
  createdAt: Timestamp;
}
```

**lifecycle**:

| 段階 | PR | provenance の状態 |
|------|----|-------------------|
| 既存 docs（PR-D1 時点） | - | `undefined`（書込なし） |
| 新規分割（PR-D2 splitPdf 改修後） | PR-D2 | 10 fields 全て必須書込 |
| 回転（PR-D3 rotatePdfPages 改修後） | PR-D3 | `derived` 4 fields のみ更新（新 path `processed/{docId}/rotations/{rotationId}.pdf` 書込、in-place 編集禁止）。`source` 5 fields + `createdAt` は **base provenance から完全保持**（rotation は親 PDF identity を再定義しない、ADR-0016 MUST 3） |
| backfill（PR-D4） | PR-D4 | 親 PDF 現存 + sha256 計算可能ケースのみ best-effort 書込 |
| 型レベル必須化（PR-D5 評価） | PR-D5 | `provenance?` → `provenance` への格上げを評価 |

**注意**:
- `parentDocumentId`（Firestore parent docId、Firestore tree 参照用）と `provenance.sourcePath`（split 時点の親 Storage object name、parent 削除/移動後も保持）は **役割分担を保つ**（ADR-0016 SHOULD 2）。
- `fileName` / `displayFileName` は引き続き UI 表示・ソート・検索用、`derivedObjectPath` を Storage identity / path construction / Firestore lookup key として使い分ける（ADR-0014 + ADR-0016 SHOULD 3 / MUST 4）。
- `createdAt` は audit / トレース用途のみで、PR-C3c（PR #452）の自動復旧 gate（6-field provenance）と混同しない（Codex MCP Low 1 指摘）。

### 実装注釈（PR-D2 splitPdf 改修時の運用ルール）

PR-D2（`splitPdf` 改修、Issue #445）以降、provenance の書込は以下のパターンで実装する：

| 項目 | 実装上の選択 | 理由 |
|------|------------|------|
| `createdAt` の生成 | `Timestamp.now()`（`firebase-admin/firestore` の admin Timestamp、`provenance.ts` factory が自動付与） | factory で 10 fields 完備を保証するため、`FieldValue.serverTimestamp()` sentinel ではなく具体値の Timestamp を使う。runtime 検証 + lowercase 正規化 + 省略時 default を 1 箇所にカプセル化（`createSplitProvenance()`）。`processedAt` 等の他 audit field は引き続き `serverTimestamp()` を使用（書込タイミングが Firestore commit 側に委譲できる場合）。 |
| `sourceSha256` / `derivedSha256` の計算 | `crypto.createHash('sha256').update(buffer).digest('hex')` で **書込/読込した buffer から compute** | GCS metadata は `md5Hash` / `crc32c` のみ提供し sha256 を含まない。MUST 5（同一 read snapshot 整合）保証のため、download / save に使った実 buffer から計算する。 |
| `source*` 5 fields の取得タイミング | `acquireSourceSnapshot()` helper で **`getMetadata() → download() → getMetadata()`** 3-stage 一致確認 | download 中の親 PDF 上書き（concurrent write）を検出。`generation` + `metageneration` 両方が一致するときのみ snapshot として採用。不一致は `SourceDriftError` で retry / abort（Codex H1 / H2 反映）。 |
| `derived*` 4 fields の取得タイミング | `file.save()` resolve 直後の `file.getMetadata()` で取得、sha256 は同時に compute | GCS は object write 後の metadata read を strongly consistent に保証。eventual consistency による不正値リスクなし。 |
| Firestore 書込の atomicity | 全 segments を accumulate → 最終 drift check 通過後に **`db.batch().commit()`** で原子書込 | 個別 `newDocRef.set()` 中失敗による partial child docs を構造的に排除（Codex H3 反映）。Storage の cleanup は別途 best-effort（`ifGenerationMatch` precondition 付き）。 |
| `provenance.sourcePath` のフォーマット | GCS **object name のみ**（`gs://` prefix を含まない） | `parseGcsUri()` で fileUrl から bucket + objectName を分離、bucket mismatch は `failed-precondition` で abort。factory の runtime 検証で `gs://` 始まりを reject。 |

---

## 定数（ビジネスロジック設定値）

`shared/types.ts` の `CONSTANTS` で定義。

| 定数名 | 値 | 説明 |
|--------|-----|------|
| CUSTOMER_SIMILARITY_THRESHOLD | 70 | 顧客名・事業所名の類似度閾値（0-100） |
| DOCUMENT_NAME_SEARCH_RANGE_CHARS | 200 | 書類名検索時のOCRテキスト先頭文字数 |
| DATE_MARKER_SEARCH_RANGE_CHARS | 50 | 日付マーカー後の検索文字数 |
| STATUS_UNDETERMINED | '未判定' | 未識別情報の代替文字列 |
| FILE_NAME_UNKNOWN_DOCUMENT | '不明文書' | 不明書類の代替文字列 |
| FILE_NAME_UNKNOWN_CUSTOMER | '不明顧客' | 不明顧客の代替文字列 |

---

## GCP移行時の考慮点

1. **AppSheet Process/Outputテーブル（旧19個）**
   - AppSheet自動化専用のため、GCPでは不要
   - Cloud Functionsの処理ロジックとして再実装済み

2. **外部キー制約**
   - Firestoreでは参照整合性を持たない
   - アプリケーション層（OCR処理・フロントエンド）でマスターデータとの照合を実行

3. **OCR結果（LongText）**
   - Firestoreのドキュメントサイズ制限: 1MB
   - 大きなOCR結果は Cloud Storage に保存し、`ocrResultUrl` で参照

---

## 参照

- 型定義: `shared/types.ts`
- セキュリティルール: `firestore.rules`
- エラーハンドリング: `docs/context/error-handling-policy.md`
- Geminiレート制限（廃止済み、履歴）: `docs/context/gemini-rate-limiting.md`

---

## AppSheet旧データモデル（アーカイブ）

以下はAppSheet時代のER図。GCPリプレイスにより Firestore スキーマに移行済み。参考資料として残す。

<details>
<summary>AppSheet ER図（クリックで展開）</summary>

```mermaid
erDiagram
    書類管理T ||--o{ 書類M : "書類名"
    書類管理T ||--o{ 顧客M : "顧客名ID"
    書類管理T ||--o{ 事業所M : "事業所名"
    書類管理T ||--o{ ケアマネM : "担当CM"

    顧客M ||--o{ 担当CMT : "顧客氏名"
    ケアマネM ||--o{ 担当CMT : "ケアマネ名"

    Gmail受信管理T ||--o{ 書類管理T : "ファイルID"
    エラー履歴T ||--o{ 書類管理T : "ファイルID"

    書類管理T {
        string ID PK
        datetime 処理日時
        string ファイルID
        string ファイル名
        string MIMEタイプ
        text OCR結果
        string 書類名 FK
        string 顧客名 FK
        string 事業所名 FK
        string ファイルURL
        date 日付
        boolean 同姓同名フラグ
        int 総ページ数
        int 対象ページ番号
        string 担当CM FK
        string カテゴリー
    }

    顧客M {
        string 顧客氏名 PK
        boolean 同姓同名
        string フリガナ
        string 担当ケアマネ
    }

    書類M {
        string 書類名 PK
        string 日付位置
        string カテゴリー
    }

    事業所M {
        string 事業所名 PK
        string 短縮名
    }

    ケアマネM {
        string ケアマネ名 PK
    }

    Gmail受信管理T {
        string ファイル名 PK
        string ハッシュ値
        int ファイルサイズKB
        string メール件名
        datetime 処理日時
        string ファイルURL
        text メール本文
    }

    エラー履歴T {
        string エラーID PK
        datetime エラー発生日時
        string エラー種別
        string ファイル名
        string ファイルID
        int 総ページ数
        int 成功ページ数
        int 失敗ページ数
        string 失敗ページ番号
        text エラー詳細情報
        string ステータス
    }
```

</details>

## driveFolderRenameRuns/{runId}/items/{customerId}

利用者フォルダの改名の記録(ADR-0034 PR4)。`scripts/rename-drive-customer-folders.ts`だけが読み書きする(Admin SDK)。フォルダ・ファイルの変更前後の名前とID、`driveFolderName`の変更前後、`status`(pending / applied / reverting / reverted)を持つ。氏名を含むため、ログやartifactには出さない。
