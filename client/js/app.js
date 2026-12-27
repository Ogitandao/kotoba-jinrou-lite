// ことば人狼 Lite — クライアント（ロビー／フレンド／DM／ギフト）
//
// データへは必ず window.KL_DATA（data-adapter.js）越しに触る。
// 実 DB（Supabase）未適用・未ログインの間はアダプタが SimBackend
// （デモ用インメモリ実装、RPC と同じ判定・エラーコード）で動く。
// 画面の部品と ID は基盤フェーズ（ロビーモックv1準拠）から維持している。
(function () {
  'use strict';
  const DATA = window.KL_DATA;
  const state = {
    // アプリを開いた時刻。ギフト通知の「その場にいたか」の判定に使う
    sessionStartMs: Date.now(),
    me: null,
    coins: 0,
    popularity: 0,
    bonusClaimed: false,
    starterDays: 0,
    starterEligible: false,
    rooms: [],
    tab: 'lobby',
    subtab: 'talk',
    users: new Map(), // id -> 公開プロフィール（DM・ギフトの宛先解決用）
    dmPeer: null,
    dmGroup: null,
    giftTarget: null,
    roomId: null,        // 待機室を開いているルーム
    roomDetail: null,    // 待機室の表示データ
    roomPoll: null,      // 待機室ポーリングのタイマ
    gameId: null,        // 対戦画面を開いているゲーム
    gameView: null,      // 対戦画面の表示データ
    gamePoll: null,      // 対戦画面ポーリングのタイマ
    signaledVersion: -1, // 合図（advance）を送った phaseVersion
    endShownGameId: null, // ゲーム終了パネルを表示済みの gameId
    cutinShownGameId: null, // 逆転成功カットインを表示済みの gameId
    resultGiftTarget: null, // 結果ポップアップで選択中のギフト宛先
    resultGiftGameId: null, // ↑の選択が属する gameId
    roomTitle: null,     // 対戦画面の見出しに使うルーム名
    rulesAgreed: false,  // チュートリアル同意済みか（サーバー側が正）
    tutorialIndex: 0,    // チュートリアルの表示中スライド（0始まり）
    tutorialMode: 'view', // 'consent'（強制フロー）／'view'（再表示）
    penaltyUntilMs: null, // ペナルティ制限の終了時刻（ms）。制限中のみ未来
    pendingEntry: null,  // 同意後に実行する入室処理
  };
  const PRIVATE_ROOM_COST = 100;

  const $ = (id) => document.getElementById(id);
  const fmt = (n) => n.toLocaleString('ja-JP');
  const IC = {
    lock: '<svg class="svg-ic" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8 10.5V7.6a4 4 0 0 1 8 0v2.9"/></svg>',
    people: '<svg class="svg-ic" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8.5" r="3.4"/><path d="M3.2 19.8c.7-3.2 3-4.9 5.8-4.9s5.1 1.7 5.8 4.9"/><circle cx="17.2" cy="9.8" r="2.7"/><path d="M15.6 15.1c2.4.2 4.4 1.8 5 4.7"/></svg>',
    tag: '<svg class="svg-ic" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.6 13.4 11 3.8a2 2 0 0 0-1.4-.6H4.2A1.2 1.2 0 0 0 3 4.4v5.4c0 .5.2 1 .6 1.4l9.6 9.6a2 2 0 0 0 2.8 0l4.6-4.6a2 2 0 0 0 0-2.8z"/><circle cx="7.6" cy="7.6" r="1.4" fill="currentColor" stroke="none"/></svg>',
    dice: '<svg class="svg-ic" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.3" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4.5"/><circle cx="9.2" cy="9.2" r="1.6" fill="currentColor" stroke="none"/><circle cx="14.8" cy="9.2" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="9.2" cy="14.8" r="1.6" fill="currentColor" stroke="none"/><circle cx="14.8" cy="14.8" r="1.6" fill="currentColor" stroke="none"/></svg>',
    wakaba: '<svg class="svg-ic" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M12 21.2C7.2 17.3 4.7 12.7 4.7 6.4c4.3.5 7.6 2.9 7.3 14.8z" fill="#35b558"/><path d="M12 21.2c4.8-3.9 7.3-8.5 7.3-14.8-4.3.5-7.6 2.9-7.3 14.8z" fill="#ffd83d"/></svg>',
    coin: '<svg class="svg-ic" viewBox="0 0 24 24" width="10" height="10" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="#ffc93c" stroke="#dfa40f" stroke-width="2"/><circle cx="12" cy="12" r="4.2" fill="#dfa40f"/></svg>',
    trophy: '<svg class="svg-ic" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 4h9v5.2a4.5 4.5 0 0 1-9 0V4z"/><path d="M7.5 5.6H4.6c0 2.7 1.1 4.1 3.4 4.5"/><path d="M16.5 5.6h2.9c0 2.7-1.1 4.1-3.4 4.5"/><path d="M12 13.7v3.6"/><path d="M8.6 20.4h6.8"/></svg>',
  };

  let toastTimer = null;
  let toastFadeTimer = null;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    clearTimeout(toastTimer);
    clearTimeout(toastFadeTimer);
    t.classList.remove('hidden');
    t.classList.add('toast-out');
    void t.offsetWidth; // フェードインを効かせるためのリフロー
    t.classList.remove('toast-out');
    toastTimer = setTimeout(() => {
      t.classList.add('toast-out');
      toastFadeTimer = setTimeout(() => {
        t.classList.add('hidden');
        t.classList.remove('toast-out');
      }, 400);
    }, 2600);
  }
  function toastError(err) {
    // RPC エラーは "CODE: 本文" 形式で届くため、表示では内部コードを落とす
    const msg = (err?.message ?? 'エラーが発生しました').replace(/^[A-Z][A-Z0-9_]*:\s*/, '');
    toast(msg);
    // サーバー側ガードに弾かれたら、年齢確認のセットアップを出し直す
    // （閉じられても操作のたびに戻ってくる＝鉄壁化のクライアント側）
    if (err?.code === 'BIRTHDATE_REQUIRED') state.openNameSetup?.();
    recoverSessionIfNeeded(err);
  }

  // セッションがアプリ使用中に切れた場合の自己復旧。起動時の
  // デッドセッション掃除は起動直後しか効かず、使用中に失効すると
  // 「Permission denied」や無反応が静かに続くため（2026-11-26 実機：
  // iPad で DM が開けずギフトボタンも反応しなくなった）。権限系の
  // エラーを見たら一度だけ更新を試し、ダメならログインへ戻す
  let sessionRecovering = false;
  async function recoverSessionIfNeeded(err) {
    const msg = err?.message ?? '';
    if (!/permission denied|jwt|401/i.test(msg)) return;
    if (sessionRecovering || DATA.mode !== 'supabase') return;
    sessionRecovering = true;
    const ok = await DATA.refreshSession().catch(() => false);
    if (ok) {
      toast('接続を復旧しました。もう一度お試しください');
      setTimeout(() => { sessionRecovering = false; }, 30000);
    } else {
      try { await DATA.signOut(); } catch { /* 掃除済み扱いで進む */ }
      location.reload();
    }
  }
  function rememberUsers(list) {
    for (const u of list ?? []) if (u?.id) state.users.set(u.id, u);
  }
  // アイコン描画：プリセット（iconKey）があれば同梱画像、無ければ
  // 従来の絵文字＋背景色にフォールバックする。
  // オンラインバッジ（緑ドット）は付けないのが原則（2026-11-25 おぎ）：
  // ルームに居る時点でオンラインは自明なため、待機室・対戦画面・
  // 一覧類には付けず、opts.online を渡した場所（ロビーの
  // 「オンラインの友達」枠と DM 画面）だけに出す。
  function fillAvatar(el, u, opts = {}) {
    el.innerHTML = '';
    const src = window.KL_ICON_SRC ? window.KL_ICON_SRC(u?.iconKey) : null;
    if (src) {
      el.style.background = '';
      const img = document.createElement('img');
      img.className = 'avatar-img';
      img.src = src;
      img.alt = '';
      el.appendChild(img);
    } else {
      el.style.background = u?.iconBg ?? '';
      el.textContent = u?.icon ?? '';
    }
    if (opts.online && u?.online) {
      const d = document.createElement('span');
      d.className = 'dot dot-on';
      el.appendChild(d);
    }
    return el;
  }
  function avatarSpan(u, size = 'avatar-md', opts = {}) {
    const s = document.createElement('span');
    s.className = `avatar ${size}`;
    return fillAvatar(s, u, opts);
  }
  // グループのアバター：メンバーの顔を最大4つ、2×2に敷く
  function groupAvatarEl(g, size = 'avatar-md') {
    const s = document.createElement('span');
    s.className = `avatar ${size} group-avatar`;
    const members = (g.members ?? []).slice(0, 4);
    for (const m of members) {
      const cell = document.createElement('span');
      cell.className = 'ga-cell';
      const src = window.KL_ICON_SRC ? window.KL_ICON_SRC(m.iconKey) : null;
      if (src) {
        const img = document.createElement('img');
        img.src = src;
        img.alt = '';
        cell.appendChild(img);
      } else {
        cell.classList.add('emoji-cell');
        cell.style.background = m.iconBg ?? '';
        cell.textContent = m.icon ?? '';
      }
      s.appendChild(cell);
    }
    return s;
  }

  // プレイヤー番号バッジ（2026-11-24 おぎ）：ルーム内での参加順番号を
  // 名前の前に出す小さい四角バッジ。番号はデータ層が参加順で一意に
  // 決める（待機室＝現在の参加順／対戦中＝セット開始時の順で固定）
  function noBadge(no) {
    if (no == null) return null;
    const s = document.createElement('span');
    s.className = 'no-badge';
    s.textContent = no;
    return s;
  }
  /** テキスト文中に名前を出すときの「[番号]名前」表記 */
  function nameWithNo(p) {
    if (!p) return 'プレイヤー';
    return p.no != null ? `[${p.no}]${p.name}` : p.name;
  }

  // 左右の席列の1枠（待機室・対戦画面で共用。本家の画面配置を Lite の
  // デザインで再現：人が来たら枠が埋まっていく・2026-11-25 おぎ）
  function slotEl({ no, user = null, empty = false, ready = false, isHost = false, kick = null, onTap = null, inResult = false }) {
    const el = document.createElement('div');
    el.className = `slot${empty ? ' empty' : ''}${ready ? ' ready' : ''}${inResult ? ' in-result' : ''}`;
    if (user) el.dataset.userId = user.id;
    const face = document.createElement('div');
    face.className = 'slot-face';
    if (empty) {
      const w = document.createElement('img');
      w.className = 'slot-wolf';
      w.src = 'img/wolf-mark.webp';
      w.alt = '';
      face.appendChild(w);
    } else {
      face.appendChild(avatarSpan(user, 'avatar-md'));
    }
    const nb = noBadge(no);
    if (nb) {
      nb.classList.add('slot-no');
      face.appendChild(nb);
    }
    if (isHost) {
      const hb = document.createElement('span');
      hb.className = 'slot-host-badge';
      hb.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11.5 12 4l8 7.5"/><path d="M6.5 10v9h11v-9"/></svg>';
      face.appendChild(hb);
    }
    if (ready) {
      const rb = document.createElement('span');
      rb.className = 'slot-ready-badge';
      rb.textContent = '✓';
      face.appendChild(rb);
    }
    if (inResult) {
      // 結果確認中（終了直後20秒）：グレーアウト＋アイコンに帯（2026-11-25 おぎ）
      const band = document.createElement('span');
      band.className = 'slot-result-band';
      band.textContent = '操作中…';
      face.appendChild(band);
    }
    if (kick) {
      const kb = document.createElement('button');
      kb.type = 'button';
      kb.className = 'kick-btn slot-kick';
      kb.textContent = '×';
      kb.dataset.kickId = kick.id;
      kb.setAttribute('aria-label', `${kick.name}をキック`);
      kb.addEventListener('click', (ev) => {
        ev.stopPropagation();
        kickMember(kick.id, kick.name);
      });
      face.appendChild(kb);
    }
    const name = document.createElement('span');
    name.className = 'slot-name';
    name.textContent = empty ? '空席' : user.name;
    el.append(face, name);
    if (!empty && onTap) {
      el.classList.add('tappable');
      el.addEventListener('click', onTap);
    }
    return el;
  }

  // ---------- モーダル（履歴スタック式：閉じる＝1つ前に戻る） ----------
  let modalStack = [];
  function showTopModal() {
    const top = modalStack[modalStack.length - 1];
    $('modal-backdrop').classList.toggle('hidden', !top);
    for (const m of document.querySelectorAll('.modal')) m.classList.add('hidden');
    if (top) $(top).classList.remove('hidden');
  }
  function openModal(id) {
    const at = modalStack.indexOf(id);
    if (at >= 0) modalStack = modalStack.slice(0, at + 1);
    else modalStack.push(id);
    showTopModal();
  }
  // 1つ前のポップアップに戻る（無ければ全部閉じる）
  function backModal() {
    modalStack.pop();
    showTopModal();
  }
  // 全部閉じる（送信完了・画面遷移など、戻る必要がない場面用）
  function closeModal() {
    modalStack = [];
    showTopModal();
  }

  // ---------- プロフィール ----------
  function renderProfile() {
    const me = state.me;
    if (!me) return;
    fillAvatar($('my-avatar'), me);
    $('my-name').textContent = me.name;
    // 長い名前は名前行に収まるよう一段小さくする（改行させない）
    $('my-name').classList.toggle('long', [...(me.name ?? '')].length >= 7);
    $('my-id').textContent = me.publicId;
    const bioEl = $('my-bio');
    if (me.bio) {
      bioEl.textContent = me.bio;
      bioEl.classList.remove('empty');
    } else {
      // 未設定のときは「タップで編集できる」ことが分かる案内を出す（2026-11-25 おぎ）
      bioEl.textContent = '自己紹介（タップで編集）';
      bioEl.classList.add('empty');
    }
    $('avatar-modal-name').textContent = me.name;
    fillAvatar($('avatar-modal-preview'), me);
    renderGiftStrip();
  }

  // もらったギフト帯：単品価格が高い順に1行、入りきらない分は
  // 横スクロールで見られる（詳細画面へは飛ばさない。2026-11-25 おぎ）
  async function renderGiftStrip() {
    const el = $('gift-strip');
    if (!el) return;
    try {
      fillGiftStrip(el, await DATA.myGiftSummary());
    } catch { /* 取得失敗時は帯を空のままにする */ }
  }

  // ギフト帯の中身を描く（自分のロビー帯と他人のプロフで共用）
  function fillGiftStrip(el, items) {
    if (!items.length) {
      el.innerHTML = '<span class="gift-strip-empty">🎁 まだギフトがありません</span>';
      return;
    }
    el.innerHTML = items
      .map((g) => (g.giftKey === 'diamond'
        ? `<span class="gift-strip-item"><span class="gift-icon-lot" data-gift-art="diamond"></span><span class="gift-count">×${g.count}</span></span>`
        : g.giftKey === 'dragon'
          ? `<span class="gift-strip-item"><img class="gift-icon-fx" src="gifts/gift-dragon-fx.webp" alt="${g.name}" /><span class="gift-count">×${g.count}</span></span>`
          : `<span class="gift-strip-item"><img class="gift-icon-img" src="gifts/gift-${g.giftKey}.webp" alt="${g.name}" data-emoji="${g.icon}" /><span class="gift-count">×${g.count}</span></span>`))
      .join('');
    // 専用アートが無いギフトは絵文字表示にフォールバックする
    el.querySelectorAll('.gift-icon-img').forEach((img) => {
      img.addEventListener('error', () => {
        const s = document.createElement('span');
        s.className = 'gift-icon-emoji';
        s.textContent = img.dataset.emoji ?? '🎁';
        img.replaceWith(s);
      });
    });
    mountDiamondArt(el);
  }

  // ---------- フレンドメニュー／他人のプロフィール ----------
  // アイコンを押していきなりルームに入ってしまう事故防止に、まず
  // 「プロフを見る／ルームに参加」の2択を出す（2026-11-25 おぎ）
  function openFriendMenu(u) {
    state.menuUser = u;
    fillAvatar($('fm-avatar'), u);
    $('fm-name').textContent = u.name;
    const room = u.roomTitle
      ? state.rooms.find((r) => r.title === u.roomTitle)
      : null;
    state.menuRoom = room ?? null;
    $('fm-status').textContent = room
      ? `ルーム：『${u.roomTitle}』にいます`
      : (u.online ? 'オンライン中です' : 'オフラインです');
    $('fm-join').disabled = !room;
    openModal('modal-friend-menu');
  }

  async function openUserProfile(u) {
    state.profileUser = u;
    fillAvatar($('up-avatar'), u);
    $('up-name').textContent = u.name;
    $('up-id').textContent = u.publicId;
    $('up-bio').textContent = u.bio || '（自己紹介はまだありません）';
    $('up-popularity').textContent = fmt(u.popularity ?? 0);
    $('up-wins').textContent = '…';
    fillGiftStrip($('up-gift-strip'), []);
    openModal('modal-user-profile');
    refreshUserProfileData(u);
  }
  // プロフの詳細（人気度・ギフト等）を最新化する。開き直さず中身だけ差し替える
  async function refreshUserProfileData(u) {
    try {
      const p = await DATA.userProfile(u.id);
      if (state.profileUser !== u) return;
      $('up-bio').textContent = p.bio || '（自己紹介はまだありません）';
      $('up-popularity').textContent = fmt(p.popularity);
      $('up-wins').textContent = fmt(p.wordwolfWins);
      // 数字が長いほどフォントを段階的に小さくする（ギフト貰いおばけ対策）
      document.querySelectorAll('#modal-user-profile .up-stat-value').forEach((el) => {
        const len = el.textContent.replace(/,/g, '').length;
        el.style.fontSize = len <= 6 ? '' : len <= 8 ? '16.5px' : len <= 10 ? '14.5px' : '13px';
      });
      fillGiftStrip($('up-gift-strip'), p.gifts);
    } catch { /* 一覧で持っている情報だけで表示する */ }
  }

  // ---------- アイコン選択 ----------
  // 自分のアイコンをタップすると開く。無料15種は選択可。勝利数解放・
  // コイン購入のティアは将来 DB カタログへ行が増えたら自動で選択肢に
  // 出る（未所有はロック表示）。当面は「今後追加」の案内だけ出す。
  async function openIconModal() {
    try {
      renderIconGrid(await DATA.listIcons());
    } catch (e) { toastError(e); return; }
    openModal('modal-avatar');
  }
  function renderIconGrid(catalog) {
    fillAvatar($('avatar-modal-preview'), state.me);
    const grid = $('icon-grid');
    grid.innerHTML = '';
    for (const c of catalog) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `icon-choice${c.selected ? ' selected' : ''}`;
      b.dataset.iconKey = c.key;
      const src = window.KL_ICON_SRC ? window.KL_ICON_SRC(c.key) : null;
      // 中身は絶対配置のインナーに閉じ込め、セル寸法（正方形）に影響させない
      const inner = document.createElement('span');
      inner.className = 'icon-choice-inner';
      b.appendChild(inner);
      if (src) {
        const img = document.createElement('img');
        img.className = 'avatar-img';
        img.src = src;
        img.alt = '';
        inner.appendChild(img);
      }
      if (c.selected) {
        const check = document.createElement('span');
        check.className = 'icon-choice-check';
        check.textContent = '✓';
        b.appendChild(check);
      }
      if (!c.owned) {
        b.classList.add('locked');
        const lock = document.createElement('span');
        lock.className = 'icon-choice-lock';
        lock.innerHTML = c.tier === 'coin'
          ? `${IC.coin}${fmt(c.priceCoins ?? 0)}コイン`
          : `${IC.trophy}${c.winThreshold ?? 0}勝で解放`;
        inner.appendChild(lock);
        b.addEventListener('click', () => {
          toast(c.tier === 'coin'
            ? `このアイコンは${fmt(c.priceCoins ?? 0)}コインで購入できます`
            : `${c.winThreshold ?? 0}勝で解放されます`);
        });
      } else {
        b.addEventListener('click', () => selectIcon(c.key));
      }
      grid.appendChild(b);
    }
  }
  async function selectIcon(key) {
    try {
      const r = await DATA.setIcon(key);
      state.me.iconKey = r.iconKey;
      rememberUsers([state.me]);
      renderProfile();
      renderIconGrid(await DATA.listIcons());
      toast('アイコンを変更しました');
    } catch (e) { toastError(e); }
  }
  function renderCoins() {
    $('coin-count').textContent = fmt(state.coins);
    $('charge-balance').textContent = fmt(state.coins);
  }
  function renderPopularity() {
    $('popularity-count').textContent = fmt(state.popularity);
  }
  function renderBonus() {
    $('bonus-banner').classList.toggle('claimed', state.bonusClaimed);
    $('bonus-state').textContent = state.bonusClaimed ? '獲得済み！' : '受け取る';
  }
  // スタートダッシュ（新規特典・7日で合計500）のスタンプカード
  const STARTER_AMOUNTS_UI = [50, 50, 50, 50, 100, 100, 100];
  function renderStarter() {
    const card = $('starter-card');
    const show = state.starterEligible && state.starterDays < 7;
    card.classList.toggle('hidden', !show);
    if (!show) return;
    $('starter-progress').textContent = `${state.starterDays}/7日`;
    const box = $('starter-stamps');
    box.innerHTML = '';
    STARTER_AMOUNTS_UI.forEach((amt, i) => {
      const s = document.createElement('span');
      s.className = `stamp${i < state.starterDays ? ' got' : ''}${i === state.starterDays ? ' next' : ''}`;
      s.textContent = i < state.starterDays ? '✓' : String(amt);
      box.appendChild(s);
    });
  }
  function renderPenalty() {
    const b = $('penalty-banner');
    if (state.penaltyUntilMs && state.penaltyUntilMs > Date.now()) {
      const d = new Date(state.penaltyUntilMs);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      b.textContent = `⏰ ペナルティ期間中のため、${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm} までルームに参加・作成できません`;
      b.classList.remove('hidden');
    } else {
      b.classList.add('hidden');
    }
  }
  async function refreshPenalty() {
    try {
      const me = await DATA.getMe();
      state.penaltyUntilMs = me.penaltyUntilMs ?? null;
      renderPenalty();
    } catch { /* 表示更新のみの処理なので失敗は無視 */ }
  }

  // ---------- オンラインの友達（ロビー帯） ----------
  async function renderOnlineFriends() {
    const friends = await DATA.listOnlineFriends();
    rememberUsers(friends);
    const wrap = $('online-friends');
    wrap.innerHTML = '';
    if (!friends.length) {
      // 誰もいないときは空白にせず一言だけ出す（2026-11-27 おぎ）
      const s = document.createElement('span');
      s.className = 'friends-strip-empty';
      s.textContent = 'オンラインの友達はいません';
      wrap.appendChild(s);
    }
    for (const f of friends) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'friend-item';
      const av = avatarSpan(f, 'avatar-sm', { online: true });
      const name = document.createElement('span');
      name.className = 'friend-name';
      name.textContent = f.name;
      b.append(av, name);
      b.addEventListener('click', () => openFriendMenu(f));
      wrap.appendChild(b);
    }
  }

  // ---------- ルーム一覧 ----------
  function roomCard(room) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'room-card';
    b.dataset.roomId = room.id;
    // 公開はデフォルトなのでタグ自体を廃止。非公開だけ鍵アイコンを
    // タイトル行の右端に小さく置く（2026-11-25 おぎ：公開タグの形が崩れる問題）
    const lock = room.isPrivate ? `<span class="room-lock">${IC.lock}</span>` : '';
    const beginner = room.beginner ? `<span class="tag tag-beginner">${IC.wakaba} 初心者歓迎</span>` : '';
    // 対戦中はタグ行ではなくアバター下端の LIVE バッジで出す（おぎ：3つ並ぶと横幅が足りない）
    const liveBadge = room.status === 'playing' ? '<span class="live-badge"><span class="pulse-dot"></span>対戦中</span>' : '';
    const genre = `<span class="tag tag-genre">${room.genre ? `${IC.tag} ${room.genre}` : `${IC.dice} おまかせ`}</span>`;
    const hostSrc = window.KL_ICON_SRC ? window.KL_ICON_SRC(room.hostIconKey) : null;
    const hostAvatar = hostSrc
      ? `<span class="avatar avatar-md"><img class="avatar-img" src="${hostSrc}" alt="" /></span>`
      : `<span class="avatar avatar-md" style="background:${room.hostBg}">${room.hostIcon}</span>`;
    // メタ情報は2行固定：1行目＝人数＋ジャンル、2行目＝初心者歓迎＋逆転回答なし。
    // どちらの行も途中で改行させない（2026-11-25 おぎ）
    // 逆転回答は「あり」が標準なので、例外の「なし」の部屋だけカードにもラベルを出す（おぎ）
    const revOff = room.reversalEnabled === false ? '<span class="tag tag-rev-off">逆転回答なし</span>' : '';
    const metaRow2 = (beginner || revOff)
      ? `<span class="meta-row">${beginner}${revOff}</span>`
      : '';
    b.innerHTML =
      `<span class="room-avatar-wrap">${hostAvatar}${liveBadge}</span>` +
      `<span class="room-main"><span class="room-title-row"><span class="room-title"></span>${lock}</span>` +
      `<span class="room-meta"><span class="meta-row"><span class="room-players">${IC.people} ${room.players}/${room.capacity}人</span>${genre}</span>${metaRow2}</span></span>`;
    b.querySelector('.room-title').textContent = room.title;
    b.addEventListener('click', () => requestJoin(room));
    return b;
  }
  function renderRooms() {
    const list = $('room-list');
    list.innerHTML = '';
    // 新しく現れたルームだけふわっとスライドインさせる（初回表示は対象外）
    const first = !state.knownRoomIds;
    const known = state.knownRoomIds ?? new Set();
    const next = new Set();
    for (const r of state.rooms) {
      const card = roomCard(r);
      if (!first && !known.has(r.id)) card.classList.add('enter');
      next.add(r.id);
      list.appendChild(card);
    }
    state.knownRoomIds = next;
    renderTicker();
  }

  // ---------- ティッカー（お知らせ帯） ----------
  // 固定のお知らせ＋運営のお知らせ（kl_announcements）だけを回す。
  // プレイヤーの行動（ギフト・ルーム作成など）のライブ表示は
  // 2026-11-26 におぎ判断で廃止（実機で表示の乱れが直らなかったため、
  // 固定＋運営に寄せて無難にする）。0057 の Broadcast 送信側と
  // アダプタの subscribeTicker は未使用のまま残置
  const TICKER_BASE = [
    '📣 ことば人狼へようこそ！マナーを守って楽しく遊ぼう',
    '🎁 試合のあとは、活躍した人にギフトを贈ってみよう',
    '🔰 はじめての人は「初心者歓迎」のルームがおすすめ',
  ];
  let tickerAnnouncements = [];
  const tickerItems = () => [...TICKER_BASE, ...tickerAnnouncements];
  // 横流れ（JS駆動の連続スクロール）。中身は固定＋運営のみで
  // 差し込みが一切ないため、実ブラウザ再現で健全性を確認済みの
  // この方式がそのまま使える（2026-11-26 おぎが横流れを選択）。
  // 項目は左端を抜けたら最後尾へ回してループし続ける
  const TICKER_SPEED = 45; // px/秒
  const tickerScroll = { offset: 0, lastTs: 0, running: false };
  function tickerItemEl(text) {
    const s = document.createElement('span');
    s.className = 'ticker-item';
    s.textContent = text;
    s.dataset.loop = '1';
    return s;
  }
  function renderTicker() {
    const track = $('ticker-track');
    if (!track) return;
    // 項目の並びが変わった時だけ組み直す（運営お知らせの到着時など）
    const items = tickerItems();
    const sig = items.join('\n');
    if (track.dataset.sig !== sig) {
      track.dataset.sig = sig;
      track.innerHTML = '';
      tickerScroll.offset = 0;
      for (const t of items) track.appendChild(tickerItemEl(t));
    }
    startTickerScroll();
  }
  function startTickerScroll() {
    if (tickerScroll.running) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    tickerScroll.running = true;
    const step = (ts) => {
      if (!tickerScroll.running) return;
      requestAnimationFrame(step);
      const track = $('ticker-track');
      if (!track) return;
      // 非表示の間は進めない（幅0＝ロビーを見ていない）
      if (!track.getBoundingClientRect().width) { tickerScroll.lastTs = ts; return; }
      if (!tickerScroll.lastTs) tickerScroll.lastTs = ts;
      const dt = Math.min(0.1, (ts - tickerScroll.lastTs) / 1000);
      tickerScroll.lastTs = ts;
      tickerScroll.offset += TICKER_SPEED * dt;
      let first = track.firstElementChild;
      while (first && first.offsetWidth > 0 && tickerScroll.offset >= first.offsetWidth) {
        tickerScroll.offset -= first.offsetWidth;
        track.appendChild(first);
        first = track.firstElementChild;
      }
      track.style.transform = `translateX(${-tickerScroll.offset}px)`;
    };
    requestAnimationFrame(step);
  }

  // ---------- Web Push（0059） ----------
  // 対象は DM とルーム招待のみ＋運営告知＋呼び戻し（2026-11-26 おぎ）。
  // ロック画面に本文・名前は出さない（文言はサーバー側で固定）。
  // 設定は歯車の中に全体＋カテゴリ別のON/OFF。実DBモード専用
  const VAPID_PUBLIC = 'BMEGE6tYZMGP4cAb_XWHMqS3WanzIdG8Y9mRturssgggrFyeqEeRILjb_VVKIneJhhAGEnCcNqNIOrKkAY2-jj8';
  const PUSH_CATS = ['dm', 'invite', 'announce'];
  function pushSupported() {
    return DATA.mode !== 'sim'
      && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }
  function urlB64ToUint8(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
  }
  // ログアウト世代：進行中の購読保存がログアウト後に前のアカウントへ
  // 再接続しないよう、teardown で世代を進めて保存直前に照合する（G18）
  let pushGeneration = 0;
  async function ensurePushSubscription() {
    if (!pushSupported()) return false;
    const gen = pushGeneration;
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return false;
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlB64ToUint8(VAPID_PUBLIC),
      });
    }
    const j = sub.toJSON();
    if (gen !== pushGeneration) return false;
    if (j.endpoint && j.keys?.p256dh && j.keys?.auth) {
      await DATA.savePushSubscription({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth });
    }
    return true;
  }
  // ログアウト時の後片付け（2026-11-29 おぎ実機報告）：購読を解除して
  // 「ログアウトしたアカウント宛の通知がこの端末に届く」を止め、
  // オンライン表示も即座に消す。やらないと、同じ端末で別アカウントに
  // 入り直しても前のアカウント宛の通知が届き、タップすると今の
  // セッションの空のトーク画面が開いてしまう
  async function teardownPushAndPresence() {
    pushGeneration++;
    try {
      if (pushSupported()) {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          try { await DATA.removePushSubscription(sub.endpoint); } catch {}
          try { await sub.unsubscribe(); } catch {}
        }
      }
    } catch {}
    try { await DATA.clearSeen(); } catch {}
  }
  // ログイン時の購読の付け替え：端末に残っている購読を、今ログイン
  // しているユーザーのものとして保存し直す（endpoint 一意の upsert で
  // 前のユーザーから付け替わる）。通知が ON 設定の人だけが対象で、
  // 許可ダイアログは出さない（既に許可済みのときだけ静かに同期する）
  async function syncPushSubscription() {
    if (!pushSupported()) return;
    if (Notification.permission !== 'granted') return;
    let prefs = null;
    try { prefs = await DATA.getPushPrefs(); } catch { return; }
    if (!prefs?.master) return;
    // 許可済み（上のガード）なら ensurePushSubscription はダイアログを
    // 出さずに購読を作り直せる。ログアウトで購読ごと解除された後の
    // 再ログインでも、通知が自動で戻るようにするため、既存購読の
    // 保存し直しだけでなく再作成までここでやる
    try { await ensurePushSubscription(); } catch {}
  }
  // カテゴリの選択は保持しておき、大元のプッシュ通知を切ると
  // 表示だけ一斉に外れて無効化、入れ直すと元の選択に戻る
  // （2026-11-26 おぎ）。サーバー側も master=false で全停止する
  let pushCatState = { dm: true, invite: true, announce: true };
  // アイコンバッジはプッシュとは独立（2026-11-26 おぎ）：
  // プッシュOFFでもバッジだけ欲しい人がいるため、別トグルで持つ
  let pushBadgeOn = true;
  function renderPushChecks(master) {
    $('push-master').checked = !!master;
    for (const c of PUSH_CATS) {
      const box = $(`push-${c}`);
      box.checked = master ? !!pushCatState[c] : false;
      box.disabled = !master;
      box.closest('li').style.opacity = master ? '' : '0.45';
    }
  }
  async function loadPushSettings() {
    const supported = pushSupported();
    $('row-push').classList.toggle('hidden', !supported);
    if (!supported) return;
    try {
      const p = await DATA.getPushPrefs();
      pushCatState = {
        dm: !!p.dm, invite: !!p.invite,
        announce: !!p.announce,
      };
      pushBadgeOn = p.badge !== false;
      $('push-badge').checked = pushBadgeOn;
      renderPushChecks(!!p.master);
      paintNavBadges();
    } catch { /* 読めない時は既定表示のまま */ }
  }
  async function onPushToggle() {
    const master = $('push-master').checked;
    for (const c of PUSH_CATS) {
      if (!$('push-' + c).disabled) pushCatState[c] = $(`push-${c}`).checked;
    }
    renderPushChecks(master);
    const prefs = { master, ...pushCatState };
    try {
      await DATA.savePushPrefs(prefs);
      if (prefs.master && (prefs.dm || prefs.invite || prefs.announce)) {
        const okSub = await ensurePushSubscription();
        if (!okSub) {
          // 端末側でブロックされている場合は再表示できないので、
          // 端末設定での許可を案内する（2026-11-26 おぎのフロー）
          toast(Notification.permission === 'denied'
            ? '通知がブロックされています。端末のアプリ設定で通知を許可してから、もう一度ONにしてください'
            : '通知が許可されませんでした。ブラウザの設定を確認してください');
          renderPushChecks(false);
          await DATA.savePushPrefs({ ...prefs, master: false });
        }
      }
    } catch (e) { toastError(e); }
  }
  // 通知確認の「聞いた」フラグはアカウント単位で持つ（2026-12-28
  // おぎ実機：端末単位だと同じ端末で新規アカウントを作っても確認が
  // 出ず、そのアカウントの通知設定が未保存のままpushが届かなかった）。
  // 旧・端末単位キー（kl_push_asked 等、サフィックスなし）は読まない。
  // 既存ユーザーはサーバーに設定が保存済みなら hasPushPrefs で止まり、
  // 未保存の人だけが次のログイン／セットアップで聞き直される
  function pushAskedKey(name) {
    const uid = state.me?.id;
    return uid ? `${name}:${uid}` : name;
  }
  function pushAlreadyAsked(name) {
    try { return !!localStorage.getItem(pushAskedKey(name)); } catch { return true; }
  }
  function markPushAsked(name) {
    try { localStorage.setItem(pushAskedKey(name), '1'); } catch {}
  }
  // サーバーに通知設定が保存済み＝このアカウントは判断済み。
  // 読めない時は聞かない（誤って二重に聞くより安全側）
  async function pushPrefsSaved() {
    try { return await DATA.hasPushPrefs(); } catch { return true; }
  }
  // 初めてDMを送れたタイミングで1回だけ、文脈に沿って許可を聞く。
  // アカウント単位フラグ＋設定保存済みチェックで、別アカウントでは
  // 改めて聞く／判断済みアカウントでは聞かない
  async function maybeAskPush() {
    if (!pushSupported()) return;
    if (Notification.permission !== 'default') return;
    if (pushAlreadyAsked('kl_push_asked')) return;
    if (await pushPrefsSaved()) return;
    markPushAsked('kl_push_asked');
    openConfirm('メッセージが届いたら通知しますか？', '通知を受け取る', async () => {
      try {
        await DATA.savePushPrefs({ master: true, dm: true, invite: true, announce: true });
        await ensurePushSubscription();
      } catch (e) { toastError(e); }
    }, async () => {
      // 断ったらゲーム内もALL OFFに揃える（2026-11-26 おぎ）
      try { await DATA.savePushPrefs({ master: false, dm: true, invite: true, announce: true }); } catch {}
    });
  }
  // 通知オンボーディング本体（セットアップ完了直後／ログイン時保険で
  // 共通）：端末側で許可済み→確認なしで自動ALL ON＋購読、拒否済み→
  // ゲーム内ALL OFF保存、未決定→確認ポップアップ。設定が保存済みの
  // アカウントでは何もしない。フラグはアカウント単位で経路ごとに持つ
  // （セットアップで聞き逃してもログイン時保険が拾えるように）
  let pushAskInFlight = false;
  async function askPushOnboarding(flagName, delayMs) {
    if (!pushSupported()) return;
    if (pushAskInFlight) return;
    if (pushAlreadyAsked(flagName)) return;
    pushAskInFlight = true;
    try {
      if (await pushPrefsSaved()) return;
      markPushAsked(flagName);
      markPushAsked('kl_push_asked');
      if (Notification.permission === 'granted') {
        pushCatState = { dm: true, invite: true, announce: true };
        try { await DATA.savePushPrefs({ master: true, ...pushCatState }); } catch {}
        await ensurePushSubscription();
        return;
      }
      if (Notification.permission === 'denied') {
        try { await DATA.savePushPrefs({ master: false, dm: true, invite: true, announce: true }); } catch {}
        return;
      }
      setTimeout(() => {
        openConfirm('メッセージや招待が届いたら、通知でお知らせしますか？', 'ONにする', async () => {
          const ok = await ensurePushSubscription();
          if (ok) {
            pushCatState = { dm: true, invite: true, announce: true };
            try { await DATA.savePushPrefs({ master: true, ...pushCatState }); } catch (e) { toastError(e); }
            toast('通知をONにしました');
          } else {
            try { await DATA.savePushPrefs({ master: false, dm: true, invite: true, announce: true }); } catch {}
            toast('通知はOFFにしました（設定からいつでも変えられます）');
          }
        }, async () => {
          try { await DATA.savePushPrefs({ master: false, dm: true, invite: true, announce: true }); } catch {}
        });
      }, delayMs);
    } finally {
      pushAskInFlight = false;
    }
  }
  // 初回セットアップ（名前＋年齢確認）完了直後の通知オンボーディング
  // （2026-11-26 おぎ）。チュートリアル未同意時は afterTutorial へ
  // 繰り延べる既存導線のまま
  function maybeAskPushAtSetup() {
    return askPushOnboarding('kl_push_setup_asked', 600);
  }
  // セットアップ時の確認が届かなかった人への保険：通知設定がサーバーに
  // 未保存なら、次のログイン時に聞き直す（アプリ内ブラウザで登録すると
  // 通知の仕組み自体が無く、確認が出ないまま終わるため。2026-11-27
  // おぎ・友人の実例。2026-12-28にアカウント単位へ修正し、同じ端末で
  // 別アカウントに入った場合もここで拾う）
  function maybeAskPushRetry() {
    return askPushOnboarding('kl_push_retry_asked', 1200);
  }
  // 通知タップからの遷移（SW の postMessage と、コールドスタート時の # ハッシュ）
  async function routePushTarget(rawUrl) {
    const m = /#dm\/([^\s]+)/.exec(rawUrl || '');
    if (!m) return;
    const id = decodeURIComponent(m[1]);
    switchTab('friends');
    switchSubtab('talk');
    await renderTalkList();
    // 自分宛の遷移（別アカウント宛の通知を今のセッションで開いた等）は
    // 空のトーク画面になるだけなので、トーク一覧に留まる
    if (id === state.me?.id) return;
    const user = state.users.get(id);
    if (user) openDm(user);
  }
  let lastTouchSeen = 0;
  function touchSeenThrottled() {
    if (DATA.mode === 'sim') return;
    const now = Date.now();
    // オンライン判定の窓は5分。開きっぱなしの人ほど記録が止まって
    // 「いない」扱いになる逆転を防ぐため、間引きは2分までに抑える
    // （2026-11-27 おぎ：来た人がパッと出るのが大事、残るのは許容）
    if (now - lastTouchSeen < 2 * 60 * 1000) return;
    lastTouchSeen = now;
    DATA.touchSeen().catch(() => {});
  }

  // ルーム作成バーは「ロビー表示中」だけ出す。ルーム／対戦／DM など
  // ロビーから一歩でも出たら消す（2026-11-25 おぎ：入室しても付いてくる不具合）
  function updateCreateBar() {
    const onLobby = state.tab === 'lobby'
      && $('room-screen').classList.contains('hidden')
      && $('game-screen').classList.contains('hidden')
      && $('dm-screen').classList.contains('hidden');
    $('create-bar').classList.toggle('hidden', !onLobby);
  }

  // ---------- タブ切り替え ----------
  function switchTab(tab) {
    state.tab = tab;
    $('tab-lobby').classList.toggle('hidden', tab !== 'lobby');
    $('tab-friends').classList.toggle('hidden', tab !== 'friends');
    $('tabbtn-lobby').classList.toggle('active', tab === 'lobby');
    $('tabbtn-friends').classList.toggle('active', tab === 'friends');
    updateCreateBar();
    $('scroll').scrollTop = 0;
  }
  // サブタブは LINE 式に横スライドで切り替える（おぎ要望 2026-11-25）。
  // 両パネルを横並びのトラックに入れて滑らせる。非アクティブ側は
  // visibility で消す（display:none は flex の並び位置をずらすため不可）。
  // 高さはアクティブ側に合わせ、ResizeObserver で内容の増減にも追随する
  let subtabAnimTimer = null;
  function finalizeSubtabAnim() {
    if (subtabAnimTimer) { clearTimeout(subtabAnimTimer); subtabAnimTimer = null; }
    const off = state.subtab === 'friend' ? $('subpanel-talk') : $('subpanel-friend');
    off.classList.add('panel-off');
  }
  function syncSubtabHeight() {
    const active = state.subtab === 'friend' ? $('subpanel-friend') : $('subpanel-talk');
    $('subpanel-track').style.height = active.offsetHeight + 'px';
  }
  function switchSubtab(sub) {
    if (state.subtab === sub) return;
    finalizeSubtabAnim();
    state.subtab = sub;
    $('subtab-talk').classList.toggle('active', sub === 'talk');
    $('subtab-friend').classList.toggle('active', sub === 'friend');
    const to = sub === 'friend' ? $('subpanel-friend') : $('subpanel-talk');
    to.classList.remove('panel-off');
    $('subpanel-track').classList.toggle('to-friend', sub === 'friend');
    syncSubtabHeight();
    subtabAnimTimer = setTimeout(finalizeSubtabAnim, 360);
  }

  // ---------- トーク一覧 ----------
  function lastMessagePreview(m) {
    if (!m) return '';
    if (m.kind === 'system' || m.kind === 'welcome') return '📢 システムからのお知らせ';
    if (m.kind === 'gift') return '🎁 ギフトが届きました';
    if (m.kind === 'invite') return '📩 ルームへの招待カード';
    return m.body ?? '';
  }
  // バッジの内訳（2026-11-26 おぎ指摘でフレンド申請も数えるよう変更）：
  // 下部メニューのフレンドタブ＝DM未読＋申請、トークタブ＝DM未読、
  // フレンドタブ＝申請の件数
  let dmUnreadTotal = 0;
  let incomingReqCount = 0;
  function paintNavBadges() {
    const paint = (id, n) => {
      const b = $(id);
      if (!b) return;
      b.textContent = n > 99 ? '99+' : String(n);
      b.classList.toggle('hidden', n <= 0);
    };
    paint('badge-tab-friends', dmUnreadTotal + incomingReqCount);
    paint('badge-subtab-talk', dmUnreadTotal);
    paint('badge-subtab-friend', incomingReqCount);
    // ホーム画面アイコンのバッジ（アプリ内バッジと同じ数字。
    // プッシュとは独立した設定でOFFにもできる）
    if ('setAppBadge' in navigator) {
      const n = dmUnreadTotal + incomingReqCount;
      if (pushBadgeOn && n > 0) navigator.setAppBadge(n).catch(() => {});
      else if ('clearAppBadge' in navigator) navigator.clearAppBadge().catch(() => {});
    }
  }
  function updateNavBadges(convs) {
    dmUnreadTotal = (convs ?? []).reduce((s, c) => s + (c.unread ?? 0), 0);
    paintNavBadges();
  }

  // --- ギフト到着のスライド通知（おぎ） ---
  // 未読ギフトDMを検出して右からスライド表示する。ゲーム中（試合画面）は出さず、
  // 終わってから流す。相手のDMを開いているときはカード自体が見えるので出さない。
  const seenGiftNotifs = new Set();
  const giftNotifyQueue = [];
  let giftNotifyBusy = false;
  let giftNotifyRetry = null;

  function detectGiftNotifications(convs) {
    for (const c of convs ?? []) {
      const last = c.last;
      if (!last || last.kind !== 'gift' || !last.gift) continue;
      if (last.from !== c.partnerId || c.partnerId === 'system') continue;
      // アプリを開いている間に届いたギフトだけ通知する（ポップアップ
      // ＆大型演出）。閉じている間に溜まった分まで開いた瞬間に流すと、
      // 人気がある人ほど開幕で連射されてうざい（2026-11-26 おぎ）。
      // 溜まった分は DM のカードと未読バッジで分かる形に留める。
      // 10秒の余裕は端末とサーバーの時計のずれ吸収用（当初30秒だったが、
      // アカウント切替直前に届いたギフトまで拾ってしまうため 2026-11-29
      // おぎの判断で10秒に締めた）
      if ((last.at ?? 0) < state.sessionStartMs - 10000) continue;
      if ((c.unread ?? 0) <= 0) continue;
      if (seenGiftNotifs.has(last.id)) continue;
      seenGiftNotifs.add(last.id);
      if (state.dmPeer?.id === c.partnerId && !$('dm-screen').classList.contains('hidden')) continue;
      giftNotifyQueue.push({ partner: c.partner, gift: last.gift });
    }
    pumpGiftNotify();
  }

  // ギフト価格表（段階エフェクトの判定用にカタログを1回だけ引く）
  let giftPriceMap = null;
  async function ensureGiftPrices() {
    if (giftPriceMap) return;
    try {
      const cat = await DATA.giftCatalog();
      giftPriceMap = new Map(cat.map((g) => [g.key, g.price]));
    } catch {
      giftPriceMap = new Map();
    }
  }

  let lottieLoading = null;
  function ensureLottie() {
    if (window.lottie) return Promise.resolve();
    if (!lottieLoading) {
      lottieLoading = new Promise((res, rej) => {
        const sc = document.createElement('script');
        sc.src = 'lot/lottie.min.js';
        sc.onload = res;
        sc.onerror = rej;
        document.head.appendChild(sc);
      });
    }
    return lottieLoading;
  }

  // ダイヤは一覧表示でも Lottie で回し続ける（おぎ案）。プレースホルダ
  // [data-gift-art="diamond"] にアニメを載せ、画面から消えた分は止める
  let artAnims = [];
  function mountDiamondArt(root) {
    const spots = root.querySelectorAll('[data-gift-art="diamond"]:not([data-mounted])');
    if (spots.length === 0) return;
    spots.forEach((s) => s.setAttribute('data-mounted', '1'));
    ensureLottie()
      .then(() => {
        artAnims = artAnims.filter((a) => {
          if (a.container.isConnected) return true;
          a.anim.destroy();
          return false;
        });
        spots.forEach((s) => {
          if (!s.isConnected) return;
          const anim = window.lottie.loadAnimation({
            container: s, renderer: 'svg', loop: true, autoplay: true,
            path: 'lot/diamond.json',
          });
          artAnims.push({ container: s, anim });
        });
      })
      .catch(() => {
        // 読み込めなければ静止画に落とす
        spots.forEach((s) => {
          const img = document.createElement('img');
          img.src = 'gifts/gift-diamond.webp';
          img.alt = '';
          img.className = s.className;
          s.replaceWith(img);
        });
      });
  }

  // 段階エフェクト本体：中額はポップアップにキラキラ、高額は全画面
  let gfxTimer = null;
  let gfxAnim = null;
  function playGiftFx(partner, gift) {
    const price = gift.price ?? giftPriceMap?.get(gift.giftKey) ?? 0;
    const el = $('gift-notify');
    el.querySelectorAll('.gn-spark').forEach((n) => n.remove());
    el.classList.remove('fx-glow', 'fx-luxe', 'fx-luxe-diamond');
    // 全画面の大型演出はこの経路（スライド通知）では出さない
    // （2026-11-26 おぎ）：ロビー等で文脈なく出ると驚かしになる。
    // 大型演出は ①DMをリアルタイムで開いている時 ②後からDMを
    // 開いた時の未再生の最新1件だけ、に限定する。その代わり
    // 高額（5,000+）のポップアップ自体は中額より豪華にする
    if (price < 1000) return;
    void el.offsetWidth;
    const luxe = price >= 5000;
    el.classList.add(luxe ? 'fx-luxe' : 'fx-glow');
    if (luxe && gift.giftKey === 'diamond') el.classList.add('fx-luxe-diamond');
    const palette = luxe
      ? (gift.giftKey === 'diamond'
        ? ['#ffffff', '#bfe3ff', '#7cc7f5']
        : ['#ffd34d', '#ffb03a', '#ff7847'])
      : ['#ffc93c', '#ff9d5c', '#7cc7f5'];
    const count = luxe ? 22 : 14;
    for (let i = 0; i < count; i++) {
      const sp = document.createElement('i');
      sp.className = 'gn-spark';
      const ang = (i / count) * Math.PI * 2 + Math.random() * 0.5;
      const dist = (luxe ? 80 : 62) * (0.6 + Math.random() * 0.7);
      sp.style.setProperty('--dx', `${Math.cos(ang) * dist}px`);
      sp.style.setProperty('--dy', `${Math.sin(ang) * dist}px`);
      sp.style.left = `${15 + Math.random() * 70}%`;
      sp.style.top = `${10 + Math.random() * 70}%`;
      sp.style.animationDelay = `${Math.random() * 0.25}s`;
      sp.style.background = palette[i % 3];
      el.appendChild(sp);
    }
  }

  // 大型演出（5,000+）を再生済みのギフトDMの記録。後からDMを
  // 開いた時の再生を「未再生の最新1件だけ・1回だけ」に絞る
  const giftFxPlayed = new Set((() => {
    try { return JSON.parse(localStorage.getItem('kl_gift_fx_played') ?? '[]'); } catch { return []; }
  })());
  function markGiftFxPlayed(id) {
    if (!id || giftFxPlayed.has(id)) return;
    giftFxPlayed.add(id);
    try {
      localStorage.setItem('kl_gift_fx_played', JSON.stringify([...giftFxPlayed].slice(-200)));
    } catch { /* 保存できなくても致命ではない */ }
  }
  // 後からDMを開いた時：未再生の高額ギフトがあれば最新1件だけ
  // 再生する。古い分は全部再生済みにして、二度と流れないように
  // する（何件溜まっていても開くたびの連発にはならない）
  async function replayGiftFxOnOpen(user, messages) {
    if (!user || user.id === 'system') return;
    await ensureGiftPrices();
    const big = (messages ?? []).filter((m) =>
      m.kind === 'gift' && m.gift && m.from === user.id
      && (m.gift.price ?? giftPriceMap?.get(m.gift.giftKey) ?? 0) >= 5000);
    const unplayed = big.filter((m) => !giftFxPlayed.has(m.id));
    if (unplayed.length === 0) return;
    for (const m of big) markGiftFxPlayed(m.id);
    const newest = unplayed[unplayed.length - 1];
    setTimeout(() => playGiftFxFull(user, newest.gift), 400);
  }

  function playGiftFxFull(partner, gift, mode = 'from') {
    const fx = $('gift-fx');
    fx.innerHTML = '';
    fx.classList.remove('hidden');
    const mk = (cls) => {
      const d = document.createElement('div');
      d.className = cls;
      return d;
    };
    let bg;
    let center;
    if (gift.giftKey === 'diamond') {
      // ダイヤはストライプでなくグロー背景（おぎ指定）
      bg = mk('gfx-glow-wrap');
      bg.append(mk('gfx-glow halo'), mk('gfx-glow core'));
      center = mk('gfx-lot');
      ensureLottie()
        .then(() => {
          if (!center.isConnected) return;
          gfxAnim = window.lottie.loadAnimation({
            container: center, renderer: 'svg', loop: true, autoplay: true,
            path: 'lot/diamond.json',
          });
        })
        .catch(() => {
          if (center.isConnected) center.replaceWith(gfxBigImg(gift));
        });
    } else {
      bg = mk('gfx-rays-wrap');
      bg.append(mk('gfx-rays'));
      center = gfxBigImg(gift);
    }
    const cap = mk('gfx-cap');
    // 送った側に出すときは「◯◯さんへ」。「さんから」だと相手から
    // もらったように読めてしまう（2026-11-27 おぎ実機報告）
    cap.textContent = mode === 'to'
      ? `${partner.name}さんへ ${gift.name}！`
      : `${partner.name}さんから ${gift.name}！`;
    fx.append(mk('gfx-dim'), bg, center, cap);
    // ダイヤは Lottie＋グローで十分なので星は飛ばさない（おぎ指定）
    for (let i = 0; gift.giftKey !== 'diamond' && i < 22; i++) {
      const f = document.createElement('i');
      f.className = 'gfx-fall';
      f.style.left = `${Math.random() * 100}%`;
      f.style.animationDuration = `${1.5 + Math.random() * 1.1}s`;
      f.style.animationDelay = `${Math.random() * 0.7}s`;
      f.style.background = ['#ffd75e', '#9adcff', '#fff'][i % 3];
      fx.appendChild(f);
    }
    clearTimeout(gfxTimer);
    gfxTimer = setTimeout(() => {
      fx.classList.add('hidden');
      fx.innerHTML = '';
      if (gfxAnim) {
        gfxAnim.destroy();
        gfxAnim = null;
      }
    }, 3350);
  }

  function gfxBigImg(gift) {
    // 外側（wrap）が登場アニメ、内側の絵が「ふわふわ浮く」アニメを担当する
    const wrap = document.createElement('span');
    wrap.className = 'gfx-big-wrap';
    const img = document.createElement('img');
    img.className = 'gfx-big-img';
    img.alt = '';
    img.src = `gifts/gift-${gift.giftKey}-fx.webp`;
    img.onerror = () => {
      img.onerror = null;
      img.src = `gifts/gift-${gift.giftKey}.webp`;
    };
    wrap.appendChild(img);
    return wrap;
  }

  async function pumpGiftNotify() {
    if (giftNotifyBusy || giftNotifyQueue.length === 0) return;
    // 対戦中は出さない（保留して少し後に再試行）。ただし結果画面
    // （done）では出す：もらった事が分かるとお礼ギフトに
    // つながるため（2026-11-25 おぎ）。集計中（result/reversal）は
    // まだ対戦中扱いで保留する（2026-11-26）
    const inMatch = !$('game-screen').classList.contains('hidden')
      && !(state.gameView && state.gameView.phase === 'done');
    // ログイン画面が出ている間も保留する（ログイン前に通知が流れるのは変）
    const loginVisible = !$('login-screen').classList.contains('hidden');
    if (inMatch || loginVisible) {
      if (!giftNotifyRetry) {
        giftNotifyRetry = setTimeout(() => { giftNotifyRetry = null; pumpGiftNotify(); }, 3000);
      }
      return;
    }
    const { partner, gift } = giftNotifyQueue.shift();
    giftNotifyBusy = true;
    await ensureGiftPrices();
    const el = $('gift-notify');
    $('gn-avatar').replaceChildren(avatarSpan(partner, 'avatar-sm'));
    $('gn-title').textContent = `${partner.name}さんから`;
    $('gn-gift').textContent = `${gift.name}が届きました`;
    const art = $('gn-art');
    art.src = `gifts/gift-${gift.giftKey}.webp`;
    art.onerror = () => { art.removeAttribute('src'); };
    el.onclick = () => {
      // タップではDM直行せず、トーク一覧まで（おぎ決定：Liteは既読表示なし。
      // 一覧止まりなら「見た」圧もなく、バッジから自分で開ける）
      dismissGiftNotify();
      switchTab('friends');
      switchSubtab('talk');
      renderTalkList();
    };
    el.classList.remove('bye');
    el.classList.add('show');
    playGiftFx(partner, gift);
    setTimeout(dismissGiftNotify, 2450);
  }

  // ギフト到着通知のテスト発火（デモ用）：タップごとに段階を変えて本物の通知経路に流す
  const TEST_GIFTS = [
    { giftKey: 'heart', name: 'ハート', icon: '❤️', price: 30 },
    { giftKey: 'crown', name: '王冠', icon: '👑', price: 3000 },
    { giftKey: 'dragon', name: 'ドラゴン', icon: '🐉', price: 5000 },
    { giftKey: 'diamond', name: 'ダイヤモンド', icon: '💎', price: 10000 },
  ];
  let giftTestIdx = 0;
  async function fireGiftTest() {
    const gift = TEST_GIFTS[giftTestIdx % TEST_GIFTS.length];
    giftTestIdx += 1;
    const next = TEST_GIFTS[giftTestIdx % TEST_GIFTS.length];
    const label = $('gift-test-label');
    if (label) label.textContent = `ギフト通知テスト：次は「${next.name}」`;
    let partner = { id: 'u-ken', name: 'けん', icon: '🦉', iconKey: 'owl', iconBg: '#e8f3ff' };
    try {
      const friends = await DATA.listFriends();
      const ken = (friends ?? []).find((f) => f.id === 'u-ken') ?? (friends ?? [])[0];
      if (ken) partner = ken;
    } catch { /* フォールバックの相手で続行 */ }
    giftNotifyQueue.push({ partner, gift });
    pumpGiftNotify();
  }

  // 結果ポップアップのデモ表示（Sim専用）：ダミーの結果で対戦画面を
  // 1回だけ描く。ポーリングは回さないので、そのまま眺めて確認できる
  async function showResultDemo(variant = 'reversal') {
    let others = [];
    try { others = (await DATA.listFriends() ?? []).slice(0, 3); } catch { /* 空でも続行 */ }
    const mk = (u, no) => ({ id: u.id, name: u.name, iconKey: u.iconKey, emoji: u.emoji, no });
    const players = [mk(state.me, 1), ...others.map((u, i) => mk(u, i + 2))];
    const wolfId = players[2]?.id ?? players[1]?.id;
    state.gameView = {
      gameId: 'demo-result', roomId: null, phase: 'result',
      phaseDeadlineMs: Date.now() + 60000, phaseRemainSec: 0,
      category: '恋愛', messages: [], myMessageCount: 1,
      players, playerCount: players.length, votesCast: players.length,
      winner: 'wolves', winReason: 'reversal',
      reversalOutcome: { attempted: true, correct: true },
      // お題は全ペア中で最長（合計18字）にして改行の出方を確認できるようにする
      topicPair: { citizen: 'ワイヤレスイヤホン', wolf: 'モバイルバッテリー' },
      exiledId: wolfId,
      reveal: players.map((p) => ({
        id: p.id, isWolf: p.id === wolfId,
        topic: p.id === wolfId ? 'モバイルバッテリー' : 'ワイヤレスイヤホン',
      })),
      setStatus: 'finished', terminatedUserIds: [],
    };
    // バリエーション：市民の勝ち／通常のウルフの勝ち（紙吹雪の確認用）、
    // 強制退室された本人／他人の違反で強制終了（ペナルティ系の確認用）
    if (variant === 'citizens') {
      Object.assign(state.gameView, {
        winner: 'citizens', winReason: 'wolf_exiled', reversalOutcome: undefined,
      });
    } else if (variant === 'wolves') {
      Object.assign(state.gameView, {
        winner: 'wolves', winReason: 'citizen_exiled', reversalOutcome: undefined,
        exiledId: players[1]?.id ?? wolfId,
      });
    } else if (variant === 'removed' || variant === 'terminated') {
      Object.assign(state.gameView, {
        winner: 'citizens', winReason: 'wolf_exiled', reversalOutcome: undefined,
        setStatus: 'terminated',
        terminatedUserIds: variant === 'removed' ? [state.me.id] : [wolfId],
      });
    }
    state.endShownGameId = null;
    state.cutinShownGameId = null; // カットインを毎回再生する
    state.confettiShownGameId = null; // 紙吹雪も毎回再生する
    slideInScreen($('game-screen'));
    updateCreateBar();
    renderGame();
    $('game-title').textContent = '結果デモ';
    // 集計中（回答待ち）の演出も見られるよう、2.5秒は集計中を出して
    // から確定（done）へ進める（2026-11-26 おぎ）
    clearTimeout(demoPhaseTimer);
    demoPhaseTimer = setTimeout(() => {
      if (state.gameView?.gameId !== 'demo-result') return;
      state.gameView.phase = 'done';
      state.endShownGameId = 'demo-result';
      renderGame();
      $('game-title').textContent = '結果デモ';
      paintDemoEnd(variant === 'removed'
        ? { note: 'ルール違反のため強制退室となりました。', hideToWaiting: true }
        : variant === 'terminated'
          ? { note: 'ルール違反があったため、この対戦は終了しました。完了した勝敗は記録されています。' }
          : undefined);
    }, 2500);
  }

  // デモ共通：確定後の見た目（カウントダウンは20→0を1回だけ数え、
  // 0になったらデモを閉じてロビーへ戻る。ループさせない）
  function paintDemoEnd(opts = {}) {
    const cd = $('game-end-countdown');
    let demoLeft = 20;
    const paintDemo = () => { cd.innerHTML = `<span class="cd-num">${demoLeft}</span>秒後にルームに戻ります`; };
    paintDemo();
    cd.classList.remove('hidden');
    clearInterval(demoCdTimer);
    demoCdTimer = setInterval(() => {
      demoLeft -= 1;
      if (demoLeft <= 0) {
        clearInterval(demoCdTimer);
        demoCdTimer = null;
        if (state.gameView?.gameId?.startsWith('demo-')) {
          closeGameScreen();
          closeRoomScreen();
          refreshRooms();
        }
        return;
      }
      paintDemo();
    }, 1000);
    $('game-end-note').textContent = opts.note ?? '（デモ表示中）おつかれさまでした！';
    $('btn-end-towaiting').classList.toggle('hidden', !!opts.hideToWaiting);
  }

  // 無発言警告のデモ（Sim専用）：話し合い終盤・自分だけ0発言の状態を
  // 再現する。試しに1回発言すると警告が消えるところまで見られる
  async function showAfkDemo() {
    let others = [];
    try { others = (await DATA.listFriends() ?? []).slice(0, 3); } catch { /* 空でも続行 */ }
    rememberUsers([state.me, ...others]);
    const mk = (u, no) => ({ id: u.id, name: u.name, iconKey: u.iconKey, emoji: u.emoji, no });
    const players = [mk(state.me, 1), ...others.map((u, i) => mk(u, i + 2))];
    const now = Date.now();
    state.gameView = {
      gameId: 'demo-afk', roomId: null, phase: 'discussion',
      phaseDeadlineMs: now + 45_000, phaseRemainSec: 45,
      category: '飲み物', myTopic: 'コーヒー', myMessageCount: 0,
      players, playerCount: players.length, votesCast: 0,
      setStatus: 'playing', terminatedUserIds: [],
      messages: [
        { id: 'afk-m1', from: players[1]?.id, kind: 'chat', body: '休みの日に飲むイメージ', atMs: now - 40000 },
        { id: 'afk-m2', from: players[2]?.id, kind: 'chat', body: '温かいのが好き', atMs: now - 25000 },
        { id: 'afk-m3', from: players[3]?.id ?? players[1]?.id, kind: 'chat', body: '朝によく飲む！', atMs: now - 10000 },
      ].filter((m) => m.from),
    };
    state.endShownGameId = null;
    slideInScreen($('game-screen'));
    updateCreateBar();
    renderGame();
    $('game-title').textContent = '無発言警告デモ';
    clearInterval(demoTickTimer);
    demoTickTimer = setInterval(() => {
      if (state.gameView?.gameId !== 'demo-afk') {
        clearInterval(demoTickTimer); demoTickTimer = null; return;
      }
      renderGame();
    }, 500);
  }

  // 逆転回答画面のデモ（Sim専用）：自分が追放されたウルフとして
  // 6択を出す。選ぶと集計中→結果（正解ならカットイン）まで流れる
  async function showReversalDemo() {
    let others = [];
    try { others = (await DATA.listFriends() ?? []).slice(0, 3); } catch { /* 空でも続行 */ }
    const mk = (u, no) => ({ id: u.id, name: u.name, iconKey: u.iconKey, emoji: u.emoji, no });
    const players = [mk(state.me, 1), ...others.map((u, i) => mk(u, i + 2))];
    const citizen = 'ワイヤレスイヤホン';
    const dummies = ['スマートフォン', 'ノートパソコン', 'タブレット', 'スマートウォッチ', 'ワイヤレスマウス'];
    const choices = [...dummies, citizen].sort(() => Math.random() - 0.5);
    state.gameView = {
      gameId: 'demo-reversal', roomId: null, phase: 'reversal',
      phaseDeadlineMs: Date.now() + 30000, phaseRemainSec: 30,
      category: '家電', messages: [], myMessageCount: 1,
      players, playerCount: players.length, votesCast: players.length,
      topicPair: { citizen, wolf: 'モバイルバッテリー' },
      myTopic: 'モバイルバッテリー',
      exiledId: state.me.id,
      reversalChoices: choices,
      setStatus: 'playing', terminatedUserIds: [],
    };
    state.endShownGameId = null;
    state.cutinShownGameId = null;
    slideInScreen($('game-screen'));
    updateCreateBar();
    renderGame();
    $('game-title').textContent = '逆転回答デモ';
    // デモはポーリングが無いので、制限時間の表示だけ自前で進める。
    // 時間切れになったら本番どおり逆転失敗（時間切れ）で確定させる
    clearInterval(demoTickTimer);
    demoTickTimer = setInterval(() => {
      const v = state.gameView;
      if (!v || v.gameId !== 'demo-reversal' || v.phase !== 'reversal') {
        clearInterval(demoTickTimer); demoTickTimer = null; return;
      }
      renderGame();
      if (v.phaseDeadlineMs && Date.now() >= v.phaseDeadlineMs) {
        clearInterval(demoTickTimer); demoTickTimer = null;
        demoReversalResolve(false, true);
      }
    }, 500);
  }

  // 逆転回答デモの回答処理：集計中を挟んで結果まで進める
  function demoReversalAnswer(choice) {
    const v = state.gameView;
    if (!v || v.gameId !== 'demo-reversal' || v.phase !== 'reversal') return;
    demoReversalResolve(choice === v.topicPair.citizen, false);
  }

  function demoReversalResolve(correct, timedOut) {
    const v = state.gameView;
    if (!v || v.gameId !== 'demo-reversal' || v.phase !== 'reversal') return;
    v.phase = 'result';
    v.reversalChoices = undefined;
    renderGame();
    clearTimeout(demoPhaseTimer);
    demoPhaseTimer = setTimeout(() => {
      if (state.gameView?.gameId !== 'demo-reversal') return;
      v.phase = 'done';
      v.winner = correct ? 'wolves' : 'citizens';
      v.winReason = 'reversal';
      v.reversalOutcome = { attempted: !timedOut, correct, timedOut };
      v.reveal = v.players.map((p) => ({
        id: p.id, isWolf: p.id === state.me.id,
        topic: p.id === state.me.id ? v.topicPair.wolf : v.topicPair.citizen,
      }));
      state.endShownGameId = 'demo-reversal';
      state.cutinShownGameId = null;
      renderGame();
      $('game-title').textContent = '逆転回答デモ';
      paintDemoEnd();
    }, 1800);
  }

  function dismissGiftNotify() {
    const el = $('gift-notify');
    if (!el.classList.contains('show')) return;
    el.classList.add('bye');
    el.classList.remove('show');
    setTimeout(() => {
      el.classList.remove('bye');
      giftNotifyBusy = false;
      pumpGiftNotify();
    }, 430);
  }

  async function renderTalkList() {
    const convs = await DATA.listConversations();
    updateNavBadges(convs);
    detectGiftNotifications(convs);
    rememberUsers(convs.map((c) => c.partner));
    for (const c of convs) if (c.isGroup) rememberUsers(c.partner.members);
    // 内容が前回と全く同じなら DOM を作り直さない（再描画が重なると
    // 帯がチカチカして見えるため。2026-11-26 おぎ実機指摘）
    const sig = convs.map((c) =>
      `${c.partnerId}:${c.partner.name}:${c.last?.id ?? ''}:${c.last?.at ?? 0}:${c.unread}`).join('|');
    if (sig === renderTalkList.lastSig) return;
    renderTalkList.lastSig = sig;
    const list = $('talk-list');
    list.innerHTML = '';
    $('talk-empty').classList.toggle('hidden', convs.length > 0);
    for (const c of convs) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'talk-row';
      row.dataset.userId = c.partnerId;
      const main = document.createElement('span');
      main.className = 'talk-main';
      const name = document.createElement('span');
      name.className = 'talk-name';
      name.textContent = c.partner.name;
      const preview = document.createElement('span');
      preview.className = 'talk-preview';
      // グループは発言者名を添える（誰の発言か一覧で分かるように）
      preview.textContent = c.isGroup && c.last && c.last.kind === 'text' && c.last.from !== state.me.id
        ? `${state.users.get(c.last.from)?.name ?? ''}：${c.last.body ?? ''}`
        : lastMessagePreview(c.last);
      main.append(name, preview);
      row.append(c.isGroup ? groupAvatarEl(c.partner) : avatarSpan(c.partner), main);
      const side = document.createElement('span');
      side.className = 'talk-side';
      if (c.last?.at) {
        const t = document.createElement('span');
        t.className = 'talk-time';
        t.textContent = fmtListTime(c.last.at);
        side.appendChild(t);
      }
      if (c.unread > 0) {
        const badge = document.createElement('span');
        badge.className = 'unread-badge';
        badge.textContent = String(c.unread);
        side.appendChild(badge);
      }
      if (side.childNodes.length) row.appendChild(side);
      // 長押しでトーク削除（自分の画面からだけ消える。相手の画面には
      // 影響しない。2026-11-26 おぎ要望：ブロックした相手との会話を
      // 自分の一覧に残したくない、が用途）
      let pressTimer = null;
      let pressFired = false;
      let pressX = 0;
      let pressY = 0;
      const cancelPress = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };
      row.addEventListener('pointerdown', (ev) => {
        pressFired = false;
        pressX = ev.clientX ?? 0;
        pressY = ev.clientY ?? 0;
        pressTimer = setTimeout(() => {
          pressTimer = null;
          pressFired = true;
          openConfirm(`${c.partner.name}とのトークを削除しますか？`, '削除する', async () => {
            try {
              await DATA.clearConversation(c.partnerId);
              toast('トークを削除しました');
              renderTalkList();
            } catch (e) { toastError(e); }
          });
        }, 500);
      });
      row.addEventListener('pointermove', (ev) => {
        if (pressTimer && (Math.abs((ev.clientX ?? 0) - pressX) > 10
          || Math.abs((ev.clientY ?? 0) - pressY) > 10)) cancelPress();
      });
      row.addEventListener('pointerup', cancelPress);
      row.addEventListener('pointercancel', cancelPress);
      row.addEventListener('contextmenu', (ev) => ev.preventDefault());
      row.addEventListener('click', () => {
        if (pressFired) { pressFired = false; return; }
        (c.isGroup ? openGroupChat(c.partner) : openDm(c.partner));
      });
      list.appendChild(row);
    }
  }

  // ---------- フレンドパネル（検索／申請／一覧） ----------
  function userRow(u, actions, opts = {}) {
    const row = document.createElement('div');
    row.className = 'user-row';
    row.dataset.userId = u.id;
    const main = document.createElement('span');
    main.className = 'user-main';
    const name = document.createElement('span');
    name.className = 'user-name';
    name.textContent = u.name;
    const sub = document.createElement('span');
    sub.className = 'user-sub';
    sub.textContent = `ID: ${u.publicId}`;
    main.append(name, sub);
    row.append(avatarSpan(u, 'avatar-md', opts), main);
    for (const a of actions) row.appendChild(a);
    return row;
  }
  function smallBtn(label, cls, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  // 再描画の直列化：更新が重なると（自分の操作＋Realtime＋検索の
  // 再描画）リストを作り直す処理同士が競合して帯がチラつくため、
  // 実行中はキューに積んで1回だけ後追いする
  let friendPanelRendering = false;
  let friendPanelRenderQueued = false;
  async function renderFriendPanel() {
    if (friendPanelRendering) { friendPanelRenderQueued = true; return; }
    friendPanelRendering = true;
    try {
      await renderFriendPanelInner();
    } finally {
      friendPanelRendering = false;
      if (friendPanelRenderQueued) {
        friendPanelRenderQueued = false;
        renderFriendPanel();
      }
    }
  }

  async function renderFriendPanelInner() {
    const [friends, incoming, outgoing] = await Promise.all([
      DATA.listFriends(), DATA.listIncomingRequests(), DATA.listOutgoingRequests(),
    ]);
    incomingReqCount = incoming.length;
    paintNavBadges();
    rememberUsers([...friends, ...incoming, ...outgoing]);
    // セクション単位で、内容が前回と同じなら作り直さない（チラつき
    // 防止。申請の瞬間に変わるのは申請中セクションだけなので、
    // フレンド一覧など無関係な部分は触らない）
    const uSig = (u) => `${u.id}:${u.name}:${u.icon}:${u.publicId}:${u.online ? 1 : 0}:${u.lastActiveMin ?? ''}`;
    const sigs = renderFriendPanelInner.sigs ??= {};
    const reqSig = incoming.map(uSig).join(',');
    const outSig = outgoing.map(uSig).join(',');
    const friendSig = friends.map(uSig).join(',');

    if (reqSig !== sigs.req) {
    sigs.req = reqSig;
    const reqList = $('request-list');
    reqList.innerHTML = '';
    $('request-section').classList.toggle('hidden', incoming.length === 0);
    for (const u of incoming) {
      const reqRow = userRow(u, [
        smallBtn('承認', 'mini-btn primary', () => {
          openConfirm(`${u.name}さんのフレンド申請を\n承認しますか？`, '承認する', async () => {
            try {
              await DATA.respondFriendRequest(u.id, true);
              toast(`${u.name}さんとフレンドになりました`);
              await refreshSocial();
            } catch (e) { toastError(e); }
          });
        }),
        smallBtn('拒否', 'mini-btn', () => {
          openConfirm(`${u.name}さんのフレンド申請を\n拒否しますか？`, '拒否する', async () => {
            try {
              await DATA.respondFriendRequest(u.id, false);
              toast('申請を拒否しました');
              await refreshSocial();
            } catch (e) { toastError(e); }
          });
        }),
      ]);
      // 申請者のアイコンタップでプロフを開ける（誰か確認してから承認したい）
      const reqAv = reqRow.querySelector('.avatar');
      if (reqAv) {
        reqAv.classList.add('tappable');
        reqAv.addEventListener('click', () => openUserProfile(u));
      }
      reqList.appendChild(reqRow);
    }
    }

    if (outSig !== sigs.out) {
    sigs.out = outSig;
    const outList = $('outgoing-list');
    outList.innerHTML = '';
    $('outgoing-section').classList.toggle('hidden', outgoing.length === 0);
    for (const u of outgoing) {
      // 「申請中」はタップで取り消せる（取り消すと行は消える）
      const label = document.createElement('button');
      label.type = 'button';
      label.className = 'pending-label pending-btn';
      label.textContent = '申請中';
      label.addEventListener('click', () => confirmCancelRequest(u));
      outList.appendChild(userRow(u, [label]));
    }
    }

    if (friendSig !== sigs.friend) {
    sigs.friend = friendSig;
    const list = $('friend-list');
    list.innerHTML = '';
    $('friend-empty').classList.toggle('hidden', friends.length > 0);
    // 並び順：オンライン中が上、その中では最終ログインが新しい順（2026-11-25 おぎ）
    const sorted = [...friends].sort((a, b) =>
      ((b.online ? 1 : 0) - (a.online ? 1 : 0))
      || ((a.lastActiveMin ?? Infinity) - (b.lastActiveMin ?? Infinity)));
    for (const u of sorted) list.appendChild(friendCard(u));
    }
  }

  function lastActiveText(u) {
    if (u.online) return 'オンライン中';
    if (u.lastActiveMin == null) return 'オフライン';
    const m = u.lastActiveMin;
    // 細かく出しすぎると監視感が出るので、1時間以内は「さっき」に丸める
    if (m < 60) return '最終ログイン：さっき';
    if (m < 1440) return `最終ログイン：${Math.floor(m / 60)}時間前`;
    return `最終ログイン：${Math.floor(m / 1440)}日前`;
  }
  // フレンド一覧のカード：1行目＝名前＋最終ログイン、2行目＝ボタン（2026-11-25 おぎ）
  function friendCard(u) {
    const row = document.createElement('div');
    row.className = 'user-row friend-card';
    row.dataset.userId = u.id;
    const av = avatarSpan(u, 'avatar-md', { online: true });
    av.classList.add('tappable');
    av.addEventListener('click', () => openFriendMenu(u));
    const body = document.createElement('div');
    body.className = 'friend-body';
    const line1 = document.createElement('div');
    line1.className = 'friend-line1';
    const name = document.createElement('span');
    name.className = 'user-name';
    name.textContent = u.name;
    const last = document.createElement('span');
    last.className = `friend-last${u.online ? ' on' : ''}`;
    last.textContent = lastActiveText(u);
    line1.append(name, last);
    const actions = document.createElement('div');
    actions.className = 'friend-actions';
    actions.append(
      smallBtn('トーク', 'mini-btn primary', () => openDm(u)),
      smallBtn('ギフト', 'mini-btn', () => openGift(u)),
      smallBtn('ブロック', 'mini-btn danger', () => askBlockUser(u)),
    );
    body.append(line1, actions);
    row.append(av, body);
    return row;
  }
  function askBlockUser(u) {
    openConfirm(
      `${u.name}さんをブロックしますか？\nフレンドが解除され、DMもできなくなります`,
      'ブロックする',
      async () => {
        try {
          await DATA.blockUser(u.id);
          toast(`${u.name}さんをブロックしました`);
          await refreshSocial();
        } catch (e) { toastError(e); }
      },
    );
  }

  async function doSearch() {
    const q = $('friend-search-input').value.trim();
    const box = $('search-result');
    if (!q) { box.innerHTML = ''; return; }
    try {
      const u = await DATA.searchUser(q);
      // 検索のついでに申請まわりも最新化する。相手が拒否／承認すると
      // サーバー側の申請は消えるが、画面の「申請中」が古いまま残って
      // 検索結果と食い違うため（2026-11-26 おぎ実機指摘）
      renderFriendPanel();
      // 結果が返ってから入れ替える（先に消すと帯が一瞬消えて見える）
      box.innerHTML = '';
      if (!u) {
        box.innerHTML = '<p class="modal-note">その公開IDのユーザーは見つかりませんでした</p>';
        return;
      }
      rememberUsers([u]);
      let action;
      if (u.relation === 'friend') {
        action = smallBtn('フレンドです', 'mini-btn', () => {});
        action.disabled = true;
      } else if (u.relation === 'requested_out') {
        action = smallBtn('申請中', 'mini-btn', () => confirmCancelRequest(u));
      } else if (u.relation === 'requested_in') {
        action = smallBtn('承認する', 'mini-btn primary', () => {
          openConfirm(`${u.name}さんのフレンド申請を\n承認しますか？`, '承認する', async () => {
            await DATA.respondFriendRequest(u.id, true);
            toast(`${u.name}さんとフレンドになりました`);
            await refreshSocial();
            doSearch();
          });
        });
      } else if (u.relation === 'blocked_by') {
        action = smallBtn('申請できません', 'mini-btn', () => {});
        action.disabled = true;
      } else {
        action = smallBtn('申請する', 'mini-btn primary', async () => {
          const r = await DATA.sendFriendRequest(u.id);
          toast(r === 'accepted' ? `${u.name}さんとフレンドになりました` : `${u.name}さんに申請を送りました`);
          await refreshSocial();
          doSearch();
        });
      }
      box.appendChild(userRow(u, [action]));
    } catch (e) { toastError(e); }
  }

  async function refreshSocial() {
    await Promise.all([renderTalkList(), renderFriendPanel(), renderOnlineFriends()]);
  }

  // ---------- DM ----------
  function messageNode(m) {
    if (m.kind === 'welcome') {
      // ようこそDM：本文＋「チュートリアルはこちら」（いつでも見返せる）
      const box = document.createElement('div');
      box.className = 'dm-system-msg';
      box.textContent = m.body ?? '';
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'welcome-tutorial-btn';
      link.textContent = '📖 チュートリアルはこちら';
      link.addEventListener('click', () => openTutorial('view'));
      box.appendChild(link);
      return box;
    }
    if (m.kind === 'system') {
      const box = document.createElement('div');
      box.className = 'dm-system-msg';
      box.textContent = m.body ?? '';
      return box;
    }
    const mine = m.from === state.me.id;
    if (m.kind === 'gift' && m.gift) {
      const card = document.createElement('div');
      card.className = `dm-gift-card ${mine ? 'mine' : 'theirs'}`;
      const iconSpan = document.createElement('span');
      iconSpan.className = 'gift-card-icon';
      if (m.gift.giftKey) {
        // 専用アート（gifts/gift-<key>.webp）を出す。無い場合だけ絵文字に落とす
        const img = document.createElement('img');
        img.className = 'gift-card-img';
        img.src = `gifts/gift-${m.gift.giftKey}.webp`;
        img.alt = m.gift.name;
        img.addEventListener('error', () => {
          img.replaceWith(document.createTextNode(m.gift.icon ?? '🎁'));
        });
        iconSpan.appendChild(img);
      } else {
        iconSpan.textContent = m.gift.icon ?? '🎁';
      }
      const main = document.createElement('span');
      main.className = 'gift-card-main';
      const nm = document.createElement('span');
      nm.className = 'gift-card-name';
      nm.textContent = m.gift.name;
      const pr = document.createElement('span');
      pr.className = 'gift-card-price';
      pr.textContent = `${fmt(m.gift.price)}コイン`;
      main.append(nm, pr);
      card.append(iconSpan, main);
      return card;
    }
    if (m.kind === 'invite' && m.invite) {
      const card = document.createElement('div');
      card.className = `dm-invite-card ${mine ? 'mine' : 'theirs'}`;
      const title = document.createElement('span');
      title.className = 'invite-card-title';
      title.textContent = '📩 ルームへの招待';
      card.appendChild(title);
      if (m.invite.roomTitle) {
        const room = document.createElement('span');
        room.className = 'invite-card-room';
        room.textContent = m.invite.roomTitle;
        card.appendChild(room);
      }
      // カード本体タップで、そのまま待機室へ入室する（初回はルール同意が先）。
      // 非公開ルームは招待DMそのものが入室資格（パスワード廃止・2026-11-25 おぎ）
      card.addEventListener('click', () => {
        if (!m.invite.roomId) { toast('この招待からは入室できません'); return; }
        ensureRulesConsent(async () => {
          try {
            const detail = await DATA.joinRoom(m.invite.roomId, { invite: true });
            closeDm();
            openRoomScreen(detail);
          } catch (e) { toastError(e); }
        });
      });
      return card;
    }
    const bubble = document.createElement('div');
    bubble.className = `dm-msg ${mine ? 'mine' : 'theirs'}`;
    bubble.textContent = m.body ?? '';
    // 長押しメニュー（DM とグループで共用。文脈で通報の種別を切り替える）
    attachMsgPress(bubble, {
      kind: state.dmGroup ? 'group_message' : 'dm_message',
      ref: m.id, userId: m.from, body: m.body ?? '', mine,
      name: state.users.get(m.from)?.name ?? state.dmPeer?.name ?? '',
    });
    return bubble;
  }
  // 日付・時刻表示（LINE式：日付は区切りピル、時刻は吹き出しの横）
  function fmtMsgTime(at) {
    if (!at) return '';
    const d = new Date(at);
    return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function dayKeyOf(at) {
    if (!at) return '';
    const d = new Date(at);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }
  function fmtDateSep(at) {
    const d = new Date(at);
    const wd = '日月火水木金土'[d.getDay()];
    const base = `${d.getMonth() + 1}月${d.getDate()}日（${wd}）`;
    return d.getFullYear() === new Date().getFullYear() ? base : `${d.getFullYear()}年${base}`;
  }
  function fmtListTime(at) {
    if (!at) return '';
    const d = new Date(at);
    const now = new Date();
    if (dayKeyOf(at) === dayKeyOf(now.getTime())) return fmtMsgTime(at);
    if (dayKeyOf(at) === dayKeyOf(now.getTime() - 86400e3)) return '昨日';
    if (now.getTime() - at < 6 * 86400e3) return '日月火水木金土'[d.getDay()];
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  function dateSepNode(at) {
    const s = document.createElement('div');
    s.className = 'date-sep';
    s.textContent = fmtDateSep(at);
    return s;
  }
  // 吹き出し＋時刻の横並び（自分の発言は時刻が左、相手は右）
  function timedRow(node, m) {
    const mine = m.from === state.me.id;
    const row = document.createElement('div');
    row.className = `msg-line ${mine ? 'mine' : 'theirs'}`;
    const t = document.createElement('span');
    t.className = 'msg-time';
    t.textContent = fmtMsgTime(m.at);
    if (mine) { row.append(t, node); return row; }
    // 相手の発言には小さめのアイコンを付け、タップでその人の
    // プロフィールを開く（DMから相手のプロフを見る手段がなかった。
    // 2026-11-26 おぎ）
    const sender = state.users.get(m.from)
      ?? (state.dmPeer && state.dmPeer.id === m.from ? state.dmPeer : null);
    if (sender) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dm-msg-icon-btn';
      btn.setAttribute('aria-label', `${sender.name}のプロフィール`);
      btn.appendChild(avatarSpan(sender, 'avatar-xs'));
      btn.addEventListener('click', () => openUserProfile(sender));
      row.append(btn, node, t);
    } else {
      row.append(node, t);
    }
    return row;
  }
  // 日付が変わったら区切りを挟みながら1件追加する（描画・実況共通）
  function appendDmNode(inner, node, m) {
    const key = dayKeyOf(m.at);
    if (key && key !== inner.dataset.lastDay) {
      inner.appendChild(dateSepNode(m.at));
      inner.dataset.lastDay = key;
    }
    inner.appendChild(node);
  }
  function renderMessages(messages) {
    const inner = $('dm-msgs-inner');
    inner.innerHTML = '';
    inner.dataset.lastDay = '';
    for (const m of messages) {
      const timed = m.kind !== 'system' && m.kind !== 'welcome';
      appendDmNode(inner, timed ? timedRow(messageNode(m), m) : messageNode(m), m);
    }
    // 本家のクランチャット様式：最新が下端に来るよう末尾へスクロール
    $('dm-messages').scrollTop = $('dm-messages').scrollHeight;
    dmFollow.follow = true;
    dmFollow._lastTop = $('dm-messages').scrollTop;
    updateScrollBottomBtn();
  }
  // チャット画面のスライド開閉（右からぬるっと。2026-11-25 おぎ）
  let dmCloseTimer = null;
  function showDmScreen() {
    clearTimeout(dmCloseTimer);
    const s = $('dm-screen');
    s.classList.remove('hidden');
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => s.classList.add('open')));
    } else {
      s.classList.add('open');
    }
  }
  function hideDmScreen() {
    const s = $('dm-screen');
    s.classList.remove('open');
    clearTimeout(dmCloseTimer);
    dmCloseTimer = setTimeout(() => s.classList.add('hidden'), 340);
  }
  async function openDm(user) {
    state.dmPeer = user;
    state.dmGroup = null;
    rememberUsers([user]);
    $('dm-peer-name').textContent = user.name;
    // システムからのお知らせは読み取り専用（入力欄とギフトを隠す）
    const isSystem = user.id === 'system';
    $('dm-input-row').classList.toggle('hidden', isSystem);
    $('dm-gift-btn').classList.toggle('hidden', isSystem);
    $('dm-members-btn').classList.add('hidden');
    $('dm-addfriend-btn').classList.add('hidden');
    if (!isSystem) refreshDmFriendBtn(user);
    showDmScreen();
    updateCreateBar();
    renderAppealBar();
    try {
      const messages = await DATA.listMessages(user.id);
      renderMessages(messages);
      // 見逃した高額ギフトの大型演出は、ここで最新1件だけ再生
      replayGiftFxOnOpen(user, messages).catch(() => {});
      await DATA.markRead(user.id);
      renderTalkList();
    } catch (e) { toastError(e); }
  }
  function closeDm() {
    state.dmPeer = null;
    state.dmGroup = null;
    hideDmScreen();
    updateCreateBar();
  }
  // 異議申し立てバー（システムDM内）：申立て可能な処分があるときだけ出す
  async function renderAppealBar() {
    const bar = $('dm-appeal-bar');
    if (state.dmPeer?.id !== 'system') { bar.classList.add('hidden'); return; }
    try {
      const items = await DATA.listMyAppealablePenalties();
      const target = items.find((i) => !i.alreadyAppealed);
      state.appealTarget = target ?? null;
      if (target) {
        bar.textContent = '利用制限への異議申し立て';
        bar.disabled = false;
        bar.classList.remove('hidden');
      } else if (items.some((i) => i.appealStatus === 'pending')) {
        bar.textContent = '異議申し立てを受け付けています（確認中）';
        bar.disabled = true;
        bar.classList.remove('hidden');
      } else {
        bar.classList.add('hidden');
      }
    } catch { bar.classList.add('hidden'); }
  }
  function openAppealModal() {
    const t = state.appealTarget;
    if (!t) return;
    const until = t.minutes === -1
      ? '無期限'
      : (() => { const d = new Date(t.penaltyUntil); return `${d.getMonth() + 1}月${d.getDate()}日まで`; })();
    $('appeal-summary').textContent =
      `理由：${t.category}\n制限期間：${until}`;
    $('appeal-reason').value = '';
    $('appeal-count').textContent = '0';
    openModal('modal-appeal');
  }
  // DMヘッダーのフレンド申請ボタン（2026-11-25 おぎ）：フレンドでない相手との
  // DMでのみ出す。相手から申請が来ていれば「承認」動作になる。
  let dmFriendMode = null; // 'add' | 'approve' | null
  async function refreshDmFriendBtn(user) {
    dmFriendMode = null;
    try {
      const [friends, incoming, outgoing] = await Promise.all([
        DATA.listFriends(), DATA.listIncomingRequests(), DATA.listOutgoingRequests(),
      ]);
      if (state.dmPeer?.id !== user.id) return; // 既に別のDMへ移っている
      if (friends.some((f) => f.id === user.id)) return;
      if (outgoing.some((f) => f.id === user.id)) return;
      dmFriendMode = incoming.some((f) => f.id === user.id) ? 'approve' : 'add';
      $('dm-addfriend-btn').classList.remove('hidden');
    } catch { /* 関係が取れなければ出さない */ }
  }
  async function onDmFriendBtn() {
    const user = state.dmPeer;
    if (!user || !dmFriendMode) return;
    if (dmFriendMode === 'approve') {
      openConfirm(`${user.name}さんのフレンド申請を\n承認しますか？`, '承認する', async () => {
        try {
          await DATA.respondFriendRequest(user.id, true);
          toast(`${user.name}さんとフレンドになりました`);
          dmFriendMode = null;
          $('dm-addfriend-btn').classList.add('hidden');
          await refreshSocial();
        } catch (e) { toastError(e); }
      });
      return;
    }
    try {
      await DATA.sendFriendRequest(user.id);
      toast(`${user.name}さんにフレンド申請を送りました`);
      dmFriendMode = null;
      $('dm-addfriend-btn').classList.add('hidden');
      await refreshSocial();
    } catch (e) { toastError(e); }
  }
  // ---------- グループチャット ----------
  function groupMessageNode(m) {
    if (m.kind === 'system') {
      // 参加・退出などの短いお知らせは、中央の小さいピルで出す（日付区切りの仲間）
      const box = document.createElement('div');
      box.className = 'chat-notice';
      box.textContent = m.body ?? '';
      return box;
    }
    if (m.from === state.me.id) return timedRow(messageNode(m), m);
    const wrap = document.createElement('div');
    wrap.className = 'gmsg';
    const name = document.createElement('span');
    name.className = 'gmsg-name';
    name.textContent = state.users.get(m.from)?.name ?? '';
    wrap.append(name, timedRow(messageNode(m), m));
    return wrap;
  }
  function renderGroupMessages(messages) {
    const inner = $('dm-msgs-inner');
    inner.innerHTML = '';
    inner.dataset.lastDay = '';
    for (const m of messages) appendDmNode(inner, groupMessageNode(m), m);
    $('dm-messages').scrollTop = $('dm-messages').scrollHeight;
    dmFollow.follow = true;
    dmFollow._lastTop = $('dm-messages').scrollTop;
    updateScrollBottomBtn();
  }
  async function openGroupChat(g) {
    state.dmGroup = g;
    state.dmPeer = null;
    rememberUsers(g.members);
    $('dm-peer-name').textContent = g.name;
    $('dm-input-row').classList.remove('hidden');
    $('dm-gift-btn').classList.add('hidden');
    $('dm-addfriend-btn').classList.add('hidden');
    $('dm-members-btn').classList.remove('hidden');
    showDmScreen();
    updateCreateBar();
    try {
      renderGroupMessages(await DATA.listGroupMessages(g.id));
      await DATA.markGroupRead(g.id);
      renderTalkList();
    } catch (e) { toastError(e); }
  }
  // ---------- グループ作成・設定 ----------
  const groupPick = new Set();
  const groupAddPick = new Set();
  function pickRow(u, set) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pick-row' + (set.has(u.id) ? ' selected' : '');
    b.append(avatarSpan(u, 'avatar-sm'));
    const n = document.createElement('span');
    n.textContent = u.name;
    b.appendChild(n);
    const check = document.createElement('span');
    check.className = 'pick-check';
    check.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5 L9.5 18 L20 6.5"/></svg>';
    b.appendChild(check);
    b.addEventListener('click', () => {
      if (set.has(u.id)) set.delete(u.id); else set.add(u.id);
      b.classList.toggle('selected', set.has(u.id));
    });
    return b;
  }
  async function openGroupCreate() {
    groupPick.clear();
    $('group-name-input').value = '';
    const friends = await DATA.listFriends();
    rememberUsers(friends);
    const list = $('group-friend-list');
    list.innerHTML = '';
    for (const f of friends) list.appendChild(pickRow(f, groupPick));
    openModal('modal-group-create');
  }
  function askCreateGroup() {
    // メンバー未選択なら、確認ではなくそのままエラー（理由が伝わる）
    if (!groupPick.size) { doCreateGroup(); return; }
    const input = $('group-name-input').value.trim();
    const names = [...groupPick]
      .map((id) => state.users.get(id)?.name ?? '')
      .filter(Boolean);
    const autoName = names.length > 3
      ? `${names.slice(0, 3).join('・')} ほか`
      : names.join('・');
    openConfirm(`グループ「${input || autoName}」を作りますか？`, '作る', doCreateGroup);
  }
  async function doCreateGroup() {
    try {
      const g = await DATA.createGroup($('group-name-input').value, [...groupPick]);
      closeModal();
      toast('グループを作りました');
      switchTab('friends');
      switchSubtab('talk');
      await renderTalkList();
      openGroupChat(g);
    } catch (e) { toastError(e); }
  }
  async function openGroupMembers() {
    const g = state.dmGroup;
    if (!g) return;
    groupAddPick.clear();
    $('group-members-title').textContent = `グループ設定（${g.memberIds.length}人）`;
    $('group-rename-input').value = g.name;
    const ml = $('group-member-list');
    ml.innerHTML = '';
    for (const m of g.members) {
      const cell = document.createElement('div');
      cell.className = 'member-cell';
      cell.append(avatarSpan(m, 'avatar-sm'));
      const n = document.createElement('span');
      n.className = 'member-cell-name';
      n.textContent = m.name;
      cell.appendChild(n);
      ml.appendChild(cell);
    }
    const friends = await DATA.listFriends();
    const al = $('group-add-list');
    al.innerHTML = '';
    const candidates = friends.filter((f) => !g.memberIds.includes(f.id));
    if (!candidates.length) {
      const p = document.createElement('p');
      p.className = 'modal-note';
      p.textContent = '追加できるフレンドがいません';
      al.appendChild(p);
    }
    for (const f of candidates) al.appendChild(pickRow(f, groupAddPick));
    openModal('modal-group-members');
  }
  function askAddGroupMembers() {
    const g = state.dmGroup;
    if (!g || !groupAddPick.size) return;
    const names = [...groupAddPick]
      .map((id) => state.users.get(id)?.name ?? '')
      .filter(Boolean)
      .join('、');
    // 追加は取り消せない（外す機能がない）ので、重要な決断として確認を挟む
    openConfirm(`${names}さんを\nグループに追加しますか？`, '追加する', doAddGroupMembers);
  }
  async function doAddGroupMembers() {
    const g = state.dmGroup;
    if (!g || !groupAddPick.size) return;
    const addedIds = [...groupAddPick];
    try {
      const updated = await DATA.addGroupMembers(g.id, addedIds);
      state.dmGroup = updated;
      rememberUsers(updated.members);
      $('dm-peer-name').textContent = updated.name;
      renderGroupMessages(await DATA.listGroupMessages(g.id));
      renderTalkList();
      openGroupMembers();
      // 追加できたことをトーストでも知らせる（1人なら名前入り）
      if (addedIds.length === 1) {
        const name = state.users.get(addedIds[0])?.name;
        toast(name ? `${name}さんを追加しました` : 'メンバーを追加しました');
      } else {
        toast('メンバーを追加しました');
      }
    } catch (e) { toastError(e); }
  }
  async function doRenameGroup() {
    const g = state.dmGroup;
    if (!g) return;
    try {
      const updated = await DATA.renameGroup(g.id, $('group-rename-input').value);
      state.dmGroup = updated;
      $('dm-peer-name').textContent = updated.name;
      toast('グループ名を変更しました');
      renderTalkList();
      backModal();
    } catch (e) { toastError(e); }
  }
  // 重要な決断には確認ポップアップを1回挟む（汎用確認。2026-11-25 おぎ方針）
  let confirmAction = null;
  let confirmCancelAction = null;
  function openConfirm(text, yesLabel, onYes, onCancel) {
    $('confirm-text').textContent = text;
    $('confirm-yes').textContent = yesLabel;
    confirmAction = onYes;
    confirmCancelAction = onCancel || null;
    $('modal-gift-confirm').classList.add('hidden');
    $('modal-confirm').classList.remove('hidden');
    $('modal-backdrop2').classList.remove('hidden');
  }
  function closeConfirm() {
    $('modal-confirm').classList.add('hidden');
    if ($('modal-gift-confirm').classList.contains('hidden')) {
      $('modal-backdrop2').classList.add('hidden');
    }
    confirmAction = null;
  }

  // ---------- 通報フォーム ----------
  let reportTarget = null;
  let reportReason = null;
  function openReport(target) {
    reportTarget = target;
    reportReason = null;
    $('report-target-name').textContent = target.name ?? '';
    $('report-detail').value = '';
    $('report-error').classList.add('hidden');
    for (const b of $('report-reasons').children) b.classList.remove('selected');
    $('modal-gift-confirm').classList.add('hidden');
    $('modal-confirm').classList.add('hidden');
    $('modal-report').classList.remove('hidden');
    $('modal-backdrop2').classList.remove('hidden');
  }
  function closeReport() {
    $('modal-report').classList.add('hidden');
    if ($('modal-gift-confirm').classList.contains('hidden')
      && $('modal-confirm').classList.contains('hidden')) {
      $('modal-backdrop2').classList.add('hidden');
    }
    reportTarget = null;
  }
  // ---------- メッセージ長押しメニュー（通報／コピー） ----------
  // 500ms の長押しで開く。スクロール（10px 超の移動）や再描画で
  // 要素が外れたら開かない。レイアウトには一切触れない（重ね表示のみ）
  let msgMenuTarget = null;
  // 長押し中はポーリング再描画で吹き出しを作り替えない（要素が外れて
  // 長押しが不発になるため。待機室・対戦の発言リスト描画が参照する）
  let msgPressActive = false;
  function openMsgMenu(target) {
    msgMenuTarget = target;
    $('mm-report').classList.toggle('hidden', !!target.mine);
    openModal('modal-msg-menu');
  }
  function attachMsgPress(el, target) {
    let timer = null;
    let sx = 0;
    let sy = 0;
    const cancel = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      msgPressActive = false;
      el.classList.remove('pressing');
    };
    el.addEventListener('pointerdown', (ev) => {
      sx = ev.clientX ?? 0;
      sy = ev.clientY ?? 0;
      msgPressActive = true;
      el.classList.add('pressing');
      timer = setTimeout(() => {
        timer = null;
        msgPressActive = false;
        el.classList.remove('pressing');
        if (el.isConnected) openMsgMenu(target);
      }, 500);
    });
    el.addEventListener('pointermove', (ev) => {
      if (timer && (Math.abs((ev.clientX ?? 0) - sx) > 10
        || Math.abs((ev.clientY ?? 0) - sy) > 10)) cancel();
    });
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('contextmenu', (ev) => ev.preventDefault());
  }

  async function submitReport() {
    if (!reportTarget) return;
    if (!reportReason) {
      $('report-error').classList.remove('hidden');
      return;
    }
    const detail = $('report-detail').value.trim();
    try {
      await DATA.report({
        kind: reportTarget.kind, ref: reportTarget.ref ?? null,
        userId: reportTarget.userId ?? null, reason: reportReason,
        detail: detail || null,
      });
      closeReport();
      toast('通報しました。運営が確認します');
    } catch (e) {
      const code = e?.code ?? '';
      if (code === 'ALREADY_REPORTED') toast('この対象は通報済みです');
      else if (code === 'REPORT_LIMIT') toast('通報は1日20件までです');
      else if (code === 'REPORT_BLOCKED') toast('通報機能の利用が制限されています');
      else if (code === 'CANNOT_REPORT_SELF') toast('自分の投稿は通報できません');
      else toast('通報できませんでした');
    }
  }
  function askLeaveGroup() {
    const g = state.dmGroup;
    if (!g) return;
    openConfirm(
      `グループ「${g.name}」を抜けますか？\n抜けると会話が見られなくなります`,
      '脱退する',
      doLeaveGroup,
    );
  }
  async function doLeaveGroup() {
    const g = state.dmGroup;
    if (!g) return;
    try {
      await DATA.leaveGroup(g.id);
      closeModal();
      closeDm();
      toast('グループを抜けました');
      renderTalkList();
    } catch (e) { toastError(e); }
  }
  // フレンド申請の取り消し確認（申請中リスト／検索結果の両方から使う）。
  // 申請中リスト側では行ごと消える（沢山申請していると残り続けて
  // 邪魔になるため。2026-11-26 おぎ判断）。検索結果側は「誰だったか」
  // が分からなくならないよう、行は残ってボタンが「申請する」に戻る
  function confirmCancelRequest(u) {
    openConfirm('申請を取り消しますか？', '取り消す', async () => {
      try {
        await DATA.cancelFriendRequest(u.id);
        toast('申請を取り消しました');
        await refreshSocial();
        doSearch();
      } catch (e) { toastError(e); }
    });
  }

  // Realtime で届いたフレンド関係の変化（申請の到着・取り消し・承認）。
  // 画面遷移なしでバッジを付け替え、フレンドパネルを開いていれば
  // その場で描き直す（実 DB モードのみ。Sim では発火しない）
  let friendsRefreshTimer = null;
  function onFriendsChanged(info) {
    // 自分が送った／取り消した申請の変化は、操作側のフローで既に
    // 画面へ反映済み。Realtime のエコーで二重に再描画すると帯が
    // チラつくので、自分発の申請変化は無視する
    if (info?.table === 'friend_requests') {
      const mine = state.me?.id;
      if (info.event === 'INSERT' && info.newRow?.from_id === mine) return;
      if (info.event === 'DELETE' && info.oldRow?.from_id === mine) return;
    }
    // 連続イベントは1回にまとめる
    if (friendsRefreshTimer) clearTimeout(friendsRefreshTimer);
    friendsRefreshTimer = setTimeout(async () => {
      friendsRefreshTimer = null;
      try {
        const incoming = await DATA.listIncomingRequests();
        incomingReqCount = incoming.length;
        paintNavBadges();
        if (state.tab === 'friends' && state.subtab === 'friend') {
          renderFriendPanel();
          // 検索結果カードも追随させる（相手に承認されてもカードが
          // 「申請中」のまま残る事故の対策。2026-11-27 おぎ実機指摘）
          if ($('friend-search-input').value.trim()) doSearch();
        }
      } catch { /* 次の画面遷移時の取得で回復する */ }
    }, 250);
  }

  // Realtime で届いた新着DM（実 DB モードのみ。Sim では発火しない）。
  // 開いている相手からならその場で末尾に追加して既読化し、常に
  // トーク一覧を更新する（並び替え・バッジ・ギフト通知が即時になる）
  // 「最新へ」ボタン：追尾を切って上にいる時だけ出す（待機室・対戦と
  // 同じ追尾モデル。FOLLOW_LIMIT と awayFromBottom は後方で定義）
  const dmFollow = { follow: true, _lastTop: 0 };
  function updateScrollBottomBtn() {
    const box = $('dm-messages');
    cancelBottomAnim(box, dmFollow);
    const away = awayFromBottom(box);
    if (away <= FOLLOW_LIMIT) dmFollow.follow = true;
    else if (box.scrollTop < dmFollow._lastTop - 1) dmFollow.follow = false;
    dmFollow._lastTop = box.scrollTop;
    $('dm-scroll-bottom').classList.toggle('hidden', !(away > FOLLOW_LIMIT && !dmFollow.follow));
  }
  function scrollDmToBottom(smooth = false) {
    const box = $('dm-messages');
    box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }
  async function onIncomingDm(msg) {
    if (state.dmPeer && msg.from === state.dmPeer.id
      && !$('dm-screen').classList.contains('hidden')) {
      appendDmNode($('dm-msgs-inner'), timedRow(messageNode(msg), msg), msg);
      // 履歴を読んでいる途中なら勝手に飛ばさず、「最新へ」ボタンで知らせる
      if (dmFollow.follow && !dmFollow.animating) scrollDmToBottom();
      updateScrollBottomBtn();
      // 高額ギフト（全画面演出つき）は、DMを開いていても演出だけは
      // 出す。ポップアップは出さない（カードは会話に出ているため。
      // 2026-11-26 おぎ）
      if (msg.kind === 'gift' && msg.gift) {
        await ensureGiftPrices();
        const price = msg.gift.price ?? giftPriceMap?.get(msg.gift.giftKey) ?? 0;
        if (price >= 5000) {
          playGiftFxFull(state.dmPeer, msg.gift);
          markGiftFxPlayed(msg.id);
        }
      }
      try { await DATA.markRead(msg.from); } catch { /* 一覧更新でも追随する */ }
    }
    renderTalkList();
  }
  async function sendDm() {
    const input = $('dm-input');
    const body = input.value;
    if (!body.trim()) return;
    try {
      if (state.dmGroup) {
        await DATA.sendGroupMessage(state.dmGroup.id, body);
        input.value = '';
        dmFollow.follow = true;
        renderGroupMessages(await DATA.listGroupMessages(state.dmGroup.id));
        renderTalkList();
        return;
      }
      const peer = state.dmPeer;
      if (!peer) return;
      await DATA.sendMessage(peer.id, body);
      input.value = '';
      dmFollow.follow = true;
      renderMessages(await DATA.listMessages(peer.id));
      renderTalkList();
      maybeAskPush();
    } catch (e) { toastError(e); }
  }

  // ---------- ギフト ----------
  async function openGift(user) {
    state.giftTarget = user;
    rememberUsers([user]);
    $('gift-target-name').textContent = user.name;
    $('gift-balance').textContent = fmt(state.coins);
    $('gift-error').classList.add('hidden');
    $('btn-gift-charge').classList.add('hidden');
    const catalog = await DATA.giftCatalog();
    const grid = $('gift-grid');
    grid.innerHTML = '';
    for (const g of catalog) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'gift-item';
      b.dataset.giftKey = g.key;
      const artHtml = g.key === 'diamond'
        ? '<span class="gift-cell-art"><span class="gift-cell-lot" data-gift-art="diamond"></span></span>'
        : g.key === 'dragon'
          ? '<span class="gift-cell-art"><img class="gift-cell-fx" src="gifts/gift-dragon-fx.webp" alt=""></span>'
          : `<span class="gift-cell-art"><span class="gift-cell-emoji">${g.icon}</span><img src="gifts/gift-${g.key}.webp" alt="" onerror="this.remove()"></span>`;
      b.innerHTML = artHtml +
        `<span class="gift-price"><svg class="gift-coin" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="#ffc93c"/><circle cx="12" cy="12" r="9" fill="none" stroke="#dfa40f" stroke-width="2"/><circle cx="12" cy="12" r="3.6" fill="#dfa40f"/></svg>${fmt(g.price)}</span>`;
      b.setAttribute('aria-label', g.name);
      b.addEventListener('click', () => confirmGift(g));
      grid.appendChild(b);
    }
    mountDiamondArt(grid);
    openModal('modal-gift');
  }
  // 送信前に確認ポップアップを挟む（外側タップでは閉じない）
  function confirmGift(g) {
    const target = state.giftTarget;
    if (!target) return;
    if (g.price > state.coins) {
      $('gift-error').classList.remove('hidden');
      $('btn-gift-charge').classList.remove('hidden');
      return;
    }
    state.pendingGift = g;
    $('gc-art').innerHTML = `<span class="gc-emoji">${g.icon}</span><img src="gifts/gift-${g.key}.webp" alt="" onerror="this.remove()">`;
    $('gc-text').textContent = `${target.name}さんへ\n${g.name}（${fmt(g.price)}コイン）を送りますか？`;
    $('modal-confirm').classList.add('hidden');
    $('modal-backdrop2').classList.remove('hidden');
    $('modal-gift-confirm').classList.remove('hidden');
  }
  function closeGiftConfirm() {
    $('modal-backdrop2').classList.add('hidden');
    $('modal-gift-confirm').classList.add('hidden');
  }
  async function sendGift(gift) {
    const target = state.giftTarget;
    if (!target) return;
    try {
      const res = await DATA.sendGift(target.id, gift.key);
      state.coins = res.coins;
      renderCoins();
      // 連続で贈れるよう、ギフト選択画面は閉じずに残す（残高表示だけ更新）
      $('gift-balance').textContent = fmt(state.coins);
      // 後ろに相手のプロフが開いていたら、そちらの数字もその場で最新化する
      if (state.profileUser?.id === target.id) refreshUserProfileData(state.profileUser);
      toast(`${target.name}さんに${gift.name}を送りました`);
      // 高額ギフトは送った側にも全画面演出を出す（贈った本人が
      // 大型演出を見られないのは残念、と 2026-11-26 おぎ）
      if ((gift.price ?? 0) >= 5000) {
        playGiftFxFull(target, { giftKey: gift.key, name: gift.name, price: gift.price }, 'to');
      }
      if (state.dmPeer?.id === target.id) {
        renderMessages(await DATA.listMessages(target.id));
      }
      renderTalkList();
    } catch (e) {
      if (e.code === 'INSUFFICIENT_COINS') {
        $('gift-error').classList.remove('hidden');
        $('btn-gift-charge').classList.remove('hidden');
      }
      toastError(e);
    }
  }

  // ---------- ブロックリスト ----------
  async function renderBlocklist() {
    const blocked = await DATA.listBlocked();
    rememberUsers(blocked);
    const box = $('blocklist-items');
    box.innerHTML = '';
    $('blocklist-empty').style.display = blocked.length ? 'none' : '';
    for (const u of blocked) {
      box.appendChild(userRow(u, [
        smallBtn('解除', 'mini-btn', () => {
          openConfirm(`${u.name}さんのブロックを\n解除しますか？`, '解除する', async () => {
            await DATA.unblockUser(u.id);
            toast('ブロックを解除しました');
            await renderBlocklist();
          });
        }),
      ]));
    }
  }

  // ---------- ルーム入室・待機室・対戦画面 ----------
  async function refreshRooms() {
    try {
      state.rooms = await DATA.listRooms();
      renderRooms();
    } catch { /* 一覧取得の失敗時は表示を維持 */ }
    refreshPenalty();
  }

  // チュートリアル（旧「初回ルール同意ポップアップ」を一本化）。
  // 未プレイの新規ユーザーが入室系アクション（入室／作成／ランダム／
  // 招待カード）を試みた時に強制表示し、同意はサーバーに記録される。
  // モーダル仕様（おぎ指定）：一個の大きいポップアップ内でスライドを
  // 左右に送り、枠の外をタップしても閉じられない。閉じる手段は
  // 最後のスライドの「同意する」と「キャンセル」だけ。
  // キャンセルしても未同意のままなので、入室を試みるたびに再表示される。
  // 設定／ようこそDMからは閲覧モード（「閉じる」で閉じられる）で開く。
  const TUTORIAL_LAST = 6; // スライドは7枚（0始まり）
  function ensureRulesConsent(action) {
    if (state.rulesAgreed) { action(); return; }
    state.pendingEntry = action;
    openTutorial('consent');
  }
  function openTutorial(mode) {
    state.tutorialMode = mode;
    state.tutorialIndex = 0;
    renderTutorial();
    openModal('modal-tutorial');
  }
  function renderTutorial() {
    const i = state.tutorialIndex;
    $('tutorial-track').style.transform = `translateX(-${i * 100}%)`;
    const dots = $('tutorial-dots');
    dots.innerHTML = '';
    for (let d = 0; d <= TUTORIAL_LAST; d++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tutorial-dot' + (d === i ? ' active' : '');
      b.setAttribute('aria-label', `${d + 1}枚目のスライド`);
      b.addEventListener('click', () => { state.tutorialIndex = d; renderTutorial(); });
      dots.appendChild(b);
    }
    $('btn-tutorial-prev').classList.toggle('hidden', i === 0);
    $('btn-tutorial-next').classList.toggle('hidden', i === TUTORIAL_LAST);
    // 未同意のユーザーは、どの入口から開いても同意モードにする。
    // 閲覧モードのままだと最後のスライドに「同意する」が出ず、同意の
    // 行き止まりになる（2026-11-30 実ユーザー報告で判明）
    const consent = state.tutorialMode === 'consent' || !state.rulesAgreed;
    // 「同意する」は最後のスライドにだけ出す（おぎ仕様）
    $('btn-tutorial-agree').classList.toggle('hidden', !(consent && i === TUTORIAL_LAST));
    $('btn-tutorial-cancel').classList.toggle('hidden', !consent);
    $('btn-tutorial-close').classList.toggle('hidden', consent);
  }
  function tutorialStep(dir) {
    state.tutorialIndex = Math.min(TUTORIAL_LAST, Math.max(0, state.tutorialIndex + dir));
    renderTutorial();
  }
  // フレンドタブの同意ゲート（おぎ仕様）：未同意の間はグレーアウトし、
  // タップしても切り替わらない。同意した瞬間に通常表示へ戻す。
  // 判定の正はサーバー側の同意状態（bootstrap で state.rulesAgreed へ反映）
  function renderFriendsLock() {
    $('tabbtn-friends').classList.toggle('locked', !state.rulesAgreed);
  }

  // カード／ランダム入室の入口：即入室せず入室確認を1回挟む（2026-11-25 おぎ）。
  // 自分の部屋への再入室は確認なし。非公開・対戦中・満室は理由を伝えて終わる
  function requestJoin(room) {
    if (room.isMember || room.isHost) { enterRoom(room); return; }
    if (room.isPrivate) { toast('非公開ルームは招待から入室します'); return; }
    if (room.status === 'playing') { toast('対戦中です'); return; }
    // ペナルティ中は確認を挟まず、サーバー判定の理由をすぐトーストで出す
    if (state.penaltyUntilMs && state.penaltyUntilMs > Date.now()) { enterRoom(room); return; }
    if (room.players >= room.capacity) { toast('満室です'); return; }
    ensureRulesConsent(() => openJoinConfirm(room));
  }
  function openJoinConfirm(room) {
    state.joinTarget = room;
    $('jc-title').textContent = room.title;
    // 2段組み（おぎ決定）：1段目＝人数＋初心者歓迎、2段目＝ジャンル等のチップ
    // 逆転回答は「あり」が標準（デフォルトON）なので、例外の「なし」のときだけラベルを出す
    const revOff = room.reversalEnabled === false;
    const chips =
      (room.genre ? `<span class="tag tag-genre">${IC.tag} ${room.genre}</span>` : '') +
      (revOff ? `<span class="tag tag-rev-off">逆転回答なし</span>` : '');
    $('jc-meta').innerHTML =
      `<span class="jc-row"><span>${IC.people} ${room.players}/${room.capacity}人</span>` +
      (room.beginner ? `<span>${IC.wakaba} 初心者歓迎</span>` : '') + `</span>` +
      (chips ? `<span class="jc-row">${chips}</span>` : '');
    openModal('modal-join-confirm');
  }

  // ロビーのカード／ランダム入室／友達帯からの入室導線
  function enterRoom(room) {
    ensureRulesConsent(() => doEnterRoom(room));
  }
  async function doEnterRoom(room) {
    try {
      if (room.isMember || room.isHost) {
        openRoomScreen(await DATA.getRoom(room.id));
      } else if (room.isPrivate) {
        toast('非公開ルームは招待から入室します');
      } else {
        openRoomScreen(await DATA.joinRoom(room.id));
      }
    } catch (e) { toastError(e); }
  }

  // 待機室・対戦画面のスライド開閉（DMと同じ .33s のぬるっと・2026-11-25 おぎ）
  let roomCloseTimer = null;
  let gameCloseTimer = null;
  let endReturnTimer = null; // 結果画面の自動ロビー帰還カウントダウン
  let demoCdTimer = null; // 結果デモ用カウントダウン表示（見た目だけ）
  let demoPhaseTimer = null; // 結果デモの集計中→確定の遷移タイマー
  let demoTickTimer = null; // 逆転回答デモの制限時間表示用タイマー
  function slideInScreen(el) {
    el.classList.remove('hidden');
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('open')));
    } else {
      el.classList.add('open');
    }
  }

  function openRoomScreen(detail) {
    state.roomId = detail.id;
    state.roomDetail = detail;
    state.roomTitle = detail.title;
    rememberUsers(detail.members ?? []);
    closeDm();
    closeGameScreen();
    clearTimeout(roomCloseTimer);
    slideInScreen($('room-screen'));
    updateCreateBar();
    renderRoomScreen();
    heartbeatNow(detail.id);
    stopRoomPoll();
    state.roomPoll = setInterval(pollRoom, 1200);
  }
  function closeRoomScreen() {
    stopRoomPoll();
    state.roomId = null;
    state.roomDetail = null;
    const s = $('room-screen');
    s.classList.remove('open');
    clearTimeout(roomCloseTimer);
    roomCloseTimer = setTimeout(() => {
      s.classList.add('hidden');
      updateCreateBar();
    }, 340);
    updateCreateBar();
  }
  // 生存信号はアプリが表に出ている間だけ送る（2026-11-28 おぎ決定：
  // 最小化したら一定時間でセッションが切れる。裏に回ったままの
  // ハートビート継続は「いること」にしない）
  function heartbeatNow(roomId) {
    if (document.hidden) return;
    DATA.heartbeat(roomId).catch(() => {});
  }
  function stopRoomPoll() {
    if (state.roomPoll) { clearInterval(state.roomPoll); state.roomPoll = null; }
  }
  async function pollRoom() {
    if (!state.roomId || state.gameId) return;
    // 生存信号（対戦中の離脱判定に使う。先に送ってから状態を取得する）
    heartbeatNow(state.roomId);
    const wasLobby = state.roomDetail?.status === 'lobby';
    const wasMember = !!state.roomDetail?.isMember;
    const wasHost = !!state.roomDetail?.isHost;
    try {
      const detail = await DATA.getRoom(state.roomId);
      // キック／終了の検知：参加していたのに参加でなくなっていたら、
      // 空の待機室を表示し続けずロビーへ戻す（2026-11-27 おぎ実機報告：
      // キックされた側が0人の部屋画面に取り残された）。
      // 自分の心拍は取得前に送っているので、表に出ている本人は巡回掃除で
      // 消されない。ここに来るのはキック・マスター自動交代・裏に回って
      // 心拍が止まったまま掃除された場合
      if (wasMember && detail.status === 'closed') {
        closeRoomScreen();
        refreshRooms();
        toast('ルームは終了しました');
        return;
      }
      if (wasMember && !detail.isMember && detail.status === 'lobby') {
        closeRoomScreen();
        refreshRooms();
        // 自分がマスターだったのに外れた場合はマスター交代（開始しなかった
        // ことによる自動交代＝0063、または離席によるゴースト掃除＝0062）。
        // 理由は断定せず、交代の事実だけを伝える（自動交代のときは理由を
        // 説明するシステムDMが別途届く）
        toast(wasHost ? 'マスターを交代しました' : 'マスターにキックされました');
        return;
      }
      state.roomDetail = detail;
      rememberUsers(detail.members ?? []);
      renderRoomScreen();
      // 待機中に開始したら、そのまま対戦画面へ
      if (wasLobby && detail.status === 'playing' && detail.currentGame) {
        openGameScreen(detail.currentGame.gameId);
      }
    } catch { /* 一過性の失敗は次回ポーリングで回復 */ }
  }

  function renderRoomScreen() {
    const d = state.roomDetail;
    if (!d) return;
    $('room-screen-title').textContent = d.title;
    $('room-screen-count').textContent = `${d.players}/${d.capacity}人`;
    const tags = $('room-screen-tags');
    tags.innerHTML = '';
    const addTag = (cls, text) => {
      const s = document.createElement('span');
      s.className = `tag ${cls}`;
      s.textContent = text;
      tags.appendChild(s);
    };
    const addTagHtml = (cls, html) => {
      const s = document.createElement('span');
      s.className = `tag ${cls}`;
      s.innerHTML = html;
      tags.appendChild(s);
    };
    if (d.isPrivate) addTagHtml('tag-private', `${IC.lock} 非公開`);
    else addTag('tag-public', '公開');
    addTagHtml('tag-genre', d.genre ? `${IC.tag} ジャンル：${d.genre}` : `${IC.dice} ジャンル：おまかせ`);
    if (d.beginner) addTagHtml('tag-beginner', `${IC.wakaba} 初心者歓迎`);
    addTag('tag-public', d.reversalEnabled ? '逆転回答あり' : '逆転回答なし');
    if (d.status === 'playing') addTag('tag-private', '対戦中');

    // 席は上部グリッド（4列）に番号順。空き枠は「空席」で出す
    const grid = $('room-members');
    grid.innerHTML = '';
    const iAmHost = d.hostId === state.me.id;
    for (let i = 0; i < d.capacity; i++) {
      const m = d.members[i];
      if (!m) {
        grid.appendChild(slotEl({ no: i + 1, empty: true }));
        continue;
      }
      // マスターは待機室でメンバーをキックできる（自分と対戦中は不可）
      const kickable = iAmHost && d.status === 'lobby' && !m.isHost && m.id !== state.me.id;
      grid.appendChild(slotEl({
        no: i + 1,
        user: m,
        ready: d.status === 'lobby' && !m.isHost && !!m.ready,
        isHost: !!m.isHost,
        kick: kickable && !m.inResult ? { id: m.id, name: m.name } : null,
        inResult: m.id !== state.me.id && !!m.inResult,
        onTap: m.id !== state.me.id ? () => openUserProfile(m) : null,
      }));
    }

    // 開始フロー（2026-11-24 おぎ最終決定）：開始条件＝満室＋
    // マスター以外の全員が「準備OK！」＋マスターが「ゲームスタート！」。
    // 全員が押さないと開始できない
    const meMember = d.members.find((m) => m.id === state.me.id);
    const readyBtn = $('btn-ready');
    const startBtn = $('btn-start-game');
    const enterBtn = $('btn-enter-game');
    readyBtn.classList.add('hidden');
    startBtn.classList.add('hidden');
    enterBtn.classList.add('hidden');
    const full = d.players >= d.capacity;
    const notReadyCount = d.members.filter((m) => !m.isHost && !m.ready).length;
    const allReady = full && notReadyCount === 0;
    let note = '';
    if (d.status === 'playing') {
      enterBtn.classList.remove('hidden');
      note = '対戦が始まっています';
    } else if (meMember && iAmHost) {
      startBtn.classList.remove('hidden');
      startBtn.disabled = !allReady;
      note = !full
        ? `あと${d.capacity - d.players}人集まると満室です（${d.players}/${d.capacity}人）`
        : !allReady
          ? `満室！あと${notReadyCount}人の準備OKを待っています`
          : 'ゲームをスタートしてください！';
    } else if (meMember) {
      readyBtn.classList.remove('hidden');
      readyBtn.textContent = meMember.ready ? '準備OK済み（タップで取消）' : '準備OK！';
      note = !full
        ? `あと${d.capacity - d.players}人集まると満室です（${d.players}/${d.capacity}人）`
        : !allReady
          ? `満室！あと${notReadyCount}人の準備OKを待っています`
          : 'マスターの開始を待っています';
    } else {
      note = 'このルームにはまだ参加していません';
    }
    $('room-status-note').textContent = note;

    // 待機室チャット（対戦中は隠す。ゲーム間の雑談は待機室に戻ってから）
    const inLobby = d.status === 'lobby';
    $('room-chat-messages').classList.toggle('hidden', !inLobby);
    $('room-chat-input-row').classList.toggle('hidden', !inLobby);
    if (inLobby) renderRoomChat(d);

    // 「友達を招待」導線は待機中かつ自分がメンバーのときだけ出す
    $('btn-invite').classList.toggle('hidden', !(inLobby && meMember));
  }

  // 待機室チャットの描画（本編と同じLINE式：他者は左・自分は右、
  // 名前の左にプレイヤー番号バッジ）
  function renderRoomChat(d) {
    if (msgPressActive) return; // 長押し中は吹き出しを作り替えない
    const scrollBefore = captureScroll($('room-chat-messages'));
    const inner = $('room-chat-msgs-inner');
    inner.innerHTML = '';
    const msgs = d.roomMessages ?? [];
    if (!msgs.length) {
      const p = document.createElement('p');
      p.className = 'room-chat-empty';
      p.textContent = 'まだ発言がありません。';
      inner.appendChild(p);
      return;
    }
    const memberOf = (id) => d.members.find((m) => m.id === id);
    for (const m of msgs) {
      if (m.kind === 'system') {
        const log = document.createElement('div');
        log.className = 'game-system-log';
        log.textContent = m.body;
        inner.appendChild(log);
        continue;
      }
      const mine = m.from === state.me.id;
      const sender = memberOf(m.from);
      const row = document.createElement('div');
      row.className = `game-msg-row${mine ? ' mine' : ''}`;
      const nameEl = document.createElement('span');
      nameEl.className = 'game-msg-sender';
      const nb = sender ? noBadge(sender.no) : null;
      if (nb) nameEl.appendChild(nb);
      nameEl.appendChild(document.createTextNode(
        sender?.name ?? state.users.get(m.from)?.name ?? 'プレイヤー'));
      const bubble = document.createElement('div');
      bubble.className = `dm-msg${mine ? ' mine' : ''}`;
      bubble.textContent = m.body;
      attachMsgPress(bubble, {
        kind: m.game ? 'game_message' : 'room_message', ref: m.id, userId: m.from, body: m.body, mine,
        name: sender?.name ?? state.users.get(m.from)?.name ?? '',
      });
      row.append(nameEl, bubble);
      inner.appendChild(row);
    }
    settleScroll(roomFollow, $('room-chat-messages'), scrollBefore);
  }

  // ログの自動追尾（待機室・対戦画面・DM共通の考え方）：
  // 「下端から60px以内＝追尾中」。上へスクロールしたら（scrollTopが
  // 減ったら）追尾を切り、再描画でも同じ位置を保つ。小さいスクロール
  // でも引き戻さない（2026-11-25 おぎ実機指摘）。キーボードで枠が
  // 縮んだだけでは scrollTop は減らないので追尾は切れず、resize時に
  // 下端へ戻す（fitPhoneToViewport 参照）
  const FOLLOW_LIMIT = 60;
  const scrollFollowers = [];
  // 「最新へ」専用の滑らかスクロール。ブラウザ任せの smooth は
  // 再描画やタイマー処理で中断・瞬間移動しやすいので、自前アニメで
  // 一定時間かけて着地させる。途中でユーザーが掴んだら中止する
  function animateToBottom(box, st, update) {
    if (typeof requestAnimationFrame !== 'function') {
      box.scrollTop = box.scrollHeight;
      st._lastTop = box.scrollTop;
      update();
      return;
    }
    if (st._anim) cancelAnimationFrame(st._anim);
    const startTop = box.scrollTop;
    const start = performance.now();
    const DURATION = 460;
    st.animating = true;
    const step = (now) => {
      if (!st.follow) { st.animating = false; st._anim = null; update(); return; }
      const t = Math.min(1, (now - start) / DURATION);
      const target = Math.max(0, box.scrollHeight - box.clientHeight);
      const eased = 1 - Math.pow(1 - t, 3);
      box.scrollTop = startTop + (target - startTop) * eased;
      st._lastTop = box.scrollTop;
      if (t < 1) {
        st._anim = requestAnimationFrame(step);
      } else {
        st.animating = false;
        st._anim = null;
        box.scrollTop = box.scrollHeight;
        st._lastTop = box.scrollTop;
        update();
      }
    };
    st._anim = requestAnimationFrame(step);
  }
  function cancelBottomAnim(box, st) {
    if (st.animating && box.scrollTop < st._lastTop - 2) {
      cancelAnimationFrame(st._anim);
      st.animating = false;
      st._anim = null;
      st.follow = false;
    }
  }
  function makeScrollFollow(boxId, btnId) {
    const box = $(boxId);
    const btn = $(btnId);
    const ctl = { follow: true, box, _lastTop: box.scrollTop };
    const update = () => {
      cancelBottomAnim(box, ctl);
      const away = awayFromBottom(box);
      if (away <= FOLLOW_LIMIT) ctl.follow = true;
      else if (box.scrollTop < ctl._lastTop - 1) ctl.follow = false;
      ctl._lastTop = box.scrollTop;
      btn.classList.toggle('hidden', !(away > FOLLOW_LIMIT && !ctl.follow));
    };
    box.addEventListener('scroll', update, { passive: true });
    btn.addEventListener('click', () => {
      ctl.follow = true;
      animateToBottom(box, ctl, update);
    });
    ctl.update = update;
    scrollFollowers.push(ctl);
    return ctl;
  }
  // 再描画（ポーリング）後の位置決め：追尾中なら最下部へ。
  // 追尾していない（上を読んでいる）人だけ、描画前と同じ位置に戻す。
  // ※追尾を先に見ること。「最新へ」のスムーズスクロール中に再描画が
  // 来ると、移動途中の位置で固定されてしまう事故があった
  function settleScroll(ctl, box, before) {
    // 「最新へ」のアニメーション中は位置決めをアニメ側に任せる
    if (ctl && ctl.animating) return;
    if (ctl && ctl.follow) {
      box.scrollTop = box.scrollHeight;
      ctl._lastTop = box.scrollTop;
      ctl.update();
      return;
    }
    if (before && before.away > FOLLOW_LIMIT) {
      box.scrollTop = Math.min(before.top, Math.max(0, box.scrollHeight - box.clientHeight));
      if (ctl) {
        ctl.follow = false;
        ctl._lastTop = box.scrollTop;
        ctl.update();
      }
      return;
    }
    box.scrollTop = box.scrollHeight;
    if (ctl) ctl.update();
  }
  function awayFromBottom(box) {
    return box.scrollHeight - box.scrollTop - box.clientHeight;
  }
  function captureScroll(box) {
    return { top: box.scrollTop, away: awayFromBottom(box) };
  }
  let roomFollow = null;
  let gameFollow = null;

  async function kickMember(targetId, targetName) {
    if (!state.roomDetail) return;
    try {
      await DATA.kickMember(state.roomDetail.id, targetId);
      toast(`${targetName}さんをキックしました`);
      state.roomDetail = await DATA.getRoom(state.roomDetail.id);
      renderRoomScreen();
    } catch (e) { toastError(e); }
  }

  async function sendRoomMessage() {
    if (!state.roomDetail) return;
    const input = $('room-chat-input');
    if (!input.value.trim()) return;
    try {
      await DATA.postRoomMessage(state.roomDetail.id, input.value);
      input.value = '';
      // 自分の発言は必ず最新位置で見る（上を読んでいても送信したら
      // 末尾へ戻す。2026-11-27 おぎ実機指摘）
      if (roomFollow) roomFollow.follow = true;
      state.roomDetail = await DATA.getRoom(state.roomDetail.id);
      renderRoomScreen();
    } catch (e) { toastError(e); }
  }

  // ---------- 友達を招待（DM招待カードの発行） ----------
  // 待機室からフレンドを選んで、そのフレンドとの DM に招待カードを
  // 送る。発行はサーバー RPC（kl_send_invite）経由で、メンバー確認・
  // フレンド確認はサーバー側で行われる。非公開ルームは招待DMそのものが
  // 入室資格になる（パスワード廃止・2026-11-25 おぎ）。
  async function openInviteModal() {
    const d = state.roomDetail;
    if (!d) return;
    $('invite-room-title').textContent = d.title;
    const list = $('invite-friend-list');
    list.innerHTML = '';
    let friends;
    try {
      friends = await DATA.listFriends();
    } catch (e) { toastError(e); return; }
    rememberUsers(friends);
    $('invite-empty').classList.toggle('hidden', friends.length > 0);
    for (const f of friends) {
      const btn = smallBtn('招待する', 'mini-btn primary', async () => {
        try {
          await DATA.sendInvite(f.id, d.id);
          btn.disabled = true;
          btn.textContent = '送信済み';
          toast(`${f.name}さんに招待を送りました`);
          renderTalkList();
        } catch (e) { toastError(e); }
      });
      list.appendChild(userRow(f, [btn], { online: true }));
    }
    openModal('modal-invite');
  }

  // ---------- 対戦画面 ----------
  // 無発言警告（2026-11-24 おぎ追加指摘）：話し合いフェーズで自分の
  // 発言が0件のまま残り時間がこの秒数を切ったら、本人の画面だけに
  // 警告バナーを出す。条件・文言の調整はこの2定数で。
  const AFK_WARNING_REMAIN_SEC = 60;
  // 【9】発言ゼロ＋未投票＝一発退室ルールの予告文言（おぎ指定の文言どおり）
  const AFK_WARNING_TEXT = '⚠️ まだ発言がありません。このまま発言も投票もないと、強制退室になります';
  const PHASE_LABEL = {
    intro: '🤝 挨拶タイム',
    discussion: '💬 話し合い',
    voting: '🗳️ 投票タイム',
    reversal: '逆転回答',
    result: '⏳ 結果集計中',
    done: '🏁 終了',
  };
  const REASON_TEXT = {
    no_votes: '誰にも票が入らず、ウルフの勝ち',
    tie: '同票が続いて、ウルフの勝ち',
    citizen_exiled: '市民が追放されて、ウルフの勝ち',
    wolf_exiled: 'ウルフを追放！市民の勝ち',
    reversal: '逆転回答で決着！',
    aborted: '対戦が中断されました',
  };

  function openGameScreen(gameId) {
    state.gameId = gameId;
    state.gameView = null;
    state.signaledVersion = -1;
    stopRoomPoll();
    clearTimeout(gameCloseTimer);
    slideInScreen($('game-screen'));
    updateCreateBar();
    stopGamePoll();
    state.gamePoll = setInterval(pollGame, 600);
    pollGame();
  }
  function closeGameScreen() {
    stopEndReturnCountdown();
    if (demoCdTimer) { clearInterval(demoCdTimer); demoCdTimer = null; }
    if (demoPhaseTimer) { clearTimeout(demoPhaseTimer); demoPhaseTimer = null; }
    if (demoTickTimer) { clearInterval(demoTickTimer); demoTickTimer = null; }
    stopConfetti();
    stopGamePoll();
    state.gameId = null;
    state.gameView = null;
    const s = $('game-screen');
    s.classList.remove('open');
    clearTimeout(gameCloseTimer);
    gameCloseTimer = setTimeout(() => {
      s.classList.add('hidden');
      updateCreateBar();
    }, 340);
    updateCreateBar();
  }
  function stopGamePoll() {
    if (state.gamePoll) { clearInterval(state.gamePoll); state.gamePoll = null; }
  }

  async function pollGame() {
    if (!state.gameId) return;
    // 生存信号（離脱判定用。取得より先に送り、自分の途絶と誤判定しない）
    if (state.roomId) heartbeatNow(state.roomId);
    try {
      const view = await DATA.getGameView(state.gameId);
      state.gameView = view;
      rememberUsers(view.players);
      renderGame();
      maybeSignalAdvance(view);
      // ゲーム単位制：ゲームが終わったら終了パネルを出す
      // （result の表示が終わり phase=done になってから）
      if (view.phase === 'done'
        && (view.setStatus === 'finished' || view.setStatus === 'terminated')) {
        showEndPanel(view);
        refreshPenalty();
      }
    } catch { /* 一過性の失敗は次回ポーリングで回復 */ }
  }

  // フェーズ終了の合図：締め切り到達 or 投票が全員そろったら
  // 1フェーズにつき1回だけ ww_advance を送る（サーバー側も冪等）
  async function maybeSignalAdvance(view) {
    if (view.phase === 'done') return;
    const allVoted = view.phase === 'voting' && view.votesCast >= view.playerCount;
    const expired = view.phaseDeadlineMs != null && Date.now() >= view.phaseDeadlineMs;
    if (!allVoted && !expired) return;
    if (state.signaledVersion === view.phaseVersion) return;
    state.signaledVersion = view.phaseVersion;
    try {
      await DATA.advanceGame(view.gameId, view.phaseVersion);
      pollGame();
    } catch { /* 合図が届かなくても見回り（sweep）が拾う */ }
  }

  function renderGame() {
    const v = state.gameView;
    if (!v) return;
    $('game-title').textContent = state.roomTitle ?? 'ことば人狼';
    const timer = $('game-timer');
    let remain = null;
    if (v.phaseDeadlineMs == null) {
      timer.textContent = '--:--';
      timer.classList.remove('urgent');
    } else {
      remain = Math.max(0, Math.ceil((v.phaseDeadlineMs - Date.now()) / 1000));
      timer.textContent = `${Math.floor(remain / 60)}:${String(remain % 60).padStart(2, '0')}`;
      timer.classList.toggle('urgent', remain <= 10);
    }
    // 終了（done）では制限時間タイマーを隠す：止まった数字が別の
    // タイマーに見えて紛らわしいため（2026-11-26 おぎ）
    timer.classList.toggle('hidden', v.phase === 'done');
    const closed = remain !== null && remain <= 0 && v.phase !== 'done';
    // 補足（あと○秒など）は（）をやめて小さい文字で別要素に。
    // 行に収まらない時はジャンルが2行目に回る（おぎ指定）
    let label = PHASE_LABEL[v.phase] ?? v.phase;
    let note = '';
    // 開始待機（挨拶タイム）：お題はまだ出さない。残り秒数を出す
    if (v.phase === 'intro') {
      note = remain !== null
        ? `あと${remain}秒でお題が出ます…`
        : 'まもなくお題が出ます…';
    }
    if (v.phase === 'discussion' && v.extended) note = '同票で延長中';
    if (v.phase === 'voting') note = `${v.votesCast}/${v.playerCount}人 投票済み`;
    $('game-phase-label').textContent = label;
    const noteEl = $('game-phase-note');
    noteEl.textContent = note;
    noteEl.classList.toggle('hidden', !note);

    // ジャンル：全員に公開（挨拶〜結果まで常時表示。ペアは同ジャンル
    // 同士なので正体はバレない）
    const hasGenre = !!v.category;
    $('game-genre-line').classList.toggle('hidden', !hasGenre);
    if (hasGenre) $('game-genre-name').textContent = v.category;

    // お題カード：結果発表までは「自分のお題だけ」を出す
    const showTopic = v.phase !== 'result' && v.phase !== 'done' && !!v.myTopic;
    $('game-topic-card').classList.toggle('hidden', !showTopic);
    if (showTopic) $('game-my-topic').textContent = v.myTopic;

    // 参加者の席列：出すのは挨拶・話し合いのみ。投票（選択肢と
    // 重複）・逆転回答・結果発表（結果リストが全員分を出す）では
    // 冗長なので隠す（2026-11-24 おぎ判断）
    const showPlayers = v.phase === 'intro' || v.phase === 'discussion';
    $('game-frame').classList.toggle('players-off', !showPlayers);

    // 参加者（待機室と同じ上部グリッド）
    const gl = $('game-slots');
    gl.innerHTML = '';
    v.players.forEach((p, i) => {
      gl.appendChild(slotEl({ no: p.no ?? i + 1, user: p }));
    });

    // 発言（下端寄せ）。長押し中は吹き出しを作り替えない
    const nameOf = (id) => v.players.find((p) => p.id === id)?.name ?? 'プレイヤー';
    const gameScrollBefore = msgPressActive ? null : captureScroll($('game-messages'));
    const inner = $('game-msgs-inner');
    if (!msgPressActive) inner.innerHTML = '';
    for (const m of msgPressActive ? [] : v.messages) {
      if (m.kind === 'system') {
        const log = document.createElement('div');
        log.className = 'game-system-log';
        log.textContent = m.body;
        inner.appendChild(log);
        continue;
      }
      const mine = m.from === state.me.id;
      const row = document.createElement('div');
      row.className = `game-msg-row${mine ? ' mine' : ''}`;
      const sender = document.createElement('span');
      sender.className = 'game-msg-sender';
      const senderPlayer = v.players.find((p) => p.id === m.from);
      const snb = senderPlayer ? noBadge(senderPlayer.no) : null;
      if (snb) sender.appendChild(snb);
      sender.appendChild(document.createTextNode(nameOf(m.from)));
      const bubble = document.createElement('div');
      bubble.className = `dm-msg${mine ? ' mine' : ''}`;
      bubble.textContent = m.body;
      attachMsgPress(bubble, {
        kind: m.room ? 'room_message' : 'game_message', ref: m.id, userId: m.from, body: m.body, mine,
        name: nameOf(m.from),
      });
      row.append(sender, bubble);
      inner.appendChild(row);
    }
    if (!msgPressActive) settleScroll(gameFollow, $('game-messages'), gameScrollBefore);

    // 無発言警告：判定はサーバー時刻基準の残り秒数（phaseRemainSec）と
    // 自分の発言数（myMessageCount）で行う。ビューに無い場合は手元の
    // メッセージと表示用タイマーから補う
    const myCount = v.myMessageCount
      ?? v.messages.filter((m) => m.kind !== 'system' && m.from === state.me.id).length;
    const remainSec = v.phaseRemainSec ?? remain;
    const showAfk = v.phase === 'discussion' && myCount === 0
      && remainSec !== null && remainSec < AFK_WARNING_REMAIN_SEC;
    const afk = $('game-afk-warning');
    afk.textContent = AFK_WARNING_TEXT;
    afk.classList.toggle('hidden', !showAfk);

    // 入力欄：話せるフェーズだけ。締め切りを過ぎたらUIも締める
    // 挨拶タイム（intro）もチャットは使える（お題はまだ出ていない）
    const canPost = v.phase === 'intro' || v.phase === 'discussion';
    $('game-input-row').classList.toggle('hidden', !canPost);
    $('game-input').disabled = closed;
    $('game-send').disabled = closed;
    $('game-input').placeholder = closed
      ? '締め切りました'
      : v.phase === 'intro'
        ? '挨拶してみよう（お題はまだ出ていません）'
        : 'お題について話そう（200文字まで）';

    // 投票パネル
    $('game-vote-panel').classList.toggle('hidden', v.phase !== 'voting');
    if (v.phase === 'voting') {
      const list = $('game-vote-list');
      list.innerHTML = '';
      const voted = v.myVote !== undefined;
      for (const p of v.players) {
        if (p.id === state.me.id) continue;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `vote-btn${v.myVote === p.id ? ' selected' : ''}`;
        b.dataset.targetId = p.id;
        b.disabled = voted || closed;
        const nm = document.createElement('span');
        nm.textContent = p.name;
        const vnb = noBadge(p.no);
        if (vnb) b.append(avatarSpan(p, 'avatar-sm'), vnb, nm);
        else b.append(avatarSpan(p, 'avatar-sm'), nm);
        b.addEventListener('click', () => castVote(p.id));
        list.appendChild(b);
      }
      $('game-vote-state').textContent = voted
        ? (v.myVote === null
          ? 'スルーしました。みんなの投票を待っています'
          : '投票しました。みんなの投票を待っています')
        : `${v.votesCast}/${v.playerCount}人 が投票済み`;
    }

    // 逆転回答パネル：回答するウルフ本人だけに出す。それ以外の人は
    // 集計中画面で待つ（結果は確定してから1回だけ出す。2026-11-26 おぎ）
    $('game-reversal-panel').classList.toggle('hidden', !(v.phase === 'reversal' && v.reversalChoices));
    if (v.phase === 'reversal') {
      const choices = $('game-reversal-choices');
      choices.innerHTML = '';
      if (v.reversalChoices) {
        $('game-reversal-text').innerHTML =
          '<span class="reversal-title">あなたがウルフでした！</span>正体がバレましたが、市民のお題を当てれば勝ち';
        for (const c of v.reversalChoices) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'reversal-choice';
          b.textContent = c;
          b.disabled = closed;
          b.addEventListener('click', () => submitReversal(c));
          choices.appendChild(b);
        }
      } else {
        const exiled = v.players.find((p) => p.id === v.exiledId);
        $('game-reversal-text').textContent =
          `${exiled ? nameWithNo(exiled) : 'ウルフ'}さんが逆転回答中…`;
      }
    }

    // 結果パネル：確定（done）してから1回だけ出す。それまでは集計中
    // 画面で待ち、速報→確定の2段階表示にしない（2026-11-26 おぎ）
    const showResult = v.phase === 'done';
    $('game-result-panel').classList.toggle('hidden', !showResult);
    if (showResult && v.winner) {
      renderGameResult(v);
      if (v.winner === 'wolves' && v.winReason === 'reversal') maybeShowCutin(v);
      else maybeConfetti(v);
    }
    const showTally = v.phase === 'result'
      || (v.phase === 'reversal' && !v.reversalChoices);
    $('game-tally-panel').classList.toggle('hidden', !showTally);
    $('game-end-actions').classList.toggle('hidden', state.endShownGameId !== v.gameId);
  }

  function renderGameResult(v) {
    const mine = (v.reveal ?? []).find((r) => r.id === state.me.id);
    const banner = $('game-result-banner');
    // 逆転回答で勝ったときは専用バナー＋赤枠にする（2026-11-26 おぎ）
    const reversalWin = v.winner === 'wolves' && v.winReason === 'reversal';
    banner.className = `result-banner ${mine?.won ? 'win' : 'lose'}${reversalWin ? ' reversal' : ''}`;
    banner.textContent = reversalWin
      ? '🐺 逆転回答で勝利！'
      : v.winner === 'wolves'
        ? '🐺 ウルフ陣営の勝ち！'
        : '🙌 市民陣営の勝ち！';
    // 説明文は2行に分ける（2026-11-24 おぎ）：
    // 1行目＝決着理由（逆転回答の結果を含む）、2行目＝お題開示
    const lines = [];
    let line1 = REASON_TEXT[v.winReason] ?? '';
    if (v.winReason === 'reversal' && v.reversalOutcome?.correct) {
      // 逆転成功：誰が何を当てたかを1行目に（勝敗はバナーが担う）
      const answererId = v.exiledId ?? (v.reveal ?? []).find((r) => r.isWolf)?.id;
      const answerer = v.players.find((p) => p.id === answererId);
      line1 = `${answerer?.name ?? 'ウルフ'}さんが市民のお題「${v.topicPair?.citizen ?? ''}」を当てた！`;
    } else if (v.reversalOutcome?.timedOut) line1 += '／逆転回答は時間切れ';
    else if (v.reversalOutcome?.attempted) {
      line1 += `／逆転回答は${v.reversalOutcome.correct ? '成功！' : '失敗'}`;
    }
    if (line1) lines.push(line1);
    if (v.topicPair) {
      lines.push(`お題：市民「${v.topicPair.citizen}」・ウルフ「${v.topicPair.wolf}」`);
    }
    const detailEl = $('game-result-detail');
    detailEl.innerHTML = '';
    for (const line of lines) {
      const d = document.createElement('div');
      d.textContent = line;
      detailEl.appendChild(d);
    }
    // プレイヤーはアイコンの並びで出す（2026-11-25 おぎ手描きレイアウト）：
    // アイコン右角にプレゼントバッジ（タップでそのままギフト）、
    // セル自体のタップで「ギフトを送る」ボタンの宛先を選ぶ
    if (state.resultGiftGameId !== v.gameId) {
      state.resultGiftGameId = v.gameId;
      state.resultGiftTarget = null;
    }
    const rl = $('game-reveal-list');
    rl.innerHTML = '';
    for (const r of v.reveal ?? []) {
      const p = v.players.find((x) => x.id === r.id);
      if (!p) continue;
      const cell = document.createElement('div');
      cell.className = `reveal-cell${state.resultGiftTarget === r.id ? ' selected' : ''}`;
      const wrap = document.createElement('span');
      wrap.className = 'result-avatar-wrap';
      wrap.appendChild(avatarSpan(p, 'avatar-md'));
      if (r.id !== state.me.id) {
        const gb = document.createElement('button');
        gb.type = 'button';
        gb.className = 'result-gift-badge';
        gb.setAttribute('aria-label', `${p.name}さんにギフトを送る`);
        gb.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12v10H4V12"/><rect x="2" y="7" width="20" height="5"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>';
        gb.addEventListener('click', (ev) => { ev.stopPropagation(); openGift(p); });
        wrap.appendChild(gb);
        cell.addEventListener('click', () => {
          state.resultGiftTarget = r.id;
          renderGameResult(v);
        });
      }
      const nmLine = document.createElement('div');
      nmLine.className = 'reveal-nameline';
      const rnb = noBadge(p.no);
      if (rnb) nmLine.appendChild(rnb);
      const nm = document.createElement('span');
      nm.className = 'reveal-name';
      nm.textContent = p.name;
      nmLine.appendChild(nm);
      const role = document.createElement('div');
      role.className = `reveal-role ${r.isWolf ? 'wolf' : 'citizen'}`;
      role.textContent = r.isWolf ? 'ウルフ' : '市民';
      cell.append(wrap, nmLine, role);
      rl.appendChild(cell);
    }
    // 「ギフトを送る」ボタンのラベルは選択中の宛先に追随する
    const cta = $('btn-result-gift');
    const target = (v.reveal ?? []).find((r) => r.id === state.resultGiftTarget);
    const targetPlayer = target ? v.players.find((x) => x.id === target.id) : null;
    cta.textContent = targetPlayer ? `${targetPlayer.name}さんにギフトを送る` : 'ギフトを送る';
  }

  // 逆転成功カットイン：確定した瞬間に1回だけ、結果ポップアップの上へ
  // 赤い帯を流す（2026-11-26 おぎ）。操作は塞がない（pointer-events: none）
  function maybeShowCutin(v) {
    if (state.cutinShownGameId === v.gameId) return;
    state.cutinShownGameId = v.gameId;
    const el = $('game-cutin');
    el.classList.remove('hidden', 'play');
    void el.offsetWidth; // アニメーションを最初から再生させる
    el.classList.add('play');
    setTimeout(() => { el.classList.add('hidden'); el.classList.remove('play'); }, 2150);
  }

  // 紙吹雪：市民の勝ち／通常のウルフの勝ちで1回だけ、下から勢いよく
  // 上がって落ちてくる（2026-11-26 おぎ）。逆転勝ちはカットイン担当、
  // 強制終了（terminated）は対象外
  let confettiRaf = null;
  function maybeConfetti(v) {
    if (state.confettiShownGameId === v.gameId) return;
    const celebrate = v.setStatus !== 'terminated'
      && (v.winner === 'citizens' || (v.winner === 'wolves' && v.winReason !== 'reversal'));
    if (!celebrate) return;
    state.confettiShownGameId = v.gameId;
    fireConfetti();
  }
  function fireConfetti() {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const cv = $('confetti-canvas');
    if (!cv) return;
    const ctx = cv.getContext?.('2d');
    if (!ctx) return; // 描画できない環境では何もしない
    const W = cv.width = window.innerWidth;
    const H = cv.height = window.innerHeight;
    cv.classList.remove('hidden');
    const COLORS = ['#0098e4', '#00c2a8', '#ffd93d', '#ff8fa3', '#b388ff', '#ffffff'];
    const pieces = Array.from({ length: 110 }, () => ({
      x: Math.random() * W,
      y: H + 12 + Math.random() * H * 0.25,
      vx: (Math.random() - 0.5) * 130,
      vy: -(H * (0.95 + Math.random() * 0.55)),
      w: 6 + Math.random() * 6, h: 8 + Math.random() * 8,
      rot: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 12,
      color: COLORS[(Math.random() * COLORS.length) | 0],
      circle: Math.random() < 0.3,
    }));
    const GRAV = H * 1.9; // px/s^2：勢いよく上がって、ふわりと落ちる
    let last = performance.now();
    const t0 = last;
    if (confettiRaf) cancelAnimationFrame(confettiRaf);
    const tick = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      ctx.clearRect(0, 0, W, H);
      let alive = false;
      for (const p of pieces) {
        p.vy += GRAV * dt;
        p.vx *= (1 - 0.35 * dt);
        p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.vr * dt;
        if (p.y >= H + 24) continue;
        alive = true;
        const fade = p.y > H * 0.82 ? Math.max(0, 1 - (p.y - H * 0.82) / (H * 0.18)) : 1;
        ctx.save();
        ctx.globalAlpha = fade;
        ctx.translate(p.x, p.y); ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.circle) { ctx.beginPath(); ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2); ctx.fill(); }
        else ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * (0.3 + 0.7 * Math.abs(Math.sin(p.rot * 2))));
        ctx.restore();
      }
      if (alive && now - t0 < 4500) confettiRaf = requestAnimationFrame(tick);
      else { ctx.clearRect(0, 0, W, H); cv.classList.add('hidden'); confettiRaf = null; }
    };
    confettiRaf = requestAnimationFrame(tick);
  }
  function stopConfetti() {
    if (confettiRaf) { cancelAnimationFrame(confettiRaf); confettiRaf = null; }
    $('confetti-canvas')?.classList.add('hidden');
  }

  // ゲーム終了パネル（ゲーム単位制）：全員いったん待機室に戻る導線。
  // 強制退室された本人には「待機室に戻る」を出さない（もうメンバーではない）
  function showEndPanel(view) {
    if (state.endShownGameId === view.gameId) return;
    state.endShownGameId = view.gameId;
    const terminated = view.setStatus === 'terminated';
    const iWasRemoved = (view.terminatedUserIds ?? []).includes(state.me.id);
    $('game-end-note').textContent = !terminated
      ? 'おつかれさまでした！ルームに戻ると、また準備OKで次のゲームができます。'
      : iWasRemoved
        ? 'ルール違反のため強制退室となりました。'
        : 'ルール違反があったため、この対戦は終了しました。完了した勝敗は記録されています。';
    $('btn-end-towaiting').classList.toggle('hidden', iWasRemoved);
    $('game-end-actions').classList.remove('hidden');
    startEndReturnCountdown();
  }

  // 結果画面を開きっぱなしにしないため、制限時間で自動的にルームへ
  // 戻す（席はキープ＝「残る」概念）。モーダルを開いたまま放置される
  // と永遠に止まるため、カウントは止めない。時間は調整可能な定数
  const END_RETURN_SEC = 20;
  function startEndReturnCountdown() {
    stopEndReturnCountdown();
    let left = END_RETURN_SEC;
    const el = $('game-end-countdown');
    const paint = () => { el.innerHTML = `<span class="cd-num">${left}</span>秒後にルームに戻ります`; };
    el.classList.remove('hidden');
    paint();
    endReturnTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) { stopEndReturnCountdown(); autoReturnToRoom(); return; }
      paint();
    }, 1000);
  }
  function stopEndReturnCountdown() {
    if (endReturnTimer) { clearInterval(endReturnTimer); endReturnTimer = null; }
    $('game-end-countdown')?.classList.add('hidden');
  }
  async function autoReturnToRoom() {
    const roomId = state.gameView?.roomId ?? state.roomId;
    closeModal();
    closeGameScreen();
    state.endShownGameId = null;
    if (roomId) {
      try { openRoomScreen(await DATA.getRoom(roomId)); return; }
      catch { /* メンバーでなくなっていた場合はロビーへ */ }
    }
    closeRoomScreen();
    refreshRooms();
  }

  async function sendGameMessage() {
    const v = state.gameView;
    if (!v) return;
    const input = $('game-input');
    if (!input.value.trim()) return;
    // 無発言警告デモ：ローカルで発言を足し、警告が消える様子を見せる
    if (v.gameId === 'demo-afk') {
      v.messages = [...(v.messages ?? []),
        { id: `afk-${Date.now()}`, from: state.me.id, kind: 'chat', body: input.value, atMs: Date.now() }];
      v.myMessageCount = (v.myMessageCount ?? 0) + 1;
      input.value = '';
      if (gameFollow) gameFollow.follow = true;
      renderGame();
      return;
    }
    try {
      await DATA.postGameMessage(v.gameId, input.value);
      input.value = '';
      if (gameFollow) gameFollow.follow = true;
      pollGame();
    } catch (e) { toastError(e); }
  }
  async function castVote(targetId) {
    const v = state.gameView;
    if (!v) return;
    try {
      await DATA.castVote(v.gameId, targetId);
      pollGame();
    } catch (e) { toastError(e); }
  }
  async function submitReversal(choice) {
    const v = state.gameView;
    if (!v) return;
    if (v.gameId === 'demo-reversal') { demoReversalAnswer(choice); return; }
    try {
      await DATA.submitReversal(v.gameId, choice);
      pollGame();
    } catch (e) { toastError(e); }
  }

  // ---------- ルーム作成 ----------
  function createVisibility() {
    return document.querySelector('input[name="create-visibility"]:checked').value;
  }
  function refreshCreateError() {
    const isPrivate = createVisibility() === 'private';
    const need = isPrivate && state.coins < PRIVATE_ROOM_COST;
    $('create-error').classList.toggle('hidden', !need);
    $('btn-create-charge').classList.toggle('hidden', !need);
  }
  async function confirmCreate() {
    // ルーム名は1文字でも必須（おぎ決定）。空なら小さい赤文字で警告
    const title = $('create-title').value.trim();
    if (!title) {
      $('create-title-error').classList.remove('hidden');
      $('create-title').focus();
      return;
    }
    $('create-title-error').classList.add('hidden');
    const isPrivate = createVisibility() === 'private';
    if (isPrivate && state.coins < PRIVATE_ROOM_COST) {
      refreshCreateError();
      return;
    }
    const beginner = $('create-beginner').checked;
    const capacity = Number($('create-capacity').value) || 4;
    const genre = $('create-genre').value || null;
    // 一覧への反映は同期的に行う（従来の見た目の挙動を維持）
    const tempId = 'pending-' + Date.now();
    state.rooms.unshift({
      id: tempId, title, hostName: state.me.name, hostIcon: state.me.icon,
      hostIconKey: state.me.iconKey ?? null,
      hostBg: state.me.iconBg, isPrivate, beginner, players: 1, capacity,
      genre,
      status: 'lobby', isHost: true, isMember: true,
    });
    renderRooms();
    closeModal();
    try {
      const { room, coins } = await DATA.createRoom({
        title,
        isPrivate,
        beginner,
        capacity,
        genre,
        reversalEnabled: $('create-reversal').checked,
      });
      state.coins = coins;
      renderCoins();
      toast(isPrivate
        ? `非公開ルームを作りました（-${PRIVATE_ROOM_COST}コイン）`
        : 'ルームを作りました');
      await refreshRooms();
      openRoomScreen(room);
    } catch (e) {
      state.rooms = state.rooms.filter((r) => r.id !== tempId);
      renderRooms();
      if (e.code === 'INSUFFICIENT_COINS') {
        openModal('modal-create');
        refreshCreateError();
      }
      toastError(e);
    }
  }

  // ---------- 初期化 ----------
  let inited = false;
  // キーボードを開いたとき、画面全体がずるっと上にずれる対策
  // （2026-11-25 おぎ実機指摘）：ブラウザが入力欄を見せようとして
  // 表示領域ごとずらす機種では、見えている範囲に枠をぴったり合わせる。
  // レイアウト側が縮む機種（interactive-widget 対応）では何もしない
  function fitPhoneToViewport() {
    const vv = window.visualViewport;
    const phone = document.querySelector('.phone');
    if (!vv || !phone) return;
    if (window.innerHeight - vv.height > 80) {
      phone.style.height = `${vv.height}px`;
      phone.style.top = `${vv.offsetTop}px`;
      // キーボード表示中：席グリッドとお題を詰めて発言欄を確保する
      phone.classList.add('kb-open');
    } else {
      phone.style.height = '';
      phone.style.top = '';
      phone.classList.remove('kb-open');
    }
    // 枠が縮む・伸びる（キーボード開閉）でチャット欄の高さが変わる。
    // 追尾中の欄は下端に貼り直し、「最新へ」ボタンの誤表示を防ぐ
    requestAnimationFrame(() => {
      for (const ctl of scrollFollowers) {
        if (ctl.follow && !ctl.animating) ctl.box.scrollTop = ctl.box.scrollHeight;
        ctl.update();
      }
      if (dmFollow.follow && !dmFollow.animating) {
        const b = $('dm-messages');
        if (b) b.scrollTop = b.scrollHeight;
      }
      updateScrollBottomBtn();
    });
  }

  // --- ログイン画面（2026-11-26 新設／認証配線 2026-11-26） ---
  // Supabase 設定があり「未ログイン」が確定した状態（DATA.authState ===
  // 'signed-out'）では、Google ボタンは実 OAuth（Google へ遷移）、Apple
  // ボタンは「準備中」トースト。セッションがあれば画面自体を出さない。
  // 設定なし／判定不能のデモ（Sim）では従来どおりタップでそのまま入る
  // まっさら体験（?fresh=1）かどうか。設定の出入りボタンの出し分け用
  const IS_FRESH = (() => {
    try { return new URLSearchParams(location.search).has('fresh'); } catch { return false; }
  })();
  let loginBusy = false;
  // G24: デモ表示中は常時バナーで明示する。本番設定があるのに接続に
  // 失敗した状態（bootstrapError）は、デモを本物らしく見せず
  // 再読み込みを促す文面に変える
  function updateDemoBanner() {
    const banner = $('demo-banner');
    if (!banner) return;
    if (DATA.bootstrapError) {
      banner.textContent = 'サーバーに接続できませんでした。再読み込みしてください';
      banner.classList.remove('hidden');
    } else if (DATA.mode === 'sim') {
      banner.textContent = 'デモ表示中（サンプルデータです。記録は保存されません）';
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }
  function loginButtonLabels() {
    if (DATA.authState === 'signed-out') return ['Googleでログイン', 'Appleでログイン'];
    if (DATA.bootstrapError) return ['再読み込みする', '再読み込みする'];
    return ['デモではじめる', 'デモではじめる'];
  }
  function showLoginScreen() {
    loginBusy = false;
    $('btn-login-google').disabled = false;
    $('btn-login-apple').disabled = false;
    const [googleLabel, appleLabel] = loginButtonLabels();
    $('btn-login-google').querySelector('span').textContent = googleLabel;
    $('btn-login-apple').querySelector('span').textContent = appleLabel;
    $('login-screen').classList.remove('hidden', 'login-bye');
    updateDemoBanner();
  }
  function resetLoginButtons() {
    loginBusy = false;
    $('btn-login-google').disabled = false;
    $('btn-login-apple').disabled = false;
    const [googleLabel, appleLabel] = loginButtonLabels();
    $('btn-login-google').querySelector('span').textContent = googleLabel;
    $('btn-login-apple').querySelector('span').textContent = appleLabel;
  }
  async function doLogin(btn, provider) {
    // 接続失敗状態：デモへ入らせず再読み込みで回復を試みる（G24）
    if (DATA.bootstrapError) { location.reload(); return; }
    // 実認証モード：Google は本物の OAuth へ。Apple は提供開始まで準備中
    if (DATA.authState === 'signed-out') {
      if (provider === 'apple') { toast('Appleでログインは準備中です'); return; }
      if (loginBusy) return;
      loginBusy = true;
      $('btn-login-google').disabled = true;
      $('btn-login-apple').disabled = true;
      btn.querySelector('span').textContent = 'ログイン中…';
      try {
        await DATA.signInWithGoogle(); // 成功時は Google の画面へ遷移する
        resetLoginButtons(); // 遷移しなかった場合（想定外）の復帰
      } catch (e) {
        resetLoginButtons();
        toastError(e);
      }
      return;
    }
    if (loginBusy) return;
    loginBusy = true;
    $('btn-login-google').disabled = true;
    $('btn-login-apple').disabled = true;
    btn.querySelector('span').textContent = 'ログイン中…';
    setTimeout(() => {
      const scr = $('login-screen');
      scr.classList.add('login-bye');
      setTimeout(() => {
        scr.classList.add('hidden');
        scr.classList.remove('login-bye');
        loginBusy = false;
        pumpGiftNotify(); // ログイン中に保留したギフト通知を流す
        // ログイン前に出さずに後回しした名前セットアップをここで出す
        if (state.pendingNameSetup) {
          state.pendingNameSetup = false;
          state.openNameSetup?.();
        }
      }, 380);
    }, 650);
  }

  async function init() {
    // 二重初期化ガード（リスナーが二重登録されると、同意後の処理が
    // 2回目の closeModal で打ち消される等の事故になる）
    if (inited) return;
    inited = true;
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fitPhoneToViewport);
      window.visualViewport.addEventListener('scroll', fitPhoneToViewport);
    }
    roomFollow = makeScrollFollow('room-chat-messages', 'room-scroll-bottom');
    gameFollow = makeScrollFollow('game-messages', 'game-scroll-bottom');
    // 横スクロール帯（ギフト帯・オンラインの友達帯）の上で始めた縦スワイプは、
    // ブラウザが帯側に奪ってページが滑らなくなる（overflow のスクロール
    // コンテナが直交ジェスチャを吸う。touch-action でも救えないことを
    // 実機＋検証で確認済み 2026-11-27）。指の動きが縦優勢なら、帯のネイティブ
    // スクロールを止めて外側のスクローラを自前で動かすことで回避する。
    // 横優勢なら何もしない（帯の横スクロールがそのまま効く）。タップは
    // slop 未満なのでクリックに影響しない
    const passVertical = (el, scroller) => {
      if (!el || !scroller) return;
      let sx = 0, sy = 0, lastY = 0, lastT = 0, vel = 0, axis = null, fling = 0;
      const stopFling = () => { if (fling) cancelAnimationFrame(fling); fling = 0; };
      el.addEventListener('touchstart', (e) => {
        stopFling();
        if (e.touches.length !== 1) { axis = null; return; }
        const t = e.touches[0];
        sx = t.clientX; sy = t.clientY; lastY = t.clientY;
        lastT = performance.now(); vel = 0; axis = null;
      }, { passive: true });
      el.addEventListener('touchmove', (e) => {
        if (axis === 'x' || e.touches.length !== 1) return;
        const t = e.touches[0];
        if (!axis) {
          const dx = t.clientX - sx, dy = t.clientY - sy;
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          axis = Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x';
          if (axis === 'x') return;
        }
        e.preventDefault();
        const now = performance.now();
        const dt = now - lastT;
        const ddy = t.clientY - lastY;
        scroller.scrollTop -= ddy;
        if (dt > 0) vel = ddy / dt;
        lastY = t.clientY; lastT = now;
      }, { passive: false });
      const end = () => {
        if (axis === 'y' && Math.abs(vel) > 0.3) {
          let v = vel * 16;
          const step = () => {
            v *= 0.94;
            scroller.scrollTop -= v;
            fling = Math.abs(v) > 0.4 ? requestAnimationFrame(step) : 0;
          };
          fling = requestAnimationFrame(step);
        }
        axis = null;
      };
      el.addEventListener('touchend', end);
      el.addEventListener('touchcancel', () => { axis = null; });
    };
    passVertical($('gift-strip'), $('scroll'));
    passVertical($('online-friends'), $('scroll'));
    // 入力中にドキュメント側がスクロールしたら戻す（ずれの残り対策）
    window.addEventListener('scroll', () => {
      const a = document.activeElement;
      if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) window.scrollTo(0, 0);
    }, { passive: true });
    const boot = await DATA.bootstrap();
    state.me = { id: 'me', ...boot.me };
    // アダプタ内部の自ID（sim では 'me'、実 DB では auth uid）に合わせる
    state.me.id = boot.me.id ?? 'me';
    state.coins = boot.me.coins;
    state.popularity = boot.me.popularity;
    state.bonusClaimed = boot.me.bonusClaimed;
    state.starterDays = boot.me.starterDays ?? 0;
    state.starterEligible = !!boot.me.starterEligible;
    state.rulesAgreed = !!boot.me.rulesAgreed;
    state.penaltyUntilMs = boot.me.penaltyUntilMs ?? null;
    state.rooms = boot.rooms ?? [];
    rememberUsers([state.me]);

    // ログイン画面：配線は常に張り、表示は未ログイン時（実セッションで
    // 起動できた場合は出さない）。refreshSocial より前に出して、ギフト
    // 通知をログイン完了まで保留できるようにする（pumpGiftNotify 側でも判定）
    $('btn-login-google').addEventListener('click', (e) => doLogin(e.currentTarget, 'google'));
    $('btn-login-apple').addEventListener('click', (e) => doLogin(e.currentTarget, 'apple'));
    $('btn-terms').addEventListener('click', () => window.open('terms.html', '_blank', 'noopener'));
    $('btn-privacy').addEventListener('click', () => window.open('privacy.html', '_blank', 'noopener'));
    updateDemoBanner();
    if (DATA.mode === 'sim') showLoginScreen();

    renderProfile();
    renderCoins();
    renderPopularity();
    renderBonus();
    renderStarter();
    renderPenalty();
    renderFriendsLock();
    renderRooms();
    renderTicker();
    refreshSocial();
    DATA.subscribeDm(onIncomingDm);
    DATA.subscribeFriends(onFriendsChanged);
    DATA.listAnnouncements().then((list) => { tickerAnnouncements = list; }).catch(() => {});
    // キーボードの重なり量（--kb）を VisualViewport から同期する。
    // レイアウトは縮めず、入力バーだけを持ち上げる方式（CSS 側）
    const vv = window.visualViewport;
    if (vv) {
      // 基準の高さは最大値で自己較正する（端末によっては innerHeight が
      // キーボードと一緒に縮み、差分が 0 になることがあるため）
      let baseH = 0;
      const syncKb = () => {
        baseH = Math.max(baseH, document.documentElement.clientHeight,
          window.innerHeight, vv.height + vv.offsetTop);
        let kb = Math.max(0, baseH - vv.height - vv.offsetTop);
        if (kb < 80) kb = 0; // 小さい変動はキーボードとみなさない
        // キーボード表示中は上部ブロックを畳む（CSS: html.kb-open）
        document.documentElement.classList.toggle('kb-open', kb > 0);
      };
      vv.addEventListener('resize', syncKb);
      vv.addEventListener('scroll', syncKb);
      syncKb();
    }
    // Web Push（0059）：最終アクセスの記録・購読の自動更新・通知タップ遷移
    // バッジ設定は設定画面を開く前から効かせるため、起動時に先読みする
    if (pushSupported()) {
      DATA.getPushPrefs().then((p) => {
        pushBadgeOn = p.badge !== false;
        paintNavBadges();
      }).catch(() => {});
    }
    touchSeenThrottled();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        touchSeenThrottled();
        renderOnlineFriends().catch(() => {});
      }
    });
    // 開きっぱなしでも最終アクセスを保つ（1分おきに間引き込みで記録）
    setInterval(() => {
      if (document.visibilityState === 'visible') touchSeenThrottled();
    }, 60 * 1000);
    // ロビー待機中はオンラインの友達帯を30秒おきに自動更新する。
    // 画面遷移なしで「来た人がパッと出る」ように（2026-11-27 おぎ要望）。
    // 帯の横スクロール位置は描き直し前後で保持する
    let onlineRefreshBusy = false;
    setInterval(async () => {
      if (onlineRefreshBusy || document.visibilityState !== 'visible') return;
      const onLobby = state.tab === 'lobby'
        && $('room-screen').classList.contains('hidden')
        && $('game-screen').classList.contains('hidden')
        && $('dm-screen').classList.contains('hidden');
      if (!onLobby) return;
      onlineRefreshBusy = true;
      try {
        const strip = $('online-friends');
        const sl = strip ? strip.scrollLeft : 0;
        await renderOnlineFriends();
        if (strip) strip.scrollLeft = sl;
      } catch { /* 次の周期で再試行 */ }
      onlineRefreshBusy = false;
    }, 30 * 1000);
    if (pushSupported() && Notification.permission === 'granted') {
      // アプリ内の通知ON（master）を確認してから保存する（G18）
      syncPushSubscription().catch(() => {});
    }
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data?.type === 'kl-push-open') routePushTarget(e.data.url);
      });
    }
    if (location.hash.startsWith('#dm/')) routePushTarget(location.hash);
    for (const id of ['push-master', 'push-dm', 'push-invite', 'push-announce']) {
      $(id).addEventListener('change', onPushToggle);
    }
    $('push-badge').addEventListener('change', async () => {
      pushBadgeOn = $('push-badge').checked;
      paintNavBadges();
      // badge だけ保存すると設定行が DB 既定値（master:true）で作られ、
      // 「保存済み」判定になって通知確認が二度と出なくなる。表示中の
      // master・カテゴリも一緒に保存して実状態と一致させる
      try {
        await DATA.savePushPrefs({
          badge: pushBadgeOn,
          master: $('push-master').checked,
          ...pushCatState,
        });
      } catch (e) { toastError(e); }
    });
    // サブタブのトラック高さをアクティブ側に追随させる
    syncSubtabHeight();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => syncSubtabHeight());
      ro.observe($('subpanel-talk'));
      ro.observe($('subpanel-friend'));
    }
    // ジャンル選択肢（おまかせ＋全19種）は起動時に先読みして構築する
    // （作成モーダルを開く処理を同期に保つため）
    {
      const genres = await DATA.listGenres().catch(() => []);
      const genreSel = $('create-genre');
      while (genreSel.options.length > 1) genreSel.remove(1);
      for (const g of genres) {
        const o = document.createElement('option');
        o.value = g;
        o.textContent = g;
        genreSel.appendChild(o);
      }
    }

    $('btn-settings').addEventListener('click', () => {
      // ギフト通知テストはデモ（Sim）モード専用。本番では行ごと出さない
      $('row-gift-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-consent-reset').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-result-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-reversal-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-citizens-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-wolves-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-afk-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-removed-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-terminated-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-penalty-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-appeal-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-result-room-test').classList.toggle('hidden', DATA.mode !== 'sim');
      $('row-fresh-enter').classList.toggle('hidden', DATA.mode !== 'sim' || IS_FRESH);
      $('row-fresh-exit').classList.toggle('hidden', DATA.mode !== 'sim' || !IS_FRESH);
      $('row-demo-reset').classList.toggle('hidden', DATA.mode !== 'sim');
      // アカウント削除は実アカウントがある実 DB モードでのみ出す（Sim には実アカウントが無いため）
      $('row-delete-account').classList.toggle('hidden', DATA.mode !== 'supabase');
      // ビルド表示：端末がどの版を動かしているかを目で確認するため
      $('build-stamp').textContent = 'build 2026-12-28 02:10 / pushask1';
      loadPushSettings();
      openModal('modal-settings');
    });
    $('btn-gift-test').addEventListener('click', () => {
      closeModal();
      setTimeout(fireGiftTest, 380);
    });
    $('btn-consent-reset').addEventListener('click', async () => {
      await DATA.resetRulesConsent();
      state.rulesAgreed = false;
      renderFriendsLock();
      closeModal();
      toast('同意をリセットしました。ルームに入ろうとすると初回チュートリアルが出ます');
    });
    $('btn-result-test').addEventListener('click', () => {
      closeModal();
      setTimeout(showResultDemo, 380);
    });
    $('btn-reversal-test').addEventListener('click', () => {
      closeModal();
      setTimeout(showReversalDemo, 380);
    });
    $('btn-citizens-test').addEventListener('click', () => {
      closeModal();
      setTimeout(() => showResultDemo('citizens'), 380);
    });
    $('btn-wolves-test').addEventListener('click', () => {
      closeModal();
      setTimeout(() => showResultDemo('wolves'), 380);
    });
    $('btn-afk-test').addEventListener('click', () => {
      closeModal();
      setTimeout(showAfkDemo, 380);
    });
    $('btn-removed-test').addEventListener('click', () => {
      closeModal();
      setTimeout(() => showResultDemo('removed'), 380);
    });
    $('btn-terminated-test').addEventListener('click', () => {
      closeModal();
      setTimeout(() => showResultDemo('terminated'), 380);
    });
    $('btn-penalty-test').addEventListener('click', async () => {
      closeModal();
      try {
        await DATA.__simApplyMyPenalty();
        await refreshPenalty();
        toast('ペナルティを適用しました。ロビーのバナーと、トークのシステム通知を見てください（リロードでリセットされます）');
      } catch (e) { toastError(e); }
    });
    $('btn-appeal-test').addEventListener('click', async () => {
      closeModal();
      try {
        await DATA.__simInjectAppealablePenalty();
        await renderTalkList();
        toast('テスト用の処分を用意しました。トーク → システム を開いて「異議申し立て」を試してください');
      } catch (e) { toastError(e); }
    });
    $('btn-result-room-test').addEventListener('click', async () => {
      closeModal();
      try {
        const room = await DATA.__simResultRoomDemo();
        setTimeout(() => openRoomScreen(room), 380);
      } catch (e) { toastError(e); }
    });
    $('fm-profile').addEventListener('click', () => {
      const u = state.menuUser;
      if (u) openUserProfile(u);
    });
    $('fm-join').addEventListener('click', () => {
      const room = state.menuRoom;
      closeModal();
      if (!room) return;
      if (room.isPrivate) { toast('非公開ルームです'); return; }
      if (room.status === 'playing') { toast('対戦中です'); return; }
      enterRoom(room);
    });
    $('up-talk').addEventListener('click', () => {
      const u = state.profileUser;
      closeModal();
      if (u) openDm(u);
    });
    $('up-gift').addEventListener('click', () => {
      const u = state.profileUser;
      if (u) openGift(u);
    });
    $('up-report').addEventListener('click', () => {
      const u = state.profileUser;
      if (u) openReport({ kind: 'user', userId: u.id, name: u.name });
    });
    $('report-x').addEventListener('click', closeReport);
    $('report-reasons').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.report-reason');
      if (!btn) return;
      reportReason = btn.dataset.reason;
      $('report-error').classList.add('hidden');
      for (const b of $('report-reasons').children) {
        b.classList.toggle('selected', b === btn);
      }
    });
    onActionTap($('report-submit'), submitReport);
    $('mm-report').addEventListener('click', () => {
      const t = msgMenuTarget;
      closeModal();
      if (t) openReport({ kind: t.kind, ref: t.ref, userId: t.userId, name: t.name });
    });
    $('mm-copy').addEventListener('click', async () => {
      const t = msgMenuTarget;
      closeModal();
      if (!t) return;
      try {
        await navigator.clipboard.writeText(t.body);
        toast('コピーしました');
      } catch { toast('コピーできませんでした'); }
    });
    $('btn-rules').addEventListener('click', () => openTutorial('view'));
    $('btn-tutorial-close').addEventListener('click', closeModal);
    $('btn-tutorial-cancel').addEventListener('click', () => {
      // キャンセル＝同意しない（未同意のまま）。入室はできず、入室系
      // アクションを試みるたびにチュートリアルが再表示される
      state.pendingEntry = null;
      closeModal();
      const after = state.afterTutorial;
      state.afterTutorial = null;
      if (after) after();
    });
    $('btn-tutorial-agree').addEventListener('click', async () => {
      try {
        await DATA.agreeRules();
        state.rulesAgreed = true;
        renderFriendsLock();
        const action = state.pendingEntry;
        state.pendingEntry = null;
        closeModal();
        if (action) action();
        const after = state.afterTutorial;
        state.afterTutorial = null;
        if (after) after();
      } catch (e) { toastError(e); }
    });
    $('btn-tutorial-prev').addEventListener('click', () => tutorialStep(-1));
    $('btn-tutorial-next').addEventListener('click', () => tutorialStep(1));
    { // スワイプでもスライドを送れるようにする
      let touchX = null;
      $('tutorial-viewport').addEventListener('touchstart', (e) => {
        touchX = e.changedTouches[0].clientX;
      }, { passive: true });
      $('tutorial-viewport').addEventListener('touchend', (e) => {
        if (touchX == null) return;
        const dx = e.changedTouches[0].clientX - touchX;
        touchX = null;
        if (Math.abs(dx) >= 40) tutorialStep(dx < 0 ? 1 : -1);
      }, { passive: true });
    }
    $('btn-blocklist').addEventListener('click', async () => {
      await renderBlocklist();
      openModal('modal-blocklist');
    });
    $('btn-push-settings').addEventListener('click', async () => {
      await loadPushSettings();
      openModal('modal-push');
    });
    $('btn-account').addEventListener('click', () => toast('アカウント設定は認証接続フェーズで実装します'));
    $('btn-fresh-enter').addEventListener('click', () => { location.href = `${location.pathname}?fresh=1`; });
    $('btn-fresh-exit').addEventListener('click', () => { location.href = location.pathname; });
    // デモのリセット：端末に残る記録（スターターの日数・チュートリアル
    // 同意）だけがデモの「続き」なので、それを消して読み直せば最初から
    $('btn-demo-reset').addEventListener('click', () => {
      closeModal();
      openConfirm('デモの記録（スターターの日数・チュートリアル同意）を消して、最初からにしますか？', 'リセットする', () => {
        try {
          localStorage.removeItem('kl_starter_days');
          localStorage.removeItem('kl_rules_agreed');
          localStorage.removeItem('kl_icon_key');
        } catch { /* 保存できない環境では記録自体が残っていない */ }
        location.reload();
      });
    });
    $('btn-logout').addEventListener('click', async () => {
      // 実セッションがある場合（接続失敗でデモ表示に落ちている場合も
      // 含む）は、実セッションを破棄して再読み込みする。先に購読解除と
      // オフライン化を済ませる（セッションが切れた後はどちらの API も
      // 呼べないため、この順番が必須）
      if (DATA.mode === 'supabase' || DATA.bootstrapError) {
        closeModal();
        await teardownPushAndPresence();
        try { await DATA.signOut(); } catch { /* 失敗しても再読み込みで状態を正す */ }
        location.reload();
        return;
      }
      // デモ（Sim）：同一性（同意・スターター・アイコン・メモリ内状態）を
      // リセットして読み直す。同じデモ状態の上にログイン画面を被せない
      closeModal();
      try { await DATA.signOut(); } catch { /* リセットは signOut 内で実施済み */ }
      location.reload();
    });
    // アカウント削除：専用確認は重要な操作用の第2レイヤー（汎用確認と同じ置き場所）で開く。
    // 第2レイヤーには背景タップで閉じる仕組みが無く、✕も付けないため、
    // 「やめる」「削除する」のボタンでしか閉じられない
    function closeDeleteAccount() {
      $('modal-delete-account').classList.add('hidden');
      if ($('modal-gift-confirm').classList.contains('hidden')
        && $('modal-confirm').classList.contains('hidden')
        && $('modal-report').classList.contains('hidden')) {
        $('modal-backdrop2').classList.add('hidden');
      }
    }
    $('btn-delete-account').addEventListener('click', () => {
      closeModal();
      $('modal-gift-confirm').classList.add('hidden');
      $('modal-confirm').classList.add('hidden');
      $('modal-report').classList.add('hidden');
      $('modal-delete-account').classList.remove('hidden');
      $('modal-backdrop2').classList.remove('hidden');
    });
    $('btn-delete-cancel').addEventListener('click', closeDeleteAccount);
    $('btn-delete-confirm').addEventListener('click', async () => {
      const btn = $('btn-delete-confirm');
      if (btn.disabled) return;
      btn.disabled = true; // 二重押し防止
      try {
        // セッションが生きているうちに購読解除とオフライン化を済ませる
        // （ログアウトと同じ順番。セッションが切れた後は API が呼べない）
        await teardownPushAndPresence();
        await DATA.deleteMyAccount();
        try { await DATA.signOut(); } catch { /* 削除済みのため失敗しても再読み込みで状態を正す */ }
        location.reload();
      } catch (e) {
        toastError(e);
        btn.disabled = false;
      }
    });
    $('my-avatar').addEventListener('click', openIconModal);
    // 名前編集（タップで編集）。新規登録直後は「名前を決める」ポップアップ
    // として出し、決めるまで閉じられない（2026-11-25 おぎ）
    let nameSetupMode = false;
    function openNameModal(setup) {
      nameSetupMode = !!setup;
      $('name-title').textContent = setup ? '名前を決めよう' : '名前を編集';
      $('name-setup-note').classList.toggle('hidden', !setup);
      $('name-x').classList.toggle('hidden', !!setup);
      $('name-save').textContent = setup ? '決定する' : '保存する';
      $('name-input').value = setup && !state.me?.nameDecidedAt ? '' : (state.me?.name ?? '');
      $('name-count').textContent = [...$('name-input').value].length;
      // 初回セットアップでは生年月日も同時に聞く（実 DB モードで未登録の
      // ときだけ表示。登録後は変更不可＝0049 kl_set_birthdate）
      const needBirth = !!setup && DATA.mode === 'supabase' && !state.me?.birthdate;
      $('name-birth-row').classList.toggle('hidden', !needBirth);
      openModal('modal-name');
    }
    state.openNameSetup = () => openNameModal(true);
    $('my-name-btn').addEventListener('click', () => openNameModal(false));
    // ID のワンタップコピー（自分のカード／相手のプロフィール共通）
    const copyIdText = async (text) => {
      if (!text) return;
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch {}
      if (!ok) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          ta.remove();
        } catch {}
      }
      toast(ok ? 'IDをコピーしました' : 'コピーできませんでした');
    };
    $('my-id-row').addEventListener('click', () => copyIdText($('my-id').textContent.trim()));
    $('up-id-row').addEventListener('click', () => copyIdText($('up-id').textContent.trim()));
    $('name-input').addEventListener('input', () => {
      $('name-count').textContent = [...$('name-input').value].length;
    });
    // 生年月日は年・月・日のプルダウンで選ぶ。標準のカレンダー入力は
    // Pixel 等で「今年から1か月ずつ戻る」しかできず、昔の年が選べない
    // （2026-11-26 友人経由の実機報告）
    function readBirthdate_() {
      const y = $('birth-year').value, m = $('birth-month').value, d = $('birth-day').value;
      if (!y || !m || !d) return '';
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    {
      const ySel = $('birth-year'), mSel = $('birth-month'), dSel = $('birth-day');
      const thisYear = new Date().getFullYear();
      ySel.innerHTML = '<option value="">年</option>'
        + Array.from({ length: 101 }, (_, i) => `<option value="${thisYear - i}">${thisYear - i}年</option>`).join('');
      mSel.innerHTML = '<option value="">月</option>'
        + Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${i + 1}月</option>`).join('');
      const rebuildDays = () => {
        const y = Number(ySel.value), m = Number(mSel.value);
        const prev = dSel.value;
        const max = (y && m) ? new Date(y, m, 0).getDate() : 31;
        dSel.innerHTML = '<option value="">日</option>'
          + Array.from({ length: max }, (_, i) => `<option value="${i + 1}">${i + 1}日</option>`).join('');
        if (prev && Number(prev) <= max) dSel.value = prev;
      };
      ySel.addEventListener('change', rebuildDays);
      mSel.addEventListener('change', rebuildDays);
      rebuildDays();
    }
    // 入力欄つきモーダルの決定ボタンは pointerdown で先に受ける。
    // click だけだと、タップでキーボードが閉じて画面が組み直される間に
    // ボタンが指の下から逃げて、保存が永遠に押せないことがある
    // （2026-11-26 おぎ実機：自己紹介の保存で発生）
    function onActionTap(el, fn) {
      let lastPointer = 0;
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        lastPointer = Date.now();
        fn(e);
      });
      el.addEventListener('click', (e) => {
        if (Date.now() - lastPointer < 700) return;
        fn(e);
      });
    }
    onActionTap($('name-save'), async () => {
      const birthVisible = !$('name-birth-row').classList.contains('hidden');
      const birthVal = birthVisible ? readBirthdate_() : '';
      if (birthVisible && !birthVal) { toast('生年月日を選んでください'); return; }
      try {
        const r = await DATA.updateName($('name-input').value);
        state.me.name = r.displayName;
        state.me.nameDecidedAt = new Date().toISOString();
        rememberUsers([state.me]);
        renderProfile();
        if (birthVisible) {
          // 生年月日の登録に失敗したらモーダルを開いたままにして直してもらう
          // （13歳未満の場合はここで止まり、セットアップは完了しない）
          try {
            const b = await DATA.setBirthdate(birthVal);
            state.me.birthdate = b?.birthdate ?? birthVal;
          } catch (e) { toastError(e); return; }
        }
        const wasSetup = nameSetupMode;
        nameSetupMode = false;
        closeModal();
        toast(wasSetup ? '名前を決めました' : '名前を変更しました');
        if (wasSetup) {
          // 初回セットアップが終わったら、未同意の人にはチュートリアルを
          // 1回だけ自動で出す（おぎ提案 2026-12-01）。セットアップ自体が
          // 1回きりなので、自動表示も1回きりになる。通知の許可確認は
          // チュートリアルを閉じた後に回す（afterTutorial）
          if (!state.rulesAgreed) {
            state.afterTutorial = () => maybeAskPushAtSetup();
            openTutorial('consent');
          } else {
            // 初回セットアップ完了直後に通知の許可を聞く（おぎ指定のタイミング）
            maybeAskPushAtSetup();
          }
        }
      } catch (e) { toastError(e); }
    });
    $('my-bio').addEventListener('click', () => {
      $('bio-input').value = state.me?.bio ?? '';
      $('bio-count').textContent = [...$('bio-input').value].length;
      openModal('modal-bio');
    });
    $('bio-input').addEventListener('input', () => {
      $('bio-count').textContent = [...$('bio-input').value].length;
    });
    onActionTap($('bio-save'), async () => {
      try {
        const r = await DATA.updateBio($('bio-input').value.trim());
        state.me.bio = r.bio;
        renderProfile();
        closeModal();
        toast('自己紹介を更新しました');
      } catch (e) { toastError(e); }
    });
    $('btn-invite').addEventListener('click', openInviteModal);
    $('pill-coins').addEventListener('click', () => openModal('modal-charge'));
    $('pill-popularity').addEventListener('click', () => toast('人気度はギフトをもらうと上がります'));
    $('bonus-banner').addEventListener('click', async () => {
      if (state.bonusClaimed) return;
      try {
        const r = await DATA.claimLoginBonus();
        if (r.claimed) {
          state.coins = r.coins;
          state.bonusClaimed = true;
          if (r.starterDaysClaimed != null) state.starterDays = r.starterDaysClaimed;
          renderCoins();
          renderBonus();
          renderStarter();
          toast(r.starterAmount > 0
            ? `スタートダッシュ${r.starterDay}日目 +${r.starterAmount}コイン！`
            : `ログインボーナス +${r.amount}コインを受け取りました`);
        }
      } catch (e) { toastError(e); }
    });
    $('btn-friends-all').addEventListener('click', () => { switchTab('friends'); switchSubtab('friend'); });
    $('btn-random').addEventListener('click', () => {
      const open = state.rooms.filter(
        (r) => !r.isPrivate && r.status === 'lobby' && r.players < r.capacity);
      if (!open.length) { toast('今は入れる公開ルームがありません'); return; }
      const room = open[Math.floor(Math.random() * open.length)];
      requestJoin(room);
    });
    $('jc-join').addEventListener('click', () => {
      const room = state.joinTarget;
      closeModal();
      if (room) doEnterRoom(room);
    });
    $('btn-refresh').addEventListener('click', async () => {
      await refreshRooms();
      toast('ルーム一覧を更新しました');
    });
    $('btn-create-room').addEventListener('click', () => {
      // ルーム作成も入室行為なので、初回はルール同意が先
      ensureRulesConsent(() => {
        $('create-title').value = '';
        $('create-beginner').checked = true;
        $('create-reversal').checked = true;
        $('create-genre').value = '';
        document.querySelector('input[name="create-visibility"][value="public"]').checked = true;
        refreshCreateError();
        openModal('modal-create');
      });
    });

    // 待機室
    $('room-back').addEventListener('click', async () => {
      const id = state.roomId;
      closeRoomScreen();
      if (id) { try { await DATA.leaveRoom(id); } catch { /* 画面は閉じる */ } }
      refreshRooms();
    });
    $('btn-ready').addEventListener('click', async () => {
      if (!state.roomDetail) return;
      const mine = state.roomDetail.members.find((m) => m.id === state.me.id);
      try {
        await DATA.setReady(state.roomDetail.id, !(mine?.ready));
        // 反映は pollRoom に任せる（ここで detail を先に差し替えると、
        // pollRoom の lobby→playing 遷移検知が効かなくなるため）
        await pollRoom();
      } catch (e) { toastError(e); }
    });
    $('btn-start-game').addEventListener('click', async () => {
      if (!state.roomDetail) return;
      try {
        // 開始条件（満室＋全員の準備OK）はサーバー側でも判定される
        await DATA.startGame(state.roomDetail.id);
        state.roomDetail = await DATA.getRoom(state.roomDetail.id);
        renderRoomScreen();
        if (state.roomDetail.status === 'playing' && state.roomDetail.currentGame) {
          openGameScreen(state.roomDetail.currentGame.gameId);
        }
      } catch (e) { toastError(e); }
    });
    $('btn-enter-game').addEventListener('click', () => {
      if (state.roomDetail?.currentGame) openGameScreen(state.roomDetail.currentGame.gameId);
    });
    $('room-chat-send').addEventListener('click', sendRoomMessage);
    $('room-chat-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) sendRoomMessage();
    });

    // 対戦画面（試合中に待機室へ戻る導線は置かない：ペナルティ回避に
    // なるため 2026-11-24 おぎ決定。戻れるのはゲーム終了パネルからだけ）
    $('game-send').addEventListener('click', sendGameMessage);
    $('game-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) sendGameMessage();
    });
    $('btn-end-towaiting').addEventListener('click', async () => {
      // 結果デモ表示中は戻る先の待機室がないので、閉じて知らせるだけ
      if (state.gameView?.gameId === 'demo-result') {
        closeGameScreen();
        state.endShownGameId = null;
        toast('デモ表示ではルームに戻れません');
        return;
      }
      // 待機室に戻る：最新のルーム状態を取り直して待機室を開き直す
      const roomId = state.gameView?.roomId ?? state.roomId;
      closeGameScreen();
      state.endShownGameId = null;
      if (roomId) {
        try {
          openRoomScreen(await DATA.getRoom(roomId));
          return;
        } catch { /* メンバーでなくなっていた場合はロビーへ */ }
      }
      closeRoomScreen();
      refreshRooms();
    });
    $('btn-end-tolobby').addEventListener('click', async () => {
      // ロビーに戻る＝席を空けて抜ける（ルームに戻る＝席を残す、と対の意味）
      const roomId = state.gameView?.gameId === 'demo-result'
        ? null
        : (state.gameView?.roomId ?? state.roomId);
      closeGameScreen();
      closeRoomScreen();
      state.endShownGameId = null;
      if (roomId) { try { await DATA.leaveRoom(roomId); } catch { /* 画面遷移を優先 */ } }
      refreshRooms();
    });
    $('btn-result-gift').addEventListener('click', () => {
      const v = state.gameView;
      const p = v?.players.find((x) => x.id === state.resultGiftTarget);
      if (p) openGift(p);
      else toast('贈りたい人のアイコンを選んでね');
    });
    for (const radio of document.querySelectorAll('input[name="create-visibility"]')) {
      radio.addEventListener('change', refreshCreateError);
    }
    onActionTap($('btn-create-confirm'), confirmCreate);
    $('create-title').addEventListener('input', () =>
      $('create-title-error').classList.add('hidden'));
    $('btn-create-cancel').addEventListener('click', closeModal);
    $('btn-create-charge').addEventListener('click', () => openModal('modal-charge'));
    $('tabbtn-lobby').addEventListener('click', () => switchTab('lobby'));
    $('tabbtn-friends').addEventListener('click', () => {
      // フレンドタブはチュートリアル同意まで開けない（おぎ仕様）
      if (!state.rulesAgreed) {
        toast('チュートリアルを完了すると使えます');
        return;
      }
      switchTab('friends');
      refreshSocial(); // 滞在中に届いたDM・フレンド申請を反映する
    });
    $('subtab-talk').addEventListener('click', () => { switchSubtab('talk'); renderTalkList(); });
    $('subtab-friend').addEventListener('click', () => { switchSubtab('friend'); renderFriendPanel(); });
    $('btn-friend-search').addEventListener('click', doSearch);
    $('friend-search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doSearch();
    });
    $('dm-back').addEventListener('click', closeDm);
    $('dm-appeal-bar').addEventListener('click', openAppealModal);
    $('appeal-reason').addEventListener('input', () => {
      $('appeal-count').textContent = [...$('appeal-reason').value].length;
    });
    onActionTap($('appeal-send'), () => {
      const t = state.appealTarget;
      const reason = $('appeal-reason').value.trim();
      if (!t) return;
      if (!reason) { toast('申立ての理由を入力してください'); return; }
      openConfirm('異議申し立てを送信しますか？\n（1つの処分につき1回までです）', '送信する', async () => {
        try {
          await DATA.submitAppeal(t.penaltyEventId, reason);
          closeModal();
          toast('異議申し立てを送信しました');
          if (state.dmPeer?.id === 'system') {
            renderMessages(await DATA.listMessages('system'));
            await renderAppealBar();
          }
        } catch (e) { toastError(e); }
      });
    });
    // スワイプで戻る（2026-11-26 おぎ）：画面の左端から右へ引く動きで
    // 「戻る」と同じ動作をする。対象は戻り先のある画面（DM→トーク一覧）
    // だけ。ルーム／対戦画面では一切発動しない：入室も退出もボタン操作
    // だけが正道で、ロビー側に「前の画面」は存在しないため、退出後に
    // スワイプでルームへ戻ることも構造的に起こらない
    {
      let swipeTrack = null;
      document.addEventListener('touchstart', (e) => {
        swipeTrack = null;
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        if (t.clientX > 28) return; // 左端で掴んだスワイプだけ
        if (modalStack.length > 0) return; // モーダル表示中は無効
        if (!$('modal-backdrop2').classList.contains('hidden')) return; // 確認・通報レイヤー表示中は無効
        if (!$('room-screen').classList.contains('hidden')) return; // ルーム内は一切無効
        if (!$('game-screen').classList.contains('hidden')) return; // 対戦中は一切無効
        const s = $('dm-screen');
        if (s.classList.contains('hidden') || !s.classList.contains('open')) return;
        swipeTrack = { x: t.clientX, y: t.clientY };
      }, { passive: true });
      document.addEventListener('touchend', (e) => {
        if (!swipeTrack) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - swipeTrack.x;
        const dy = Math.abs(t.clientY - swipeTrack.y);
        swipeTrack = null;
        if (dx >= 64 && dy < 60) closeDm();
      }, { passive: true });
    }
    // Androidの「戻る」ジェスチャー／ボタン対策（2026-11-26 おぎ実機）：
    // 端末の戻るは画面端スワイプごと OS が横取りしてブラウザ履歴を戻す
    // ため、そのままだとアプリごと閉じてしまう。履歴にアプリの目印を
    // 1つ積んでおき、戻るが来たら「今開いているものを1つ閉じる」に
    // 変換して目印を積み直す。ルーム／対戦中とロビーでは無反応
    // （閉じない・ルームへ戻ることもない。退出はボタン操作だけ）
    history.pushState({ kl: 'app' }, '');
    let rearmTimer = null;
    window.addEventListener('popstate', () => {
      // 目印の積み直しは少し遅らせる。即座に積み直すとブラウザ側の
      // 「戻る」アニメーションと競合して、画面が一瞬戻ってから
      // カクッと切り替わる見え方になったため（2026-11-26 おぎ実機）
      clearTimeout(rearmTimer);
      rearmTimer = setTimeout(() => history.pushState({ kl: 'app' }, ''), 350);
      // ルーム／対戦中は完全無反応（2026-11-26 おぎの精査依頼で統一）：
      // 中で開いたポップアップやDMも「戻る」では閉じない。閉じるのは
      // 各画面のボタンだけ。タッチスワイプ側のガードと挙動を揃えた
      if (!$('room-screen').classList.contains('hidden')) return;
      if (!$('game-screen').classList.contains('hidden')) return;
      if (!$('modal-report').classList.contains('hidden')) { closeReport(); return; }
      if (!$('modal-confirm').classList.contains('hidden')) { closeConfirm(); return; }
      if (!$('modal-gift-confirm').classList.contains('hidden')) { closeGiftConfirm(); return; }
      // 初回セットアップ（名前・生年月日）表示中は「戻る」でも閉じない。
      // 閉じられると年齢確認を終えていないのにそのまま遊べてしまう
      // （2026-11-26 おぎ実機で発見）。判定は枠外タップのガードと揃える
      if (!$('modal-name').classList.contains('hidden')
        && $('name-x').classList.contains('hidden')) return;
      if (modalStack.length > 0) { backModal(); return; }
      const s = $('dm-screen');
      if (!s.classList.contains('hidden') && s.classList.contains('open')) closeDm();
    });
    $('dm-messages').addEventListener('scroll', updateScrollBottomBtn, { passive: true });
    // メッセージ領域に触れたらキーボードを閉じる（iPad のブラウザでは
    // 入力欄の外をタップしてもフォーカスが外れず、キーボードがしまえ
    // なくなるため、明示的に blur する。click はスクロール可能な領域で
    // 発火しないことがあるので touchstart でも拾う。ルーム／対戦も同型）
    const blurActiveInput = () => {
      const a = document.activeElement;
      if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) a.blur();
    };
    for (const id of ['dm-messages', 'room-chat-messages', 'game-messages']) {
      $(id).addEventListener('click', blurActiveInput);
      $(id).addEventListener('touchstart', blurActiveInput, { passive: true });
    }
    // iPad ではアプリ画面（中央の列）の外側が広く、そこをタップして
    // 閉じようとするのが自然なので、外側のタップでも閉じられるように
    // する（画面内のタップは各エリアの処理に任せる）
    document.addEventListener('touchstart', (e) => {
      if (!e.target.closest('.phone')) blurActiveInput();
    }, { passive: true });
    $('dm-scroll-bottom').addEventListener('click', () => {
      dmFollow.follow = true;
      animateToBottom($('dm-messages'), dmFollow, updateScrollBottomBtn);
    });
    $('dm-send').addEventListener('click', sendDm);
    $('dm-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') sendDm();
    });
    $('dm-addfriend-btn').addEventListener('click', onDmFriendBtn);
    $('dm-gift-btn').addEventListener('click', () => {
      if (state.dmPeer) openGift(state.dmPeer);
    });
    $('btn-group-new').addEventListener('click', openGroupCreate);
    onActionTap($('btn-group-create'), askCreateGroup);
    $('dm-members-btn').addEventListener('click', openGroupMembers);
    $('btn-group-add').addEventListener('click', askAddGroupMembers);
    onActionTap($('btn-group-rename'), doRenameGroup);
    $('btn-group-leave').addEventListener('click', askLeaveGroup);
    $('confirm-x').addEventListener('click', () => {
      const fn = confirmCancelAction;
      confirmCancelAction = null;
      closeConfirm();
      if (fn) fn();
    });
    $('confirm-yes').addEventListener('click', () => {
      const fn = confirmAction;
      confirmCancelAction = null;
      closeConfirm();
      if (fn) fn();
    });
    $('btn-gift-charge').addEventListener('click', () => openModal('modal-charge'));
    $('gc-x').addEventListener('click', closeGiftConfirm);
    $('gc-send').addEventListener('click', () => {
      const g = state.pendingGift;
      closeGiftConfirm();
      if (g) sendGift(g);
    });
    for (const c of document.querySelectorAll('[data-close]')) {
      c.addEventListener('click', backModal);
    }
    $('modal-backdrop').addEventListener('click', (e) => {
      if (e.target !== $('modal-backdrop')) return;
      // チュートリアル表示中は枠の外をタップしても閉じられない（おぎ仕様）
      if (!$('modal-tutorial').classList.contains('hidden')) return;
      // 名前決定ポップアップ（新規登録後）も外タップでは閉じられない
      if (!$('modal-name').classList.contains('hidden')
        && $('name-x').classList.contains('hidden')) return;
      backModal();
    });
    // 新規登録後の初回セットアップ：名前が未決定、または実 DB モードで
    // 生年月日が未登録なら、最初に決めてもらう（完了まで繰り返し出す）。
    // ログイン画面が出ている間は後回しにする（本番の流れは
    // ログイン→名前セットアップの順。ログイン前に出さない）
    if (state.me && (!state.me.nameDecidedAt
        || (DATA.mode === 'supabase' && !state.me.birthdate))) {
      if ($('login-screen').classList.contains('hidden')) openNameModal(true);
      else state.pendingNameSetup = true;
    } else if (state.me && DATA.mode === 'supabase'
        && $('login-screen').classList.contains('hidden')) {
      maybeAskPushRetry();
      syncPushSubscription();
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
