import { describe, it, expect } from 'vitest'
import type { CustomerMaster } from '@shared/types'
import { decodeCSVBuffer } from '../csvParser'
import { parseKaipokeCsv, type KaipokeRow } from '../kaipokeCsv'
import { planKaipokeImport, type RowDecision } from '../kaipokeImportPlan'

const HEADER = '利用者名,利用者カナ,利用者生年月日,利用者状態,備考'
const row = (name: string, kana: string, state = '利用中', line = 2): KaipokeRow => ({ line, name, kana, state, birth: '' })
const customer = (id: string, name: string, furigana: string, extra: Partial<CustomerMaster> = {}): CustomerMaster =>
  ({ id, name, furigana, ...extra })
const plan = (rows: KaipokeRow[], customers: CustomerMaster[], decisions: [number, RowDecision][] = []) =>
  planKaipokeImport(rows, customers, new Map(decisions))

describe('parseKaipokeCsv', () => {
  it('Shift_JISの旧字体を保ち、備考は読まない', () => {
    // 「利用者名,利用者カナ,利用者状態\r\n髙﨑,タカサキ,利用中」のShift_JIS
    const bytes = new Uint8Array([
      0x97, 0x98, 0x97, 0x70, 0x8e, 0xd2, 0x96, 0xbc, 0x2c, 0x97, 0x98, 0x97, 0x70, 0x8e, 0xd2, 0x83, 0x4a, 0x83, 0x69,
      0x2c, 0x97, 0x98, 0x97, 0x70, 0x8e, 0xd2, 0x8f, 0xf3, 0x91, 0xd4, 0x0d, 0x0a, 0xfb, 0xfc, 0xfa, 0xb1, 0x2c,
      0x83, 0x5e, 0x83, 0x4a, 0x83, 0x54, 0x83, 0x4c, 0x2c, 0x97, 0x98, 0x97, 0x70, 0x92, 0x86,
    ])
    const result = parseKaipokeCsv(decodeCSVBuffer(bytes.buffer))
    expect(result).toMatchObject({ ok: true, rows: [{ name: '髙\uFA11', kana: 'タカサキ', state: '利用中' }] })
  })

  it('項目が足りないファイルは読まない', () => {
    expect(parseKaipokeCsv('利用者名,フリガナ\n田中,タナカ\n')).toMatchObject({ ok: false })
  })

  it('列がずれた行は行番号を返し、行末の空欄と空行と名前なしは区別する', () => {
    const result = parseKaipokeCsv(`${HEADER}\n田中,タナカ,,利用中,,\nずれ,ズレ\n\n,ナシ,,利用中,\n`)
    expect(result).toMatchObject({ ok: true, badLines: [3], namelessCount: 1 })
    expect(result.ok && result.rows).toHaveLength(1)
  })

  it('全行がずれている場合は形式の違いとして返す', () => {
    expect(parseKaipokeCsv(`${HEADER}\nあ,い\n`)).toMatchObject({ ok: false })
  })
})

describe('planKaipokeImport 分類と既定', () => {
  const sawa = customer('c1', '沢村恵', 'サワムラメグミ')

  it('旧字体と空白が同時に違っても、同じ方の更新として正式表記と別表記を書く', () => {
    const [p] = plan([row('澤村　惠', 'ｻﾜﾑﾗ ﾒｸﾞﾐ')], [sawa])
    expect(p).toMatchObject({ category: 'update', action: 'update' })
    expect(p?.write).toEqual({ officialName: '澤村 惠', aliases: ['澤村 惠'] })
  })

  it('書く値がなければ変更なし', () => {
    const [p] = plan([row('沢村　恵', 'サワムラメグミ')], [sawa])
    expect(p).toMatchObject({ category: 'unchanged', action: 'none' })
  })

  it('未登録は利用中・一時停止を追加し、利用停止は追加しない', () => {
    const result = plan(
      [row('新規一', 'シンキイチ', '利用中', 2), row('新規二', 'シンキニ', '一時停止', 3), row('新規三', 'シンキサン', '利用停止', 4)],
      []
    )
    expect(result.map(p => [p.category, p.action])).toEqual([['new', 'add'], ['new', 'add'], ['stoppedNew', 'none']])
  })

  it('利用停止の方も選べば追加できる', () => {
    const [p] = plan([row('新規三', 'シンキサン', '利用停止')], [], [[2, { selected: true }]])
    expect(p?.action).toBe('add')
  })

  it.each([
    ['読みが違う', row('沢村恵', 'ベツ'), [sawa]],
    ['読みが空', row('沢村恵', ''), [sawa]],
    ['登録側の読みが空', row('沢村恵', 'サワムラメグミ'), [customer('c1', '沢村恵', '')]],
    ['名前は違うが読みが同じ', row('沢邨恵', 'サワムラメグミ'), [sawa]],
    ['状態が想定外', row('新規', 'シンキ', ''), []],
    ['フリガナだけ読めない', row('新規', 'シ�キ'), []],
    ['名前に?', row('?村', 'ムラ'), []],
    ['外字', row('\uE000村', 'ムラ'), []],
    ['正式表記と違う', row('澤村惠', 'サワムラメグミ'), [customer('c1', '沢村恵', 'サワムラメグミ', { officialName: '澤村恵' })]],
    ['同名が複数で絞れない', row('沢村恵', 'サワムラメグミ'), [sawa, customer('c2', '沢村恵', 'サワムラメグミ')]],
  ])('%s行は要確認で、既定では取り込まない', (_label, csv, customers) => {
    const [p] = plan([csv], customers)
    expect(p).toMatchObject({ category: 'review', action: 'none', needsChoice: true })
  })

  it('CSV内に同じ名前が複数あれば、読みが違っても要確認', () => {
    const result = plan([row('鈴木一郎', 'スズキイチロウ', '利用中', 2), row('鈴木　一郎', 'スズキカズオ', '利用中', 3)], [])
    expect(result.map(p => p.action)).toEqual(['none', 'none'])
  })
})

describe('planKaipokeImport 選択と手直し', () => {
  const yoshi = customer('c1', '吉村次郎', 'ヨシムラジロウ', { aliases: [] })
  const garbled = row('\uE000村次郎', 'ヨシムラジロウ')

  it('読めない行は、正しい名前を入れるまで同じ方も追加も選べない', () => {
    for (const choice of [{ type: 'same', id: 'c1' }, { type: 'new' }] as const) {
      const [p] = plan([garbled], [yoshi], [[2, { choice }]])
      expect(p).toMatchObject({ action: 'none', unreadable: true })
    }
  })

  it('正しい名前を入れて同じ方を選ぶと、正式表記と元の名前だけを書く', () => {
    const [p] = plan([garbled], [yoshi], [[2, { name: '吉邨次郎', choice: { type: 'same', id: 'c1' } }]])
    expect(p?.write).toEqual({ officialName: '吉邨次郎', kaipokeNames: ['\uE000村次郎'] })
  })

  it('同じ方と確認した行は、次の取込では変更なしになる', () => {
    const [p] = plan([garbled], [{ ...yoshi, officialName: '吉邨次郎', kaipokeNames: ['\uE000村次郎'] }])
    expect(p).toMatchObject({ category: 'unchanged', action: 'none' })
  })

  it('名前を直して追加した行は、同じファイルを再取込しても増えない', () => {
    const [first] = plan([garbled], [], [[2, { name: '吉邨次郎', choice: { type: 'new' } }]])
    expect(first?.write).toMatchObject({ name: '吉邨次郎', kaipokeNames: ['\uE000村次郎'] })
    const [again] = plan([garbled], [{ id: 'n', ...first!.write } as CustomerMaster])
    expect(again?.action).toBe('none')
  })

  it('既定のまま取り込んだ結果を再取込すると、追加も更新も0件', () => {
    const rows = [row('澤村惠', 'サワムラメグミ', '利用中', 2), row('髙橋　花子', 'タカハシハナコ', '利用中', 3)]
    const first = plan(rows, [customer('c1', '沢村恵', 'サワムラメグミ')])
    const after = [
      customer('c1', '沢村恵', 'サワムラメグミ', first[0]!.write),
      { id: 'n', ...first[1]!.write } as CustomerMaster,
    ]
    expect(plan(rows, after).map(p => p.action)).toEqual(['none', 'none'])
  })

  it('更新の行でも別の方として追加でき、同名の印が付き、担当は指定できない', () => {
    const [p] = plan([row('沢村恵', 'サワムラメグミ')], [customer('c1', '沢村恵', 'サワムラメグミ')],
      [[2, { choice: { type: 'new' }, careManagerName: '担当甲' }]])
    expect(p).toMatchObject({ action: 'add', canSetCareManager: false, write: { isDuplicate: true } })
    expect(p?.write.careManagerName).toBeUndefined()
  })

  it('同じ名前の方がいない新規は、担当を指定できる', () => {
    const [p] = plan([row('新規', 'シンキ')], [], [[2, { careManagerName: '担当甲' }]])
    expect(p?.write).toMatchObject({ careManagerName: '担当甲', isDuplicate: false })
  })

  it('2行が同じ登録先を選んだら、どちらも取り込まない', () => {
    const result = plan(
      [row('沢邨恵', 'サワムラメグミ', '利用中', 2), row('澤邊恵', 'サワムラメグミ', '利用中', 3)],
      [customer('c1', '沢村恵', 'サワムラメグミ')],
      [[2, { choice: { type: 'same', id: 'c1' } }], [3, { choice: { type: 'same', id: 'c1' } }]]
    )
    expect(result.map(p => p.action)).toEqual(['none', 'none'])
  })
})

describe('planKaipokeImport レビュー指摘', () => {
  const sawa = customer('c1', '沢村恵', 'サワムラメグミ')

  it('前回確認した方は、読みが変わっても追加にせず要確認', () => {
    const [p] = plan([row('\uE000村', 'キュウ')], [customer('c1', '吉村', 'シン', { kaipokeNames: ['\uE000村'] })])
    expect(p).toMatchObject({ action: 'none', category: 'review' })
    const [q] = plan([row('旧名', 'キュウ')], [customer('c1', '新名', 'シン', { kaipokeNames: ['旧名'] })])
    expect(q).toMatchObject({ action: 'none', category: 'review' })
  })

  it('同名でフリガナがない登録がいれば、絞り込まない', () => {
    const [p] = plan([row('沢村恵', 'サワムラメグミ')], [sawa, customer('c2', '沢村恵', '')])
    expect(p).toMatchObject({ category: 'review', action: 'none' })
  })

  it('直して名前が空になった行は追加しない', () => {
    const [p] = plan([row('新規', 'シンキ')], [], [[2, { name: '　' }]])
    expect(p?.action).toBe('none')
  })

  it('直した結果、ファイル内の別の行と同じ名前になれば、どちらも確認を求める', () => {
    const result = plan([row('甲一郎', 'コウ', '利用中', 2), row('乙一郎', 'オツ', '利用中', 3)], [], [[3, { name: '甲一郎' }]])
    expect(result.map(p => [p.action, p.needsChoice])).toEqual([['none', true], ['none', true]])
  })

  it('正式表記が一致するだけの別の名前には、同姓同名の印を付けない', () => {
    const [p] = plan(
      [row('澤村惠', 'ベツ')],
      [customer('c1', '沢村恵', 'サワムラメグミ', { officialName: '澤村別' })],
      [[2, { name: '澤村別', choice: { type: 'new' } }]]
    )
    expect(p?.write.isDuplicate).toBe(false)
  })

  it('別の方として追加した行も、チェックを外せば取り込まない', () => {
    const [p] = plan([row('沢村恵', 'サワムラメグミ')], [sawa], [[2, { choice: { type: 'new' }, selected: false }]])
    expect(p?.action).toBe('none')
  })

  it('空白の違いだけの別表記は増やさない', () => {
    const [p] = plan([row('澤村　惠', 'サワムラメグミ')], [{ ...sawa, aliases: ['澤村惠'], officialName: '澤村惠' }])
    expect(p?.write.aliases).toBeUndefined()
  })
})

describe('planKaipokeImport 2回目のレビュー指摘', () => {
  const sawa = customer('c1', '沢村恵', 'サワムラメグミ')

  it('同名が複数登録されていれば、読みが片方だけ一致しても要確認', () => {
    const [p] = plan([row('沢村恵', 'サワムラメグミ')], [sawa, customer('c2', '沢村恵', 'ベツ')])
    expect(p).toMatchObject({ category: 'review', action: 'none' })
  })

  it('名前と読みが別の人を指すときは、両方を候補にする', () => {
    const [p] = plan([row('沢村恵', 'ヨシダ')], [sawa, customer('c2', '吉田恵', 'ヨシダ')])
    expect(p?.candidates.map(c => c.id)).toEqual(['c1', 'c2'])
  })

  it('確認済みの行でも、読めないカナは書かない', () => {
    const [p] = plan([row('\uE000村', '\uFFFD')], [customer('c1', '吉村', '', { kaipokeNames: ['\uE000村'] })])
    expect(p?.write.furigana).toBeUndefined()
  })

  it('直して重なりがなくなった行は、以前の選択を引きずらずチェックに従う', () => {
    const [p] = plan([row('新規', 'シンキ')], [], [[2, { name: '新規二', choice: { type: 'new' }, selected: false }]])
    expect(p?.action).toBe('none')
  })
})
