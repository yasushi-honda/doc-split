/**
 * ドキュメント検索フック
 *
 * searchDocuments Callable Function を呼び出して検索を実行
 * - debounce対応
 * - ページネーション対応
 * - キャッシュ対応（TanStack Query）
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { callFunction } from '@/lib/callFunction';

/** 検索結果ドキュメント */
export interface SearchResultDocument {
  id: string;
  fileName: string;
  customerId?: string;
  customerName: string;
  officeName: string;
  documentType: string;
  fileDate: string | null;
  score: number;
}

/** 検索結果 */
export interface SearchResult {
  documents: SearchResultDocument[];
  total: number;
  hasMore: boolean;
  /**
   * Issue #402 段階2 OOM ガード発動時のみ true。BE 側 (functions/src/search/searchDocuments.ts)
   * の SearchResult 型と同期する optional field。true のとき total = MAX_GETALL (= 取得件数)
   * で、実マッチ件数は actualMatchedCount を参照。
   */
  truncated?: boolean;
  /**
   * Issue #402 段階2 OOM ガード発動時のみ存在。truncate 前の実マッチ件数。
   * SearchBar で「上位 N 件のみ表示しています (実 M 件中)」バナー表示用 (Issue #497)。
   */
  actualMatchedCount?: number;
  /**
   * 完全一致優先(contract=2)のときだけ付く(functions/src/search/searchDocuments.ts と同期)。
   * 'exact': 検索語の全ての語が含まれる書類だけ / 'fuzzy': 確認できた範囲に完全一致が無く、従来の緩い一致を返した
   */
  matchMode?: 'exact' | 'fuzzy';
  /** 候補を全件照合し切ったか。false は候補が多く、一部だけ確認した */
  scanComplete?: boolean;
  /** この結果集合を表す識別子。ページ間で食い違ったら、先頭から取り直す */
  resultSetId?: string;
}

/** 検索リクエスト */
interface SearchRequest {
  query: string;
  limit?: number;
  offset?: number;
  /** 検索契約のバージョン。2 で完全一致優先・resultSetId を有効にする */
  contract?: number;
  /** サーバーのページ別キャッシュを使わず計算し直す(ページ間の食い違いからの取り直し用) */
  noCache?: boolean;
}

/** 完全一致優先の検索契約のバージョン(サーバーと同じ値) */
const SEARCH_CONTRACT = 2;

/** 検索フックの戻り値 */
interface UseSearchResult {
  query: string;
  setQuery: (query: string) => void;
  results: SearchResultDocument[];
  total: number;
  hasMore: boolean;
  /**
   * Issue #402 段階2 OOM ガード発動時のみ true。SearchBar の表示判定は
   * `truncated && actualMatchedCount > 0` の AND 条件 (BE contract 違反時の防御短絡)。
   * BE が field を返さない場合は `?? false` でフォールバック。
   */
  truncated: boolean;
  /**
   * Issue #402 段階2 OOM ガード発動時のみ BE から付与される (optional)。truncate 前の
   * 実マッチ件数。FE では未発動時 / フィールド欠落時に 0 にフォールバック (`?? 0`)。
   * 0 のときは BE contract 違反として SearchBar のバナーは非表示 (上の AND 短絡)。
   */
  actualMatchedCount: number;
  /** 先頭ページの matchMode(検索語ごとに1つ)。旧サーバーでは undefined */
  matchMode: 'exact' | 'fuzzy' | undefined;
  /** 候補を全件照合し切ったか(旧サーバーでは完了扱い) */
  scanComplete: boolean;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  search: (query: string) => void;
  loadMore: () => void;
  reset: () => void;
}

/**
 * 検索API呼び出し
 */
async function searchDocumentsApi(request: SearchRequest): Promise<SearchResult> {
  return callFunction<SearchRequest, SearchResult>(
    'searchDocuments', request, { timeout: 30_000 }
  );
}

/**
 * ドキュメント検索フック
 *
 * 各ページを1回ずつ結合する(useInfiniteQuery)。以前は1ページ目を蓄積せず、2ページ目以降の
 * data.documents を「蓄積」と「表示」の両方に足していたため、「もっと見る」で先頭ページが消え、
 * 2ページ目が重複していた。
 *
 * ページごとにサーバー側でキャッシュされた結果が別時点のものだと、offset の境界で重複・欠落する。
 * 全ページが同じ結果集合(resultSetId)かを確かめ、食い違ったらキャッシュを使わずに全ページを
 * 取り直す(1検索につき1回まで。取り直しても食い違う場合は、データが動いているだけなので繰り返さない)。
 */
export function useSearch(): UseSearchResult {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const limit = 20;
  // 次のリクエストでサーバーのキャッシュを使わない(取り直し中だけ true)
  const bypassCacheRef = useRef(false);
  // この検索語で、取り直しを既に行ったか
  const refetchedRef = useRef(false);

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey: ['search', query],
    queryFn: ({ pageParam }) =>
      searchDocumentsApi({
        query,
        limit,
        offset: pageParam,
        contract: SEARCH_CONTRACT,
        ...(bypassCacheRef.current ? { noCache: true } : {}),
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => (lastPage.hasMore ? allPages.length * limit : undefined),
    enabled: query.length >= 2,  // 2文字以上で検索開始
    staleTime: 5 * 60 * 1000,  // 5分キャッシュ
  });

  const pages = data?.pages ?? [];
  const firstPage = pages[0];
  const lastPage = pages[pages.length - 1];

  // ページ間の結果集合の食い違いを検知したら、1回だけ、キャッシュを使わずに取り直す
  const firstSetId = firstPage?.resultSetId;
  const mismatch =
    firstSetId !== undefined &&
    pages.some((p) => p.resultSetId !== undefined && p.resultSetId !== firstSetId);
  useEffect(() => {
    if (!mismatch || refetchedRef.current || isFetchingNextPage) return;
    refetchedRef.current = true;
    bypassCacheRef.current = true;
    void refetch().finally(() => {
      bypassCacheRef.current = false;
    });
  }, [mismatch, isFetchingNextPage, refetch]);

  // 検索実行
  const search = useCallback((newQuery: string) => {
    refetchedRef.current = false;
    bypassCacheRef.current = false;
    setQuery(newQuery);
  }, []);

  // もっと読み込む
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  // リセット
  const reset = useCallback(() => {
    refetchedRef.current = false;
    bypassCacheRef.current = false;
    setQuery('');
    queryClient.invalidateQueries({ queryKey: ['search'] });
  }, [queryClient]);

  // 食い違いが残っている間(取り直し前・取り直し中・取り直し失敗・再び食い違い)は、先頭ページと
  // 同じ結果集合の連続したページだけを表示する(重複・欠落のある混在表示を出さない)
  const visiblePages = mismatch
    ? pages.slice(
        0,
        Math.max(
          1,
          pages.findIndex((p) => p.resultSetId !== undefined && p.resultSetId !== firstSetId)
        )
      )
    : pages;

  return {
    query,
    setQuery: search,
    results: visiblePages.flatMap((p) => p.documents),
    total: lastPage?.total || 0,
    hasMore: hasNextPage || false,
    truncated: firstPage?.truncated ?? false,
    actualMatchedCount: firstPage?.actualMatchedCount ?? 0,
    matchMode: firstPage?.matchMode,
    scanComplete: firstPage?.scanComplete ?? true,
    isLoading,
    isError,
    error: error as Error | null,
    search,
    loadMore,
    reset,
  };
}

/**
 * debounce付き検索フック
 */
export function useDebouncedSearch(debounceMs: number = 300): UseSearchResult {
  const searchHook = useSearch();
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [timeoutId, setTimeoutId] = useState<NodeJS.Timeout | null>(null);

  const setQuery = useCallback((newQuery: string) => {
    setDebouncedQuery(newQuery);

    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    const id = setTimeout(() => {
      searchHook.search(newQuery);
    }, debounceMs);

    setTimeoutId(id);
  }, [searchHook, debounceMs, timeoutId]);

  // リセット（debouncedQueryもクリア）
  const reset = useCallback(() => {
    setDebouncedQuery('');
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    searchHook.reset();
  }, [searchHook, timeoutId]);

  return {
    ...searchHook,
    query: debouncedQuery,
    setQuery,
    reset,
  };
}
