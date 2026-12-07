// chukan の画面。表示する文字はすべて textContent で入れる(外から来た文面を HTML として解釈しない)。

const $ = (id) => document.getElementById(id);

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const state = { tab: 'me', board: null, team: null, dragging: false, busy: false, restOpen: false };

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && json.login) location.href = json.login;
  if (!res.ok) throw new Error(json.error ?? `エラー (${res.status})`);
  return json;
}

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 6000);
}

/** 操作を1つ実行して画面を更新する。失敗は画面下に出す。 */
async function act(fn) {
  if (state.busy) return;
  state.busy = true;
  try {
    const r = await fn();
    if (r?.warning) toast(r.warning);
  } catch (e) {
    toast(e.message);
  } finally {
    state.busy = false;
    await refresh();
  }
}
const action = (id, messageId) => act(() => api('/api/action', { id, messageId }));
const move = (taskId, col) => act(() => api('/api/move', { taskId, col }));

const fmtMin = (m) => (m < 60 ? `${m}分` : `${Math.round((m / 60) * 10) / 10}時間`);
const COLS = [['inbox', '受信箱'], ['todo', '今日やる'], ['doing', '進行中'], ['waiting', '待ち'], ['done', '完了']];

/* ---------- マイタスク ---------- */

function cardEl(c) {
  const movable = !c.candidate || c.col === 'inbox';
  const el = h('div', {
    class: ['card', c.today && (c.col === 'todo' || c.col === 'doing') ? 'today' : '', c.late ? 'late' : '', c.col === 'done' ? 'done' : ''].join(' ').trim(),
    draggable: movable ? 'true' : null,
    ondragstart: (e) => { state.dragging = true; e.dataTransfer.setData('text/plain', c.id); e.dataTransfer.effectAllowed = 'move'; el.classList.add('dragging'); },
    ondragend: () => { state.dragging = false; el.classList.remove('dragging'); },
  },
    h('div', { class: 'src' }, c.head),
    h('div', { class: 'ttl' }, c.url ? h('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer' }, c.title) : c.title),
    h('div', { class: c.late && c.col === 'inbox' ? 'src warn' : 'src' }, c.sub),
  );
  if (c.suggestDone) {
    el.append(h('div', { class: 'suggest' }, '返信済みのようです。完了にしますか?',
      h('div', { class: 'row' }, h('button', { class: 'btn small', onclick: () => action(`done:${c.id}`) }, '完了にする'))));
  }
  if (c.col === 'inbox') {
    el.append(
      h('div', { class: 'row' },
        h('button', { class: 'btn pri', onclick: () => action(`accept:${c.id}`) }, '引き受ける'),
        h('button', { class: 'btn', onclick: () => action(`reject:${c.id}`) }, '却下')),
      h('button', { class: 'linkbtn', onclick: () => action(`file:${c.id}`) }, 'Linearに起票する'),
    );
    return el;
  }
  const extras = [];
  if (c.hold) extras.push(h('button', { class: 'btn small', onclick: () => action(`unhold:${c.id}`) }, 'ブロック解除'));
  if (c.canFile && c.col !== 'inbox') extras.push(h('button', { class: 'linkbtn', onclick: () => action(`file:${c.id}`) }, 'Linearに起票する'));
  // ドラッグできない環境(キーボード操作など)のための移動メニュー
  const sel = h('select', { class: 'move', 'aria-label': `${c.title} を移動`, onchange: (e) => { if (e.target.value) move(c.id, e.target.value); } },
    h('option', { value: '' }, '移動…'),
    COLS.filter(([k]) => k !== 'inbox' && k !== c.col).map(([k, label]) => h('option', { value: k }, label)));
  el.append(h('div', { class: 'row' }, sel, extras));
  return el;
}

function columnEl(key, label, b) {
  const cards = b.columns[key];
  let count;
  let countClass = 'cnt';
  let body = cards.map(cardEl);
  if (key === 'inbox') count = `Slack・Gmailの依頼 ${cards.length}件`;
  else if (key === 'todo') {
    const today = cards.filter((c) => c.today);
    const rest = cards.filter((c) => !c.today);
    count = b.plannedMin === null ? `${cards.length}件` : `今日 ${today.length}件 · ${fmtMin(b.plannedMin)}`;
    body = today.map(cardEl);
    if (rest.length) {
      const details = h('details', { class: 'rest', open: today.length === 0 || state.restOpen, ontoggle: (e) => { state.restOpen = e.target.open; } }, h('summary', {}, `今日は入れない ${rest.length}件`), h('div', {}, rest.map(cardEl)));
      body.push(details);
    }
  } else if (key === 'doing') {
    count = `${b.wip.count} / ${b.wip.limit}${b.wip.count > b.wip.limit ? ' 超過' : b.wip.count === b.wip.limit ? ' 上限' : ''}`;
    if (b.wip.count >= b.wip.limit) countClass = 'cnt warn';
    if (b.wip.count > b.wip.limit) body.push(h('div', { class: 'hint' }, `上限を${b.wip.count - b.wip.limit}件超えています。新しく始める前に、どれかを終えるか待ちに回してください。`));
    else if (b.wip.count === b.wip.limit) body.push(h('div', { class: 'hint' }, '上限に達しています。1件終えると次を入れられます。'));
  } else if (key === 'waiting') count = `相手のボール ${cards.length}件`;
  else count = `今日 ${cards.length}件`;

  const col = h('section', {
    class: 'col', 'aria-label': label,
    ondragover: (e) => { if (key !== 'inbox') { e.preventDefault(); col.classList.add('over'); } },
    ondragleave: () => col.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); col.classList.remove('over'); const id = e.dataTransfer.getData('text/plain'); if (id) move(id, key); },
  }, h('div', { class: 'colh' }, h('span', {}, label), h('span', { class: countClass }, count)), body);
  return col;
}

function renderBoard(b) {
  const synced = b.synced ? `Linear と同期済み · ${new Date(b.synced).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}` : 'Linear 未同期';
  const sub = [b.date, `今日の空き ${fmtMin(b.freeMin)}`, b.plannedMin === null ? '計画はまだありません' : `計画 ${fmtMin(b.plannedMin)}`].join(' · ');
  const nodes = [
    h('div', { class: 'head' },
      h('div', {}, h('h1', {}, 'マイタスク'), h('div', { class: 'muted' }, sub)),
      h('div', { class: 'head-right' },
        h('span', { class: 'muted' }, synced),
        h('button', { class: 'btn', onclick: () => act(() => api('/api/sync', {})) }, 'Linear と同期'),
        h('button', { class: 'btn', onclick: () => action('replan') }, '今日の計画を組み直す'))),
  ];
  if (b.next) {
    nodes.push(h('div', { class: 'next' },
      h('div', { class: 'next-body' },
        h('div', { class: 'next-cap' }, b.next.doing ? 'いまやること' : '次にやること'),
        h('div', { class: 'next-title' }, b.next.label),
        h('ol', {}, b.next.lines.map((l) => h('li', {}, l)))),
      h('div', { class: 'next-actions' },
        b.next.doing
          ? h('button', { class: 'go', onclick: () => action(`done:${b.next.id}`) }, '終わった')
          : h('button', { class: 'go', onclick: () => action(`start:${b.next.id}`) }, '着手する'),
        h('button', { class: 'alt', onclick: () => action(`skip:${b.next.id}`) }, '別のタスクにする'))));
  } else {
    nodes.push(h('div', { class: 'next' }, h('div', { class: 'next-body' }, h('div', { class: 'next-title' }, '今日やることは残っていません'))));
  }
  nodes.push(h('div', { class: 'board-scroll' }, h('div', { class: 'board' }, COLS.map(([k, label]) => columnEl(k, label, b)))));
  nodes.push(h('div', { class: 'foot' }, 'カードを動かすと Linear のステータスも変わります。Slack・Gmail 由来のカードは「起票する」を押すまで Linear には書きません。'));
  if (!b.demo) {
    const c = b.connections;
    nodes.push(h('div', { class: 'foot row' },
      'Slack・Gmail の依頼を拾うには、あなた自身の許可が必要です(読むのはあなた宛のものだけ):',
      c.slack ? 'Slack 許可済み' : h('a', { href: '/auth/slack' }, 'Slack を許可する'),
      c.google ? h('button', { class: 'linkbtn', onclick: () => act(() => api('/api/settings', { gmail: !c.gmail })) }, c.gmail ? 'Gmail の読み取りを止める' : 'Gmail の読み取りを再開する')
        : h('a', { href: '/auth/google' }, 'Gmail・カレンダーを許可する')));
  }
  $('main').replaceChildren(...nodes);
}

/* ---------- DM ---------- */

function blockEl(block, msg) {
  if (block.t === 'text') return h('div', { class: block.tone === 'warn' ? 'warn' : block.tone === 'muted' ? 'time' : '', style: block.bold ? 'font-weight:700' : null }, block.text);
  if (block.t === 'list') return h('ol', {}, block.items.map((i) => h('li', {}, i)));
  if (block.t === 'link') return h('a', { href: block.url }, block.label);
  return h('div', { class: 'row' }, block.actions.map((a) =>
    h('button', { class: a.primary ? 'btn pri' : 'btn', disabled: msg.resolved, onclick: () => action(a.id, msg.id) }, a.label)));
}

let lastMessageId = 0;
function renderDm(b) {
  const list = h('div', { class: 'dm-list' });
  for (const m of b.messages) {
    list.append(h('div', { class: m.direction === 'in' ? 'time right' : 'time' }, m.at));
    if (m.direction === 'in') list.append(h('div', { class: 'me' }, m.body.text));
    else list.append(h('div', { class: 'bot' }, m.body.blocks.map((bl) => blockEl(bl, m))));
  }
  const input = h('input', { type: 'text', placeholder: '例: ENG-490 終わった', 'aria-label': 'chukan へのメッセージ', maxlength: '500' });
  const form = h('form', { class: 'dm-form', onsubmit: (e) => { e.preventDefault(); const text = input.value.trim(); if (text) act(() => api('/api/say', { text })); } },
    input, h('button', { class: 'btn pri', type: 'submit' }, '送る'));
  const typing = document.activeElement?.closest?.('.dm-form') ? document.activeElement.value : null;
  $('dm').replaceChildren(h('div', { class: 'dm-head' }, h('div', { class: 'dm-icon', 'aria-hidden': 'true' }), 'chukan'), list, form);
  if (typing !== null) { input.value = typing; input.focus(); }
  const newest = b.messages.at(-1)?.id ?? 0;
  if (newest !== lastMessageId) { list.scrollTop = list.scrollHeight; lastMessageId = newest; }
  else list.scrollTop = list.scrollHeight;
}

/* ---------- チーム ---------- */

function renderTeam(t) {
  const max = Math.max(8, ...t.members.map((m) => m.doing + m.reviews));
  const pct = (n) => `width:${(n / max) * 100}%`;
  $('main').replaceChildren(
    h('div', {}, h('h1', { style: 'font-size:26px' }, 'チームの状況'), h('div', { class: 'muted' }, '個人の計画の中身は本人にだけ表示されます。ここに出るのは件数と Linear のチケットだけです。')),
    h('div', { class: 'stats' },
      h('div', { class: 'panel tight' }, h('div', { class: 'muted' }, '進行中'), h('div', { class: 'big' }, `${t.totals.doing}件`), h('div', { class: 'muted' }, `${t.totals.members}人 · 上限は1人${t.totals.wipLimit}件`)),
      h('div', { class: 'panel tight' }, h('div', { class: 'muted' }, 'レビュー待ち'), h('div', { class: 'big', style: t.totals.reviewsOver24h ? 'color:var(--warn)' : null }, `${t.totals.reviews}件`), h('div', { class: 'muted' }, `うち${t.totals.reviewsOver24h}件が24時間超え`)),
      h('div', { class: 'panel tight' }, h('div', { class: 'muted' }, '3日以上動いていない'), h('div', { class: 'big' }, `${t.totals.stale}件`), h('div', { class: 'muted' }, '進行中・待ち・引き受けた依頼'))),
    h('div', { class: 'split' },
      h('div', { class: 'panel wide' },
        h('div', { class: 'row', style: 'justify-content:space-between' }, h('h2', { class: 'h2' }, 'メンバー別の負荷'),
          h('div', { class: 'legend' },
            h('span', {}, h('span', { class: 'sw', style: 'background:var(--navy)', 'aria-hidden': 'true' }), ' 進行中'),
            h('span', {}, h('span', { class: 'sw', style: 'background:var(--review)', 'aria-hidden': 'true' }), ' 抱えているレビュー'))),
        t.members.map((m) => h('div', { class: 'load' }, h('div', {}, m.name),
          h('div', { class: 'track' }, h('div', { class: 'd', style: pct(m.doing) }), h('div', { class: 'r', style: pct(m.reviews) })),
          h('div', { class: m.over ? 'muted warn' : 'muted' }, `${m.doing}件 · レビュー${m.reviews}件`))),
        t.suggestion && h('div', { class: 'tip' }, `提案: ${t.suggestion}`)),
      h('div', { class: 'side' },
        h('div', { class: 'panel', style: 'gap:6px' }, h('h2', { class: 'h2' }, '誰が誰を待たせているか'),
          t.waits.length ? t.waits.map((w) => h('div', { class: 'item' }, h('span', {}, `${w.from} → ${w.to}`), h('span', { class: w.late ? 'muted warn' : 'muted' }, `${w.label} · ${w.wait}`)))
            : h('div', { class: 'muted' }, '待たせている依頼はありません')),
        h('div', { class: 'panel', style: 'gap:6px' }, h('h2', { class: 'h2' }, '動いていないタスク'),
          t.stale.length ? t.stale.map((s) => h('div', { class: 'item' }, h('span', {}, s.label), h('span', { class: 'muted' }, `${s.owner} · ${s.days}日`)))
            : h('div', { class: 'muted' }, 'ありません')))),
  );
}

/* ---------- 共通 ---------- */

function renderDemoBar(b) {
  const bar = $('demo-bar');
  if (!b.demo || bar.childElementCount) return;
  bar.hidden = false;
  const dev = (body) => () => act(() => api('/api/dev', body));
  bar.append(
    h('strong', {}, 'デモ'), 'データはメモリ上の作り物です。',
    h('button', { class: 'btn small', onclick: dev({ op: 'morning' }) }, '朝の計画を送る'),
    h('button', { class: 'btn small', onclick: dev({ op: 'evening' }) }, '夕方の確認を送る'),
    h('button', { class: 'btn small', onclick: dev({ op: 'incoming', from: '高橋', text: 'オンボーディング画面のPRを見てもらえますか https://github.com/acme/app/pull/830' }) }, 'Slackで依頼が届く'),
    h('button', { class: 'btn small', onclick: dev({ op: 'linear', key: 'ENG-455', state: 'In Progress' }) }, 'Linear側で ENG-455 を進行中にする'),
  );
}

async function refresh() {
  if (state.dragging) return;
  try {
    state.board = await api('/api/board');
    const b = state.board;
    $('who').textContent = `${b.me.name}さん`;
    $('tab-team').hidden = b.me.role !== 'admin';
    renderDemoBar(b);
    renderDm(b);
    if (state.tab === 'team' && b.me.role === 'admin') renderTeam(await api('/api/team'));
    else renderBoard(b);
  } catch (e) {
    $('main').replaceChildren(h('p', {}, e.message));
  }
}

function setTab(tab) {
  state.tab = tab;
  $('tab-me').setAttribute('aria-pressed', String(tab === 'me'));
  $('tab-team').setAttribute('aria-pressed', String(tab === 'team'));
  refresh();
}
$('tab-me').addEventListener('click', () => setTab('me'));
$('tab-team').addEventListener('click', () => setTab('team'));
$('dm-toggle').addEventListener('click', () => { $('dm').hidden = !$('dm').hidden; });

refresh();
setInterval(() => { if (!state.busy && !document.querySelector('select:focus, details[open] summary:focus')) refresh(); }, 20000);
