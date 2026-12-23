/**
 * resolveOfficialNameById(分割の表示ファイル名用、ADR-0034)の統合テスト (Firestore emulator)
 */
import './helpers/initFirestoreEmulator';

import { expect } from 'chai';
import * as admin from 'firebase-admin';
import { cleanupCollections } from './helpers/cleanupEmulator';
import { resolveOfficialNameById } from '../src/utils/officialNameById';
import { loadMasterData } from '../src/utils/loadMasterData';

const db = admin.firestore();

describe('正式表記の読み出し(ADR-0034)', () => {
  beforeEach(async () => {
    await cleanupCollections(db, ['masters/customers/items']);
    await db.doc('masters/customers/items/a').set({ name: '沢村恵', officialName: '澤村惠' });
    await db.doc('masters/customers/items/b').set({ name: '田中太郎' });
  });

  it('IDのマスターと名前が一致すれば正式表記を返す', async () => {
    expect(await resolveOfficialNameById(db, 'a', '沢村恵')).to.equal('澤村惠');
  });

  it('IDなし・マスター無し・名前の食い違い・未設定は返さない', async () => {
    for (const [id, name] of [[null, '沢村恵'], ['gone', '沢村恵'], ['a', '別人'], ['b', '田中太郎']] as const) {
      expect(await resolveOfficialNameById(db, id, name)).to.equal(undefined);
    }
  });

  it('OCR用のマスター読み込みは正式表記を保持し、未設定はundefined', async () => {
    const { customers } = await loadMasterData(db);

    expect(customers.find((c) => c.id === 'a')?.officialName).to.equal('澤村惠');
    expect(customers.find((c) => c.id === 'b')?.officialName).to.equal(undefined);
  });
});
