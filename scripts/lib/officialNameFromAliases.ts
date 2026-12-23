/**
 * 別表記に残っている旧字体を正式表記にする対象の判定とログ行(ADR-0034)。
 * ログは公開CIに出るため、利用者IDと件数だけにする(氏名を含めない)。
 */
import { hasUnreadableChar } from '../../shared/customerOfficialName';
import { variantAliases } from './customerOfficialNameAudit';

export interface AliasMaster {
  id: string;
  name?: unknown;
  aliases?: unknown;
  officialName?: unknown;
}

const stripSpaces = (s: string): string => s.replace(/\s+/g, '');
const cleanSpaces = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * learnedAliases は利用者IDごとの「学習で追加された別表記」(aliasLearningLogs)。OCRの読み違いが
 * 旧字体に見えることがあるため、根拠にしない。マスター画面で手で足した別表記も履歴に残ることがあるが、
 * 区別できないので同じく根拠にしない(書かない側に倒す)。
 */
export function planOfficialNamesFromAliases(
  masters: readonly AliasMaster[],
  learnedAliases: ReadonlyMap<string, ReadonlySet<string>> = new Map()
) {
  const targets: Array<{ id: string; officialName: string }> = [];
  let ambiguous = 0;
  let learnedOnly = 0;

  for (const master of masters) {
    if (typeof master.officialName === 'string' && master.officialName !== '') continue;
    const learned = learnedAliases.get(master.id);
    const usable = (Array.isArray(master.aliases) ? master.aliases : []).filter(
      (a): a is string => typeof a === 'string' && !learned?.has(a.trim()) && !hasUnreadableChar(a)
    );
    const variants = variantAliases({ name: master.name, aliases: usable });
    if (variants.length === 0 && variantAliases(master).length > 0) learnedOnly++;
    if (variants.length > 1) ambiguous++;
    if (variants.length !== 1) continue;
    // 判定は空白を除いて行うので、書く値は元の別表記から選ぶ(保存名と同じく空白のあるものを優先)
    const originals = usable.filter((a) => stripSpaces(a) === variants[0]).map(cleanSpaces);
    const spaced = /\s/.test(cleanSpaces(master.name as string));
    targets.push({ id: master.id, officialName: originals.find((a) => /\s/.test(a) === spaced) ?? originals[0]! });
  }

  return { targets, ambiguous, learnedOnly };
}

/** 戻すときに完全一致で照合できるよう、Firestoreの時刻を丸めずに出す */
export const formatUpdateTime = (t: { seconds: number; nanoseconds: number }): string =>
  `${t.seconds}.${String(t.nanoseconds).padStart(9, '0')}`;

/** writtenAtは書込み後の更新時刻。戻すときに、後から直された利用者を消さないための照合に使う */
export const formatPlanLine = (action: 'SET' | 'SKIP', customerId: string, writtenAt?: string): string =>
  `  ${action}: ${customerId}${writtenAt ? ` updateTime=${writtenAt}` : ''}`;

export interface AliasCounts {
  target: number;
  ambiguous: number;
  learnedOnly: number;
  updated: number;
  conflict: number;
}

export function formatAliasSummary(counts: AliasCounts, dryRun: boolean): string[] {
  return [
    `対象: ${counts.target}件`,
    `候補が複数のため対象外: ${counts.ambiguous}件`,
    `学習・読めない字の別表記しか無いため対象外: ${counts.learnedOnly}件`,
    ...(dryRun ? [] : [`設定済み: ${counts.updated}件`, `同時に編集・削除されたため飛ばした: ${counts.conflict}件`]),
  ];
}
