/**
 * 監査スクリプトの出力で、マスターの名前を既定で伏せるための整形。
 *
 * 実行ログには、マスターの名前などの業務データを残さない。
 * 名前を確認するときは、手元の端末で `--show-names` を付けて実行する(CI 上では指定しても出さない)。
 */

export interface MasterEntry {
  id: string;
  name: string;
  data: { shortName?: string; aliases?: string[]; notes?: string; isDuplicate?: boolean };
}

export function shouldShowNames(args: string[], env: Record<string, string | undefined>): boolean {
  return args.includes('--show-names') && !env.GITHUB_ACTIONS && !env.CI;
}

/** 非表示時は ID も出さない。名前を ID にする経路があり、形からは自動採番かを判定できないため */
export function idLabel(id: string, show: boolean, seq: number): string {
  return show ? id : `#${seq}(非表示)`;
}

export function formatMaster({ id, name, data }: MasterEntry, show: boolean, seq = 1): string[] {
  const head = [`id=${idLabel(id, show, seq)}`];
  if (!show) {
    return [...head, `  length=${name.length}`, `  isDuplicate=${data.isDuplicate ?? false}`];
  }
  return [
    ...head,
    `  name="${name}" (length=${name.length})`,
    `  shortName="${data.shortName || ''}"`,
    `  aliases=${JSON.stringify(data.aliases || [])}`,
    `  isDuplicate=${data.isDuplicate ?? false}`,
    `  notes="${data.notes || ''}"`,
  ];
}

export function describeError(err: unknown, show: boolean): string {
  const e = err as { name?: string; code?: unknown; message?: string; stack?: string };
  if (show) return String(e?.stack || e?.message || err);
  return `${e?.name || 'Error'} code=${String(e?.code ?? 'unknown')}(詳細は手元で --show-names を付けて確認)`;
}
