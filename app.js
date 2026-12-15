/* 临时通话 —— 点对点语音 · 无数据库
 * 信令：PeerJS 公共云（只转发握手信息，不保存任何数据）
 * 媒体：WebRTC 全网状直连
 * 房间发现：房间号 + 密码 -> SHA-256 -> 固定 Peer ID
 */
(() => {
'use strict';

const $ = id => document.getElementById(id);
const CFG = { createKey: 'kkkkkk', ns: 'kb-call-v2', pingMs: 2000 };

/* 一起听 · Meting 接口（默认公共实例，可在弹窗里换成自己部署的 Meting-API） */
const METING_HOSTS = [
  'https://api.qijieya.cn/meting/?',
  'https://met.liiiu.cn/meting/api?'
];
function normalizeBase(b) {
  b = String(b || '').trim();
  if (!b) return '';
  if (!/[?&]$/.test(b)) b += (b.indexOf('?') >= 0 ? '&' : '?');
  return b;
}
function metingHost(alt) {
  const custom = normalizeBase(localStorage.getItem('kbcall.meting') || '');
  const list = custom ? [custom, ...METING_HOSTS] : METING_HOSTS.slice();
  return list[(alt ? 1 : 0) % list.length];
}

/* 一起听 · 内置歌单（走 Meting 接口取音频流） */
const SONGS = [
  { sid: '2668397359', title: '晴天', artist: 'RyaVocal', dur: 271 },
  { sid: '1330348068', title: '起风了', artist: '买辣椒也用券', dur: 326 },
  { sid: '449818741', title: '光年之外', artist: 'G.E.M.邓紫棋', dur: 236 },
  { sid: '3396657990', title: '夜曲', artist: '阿杰', dur: 238 },
  { sid: '3404293607', title: '稻香', artist: 'Lie', dur: 218 },
  { sid: '3435952301', title: '告白气球', artist: '非常电台', dur: 237 },
  { sid: '3343236872', title: '小幸运', artist: '田馥甄的小迷妹', dur: 264 },
  { sid: '28815250', title: '平凡之路', artist: '朴树', dur: 302 },
  { sid: '32507038', title: '演员', artist: '薛之谦', dur: 261 },
  { sid: '28285910', title: '岁月神偷', artist: '金玟岐', dur: 244 },
  { sid: '25706282', title: '夜空中最亮的星', artist: '逃跑计划', dur: 252 },
  { sid: '156374', title: '突然的自我', artist: '伍佰 & China Blue', dur: 215 }
];

const PEER_OPTS = {
  debug: 1,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:global.stun.twilio.com:3478' }
    ]
  }
};

const S = {
  name: '', role: '', room: '', pwd: '',
  peer: null, selfId: '', hostId: '', hostConn: null,
  stream: null, hasMic: false, micOn: false, banned: false, forceMuted: false, joined: false,
  list: [], order: 0,
  conns: new Map(),   // 房主：peerId -> DataConnection
  calls: new Map(),   // peerId -> MediaConnection
  audios: new Map(),  // peerId -> HTMLAudioElement
  levels: new Map(),  // peerId -> {an, buf}
  rttMap: new Map(),  // peerId -> {ms, at}
  pending: new Map(), // nonce -> sentAt
  tick: null, raf: 0, ac: null, managing: '', loadTimer: null,
  out: null, blankTrack: null, camStream: null, camOn: false, camLock: false, enablingCam: false,
  remoteStreams: new Map(), lastSig: ''
};

/* ---------------- 工具 ---------------- */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const clean = s => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
const initial = s => { const a = [...String(s || '?')]; return (a[0] || '?').toUpperCase(); };
const now = () => (performance && performance.now ? performance.now() : Date.now());

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(el => el.classList.toggle('on', el.id === id));
}
function toast(msg, ms) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), ms || 2600);
}
function setLoad(title, sub) {
  $('load-title').textContent = title || '正在连接…';
  $('load-sub').textContent = sub || '';
}
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch (e) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); document.execCommand('copy');
    document.body.removeChild(ta); return true;
  } catch (e) { return false; }
}

/* ---------------- 房间 ID 派生 ---------------- */
async function sha256hex(str) {
  const buf = new TextEncoder().encode(str);
  if (window.crypto && crypto.subtle && crypto.subtle.digest) {
    try {
      const d = await crypto.subtle.digest('SHA-256', buf);
      return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (e) { /* 非安全上下文时降级 */ }
  }
  let out = '';
  for (let k = 0; k < 3; k++) {
    let h = (2166136261 ^ (k * 0x9e37 + 1)) >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}
async function roomPeerId(room, pwd) {
  const hex = await sha256hex(CFG.ns + '|' + room + '|' + pwd);
  return 'kb' + hex.slice(0, 20);
}

/* ---------------- 麦克风 ---------------- */
async function requestMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return { stream: null, err: { name: 'SecurityError', message: '浏览器不支持麦克风（需要 HTTPS）' } };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    });
    return { stream, err: null };
  } catch (e) {
    return { stream: null, err: e };
  }
}
async function micPermissionState() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) return 'unknown';
    const p = await navigator.permissions.query({ name: 'microphone' });
    return p.state;
  } catch (e) { return 'unknown'; }
}
function micErrorToast(err) {
  const n = (err && err.name) || '';
  if (n === 'NotAllowedError' || n === 'PermissionDeniedError') {
    toast('麦克风权限被拒绝。请点击地址栏左侧的锁图标 → 允许麦克风，然后刷新页面', 6000);
  } else if (n === 'NotFoundError' || n === 'DevicesNotFoundError') {
    toast('没有检测到麦克风设备', 4200);
  } else if (n === 'NotReadableError' || n === 'TrackStartError') {
    toast('麦克风被其他程序占用，关掉占用它的程序后重试', 4800);
  } else if (n === 'SecurityError') {
    toast('当前页面不是 HTTPS，浏览器不允许使用麦克风', 4800);
  } else {
    toast('无法打开麦克风：' + (err && err.message ? err.message : '未知错误'), 4800);
  }
}
async function getMic() {
  const { stream } = await requestMic();
  return stream;
}
function getAC() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!S.ac) { try { S.ac = new AC(); } catch (e) { return null; } }
  return S.ac;
}
function makeSilentStream() {
  try {
    const ac = getAC(); if (!ac) return new MediaStream();
    const dest = ac.createMediaStreamDestination();
    const osc = ac.createOscillator();
    const g = ac.createGain();
    g.gain.value = 0;
    osc.connect(g); g.connect(dest); osc.start();
    return dest.stream;
  } catch (e) { return new MediaStream(); }
}
function applyMic() {
  if (!S.stream) return;
  S.stream.getAudioTracks().forEach(t => { try { t.enabled = !!S.micOn; } catch (e) {} });
}
/* ---------------- 摄像头 ---------------- */
function blankVideoTrack() {
  if (S.blankTrack && S.blankTrack.readyState === 'live') return S.blankTrack;
  try {
    const cv = document.createElement('canvas');
    cv.width = 2; cv.height = 2;
    const g = cv.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, 2, 2);
    S.blankTrack = cv.captureStream(1).getVideoTracks()[0];
  } catch (e) { S.blankTrack = null; }
  return S.blankTrack;
}
/* 发送流：当前音轨 + （摄像头 或 占位视频轨），占位轨让后续开摄像头可以 replaceTrack 热切换 */
function buildOut() {
  const tracks = [];
  if (S.stream) S.stream.getAudioTracks().forEach(t => tracks.push(t));
  const v = (S.camOn && S.camStream) ? S.camStream.getVideoTracks()[0] : blankVideoTrack();
  if (v) tracks.push(v);
  S.out = new MediaStream(tracks);
  return S.out;
}
function outStream() { return S.out || buildOut(); }

async function requestCam() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return { stream: null, err: { name: 'SecurityError' } };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false
    });
    return { stream, err: null };
  } catch (e) { return { stream: null, err: e }; }
}
function camErrorToast(err) {
  const n = (err && err.name) || '';
  if (n === 'NotAllowedError' || n === 'PermissionDeniedError') toast('摄像头权限被拒绝，请在地址栏允许摄像头后重试', 5200);
  else if (n === 'NotFoundError' || n === 'DevicesNotFoundError') toast('没有检测到摄像头设备', 4200);
  else if (n === 'NotReadableError') toast('摄像头被其他程序占用', 4200);
  else toast('无法打开摄像头：' + (n || '未知错误'), 4200);
}
function videoSenderOf(call) {
  const pc = call && call.peerConnection;
  if (!pc) return null;
  try { return pc.getSenders().find(x => x.track && x.track.kind === 'video') || null; } catch (e) { return null; }
}
async function enableCam() {
  if (S.camLock) { toast('房主已关闭你的摄像头，需房主允许'); return false; }
  if (S.camOn || S.enablingCam) return false;
  S.enablingCam = true;
  const r = await requestCam();
  S.enablingCam = false;
  if (!r.stream || !r.stream.getVideoTracks().length) { camErrorToast(r.err); updateCamUI(); return false; }
  S.camStream = r.stream;
  S.camOn = true;
  const t = r.stream.getVideoTracks()[0];
  buildOut();
  S.calls.forEach(call => { const sd = videoSenderOf(call); if (sd) { try { sd.replaceTrack(t); } catch (e) {} } });
  updateCamUI(); notifyCam(); render();
  toast('摄像头已开启');
  return true;
}
function stopCam(silent) {
  if (!S.camStream && !S.camOn) { updateCamUI(); return; }
  const blank = blankVideoTrack();
  S.calls.forEach(call => { const sd = videoSenderOf(call); if (sd) { try { sd.replaceTrack(blank); } catch (e) {} } });
  if (S.camStream) S.camStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
  S.camStream = null;
  S.camOn = false;
  buildOut();
  updateCamUI(); notifyCam(); render();
  if (!silent) toast('摄像头已关闭');
}
function notifyCam() {
  if (isHost()) {
    const me = find(S.selfId);
    if (me) me.cam = S.camOn;
    pushList();
  } else if (S.hostConn && S.hostConn.open) {
    try { S.hostConn.send({ t: 'cam', on: S.camOn }); } catch (e) {}
  }
}
function updateCamUI() {
  const b = $('btn-cam');
  if (!b) return;
  b.classList.toggle('on', !!S.camOn);
  b.classList.toggle('locked', !!S.camLock);
  b.title = S.camLock ? '房主已关闭你的摄像头' : (S.camOn ? '关闭摄像头' : '开启摄像头');
  const l = $('cam-label');
  if (l) l.textContent = S.camOn ? '关摄像头' : '摄像头';
}

function updateMicUI() {
  const on = S.micOn && S.hasMic;
  $('ic-mic').classList.toggle('hide', !on);
  $('ic-mic-off').classList.toggle('hide', on);
  $('mic-label').textContent = !S.hasMic ? '无麦克风' : (on ? '麦克风' : '已关闭');
  const b = $('btn-mic');
  b.classList.toggle('muted', !on);
  const lockedMic = !!S.forceMuted;
  b.classList.toggle('locked', lockedMic);
  b.title = S.forceMuted ? '房主已关闭你的麦克风' : (!S.hasMic ? '点击授权麦克风' : (on ? '点击关闭麦克风' : '点击打开麦克风'));
  const bar = $('micbar');
  if (bar) bar.classList.toggle('hide', !(S.role && S.selfId) || S.hasMic);
}

/* 点击授权：拿到麦克风后，直接把新轨道塞进已有连接，不用重新进房 */
async function enableMic() {
  if (S.banned) { toast('你已被房主禁言'); return false; }
  if (S.enablingMic) return false;
  S.enablingMic = true;
  toast('正在请求麦克风权限…', 1600);
  const { stream, err } = await requestMic();
  S.enablingMic = false;

  if (!stream || !stream.getAudioTracks().length) {
    micErrorToast(err);
    updateMicUI();
    return false;
  }
  const track = stream.getAudioTracks()[0];
  const old = S.stream;
  S.stream = stream;
  S.hasMic = true;
  S.micOn = true;
  applyMic();

  // 复用已有 PeerConnection
  S.calls.forEach(call => {
    const pc = call.peerConnection;
    if (!pc) return;
    try {
      pc.getSenders().forEach(s => {
        if (s.track && s.track.kind === 'audio') s.replaceTrack(track);
      });
    } catch (e) {}
  });

  if (old) old.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
  S.levels.delete(S.selfId);
  attachLevel(S.selfId, S.stream);
  buildOut();
  updateMicUI();

  if (isHost()) { const me = find(S.selfId); if (me) me.mic = true; pushList(); }
  else sendMicState();
  toast('麦克风已开启，可以说话了');
  return true;
}

/* ---------------- 一起听 ---------------- */
function sidOf(url) {
  const m = String(url || '').match(/[?&]id=(\d+)/);
  return m ? m[1] : '';
}
/* 按 Meting 协议载入歌单：?server=netease&type=playlist&id=xxx
   （取 JSON 用允许跨域的实例，取音频仍用已验证的实例） */
async function loadPlaylist(raw, quiet) {
  const txt = String(raw || '').trim();
  if (!txt) return;
  const m = txt.match(/(\d{3,})/);
  if (!m) { if (!quiet) toast('请填网易云歌单 ID 或分享链接'); return; }
  const id = m[1];
  const btn = $('mu-pl-go');
  if (btn && !quiet) { btn.disabled = true; btn.textContent = '载入中'; }
  try {
    let arr = null, lastErr = null;
    for (let i = 0; i < 2 && !arr; i++) {
      try {
        const url = metingHost(i) + 'server=netease&type=playlist&id=' + encodeURIComponent(id);
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const j = await res.json();
        if (!Array.isArray(j) || !j.length) throw new Error('歌单为空或 ID 不对');
        arr = j;
      } catch (e) { lastErr = e; }
    }
    if (!arr) throw (lastErr || new Error('接口不可用'));
    SONGS.length = 0;
    arr.slice(0, 60).forEach(o => {
      const sid = sidOf(o.url) || (o.id ? String(o.id) : '');
      if (!sid) return;
      SONGS.push({ sid, title: o.title || o.name || '未命名', artist: o.author || o.artist || '', dur: 0 });
    });
    if (!SONGS.length) throw new Error('没有可用的歌曲');
    localStorage.setItem('kbcall.playlist', id);
    localStorage.removeItem('kbcall.customSongs');
    const list = $('mu-list');
    if (list) list.dataset.built = '';
    renderMusicUI();
    if (!quiet) toast('已载入 ' + SONGS.length + ' 首');
  } catch (e) {
    if (!quiet) toast('歌单载入失败：' + (e.message || '网络错误'), 3800);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '载入'; }
  }
}
function musicUrl(sid, alt) {
  return metingHost(alt) + 'type=url&server=netease&id=' + encodeURIComponent(sid);
}
function musicPos() {
  const el = S.musicEl;
  return el ? (el.currentTime || 0) : 0;
}
function ensureMusicEl() {
  if (S.musicEl) return S.musicEl;
  const a = document.createElement('audio');
  a.preload = 'auto';
  a.referrerPolicy = 'no-referrer';
  const v = clamp(parseInt(localStorage.getItem('kbcall.muvol') || '80', 10) || 80, 0, 100);
  a.volume = v / 100;
  document.getElementById('sink').appendChild(a);
  a.addEventListener('ended', onMusicEnded);
  a.addEventListener('error', onMusicError);
  S.musicEl = a;
  return a;
}
function setMediaPos(el, pos) {
  const go = () => { try { if (isFinite(pos)) el.currentTime = Math.max(0, pos); } catch (e) {} };
  if (!el) return;
  if (el.readyState >= 1) go();
  else el.addEventListener('loadedmetadata', go, { once: true });
}
function rttHalf() {
  const r = S.rttMap.get(S.hostId);
  const ms = r && r.ms ? r.ms : 160;
  return Math.min(1.2, ms / 2000);
}
function fmtTime(t) {
  t = Math.max(0, Math.floor(t || 0));
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
}
function musicWire(act) {
  if (!S.music) return null;
  return {
    t: 'music', act: act || 'sync',
    sid: S.music.sid, title: S.music.title, artist: S.music.artist,
    dur: S.music.dur || 0, idx: S.music.idx != null ? S.music.idx : -1,
    playing: !!S.music.playing, pos: musicPos()
  };
}
function musicBroadcast(act) {
  const msg = musicWire(act);
  if (!msg) return;
  S.conns.forEach(c => { try { if (c.open) c.send(msg); } catch (e) {} });
}
function musicSyncTick() {
  if (!isHost() || !S.music || !S.music.playing) return;
  const el = S.musicEl;
  if (!el || el.readyState < 2 || !(el.duration > 0)) return;
  const t = Date.now();
  if (t - (S.musicSyncAt || 0) < 6000) return;
  S.musicSyncAt = t;
  musicBroadcast('sync');
}
function hostPlayIndex(i) {
  const song = SONGS[i];
  if (!song) return;
  const el = ensureMusicEl();
  const same = S.music && S.music.sid === song.sid;
  S.musicRetry = 0;
  S.music = { sid: song.sid, title: song.title, artist: song.artist, dur: song.dur, idx: i, playing: true };
  if (!same) {
    el.src = musicUrl(song.sid);
    setMediaPos(el, 0);
  }
  el.play().then(() => { musicBroadcast('play'); S.musicSyncAt = Date.now(); })
    .catch(() => { toast('浏览器拦截了播放，再点一次「播放」', 3600); });
  renderMusicUI();
}
function hostToggle() {
  if (!S.music) { hostPlayIndex(0); return; }
  const el = ensureMusicEl();
  if (S.music.playing) {
    el.pause();
    S.music.playing = false;
    musicBroadcast('pause');
  } else {
    S.music.playing = true;
    el.play().then(() => { musicBroadcast('play'); S.musicSyncAt = Date.now(); }).catch(() => {});
  }
  renderMusicUI();
}
function hostStep(dir) {
  const n = SONGS.length;
  const cur = S.music && S.music.idx != null ? S.music.idx : -1;
  hostPlayIndex(((cur + dir) % n + n) % n);
}
function onMusicEnded() {
  if (!isHost()) return;
  hostStep(1);
}
function onMusicError() {
  if (!S.music || !S.musicEl) return;
  const n = S.musicRetry || 0;
  if (n < 4) {
    S.musicRetry = n + 1;
    const alt = (S.musicRetry % 2) === 0;
    setTimeout(() => {
      if (!S.music || !S.musicEl) return;
      try {
        S.musicEl.src = musicUrl(S.music.sid, alt);
        S.musicEl.load();
        if (S.music.playing) S.musicEl.play().catch(() => {});
      } catch (e) {}
    }, 700 * S.musicRetry);
    return;
  }
  toast('这首取不到音频，换一首试试', 3200);
}
function markMuBlocked() {
  if (S.muWarned) return;
  S.muWarned = true;
  toast('浏览器拦截了自动播放，点一下屏幕即可听', 4200);
  const b = $('mu-play');
  if (b) b.textContent = '点击播放';
  document.addEventListener('click', () => {
    if (S.music && S.music.playing && S.musicEl && S.musicEl.paused) S.musicEl.play().catch(() => {});
  }, true);
}
function guestMusic(msg) {
  if (!msg || !msg.sid) return;
  const el = ensureMusicEl();
  if (!S.music || S.music.sid !== msg.sid) {
    S.music = { sid: msg.sid, title: msg.title || '', artist: msg.artist || '', dur: msg.dur || 0, idx: msg.idx != null ? msg.idx : -1, playing: !!msg.playing };
    el.src = musicUrl(msg.sid);
    S.musicRetry = 0;
  }
  S.music.playing = !!msg.playing;
  if (msg.idx != null) S.music.idx = msg.idx;
  if (msg.dur) S.music.dur = msg.dur;

  if (!msg.playing) {
    el.pause();
    setMediaPos(el, msg.pos || 0);
    renderMusicUI();
    return;
  }
  const rxAt = performance.now();
  const base = msg.pos || 0;
  const half = rttHalf();
  const target = () => base + half + (performance.now() - rxAt) / 1000;

  if (msg.act === 'sync' && el.readyState >= 1 && !el.paused && Math.abs(el.currentTime - target()) < 1.2) {
    renderMusicUI();
    return;
  }
  const begin = () => {
    try { el.currentTime = Math.max(0, target()); } catch (e) {}
    if (el.paused) el.play().catch(markMuBlocked);
  };
  if (el.readyState >= 1) begin();
  else el.addEventListener('loadedmetadata', begin, { once: true });
  renderMusicUI();
}
function renderMusicUI() {
  const wrap = $('music-wrap');
  if (!wrap) return;
  const m = S.music;
  $('mu-title').textContent = m ? m.title : '还没有播放';
  $('mu-artist').textContent = m ? (m.artist || '') : (isHost() ? '房主选一首开始' : '等房主放歌');
  $('mu-disc').classList.toggle('on', !!(m && m.playing));
  $('mu-play').textContent = m && m.playing ? '暂停' : '播放';
  const locked = !isHost();
  ['mu-play', 'mu-prev', 'mu-next'].forEach(id => { const b = $(id); if (b) b.disabled = locked; });
  $('mu-hint').textContent = isHost() ? '你放歌，房间里所有人同步听。' : '房主控制播放，你这边自动同步。';
  const list = $('mu-list');
  if (list && !list.dataset.built) {
    list.innerHTML = '';
    SONGS.forEach((song, i) => {
      const d = document.createElement('div');
      d.className = 'mu-item';
      d.dataset.i = String(i);
      const t = document.createElement('span');
      t.textContent = (i + 1) + '. ' + song.title;
      const a = document.createElement('small');
      a.textContent = song.artist;
      d.appendChild(t); d.appendChild(a);
      list.appendChild(d);
    });
    list.dataset.built = '1';
  }
  if (list) {
    [...list.children].forEach((el, i) => {
      el.classList.toggle('on', !!(m && m.sid && m.sid === SONGS[i].sid));
      el.classList.toggle('locked', locked);
    });
  }
}
function updateMusicProgress() {
  if (!S.music || !S.musicEl) return;
  const el = S.musicEl;
  const d = (isFinite(el.duration) && el.duration > 0) ? el.duration : (S.music.dur || 0);
  const cur = el.currentTime || 0;
  const curEl = $('mu-cur'), durEl = $('mu-dur'), bar = $('mu-bar');
  if (!curEl) return;
  curEl.textContent = fmtTime(cur);
  durEl.textContent = fmtTime(d);
  bar.style.width = (d ? Math.min(100, (cur / d) * 100) : 0) + '%';
}

/* ---------------- 音频播放 ---------------- */
function attachStream(pid, stream) {
  let a = S.audios.get(pid);
  if (!a) {
    a = document.createElement('audio');
    a.autoplay = true;
    a.setAttribute('playsinline', '');
    a.dataset.peer = pid;
    a.srcObject = stream;
    $('sink').appendChild(a);
    S.audios.set(pid, a);
  } else if (a.srcObject !== stream) {
    a.srcObject = stream;
  }
  const p = find(pid);
  a.volume = clamp((p && p.vol != null ? p.vol : 100) / 100, 0, 1);
  a.play().catch(() => {
    if (!S.warnedAudio) { S.warnedAudio = true; toast('浏览器拦截了自动播放，点一下屏幕即可听到声音', 4200); }
    if (!S.clickBound) {
      S.clickBound = true;
      document.addEventListener('click', () => {
        S.audios.forEach(x => { try { x.play(); } catch (e) {} });
      }, true);
    }
  });
  S.remoteStreams.set(pid, stream);
  const pp = find(pid);
  if (pp && pp.cam) render();
  attachLevel(pid, stream);
}
function detachStream(pid) {
  const a = S.audios.get(pid);
  if (a) { try { a.srcObject = null; a.remove(); } catch (e) {} S.audios.delete(pid); }
  S.levels.delete(pid);
  S.remoteStreams.delete(pid);
  const c = S.calls.get(pid);
  if (c) { try { c.close(); } catch (e) {} S.calls.delete(pid); }
}
function attachLevel(pid, stream) {
  try {
    const ac = getAC(); if (!ac) return;
    if (!stream || !stream.getAudioTracks().length) return;
    const src = ac.createMediaStreamSource(stream);
    const an = ac.createAnalyser();
    an.fftSize = 512; an.smoothingTimeConstant = 0.55;
    const g = ac.createGain(); g.gain.value = 0;
    src.connect(an); an.connect(g); g.connect(ac.destination);
    S.levels.set(pid, { an, buf: new Float32Array(an.fftSize) });
  } catch (e) {}
}
function applyVolumes() {
  for (const p of S.list) {
    const a = S.audios.get(p.id);
    if (a) a.volume = clamp((p.vol != null ? p.vol : 100) / 100, 0, 1);
  }
}
function levelLoop() {
  S.levels.forEach((v, pid) => {
    let loud = false;
    try {
      v.an.getFloatTimeDomainData(v.buf);
      let sum = 0;
      for (let i = 0; i < v.buf.length; i++) sum += v.buf[i] * v.buf[i];
      loud = Math.sqrt(sum / v.buf.length) > 0.015;
    } catch (e) {}
    if (pid === S.selfId && !S.micOn) loud = false;
    const card = document.querySelector('.pcard[data-id="' + CSS.escape(pid) + '"]');
    if (card) card.classList.toggle('speaking', loud);
  });
  S.raf = requestAnimationFrame(levelLoop);
}

/* ---------------- 渲染 ---------------- */
function find(id) { return S.list.find(p => p.id === id); }
function isHost() { return S.role === 'host'; }

function listSigOf(list) {
  return list.map(p => [p.id, p.name, p.host ? 1 : 0, p.mic ? 1 : 0, p.banned ? 1 : 0, p.fm ? 1 : 0, p.cam ? 1 : 0, p.camLock ? 1 : 0].join('~')).join('|');
}

function render() {
  const grid = $('grid');
  const frag = document.createDocumentFragment();

  S.list.slice().sort((a, b) => (a.order || 0) - (b.order || 0)).forEach(p => {
    const isSelf = p.id === S.selfId;
    const card = document.createElement('div');
    card.className = 'pcard' + (isSelf ? ' me' : '');
    card.dataset.id = p.id;

    if (isHost() && !isSelf) {
      const btn = document.createElement('button');
      btn.className = 'manage';
      btn.textContent = '⋯';
      btn.title = '管理此成员';
      btn.addEventListener('click', () => openManage(p.id));
      card.appendChild(btn);
    }

    const camSrc = isSelf ? (S.camOn ? S.camStream : null) : (p.cam ? S.remoteStreams.get(p.id) : null);
    if (camSrc && camSrc.getVideoTracks && camSrc.getVideoTracks().length) {
      card.classList.add('hascam');
      const v = document.createElement('video');
      v.className = 'pcam';
      v.autoplay = true; v.muted = true;
      v.setAttribute('playsinline', '');
      v.srcObject = camSrc;
      if (isSelf) v.style.transform = 'scaleX(-1)';
      v.play().catch(() => {});
      card.appendChild(v);
    } else {
      const av = document.createElement('div');
      av.className = 'avatar';
      av.textContent = initial(p.name);
      card.appendChild(av);
    }

    const nm = document.createElement('div');
    nm.className = 'pname';
    nm.textContent = p.name + (isSelf ? '（你）' : '');
    card.appendChild(nm);

    const meta = document.createElement('div');
    meta.className = 'pmeta';
    if (p.host) meta.appendChild(tag('房主', 'host'));
    if (p.banned) meta.appendChild(tag('禁言', 'ban'));
    if (p.fm) meta.appendChild(tag('闭麦', 'muted'));
    else if (!p.mic) meta.appendChild(tag('静音', 'muted'));
    else meta.appendChild(micIcon(true));
    card.appendChild(meta);

    frag.appendChild(card);
  });

  grid.innerHTML = '';
  grid.appendChild(frag);
  $('room-count').textContent = S.list.length + ' 人';
}

function tag(text, cls) {
  const s = document.createElement('span');
  s.className = 'tag ' + (cls || '');
  s.textContent = text;
  return s;
}
function micIcon(on) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'mic-mini' + (on ? '' : ' off'));
  svg.setAttribute('stroke-width','2.2');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M12 15a3.5 3.5 0 0 0 3.5-3.5V6a3.5 3.5 0 1 0-7 0v5.5A3.5 3.5 0 0 0 12 15Z');
  const p2 = document.createElementNS(ns, 'path');
  p2.setAttribute('d', 'M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3');
  svg.appendChild(p); svg.appendChild(p2);
  if (!on) {
    const p3 = document.createElementNS(ns, 'path');
    p3.setAttribute('d', 'M3 3l18 18');
    svg.appendChild(p3);
  }
  return svg;
}

/* ---------------- 延时 ---------------- */
function sendPing(conn) {
  if (!conn || !conn.open) return;
  const n = Math.random().toString(36).slice(2, 10);
  S.pending.set(n, now());
  try { conn.send({ t: 'ping', n }); } catch (e) {}
}
function onPong(pid, m) {
  const sent = S.pending.get(m.n);
  if (!sent) return;
  S.pending.delete(m.n);
  S.rttMap.set(pid, { ms: now() - sent, at: Date.now() });
  updateLatency();
}
function updateLatency() {
  const cut = Date.now() - 8000;
  let vals = [];
  S.rttMap.forEach((v, k) => { if (v.at < cut) S.rttMap.delete(k); else vals.push(v.ms); });

  const txt = $('lat-text'), dot = $('lat-dot');
  if (!vals.length) { txt.textContent = '延时 —'; dot.className = 'dot'; return; }
  const avg = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  txt.textContent = '延时 ' + avg + ' ms';
  dot.className = 'dot ' + (avg < 120 ? 'ok' : avg < 300 ? 'warn' : 'bad');
}
function startTick() {
  stopTick();
  S.tick = setInterval(() => {
    if (isHost()) {
      if (!S.conns.size) { $('lat-text').textContent = '延时 —'; return; }
      S.conns.forEach(c => sendPing(c));
    } else if (S.hostConn && S.hostConn.open) {
      sendPing(S.hostConn);
    }
    S.pending.forEach((t, k) => { if (now() - t > 15000) S.pending.delete(k); });
    musicSyncTick();
    updateLatency();
  }, CFG.pingMs);
}
function stopTick() { if (S.tick) clearInterval(S.tick); S.tick = null; }

/* ---------------- 房主逻辑 ---------------- */
function selfEntry() {
  return { id: S.selfId, order: 0, name: S.name, host: true, mic: S.micOn, banned: false, fm: false, cam: !!S.camOn, camLock: false, vol: 100 };
}
function broadcastList() {
  const msg = { t: 'list', list: S.list };
  S.conns.forEach(c => { try { if (c.open) c.send(msg); } catch (e) {} });
}
let _bt = null;
function broadcastListSoon() {
  if (_bt) return;
  _bt = setTimeout(() => { _bt = null; broadcastList(); }, 140);
}
/* 房主：成员变化后 刷新自己的界面 + 推送最新名单 */
function pushList() {
  render();
  applyVolumes();
  broadcastList();
}
function sys(text) { addChat({ sys: true, text }); }

function hostOnConn(conn) {
  conn.on('data', m => { try { hostOnData(conn, m); } catch (e) {} });
  conn.on('close', () => hostDrop(conn.peer, false));
  conn.on('error', () => {});
}

function hostOnData(conn, m) {
  if (!m || typeof m !== 'object') return;
  switch (m.t) {
    case 'hello': {
      if (S.conns.has(conn.peer)) return;
      S.conns.set(conn.peer, conn);
      const p = {
        id: conn.peer, order: ++S.order, name: clean(m.name) || '访客',
        host: false, mic: !!m.mic, banned: false, fm: false, cam: !!m.cam, camLock: false, vol: 100
      };
      S.list.push(p);
      try { conn.send({ t: 'welcome', room: S.room, you: { id: conn.peer, order: p.order }, list: S.list, music: musicWire('sync') }); } catch (e) {}
      pushList();
      sys(p.name + ' 加入了房间');
      break;
    }
    case 'mic': {
      const p = find(conn.peer);
      if (p) { p.mic = !!m.on; pushList(); }
      break;
    }
    case 'cam': {
      const p = find(conn.peer);
      if (p) { p.cam = !!m.on; pushList(); }
      break;
    }
    case 'chat': {
      const p = find(conn.peer);
      const text = String(m.text || '').slice(0, 300);
      if (p && text && !p.banned) hostChat(conn.peer, p.name, text);
      break;
    }
    case 'leave':
      hostDrop(conn.peer, false);
      break;
    case 'ping':
      try { conn.send({ t: 'pong', n: m.n }); } catch (e) {}
      break;
    case 'pong':
      onPong(conn.peer, m);
      break;
  }
}

function hostDrop(pid, silent) {
  const p = find(pid);
  const conn = S.conns.get(pid);
  if (!p && !conn) return;
  S.conns.delete(pid);
  if (conn) { try { conn.close(); } catch (e) {} }
  S.list = S.list.filter(x => x.id !== pid);
  detachStream(pid);
  S.rttMap.delete(pid);
  pushList();
  if (p && !silent) sys(p.name + ' 离开了房间');
}

function hostCmd(pid, cmd) {
  const conn = S.conns.get(pid);
  if (!conn || !conn.open) { toast('对方已离线'); return false; }
  try { conn.send({ t: 'cmd', cmd }); return true; } catch (e) { return false; }
}

function hostChat(pid, name, text) {
  addChat({ name, text, ts: Date.now(), mine: false });
  const msg = { t: 'chat', from: pid, name, text, ts: Date.now() };
  S.conns.forEach((c, id) => { if (id === pid) return; try { if (c.open) c.send(msg); } catch (e) {} });
}

/* ---------------- 成员管理弹窗 ---------------- */
function openManage(id) {
  const p = find(id);
  if (!p || !isHost() || p.id === S.selfId) return;
  S.managing = id;
  $('md-name').textContent = p.name;
  $('md-vol').value = p.vol != null ? p.vol : 100;
  $('md-vol-val').textContent = p.vol != null ? p.vol : 100;
  $('md-mute').textContent = p.fm ? '允许他开麦' : '强制关闭他的麦克风';
  $('md-ban').textContent = p.banned ? '解除禁言' : '禁言（不能发文字）';
  $('md-cam').textContent = p.camLock ? '允许他开摄像头' : '关闭他的摄像头';
  const all = !!(p.banned && p.fm && p.camLock);
  $('md-all').textContent = all ? '解除全部封禁' : '全部封禁（语音+文字+摄像头）';
  $('md-all').className = all ? 'btn ghost' : 'btn danger-solid';
  $('modal-wrap').classList.remove('hide');
}
function closeManage() { $('modal-wrap').classList.add('hide'); S.managing = ''; }

/* ---------------- 退出 / 解散 ---------------- */
function destroyPeerOnly() {
  clearTimeout(S.loadTimer); S.loadTimer = null;
  S.joined = false;
  if (S.hostConn) { try { S.hostConn.close(); } catch (e) {} S.hostConn = null; }
  S.conns.forEach(c => { try { c.close(); } catch (e) {} });
  S.conns.clear();
  if (S.peer) { try { S.peer.destroy(); } catch (e) {} S.peer = null; }
  S.joined = false;
}

function cleanup(resetRoom) {
  stopTick();
  destroyPeerOnly();
  clearTimeout(S.loadTimer); S.loadTimer = null;
  if (S.hostConn) { try { S.hostConn.close(); } catch (e) {} S.hostConn = null; }
  S.conns.forEach(c => { try { c.close(); } catch (e) {} });
  S.conns.clear();
  S.calls.forEach(c => { try { c.close(); } catch (e) {} });
  S.calls.clear();
  S.audios.forEach(a => { try { a.srcObject = null; a.remove(); } catch (e) {} });
  S.audios.clear();
  S.levels.clear();
  S.rttMap.clear();
  S.pending.clear();
  if (S.peer) { try { S.peer.destroy(); } catch (e) {} S.peer = null; }
  if (S.stream) { S.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); S.stream = null; }
  S.list = []; S.selfId = ''; S.hostId = ''; S.joined = false; S.banned = false;
  S.micOn = false; S.hasMic = false; S.order = 0; S.role = ''; S.forceMuted = false;
  S.camLock = false; S.camOn = false; S.remoteStreams.clear(); S.lastSig = '';
  if (S.musicEl) { try { S.musicEl.pause(); S.musicEl.removeAttribute('src'); S.musicEl.load(); } catch (e) {} }
  S.music = null; S.musicSyncAt = 0;
  if (S.camStream) { S.camStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); S.camStream = null; }
  if (S.out) { S.out = null; }
  if (resetRoom) { S.room = ''; S.pwd = ''; }
  document.body.dataset.peer = '';
  $('grid').innerHTML = '';
  $('chat-log').innerHTML = '';
  $('lat-text').textContent = '延时 —';
  $('lat-dot').className = 'dot';
}

function dissolveAndLeave(reason) {
  S.joined = false;
  if (isHost()) {
    const msg = { t: 'dissolve' };
    S.conns.forEach(c => { try { if (c.open) c.send(msg); } catch (e) {} });
    setTimeout(() => {
      cleanup(true);
      showScreen('s-home');
      if (reason) toast(reason);
    }, 260);
    $('conn-dot').classList.add('off');
  } else {
    try { if (S.hostConn && S.hostConn.open) S.hostConn.send({ t: 'leave' }); } catch (e) {}
    cleanup(true);
    showScreen('s-home');
    if (reason) toast(reason);
  }
}

function onHostGone(reason) {
  if (!S.joined && !isHost()) { /* 尚未进入，交给超时/错误处理 */ }
  cleanup(true);
  showScreen('s-home');
  toast(reason, 3600);
  $('conn-dot').classList.add('off');
}

/* ---------------- 客人逻辑 ---------------- */
function guestOnData(m) {
  if (!m || typeof m !== 'object') return;
  switch (m.t) {
    case 'welcome': {
      S.joined = true;
      clearTimeout(S.loadTimer); S.loadTimer = null;
      S.selfId = (m.you && m.you.id) || (S.peer && S.peer.id) || '';
      S.list = Array.isArray(m.list) ? m.list : [];
      showRoom();
      // 新加入者主动呼叫所有已存在成员（避免双向呼叫冲突）
      S.list.forEach(p => { if (p.id !== S.selfId) callPeer(p.id); });
      startTick();
      const me = find(S.selfId);
      if (me) { S.micOn = !!me.mic; applyMic(); updateMicUI(); }
      if (m.music) guestMusic(Object.assign({}, m.music, { act: 'sync' }));
      break;
    }
    case 'list': {
      S.list = Array.isArray(m.list) ? m.list : [];
      const sig = listSigOf(S.list);
      if (sig !== S.lastSig) { S.lastSig = sig; render(); }
      applyVolumes();
      const me = find(S.selfId);
      if (me) {
        S.banned = !!me.banned;
        S.forceMuted = !!me.fm;
        S.camLock = !!me.camLock;
        if (S.forceMuted) { S.micOn = false; applyMic(); }
        if (S.camLock && S.camOn) stopCam(true);
        updateMicUI();
        updateChatLock();
        updateCamUI();
      }
      break;
    }
    case 'chat':
      if (m.from === S.selfId) break;
      addChat({ name: m.name, text: m.text, ts: m.ts, mine: false });
      break;
    case 'cmd':
      handleCmd(m);
      break;
    case 'sys':
      sys(m.text);
      break;
    case 'ping':
      try { if (S.hostConn && S.hostConn.open) S.hostConn.send({ t: 'pong', n: m.n }); } catch (e) {}
      break;
    case 'pong':
      onPong(S.hostId, m);
      break;
    case 'music':
      guestMusic(m);
      break;
    case 'dissolve':
      onHostGone('房主已离开，房间已解散');
      break;
  }
}

function handleCmd(m) {
  switch (m.cmd) {
    case 'mute':
      S.forceMuted = true; S.micOn = false;
      applyMic(); updateMicUI(); sendMicState();
      toast('房主关闭了你的麦克风，需房主恢复才能再开');
      break;
    case 'unmute':
      S.forceMuted = false;
      if (S.hasMic) { S.micOn = true; applyMic(); sendMicState(); }
      updateMicUI();
      toast('房主打开了你的麦克风');
      break;
    case 'ban':
      S.banned = true; updateChatLock();
      toast('你已被禁言，不能发文字', 3200);
      break;
    case 'unban':
      S.banned = false; updateChatLock();
      toast('禁言已解除');
      break;
    case 'camoff':
      S.camLock = true; stopCam(true); updateCamUI();
      toast('房主关闭了你的摄像头');
      break;
    case 'camok':
      S.camLock = false; updateCamUI();
      toast('房主允许你开摄像头');
      break;
    case 'blockall':
      S.banned = true; S.forceMuted = true; S.camLock = true;
      S.micOn = false; applyMic(); stopCam(true);
      updateMicUI(); updateChatLock(); updateCamUI(); sendMicState();
      toast('你已被全部封禁：语音、文字、摄像头都关闭了', 4000);
      break;
    case 'unblockall':
      S.banned = false; S.forceMuted = false; S.camLock = false;
      updateMicUI(); updateChatLock(); updateCamUI();
      toast('封禁已解除');
      break;
    case 'kick':
      onHostGone('你已被房主移出房间');
      break;
  }
}
function updateChatLock() {
  const lock = !!S.banned && !isHost();
  const inp = $('chat-input'), btn = $('btn-chat-send');
  if (inp) {
    inp.disabled = lock;
    inp.placeholder = lock ? '你已被禁言，无法发送消息' : '说点什么…';
  }
  if (btn) btn.disabled = lock;
}

function sendMicState() {
  if (S.hostConn && S.hostConn.open) { try { S.hostConn.send({ t: 'mic', on: S.micOn }); } catch (e) {} }
}

/* 语音迟迟连不上时给一次提示（严格 NAT 场景常见） */
function watchAudio(pid) {
  setTimeout(() => {
    if (S.audios.has(pid) || S.warnedNet) return;
    S.warnedNet = true;
    toast('有人的语音没接通，可能受网络限制（试试换 Wi-Fi 或 4G）', 5600);
  }, 11000);
}

function callPeer(pid) {
  if (!S.peer || !S.stream) return;
  const old = S.calls.get(pid);
  if (old && !old.closed) return;
  let call;
  try { call = S.peer.call(pid, outStream()); } catch (e) { return; }
  if (!call) return;
  S.calls.set(pid, call);
  call.on('stream', stream => attachStream(pid, stream));
  watchAudio(pid);
  call.on('close', () => { S.calls.delete(pid); detachStream(pid); });
  call.on('error', () => { S.calls.delete(pid); });
}

/* ---------------- 聊天 UI ---------------- */
function addChat(o) {
  const log = $('chat-log');
  const wrap = document.createElement('div');
  if (o.sys) {
    wrap.className = 'msg sys';
    wrap.textContent = o.text;
  } else {
    wrap.className = 'msg' + (o.mine ? ' mine' : '');
    const h = document.createElement('div');
    h.className = 'mh';
    const n = document.createElement('span');
    n.className = 'mn';
    n.textContent = o.name || '匿名';
    const t = document.createElement('span');
    t.className = 'mt';
    const d = new Date(o.ts || Date.now());
    t.textContent = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    h.appendChild(n); h.appendChild(t);
    const b = document.createElement('div');
    b.className = 'mb';
    b.textContent = o.text;
    wrap.appendChild(h); wrap.appendChild(b);
  }
  log.appendChild(wrap);
  log.scrollTop = log.scrollHeight;
  if (!o.sys && !o.mine) {
    const chat = $('chat');
    const visible = chat.classList.contains('on') || window.innerWidth > 760;
    if (!visible) $('btn-chat-open').classList.add('hasnew');
  }
}
function sendChat() {
  if (S.banned && !isHost()) { toast('你已被禁言，无法发送消息'); return; }
  const inp = $('chat-input');
  const text = inp.value.trim().slice(0, 300);
  if (!text) return;
  inp.value = '';
  if (isHost()) {
    addChat({ name: S.name, text, ts: Date.now(), mine: true });
    S.conns.forEach(c => {
      try { if (c.open) c.send({ t: 'chat', from: S.selfId, name: S.name, text, ts: Date.now() }); } catch (e) {}
    });
  } else {
    addChat({ name: S.name, text, ts: Date.now(), mine: true });
    if (S.hostConn && S.hostConn.open) { try { S.hostConn.send({ t: 'chat', text }); } catch (e) {} }
  }
}

/* ---------------- 进入房间 ---------------- */
function showRoom() {
  $('room-label').textContent = S.room;
  document.body.dataset.peer = S.selfId || '';
  $('conn-dot').classList.remove('off');
  $('chat').classList.remove('on');
  showScreen('s-room');
  render();
  applyVolumes();
  updateMicUI();
  updateMicUI();
  updateChatLock();
  updateCamUI();
  renderMusicUI();
  S.lastSig = listSigOf(S.list);
  $('lat-text').textContent = '延时 —';
  $('lat-dot').className = 'dot';
}

async function enterRoom(role, room, pwd) {
  if (!window.Peer) { toast('PeerJS 未加载，请刷新页面'); return; }
  S.role = role; S.room = room; S.pwd = pwd; S.joined = false; S.banned = false; S.warnedNet = false;
  showScreen('s-loading');
  $('btn-load-cancel').classList.remove('hide');
  setLoad('正在连接…', '正在检查麦克风');
  try { const ac = getAC(); if (ac && ac.state === 'suspended') ac.resume(); } catch (e) {}

  // 已授权过才自动开麦；未授权则先以「只听」进入，由用户点「开启麦克风」触发浏览器授权
  const permState = await micPermissionState();
  const forceListen = new URLSearchParams(location.search).get('listen') === '1';
  let mic = null, micErr = null;
  if (permState === 'granted' && !forceListen) {
    const r = await requestMic();
    mic = r.stream; micErr = r.err;
  }
  S.hasMic = !!mic;
  S.stream = mic || makeSilentStream();
  S.micOn = !!mic;
  applyMic();
  buildOut();
  if (micErr) setTimeout(() => micErrorToast(micErr), 600);
  else if (!mic) setTimeout(() => toast('麦克风未开启：点「开启麦克风」授权后即可说话', 4200), 600);

  let pid;
  try { pid = await roomPeerId(room, pwd); } catch (e) { pid = 'kb' + Date.now(); }
  S.hostId = pid;

  setLoad('正在建立直连…', role === 'host' ? '向信令服务器注册房间' : '正在寻找房主');
  connectOnce(role, pid, 0);
}

/* 建立 Peer 连接；访客遇到静默失败会自动重试，避免信令服务偶发抖动导致进不去 */
function connectOnce(role, pid, attempt) {
  if (attempt > 0) setLoad('正在重试连接…', '第 ' + (attempt + 1) + ' 次尝试');

  let peer;
  try {
    peer = new Peer(role === 'host' ? pid : undefined, PEER_OPTS);
  } catch (e) {
    cleanup(true); showScreen('s-home'); toast('无法初始化连接：' + e.message); return;
  }
  S.peer = peer;

  const abort = (screenId, tipId, msg, toastMsg) => {
    if (S.joined) return;
    clearTimeout(S.loadTimer); S.loadTimer = null;
    destroyPeerOnly();
    cleanup(true);
    showScreen(screenId);
    if (tipId && msg) $(tipId).textContent = msg;
    if (toastMsg) toast(toastMsg, 3600);
  };

  peer.on('call', call => {
    try { call.answer(outStream()); } catch (e) {}
    call.on('stream', stream => attachStream(call.peer, stream));
    watchAudio(call.peer);
    call.on('close', () => detachStream(call.peer));
    call.on('error', () => {});
  });

  peer.on('error', err => {
    const t = err && err.type;
    if (t === 'unavailable-id') {
      abort('s-create', 'create-tip', '这个房间号正在被使用，请换一个房间号（或让对方先退出）。', '房间号已被占用');
    } else if (t === 'peer-unavailable') {
      abort('s-join', 'join-tip', '房间不存在，或密码不正确。', '房间不存在或密码错误');
    } else if (t === 'network' || t === 'server-error' || t === 'socket-error') {
      if (!S.joined) abort('s-home', null, '', '信令服务器连接失败，请检查网络后重试');
      else toast('网络中断，正在重连…');
    } else if (t === 'browser-incompatible') {
      abort('s-home', null, '', '当前浏览器不支持 WebRTC');
    }
  });

  peer.on('open', () => {
    if (role === 'host') {
      S.selfId = peer.id;
      S.list = [selfEntry()];
      S.order = 0;
      showRoom();
      startTick();
      sys('房间已创建，把房间号和密码发给朋友即可');
      return;
    }

    S.selfId = peer.id;
    const conn = peer.connect(pid, { reliable: true });
    S.hostConn = conn;
    let opened = false;

    conn.on('open', () => {
      opened = true;
      try { conn.send({ t: 'hello', name: S.name, mic: S.micOn }); } catch (e) {}
    });
    conn.on('data', guestOnData);
    conn.on('close', () => { if (S.joined) onHostGone('房主已离开，房间已解散'); });
    conn.on('error', () => {});

    clearTimeout(S.loadTimer);
    S.loadTimer = setTimeout(() => {
      if (S.joined) return;
      destroyPeerOnly();
      if (attempt < 2) {
        setLoad('正在重试连接…', '第 ' + (attempt + 2) + ' 次尝试');
        setTimeout(() => connectOnce(role, pid, attempt + 1), 700);
      } else {
        cleanup(true);
        showScreen('s-join');
        $('join-tip').textContent = opened ? '房主没有响应，请确认房间还在。' : '找不到房间，请检查房间号和密码。';
        toast('进入房间超时');
      }
    }, 9000);
  });

  peer.on('connection', conn => { if (isHost()) hostOnConn(conn); });
}

/* ---------------- 事件绑定 ---------------- */
function boot() {
  if (!window.Peer) {
    document.body.innerHTML = '<div style="padding:40px;font-family:sans-serif">PeerJS 加载失败，请检查网络后刷新。</div>';
    return;
  }
  requestAnimationFrame(levelLoop);

  // 登录
  const saved = localStorage.getItem('kbcall.name') || '';
  if (saved) $('in-name').value = saved;
  const doLogin = () => {
    const v = clean($('in-name').value);
    if (!v) { $('login-tip').textContent = '先写个名字吧。'; $('in-name').focus(); return; }
    S.name = v;
    localStorage.setItem('kbcall.name', v);
    $('home-name').textContent = v;
    showScreen('s-home');
  };
  $('btn-login').addEventListener('click', doLogin);
  $('in-name').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

  $('btn-rename').addEventListener('click', () => { $('in-name').value = S.name; showScreen('s-login'); });

  // 主页 → 音乐 App（点击时才取 KBMusic，规避脚本加载顺序）
  const openMusic = () => {
    if (window.KBMusic) window.KBMusic.enter();
    else toast('音乐模块加载中，请稍候');
  };
  $('btn-goto-music').addEventListener('click', openMusic);
  const muOpen = $('mu-open-app');
  if (muOpen) muOpen.addEventListener('click', e => { e.preventDefault(); $('music-wrap').classList.add('hide'); openMusic(); });

  // 主页
  $('btn-goto-create').addEventListener('click', () => {
    $('in-key').value = ''; $('key-tip').textContent = '';
    showScreen('s-key'); $('in-key').focus();
  });
  $('btn-goto-join').addEventListener('click', () => {
    $('join-tip').textContent = '';
    showScreen('s-join'); $('in-room').focus();
  });

  // 密钥
  const checkKey = () => {
    if ($('in-key').value.trim() !== CFG.createKey) {
      $('key-tip').textContent = '密钥不正确。';
      return;
    }
    $('create-tip').textContent = '';
    showScreen('s-create'); $('in-new-room').focus();
  };
  $('btn-check-key').addEventListener('click', checkKey);
  $('in-key').addEventListener('keydown', e => { if (e.key === 'Enter') checkKey(); });

  // 创建
  const doCreate = () => {
    const room = clean($('in-new-room').value);
    const pwd = clean($('in-new-pwd').value);
    if (!room) { $('create-tip').textContent = '请填写房间号。'; return; }
    if (!pwd) { $('create-tip').textContent = '请填写房间密码。'; return; }
    $('create-tip').textContent = '';
    S.room = room; S.pwd = pwd;
    $('cv-room').textContent = room;
    $('cv-pwd').textContent = pwd;
    showScreen('s-created');
  };
  $('btn-do-create').addEventListener('click', doCreate);
  $('in-new-pwd').addEventListener('keydown', e => { if (e.key === 'Enter') doCreate(); });

  $('btn-copy-info').addEventListener('click', async () => {
    const ok = await copyText('房间号：' + S.room + '\n密码：' + S.pwd + '\n入口：' + location.origin);
    toast(ok ? '已复制' : '复制失败，请手动选择');
  });
  $('btn-enter-room').addEventListener('click', () => enterRoom('host', S.room, S.pwd));

  // 加入
  const doJoin = () => {
    const room = clean($('in-room').value);
    const pwd = clean($('in-pwd').value);
    if (!room || !pwd) { $('join-tip').textContent = '房间号和密码都要填。'; return; }
    $('join-tip').textContent = '';
    enterRoom('guest', room, pwd);
  };
  $('btn-do-join').addEventListener('click', doJoin);
  $('in-pwd').addEventListener('keydown', e => { if (e.key === 'Enter') doJoin(); });

  document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', () => showScreen(b.dataset.back)));

  // 取消连接
  $('btn-load-cancel').addEventListener('click', () => { cleanup(true); showScreen('s-home'); });

  // 房间内
  $('btn-mic').addEventListener('click', () => {
    if (S.forceMuted) { toast('房主关闭了你的麦克风，需房主恢复'); return; }
    if (!S.hasMic) { enableMic(); return; }
    S.micOn = !S.micOn;
    applyMic(); updateMicUI();
    if (isHost()) {
      const me = find(S.selfId); if (me) me.mic = S.micOn;
      pushList();
    } else sendMicState();
  });

  $('btn-leave').addEventListener('click', () => {
    if (isHost()) {
      if (!confirm('你是房主，退出后房间会解散，所有人都会被移出。确定退出？')) return;
      dissolveAndLeave('房间已解散');
    } else {
      if (!confirm('确定退出房间？')) return;
      dissolveAndLeave('已退出房间');
    }
  });

  $('btn-copy-room').addEventListener('click', async () => {
    const ok = await copyText('房间号：' + S.room);
    toast(ok ? '房间号已复制' : '复制失败');
  });

  $('btn-cam').addEventListener('click', () => {
    if (S.camLock) { toast('房主已关闭你的摄像头，需房主允许'); return; }
    if (S.camOn) stopCam(); else enableCam();
  });

  $('btn-music').addEventListener('click', () => {
    renderMusicUI();
    $('music-wrap').classList.remove('hide');
  });
  $('mu-close').addEventListener('click', () => $('music-wrap').classList.add('hide'));
  $('music-wrap').addEventListener('click', e => { if (e.target === $('music-wrap')) $('music-wrap').classList.add('hide'); });

  $('mu-play').addEventListener('click', () => { if (isHost()) hostToggle(); });
  $('mu-prev').addEventListener('click', () => { if (isHost()) hostStep(-1); });
  $('mu-next').addEventListener('click', () => { if (isHost()) hostStep(1); });

  $('mu-list').addEventListener('click', e => {
    const item = e.target.closest('.mu-item');
    if (!item) return;
    if (!isHost()) { toast('只有房主能切歌'); return; }
    hostPlayIndex(parseInt(item.dataset.i, 10) || 0);
  });

  $('mu-prog').addEventListener('click', e => {
    if (!isHost() || !S.music || !S.musicEl) return;
    const r = e.currentTarget.getBoundingClientRect();
    const d = (isFinite(S.musicEl.duration) && S.musicEl.duration > 0) ? S.musicEl.duration : (S.music.dur || 0);
    if (!d || !r.width) return;
    const pos = clamp((e.clientX - r.left) / r.width, 0, 1) * d;
    setMediaPos(S.musicEl, pos);
    musicBroadcast('seek');
  });

  const apiBox = $('mu-api-box');
  $('mu-api-toggle').addEventListener('click', e => {
    e.preventDefault();
    apiBox.classList.toggle('hide');
    $('mu-api').value = localStorage.getItem('kbcall.meting') || '';
  });
  $('mu-api-save').addEventListener('click', () => {
    const v = normalizeBase($('mu-api').value);
    if (v) localStorage.setItem('kbcall.meting', v);
    else localStorage.removeItem('kbcall.meting');
    $('mu-api').value = v;
    toast(v ? '接口已切换，正在重新载入歌单' : '已恢复默认接口');
    loadPlaylist(localStorage.getItem('kbcall.playlist') || '3778678', true);
  });
  $('mu-api-reset').addEventListener('click', () => {
    localStorage.removeItem('kbcall.meting');
    $('mu-api').value = '';
    toast('已恢复默认接口');
  });

  $('mu-pl-go').addEventListener('click', () => {
    if (!isHost()) { toast('只有房主能换歌单'); return; }
    loadPlaylist($('mu-pl').value);
  });
  $('mu-pl').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    if (!isHost()) { toast('只有房主能换歌单'); return; }
    loadPlaylist($('mu-pl').value);
  });

  /* 优先用「搜歌」页选好带回的自定义歌单；否则用上次载入的歌单 ID */
  function loadCustomSongs() {
    let arr = [];
    try { arr = JSON.parse(localStorage.getItem('kbcall.customSongs') || '[]'); } catch (e) {}
    if (!Array.isArray(arr) || !arr.length) return false;
    SONGS.length = 0;
    arr.slice(0, 100).forEach(o => {
      const sid = String(o.sid || '').trim();
      if (!sid) return;
      SONGS.push({ sid, title: o.title || '未命名', artist: o.artist || '', dur: 0 });
    });
    if (!SONGS.length) return false;
    const list = $('mu-list');
    if (list) list.dataset.built = '';
    renderMusicUI();
    return true;
  }
  if (!loadCustomSongs()) {
    const savedPlaylist = localStorage.getItem('kbcall.playlist');
    if (savedPlaylist) {
      $('mu-pl').value = savedPlaylist;
      loadPlaylist(savedPlaylist, true);
    }
  }

  const muVol = $('mu-vol');
  const initVol = clamp(parseInt(localStorage.getItem('kbcall.muvol') || '80', 10) || 80, 0, 100);
  muVol.value = String(initVol);
  $('mu-vol-val').textContent = String(initVol);
  muVol.addEventListener('input', () => {
    const v = clamp(parseInt(muVol.value, 10) || 0, 0, 100);
    $('mu-vol-val').textContent = String(v);
    localStorage.setItem('kbcall.muvol', String(v));
    if (S.musicEl) S.musicEl.volume = v / 100;
  });

  setInterval(updateMusicProgress, 500);

  $('btn-ask-mic').addEventListener('click', () => {
    if (S.banned) { toast('你已被房主禁言'); return; }
    enableMic();
  });

  $('btn-chat-open').addEventListener('click', () => {
    $('chat').classList.add('on');
    $('btn-chat-open').classList.remove('hasnew');
    setTimeout(() => $('chat-input').focus(), 120);
  });
  $('btn-chat-close').addEventListener('click', () => $('chat').classList.remove('on'));
  $('btn-chat-send').addEventListener('click', sendChat);
  $('chat-input').addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });

  // 成员管理
  $('md-close').addEventListener('click', closeManage);
  $('modal-wrap').addEventListener('click', e => { if (e.target === $('modal-wrap')) closeManage(); });

  $('md-vol').addEventListener('input', () => {
    const p = find(S.managing);
    if (!p) return;
    p.vol = clamp(parseInt($('md-vol').value, 10) || 0, 0, 100);
    $('md-vol-val').textContent = p.vol;
    applyVolumes();
    broadcastListSoon();
  });

  $('md-mute').addEventListener('click', () => {
    const p = find(S.managing);
    if (!p) return;
    if (p.fm) {
      if (!hostCmd(p.id, 'unmute')) return;
      p.fm = false; p.mic = true;
    } else {
      if (!hostCmd(p.id, 'mute')) return;
      p.fm = true; p.mic = false;
    }
    pushList();
    openManage(p.id);
  });

  $('md-ban').addEventListener('click', () => {
    const p = find(S.managing);
    if (!p) return;
    const next = !p.banned;
    if (!hostCmd(p.id, next ? 'ban' : 'unban')) return;
    p.banned = next;
    pushList();
    openManage(p.id);
  });

  $('md-cam').addEventListener('click', () => {
    const p = find(S.managing);
    if (!p) return;
    const next = !p.camLock;
    if (!hostCmd(p.id, next ? 'camoff' : 'camok')) return;
    p.camLock = next;
    if (next) p.cam = false;
    pushList();
    openManage(p.id);
  });

  $('md-all').addEventListener('click', () => {
    const p = find(S.managing);
    if (!p) return;
    const all = !!(p.banned && p.fm && p.camLock);
    if (!hostCmd(p.id, all ? 'unblockall' : 'blockall')) return;
    if (all) {
      p.banned = false; p.fm = false; p.camLock = false;
    } else {
      p.banned = true; p.fm = true; p.camLock = true; p.mic = false; p.cam = false;
    }
    pushList();
    openManage(p.id);
  });

  $('md-kick').addEventListener('click', () => {
    const p = find(S.managing);
    if (!p) return;
    if (!confirm('把「' + p.name + '」移出房间？')) return;
    hostCmd(p.id, 'kick');
    closeManage();
    setTimeout(() => { hostDrop(p.id, false); }, 300);
  });

  // 关闭页面时通知
  window.addEventListener('beforeunload', () => {
    try {
      if (isHost()) S.conns.forEach(c => { if (c.open) c.send({ t: 'dissolve' }); });
      else if (S.hostConn && S.hostConn.open) S.hostConn.send({ t: 'leave' });
    } catch (e) {}
  });

  // 记住上次的名字
  if (S.name) $('home-name').textContent = S.name;
  showScreen(saved ? 's-login' : 's-login');
}

document.addEventListener('DOMContentLoaded', boot);
})();
