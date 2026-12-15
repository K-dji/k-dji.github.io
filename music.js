/* 靠北音乐 · 音乐 App（复刻参考架构，UI 自研）
 * 架构：多音源 Meting 数据总线 + 12 官方榜单歌单池 + 全局播放器 + hash 路由 + 进度持久化
 * 关键点：audio 挂在 #sink（全局），切换 screen 不销毁 —— 退出音乐页到通话页仍继续播放。
 */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmt = t => { t = Math.max(0, Math.floor(t || 0)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };

  /* ---------------- 音源数据总线 ---------------- */
  const SEARCH_HOSTS = [
    'https://api.kfjie.me/music?',        // 搜索稳，返回 auth 直链
    'https://met.liiiu.cn/meting/api?'    // 兜底
  ];
  const STREAM_HOSTS = [
    'https://api.qijieya.cn/meting/?',    // 按 netease 数字 id 直出完整 MP3（实测 12MB）
    'https://met.liiiu.cn/meting/api?'    // 兜底（热门歌可能 30s 试听）
  ];
  const PERSIST = 'kb.music';             // 播放状态持久化键

  let searchIdx = 0, streamIdx = 0;
  function getJSON(url, timeout = 14000) {
    return new Promise((res, rej) => {
      fetch(url, { cache: 'no-store' }).then(r => {
        if (!r.ok) return rej(new Error('HTTP ' + r.status));
        return r.json();
      }).then(res).catch(rej);
      if (timeout) setTimeout(() => rej(new Error('timeout')), timeout);
    });
  }
  async function searchRaw(kw, limit) {
    let last;
    for (let n = 0; n < SEARCH_HOSTS.length; n++) {
      const host = SEARCH_HOSTS[(searchIdx + n) % SEARCH_HOSTS.length];
      try {
        const j = await getJSON(host + 'server=netease&type=search&id=' + encodeURIComponent(kw) + '&limit=' + (limit || 30));
        if (Array.isArray(j) && j.length) { searchIdx = (searchIdx + n) % SEARCH_HOSTS.length; return j; }
      } catch (e) { last = e; }
    }
    throw last || new Error('搜索不可用');
  }
  async function playlistRaw(id) {
    let last;
    for (let n = 0; n < SEARCH_HOSTS.length; n++) {
      const host = SEARCH_HOSTS[(searchIdx + n) % SEARCH_HOSTS.length];
      try {
        const j = await getJSON(host + 'server=netease&type=playlist&id=' + encodeURIComponent(id));
        if (Array.isArray(j) && j.length) return j;
      } catch (e) { last = e; }
    }
    throw last || new Error('歌单不可用');
  }
  function sidOf(url) {
    const m = String(url || '').match(/[?&]id=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }
  function toTrack(o) {
    const sid = sidOf(o.url) || (o.id ? String(o.id) : '');
    if (!sid) return null;
    return { sid, title: o.title || o.name || '未命名', artist: o.author || o.artist || '', pic: o.pic || '' };
  }
  function streamUrl(sid, idx) {
    const host = STREAM_HOSTS[((idx == null ? streamIdx : idx) % STREAM_HOSTS.length + STREAM_HOSTS.length) % STREAM_HOSTS.length];
    return host + 'server=netease&type=url&id=' + encodeURIComponent(sid);
  }

  /* 原唱/翻唱识别：≤8位正式收录=原唱；10位投稿=翻唱；标题关键词辅助 */
  function classify(title, sid) {
    const t = String(title || ''), id = String(sid || '').replace(/\D/g, '');
    if (/[（(][^）)]{0,12}原唱/.test(t) || /原唱\s*[:：]/.test(t) || /翻唱|cover\s*by/i.test(t)) return 'cover';
    if (/女声|男声|钢琴|吉他|弦乐|伴奏|dj|remix|演唱会|live|纯音乐|史[诗詩]|版[)）]/i.test(t)) return id.length >= 10 ? 'cover' : 'variant';
    if (id.length >= 10) return 'cover';
    if (id.length && id.length <= 8) return 'orig';
    return 'variant';
  }
  const TAG = { orig: ['原唱', 'tg-o'], cover: ['翻唱', 'tg-c'], variant: ['改编', 'tg-v'] };

  /* ---------------- 12 个真实官方榜单歌单池（不同风格） ---------------- */
  const RANKS = [
    { id: '3778678', name: '热歌榜', style: '华语流行', c1: '#ff6a6a', c2: '#c9184a', cover: 'https://p1.music.126.net/0SUEG8yDACfx0Bw2MYFv4Q==/109951170048519512.jpg' },
    { id: '3779629', name: '新歌榜', style: '最新上架', c1: '#38bdf8', c2: '#1d4ed8', cover: 'https://p1.music.126.net/5guhqPBTcIrrhLBotgaT6w==/109951170048511751.jpg' },
    { id: '19723756', name: '飙升榜', style: ' trending', c1: '#fb923c', c2: '#b45309', cover: 'https://p1.music.126.net/rIi7Qzy2i2Y_1QD7cd0MYA==/109951170048506929.jpg' },
    { id: '2884035', name: '原创榜', style: '原创音乐', c1: '#a78bfa', c2: '#6d28d9', cover: 'https://p2.music.126.net/BaP9nrocNTL3gGThysv4eQ==/109951170091896587.jpg' },
    { id: '60198', name: 'Billboard', style: '欧美榜', c1: '#34d399', c2: '#065f46', cover: 'https://p1.music.126.net/rwRsVIJHQ68gglhA6TNEYA==/109951165611413732.jpg' },
    { id: '71384707', name: '古典榜', style: '古典', c1: '#fcd34d', c2: '#92400e', cover: 'https://p2.music.126.net/urByD_AmfBDBrs7fA9-O8A==/109951167976973225.jpg' },
    { id: '745956260', name: '韩语榜', style: 'K-Pop', c1: '#f472b6', c2: '#9d174d', cover: 'https://p2.music.126.net/5oN9YaFznwNGXkmi8i2Ytw==/109951167430864741.jpg' },
    { id: '10520166', name: '国电榜', style: '电子', c1: '#22d3ee', c2: '#155e75', cover: 'https://p2.music.126.net/6la5fQwcd3YW6ZQHvTiZqw==/109951165611482698.jpg' },
    { id: '1978921795', name: '电音榜', style: '电音舞曲', c1: '#c084fc', c2: '#7e22ce', cover: 'https://p1.music.126.net/hXGObvXfsGtFjFvRhOYAkA==/109951170091888741.jpg' },
    { id: '991319590', name: '中文说唱榜', style: '嘻哈说唱', c1: '#facc15', c2: '#a16207', cover: 'https://p2.music.126.net/GgHbgDfGXHpE2YTchU7IvA==/109951171510498108.jpg' },
    { id: '14028249541', name: '全球说唱榜', style: '全球嘻哈', c1: '#fb7185', c2: '#881337', cover: 'https://p1.music.126.net/0hhFjP6WyIjHYDXKW5E7BA==/109951171535150782.jpg' },
    { id: '13372522766', name: '潮流风向榜', style: '潮流前沿', c1: '#4ade80', c2: '#166534', cover: 'https://p1.music.126.net/dIKA5e7jCncz2Br1Toxgaw==/109951170621574552.jpg' }
  ];
  RANKS[2].style = '飙升热歌';

  /* ---------------- 全局状态 ---------------- */
  const ST = {
    queue: [], idx: -1, playing: false,
    view: 'recommend', keyword: '', curRank: null,
    retry: 0, favorites: [], recent: [], mine: []
  };
  function loadPersist() {
    try {
      const p = JSON.parse(localStorage.getItem(PERSIST) || '{}');
      if (Array.isArray(p.queue)) ST.queue = p.queue.slice(0, 100);
      if (typeof p.idx === 'number' && p.idx >= -1 && p.idx < ST.queue.length) ST.idx = p.idx;
      if (Array.isArray(p.favorites)) ST.favorites = p.favorites;
      if (Array.isArray(p.recent)) ST.recent = p.recent;
      if (Array.isArray(p.mine)) ST.mine = p.mine;
    } catch (e) {}
  }
  function savePersist() {
    try {
      localStorage.setItem(PERSIST, JSON.stringify({
        queue: ST.queue, idx: ST.idx,
        favorites: ST.favorites, recent: ST.recent, mine: ST.mine
      }));
    } catch (e) {}
  }

  /* ---------------- 播放器（audio 常驻 #sink） ---------------- */
  let audio = null;
  function ensureAudio() {
    if (audio) return audio;
    audio = document.createElement('audio');
    audio.preload = 'auto';
    audio.referrerPolicy = 'no-referrer';
    $('sink').appendChild(audio);
    audio.addEventListener('timeupdate', updateBar);
    audio.addEventListener('loadedmetadata', updateBar);
    audio.addEventListener('ended', () => next(true));
    audio.addEventListener('error', onAudioError);
    return audio;
  }
  function curTrack() { return ST.idx >= 0 ? ST.queue[ST.idx] : null; }
  function playIdx(i, autoplay = true) {
    if (i < 0 || i >= ST.queue.length) return;
    ST.idx = i; ST.retry = 0;
    const t = ST.queue[i], a = ensureAudio();
    a.src = streamUrl(t.sid, 0);
    addRecent(t);
    savePersist();
    renderPlaying();
    if (autoplay) a.play().then(() => { ST.playing = true; renderPlaying(); })
      .catch(() => { toast('点一下播放键开始'); ST.playing = false; renderPlaying(); });
  }
  function toggle() {
    const a = ensureAudio();
    if (!curTrack()) { if (ST.queue.length) playIdx(0); return; }
    if (a.paused) a.play().then(() => { ST.playing = true; renderPlaying(); }).catch(() => {});
    else { a.pause(); ST.playing = false; renderPlaying(); }
  }
  function next(auto) {
    if (!ST.queue.length) return;
    playIdx((ST.idx + 1) % ST.queue.length, auto !== false || ST.playing);
  }
  function prev() {
    if (!ST.queue.length) return;
    playIdx((ST.idx - 1 + ST.queue.length) % ST.queue.length, ST.playing);
  }
  function onAudioError() {
    if (ST.retry < STREAM_HOSTS.length - 1) {
      ST.retry++;
      const t = curTrack(); if (!t) return;
      audio.src = streamUrl(t.sid, ST.retry);
      audio.load();
      if (ST.playing) audio.play().catch(() => {});
      return;
    }
    toast('这首暂时取不到音频，试试下一首');
    ST.playing = false; renderPlaying();
  }
  function addRecent(t) {
    ST.recent = [t].concat(ST.recent.filter(x => x.sid !== t.sid)).slice(0, 30);
  }
  function toast(msg, ms) {
    const el = $('music-toast') || $('toast');
    if (!el) return;
    el.textContent = msg; el.classList.add('on');
    clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('on'), ms || 2400);
  }

  /* ---------------- 渲染：歌单卡片 / 歌曲行 / 播放条 ---------------- */
  function songRow(t, i, from) {
    const cls = classify(t.title, t.sid), tg = TAG[cls];
    const fav = ST.favorites.some(x => x.sid === t.sid);
    const row = document.createElement('div');
    row.className = 'kb-song' + (curTrack() && curTrack().sid === t.sid ? ' on' : '');
    row.innerHTML =
      '<span class="kb-song-n">' + (i + 1) + '</span>' +
      '<div class="kb-song-m"><div class="kb-song-t">' + esc(t.title) + '<span class="kb-tag ' + tg[1] + '">' + tg[0] + '</span></div>' +
      '<div class="kb-song-a">' + esc(t.artist || '未知歌手') + '</div></div>' +
      '<button class="kb-fav' + (fav ? ' on' : '') + '" title="收藏">♥</button>';
    row.addEventListener('click', () => {
      // 从该曲开始连播当前列表
      const list = (from && from.slice) ? from : ST.queue;
      ST.queue = list.slice(); playIdx(ST.queue.findIndex(x => x.sid === t.sid) >= 0 ? ST.queue.findIndex(x => x.sid === t.sid) : i);
      savePersist();
    });
    row.querySelector('.kb-fav').addEventListener('click', e => {
      e.stopPropagation();
      toggleFav(t);
      row.querySelector('.kb-fav').classList.toggle('on', ST.favorites.some(x => x.sid === t.sid));
    });
    return row;
  }
  function toggleFav(t) {
    const i = ST.favorites.findIndex(x => x.sid === t.sid);
    if (i >= 0) { ST.favorites.splice(i, 1); toast('已取消收藏'); }
    else { ST.favorites.unshift(t); toast('已收藏'); }
    savePersist();
  }
  function renderSongs(container, songs) {
    container.innerHTML = '';
    if (!songs.length) { container.innerHTML = '<div class="kb-empty">没有歌曲</div>'; return; }
    const frag = document.createDocumentFragment();
    songs.slice(0, 80).forEach((t, i) => frag.appendChild(songRow(t, i, songs)));
    container.appendChild(frag);
  }

  /* ---------------- 视图：推荐（不同风格歌单） ---------------- */
  function shuffled(arr) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1));[a[i], a[j]] = [a[j], a[i]]; } return a; }
  function buildRecommend() {
    const wrap = $('kb-rec-list');
    wrap.innerHTML = '';
    // 每次刷新随机取 6 个不同风格
    shuffled(RANKS).slice(0, 6).forEach(r => {
      const card = document.createElement('div');
      card.className = 'kb-card';
      card.style.setProperty('--c1', r.c1); card.style.setProperty('--c2', r.c2);
      card.innerHTML =
        '<div class="kb-card-cover"><img src="' + esc(r.cover) + '" alt="" loading="lazy" onerror=this.remove()></div>' +
        '<div class="kb-card-name">' + esc(r.name) + '</div>' +
        '<div class="kb-card-style">' + esc(r.style) + '</div>';
      card.addEventListener('click', () => openPlaylist(r));
      wrap.appendChild(card);
    });
    // 新歌速递：随机一个榜单的前几首
    const fresh = RANKS.find(x => x.id === '3779629') || RANKS[0];
    const box = $('kb-fresh-list');
    box.innerHTML = '<div class="kb-loading">正在载入新歌…</div>';
    playlistRaw(fresh.id).then(j => {
      const songs = j.map(toTrack).filter(Boolean);
      renderSongs(box, shuffled(songs).slice(0, 8));
    }).catch(e => { box.innerHTML = '<div class="kb-empty">载入失败：' + esc(e.message) + '</div>'; });
  }

  /* ---------------- 视图：排行榜（全部官方榜单） ---------------- */
  function buildRanks() {
    const wrap = $('kb-rank-list');
    wrap.innerHTML = '';
    RANKS.forEach(r => {
      const row = document.createElement('div');
      row.className = 'kb-rank-item';
      row.innerHTML =
        '<div class="kb-rank-cover" style="--c1:' + r.c1 + ';--c2:' + r.c2 + '"><img src="' + esc(r.cover) + '" alt="" loading="lazy" onerror=this.remove()></div>' +
        '<div class="kb-rank-info"><div class="kb-rank-name">' + esc(r.name) + '</div><div class="kb-rank-style">' + esc(r.style) + ' · 官方榜单</div></div>' +
        '<span class="kb-arrow">›</span>';
      row.addEventListener('click', () => openPlaylist(r));
      wrap.appendChild(row);
    });
  }

  /* ---------------- 视图：歌单详情 ---------------- */
  function openPlaylist(r) {
    ST.curRank = r;
    switchView('detail');
    $('kb-detail-name').textContent = r.name;
    $('kb-detail-style').textContent = r.style + ' · 官方榜单';
    const cover = $('kb-detail-cover');
    cover.style.background = 'linear-gradient(135deg,' + r.c1 + ',' + r.c2 + ')';
    cover.innerHTML = '<img src="' + esc(r.cover) + '" alt="" loading="lazy" onerror=this.remove()>';
    const box = $('kb-detail-list');
    box.innerHTML = '<div class="kb-loading">正在载入歌单…</div>';
    playlistRaw(r.id).then(j => {
      const songs = j.map(toTrack).filter(Boolean);
      r._songs = songs;
      renderSongs(box, songs);
    }).catch(e => { box.innerHTML = '<div class="kb-empty">载入失败：' + esc(e.message) + '</div>'; });
  }

  /* ---------------- 视图：搜索 ---------------- */
  function doSearch() {
    const kw = $('kb-search-input').value.trim();
    if (!kw) { toast('输入歌名或歌手'); return; }
    ST.keyword = kw;
    const box = $('kb-search-list');
    box.innerHTML = '<div class="kb-loading">搜索中…</div>';
    searchRaw(kw, 30).then(j => {
      let songs = j.map(toTrack).filter(Boolean);
      // 原唱优先排序
      const ord = { orig: 0, variant: 1, cover: 2 };
      songs.sort((a, b) => ord[classify(a.title, a.sid)] - ord[classify(b.title, b.sid)]);
      $('kb-search-hint').textContent = '找到 ' + songs.length + ' 首 · 原唱已排前面';
      renderSongs(box, songs);
    }).catch(e => { box.innerHTML = '<div class="kb-empty">搜索失败：' + esc(e.message) + '</div>'; });
  }

  /* ---------------- 视图：我的（收藏/最近/自建歌单） ---------------- */
  function buildMine() {
    const tabs = { fav: ST.favorites, recent: ST.recent, mine: ST.mine };
    const active = ST._mineTab || 'fav';
    document.querySelectorAll('#tab-mine .kb-mine-tab').forEach(b => b.classList.toggle('on', b.dataset.t === active));
    renderSongs($('kb-mine-list'), tabs[active]);
  }

  /* ---------------- 路由 ---------------- */
  const VIEWS = ['recommend', 'ranks', 'search', 'mine', 'detail'];
  function switchView(v) {
    ST.view = v;
    document.querySelectorAll('#s-music .kb-view').forEach(el => el.classList.toggle('on', el.id === 'kb-view-' + v));
    document.querySelectorAll('#s-music .kb-nav-tab').forEach(b => b.classList.toggle('on', b.dataset.v === v));
    $('kb-back').classList.toggle('hide', v !== 'detail');
    window.location.hash = '#/music/' + v;
  }
  function applyHash() {
    const m = location.hash.match(/^#\/music\/(\w+)/);
    if (m && VIEWS.indexOf(m[1]) >= 0 && m[1] !== 'detail') switchView(m[1]);
  }

  /* ---------------- 播放条 ---------------- */
  function renderPlaying() {
    const t = curTrack();
    $('kb-bar-title').textContent = t ? t.title : '未播放';
    $('kb-bar-artist').textContent = t ? t.artist : '选一首开始';
    $('kb-bar-play').textContent = ST.playing ? '❚❚' : '▶';
    document.querySelectorAll('.kb-song').forEach((row, i) => row.classList.toggle('on', t && ST.queue[i] && ST.queue[i].sid === t.sid));
    const disc = $('kb-bar-disc');
    disc.classList.toggle('spin', ST.playing);
  }
  function updateBar() {
    const a = audio; if (!a) return;
    const d = a.duration || 0;
    $('kb-bar-cur').textContent = fmt(a.currentTime);
    $('kb-bar-dur').textContent = fmt(d);
    const p = d ? Math.min(100, a.currentTime / d * 100) : 0;
    $('kb-bar-fill').style.width = p + '%';
    // 进度持久化（节流）
    const now = Date.now();
    if (!updateBar._t || now - updateBar._t > 4000) { updateBar._t = now; savePersist(); }
  }

  /* ---------------- 进入/退出音乐页（audio 常驻） ---------------- */
  function enter() {
    // 记录来源页（退出时返回），避免回到主页丢失房间
    const cur = document.querySelector('.screen.on');
    if (cur && cur.id !== 's-music') ST._from = cur.id;
    showScreen('s-music');
    applyHash();
    // 恢复上次播放的曲目（不自动播，等用户点；但 audio.src 保持，方便继续）
    if (curTrack() && audio && !audio.src) audio.src = streamUrl(curTrack().sid, 0);
    renderPlaying();
  }
  function showScreen(id) {
    document.querySelectorAll('.screen').forEach(el => el.classList.toggle('on', el.id === id));
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    loadPersist();
    buildRecommend();
    buildRanks();
    buildMine();
    ensureAudio();
    // 恢复进度：设置 src 但不自动播（浏览器策略），进度由 loadedmetadata 后 seek
    if (curTrack()) {
      audio.src = streamUrl(curTrack().sid, 0);
      audio.addEventListener('loadedmetadata', () => {
        const p = JSON.parse(localStorage.getItem(PERSIST) || '{}');
        if (typeof p.pos === 'number' && p.pos > 0 && p.pos < (audio.duration || 1e9)) {
          try { audio.currentTime = p.pos; } catch (e) {}
        }
      }, { once: true });
    }
    renderPlaying();

    // 绑定
    $('kb-back').addEventListener('click', () => switchView('recommend'));
    document.querySelectorAll('.kb-nav-tab').forEach(b => b.addEventListener('click', () => {
      if (b.dataset.v === 'mine') buildMine();
      switchView(b.dataset.v);
    }));
    $('kb-search-btn').addEventListener('click', doSearch);
    $('kb-search-input').addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
    $('kb-bar-play').addEventListener('click', toggle);
    $('kb-bar-prev').addEventListener('click', prev);
    $('kb-bar-next').addEventListener('click', next);
    $('kb-bar-prog').addEventListener('click', e => {
      const d = audio && audio.duration; if (!d) return;
      const r = e.currentTarget.getBoundingClientRect();
      try { audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d; } catch (er) {}
    });
    $('kb-fresh-more').addEventListener('click', () => {
      switchView('ranks');
    });
    $('kb-detail-playall').addEventListener('click', () => {
      const songs = ST.curRank && ST.curRank._songs;
      if (!songs || !songs.length) { toast('歌单还在载入'); return; }
      ST.queue = songs.slice(); playIdx(0); savePersist();
      toast('已开始播放《' + (ST.curRank.name) + '》');
    });
    document.querySelectorAll('#tab-mine .kb-mine-tab').forEach(b => b.addEventListener('click', () => {
      ST._mineTab = b.dataset.t; buildMine();
    }));
    $('kb-mine-clear').addEventListener('click', () => {
      const key = ST._mineTab || 'fav';
      if (key === 'fav') ST.favorites = [];
      else if (key === 'recent') ST.recent = [];
      else ST.mine = [];
      savePersist(); buildMine(); toast('已清空');
    });
    $('kb-exit').addEventListener('click', () => {
      const back = ST._from && document.getElementById(ST._from) ? ST._from : 's-home';
      showScreen(back);
      history.replaceState(null, '', location.pathname);
    });
    window.addEventListener('hashchange', () => {
      if (/^#\/music/.test(location.hash)) { if (!$('s-music').classList.contains('on')) enter(); else applyHash(); }
    });
    // 直接以音乐 hash 打开时自动进入音乐页
    if (/^#\/music/.test(location.hash)) enter();
  }

  window.KBMusic = { init, enter, switchView, openPlaylist, playIdx, toggle, state: ST };
})();
