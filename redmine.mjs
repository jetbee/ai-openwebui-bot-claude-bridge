// Redmine を、REST API で読み書きするツール（チケットの読み取り・検索・作成・更新、コメントの読み取り・追加）。
// 接続先と API キーのファイルは、設定（redmineBaseUrl / redmineKeyFile）で決める。ツールの引数で接続先は変えられない。
// 削除のツールは無い（チケット・コメントの削除はできない）。API キーは、ログにも返り値にも出さない。
// Redmine のコメント番号（#N）は、チケットの履歴（journals）を古い順に数えた番号（画面の「#N」と同じ）。

const text = t => ({ content: [{ type: 'text', text: t }] })
const cap = (t, n) => { const s = String(t ?? ''); return s.length > n ? s.slice(0, n) + `…（${s.length - n} 字省略）` : s }
const num = (v, name) => {
  const n = Number(String(v ?? '').replace(/\D/g, ''))
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} は正の整数で指定してください`)
  return n
}
const optNum = v => (v === undefined || v === null || v === '' ? undefined : Number(String(v).replace(/\D/g, '')))

export function createRedmine({ baseUrl, key, fetchImpl = fetch }) {
  const base = baseUrl.replace(/\/+$/, '')
  async function call(method, p, body) {
    const r = await fetchImpl(base + p, {
      method,
      headers: { 'X-Redmine-API-Key': key, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const raw = await r.text()
    if (!r.ok) {
      let detail = ''
      try { const j = JSON.parse(raw); detail = (j.errors || []).join(' / ') } catch {}
      throw new Error(`Redmine HTTP ${r.status} ${method} ${p.split('?')[0].replace(/\/\d+/g, '/<id>')}${detail ? ' : ' + detail : ''}`)
    }
    return raw ? JSON.parse(raw) : {}
  }
  const name = x => (x ? x.name : undefined)

  function summarize(i) {
    const o = {
      id: i.id, subject: i.subject, project: name(i.project), tracker: name(i.tracker), status: name(i.status), priority: name(i.priority),
      author: name(i.author), assigned_to: name(i.assigned_to), parent_issue_id: i.parent?.id,
      start_date: i.start_date, due_date: i.due_date, done_ratio: i.done_ratio, created_on: i.created_on, updated_on: i.updated_on,
    }
    if (i.custom_fields?.length) o.custom_fields = i.custom_fields.map(c => ({ id: c.id, name: c.name, value: c.value }))
    return o
  }
  const journalsOf = i => (i.journals || []).map((j, idx) => ({
    comment_no: idx + 1, id: j.id, user: name(j.user), created_on: j.created_on, private: j.private_notes || undefined,
    notes: cap(j.notes, 6000) || undefined,
    changes: (j.details || []).map(d => `${d.name}: ${d.old_value ?? ''} → ${d.new_value ?? ''}`.slice(0, 200)),
  }))

  async function issueGet(id, withJournals = true) {
    const r = await call('GET', `/issues/${num(id, 'issue_id')}.json?include=children${withJournals ? ',journals' : ''}`)
    const i = r.issue
    const out = { ...summarize(i), description: cap(i.description, 8000), children: (i.children || []).map(c => ({ id: c.id, subject: c.subject })) }
    if (withJournals) out.comments = journalsOf(i)
    return out
  }
  async function notesRead(id, last) {
    const r = await call('GET', `/issues/${num(id, 'issue_id')}.json?include=journals`)
    let js = journalsOf(r.issue).filter(j => j.notes || j.changes.length)
    if (last) js = js.slice(-Number(last))
    return { issue_id: r.issue.id, subject: r.issue.subject, comments: js }
  }
  async function issueSearch(a) {
    const q = new URLSearchParams()
    q.set('limit', String(Math.min(Number(a.limit) || 25, 100)))
    q.set('status_id', a.status_id ? String(a.status_id) : 'open') // open / closed / * / 数値
    if (a.project_id) q.set('project_id', String(a.project_id))
    if (a.parent_id) q.set('parent_id', String(optNum(a.parent_id)))
    if (a.assigned_to_id) q.set('assigned_to_id', String(a.assigned_to_id))
    if (a.tracker_id) q.set('tracker_id', String(optNum(a.tracker_id)))
    if (a.subject_contains) q.set('subject', '~' + String(a.subject_contains))
    q.set('sort', a.sort || 'updated_on:desc')
    const r = await call('GET', `/issues.json?${q}`)
    return { total_count: r.total_count, issues: (r.issues || []).map(summarize) }
  }
  // 書き込み用の項目（許可した項目だけ通す）
  function issueFields(a, creating) {
    const f = {}
    const s = (k, v) => { if (v !== undefined) f[k] = v }
    s('subject', a.subject !== undefined ? cap(a.subject, 255) : undefined)
    s('description', a.description !== undefined ? cap(a.description, 60000) : undefined)
    for (const k of ['project_id', 'tracker_id', 'status_id', 'priority_id', 'assigned_to_id', 'parent_issue_id']) {
      if (a[k] === undefined || a[k] === null || a[k] === '') continue
      if (k === 'parent_issue_id' && String(a[k]) === '0') { f[k] = ''; continue } // 親を外す
      f[k] = num(a[k], k)
    }
    for (const k of ['start_date', 'due_date']) if (a[k] !== undefined) { if (a[k] && !/^\d{4}-\d{2}-\d{2}$/.test(a[k])) throw new Error(`${k} は YYYY-MM-DD で指定してください`); f[k] = a[k] }
    if (a.done_ratio !== undefined) f.done_ratio = Math.max(0, Math.min(100, Number(a.done_ratio)))
    if (a.estimated_hours !== undefined) f.estimated_hours = Number(a.estimated_hours)
    if (Array.isArray(a.custom_fields)) f.custom_fields = a.custom_fields.map(c => ({ id: num(c.id, 'custom_fields.id'), value: c.value }))
    if (a.notes !== undefined && !creating) f.notes = cap(a.notes, 60000)
    if (a.private_notes !== undefined) f.private_notes = !!a.private_notes
    return f
  }
  async function issueCreate(a) {
    if (!a.project_id) throw new Error('project_id が必要です')
    if (!a.subject) throw new Error('subject が必要です')
    const f = issueFields(a, true)
    const r = await call('POST', '/issues.json', { issue: f })
    return { id: r.issue.id, url: `${base}/issues/${r.issue.id}`, parent_issue_id: r.issue.parent?.id }
  }
  async function issueUpdate(a) {
    const id = num(a.issue_id, 'issue_id')
    const f = issueFields(a, false)
    if (!Object.keys(f).length) throw new Error('更新する項目がありません')
    await call('PUT', `/issues/${id}.json`, { issue: f })
    return { id, url: `${base}/issues/${id}`, updated: Object.keys(f) }
  }
  async function noteAdd(id, notes, isPrivate) {
    const t = String(notes ?? '').trim()
    if (!t) throw new Error('notes が空です')
    id = num(id, 'issue_id')
    await call('PUT', `/issues/${id}.json`, { issue: { notes: cap(t, 60000), private_notes: !!isPrivate } })
    const r = await call('GET', `/issues/${id}.json?include=journals`)
    const js = r.issue.journals || []
    return { id, comment_no: js.length, url: `${base}/issues/${id}#note-${js.length}` } // 追加したコメントの番号（承認キーワードの COM# に使う）
  }
  return { issueGet, notesRead, issueSearch, issueCreate, issueUpdate, noteAdd }
}

const idArg = { type: 'string', description: 'チケット番号（数字）' }
const fieldProps = {
  subject: { type: 'string', description: '題名' },
  description: { type: 'string', description: '説明' },
  tracker_id: { type: 'string', description: 'トラッカー ID（数字。一覧は設定の redmineHints に書く）' },
  status_id: { type: 'string', description: 'ステータス ID（数字。一覧は設定の redmineHints に書く）' },
  priority_id: { type: 'string', description: '優先度 ID（数字。一覧は設定の redmineHints に書く）' },
  assigned_to_id: { type: 'string', description: '担当者のユーザー ID（数字）' },
  parent_issue_id: { type: 'string', description: '親チケット番号。外すときは "0"' },
  start_date: { type: 'string', description: '開始日 YYYY-MM-DD' },
  due_date: { type: 'string', description: '期日 YYYY-MM-DD' },
  done_ratio: { type: 'number', description: '進捗率 0〜100' },
  estimated_hours: { type: 'number', description: '予定工数（時間）' },
  custom_fields: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, value: { type: 'string' } }, required: ['id', 'value'] }, description: 'カスタムフィールド [{id, value}]' },
}

export function createRedmineTools({ baseUrl, key, fetchImpl, hints = '' }) {
  const rm = createRedmine({ baseUrl, key, fetchImpl })
  const defs = [
    { name: 'redmine_issue_get', description: 'Redmine のチケット 1 件を読む（項目・説明・親・子・コメント（comment_no 付き））。引数: issue_id、with_comments（省略時 true）', inputSchema: { type: 'object', properties: { issue_id: idArg, with_comments: { type: 'boolean' } }, required: ['issue_id'] } },
    { name: 'redmine_notes_read', description: 'チケットのコメント（と項目の変更）だけを読む。comment_no が、画面の「#N」と同じコメント番号。last を付けると、新しい順に last 件。引数: issue_id、last（省略可）', inputSchema: { type: 'object', properties: { issue_id: idArg, last: { type: 'number' } }, required: ['issue_id'] } },
    { name: 'redmine_issue_search', description: 'チケットを検索する。引数（すべて省略可）: project_id（識別子または数字。例 web-office-mainte）, status_id（open / closed / * / 数字。既定 open）, parent_id, assigned_to_id（me も可）, tracker_id, subject_contains, limit（最大 100）, sort', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, status_id: { type: 'string' }, parent_id: { type: 'string' }, assigned_to_id: { type: 'string' }, tracker_id: { type: 'string' }, subject_contains: { type: 'string' }, limit: { type: 'number' }, sort: { type: 'string' } } } },
    { name: 'redmine_issue_create', description: 'チケットを新しく作る。必須: project_id（数字）, subject。親にぶら下げるときは parent_issue_id。承認が要る作業のチケットは、案を書く前に、運用ルールに従う', inputSchema: { type: 'object', properties: { project_id: { type: 'string', description: 'プロジェクト ID（数字）' }, ...fieldProps }, required: ['project_id', 'subject'] } },
    { name: 'redmine_issue_update', description: 'チケットの項目を書き換える（題名・説明・ステータス・優先度・担当者・親・日付・進捗・カスタムフィールド）。notes を付けると、同時にコメントも追加する。指定した項目だけが変わる。削除はできない', inputSchema: { type: 'object', properties: { issue_id: idArg, ...fieldProps, notes: { type: 'string', description: '同時に追加するコメント（省略可）' }, private_notes: { type: 'boolean' } }, required: ['issue_id'] } },
    { name: 'redmine_note_add', description: 'チケットにコメントを追加する。追加したコメントの番号（comment_no）を返す。承認依頼の案は、先にこのツールで Redmine のコメントに書き、その番号を note_approval_post の comment に使う', inputSchema: { type: 'object', properties: { issue_id: idArg, notes: { type: 'string' }, private_notes: { type: 'boolean' } }, required: ['issue_id', 'notes'] } },
  ]
  // 設定の redmineHints（ID の一覧など、この Redmine 固有の説明）を、書き込み系の説明の末尾に足す
  if (hints) for (const d of defs) if (/create|update|search/.test(d.name)) d.description += ' ／ この Redmine の ID 一覧: ' + hints
  const j = o => text(JSON.stringify(o, null, 1))
  async function handle(name, a = {}) {
    switch (name) {
      case 'redmine_issue_get': return j(await rm.issueGet(a.issue_id, a.with_comments !== false))
      case 'redmine_notes_read': return j(await rm.notesRead(a.issue_id, a.last))
      case 'redmine_issue_search': return j(await rm.issueSearch(a))
      case 'redmine_issue_create': return j(await rm.issueCreate(a))
      case 'redmine_issue_update': return j(await rm.issueUpdate(a))
      case 'redmine_note_add': return j(await rm.noteAdd(a.issue_id, a.notes, a.private_notes))
      default: return undefined
    }
  }
  return { defs, handle, rm }
}
