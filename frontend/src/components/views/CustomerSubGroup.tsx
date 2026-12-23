/**
 * 顧客サブグループコンポーネント
 *
 * 担当CM別ビューで、ケアマネ配下のドキュメントを顧客ごとにグループ化して表示
 */

import { useState, useMemo } from 'react';
import {
  ChevronRight,
  ChevronDown,
  FileText,
  FolderOpen,
  Users,
  RefreshCw,
} from 'lucide-react';
import { Timestamp } from 'firebase/firestore';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { isCustomerConfirmed } from '@/hooks/useProcessingHistory';
import type { CustomerIdentityLookup } from '@/hooks/useMasters';
import { findCustomerForGroupKey, type CustomerNameIndex } from '@/lib/contractEnded';
import { normalizeGroupKey } from '@/lib/normalizeGroupKey';
import { ContractEndedToggle } from './ContractEndedToggle';
import type { OfficialNameResolver } from '@shared/customerOfficialName';
import { getStatusConfig, formatTimestamp, formatCustomerNameForDisplay } from '@/lib/documentUtils';
import { getDisplayFileName } from '@/utils/getDisplayFileName';
import {
  buildCustomerFolderGroups,
  type FolderGroup,
} from '@/lib/buildCustomerFolderGroups';
import { resolveCustomerUnconfirmedReason } from '@shared/customerIdentity';
import { MultiCustomerBadge } from '@/components/MultiCustomerBadge';
import type { Document, DocumentMaster } from '@shared/types';

// ============================================
// 型定義
// ============================================

interface CustomerSubGroupProps {
  documents: Document[];
  furiganaMap?: Map<string, string>;
  /** 書類マスター。カテゴリフォルダ表示の解決に使用（未取得時は書類種別表示にフォールバック） */
  documentMasters?: DocumentMaster[];
  onDocumentSelect?: (documentId: string) => void;
  /** error 書類の「再試行」(#524)。未指定時はボタン非表示 */
  onRetry?: (document: Document) => void;
  /** 同姓同名バッジ判定用(未指定時は「選択待ち」のみ、同姓同名バッジは出さない) */
  identityLookup?: CustomerIdentityLookup;
  /**
   * 契約終了切替ボタンの対象顧客を特定する名前キー索引(担当CM別のみ)。
   * 未指定時はボタンを出さない(ContractEndedToggleはQueryClientを要するため、渡されたときだけ描画する)
   */
  customerNameIndex?: CustomerNameIndex;
  /** 利用者見出しの正式表記の解決(ADR-0034) */
  resolveOfficialName?: OfficialNameResolver;
}

interface CustomerGroup {
  customerKey: string;
  customerName: string;
  documents: Document[];
  latestAt: Timestamp | null;
}


function groupByCustomer(
  documents: Document[],
  furiganaMap?: Map<string, string>
): CustomerGroup[] {
  const groupMap = new Map<string, CustomerGroup>();

  for (const doc of documents) {
    const key = doc.customerKey || doc.customerName || '未判定';
    const name = doc.customerName || '未判定';

    if (!groupMap.has(key)) {
      groupMap.set(key, {
        customerKey: key,
        customerName: name,
        documents: [],
        latestAt: null,
      });
    }

    const group = groupMap.get(key)!;
    group.documents.push(doc);

    // 最新日時を更新
    if (doc.processedAt) {
      if (!group.latestAt || doc.processedAt.toMillis() > group.latestAt.toMillis()) {
        group.latestAt = doc.processedAt;
      }
    }
  }

  const groups = Array.from(groupMap.values());

  // ふりがなマップがある場合はあいうえお順、なければ件数順
  if (furiganaMap && furiganaMap.size > 0) {
    return groups.sort((a, b) => {
      const readingA = furiganaMap.get(a.customerName) ?? '';
      const readingB = furiganaMap.get(b.customerName) ?? '';
      if (readingA && !readingB) return -1;
      if (!readingA && readingB) return 1;
      if (!readingA && !readingB) return a.customerName.localeCompare(b.customerName, 'ja');
      return readingA.localeCompare(readingB, 'ja');
    });
  }
  return groups.sort((a, b) => b.documents.length - a.documents.length);
}

// ============================================
// ドキュメント行コンポーネント
// ============================================

interface DocumentRowProps {
  document: Document;
  onClick: () => void;
  onRetry?: (document: Document) => void;
  identityLookup?: CustomerIdentityLookup;
}

function DocumentRow({ document, onClick, onRetry, identityLookup }: DocumentRowProps) {
  const statusConfig = getStatusConfig(document.status);

  // 選択待ち判定
  const needsCustomerConfirmation = !isCustomerConfirmed(document);
  const needsOfficeConfirmation =
    document.officeConfirmed === false &&
    document.officeCandidates &&
    document.officeCandidates.length > 0;

  // 同姓同名判定(2026-07-26追加)。identityLookup未指定時はDrive未接続テナント等を想定しnull扱い。
  const unconfirmedReason = identityLookup
    ? resolveCustomerUnconfirmedReason(document, {
        customerMasterName: document.customerId
          ? (identityLookup.customerMasterNameById.get(document.customerId) ?? null)
          : null,
        sameNameCollisionNames: identityLookup.sameNameCollisionNames,
      })
    : null;
  const isSameNameCollision = unconfirmedReason === 'same-name-collision';
  const needsReview = needsCustomerConfirmation || needsOfficeConfirmation || isSameNameCollision;

  // バッジ文言優先順位: 同姓同名(実害が大きい) > 選択待ち。title は該当する全理由を列挙し、
  // needsReview合成による「事業所要対応が同姓同名バッジの裏で隠れる」ことを防ぐ
  // (Codex plan review指摘、2026-07-26)。
  const reviewReasons: string[] = [];
  if (isSameNameCollision) {
    reviewReasons.push('同姓同名の利用者マスターが複数あります。書類詳細で正しい利用者を選び直してください');
  } else if (needsCustomerConfirmation) {
    // Issue #1034: 顧客だけが未確定(同姓同名以外の理由)の場合、以前は理由が一切表示されず
    // 「なぜ選択待ちが消えないか」が伝わらなかった。
    reviewReasons.push('利用者が未確定です。書類詳細で候補を選択するか、確認済みにすると表示中の候補で確定します');
  }
  if (needsOfficeConfirmation) {
    reviewReasons.push('事業所が未選択です');
  }
  const reviewTitle = reviewReasons.length > 0 ? reviewReasons.join('。') : undefined;

  // OCR未確認
  const isUnverified = !document.verified;

  return (
    <div
      className="flex items-center gap-3 px-4 py-2 cursor-pointer transition-colors hover:bg-gray-100"
      onClick={onClick}
    >
      <FileText className="h-4 w-4 flex-shrink-0 text-gray-400" />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-gray-900 truncate">
          {getDisplayFileName(document)}
        </p>
        <p className="text-xs text-gray-500 truncate">
          {document.documentType || '未判定'}
        </p>
        <MultiCustomerBadge document={document} />
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">
        {/* ページ数 (#525): 0 (旧形式 doc) は非表示 */}
        {document.totalPages > 0 && (
          <span className="text-xs text-gray-400 hidden sm:inline">
            {document.totalPages}ページ
          </span>
        )}
        <span className="text-xs text-gray-500 hidden sm:inline">
          {/* Issue #1035: 利用者フォルダ内は書類日付(fileDate)ではなく登録日(processedAt)を
              表示する。並び順は既にprocessedAt降順(useDocumentGroups.ts)のため変更不要。 */}
          {formatTimestamp(document.processedAt)}
        </span>
        {needsReview ? (
          <Badge
            variant="outline"
            className="bg-orange-100 text-orange-800 border-orange-300 text-xs"
            title={reviewTitle}
          >
            {isSameNameCollision && <Users className="mr-1 h-3 w-3 inline" />}
            {isSameNameCollision ? '同姓同名' : '選択待ち'}
          </Badge>
        ) : (
          <Badge variant={statusConfig.variant} className="text-xs">
            {statusConfig.label}
          </Badge>
        )}
        {isUnverified && (
          <Badge variant="outline" className="bg-amber-50 text-amber-700 border-amber-300 text-xs">
            未確認
          </Badge>
        )}
        {document.status === 'error' && onRetry && (
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs text-blue-600 border-blue-300 hover:bg-blue-50"
            onClick={(e) => {
              e.stopPropagation();
              onRetry(document);
            }}
          >
            <RefreshCw className="h-3 w-3 sm:mr-1" />
            <span className="hidden sm:inline">再試行</span>
          </Button>
        )}
      </div>
    </div>
  );
}

// ============================================
// フォルダサブグループ (#527: 担当CM → 利用者 → フォルダ → 書類 の第3階層)
// フォルダの単位はカテゴリ（master.category、kaname要望 2026-07-16）。
// カテゴリ解決できない書類は種別名フォルダのまま残る。
// 集約ロジック本体は lib/buildCustomerFolderGroups.ts（純粋関数・テスト済み）。
// 件数は渡された documents 配列のクライアント集約(既存の顧客サブグループと同一方式)。
// 呼び出し元(GroupDocumentList)が担当CM別表示では全ページ読み込み完了後にのみ本コンポーネントを
// マウントするため(Issue #1032)、ここでの documents は常に全件が揃っている前提でよい。
// ============================================

interface FolderGroupItemProps {
  group: FolderGroup;
  isExpanded: boolean;
  onToggle: () => void;
  onDocumentSelect?: (documentId: string) => void;
  onRetry?: (document: Document) => void;
  identityLookup?: CustomerIdentityLookup;
}

function FolderGroupItem({
  group,
  isExpanded,
  onToggle,
  onDocumentSelect,
  onRetry,
  identityLookup,
}: FolderGroupItemProps) {
  return (
    <div className="border-b border-gray-50 last:border-0">
      <button
        onClick={onToggle}
        className="flex w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-gray-100"
      >
        {isExpanded ? (
          <ChevronDown className="h-4 w-4 flex-shrink-0 text-gray-400" />
        ) : (
          <ChevronRight className="h-4 w-4 flex-shrink-0 text-gray-400" />
        )}
        <FolderOpen className="h-4 w-4 flex-shrink-0 text-amber-500" />
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <span className="text-sm text-gray-800 truncate">{group.label}</span>
          <Badge variant="outline" className="text-xs">
            {group.documents.length}件
          </Badge>
        </div>
      </button>

      {isExpanded && (
        <div className="bg-white ml-6">
          {group.documents.map((doc) => (
            <DocumentRow
              key={doc.id}
              document={doc}
              onClick={() => onDocumentSelect?.(doc.id)}
              onRetry={onRetry}
              identityLookup={identityLookup}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ============================================
// 顧客グループアイテムコンポーネント
// ============================================

interface CustomerGroupItemProps {
  group: CustomerGroup;
  documentMasters?: DocumentMaster[];
  isExpanded: boolean;
  onToggle: () => void;
  onDocumentSelect?: (documentId: string) => void;
  onRetry?: (document: Document) => void;
  identityLookup?: CustomerIdentityLookup;
  customerNameIndex?: CustomerNameIndex;
  officialName?: string;
}

function CustomerGroupItem({
  group,
  documentMasters,
  isExpanded,
  onToggle,
  onDocumentSelect,
  onRetry,
  identityLookup,
  customerNameIndex,
  officialName,
}: CustomerGroupItemProps) {
  // フォルダサブグループの展開状態 (#527)。顧客を閉じると状態ごと破棄される
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const folderGroups = useMemo(
    () => buildCustomerFolderGroups(group.documents, documentMasters),
    [group.documents, documentMasters]
  );

  const toggleFolder = (label: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(label)) {
        next.delete(label);
      } else {
        next.add(label);
      }
      return next;
    });
  };

  return (
    <div className="border-b border-gray-100 last:border-0">
      {/* 顧客グループヘッダー(契約終了切替はbuttonの入れ子を避けて外側に並べる。狭い画面では次の行へ折り返す) */}
      <div className="flex flex-wrap items-center">
      <button
        onClick={onToggle}
        className="flex min-w-0 flex-1 basis-56 items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-gray-100"
      >
        {isExpanded ? (
          <ChevronDown className="h-4 w-4 flex-shrink-0 text-gray-400" />
        ) : (
          <ChevronRight className="h-4 w-4 flex-shrink-0 text-gray-400" />
        )}
        <Users className="h-4 w-4 flex-shrink-0 text-blue-500" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-gray-800 truncate">
              {formatCustomerNameForDisplay(officialName ?? group.customerName)}
            </span>
            <Badge variant="outline" className="text-xs">
              {group.documents.length}件
            </Badge>
          </div>
          <div className="text-xs text-gray-400 mt-0.5">
            最終更新: {formatTimestamp(group.latestAt)}
          </div>
        </div>
      </button>
      {customerNameIndex && (
        <ContractEndedToggle
          customer={findCustomerForGroupKey(normalizeGroupKey(group.customerKey), customerNameIndex)}
        />
      )}
      </div>

      {/* 顧客グループ内のフォルダサブグループ（展開時、#527: 4 階層化） */}
      {isExpanded && (
        <div className="bg-white border-t border-gray-50 ml-6">
          {folderGroups.map((folder) => (
            <FolderGroupItem
              key={folder.label}
              group={folder}
              isExpanded={expandedFolders.has(folder.label)}
              onToggle={() => toggleFolder(folder.label)}
              onDocumentSelect={onDocumentSelect}
              onRetry={onRetry}
              identityLookup={identityLookup}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ============================================
// メインコンポーネント
// ============================================

export function CustomerSubGroup({
  documents,
  furiganaMap,
  documentMasters,
  onDocumentSelect,
  onRetry,
  identityLookup,
  customerNameIndex,
  resolveOfficialName,
}: CustomerSubGroupProps) {
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());

  // ドキュメントを顧客ごとにグループ化（ふりがなマップがあればあいうえお順）
  const customerGroups = useMemo(
    () => groupByCustomer(documents, furiganaMap),
    [documents, furiganaMap]
  );

  const toggleGroup = (customerKey: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(customerKey)) {
        next.delete(customerKey);
      } else {
        next.add(customerKey);
      }
      return next;
    });
  };

  if (customerGroups.length === 0) {
    return (
      <div className="py-4 text-center text-sm text-gray-500">
        このグループには書類がありません
      </div>
    );
  }

  return (
    <div className="divide-y divide-gray-100">
      {customerGroups.map((group) => (
        <CustomerGroupItem
          key={group.customerKey}
          group={group}
          documentMasters={documentMasters}
          isExpanded={expandedGroups.has(group.customerKey)}
          onToggle={() => toggleGroup(group.customerKey)}
          onDocumentSelect={onDocumentSelect}
          onRetry={onRetry}
          identityLookup={identityLookup}
          customerNameIndex={customerNameIndex}
          officialName={resolveOfficialName?.(undefined, group.customerName)}
        />
      ))}
    </div>
  );
}
