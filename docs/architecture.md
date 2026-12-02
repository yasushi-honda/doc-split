# アーキテクチャ

## システム全体構成

```mermaid
flowchart TB
    subgraph Client["クライアント"]
        Browser["ブラウザ"]
    end

    subgraph Firebase["Firebase"]
        Hosting["Firebase Hosting<br/>(React SPA)"]
        Auth["Firebase Auth<br/>(Google認証)"]
    end

    subgraph GCP["Google Cloud Platform"]
        subgraph Functions["Cloud Functions"]
            CheckGmail["checkGmailAttachments<br/>(5分間隔)"]
            ProcessOCR["processOCR<br/>(1分間隔ポーリング)"]
            DetectSplit["detectSplitPoints<br/>(Callable)"]
            SplitPdf["splitPdf<br/>(Callable)"]
            RotatePdf["rotatePdfPages<br/>(Callable)"]
            UploadPdf["uploadPdf<br/>(Callable)"]
        end

        Firestore["Firestore<br/>(データベース)"]
        Storage["Cloud Storage<br/>(PDFファイル)"]
        SecretManager["Secret Manager<br/>(認証情報)"]
    end

    subgraph External["外部サービス"]
        Gmail["Gmail API"]
    end

    subgraph SelfHosted["自前ホスティング(Cloud Run CPU、asia-northeast1、顧客のGCPプロジェクト内)"]
        PaddleOCR["PaddleOCR<br/>(OCR)"]
        Sarashina["Sarashina<br/>(要約、手動依頼のみ)"]
    end

    Browser --> Hosting
    Hosting --> Auth
    Browser --> Firestore
    Browser --> Functions

    CheckGmail --> Gmail
    CheckGmail --> Storage
    CheckGmail --> Firestore

    ProcessOCR --> Storage
    ProcessOCR --> PaddleOCR
    ProcessOCR --> Firestore

    DetectSplit --> Storage
    SplitPdf --> Storage

    Functions --> SecretManager
```

## データフロー

### 書類取得フロー

```mermaid
sequenceDiagram
    participant Scheduler as Cloud Scheduler
    participant CheckGmail as checkGmailAttachments
    participant Gmail as Gmail API
    participant Storage as Cloud Storage
    participant Firestore as Firestore

    Scheduler->>CheckGmail: 5分間隔でトリガー
    CheckGmail->>Firestore: 設定取得
    CheckGmail->>Gmail: 新規メール検索
    Gmail-->>CheckGmail: メール一覧

    loop 各メール
        CheckGmail->>Gmail: 添付ファイル取得
        Gmail-->>CheckGmail: PDFファイル
        CheckGmail->>Storage: PDF保存
        CheckGmail->>Firestore: documentsに登録(status: pending)
    end
```

### OCR処理フロー

```mermaid
sequenceDiagram
    participant Scheduler as Cloud Scheduler
    participant ProcessOCR as processOCR
    participant Storage as Cloud Storage
    participant PaddleOCR as PaddleOCR (Cloud Run)
    participant Firestore as Firestore

    Note over Scheduler,ProcessOCR: 1分間隔ポーリング（ADR-0010: processOCROnCreate廃止）
    Scheduler->>ProcessOCR: 1分間隔でトリガー
    ProcessOCR->>Firestore: pending書類取得 + processingスタック救済

    loop 各書類
        ProcessOCR->>Storage: PDF取得
        opt 8〜500ページのPDF（ADR-0033）
            ProcessOCR->>Storage: ocr-checkpoints/ から保存済みページを読み込み
        end
        loop 未処理のページ（終了の300秒前まで）
            ProcessOCR->>PaddleOCR: ページ単位でOCR実行
            PaddleOCR-->>ProcessOCR: ページのOCR結果
            ProcessOCR->>Storage: ページ結果を ocr-checkpoints/ へ保存
        end
        alt 全ページ完了
            ProcessOCR->>Firestore: マスターデータ照合
            ProcessOCR->>Firestore: 書類更新(status: processed)
            ProcessOCR->>Storage: ocr-checkpoints/ を削除
        else 時間予算切れ（yield）
            ProcessOCR->>Firestore: status: pending（retryCount不変）→次のtickで続きから
        end
    end
```

> 8ページ未満のPDFと画像は途中保存せず、従来どおり1回で完了する。詳細: [ADR-0033](adr/0033-long-pdf-multi-tick-ocr.md)

### Google Driveエクスポートフロー（ADR-0022、Phase1 MVP）

```mermaid
sequenceDiagram
    participant User as ユーザー（確認ボタン押下）
    participant Firestore as Firestore
    participant Trigger as onDocumentWriteDriveExport
    participant Drive as Google Drive API
    participant Scheduled as driveExportScheduled

    User->>Firestore: verified: false→true
    Firestore->>Trigger: Firestore Trigger発火
    Trigger->>Firestore: feature flag/allowlist確認
    alt flag ON かつ allowlist対象
        Trigger->>Drive: find-or-createフォルダ + ファイルアップロード
        Drive-->>Trigger: driveFileId
        Trigger->>Firestore: driveExportStatus: exported + driveFileId
    else flag OFFまたはallowlist対象外
        Trigger-->>Firestore: no-op（書込みなし）
    end

    Note over Scheduled: 15分間隔で並走
    Scheduled->>Firestore: driveExportStatus: exporting停滞docをスキャン
    Scheduled->>Firestore: requeue（再エクスポート対象に戻す）
```

## コンポーネント詳細

### Cloud Functions

| 関数名 | トリガー | 説明 |
|--------|----------|------|
| `checkGmailAttachments` | Scheduled (5分) | Gmail添付ファイル取得 |
| `processOCR` | Scheduled (1分) | AI OCR処理（ポーリング一本化、ADR-0010） |
| `detectSplitPoints` | Callable | PDF分割候補検出 |
| `splitPdf` | Callable | PDF分割実行 |
| `rotatePdfPages` | Callable | PDFページ回転（永続保存） |
| `uploadPdf` | Callable | ローカルPDFアップロード |
| `deleteDocument` | Callable | ドキュメント削除（ホワイトリスト登録済みユーザー） |
| `getOcrText` | Callable | OCR全文取得 |
| `regenerateSummary` | Callable | AI要約の手動依頼(受付のみ。生成は`generateSummaryBatch`(1分間隔)がSarashinaで非同期に実行) |
| `searchDocuments` | Callable | 全文検索（日付パース対応） |
| `onDocumentWriteSearchIndex` | Firestore Trigger | 検索インデックス自動更新 |
| `onDocumentWrite` | Firestore Trigger | ドキュメントグループ更新 |
| `addMasterAlias` | Callable | マスターエイリアス追加 |
| `removeMasterAlias` | Callable | マスターエイリアス削除 |
| `seedDocumentMasters` | Callable | マスターデータ初期投入 |
| `seedAllMasters` | Callable | 全マスターデータ初期投入 |
| `initTenantSettings` | Callable | テナント初期設定 |
| `registerAdminUser` | Callable | 管理者ユーザー登録 |
| `onCustomerMasterWrite` | Firestore Trigger | 顧客マスターの担当ケアマネ名の変更を、該当顧客の全書類（`careManager`・`careManagerKey`）へ反映 |
| `exchangeGmailAuthCode` | Callable | Gmail OAuth認証コード交換 |
| `exchangeDriveAuthCode` | Callable | Google Drive OAuth認証コード交換（ADR-0022） |
| `onDocumentWriteDriveExport` | Firestore Trigger | `verified`確定時にGoogle Driveへ自動エクスポート（outboxパターン、ADR-0022） |
| `retryDriveExport` | Callable | Driveエクスポート失敗時の手動リトライ |
| `driveExportScheduled` | Scheduled (15分) | エクスポート停滞docの定期requeue（sweep） |
| `driveFolderClaimDivergentSweep` | Scheduled (24時間) | Driveフォルダclaimの`divergent`（人手の解決が必要な状態）の滞留を日次で観測し、3日超でアラート（Issue #871） |

### Firestore コレクション

```mermaid
erDiagram
    documents ||--o{ errors : "エラー記録"
    documents }o--|| customers : "顧客紐付け"
    documents }o--|| documentTypes : "書類種別"
    documents }o--|| offices : "事業所"

    documents {
        string id PK
        string status "pending/processing/processed/error/split"
        string customerName
        string documentType
        date fileDate
        string storagePath
        timestamp processedAt
        string displayFileName "表示用ファイル名(自動生成)"
        string summary "AI要約"
        boolean verified "確認済みフラグ"
        string verifiedBy "確認者UID"
        timestamp verifiedAt "確認日時"
    }

    customers {
        string id PK
        string name
        string furigana
        boolean isDuplicate
        string careManagerName
    }

    documentTypes {
        string id PK
        string name
        string category
        array keywords
    }

    offices {
        string id PK
        string name
        string shortName
        string type
    }

    users {
        string uid PK
        string email
        string role "admin/user"
    }
```

## セキュリティ設計

```mermaid
flowchart LR
    subgraph Public["パブリック"]
        Internet["インターネット"]
    end

    subgraph Auth["認証レイヤー"]
        FirebaseAuth["Firebase Auth<br/>(Google OAuth)"]
        Whitelist["ホワイトリスト<br/>(users コレクション)"]
    end

    subgraph App["アプリケーション"]
        Frontend["React SPA"]
        Functions["Cloud Functions"]
    end

    subgraph Data["データレイヤー"]
        Firestore["Firestore<br/>(セキュリティルール)"]
        Storage["Cloud Storage<br/>(セキュリティルール)"]
    end

    Internet --> FirebaseAuth
    FirebaseAuth --> Whitelist
    Whitelist -->|認証済み| Frontend
    Frontend --> Functions
    Frontend --> Firestore
    Frontend --> Storage

    style Whitelist fill:#f9f,stroke:#333
```

## インフラ構成

| リソース | 設定 |
|----------|------|
| リージョン | `asia-northeast1` (東京) |
| Functions | 2nd gen, Node.js 22(2026-11-04にNode.js 20から引き上げ。Node.js 20は2026-10-30に廃止) |
| Firestore | Native mode |
| Storage | Standard |
| Hosting | Firebase Hosting (PWA対応) |
