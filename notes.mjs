// 第 1 層: Open WebUI のノートを、汎用に読み書きするツール。ノートの ID は固定せず、呼び出しのたびに引数で受け取る。
// どのノートを使うか（所有者・タイトル・ID）は運用ルール側で決め、expected_owner / expected_title で取り違えを防ぐ。
// 本文は md と html の両方を保つ（エディタは html から画面を組み立てる）。json は null で書く。

const escHtml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function inline(t) {
  let s = escHtml(t)
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)"]+)\)/g, (_, a, u) => `<a target="_blank" rel="noopener noreferrer nofollow" href="${u}">${a}</a>`)
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  return s
}

// 対応する Markdown: 見出し（#〜######）・箇条書き（- / *）・番号付き（1.）・コードブロック（```）・リンク・太字・`コード`。1 行 = 1 段落
export function mdToHtml(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let i = 0
  const ulRe = /^\s*[-*]\s+/, olRe = /^\s*\d+[.)]\s+/
  while (i < lines.length) {
    const l = lines[i]
    let m
    if (/^```/.test(l)) {
      const buf = []
      i++
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++])
      i++
      out.push(`<pre><code>${escHtml(buf.join('\n'))}</code></pre><p></p>`)
    } else if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) {
      out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`)
      i++
    } else if (ulRe.test(l) || olRe.test(l)) {
      const re = ulRe.test(l) ? ulRe : olRe
      const tag = re === ulRe ? 'ul' : 'ol'
      const items = []
      while (i < lines.length && re.test(lines[i])) items.push(lines[i++].replace(re, ''))
      out.push(`<${tag}>${items.map(x => `<li><p>${inline(x)}</p></li>`).join('')}</${tag}><p></p>`)
    } else if (l.trim() === '') {
      i++
    } else {
      out.push(`<p>${inline(l.trim())}</p>`)
      i++
    }
  }
  return out.join('')
}

const splitMd = md => md.split(/^(?=## )/m)
const splitHtml = html => html.split(/(?=<h2[ >])/)
// 区画どうしは空行 1 つでつなぐ（末尾の空白は落とす。つなぎ目に必ず改行が入る）
const joinMd = chunks => chunks.map(c => c.replace(/\s+$/, '')).filter(Boolean).join('\n\n')

export function createNotes({ api }) {
  async function list() {
    const r = await api('GET', '/api/v1/notes/')
    return (Array.isArray(r) ? r : []).map(n => ({ id: n.id, title: n.title, owner: n.user?.name ?? '(不明)', updated_at: n.updated_at }))
  }
  // 取り違え防止: ノートの所有者・タイトルが、運用ルールに書かれたものと一致するか確認する（指定されたものだけ）
  async function check(id, expected) {
    if (!id) throw new Error('note_id が必要です')
    const n = (await list()).find(x => x.id === id)
    if (!n) throw new Error('そのノートは、このボットから見えません（ID・共有設定を確認）')
    if (expected?.owner && n.owner !== expected.owner) throw new Error(`ノートの所有者が違います（期待: ${expected.owner} / 実際: ${n.owner}）`)
    if (expected?.title && n.title !== expected.title) throw new Error(`ノートのタイトルが違います（期待: ${expected.title} / 実際: ${n.title}）`)
    return n
  }
  async function get(id) {
    const n = await api('GET', `/api/v1/notes/${id}`)
    const page = (n.data?.pages || [])[0]
    return { md: page?.content?.md ?? n.data?.content?.md ?? '', html: page?.content?.html ?? n.data?.content?.html ?? '', revision: page?.revision ?? 0 }
  }
  const put = (id, md, html) => api('POST', `/api/v1/notes/${id}/update`, { data: { content: { json: null, html, md } } })
  const cap = (t, n) => String(t ?? '').slice(0, n)

  async function read(id, expected) {
    const n = await check(id, expected)
    const c = await get(id)
    return { title: n.title, owner: n.owner, revision: c.revision, md: c.md }
  }
  async function append(id, markdown, expected) {
    await check(id, expected)
    const text = cap(markdown, 20000).trim()
    if (!text) throw new Error('markdown が空です')
    const c = await get(id) // 書く直前に読み直す（人間の編集を消さない）
    await put(id, c.md.replace(/\s+$/, '') + '\n\n' + text, c.html + mdToHtml(text))
  }
  async function replace(id, markdown, expectedRevision, expected) {
    await check(id, expected)
    const c = await get(id)
    if (Number(expectedRevision) !== c.revision) throw new Error(`revision が違います（現在 ${c.revision}）。note_read で読み直してください`)
    const md = cap(markdown, 40000)
    await put(id, md, mdToHtml(md))
  }
  // セクション = 行頭が「## 」の見出しから、次の「## 」の手前まで。match は、見出しの中（リンクの URL など）に含まれる文字列
  // match が数字で終わるとき、直後が数字なら別物（/issues/7 は /issues/700 に当たらない）
  const has = (c, match) => {
    for (let i = c.indexOf(match); i >= 0; i = c.indexOf(match, i + 1)) {
      if (!/\d$/.test(match) || !/\d/.test(c[i + match.length] ?? '')) return true
    }
    return false
  }
  const findMd = (chunks, match) => chunks.findIndex(c => c.startsWith('## ') && has(c, match))
  const findHtml = (chunks, match) => chunks.findIndex(c => c.startsWith('<h2') && has(c, match))
  async function sectionGet(id, match) {
    const c = await get(id)
    const mds = splitMd(c.md), i = findMd(mds, match)
    return i >= 0 ? mds[i].trim() : null
  }
  async function sectionPut(id, match, markdown, expected) {
    await check(id, expected)
    const text = cap(markdown, 20000).trim()
    if (!match) throw new Error('match が必要です')
    if (!text.startsWith('## ')) throw new Error('セクションは「## 」の見出しで始めてください')
    const c = await get(id)
    const mds = splitMd(c.md), hts = splitHtml(c.html)
    const mi = findMd(mds, match), hi = findHtml(hts, match)
    const h = mdToHtml(text)
    if (mi >= 0) mds[mi] = text + '\n\n'; else mds.push(text + '\n\n')
    if (hi >= 0) hts[hi] = h; else hts.push(h)
    await put(id, joinMd(mds), hts.join(''))
    return mi >= 0 || hi >= 0 ? 'replaced' : 'added'
  }
  async function sectionRemove(id, match, expected) {
    await check(id, expected)
    const c = await get(id)
    const mds = splitMd(c.md), hts = splitHtml(c.html)
    const mi = findMd(mds, match), hi = findHtml(hts, match)
    if (mi < 0 && hi < 0) throw new Error('該当するセクションがありません')
    if (mi >= 0) mds.splice(mi, 1)
    if (hi >= 0) hts.splice(hi, 1)
    await put(id, joinMd(mds), hts.join(''))
  }
  return { list, check, read, append, replace, sectionGet, sectionPut, sectionRemove }
}

const guard = {
  expected_owner: { type: 'string', description: '運用ルールに書かれたノートの所有者名。指定すると、実際の所有者と違えば失敗する（取り違え防止）' },
  expected_title: { type: 'string', description: '運用ルールに書かれたノートのタイトル。指定すると、実際のタイトルと違えば失敗する' },
}
const text = t => ({ content: [{ type: 'text', text: t }] })

export function createNoteTools({ api }) {
  const notes = createNotes({ api })
  const defs = [
    { name: 'note_list', description: 'Open WebUI のノートのうち、このボットから見えるものの一覧（ID・タイトル・所有者）。どのノートを使うかは運用ルールに書かれている。ルールの所有者・タイトル・ID と一致するか確認するのに使う。引数なし', inputSchema: { type: 'object', properties: {} } },
    { name: 'note_read', description: 'ノートの本文（Markdown）と revision（版）を読む。引数: note_id、expected_owner・expected_title（任意だが、運用ルールのとおり付ける）', inputSchema: { type: 'object', properties: { note_id: { type: 'string' }, ...guard }, required: ['note_id'] } },
    { name: 'note_append', description: 'ノートの末尾に Markdown を書き足す（他の人の記述は変えない）。見出し・箇条書き・番号付き・コードブロック・リンク・太字に対応。秘密の値は書かない', inputSchema: { type: 'object', properties: { note_id: { type: 'string' }, markdown: { type: 'string' }, ...guard }, required: ['note_id', 'markdown'] } },
    { name: 'note_replace', description: 'ノート全体を書き換える。直前の note_read の revision を expected_revision に渡す（その間に更新されていたら失敗する）。他の人の記述を消さないよう注意', inputSchema: { type: 'object', properties: { note_id: { type: 'string' }, markdown: { type: 'string' }, expected_revision: { type: 'number' }, ...guard }, required: ['note_id', 'markdown', 'expected_revision'] } },
  ]
  const exp = a => ({ owner: a.expected_owner, title: a.expected_title })
  async function handle(name, a = {}) {
    switch (name) {
      case 'note_list': return text(JSON.stringify(await notes.list(), null, 1))
      case 'note_read': { const r = await notes.read(a.note_id, exp(a)); return text(`title: ${r.title}\nowner: ${r.owner}\nrevision: ${r.revision}\n---\n${r.md}`) }
      case 'note_append': await notes.append(a.note_id, a.markdown, exp(a)); return text('appended')
      case 'note_replace': await notes.replace(a.note_id, a.markdown, a.expected_revision, exp(a)); return text('replaced')
      default: return undefined
    }
  }
  return { defs, handle, notes }
}
