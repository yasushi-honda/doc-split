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

/** 別表記のうち、旧字体の違いだけで現在名と一致するもの(=元の表記の候補) */
function variantAliases(master: AuditMaster): string[] {
  const { name, aliases } = master;
  if (typeof name !== 'string' || !Array.isArray(aliases)) return [];
  const own = stripInternalSpaces(name);
  const found = aliases
    .filter((a): a is string => typeof a === 'string')
    .map(stripInternalSpaces)
    .filter((a) => a !== own && foldKanjiVariants(a) === foldKanjiVariants(own));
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
    const owner = matches.find((id) => candidateIds.has(id));
    if (!owner) continue;

    total++;
    if (!hasId) {
      withoutCustomerId++;
      if (matches.length > 1) withoutCustomerIdAmbiguous++;
    }
    if (document.driveFileId) {
      driveExported++;
      const set = careManagersByCustomer.get(owner) ?? new Set<string>();
      set.add(typeof document.careManager === 'string' ? document.careManager : '');
      careManagersByCustomer.set(owner, set);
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

export function summarizeDriveSettings(
  drive: { template?: Array<{ type: string; value?: unknown }>; furiganaFallback?: string } & Record<string, unknown>,
  features: Record<string, unknown>,
) {
  return {
    templateSegmentTypes: (drive.template ?? []).map((segment) => segment.type),
    furiganaFallback: drive.furiganaFallback ?? 'stop',
    driveExport: features.driveExport === true,
    driveFolderClaimRead: features.driveFolderClaimRead === true,
  };
}
