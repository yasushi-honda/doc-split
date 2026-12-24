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

/**
 * 統合計画の照合(snapshot hash)に使う値。書類の利用者名とフォルダ用の氏名のどちらが変わっても
 * 不一致になるようにする。driveFolderNameが無い利用者は書類の利用者名のまま(従来の値と同じ)。
 */
export function snapshotCustomerName(
  documentCustomerName: string,
  master: { driveFolderName?: unknown } | undefined
): string {
  const folderName = resolveDriveCustomerName(documentCustomerName, master);
  return folderName === documentCustomerName ? documentCustomerName : `${documentCustomerName}\n${folderName}`;
}
