import { useState, useRef } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Printer, BookOpen, Shield, ChevronRight } from 'lucide-react'
import { useAuthStore } from '@/stores/authStore'

// ============================================================
// ユーザーガイド
// ============================================================
function UserGuide() {
  return (
    <div className="guide-content">
      <section id="user-section-1" className="guide-section">
        <h2><span className="section-number">1</span>概要</h2>
        <p>
          DocSplitは、Gmailに届く書類（PDF）を自動的に取得し、AI OCRでメタ情報を抽出・管理するアプリケーションです。
        </p>

        <div className="info-box">
          <h4>自動処理のタイミング</h4>
          <ul>
            <li><strong>Gmail取得</strong>: 5分ごとに新着メールをチェック</li>
            <li><strong>OCR処理</strong>: 1分ごとに処理待ち書類を処理</li>
          </ul>
          <p className="text-sm text-muted-foreground mt-2">
            書類をアップロード後、通常1〜2分以内にOCR処理が完了します。
          </p>
          <p className="text-sm text-muted-foreground mt-2">
            ページ数の多い書類（目安: 40ページ以上）は、数回に分けて処理するため、完了まで十数分以上かかることがあります。
            その間は「処理中」または「処理待ち」のまま進みますが、異常ではありません。
          </p>
        </div>
      </section>

      <section id="user-section-2" className="guide-section">
        <h2><span className="section-number">2</span>ログイン</h2>
        <ol className="steps-list">
          <li>アプリにアクセス</li>
          <li>「Googleでログイン」ボタンをクリック</li>
          <li>許可されたGoogleアカウントでログイン</li>
        </ol>
        <p className="note">※ログインできるのは管理者が許可したアカウントのみです。</p>
      </section>

      <section id="user-section-2b" className="guide-section">
        <h2><span className="section-number">&#x1f4f1;</span>ホーム画面への追加</h2>
        <p>DocSplitはスマートフォンやタブレットのホーム画面に追加して、アプリのように利用できます。</p>

        <h3>iPhone / iPad（Safari）</h3>
        <ol className="steps-list">
          <li>DocSplitをSafariで開く</li>
          <li>画面下部の共有ボタン（□↑）をタップ</li>
          <li>「ホーム画面に追加」をタップ</li>
          <li>「追加」をタップ</li>
        </ol>

        <h3>Android（Chrome）</h3>
        <ol className="steps-list">
          <li>DocSplitをChromeで開く</li>
          <li>画面上部の「インストール」バナー、または右上メニュー（⋮）→「ホーム画面に追加」をタップ</li>
          <li>「インストール」をタップ</li>
        </ol>

        <h3>PC（Chrome / Edge）</h3>
        <ol className="steps-list">
          <li>DocSplitをブラウザで開く</li>
          <li>アドレスバー右側のインストールアイコン（⊕）をクリック</li>
          <li>「インストール」をクリック</li>
        </ol>

        <div className="info-box">
          <h4>スタンドアロン表示</h4>
          <p>ホーム画面から起動すると、アドレスバーなしの全画面表示になり、通常のアプリと同じ感覚で利用できます。</p>
        </div>
      </section>

      <section id="user-section-3" className="guide-section">
        <h2><span className="section-number">3</span>書類一覧画面</h2>

        <h3>3.1 統計情報</h3>
        <p>画面上部に以下の統計が表示されます：</p>
        <table className="guide-table">
          <thead>
            <tr>
              <th>項目</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>総書類数</td><td>登録されている書類の総数</td></tr>
            <tr><td>処理待ち</td><td>OCR処理待ちの書類数</td></tr>
            <tr><td>処理中</td><td>現在OCR処理中の書類数</td></tr>
            <tr><td>完了</td><td>処理が完了した書類数</td></tr>
            <tr><td>エラー</td><td>処理でエラーが発生した書類数</td></tr>
          </tbody>
        </table>

        <h3>3.2 タブ切替</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>タブ</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>書類一覧</td><td>全書類を一覧表示</td></tr>
            <tr><td>利用者別</td><td>利用者ごとにグループ化（あかさたなフィルター付き）</td></tr>
            <tr><td>事業所別</td><td>事業所ごとにグループ化</td></tr>
            <tr><td>書類種別</td><td>「カテゴリ → 書類種別 → 書類リスト」の3階層で表示。カテゴリが未設定の書類は末尾の「未分類」にまとまります</td></tr>
            <tr><td>担当CM別</td><td>担当ケアマネごとにグループ化</td></tr>
          </tbody>
        </table>

        <h3>3.3 検索・フィルター</h3>
        <ul>
          <li>
            <strong>検索バー</strong>: 利用者名、書類名、事業所名、ファイル名で検索（書類の中身の文字は対象外です）。
            入力した語の全体が含まれる書類を表示します。含まれる書類が1件もないときだけ、語の一部が当たる近い候補を表示し、その旨をお知らせします。
            空白で区切ると、すべての語を含む書類に絞り込めます。全角・半角の違いやハイフンの種類は区別しませんが、長音「ー」の有無は区別します（「ピース」と「ピス」は別の語として探します）
          </li>
          <li><strong>ステータスフィルター</strong>: 全て / 処理待ち / 処理中 / 完了 / エラー</li>
          <li><strong>書類種別フィルター</strong>: マスター登録された書類種別で絞り込み（書類一覧タブのみ）</li>
          <li><strong>ケアマネジャーフィルター</strong>: 担当ケアマネで絞り込み（書類一覧タブのみ、他フィルターと併用可）</li>
          <li><strong>未確認のみ表示</strong>: 確認済みチェックが未設定の書類のみ表示</li>
        </ul>

        <h4>期間指定フィルター</h4>
        <p>日付範囲で書類を絞り込めます。全タブ（書類一覧・利用者別・事業所別・書類種別・担当CM別）で利用可能です。</p>
        <table className="guide-table">
          <thead>
            <tr>
              <th>プリセット</th>
              <th>範囲</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>今月</td><td>当月1日〜今日</td></tr>
            <tr><td>今年</td><td>1月1日〜今日</td></tr>
            <tr><td>過去3ヶ月</td><td>3ヶ月前の1日〜今日</td></tr>
            <tr><td>カスタム</td><td>開始日・終了日を自由に指定</td></tr>
          </tbody>
        </table>
        <ul>
          <li><strong>日付種別の切替</strong>: 「登録日」（システム登録日）と「書類日付」（書類に記載の日付）を切り替えられます（デフォルトは登録日）</li>
          <li><strong>解除</strong>: 同じプリセットをもう一度クリック、または「クリア」ボタンで解除</li>
        </ul>

        <h4>あかさたなフィルター（利用者別タブ）</h4>
        <p>利用者別タブでは、ふりがなの頭文字で絞り込めます。</p>
        <ul>
          <li>「あ」〜「わ」のボタンで五十音の行ごとに絞り込み（濁音・半濁音も含む）</li>
          <li>「全」ボタンでフィルターを解除</li>
          <li>同じボタンをもう一度押すと解除されます</li>
        </ul>
      </section>

      <section id="user-section-4" className="guide-section">
        <h2><span className="section-number">4</span>書類詳細画面</h2>

        <h3>4.1 PDFビューアー</h3>
        <ul>
          <li>左側にPDFが表示されます</li>
          <li>ページ送り: 「前へ」「次へ」ボタン</li>
          <li>拡大・縮小: ツールバーのボタン</li>
          <li>全画面表示: 拡大ボタン</li>
        </ul>

        <h3>4.2 PDF回転の永続保存</h3>
        <p>スキャン時に向きが間違っているPDFを修正できます：</p>
        <ol className="steps-list">
          <li>「回転」ボタンをクリック（90度ずつ回転）</li>
          <li>回転後、「保存」ボタンが表示される</li>
          <li>「全ページに適用して保存」または「このページのみ保存」を選択</li>
          <li>保存後、次回以降も回転が適用された状態で表示</li>
        </ol>
        <p className="note">※回転はPDFファイル自体に保存されるため、ダウンロードしても回転が維持されます。</p>
        <p className="note">※1枚のFAXを複数名分に「複製」する場合は、複製する前に元の書類で回転してください（6c参照）。</p>

        <h3>4.3 メタ情報</h3>
        <p>右側のサイドバーに以下が表示されます：</p>
        <ul>
          <li>利用者名</li>
          <li>書類タイプ</li>
          <li>事業所</li>
          <li>担当ケアマネ</li>
          <li>書類日付</li>
          <li>登録日</li>
          <li>ステータス</li>
        </ul>

        <h3>4.4 メタ情報の編集</h3>
        <p>OCRの認識結果を後から修正したい場合、書類詳細モーダル右上の「編集」ボタンで編集モードに切り替えられます。</p>

        <h4>編集できる項目</h4>
        <ul>
          <li>利用者名（マスターから選択）</li>
          <li>書類種別（マスターから選択）</li>
          <li>事業所（マスターから選択）</li>
          <li>担当ケアマネ（マスターから選択）</li>
          <li>書類日付</li>
        </ul>

        <div className="info-box">
          <h4>編集はこの書類のみに反映されます</h4>
          <p>
            ここでの編集は<strong>この書類個別の記録のみ</strong>更新します。
            利用者・事業所・書類種別・担当ケアマネのマスタは変更されません。
            マスタ自体を編集したい場合は、マスター管理画面（管理者権限が必要）から行ってください。
          </p>
        </div>

        <p className="note">※利用者を変更した際、担当ケアマネが空欄であればその利用者の担当ケアマネが自動で補完されます（既に値が入っている場合は上書きされません）。</p>
        <p className="note">※同姓同名（完全一致）の利用者マスターが複数存在する場合、利用者欄を選び直さずに他の項目だけ保存しても「利用者確定」扱いにはなりません。該当の利用者を明示的に選択し直して保存してください。</p>
      </section>

      <section id="user-section-5" className="guide-section">
        <h2><span className="section-number">5</span>PDFアップロード</h2>

        <h3>5.1 ローカルファイルのアップロード</h3>
        <ol className="steps-list">
          <li>書類一覧画面の「アップロード」ボタンをクリック</li>
          <li>ファイルを選択（またはドラッグ＆ドロップ）</li>
          <li>アップロード後、自動的にOCR処理が開始されます</li>
        </ol>

        <h3>5.2 重複ファイルの取り扱い</h3>
        <p>同じファイル名の書類がすでに存在する場合、確認ダイアログが表示されます：</p>
        <ul>
          <li><strong>上書き</strong>: 既存の書類を置き換えてアップロード</li>
          <li><strong>別名で保存</strong>: 自動生成された別名で保存</li>
        </ul>
      </section>

      <section id="user-section-6" className="guide-section">
        <h2><span className="section-number">6</span>選択待ち対応</h2>
        <p>OCR処理で利用者名や事業所名が複数の候補に一致した場合、「選択待ち」となります。</p>

        <h3>対応手順</h3>
        <ol className="steps-list">
          <li>対象の書類をクリック</li>
          <li>候補一覧から正しい利用者/事業所を選択</li>
          <li>「この表記を記憶する」にチェックを入れると、次回から同じ表記が自動マッチ</li>
          <li>「確定」をクリック</li>
        </ol>

        <div className="info-box">
          <h4>該当なしの場合</h4>
          <p>「該当なし」を選択すると、新規マスター登録を提案されます。登録後、自動的に書類に紐付けられます。</p>
        </div>
      </section>

      <section id="user-section-6b" className="guide-section">
        <h2><span className="section-number">6b</span>「同姓同名」バッジ対応</h2>
        <p>
          完全に同じ名前（姓名一致）の利用者マスターが複数登録されている場合、書類一覧や処理履歴に
          <strong>「同姓同名」バッジ</strong>が表示されます。これは通常の「選択待ち」バッジとは別に、
          <strong>利用者を誤って別人のフォルダへ振り分けてしまうリスクがある書類</strong>を優先的に
          知らせるための表示です。
        </p>

        <h3>対応手順</h3>
        <ol className="steps-list">
          <li>「同姓同名」バッジが付いた書類をクリックして詳細を開く</li>
          <li>詳細画面に表示される候補一覧（フリガナ・担当ケアマネ併記）から、正しい利用者を確認</li>
          <li>利用者欄で正しい利用者を選び直して保存する（Google Drive連携が有効な場合、保存後に自動で再エクスポートされます）</li>
        </ol>

        <div className="info-box">
          <h4>「選択待ち」バッジとの違い</h4>
          <p>
            「選択待ち」はOCRが利用者・事業所を確定できなかった書類全般に表示されます。「同姓同名」は
            その中でも特に、<strong>Google Driveエクスポートが実際にブロックされる同名衝突</strong>
            がある書類にのみ表示されます。両方に該当する書類は「同姓同名」が優先表示されます。
          </p>
        </div>

        <div className="info-box">
          <h4>「区別用メモ」について</h4>
          <p>
            同姓同名の利用者は、<strong>区別用メモを入力していなくても</strong>自動で見つかります。
            区別用メモ（マスター管理画面で入力）は、利用者を選ぶ画面で「田中太郎（北名古屋在住）」のように
            名前の後ろに表示され、人が見分けやすくするためのものです。
          </p>
          <p>
            OCRの時点で同姓同名の候補が並んだ書類では、OCRが候補の先頭の利用者を仮に入れることがありますが、
            <strong>人が選んで保存するまでは「未確定」のまま</strong>です。確定するまで、
            Google Driveへの出力は行われません。
          </p>
        </div>

        <p className="note">※利用者マスターの追加・変更がこの判定へ反映されるまで、最大5分程度かかる場合があります（画面を開いたままの場合はさらに時間がかかることがあります）。急ぎ確認したい場合は画面を再読み込みしてください。</p>
      </section>

      <section id="user-section-6c" className="guide-section">
        <h2><span className="section-number">6c</span>「他の利用者用に複製」（1枚のFAXに複数名分が載っている場合）</h2>
        <p>
          福祉用具貸与事業所の提供表など、1枚のFAXに最大3名分程度が載って届く書類を、
          利用者ごとの書類に増やす機能です。複製するのは、詳細画面でボタンを押したときだけです。
        </p>

        <h3>操作手順</h3>
        <ol className="steps-list">
          <li>書類の詳細画面で「他の利用者用に複製」ボタンをクリック</li>
          <li>複製したい利用者を選ぶ（FAXの文面に名前が一致した利用者は、候補に最初から表示されます。それ以外の利用者は検索して追加します）</li>
          <li>「○名分を複製する」をクリック</li>
          <li>増えた書類をそれぞれ開き、内容を確認して「確認済みにする」を押すと、Google Drive連携が有効な場合は、その利用者のフォルダにGoogle Driveへ出力されます</li>
        </ol>

        <div className="info-box">
          <h4>複製するときの注意</h4>
          <ul className="bullet-list">
            <li>「他の利用者用に複製」ボタンは、処理が完了した書類（分割元を除く）の詳細画面に表示されます。編集中は押せません。</li>
            <li>元の書類は今の利用者のままです。複製されるのは、追加で選んだ利用者の分だけです。</li>
            <li>同じFAXから作る書類は、元の書類を含めて<strong>合計5名まで</strong>です（何回に分けても同じです）。1回に選べるのは、元の書類の分を除いて最大4名です。</li>
            <li>元の書類の利用者が確定していない場合は複製できません。先に詳細画面で利用者を決めてください（OCRが曖昧と判断した書類や、同姓同名の場合は、人が選んで確定します。6b参照）。</li>
            <li>複製した書類は「未確認」で作られます（緑の「確認済み」の状態は引き継がれません。事業所・書類種別の確定状態は、元の書類と同じです）。AI要約も複製されないため、必要な場合は複製した書類で「AI要約を生成」を押してください。</li>
            <li>向きを直したい書類は、<strong>複製する前に</strong>元の書類で回転してください。複製後に回転した場合、他の書類には反映されません。また、分割や回転を経たPDFの複製は、回転できないことがあります。</li>
            <li>同じ利用者を2回選んでも、書類は増えません（「作成済み」と表示されます）。間違えて作った場合は、その書類を削除してください。</li>
            <li>複製した書類を別の利用者に付け替えた場合、元の利用者用には作り直せません（「別の利用者に付け替えられています」と表示されます）。付け替えた書類を削除してから、もう一度複製してください。</li>
            <li>複製した書類をさらに分割すると、分割後の書類は同じFAXのグループに含まれません。</li>
          </ul>
        </div>
      </section>

      <section id="user-section-7" className="guide-section">
        <h2><span className="section-number">7</span>表記ゆれ対応（エイリアス学習）</h2>
        <p>
          同じ利用者・事業所・書類種別でも、書類によって表記が微妙に異なることがあります。
          DocSplitはこの「表記ゆれ」を学習し、次回以降の自動マッチング精度を向上させます。
        </p>

        <div className="alias-flow-container">
          <div className="alias-flow-step">
            <div className="alias-flow-icon alias-flow-icon-1">1</div>
            <div className="alias-flow-content">
              <strong>OCRが表記を検出</strong>
              <span>「訪問介護ひまわり」</span>
            </div>
          </div>
          <div className="alias-flow-arrow">&darr;</div>
          <div className="alias-flow-step">
            <div className="alias-flow-icon alias-flow-icon-2">2</div>
            <div className="alias-flow-content">
              <strong>マスターと照合</strong>
              <span>登録名「ひまわり訪問介護ステーション」と不一致 → 未判定</span>
            </div>
          </div>
          <div className="alias-flow-arrow">&darr;</div>
          <div className="alias-flow-step">
            <div className="alias-flow-icon alias-flow-icon-3">3</div>
            <div className="alias-flow-content">
              <strong>ユーザーが手動で選択＋「この表記を記憶する」</strong>
              <span>「訪問介護ひまわり」がエイリアスとして自動登録</span>
            </div>
          </div>
          <div className="alias-flow-arrow">&darr;</div>
          <div className="alias-flow-step alias-flow-step-success">
            <div className="alias-flow-icon alias-flow-icon-4">&#10003;</div>
            <div className="alias-flow-content">
              <strong>次回以降は自動マッチ</strong>
              <span>同じ表記の書類が届いたら、手動対応不要で自動マッチングされます</span>
            </div>
          </div>
        </div>

        <h3>対象マスター</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>マスター種別</th>
              <th>エイリアス対応</th>
              <th>表記ゆれの例</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>利用者</td><td className="alias-badge-yes">対応</td><td>「山田太郎」↔「やまだ太郎」（漢字↔ひらがな）</td></tr>
            <tr><td>書類種別</td><td className="alias-badge-yes">対応</td><td>「訪問介護計画書」↔「訪問介護サービス計画書」</td></tr>
            <tr><td>事業所</td><td className="alias-badge-yes">対応</td><td>「さくらケアセンター」↔「(株)さくらケアセンター」（法人格の有無）</td></tr>
            <tr><td>ケアマネジャー</td><td className="alias-badge-na">対象外</td><td>-</td></tr>
          </tbody>
        </table>

        <h3>3つの登録方法</h3>
        <div className="info-box">
          <h4>方法1: 書類確定時に自動学習</h4>
          <p>書類詳細画面でマスターを選択 → 「この表記を記憶する」にチェック → 保存</p>
        </div>
        <div className="info-box">
          <h4>方法2: マスター管理画面から直接登録</h4>
          <p>マスター管理画面（/masters）の追加・編集ダイアログで「許容表記」欄に入力</p>
        </div>
        <div className="info-box">
          <h4>方法3: CSV一括インポート</h4>
          <p>CSVファイルの <code>aliases</code> 列に <code>|</code> 区切りでエイリアスを指定</p>
        </div>
      </section>

      <section id="user-section-8" className="guide-section">
        <h2><span className="section-number">8</span>よくある質問</h2>

        <div className="faq-item">
          <h4>Q: 書類が表示されない</h4>
          <p>A: 以下を確認してください：</p>
          <ul>
            <li>Gmail設定が正しいか（管理者に確認）</li>
            <li>対象のGmailラベルが設定されているか</li>
            <li>検索フィルターがかかっていないか</li>
          </ul>
        </div>

        <div className="faq-item">
          <h4>Q: OCRが正しく認識されない</h4>
          <p>A: 以下の場合は認識精度が低下します：</p>
          <ul>
            <li>画像が不鮮明</li>
            <li>傾きや歪みがある</li>
            <li>手書き文字</li>
          </ul>
        </div>

        <div className="faq-item">
          <h4>Q: 間違った利用者名が割り当てられた</h4>
          <p>
            A: 書類詳細から手動で修正できます（管理者権限が必要な場合があります）。
            なお、同姓同名（完全一致）の利用者マスターが複数存在する場合、どちらの利用者か確定できないため、
            書類詳細で正しい利用者を選び直して保存してください（6b参照）。
          </p>
        </div>

        <div className="faq-item">
          <h4>Q: 1枚のFAXに複数名分が載っている</h4>
          <p>
            A: 書類詳細の「他の利用者用に複製」ボタンで、利用者ごとの書類に増やせます。
            複製するのはボタンを押したときだけです（6c参照）。
          </p>
        </div>

        <div className="faq-item">
          <h4>Q: 「同姓同名」バッジは何を意味していますか</h4>
          <p>
            A: 完全に同じ名前の利用者マスターが複数登録されており、どちらの利用者の書類か
            まだ確定していないことを示しています。放置するとGoogle Driveへのエクスポートが
            ブロックされ続けます。書類詳細を開き、正しい利用者を選び直して保存してください
            （詳細は「6b. 同姓同名バッジ対応」を参照）。
          </p>
        </div>
      </section>
    </div>
  )
}

// ============================================================
// 管理者ガイド
// ============================================================
function AdminGuide() {
  return (
    <div className="guide-content">
      <section id="admin-section-1" className="guide-section">
        <h2><span className="section-number">1</span>管理者機能</h2>
        <p>管理者は以下の追加機能にアクセスできます：</p>
        <ul>
          <li>設定画面</li>
          <li>マスターデータ管理</li>
          <li>ユーザー管理</li>
        </ul>
      </section>

      <section id="admin-section-2" className="guide-section">
        <h2><span className="section-number">2</span>設定画面</h2>

        <h3>2.1 Gmail設定</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>項目</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>監視ラベル</td><td>監視対象のGmailラベル（複数指定可）</td></tr>
            <tr><td>ラベル条件</td><td>AND（全ラベル一致）/ OR（いずれかのラベル）</td></tr>
            <tr><td>監視アカウント</td><td>監視対象のGmailアドレス</td></tr>
          </tbody>
        </table>

        <h3>2.2 ユーザー管理</h3>
        <p>ログインを許可するユーザーをホワイトリストで管理します。</p>

        <h4>ユーザー追加</h4>
        <ol className="steps-list">
          <li>「ユーザー追加」をクリック</li>
          <li>Googleアカウントのメールアドレスを入力</li>
          <li>ロール（admin / user）を選択</li>
          <li>「追加」をクリック</li>
        </ol>

        <h4>ユーザー削除</h4>
        <ol className="steps-list">
          <li>一覧から対象ユーザーの「削除」をクリック</li>
          <li>確認ダイアログで「削除」をクリック</li>
        </ol>
      </section>

      <section id="admin-section-2b" className="guide-section">
        <h2><span className="section-number">&#x1f4c1;</span>Google Drive連携</h2>
        <p>
          確認済み（✓）にした書類PDFを、利用者ごとのGoogleドライブフォルダへ自動でエクスポートする機能です。
          生成AIツールへの読み込みやインターネットFAX送信など、ドライブ上でのファイル活用に利用できます。
        </p>

        <div className="info-box">
          <h4>この機能を使うには</h4>
          <p>「設定」画面上部のタブから「Google Drive」を選ぶと表示される「Google Drive連携」カードで、以下の3ステップで設定します。</p>
        </div>

        <h3>1. Drive接続</h3>
        <ol className="steps-list">
          <li>「設定」画面を開き、上部のタブから「Google Drive」を選ぶ</li>
          <li>「Google Driveと連携する」ボタンをクリック</li>
          <li>表示されたGoogleアカウントの選択画面で、エクスポート先として使うアカウントを選び、アクセスを許可する</li>
          <li>連携が完了すると「連携済み」バッジと連携したアカウントのメールアドレスが表示される</li>
        </ol>

        <div className="info-box">
          <h4>アクセス範囲について</h4>
          <p>
            DocSplitは連携したGoogleアカウントがアクセスできるDrive全体を読み書きできる権限（Googleの「drive」スコープ）で接続します。
            これは、フォルダを手動で作成・移動しても書類の振り分け先として正しく認識できるようにするためです。
            連携は書類のエクスポート専用の、業務データのみを扱うGoogleアカウントで行うことを推奨します。
          </p>
        </div>

        <h3>2. エクスポート先フォルダの選択</h3>
        <ol className="steps-list">
          <li>「フォルダを選択する」ボタンをクリック</li>
          <li>表示されたフォルダ選択画面で、書類の振り分け先となるルートフォルダを選ぶ</li>
          <li>選択したフォルダ名が「選択中: 〇〇」と表示される</li>
        </ol>
        <p className="note">※共有ドライブのルート直下は選択できません。1階層以上のサブフォルダを選択してください。</p>

        <h3>3. フォルダ階層テンプレートの設定</h3>
        <p>
          書類がドライブ上でどのような階層構造に振り分けられるかを設定します。
          「5階層（詳細）」「3階層（シンプル）」のひな形カードをクリックすると、それぞれの標準構成をワンクリックで反映できます。
          反映直後は1階層目のフォルダ名が未入力のため、必ず入力してください
          （それ以外の階層構成は必要に応じて個別にカスタマイズも可能です）。
        </p>
        <ol className="steps-list">
          <li>ひな形カードをクリックしてテンプレートを初期化する（または個別に階層を組み立てる）</li>
          <li>内容を確認し「設定を保存」をクリック</li>
        </ol>

        <div className="info-box">
          <h4>設定完了後の動作</h4>
          <ul>
            <li>3ステップの設定が完了すると、以後、書類を「確認済み」にするたびに自動でGoogleドライブへエクスポートされます</li>
            <li>同一利用者の書類は、同じフォルダにまとめて格納されます</li>
            <li>フリガナ未設定など、フォルダ名を決定できない場合はエラーとなり、「エラー履歴」画面の「Driveエクスポートエラー」タブに表示されます</li>
            <li>利用者が確定できない場合もエラーとなります（利用者名が未設定または「未判定」「不明利用者」のまま／利用者マスターが改名され書類側の利用者名と食い違っている／同姓同名（完全一致）のマスターが複数あり選び直されていない、のいずれか）。書類詳細画面で該当の利用者を選び直して保存すると確定した扱いになり、自動で再エクスポートされます</li>
          </ul>
        </div>

        <p className="note">
          ※この機能の利用を開始する際、既存の確認済み書類については運営チームが別途まとめてエクスポート対応します。
          設定完了後に新しく確認する書類は自動的に対象になります。
        </p>
      </section>

      <section id="admin-section-3" className="guide-section">
        <h2><span className="section-number">3</span>マスターデータ管理</h2>

        <h3>3.1 利用者マスター</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>フィールド</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>名前</td><td>利用者名</td></tr>
            <tr><td>正式表記</td><td>旧字体などの表記（任意。画面とファイル名に使う）</td></tr>
            <tr><td>ふりがな</td><td>検索用のふりがな</td></tr>
            <tr><td>担当ケアマネ</td><td>担当のケアマネジャー</td></tr>
            <tr><td>許容表記</td><td>OCRマッチングで認識する別表記</td></tr>
          </tbody>
        </table>

        <div className="info-box">
          <h4>許容表記（エイリアス）について</h4>
          <ul>
            <li>「山田太郎」と「やまだ太郎」（漢字↔ひらがな）など、正規化で吸収できない表記ゆれを登録</li>
            <li>確定時に「この表記を記憶する」にチェックすると自動追加</li>
            <li>マスター管理画面の追加・編集ダイアログからも直接登録可能</li>
            <li>一度登録すると、次回から同じ表記が自動マッチ</li>
          </ul>
        </div>

        <h4>カイポケから利用者を取り込む</h4>
        <p>
          カイポケから出力した利用者CSVは、そのまま取り込めます。開いて保存し直すと旧字体などの字が変わることがあるため、
          出力したファイルを直接選んでください。
        </p>
        <ol className="steps-list">
          <li>「マスター」の利用者の画面で「カイポケから取り込む」をクリック</li>
          <li>「CSVファイルを選ぶ」でファイルを選ぶ（選んだだけでは保存されません）</li>
          <li>「要確認」「新しい利用者」「更新」などの区分ごとに内容を確認し、必要に応じて選択を変える・直す</li>
          <li>「取り込む」をクリックし、確認画面でもう一度「取り込む」をクリック</li>
        </ol>
        <ul className="list-disc pl-5">
          <li>読みや名前が食い違う、同じ名前の方がいる、読めない字があるなど、迷う行は自動では取り込みません</li>
          <li>登録済みの方の名前・メモ・担当ケアマネ・契約状態は変わりません</li>
          <li>担当ケアマネは、この画面では取り込みません</li>
        </ul>

        <h4>正式表記（旧字体など）</h4>
        <p>
          利用者の「正式表記」欄に旧字体などの表記を登録すると、画面の利用者名がその表記になります。
          カイポケから取り込んだ場合や、利用者の編集画面で入力した場合に登録されます。
        </p>
        <ul className="list-disc pl-5">
          <li>検索は、新字体と正式表記のどちらでもできます（反映まで20分ほどかかることがあります）</li>
          <li>新しく作る書類のファイル名にも、正式表記が使われます</li>
          <li>すでにある書類のファイル名は、正式表記を登録しただけでは変わりません</li>
          <li>Googleドライブの利用者フォルダ名と出力済みのファイル名は、正式表記を登録しただけでは変わりません。運営側の改名作業で変わります</li>
          <li>OCRの照合と同姓同名の判定は、これまでどおり「名前」欄で行います</li>
          <li>同じ名前の利用者が複数いて、どの方の書類か決まっていない場合は、「名前」欄の表記で表示します</li>
        </ul>

        <h3>3.2 書類マスター</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>フィールド</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>書類名</td><td>書類の種類名</td></tr>
            <tr><td>日付マーカー</td><td>日付を探す際の目印（例: "発行日"）</td></tr>
            <tr><td>カテゴリ</td><td>分類用のカテゴリ</td></tr>
            <tr><td>許容表記</td><td>OCRマッチングで認識する別表記</td></tr>
          </tbody>
        </table>

        <h3>3.3 事業所マスター</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>フィールド</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>名前</td><td>事業所名</td></tr>
            <tr><td>許容表記</td><td>OCRマッチングで認識する別表記</td></tr>
          </tbody>
        </table>

        <h3>3.4 ケアマネマスター</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>フィールド</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>名前</td><td>ケアマネジャー名</td></tr>
          </tbody>
        </table>
      </section>

      <section id="admin-section-4" className="guide-section">
        <h2><span className="section-number">4</span>自動処理スケジュール</h2>
        <table className="guide-table">
          <thead>
            <tr>
              <th>関数</th>
              <th>間隔</th>
              <th>説明</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>checkGmailAttachments</td><td>5分</td><td>Gmailから新着添付ファイルを取得</td></tr>
            <tr><td>processOCR</td><td>1分</td><td>処理待ち書類のOCR実行</td></tr>
          </tbody>
        </table>
        <p className="note">※書類アップロード後1〜2分でOCR処理が完了します。ページ数の多い書類（目安: 40ページ以上）は、数回に分けて処理するため十数分以上かかることがあります（「処理中」「処理待ち」を行き来しますが異常ではありません）。</p>
      </section>

      <section id="admin-section-5" className="guide-section">
        <h2><span className="section-number">5</span>トラブルシューティング</h2>

        <h3>5.1 Gmail API エラー</h3>
        <div className="error-box">
          <code>error_type: gmail_fetch_failed</code>
        </div>
        <p><strong>原因:</strong></p>
        <ul>
          <li>OAuth トークンの期限切れ</li>
          <li>Gmail API のクォータ超過</li>
          <li>ネットワークエラー</li>
        </ul>
        <p><strong>対処:</strong> システム管理者に連絡してください。</p>

        <h3>5.2 OCR エラー</h3>
        <div className="error-box">
          <code>error_type: ocr_failed</code>
        </div>
        <p><strong>原因:</strong></p>
        <ul>
          <li>OCR処理サービスの一時的な混雑・停止</li>
          <li>画像品質の問題</li>
          <li>PDFの破損</li>
        </ul>
        <p><strong>対処:</strong> 書類一覧画面の「再処理」ボタンから一括再AI OCR処理を実行してください（下記セクション6参照）。</p>

        <h3>5.3 マッチング失敗</h3>
        <div className="error-box">
          <code>error_type: matching_failed</code>
        </div>
        <p><strong>原因:</strong></p>
        <ul>
          <li>マスターデータに該当がない</li>
          <li>OCR結果の精度が低い</li>
          <li>類似度が閾値（70%）未満</li>
        </ul>
        <p><strong>対処:</strong> マスターデータを確認・追加するか、書類詳細から手動で修正してください。</p>
      </section>

      <section id="admin-section-6" className="guide-section">
        <h2><span className="section-number">6</span>一括操作（削除・確認済み・再処理）</h2>
        <p>書類一覧画面の上部に、管理者専用の一括操作ボタンが常時表示されています。</p>

        <h3>6.1 操作手順</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>ステップ</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>1</td><td>実行したい操作のボタン（再処理 / 確認済み / 削除）をクリック</td></tr>
            <tr><td>2</td><td>選択モードが開始され、各書類にチェックボックスが表示される</td></tr>
            <tr><td>3</td><td>対象の書類にチェックを入れる（複数選択可）</td></tr>
            <tr><td>4</td><td>同じボタンをもう一度クリックして実行（ボタンの色が変わります）</td></tr>
          </tbody>
        </table>
        <p>選択モードを解除するには、デスクトップでは×ボタン、モバイルでは同じボタンを再度クリックします。</p>

        <h3>6.2 各操作の説明</h3>
        <table className="guide-table">
          <thead>
            <tr>
              <th>操作</th>
              <th>内容</th>
              <th>用途</th>
            </tr>
          </thead>
          <tbody>
            <tr><td><strong>再処理</strong></td><td>AI OCRを再実行</td><td>OCRエラーの書類、精度が低い書類の再読み取り</td></tr>
            <tr><td><strong>確認済み</strong></td><td>書類を確認済みとしてマーク</td><td>内容を目視確認した書類の記録</td></tr>
            <tr><td><strong>削除</strong></td><td>書類を完全に削除</td><td>不要な書類、重複書類の整理</td></tr>
          </tbody>
        </table>

        <h3>6.3 ボタンの状態</h3>
        <ul>
          <li><strong>枠線のみ（通常）</strong>：クリックで選択モードを開始</li>
          <li><strong>薄い背景色</strong>：選択モード中（書類を選んでください）</li>
          <li><strong>塗りつぶし</strong>：1件以上選択済み（クリックで実行）</li>
        </ul>
      </section>

      <section id="admin-section-7" className="guide-section">
        <h2><span className="section-number">7</span>定期メンテナンス</h2>
        <table className="guide-table">
          <thead>
            <tr>
              <th>頻度</th>
              <th>作業内容</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>週次</td><td>エラー履歴の確認・対応（エラー履歴画面から）</td></tr>
            <tr><td>随時</td><td>マスターデータの追加・更新</td></tr>
            <tr><td>随時</td><td>ユーザーの追加・削除</td></tr>
          </tbody>
        </table>
      </section>
    </div>
  )
}

// ============================================================
// メインコンポーネント
// ============================================================
export function HelpPage() {
  const { isAdmin } = useAuthStore()
  const [activeTab, setActiveTab] = useState('user')
  const contentRef = useRef<HTMLDivElement>(null)

  const handlePrint = () => {
    window.print()
  }

  return (
    <div className="help-page">
      {/* ヘッダー */}
      <div className="help-header">
        <div className="flex items-center gap-3">
          <div className="help-icon">
            <BookOpen className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-brand-900">ヘルプ・マニュアル</h1>
            <p className="text-sm text-muted-foreground">DocSplit 操作ガイド</p>
          </div>
        </div>
        <Button variant="outline" onClick={handlePrint} className="print:hidden gap-2">
          <Printer className="h-4 w-4" />
          印刷
        </Button>
      </div>

      {/* タブ */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="mt-6">
        <TabsList className="print:hidden">
          <TabsTrigger value="user" className="gap-2">
            <BookOpen className="h-4 w-4" />
            ユーザーガイド
          </TabsTrigger>
          {isAdmin && (
            <TabsTrigger value="admin" className="gap-2">
              <Shield className="h-4 w-4" />
              管理者ガイド
            </TabsTrigger>
          )}
        </TabsList>

        <div ref={contentRef} className="guide-container">
          <TabsContent value="user" className="mt-0">
            <div className="guide-title-page print:block hidden">
              <h1>DocSplit</h1>
              <h2>ユーザーガイド</h2>
            </div>
            <UserGuide />
          </TabsContent>

          {isAdmin && (
            <TabsContent value="admin" className="mt-0">
              <div className="guide-title-page print:block hidden">
                <h1>DocSplit</h1>
                <h2>管理者ガイド</h2>
              </div>
              <AdminGuide />
            </TabsContent>
          )}
        </div>
      </Tabs>

      {/* 目次（サイドバー） */}
      <TableOfContents activeTab={activeTab} />

      {/* スタイル */}
      <style>{`
        .help-page {
          position: relative;
        }

        .help-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding-bottom: 1rem;
          border-bottom: 2px solid #e2e8f0;
        }

        .help-icon {
          display: flex;
          align-items: center;
          justify-content: center;
          width: 48px;
          height: 48px;
          background: linear-gradient(135deg, #1a365d 0%, #2c5282 100%);
          border-radius: 12px;
          color: white;
        }

        .guide-container {
          background: linear-gradient(to bottom, #fefcfb 0%, #fff 100%);
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          padding: 2rem;
          margin-top: 1rem;
          box-shadow: 0 1px 3px rgba(0,0,0,0.05);
        }

        .guide-content {
          max-width: 800px;
          margin: 0 auto;
          font-size: 0.95rem;
          line-height: 1.8;
          color: #334155;
        }

        .guide-section {
          margin-bottom: 2.5rem;
          padding-bottom: 2rem;
          border-bottom: 1px solid #e2e8f0;
        }

        .guide-section:last-child {
          border-bottom: none;
        }

        .guide-section h2 {
          font-size: 1.5rem;
          font-weight: 700;
          color: #1a365d;
          margin-bottom: 1rem;
          display: flex;
          align-items: center;
          gap: 0.75rem;
        }

        .section-number {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 32px;
          height: 32px;
          background: #1a365d;
          color: white;
          border-radius: 50%;
          font-size: 0.875rem;
          font-weight: 600;
        }

        .guide-section h3 {
          font-size: 1.125rem;
          font-weight: 600;
          color: #2d3748;
          margin: 1.5rem 0 0.75rem;
          padding-left: 0.75rem;
          border-left: 3px solid #3182ce;
        }

        .guide-section h4 {
          font-size: 1rem;
          font-weight: 600;
          color: #4a5568;
          margin: 1rem 0 0.5rem;
        }

        .guide-table {
          width: 100%;
          border-collapse: collapse;
          margin: 1rem 0;
          font-size: 0.875rem;
        }

        .guide-table th {
          background: #1a365d;
          color: white;
          padding: 0.75rem 1rem;
          text-align: left;
          font-weight: 600;
        }

        .guide-table td {
          padding: 0.75rem 1rem;
          border-bottom: 1px solid #e2e8f0;
        }

        .guide-table tr:nth-child(even) {
          background: #f8fafc;
        }

        .steps-list {
          counter-reset: step;
          list-style: none;
          padding: 0;
          margin: 1rem 0;
        }

        .steps-list li {
          counter-increment: step;
          position: relative;
          padding: 0.5rem 0 0.5rem 3rem;
          border-left: 2px solid #e2e8f0;
          margin-left: 1rem;
        }

        .steps-list li::before {
          content: counter(step);
          position: absolute;
          left: -1rem;
          top: 0.5rem;
          width: 24px;
          height: 24px;
          background: #3182ce;
          color: white;
          border-radius: 50%;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 0.75rem;
          font-weight: 600;
        }

        .info-box {
          background: linear-gradient(135deg, #ebf8ff 0%, #e6fffa 100%);
          border: 1px solid #90cdf4;
          border-radius: 8px;
          padding: 1rem 1.25rem;
          margin: 1rem 0;
        }

        .info-box h4 {
          color: #2b6cb0;
          margin: 0 0 0.5rem;
        }

        /* 注意事項が複数続く枠用: Tailwind の reset で消える箇条書きの点とインデントを戻す */
        .info-box ul.bullet-list {
          list-style: disc;
          padding-left: 1.25rem;
          margin: 0;
        }

        .info-box ul.bullet-list li {
          margin: 0.35rem 0;
        }

        .error-box {
          background: #fff5f5;
          border: 1px solid #feb2b2;
          border-radius: 4px;
          padding: 0.5rem 1rem;
          margin: 0.5rem 0;
        }

        .error-box code {
          color: #c53030;
          font-family: 'Fira Code', monospace;
          font-size: 0.875rem;
        }

        .faq-item {
          background: #f8fafc;
          border-radius: 8px;
          padding: 1rem 1.25rem;
          margin: 1rem 0;
        }

        .faq-item h4 {
          color: #2d3748;
          margin: 0 0 0.5rem;
        }

        .note {
          color: #718096;
          font-size: 0.875rem;
          font-style: italic;
        }

        /* エイリアスフロー図 */
        .alias-flow-container {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 0;
          margin: 1.5rem 0;
          padding: 1.5rem;
          background: linear-gradient(135deg, #f8fafc 0%, #f1f5f9 100%);
          border-radius: 12px;
          border: 1px solid #e2e8f0;
        }

        .alias-flow-step {
          display: flex;
          align-items: center;
          gap: 1rem;
          width: 100%;
          max-width: 500px;
          padding: 0.75rem 1rem;
          background: white;
          border-radius: 8px;
          border: 1px solid #e2e8f0;
          transition: transform 0.2s ease, box-shadow 0.2s ease;
        }

        .alias-flow-step:hover {
          transform: translateX(4px);
          box-shadow: 0 2px 8px rgba(0,0,0,0.08);
        }

        .alias-flow-step-success {
          background: linear-gradient(135deg, #f0fff4 0%, #e6fffa 100%);
          border-color: #68d391;
        }

        .alias-flow-icon {
          display: flex;
          align-items: center;
          justify-content: center;
          width: 32px;
          height: 32px;
          border-radius: 50%;
          color: white;
          font-weight: 700;
          font-size: 0.875rem;
          flex-shrink: 0;
        }

        .alias-flow-icon-1 { background: #3182ce; }
        .alias-flow-icon-2 { background: #dd6b20; }
        .alias-flow-icon-3 { background: #805ad5; }
        .alias-flow-icon-4 { background: #38a169; }

        .alias-flow-content {
          display: flex;
          flex-direction: column;
          gap: 0.125rem;
        }

        .alias-flow-content strong {
          font-size: 0.875rem;
          color: #1a202c;
        }

        .alias-flow-content span {
          font-size: 0.8rem;
          color: #718096;
        }

        .alias-flow-arrow {
          color: #a0aec0;
          font-size: 1.25rem;
          line-height: 1;
          padding: 0.25rem 0;
        }

        .alias-badge-yes {
          color: #276749;
          font-weight: 600;
        }

        .alias-badge-na {
          color: #a0aec0;
        }

        /* 目次サイドバー */
        .toc-sidebar {
          position: fixed;
          right: 2rem;
          top: 120px;
          width: 200px;
          max-height: calc(100vh - 160px);
          overflow-y: auto;
          padding: 1rem;
          background: white;
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          box-shadow: 0 2px 4px rgba(0,0,0,0.05);
        }

        .toc-sidebar h4 {
          font-size: 0.75rem;
          font-weight: 600;
          color: #718096;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          margin-bottom: 0.75rem;
        }

        .toc-sidebar ul {
          list-style: none;
          padding: 0;
          margin: 0;
        }

        .toc-sidebar li {
          padding: 0.25rem 0;
        }

        .toc-sidebar a {
          font-size: 0.8rem;
          color: #4a5568;
          text-decoration: none;
          display: flex;
          align-items: center;
          gap: 0.25rem;
        }

        .toc-sidebar a:hover {
          color: #1a365d;
        }

        @media (max-width: 1280px) {
          .toc-sidebar {
            display: none;
          }
        }

        /* 印刷スタイル */
        @media print {
          .help-page {
            background: white;
          }

          .help-header {
            border-bottom: none;
          }

          .guide-container {
            border: none;
            box-shadow: none;
            padding: 0;
          }

          .guide-title-page {
            page-break-after: always;
            text-align: center;
            padding: 40vh 0;
          }

          .guide-title-page h1 {
            font-size: 3rem;
            color: #1a365d;
            margin-bottom: 1rem;
          }

          .guide-title-page h2 {
            font-size: 1.5rem;
            color: #4a5568;
          }

          .guide-section {
            page-break-inside: avoid;
          }

          .guide-table {
            page-break-inside: avoid;
          }

          .toc-sidebar {
            display: none;
          }
        }
      `}</style>
    </div>
  )
}

// 目次コンポーネント
function TableOfContents({ activeTab }: { activeTab: string }) {
  const userToc = [
    { id: 'user-section-1', title: '概要' },
    { id: 'user-section-2', title: 'ログイン' },
    { id: 'user-section-2b', title: 'ホーム画面への追加' },
    { id: 'user-section-3', title: '書類一覧画面' },
    { id: 'user-section-4', title: '書類詳細画面' },
    { id: 'user-section-5', title: 'PDFアップロード' },
    { id: 'user-section-6', title: '選択待ち対応' },
    { id: 'user-section-6b', title: '「同姓同名」バッジ対応' },
    { id: 'user-section-6c', title: '他の利用者用に複製' },
    { id: 'user-section-7', title: '表記ゆれ対応' },
    { id: 'user-section-8', title: 'よくある質問' },
  ]

  const adminToc = [
    { id: 'admin-section-1', title: '管理者機能' },
    { id: 'admin-section-2', title: '設定画面' },
    { id: 'admin-section-2b', title: 'Google Drive連携' },
    { id: 'admin-section-3', title: 'マスターデータ管理' },
    { id: 'admin-section-4', title: '自動処理スケジュール' },
    { id: 'admin-section-5', title: 'トラブルシューティング' },
    { id: 'admin-section-6', title: '一括操作' },
    { id: 'admin-section-7', title: '定期メンテナンス' },
  ]

  const toc = activeTab === 'user' ? userToc : adminToc

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>, id: string) => {
    e.preventDefault()
    const element = document.getElementById(id)
    if (element) {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  return (
    <nav className="toc-sidebar print:hidden">
      <h4>目次</h4>
      <ul>
        {toc.map((item) => (
          <li key={item.id}>
            <a
              href={`#${item.id}`}
              onClick={(e) => handleClick(e, item.id)}
            >
              <ChevronRight className="h-3 w-3" />
              {item.title}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  )
}
