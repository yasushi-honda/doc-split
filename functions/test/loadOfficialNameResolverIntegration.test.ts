/**
 * loadOfficialNameResolver と OCR用マスター読み込み(ADR-0034)の統合テスト (Firestore emulator)
 */
import './helpers/initFirestoreEmulator';

import { expect } from 'chai';
import * as admin from 'firebase-admin';
import { cleanupCollections } from './helpers/cleanupEmulator';
import { loadOfficialNameResolver } from '../src/utils/loadOfficialNameResolver';
import { loadMasterData } from '../src/utils/loadMasterData';

const db = admin.firestore();

describe('正式表記の読み出し(ADR-0034)', () => {
  beforeEach(async () => {
    await cleanupCollections(db, ['masters/customers/items']);
    await db.doc('masters/customers/items/a').set({ name: '沢村 恵', officialName: '澤村 惠' });
    await db.doc('masters/customers/items/b').set({ name: '田中太郎' });
  });

  it('IDのマスター、またはIDなしで同名が1人なら正式表記を返す', async () => {
    const resolve = await loadOfficialNameResolver(db);

    expect(resolve('a', '沢村恵', true)).to.equal('澤村 惠');
    expect(resolve(null, '沢村恵', false)).to.equal('澤村 惠');
    expect(resolve('b', '田中太郎', true)).to.equal(undefined);
  });

  it('空白の有無だけが違う同姓同名も数え、未確定なら返さない', async () => {
    await db.doc('masters/customers/items/c').set({ name: '沢村恵' });
    const resolve = await loadOfficialNameResolver(db);

    expect(resolve('a', '沢村 恵', true)).to.equal('澤村 惠');
    expect(resolve('a', '沢村 恵', false)).to.equal(undefined);
  });

  it('OCR用のマスター読み込みは正式表記を保持し、未設定はundefined', async () => {
    const { customers } = await loadMasterData(db);

    expect(customers.find((c) => c.id === 'a')?.officialName).to.equal('澤村 惠');
    expect(customers.find((c) => c.id === 'b')?.officialName).to.equal(undefined);
  });
});
