/**
 * 検索バーコンポーネント
 *
 * 機能:
 * - 検索入力
 * - debounce対応
 * - 検索結果ドロップダウン表示
 * - 結果クリックで詳細モーダル表示
 */

import { useState, useRef, useEffect } from 'react';
import { Search, X, Loader2, FileText } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { useDebouncedSearch, type SearchResultDocument } from '@/hooks/useSearch';
import { useCustomerDisplayName } from '@/hooks/useCustomerDisplayName';
import { CONSTANTS } from '@shared/types';

/**
 * 完全一致優先の結果についてのお知らせ文。
 * - exact + 全件確認済み: なし
 * - exact + 一部のみ確認: 一部のみ確認した結果
 * - fuzzy: 「検索結果の中に」完全一致が無いと伝える(索引の範囲での確認なので、書類全体で0件とは断定しない)。
 *   一部のみ確認のときは「完全一致なし」とは言わない
 * - matchMode なし(旧サーバー): なし
 */
function getMatchNotice(matchMode: 'exact' | 'fuzzy' | undefined, scanComplete: boolean): string | null {
  if (matchMode === 'exact') {
    return scanComplete ? null : '候補が多く、一部のみ確認した結果です。検索語句を追加すると絞り込めます。';
  }
  if (matchMode === 'fuzzy') {
    return scanComplete
      ? '検索結果の中に完全に一致する書類がないため、近い候補を表示しています。'
      : '候補が多く、一部のみ確認しました。近い候補を表示しています。';
  }
  return null;
}

interface SearchBarProps {
  onResultClick?: (documentId: string) => void;
}

export function SearchBar({ onResultClick }: SearchBarProps) {
  const {
    query,
    setQuery,
    results,
    total,
    hasMore,
    truncated,
    actualMatchedCount,
    matchMode,
    scanComplete,
    isLoading,
    isError,
    loadMore,
    reset,
  } = useDebouncedSearch(300);

  // 結果があるときだけ利用者マスターを読む(正式表記の表示、ADR-0034)
  const customerDisplayName = useCustomerDisplayName(results.length > 0);

  // 完全一致優先の結果についてのお知らせ(書類が表示される場合)
  const matchNotice = getMatchNotice(matchMode, scanComplete);

  const [isOpen, setIsOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // クリック外で閉じる
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node) &&
        inputRef.current &&
        !inputRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // 検索入力変更
  const handleInputChange = (value: string) => {
    setQuery(value);
    setIsOpen(value.length >= 2);
  };

  // 結果クリック
  const handleResultClick = (doc: SearchResultDocument) => {
    onResultClick?.(doc.id);
    setIsOpen(false);
  };

  // クリアボタン
  const handleClear = () => {
    reset();
    setIsOpen(false);
    inputRef.current?.focus();
  };

  return (
    <div className="relative w-full">
      {/* 検索入力 */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={inputRef}
          type="text"
          placeholder="利用者名、事業所名、書類種別で検索..."
          value={query}
          onChange={(e) => handleInputChange(e.target.value)}
          onFocus={() => query.length >= 2 && setIsOpen(true)}
          className="pl-9 pr-9"
        />
        {query && (
          <Button
            variant="ghost"
            size="sm"
            className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2 p-0"
            onClick={handleClear}
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>

      {/* 検索結果ドロップダウン */}
      {isOpen && (
        <Card
          ref={dropdownRef}
          className="absolute z-50 mt-1 w-full max-h-96 overflow-y-auto shadow-lg"
        >
          <CardContent className="p-2">
            {/* ローディング */}
            {isLoading && (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                <span className="ml-2 text-sm text-muted-foreground">検索中...</span>
              </div>
            )}

            {/* エラー */}
            {isError && (
              <div className="py-4 text-center text-sm text-destructive">
                検索中にエラーが発生しました
              </div>
            )}

            {/* 結果なし。候補が多く一部のみ確認した場合は、「見つかりません」を断定せず確認範囲を伝える */}
            {!isLoading && !isError && results.length === 0 && query.length >= 2 && (
              <div className="py-4 text-center text-sm text-muted-foreground">
                該当する書類が見つかりません
                {scanComplete === false && (
                  <div role="status" className="mt-1 text-xs">
                    候補が多く、一部のみ確認しました。検索語句を追加すると絞り込めます。
                  </div>
                )}
              </div>
            )}

            {/* 結果リスト */}
            {!isLoading && results.length > 0 && (
              <>
                {/*
                 * OOM ガード発動時のみ表示するバナー (Issue #402 段階2 / Issue #497)。
                 * silent loss を semi-silent に格上げ: ユーザーが「上位 N 件のみ」事実に
                 * 気付ける状態を作る。BE 側 (functions/src/search/searchDocuments.ts) で
                 * MAX_GETALL=500 超過時のみ truncated=true + actualMatchedCount を付与。
                 */}
                {truncated && actualMatchedCount > 0 && (
                  <div
                    role="status"
                    className="mb-2 rounded border border-yellow-300 bg-yellow-50 px-2 py-1.5 text-xs text-yellow-900 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-200"
                  >
                    該当が多すぎるため上位 {total} 件のみ表示しています（{actualMatchedCount} 件中）。検索語句を追加すると絞り込めます。
                  </div>
                )}
                {/*
                 * 完全一致優先 (matchMode は contract=2 のときだけ付く)。完全一致が無く従来の緩い一致を
                 * 返したとき・候補が多く一部のみ確認したときに伝える。
                 */}
                {matchNotice && (
                  <div
                    role="status"
                    className="mb-2 rounded border border-yellow-300 bg-yellow-50 px-2 py-1.5 text-xs text-yellow-900 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-200"
                  >
                    {matchNotice}
                  </div>
                )}
                <div className="mb-2 px-2 text-xs text-muted-foreground">
                  {total}件の結果
                </div>
                <div className="space-y-1">
                  {results.map((doc) => (
                    <SearchResultItem
                      key={doc.id}
                      document={doc}
                      customerLabel={customerDisplayName(doc.customerId, doc.customerName)}
                      onClick={() => handleResultClick(doc)}
                    />
                  ))}
                </div>
                {hasMore && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-2 w-full"
                    onClick={loadMore}
                  >
                    もっと見る
                  </Button>
                )}
              </>
            )}

            {/* 入力促進 */}
            {query.length < 2 && (
              <div className="py-4 text-center text-sm text-muted-foreground">
                2文字以上入力してください
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

/** 検索結果アイテム */
function SearchResultItem({
  document,
  customerLabel,
  onClick,
}: {
  customerLabel: string;
  document: SearchResultDocument;
  onClick: () => void;
}) {
  return (
    <button
      className="w-full rounded-md p-2 text-left hover:bg-muted transition-colors"
      onClick={onClick}
    >
      <div className="flex items-start gap-2">
        <FileText className="mt-0.5 h-4 w-4 flex-shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">
              {customerLabel || '不明利用者'}
            </span>
            <Badge variant="outline" className="text-xs shrink-0">
              {document.documentType || CONSTANTS.FILE_NAME_UNKNOWN_DOCUMENT}
            </Badge>
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
            <span className="truncate">{document.officeName || '不明事業所'}</span>
            {document.fileDate && (
              <>
                <span>•</span>
                <span>{document.fileDate}</span>
              </>
            )}
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">
            {document.fileName}
          </div>
        </div>
      </div>
    </button>
  );
}
