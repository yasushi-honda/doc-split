/**
 * 外字・機種依存文字マッピング(FE/BE共有、Issue #812)
 *
 * 元は `frontend/src/lib/textNormalizer.ts` にのみ存在し、顧客マスタ登録時にだけ
 * 適用されていた(渡邉→渡辺等の旧字体→新字体変換)。BE側のOCRマッチング
 * (`functions/src/utils/textNormalizer.ts` の `normalizeCustomerNameForMatching`)
 * にも同じ変換を適用する必要が生じたため、単一の定義としてここへ移設した
 * (内容はfrontend側の旧実装から変更していない)。
 *
 * JIS第3・第4水準や機種依存文字を標準的な文字に変換する。
 */
export const GAIJI_MAP: Record<string, string> = {
  // 旧字体 → 新字体
  '髙': '高',
  '﨑': '崎',
  '濵': '浜',
  '邊': '辺',
  '邉': '辺',
  '齋': '斎',
  '齊': '斉',
  '萬': '万',
  '廣': '広',
  '國': '国',
  '圀': '国',
  '德': '徳',
  '惠': '恵',
  '繪': '絵',
  '榮': '栄',
  '櫻': '桜',
  '龍': '竜',
  '澤': '沢',
  '橫': '横',
  '實': '実',
  '寬': '寛',
  '靜': '静',
  '學': '学',
  '藝': '芸',
  '豐': '豊',
  '禮': '礼',
  '會': '会',
  '傳': '伝',
  '圖': '図',
  '鷗': '鴎',
  '黑': '黒',
  '曾': '曽',
  '增': '増',

  // 囲み文字 → 括弧付き
  '㈱': '(株)',
  '㈲': '(有)',
  '㈳': '(社)',
  '㈴': '(名)',
  '㈵': '(特)',
  '㈶': '(財)',
  '㈷': '(祝)',
  '㈸': '(労)',
  '㈹': '(代)',
  '㈺': '(呼)',
  '㈻': '(学)',
  '㈼': '(監)',
  '㈽': '(企)',
  '㈾': '(資)',
  '㈿': '(協)',
  '㉀': '(祭)',
  '㉁': '(休)',
  '㉂': '(自)',
  '㉃': '(至)',

  // 丸囲み数字 → 数字
  '①': '1',
  '②': '2',
  '③': '3',
  '④': '4',
  '⑤': '5',
  '⑥': '6',
  '⑦': '7',
  '⑧': '8',
  '⑨': '9',
  '⑩': '10',
  '⑪': '11',
  '⑫': '12',
  '⑬': '13',
  '⑭': '14',
  '⑮': '15',
  '⑯': '16',
  '⑰': '17',
  '⑱': '18',
  '⑲': '19',
  '⑳': '20',

  // ローマ数字
  'Ⅰ': 'I',
  'Ⅱ': 'II',
  'Ⅲ': 'III',
  'Ⅳ': 'IV',
  'Ⅴ': 'V',
  'Ⅵ': 'VI',
  'Ⅶ': 'VII',
  'Ⅷ': 'VIII',
  'Ⅸ': 'IX',
  'Ⅹ': 'X',
  'ⅰ': 'i',
  'ⅱ': 'ii',
  'ⅲ': 'iii',
  'ⅳ': 'iv',
  'ⅴ': 'v',

  // その他の記号
  '〜': '～',
  '―': '-',
  '‐': '-',
  '－': '-',
  '—': '-',
  '〇': '0',
}

/**
 * 外字・機種依存文字を標準文字に変換する。
 */
export function normalizeGaiji(text: string): string {
  if (!text) return ''

  let result = text
  for (const [gaiji, standard] of Object.entries(GAIJI_MAP)) {
    result = result.replaceAll(gaiji, standard)
  }
  return result
}

const SINGLE_HAN = /^\p{Script=Han}$/u

/** `GAIJI_MAP` のうち、漢字1字→漢字1字の組だけ(記号・囲み文字は含めない) */
const KANJI_VARIANT_ENTRIES = Object.entries(GAIJI_MAP).filter(
  ([from, to]) => SINGLE_HAN.test(from) && SINGLE_HAN.test(to)
)

/** 旧字体・異体字を新字体へ寄せる(表記の違いを無視した比較用。保存値には使わない) */
export function foldKanjiVariants(text: string): string {
  let result = text
  for (const [variant, standard] of KANJI_VARIANT_ENTRIES) {
    result = result.replaceAll(variant, standard)
  }
  return result
}

/** 旧字体の表記がありうる新字体の漢字 */
export const KANJI_VARIANT_TARGETS: ReadonlySet<string> = new Set(
  KANJI_VARIANT_ENTRIES.map(([, standard]) => standard)
)
