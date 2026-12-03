// 第 2 層: 第 1 層（notes.mjs）を使って、ノートに「Redmine 承認依頼」を決まった書式で書く / 消す。
// 書式（飛松さん指定）: ## タスク見出し（Redmine リンク）/ 担当 / ### 経緯（サマリー）/ ### 承認してほしい事 / ### 承認キーワード
// 承認キーワード: RM#<チケット番号>/COM#<案を書いた Redmine のコメント番号>承認します
// 承認は、承認者がその担当のチャンネルで、このキーワードを一字一句そのまま入力したときだけ有効（ノートへの書き込みは承認ではない）。

const oneLine = (t, max) => String(t ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max)
const text = t => ({ content: [{ type: 'text', text: t }] })

export function buildApprovalMarkdown(who, a) {
  const ticket = String(a.ticket ?? '').replace(/\D/g, '')
  if (!ticket) throw new Error('ticket（チケット番号）が必要です')
  const url = String(a.url ?? '')
  if (!/^https?:\/\/[^\s"'<>()]+$/.test(url)) throw new Error('url は http(s) の URL を指定してください')
  const comment = String(a.comment ?? '').replace(/\D/g, '')
  if (!comment) throw new Error('comment（Redmine のコメント番号）が必要です')
  const title = oneLine(a.task_title, 200)
  if (!title) throw new Error('task_title が必要です')
  const summary = (Array.isArray(a.summary) ? a.summary : []).map(x => oneLine(x, 300)).filter(Boolean).slice(0, 12)
  const requests = (Array.isArray(a.requests) ? a.requests : []).map(x => oneLine(x, 300)).filter(Boolean).slice(0, 12)
  if (!summary.length || !requests.length) throw new Error('summary と requests は 1 件以上必要です')
  const intro = oneLine(a.intro || '以下案で進めてよいか？', 100)
  const md = [
    `## [タスク #${ticket}: ${title}](${url})`, '', who, '', '### 経緯（サマリー）', '',
    ...summary.map(x => `- ${x}`), '', '### 承認してほしい事', '', intro, '',
    ...requests.map((x, i) => `${i + 1}. ${x}`), '', '### 承認キーワード', '', `${who} にて`, '', '```', `RM#${ticket}/COM#${comment}承認します`, '```',
  ].join('\n')
  return { ticket, md }
}

// 区画の見出しの次の、空でない最初の行が担当名（自分の項目だけ変えられる）
const ownerOf = sec => (sec.split('\n').slice(1).map(s => s.trim()).filter(Boolean)[0]) ?? ''

export function createApprovalTools({ notes, who }) {
  const boardProps = {
    note_id: { type: 'string', description: '承認ボードのノートの ID（運用ルールに書かれたもの）' },
    note_owner: { type: 'string', description: '運用ルールに書かれたノートの所有者名（取り違え防止のため必須）' },
    note_title: { type: 'string', description: '運用ルールに書かれたノートのタイトル（取り違え防止のため必須）' },
  }
  const defs = [
    {
      name: 'note_approval_post',
      description: '承認ボード（ノート）に、Redmine 承認依頼の項目を決まった書式で書く。同じチケットの自分の項目があれば置き換える。担当名と承認キーワードは自動。案を改訂したら、新しい Redmine コメントに書き、その番号で書き直す。秘密の値は書かない。引数（すべて文字列。summary と requests は文字列の配列）: note_id, note_owner, note_title（この 3 つは運用ルールのボード一覧のとおり）, ticket, task_title, url, summary, requests, comment, intro（省略可）。例: {"note_id":"…","note_owner":"…","note_title":"…","ticket":"612","task_title":"【サイト】件名 - プロジェクト - Redmine","url":"https://…/issues/612","summary":["経緯1","経緯2"],"requests":["やること1（控え・戻し付き）"],"comment":"2"}',
      inputSchema: {
        type: 'object',
        properties: {
          ...boardProps,
          ticket: { type: 'string', description: 'Redmine のチケット番号（数字）' },
          task_title: { type: 'string', description: 'タスク名。例: 【サイト名】件名 - プロジェクト名 - Redmine' },
          url: { type: 'string', description: 'チケットの URL' },
          summary: { type: 'array', items: { type: 'string' }, description: '経緯（サマリー）の各行' },
          requests: { type: 'array', items: { type: 'string' }, description: '承認してほしい事。番号付きの各行（控え・戻しの有無も書く）' },
          comment: { type: 'string', description: '案を書いた Redmine のコメント番号（数字）' },
          intro: { type: 'string', description: '承認してほしい事の前置き（省略可。既定: 以下案で進めてよいか？）' },
        },
        required: ['note_id', 'note_owner', 'note_title', 'ticket', 'task_title', 'url', 'summary', 'requests', 'comment'],
      },
    },
    {
      name: 'note_approval_remove',
      description: '承認ボードから、自分の承認依頼の項目を消す（承認された作業が終わったときなど）。他の担当の項目は消せない。引数: note_id, note_owner, note_title（運用ルールのボード一覧のとおり）, ticket',
      inputSchema: { type: 'object', properties: { ...boardProps, ticket: { type: 'string', description: 'Redmine のチケット番号（数字）' } }, required: ['note_id', 'note_owner', 'note_title', 'ticket'] },
    },
  ]
  async function handle(name, a = {}) {
    if (name !== 'note_approval_post' && name !== 'note_approval_remove') return undefined
    const exp = { owner: a.note_owner, title: a.note_title }
    if (!exp.owner || !exp.title) throw new Error('note_owner と note_title が必要です')
    const ticket = String(a.ticket ?? '').replace(/\D/g, '')
    if (!ticket) throw new Error('ticket が必要です')
    const match = '/issues/' + ticket
    await notes.check(a.note_id, exp)
    const cur = await notes.sectionGet(a.note_id, match)
    if (cur && ownerOf(cur) !== who) throw new Error(`チケット #${ticket} の項目は他の担当（${ownerOf(cur) || '不明'}）のものなので、変えられません`)
    if (name === 'note_approval_remove') {
      if (!cur) throw new Error(`チケット #${ticket} の項目はありません`)
      await notes.sectionRemove(a.note_id, match, exp)
      return text(`removed #${ticket}`)
    }
    const e = buildApprovalMarkdown(who, a)
    const r = await notes.sectionPut(a.note_id, match, e.md, exp)
    return text(`${r} #${e.ticket}`)
  }
  return { defs, handle }
}
