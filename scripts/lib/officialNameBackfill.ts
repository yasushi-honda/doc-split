/**
 * displayFileNameの正式表記への再生成(ADR-0034)の判定とログ行。
 * ログは公開CIに出るため、書類IDと件数だけにする(氏名・ファイル名を含めない)。
 */
import { generateDisplayFileName } from '../../shared/generateDisplayFileName';
import { formatFileDateJst, timestampToDateString, type TimestampLike } from '../../shared/timestampHelpers';

export interface BackfillDoc {
  documentType?: string;
  customerName?: string;
  officeName?: string;
  fileDate?: TimestampLike | null;
  fileDateFormatted?: string;
  displayFileName?: string;
}

export type OfficialNamePlan = { kind: 'update'; next: string } | { kind: 'already' } | { kind: 'mismatch' };

/**
 * 今の値が「現在の情報+保存名」で作った値と一致するときだけ、正式表記の値を返す。
 * 日付の出どころは生成箇所で違う(fileDateFormatted / fileDate)ため、候補をすべて試し、一致した日付を保つ。
 */
export function planOfficialNameFileName(doc: BackfillDoc, officialName: string): OfficialNamePlan {
  const dates = [formatFileDateJst(doc.fileDate), doc.fileDateFormatted, timestampToDateString(doc.fileDate)];
  const build = (customerName: string | undefined, fileDate: string | undefined) =>
    generateDisplayFileName({
      documentType: doc.documentType || undefined,
      customerName,
      officeName: doc.officeName || undefined,
      fileDate,
    });
  const current = doc.displayFileName;
  if (!current) return { kind: 'mismatch' };
  if (dates.some((date) => build(officialName, date) === current)) return { kind: 'already' };
  for (const date of dates) {
    if (build(doc.customerName, date) !== current) continue;
    const next = build(officialName, date);
    if (next) return { kind: 'update', next };
  }
  return { kind: 'mismatch' };
}

export const formatDocLine = (action: 'CHANGE' | 'SET' | 'SKIP' | 'CONFLICT', docId: string): string =>
  `  ${action}: ${docId}`;

export interface OfficialNameCounts {
  update: number;
  already: number;
  mismatch: number;
  conflict: number;
}

export function formatOfficialNameSummary(counts: OfficialNameCounts, dryRun: boolean): string[] {
  return [
    `更新${dryRun ? '予定' : '済み'}: ${counts.update}件`,
    `正式表記になっている: ${counts.already}件`,
    `不一致で残した: ${counts.mismatch}件`,
    `同時に編集されたため飛ばした: ${counts.conflict}件`,
  ];
}
