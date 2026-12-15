/**
 * csvParser テスト
 *
 * Issue #1036: parseCSVがクォート内改行を含む値を正しくレコードとして扱えるか
 * （改行で先に行分割していた旧実装は、備考等の改行を含む値でレコードが分断される
 * 不具合があった）の回帰テストを中心に、id列の読み取りも確認する。
 */

import { describe, it, expect } from 'vitest'
import { parseCSV, mapCustomerCSV, mapOfficeCSV, decodeCSVBuffer, analyzeCSVText } from '../csvParser'

describe('parseCSV', () => {
  it('通常のCSVを行オブジェクトの配列にパースできる', () => {
    const content = 'name,furigana\n山田太郎,ヤマダタロウ\n田中花子,タナカハナコ\n'
    const rows = parseCSV(content)
    expect(rows).toEqual([
      { name: '山田太郎', furigana: 'ヤマダタロウ' },
      { name: '田中花子', furigana: 'タナカハナコ' },
    ])
  })

  it('ダブルクォートで囲んだ改行を含む値を1レコードとして扱う（回帰テスト）', () => {
    const content = 'name,notes\n山田太郎,"1行目\n2行目"\n田中花子,通常の備考\n'
    const rows = parseCSV(content)
    expect(rows).toEqual([
      { name: '山田太郎', notes: '1行目\n2行目' },
      { name: '田中花子', notes: '通常の備考' },
    ])
  })

  it('CRLF改行を含む値も1レコードとして扱う', () => {
    const content = 'name,notes\r\n山田太郎,"1行目\r\n2行目"\r\n田中花子,通常の備考\r\n'
    const rows = parseCSV(content)
    expect(rows).toEqual([
      { name: '山田太郎', notes: '1行目\r\n2行目' },
      { name: '田中花子', notes: '通常の備考' },
    ])
  })

  it('カンマを含む値をダブルクォートで正しく読み取れる', () => {
    const content = 'name,notes\n山田太郎,"東京都,渋谷区"\n'
    const rows = parseCSV(content)
    expect(rows).toEqual([{ name: '山田太郎', notes: '東京都,渋谷区' }])
  })

  it('エスケープされたダブルクォート（""）を1つのダブルクォートとして読み取れる', () => {
    const content = 'name,notes\n山田太郎,"""重要""です"\n'
    const rows = parseCSV(content)
    expect(rows).toEqual([{ name: '山田太郎', notes: '"重要"です' }])
  })

  it('空行はスキップする', () => {
    const content = 'name,notes\n山田太郎,備考A\n\n田中花子,備考B\n'
    const rows = parseCSV(content)
    expect(rows).toEqual([
      { name: '山田太郎', notes: '備考A' },
      { name: '田中花子', notes: '備考B' },
    ])
  })

  it('末尾に改行が無いCSVでも最後の行を読み取れる', () => {
    const content = 'name,notes\n山田太郎,備考A'
    const rows = parseCSV(content)
    expect(rows).toEqual([{ name: '山田太郎', notes: '備考A' }])
  })

  it('ヘッダーのみ（データ行が無い）場合は空配列を返す', () => {
    const content = 'name,notes\n'
    expect(parseCSV(content)).toEqual([])
  })

  it('ダブルクォートが閉じられないまま終端に達した場合はエラーを投げる（silent-failure-hunter指摘の回帰、レコードのサイレント消失防止）', () => {
    const content = 'name,notes\n山田太郎,"閉じていない\n田中花子,備考B\n'
    expect(() => parseCSV(content)).toThrow('ダブルクォートが閉じられていません')
  })
})

describe('mapCustomerCSV / mapOfficeCSV のid列対応', () => {
  it('id列がある場合はidを読み取る', () => {
    const rows = parseCSV('id,name,furigana\ncust-1,山田太郎,ヤマダタロウ\n')
    const mapped = mapCustomerCSV(rows)
    expect(mapped).toEqual([
      {
        name: '山田太郎',
        furigana: 'ヤマダタロウ',
        isDuplicate: false,
        careManagerName: '',
        notes: '',
        aliases: '',
        id: 'cust-1',
      },
    ])
  })

  it('id列が無いCSV（既存テンプレート）ではidはundefinedのまま', () => {
    const rows = parseCSV('name,furigana\n山田太郎,ヤマダタロウ\n')
    const mapped = mapCustomerCSV(rows)
    expect(mapped[0]?.id).toBeUndefined()
  })

  it('事業所CSVもid列を読み取れる', () => {
    const rows = parseCSV('id,name\noffice-1,〇〇訪問介護\n')
    const mapped = mapOfficeCSV(rows)
    expect(mapped[0]?.id).toBe('office-1')
  })
})

describe('decodeCSVBuffer(文字コードの自動判定。かなめ様の相談⑤・Issue #1263)', () => {
  const utf8 = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer
  // Shift_JIS(CP932)のバイト列。「氏名」「テスト」
  const sjis = (bytes: number[]) => new Uint8Array(bytes).buffer as ArrayBuffer

  it('通常のUTF-8(日本語あり)はUTF-8として読む', () => {
    expect(decodeCSVBuffer(utf8('氏名,フリガナ\n山田太郎,ヤマダタロウ\n'))).toContain('山田太郎')
  })

  it('UTF-8として正しく読めるCSVは、置換文字(U+FFFD)を含んでいても、Shift_JISで読み直さない(全行が化けない)', () => {
    const text = decodeCSVBuffer(utf8('氏名,フリガナ\n山田\uFFFD郎,ヤマダタロウ\n鈴木花子,スズキハナコ\n'))
    expect(text).toContain('鈴木花子')
    expect(text).toContain('山田\uFFFD郎')
  })

  it('日本語が補助漢字(U+20BB7)だけで列名がASCIIのUTF-8でも、UTF-8のまま読む', () => {
    expect(decodeCSVBuffer(utf8('name\n\u{20BB7}\n'))).toContain('\u{20BB7}')
  })

  it('外字(私用領域 U+E000)を含むUTF-8は、そのまま読む(変換しない)', () => {
    expect(decodeCSVBuffer(utf8('氏名\n山田\uE000郎\n'))).toContain('山田\uE000郎')
  })

  it('UTF-8として不正なバイト列(Shift_JIS)は、Shift_JISとして読む', () => {
    // 「氏名\nテスト」= 8E 81 96 BC 0A 83 65 83 58 83 67
    const text = decodeCSVBuffer(sjis([0x8e, 0x81, 0x96, 0xbc, 0x0a, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67]))
    expect(text).toBe('氏名\nテスト')
  })

  it('UTF-16LE(BOM付き)は、Shift_JISで化けずに読む', () => {
    // BOM + 「氏」(U+6C0F) + LF
    expect(decodeCSVBuffer(new Uint8Array([0xff, 0xfe, 0x0f, 0x6c, 0x0a, 0x00]).buffer as ArrayBuffer)).toBe('氏\n')
  })

  it('UTF-16BE(BOM付き)も読む', () => {
    expect(decodeCSVBuffer(new Uint8Array([0xfe, 0xff, 0x6c, 0x0f, 0x00, 0x0a]).buffer as ArrayBuffer)).toBe('氏\n')
  })

  it('UTF-8のBOM付きでも読める', () => {
    expect(decodeCSVBuffer(new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]).buffer as ArrayBuffer)).toContain('a')
  })

  it('Shift_JISの外字(F0 40)は私用領域に読まれ、警告の対象(analyzeCSVText)になる', () => {
    const text = decodeCSVBuffer(sjis([0x61, 0x0a, 0xf0, 0x40, 0x0a]))
    expect(analyzeCSVText(text).privateUseRows).toBe(1)
  })

  it('ASCIIだけのCSVはそのまま読む', () => {
    expect(decodeCSVBuffer(utf8('id,name\n1,abc\n'))).toBe('id,name\n1,abc\n')
  })

  it('空のバッファは空文字を返す', () => {
    expect(decodeCSVBuffer(new ArrayBuffer(0))).toBe('')
  })
})

describe('analyzeCSVText(外字・置換文字の検知)', () => {
  it('私用領域(U+E000〜U+F8FF)と置換文字(U+FFFD)を含む行を数える', () => {
    const r = analyzeCSVText('氏名\n山田\uE000郎\n鈴木\uFFFD子\n佐藤花子\n田中\uE757\n')
    expect(r.privateUseRows).toBe(2)
    expect(r.replacementRows).toBe(1)
  })

  it('問題のない文字だけなら0', () => {
    const r = analyzeCSVText('氏名\n山田太郎\n')
    expect(r).toEqual({ privateUseRows: 0, replacementRows: 0 })
  })

  it('空文字は0', () => {
    expect(analyzeCSVText('')).toEqual({ privateUseRows: 0, replacementRows: 0 })
  })

  it('私用領域の境界(U+DFFF=対象外、U+E000=対象、U+F8FF=対象、U+F900=対象外)', () => {
    expect(analyzeCSVText('a\uDFFF').privateUseRows).toBe(0)
    expect(analyzeCSVText('a\uE000').privateUseRows).toBe(1)
    expect(analyzeCSVText('a\uF8FF').privateUseRows).toBe(1)
    expect(analyzeCSVText('a\uF900').privateUseRows).toBe(0)
  })
})
