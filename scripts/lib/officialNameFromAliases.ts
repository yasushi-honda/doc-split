/**
 * 別表記に残っている旧字体を正式表記にする対象の判定とログ行(ADR-0034)。
 * ログは公開CIに出るため、利用者IDと件数だけにする(氏名を含めない)。
 */
import { variantAliases } from './customerOfficialNameAudit';

export interface AliasMaster {
  id: string;
  name?: unknown;
  aliases?: unknown;
  officialName?: unknown;
}

const stripSpaces = (s: string): string => s.replace(/\s+/g, '');
const cleanSpaces = (s: string): string => s.replace(/\s+/g, ' ').trim();

export function planOfficialNamesFromAliases(masters: readonly AliasMaster[]) {
  const targets: Array<{ id: string; officialName: string }> = [];
  let ambiguous = 0;

  for (const master of masters) {
    if (typeof master.officialName === 'string' && master.officialName !== '') continue;
    const variants = variantAliases(master);
    if (variants.length > 1) ambiguous++;
    if (variants.length !== 1) continue;
    // 判定は空白を除いて行うので、書く値は元の別表記から選ぶ(保存名と同じく空白のあるものを優先)
    const originals = (master.aliases as unknown[])
      .filter((a): a is string => typeof a === 'string' && stripSpaces(a) === variants[0])
      .map(cleanSpaces);
    const spaced = /\s/.test(cleanSpaces(master.name as string));
    targets.push({ id: master.id, officialName: originals.find((a) => /\s/.test(a) === spaced) ?? originals[0]! });
  }

  return { targets, ambiguous };
}

export const formatPlanLine = (action: 'SET' | 'CONFLICT', customerId: string): string =>
  `  ${action}: ${customerId}`;

export interface AliasCounts {
  target: number;
  ambiguous: number;
  updated: number;
  conflict: number;
}

export function formatAliasSummary(counts: AliasCounts, dryRun: boolean): string[] {
  return [
    `対象: ${counts.target}件`,
    `候補が複数のため対象外: ${counts.ambiguous}件`,
    ...(dryRun ? [] : [`設定済み: ${counts.updated}件`, `同時に編集されたため飛ばした: ${counts.conflict}件`]),
  ];
}
