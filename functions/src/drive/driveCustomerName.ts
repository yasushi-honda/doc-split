/**
 * Driveの利用者フォルダに使う氏名(ADR-0034)。改名が済んだ利用者は driveFolderName、それ以外は書類の利用者名。
 * 出力と診断スクリプトで同じ規則を使う。
 */
export function resolveDriveCustomerName(
  documentCustomerName: string,
  master: { driveFolderName?: unknown } | undefined
): string {
  const folderName = typeof master?.driveFolderName === 'string' ? master.driveFolderName.trim() : '';
  return folderName || documentCustomerName;
}
