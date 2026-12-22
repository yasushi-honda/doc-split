/**
 * 利用者名の旧字体対応(kanameone相談⑤)の事前調査。件数だけを返す純粋関数。
 * 公開リポジトリのCIログに出すため、戻り値に氏名・固定文字列を含めない。
 */
import { foldKanjiVariants, KANJI_VARIANT_TARGETS } from '../../shared/gaijiMap';
import { findSameNameCollisionNames, stripInternalSpaces } from '../../shared/customerIdentity';

export interface AuditMaster {
  id: string;
  name?: unknown;
  aliases?: unknown;
}

export interface AuditDocument {
  customerId?: unknown;
  customerName?: unknown;
  careManager?: unknown;
  driveFileId?: unknown;
}

const nameKey = (value: unknown): string =>
  typeof value === 'string' ? foldKanjiVariants(stripInternalSpaces(value)) : '';

/** 別表記のうち、新字体へ寄せると現在の保存名になるもの(=元の表記の候補) */
function variantAliases(master: AuditMaster): string[] {
  const { name, aliases } = master;
  if (typeof name !== 'string' || !Array.isArray(aliases)) return [];
  const own = stripInternalSpaces(name);
  const found = aliases
    .filter((a): a is string => typeof a === 'string')
    .map(stripInternalSpaces)
    .filter((a) => a !== own && foldKanjiVariants(a) === own);
  return [...new Set(found)];
}

export function auditCustomerOfficialName(masters: AuditMaster[], documents: AuditDocument[]) {
  const candidateIds = new Set<string>();
  const mastersByKey = new Map<string, string[]>();
  let recoverableFromAlias = 0;
  let ambiguousAlias = 0;
  let containsVariantTargetChar = 0;

  for (const master of masters) {
    const key = nameKey(master.name);
    if (!key) continue;
    mastersByKey.set(key, [...(mastersByKey.get(key) ?? []), master.id]);
    const variants = variantAliases(master);
    const hasTarget = [...(master.name as string)].some((c) => KANJI_VARIANT_TARGETS.has(c));
    if (variants.length === 1) recoverableFromAlias++;
    if (variants.length > 1) ambiguousAlias++;
    if (hasTarget) containsVariantTargetChar++;
    if (hasTarget || variants.length > 0) candidateIds.add(master.id);
  }

  let total = 0;
  let withoutCustomerId = 0;
  let withoutCustomerIdAmbiguous = 0;
  let driveExported = 0;
  const careManagersByCustomer = new Map<string, Set<string>>();

  for (const document of documents) {
    const hasId = typeof document.customerId === 'string' && document.customerId !== '';
    const matches = hasId
      ? [document.customerId as string]
      : (mastersByKey.get(nameKey(document.customerName)) ?? []);
    if (!matches.some((id) => candidateIds.has(id))) continue;

    total++;
    if (!hasId) {
      withoutCustomerId++;
      if (matches.length > 1) withoutCustomerIdAmbiguous++;
    }
    if (document.driveFileId) {
      driveExported++;
      // 同名で利用者を特定できない書類は、利用者単位の件数に入れない
      if (matches.length !== 1) continue;
      const set = careManagersByCustomer.get(matches[0]!) ?? new Set<string>();
      set.add(typeof document.careManager === 'string' ? stripInternalSpaces(document.careManager) : '');
      careManagersByCustomer.set(matches[0]!, set);
    }
  }

  const sameNameRaw = findSameNameCollisionNames(masters as Array<{ name: string }>);

  return {
    customers: {
      total: masters.length,
      recoverableFromAlias,
      ambiguousAlias,
      containsVariantTargetChar,
      sameNameGroups: new Set([...sameNameRaw].map(stripInternalSpaces)).size,
    },
    documentsOfCandidates: {
      total,
      withoutCustomerId,
      withoutCustomerIdAmbiguous,
      driveExported,
      customersExported: careManagersByCustomer.size,
      customersExportedUnderMultipleCareManagers: [...careManagersByCustomer.values()].filter(
        (s) => s.size > 1,
      ).length,
    },
  };
}

const SEGMENT_TYPES = new Set(['fixed', 'careManager', 'customer', 'documentCategory', 'date']);
const FURIGANA_FALLBACKS = new Set(['stop', 'useNameInitial']);

/** 設定値は検証されずに保存されうるため、既知の値だけを出す */
const known = (value: unknown, allowed: ReadonlySet<string>): string =>
  typeof value === 'string' && allowed.has(value) ? value : 'invalid';

export function summarizeDriveSettings(
  drive: Record<string, unknown>,
  features: Record<string, unknown>,
) {
  const { template, furiganaFallback } = drive;
  return {
    templateSegmentTypes: Array.isArray(template)
      ? template.map((segment) => known((segment as { type?: unknown } | null)?.type, SEGMENT_TYPES))
      : template === undefined
        ? []
        : ['invalid'],
    furiganaFallback: known(furiganaFallback ?? 'stop', FURIGANA_FALLBACKS),
    driveExport: features.driveExport === true,
    driveFolderClaimRead: features.driveFolderClaimRead === true,
  };
}
