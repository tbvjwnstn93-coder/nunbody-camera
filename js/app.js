/* 눈바디 카메라 1단계
 * 촬영(고스트, 가이드선, 수평계, 밝기 비교, 타이머, 세트 촬영) → 스탬프 확인 → 저장(기기 안 + 사진 앱)
 * 사진은 IndexedDB에만 저장하고 서버로 보내지 않는다.
 */
(function () {
  'use strict';

  // ---------- 기본값, 설정 ----------
  const POSES = ['front', 'side', 'back'];
  const POSE_KO = { front: '정면', side: '측면', back: '후면' };
  const TAG_CODE = { '공복': 'fasted', '운동 후': 'post_workout', '식후': 'after_meal' };
  const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
  const TIMERS = [0, 3, 5, 10];
  const LEVEL_OK = 1.5; // 도
  const APP_VERSION = 'v5 (12.07)';

  const DEFAULTS = {
    pose: 'front', setMode: true, timer: 5, ghostOp: 40, showGuides: true,
    guides: { shoulder: 0.30, navel: 0.60, center: 0.5 },
    ddayDate: '', ddayName: '', ddayOn: true, saveOriginal: false,
    ghostId: { front: null, side: null, back: null }, lastTag: null,
    facing: 'environment', zoom: { environment: 1, user: 1 }, photoSave: 'set'
  };
  let S = loadSettings();
  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem('nb.settings') || '{}');
      return Object.assign({}, DEFAULTS, raw, {
        guides: Object.assign({}, DEFAULTS.guides, raw.guides || {}),
        ghostId: Object.assign({}, DEFAULTS.ghostId, raw.ghostId || {}),
        zoom: Object.assign({}, DEFAULTS.zoom, raw.zoom || {})
      });
    } catch (e) { return JSON.parse(JSON.stringify(DEFAULTS)); }
  }
  function saveSettings() { try { localStorage.setItem('nb.settings', JSON.stringify(S)); } catch (e) {} }

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const video = $('video'), vf = $('vf'), vfWrap = $('vf-wrap'), ghost = $('ghost');
  const guidesEl = $('guides'), levelEl = $('level'), brightEl = $('bright');

  // ---------- IndexedDB ----------
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('nunbody', 1);
      r.onupgradeneeded = () => {
        const s = r.result.createObjectStore('photos', { keyPath: 'id' });
        s.createIndex('takenAt', 'takenAt');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function dbPut(rec) {
    const d = await db();
    return new Promise((res, rej) => {
      const tx = d.transaction('photos', 'readwrite');
      tx.objectStore('photos').put(rec);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  }
  async function dbGet(id) {
    const d = await db();
    return new Promise((res, rej) => {
      const r = d.transaction('photos').objectStore('photos').get(id);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  }
  async function dbDel(id) {
    const d = await db();
    return new Promise((res, rej) => {
      const tx = d.transaction('photos', 'readwrite');
      tx.objectStore('photos').delete(id);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  }
  // 목록용: 큰 사진 없이 메타데이터와 썸네일만
  async function dbList() {
    const d = await db();
    return new Promise((res, rej) => {
      const out = [];
      const r = d.transaction('photos').objectStore('photos').index('takenAt').openCursor(null, 'prev');
      r.onsuccess = () => {
        const c = r.result;
        if (!c) return res(out);
        const v = c.value;
        out.push({ id: v.id, takenAt: v.takenAt, pose: v.pose, tag: v.tag, weight: v.weight, thumb: v.thumb,
          roll: v.roll, pitch: v.pitch, brightness: v.brightness });
        c.continue();
      };
      r.onerror = () => rej(r.error);
    });
  }

  // ---------- 날짜 도우미 ----------
  const pad = (n) => String(n).padStart(2, '0');
  function fmtDate(d) { return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`; }
  function fmtShort(d) { return `${pad(d.getMonth() + 1)}.${pad(d.getDate())} (${DAYS[d.getDay()]})`; }
  function fmtTime(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  function exifDate(d) { return `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
  function tzOffset(d) {
    const m = -d.getTimezoneOffset(), s = m >= 0 ? '+' : '-', a = Math.abs(m);
    return `${s}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
  }
  function ddayText(d) {
    if (!S.ddayDate) return null;
    const [y, mo, da] = S.ddayDate.split('-').map(Number);
    const target = new Date(y, mo - 1, da);
    const today = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = Math.round((target - today) / 86400000);
    const pre = S.ddayName ? S.ddayName + ' ' : '';
    if (diff > 0) return `${pre}D-${diff}`;
    if (diff === 0) return `${pre}D-DAY`;
    return `${pre}D+${-diff}`;
  }

  // ---------- 토스트 ----------
  let toastT = null;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('hidden'), ms || 2200);
  }

  // ---------- 화면 전환 ----------
  function show(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
    // 홈 화면 앱은 카메라를 끄면 다시 켤 때마다 권한을 또 물어서, 화면을 옮겨도 카메라는 켜 둔다
    if (id === 'screen-camera') { ensureCamera(); requestAnimationFrame(layoutVF); }
  }

  // ---------- 카메라 ----------
  let stream = null, starting = false;
  async function startCamera() {
    if (stream || starting) return;
    const msg = $('cam-msg');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      msg.textContent = '이 브라우저에서는 카메라를 쓸 수 없어요. 사파리에서 열어 주세요.';
      msg.classList.remove('hidden'); return;
    }
    starting = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: S.facing }, width: { ideal: 1920 }, height: { ideal: 1440 } }
      });
      video.srcObject = stream;
      await video.play().catch(() => {});
      msg.classList.add('hidden');
      initZoom();
    } catch (e) {
      msg.textContent = '카메라 권한이 필요해요.\n설정 > 사파리 > 카메라에서 허용한 뒤 앱을 다시 열어 주세요.';
      msg.style.whiteSpace = 'pre-line';
      msg.classList.remove('hidden');
    } finally { starting = false; }
  }
  function cameraAlive() {
    return !!stream && stream.getVideoTracks().some((t) => t.readyState === 'live');
  }
  // 살아 있는 스트림이 있으면 재사용하고, 끊긴 경우에만 새로 연다
  function ensureCamera() {
    if (cameraAlive()) { if (video.paused) video.play().catch(() => {}); return; }
    stream = null; startCamera();
  }
  function stopCamera() {
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; video.srcObject = null; }
  }
  video.addEventListener('loadedmetadata', layoutVF);
  video.addEventListener('resize', layoutVF);
  window.addEventListener('resize', () => setTimeout(layoutVF, 60));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && $('screen-camera').classList.contains('active')) ensureCamera();
  });

  // 뷰파인더를 카메라 비율에 정확히 맞춰서, 화면에 보이는 것 = 저장되는 사진이 되게 한다
  function layoutVF() {
    const W = vfWrap.clientWidth, H = vfWrap.clientHeight;
    if (!W || !H) return;
    const ar = (video.videoWidth && video.videoHeight) ? video.videoWidth / video.videoHeight : 3 / 4;
    let w = W, h = W / ar;
    if (h > H) { h = H; w = H * ar; }
    vf.style.width = Math.round(w) + 'px';
    vf.style.height = Math.round(h) + 'px';
  }

  // ---------- 확대, 카메라 전환 ----------
  // 기기가 지원하면 카메라 자체 줌(화질 유지), 아니면 가운데를 잘라 확대(디지털 줌)
  let hwZoom = null, digitalZoom = 1;
  const MAX_DIGITAL = 3;
  function curTrack() { return stream ? stream.getVideoTracks()[0] : null; }
  function initZoom() {
    hwZoom = null;
    const t = curTrack();
    try {
      const c = t && t.getCapabilities ? t.getCapabilities() : null;
      if (c && c.zoom && c.zoom.max > 1) hwZoom = { min: Math.max(1, c.zoom.min || 1), max: Math.min(c.zoom.max, 6) };
    } catch (e) {}
    setZoom(S.zoom[S.facing] || 1, true);
  }
  function zoomRange() { return hwZoom ? [hwZoom.min, hwZoom.max] : [1, MAX_DIGITAL]; }
  function setZoom(z, quiet) {
    const [lo, hi] = zoomRange();
    z = Math.round(Math.min(hi, Math.max(lo, z)) * 10) / 10;
    S.zoom[S.facing] = z;
    if (hwZoom) {
      digitalZoom = 1;
      const t = curTrack();
      if (t) t.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {});
    } else digitalZoom = z;
    applyVideoTransform();
    $('btn-zoom').textContent = (Number.isInteger(z) ? z : z.toFixed(1)) + 'x';
    if (!quiet) saveSettings();
  }
  function applyVideoTransform() {
    const mx = S.facing === 'user' ? -1 : 1;
    video.style.transform = `scale(${mx * digitalZoom}, ${digitalZoom})`;
  }
  const ZOOM_STEPS = [1, 1.5, 2, 3];
  $('btn-zoom').addEventListener('click', () => {
    const cur = S.zoom[S.facing] || 1, [, hi] = zoomRange();
    const next = ZOOM_STEPS.find((v) => v > cur + 0.05 && v <= hi);
    setZoom(next || 1);
  });
  // 두 손가락으로 벌리고 오므려서 확대
  const pts = new Map(); let pinch0 = null;
  vf.addEventListener('pointerdown', (e) => {
    if (editingGuides) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch0 = { d: Math.hypot(a.x - b.x, a.y - b.y), z: S.zoom[S.facing] || 1 };
    }
  });
  vf.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch0 && pts.size === 2) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch0.d > 10) setZoom(pinch0.z * d / pinch0.d, true);
    }
  });
  const pinchEnd = (e) => { pts.delete(e.pointerId); if (pts.size < 2 && pinch0) { pinch0 = null; saveSettings(); } };
  vf.addEventListener('pointerup', pinchEnd);
  vf.addEventListener('pointercancel', pinchEnd);

  $('btn-flip').addEventListener('click', () => {
    S.facing = S.facing === 'user' ? 'environment' : 'user';
    saveSettings();
    stopCamera(); startCamera();
    toast(S.facing === 'user' ? '전면 카메라' : '후면 카메라', 1200);
  });

  // ---------- 포즈, 고스트 ----------
  let ghostRec = null, ghostURL = null;
  function renderPose() {
    document.querySelectorAll('#pose-seg button').forEach((b) => {
      const on = b.dataset.pose === S.pose;
      b.classList.toggle('on', on); b.setAttribute('aria-selected', on);
    });
    const i = POSES.indexOf(S.pose) + 1;
    $('foot-note').textContent = S.setMode
      ? `세트 촬영 ${i}/3, 정면 → 측면 → 후면`
      : `${POSE_KO[S.pose]}만 촬영`;
    $('set-state').textContent = S.setMode ? '켬' : '끔';
    loadGhost();
  }
  async function loadGhost() {
    const pose = S.pose;
    let rec = null;
    if (S.ghostId[pose]) rec = await dbGet(S.ghostId[pose]).catch(() => null);
    if (!rec) {
      const list = await dbList().catch(() => []);
      const m = list.find((r) => r.pose === pose);
      if (m) rec = await dbGet(m.id).catch(() => null);
    }
    if (pose !== S.pose) return; // 그사이 포즈가 바뀜
    if (ghostURL) { URL.revokeObjectURL(ghostURL); ghostURL = null; }
    ghostRec = rec;
    const thumb = $('ghost-thumb');
    if (rec) {
      ghostURL = URL.createObjectURL(rec.original);
      ghost.src = ghostURL;
      const d = new Date(rec.takenAt);
      $('ghost-label').textContent = `${fmtShort(d)} ${POSE_KO[rec.pose]}${rec.tag ? ', ' + rec.tag : ''}`;
      thumb.style.backgroundImage = `url(${rec.thumb})`;
    } else {
      ghost.removeAttribute('src');
      $('ghost-label').textContent = `${POSE_KO[pose]} 사진 없음, 첫 촬영`;
      thumb.style.backgroundImage = '';
    }
    applyGhostOp();
  }
  function applyGhostOp() {
    ghost.style.opacity = String(S.ghostOp / 100);
    $('ghost-op').value = S.ghostOp;
    $('ghost-op-label').textContent = S.ghostOp + '%';
  }
  $('ghost-op').addEventListener('input', (e) => { S.ghostOp = +e.target.value; applyGhostOp(); saveSettings(); });
  document.querySelectorAll('#pose-seg button').forEach((b) =>
    b.addEventListener('click', () => { S.pose = b.dataset.pose; saveSettings(); renderPose(); }));
  $('btn-set').addEventListener('click', () => { S.setMode = !S.setMode; saveSettings(); renderPose(); });

  // ---------- 가이드선 ----------
  let editingGuides = false;
  function renderGuides() {
    guidesEl.classList.toggle('hidden', !S.showGuides && !editingGuides);
    guidesEl.querySelectorAll('.guide').forEach((g) => {
      const v = S.guides[g.dataset.key];
      if (g.classList.contains('h')) g.style.top = (v * 100) + '%';
      else g.style.left = (v * 100) + '%';
    });
  }
  function setGuideEdit(on) {
    editingGuides = on;
    guidesEl.classList.toggle('editing', on);
    $('guide-edit-hint').classList.toggle('hidden', !on);
    $('btn-guide-done').classList.toggle('hidden', !on);
    renderGuides();
  }
  let dragKey = null;
  guidesEl.addEventListener('pointerdown', (e) => {
    if (!editingGuides) return;
    const g = e.target.closest('.guide'); if (!g) return;
    dragKey = g.dataset.key; g.setPointerCapture(e.pointerId); e.preventDefault();
  });
  guidesEl.addEventListener('pointermove', (e) => {
    if (!dragKey) return;
    const r = vf.getBoundingClientRect();
    const isH = dragKey !== 'center';
    let v = isH ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
    S.guides[dragKey] = Math.min(0.97, Math.max(0.03, v));
    renderGuides();
  });
  const endDrag = () => { if (dragKey) { dragKey = null; saveSettings(); } };
  guidesEl.addEventListener('pointerup', endDrag);
  guidesEl.addEventListener('pointercancel', endDrag);
  $('btn-guide-done').addEventListener('click', () => { setGuideEdit(false); saveSettings(); toast('가이드선 위치를 저장했어요'); });

  // ---------- 수평계 ----------
  let roll = null, pitch = null, motionSeen = false;
  function onMotion(e) {
    const g = e.accelerationIncludingGravity; if (!g || g.x == null) return;
    motionSeen = true;
    const r = Math.atan2(g.x, Math.abs(g.y)) * 180 / Math.PI;             // 좌우 기울기
    const p = Math.atan2(g.z, Math.hypot(g.x, g.y)) * 180 / Math.PI;      // 앞뒤 기울기(부호 유지)
    roll = roll == null ? r : roll * 0.8 + r * 0.2;
    pitch = pitch == null ? p : pitch * 0.8 + p * 0.2;
  }
  function needsMotionPermission() {
    return typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function';
  }
  function listenMotion() { window.addEventListener('devicemotion', onMotion); }
  $('btn-sensor').addEventListener('click', async () => {
    try {
      const st = await DeviceMotionEvent.requestPermission();
      if (st === 'granted') { listenMotion(); $('btn-sensor').classList.add('hidden'); }
      else toast('수평계 권한이 거부됐어요. 앱을 다시 열면 다시 물어봐요.');
    } catch (e) { toast('수평계를 켤 수 없어요'); }
  });
  function initMotion() {
    listenMotion(); // 권한이 이미 있으면 바로 들어온다
    setTimeout(() => {
      if (!motionSeen && needsMotionPermission()) $('btn-sensor').classList.remove('hidden');
    }, 900);
  }
  function renderLevel() {
    if (roll == null) { levelEl.textContent = '수평계 대기 중'; levelEl.className = 'pill level'; return; }
    const refPitch = ghostRec && typeof ghostRec.pitch === 'number' ? ghostRec.pitch : null;
    const dr = Math.abs(roll);
    const dp = refPitch == null ? Math.abs(pitch) : Math.abs(pitch - refPitch);
    const ok = dr <= LEVEL_OK && dp <= LEVEL_OK;
    const pLabel = refPitch == null ? '앞뒤' : '앞뒤(기준 대비)';
    levelEl.textContent = `${ok ? '✓ ' : ''}좌우 ${dr.toFixed(1)}°, ${pLabel} ${dp.toFixed(1)}°`;
    levelEl.className = 'pill level ' + (ok ? 'ok' : 'bad');
    $('btn-shutter').classList.toggle('disabled', !ok);
  }

  // ---------- 밝기 ----------
  const lumCanvas = document.createElement('canvas'); lumCanvas.width = 24; lumCanvas.height = 32;
  const lumCtx = lumCanvas.getContext('2d', { willReadFrequently: true });
  function lumaOf(src) {
    try {
      lumCtx.drawImage(src, 0, 0, 24, 32);
      const d = lumCtx.getImageData(0, 0, 24, 32).data;
      let s = 0;
      for (let i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      return s / (d.length / 4);
    } catch (e) { return null; }
  }
  function renderBright() {
    if (!ghostRec || typeof ghostRec.brightness !== 'number' || !video.videoWidth) { brightEl.classList.add('hidden'); return; }
    const cur = lumaOf(video); if (cur == null) return;
    const diff = (cur - ghostRec.brightness) / Math.max(1, ghostRec.brightness);
    brightEl.classList.remove('hidden');
    if (Math.abs(diff) < 0.08) { brightEl.textContent = '밝기 기준과 비슷'; brightEl.classList.remove('bad'); }
    else {
      brightEl.textContent = `기준보다 ${Math.round(Math.abs(diff) * 100)}% ${diff < 0 ? '어두움' : '밝음'}`;
      brightEl.classList.add('bad');
    }
  }
  setInterval(() => {
    if (!$('screen-camera').classList.contains('active')) return;
    renderLevel(); renderBright();
  }, 250);

  // ---------- 타이머, 소리 ----------
  let audioCtx = null;
  function beep(freq, dur) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = freq; g.gain.value = 0.15;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + dur);
    } catch (e) {}
  }
  function renderTimer() { $('btn-timer').textContent = S.timer ? S.timer + 's' : 'OFF'; }
  $('btn-timer').addEventListener('click', () => {
    S.timer = TIMERS[(TIMERS.indexOf(S.timer) + 1) % TIMERS.length]; saveSettings(); renderTimer();
  });

  // ---------- 촬영 ----------
  let counting = false, shot = null, setId = null, pendingSet = [];
  $('btn-shutter').addEventListener('click', () => {
    if (counting || editingGuides) return;
    if (!video.videoWidth) { toast('카메라가 아직 준비되지 않았어요'); return; }
    beep(0, 0.001); // iOS 소리 잠금 해제
    if (!S.timer) return capture();
    counting = true;
    let n = S.timer; const cd = $('countdown');
    cd.textContent = n; cd.classList.remove('hidden'); beep(880, 0.08);
    const t = setInterval(() => {
      n -= 1;
      if (n <= 0) { clearInterval(t); cd.classList.add('hidden'); counting = false; beep(1320, 0.15); capture(); return; }
      cd.textContent = n; beep(880, 0.08);
    }, 1000);
  });

  function capture() {
    const vw = video.videoWidth, vh = video.videoHeight;
    // 화면에 보이는 그대로 저장: 디지털 줌이면 가운데를 잘라내고, 전면 카메라는 거울처럼 좌우 반전
    const w = Math.round(vw / digitalZoom), h = Math.round(vh / digitalZoom);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const cx = c.getContext('2d');
    if (S.facing === 'user') { cx.translate(w, 0); cx.scale(-1, 1); }
    cx.drawImage(video, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, w, h);
    const now = new Date();
    if (S.pose === 'front' || !setId || !S.setMode) setId = 'set_' + now.getTime();
    shot = {
      canvas: c, takenAt: now, pose: S.pose, setId,
      roll: roll == null ? null : +roll.toFixed(2), pitch: pitch == null ? null : +pitch.toFixed(2),
      brightness: lumaOf(c), guides: Object.assign({}, S.guides),
      tag: S.lastTag, weight: null,
      facing: S.facing, zoom: S.zoom[S.facing] || 1
    };
    openReview();
  }

  // ---------- 확인 화면 ----------
  let reviewURL = null;
  function openReview() {
    $('review-title').textContent = `${POSE_KO[shot.pose]} 확인`;
    $('weight').value = '';
    $('opt-dday').checked = S.ddayOn;
    $('opt-dday-label').textContent = `${S.ddayName ? S.ddayName + ' ' : ''}D-day 표시`;
    $('opt-dday').closest('.opt-row').classList.toggle('hidden', !S.ddayDate);
    renderTags();
    show('screen-review');
    renderReview();
  }
  function renderTags() {
    document.querySelectorAll('#tags button').forEach((b) => b.classList.toggle('on', b.dataset.tag === shot.tag));
  }
  document.querySelectorAll('#tags button').forEach((b) => b.addEventListener('click', () => {
    shot.tag = shot.tag === b.dataset.tag ? null : b.dataset.tag;
    S.lastTag = shot.tag; saveSettings(); renderTags(); renderReview();
  }));
  $('weight').addEventListener('input', () => {
    const v = parseFloat($('weight').value);
    shot.weight = isFinite(v) && v > 0 ? Math.round(v * 10) / 10 : null;
    renderReview();
  });
  $('opt-dday').addEventListener('change', () => { S.ddayOn = $('opt-dday').checked; saveSettings(); renderReview(); });

  function stampLines(rec) {
    const items = [POSE_KO[rec.pose]];
    if (S.ddayOn) { const d = ddayText(rec.takenAt); if (d) items.push(d); }
    if (rec.weight) items.push(rec.weight + 'kg');
    if (rec.tag) items.push(rec.tag);
    return items.join(' / ');
  }
  function drawStamp(src, rec) {
    const W = src.width, H = src.height;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.drawImage(src, 0, 0);
    const s = Math.min(W, H) / 1080;
    const m = 56 * s, timeSize = 168 * s;
    const t = fmtTime(rec.takenAt);
    const sans = '-apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
    x.shadowColor = 'rgba(0,0,0,0.55)'; x.shadowBlur = 16 * s;
    x.fillStyle = '#FFFFFF'; x.textBaseline = 'alphabetic';
    x.font = `600 ${timeSize}px "Barlow Condensed", ${sans}`;
    const base = H - m;
    x.fillText(t, m, base);
    const tw = x.measureText(t).width;
    const top = base - timeSize * 0.72;
    const barX = m + tw + 26 * s;
    x.shadowBlur = 0;
    x.fillStyle = '#FF7A1A';
    x.fillRect(barX, top, 9 * s, base - top);
    x.shadowBlur = 16 * s; x.fillStyle = '#FFFFFF';
    const tx = barX + 9 * s + 26 * s;
    const d = rec.takenAt;
    x.font = `700 ${46 * s}px ${sans}`;
    x.fillText(`${fmtDate(d)} ${DAYS[d.getDay()]}요일`, tx, top + 46 * s * 0.9);
    x.font = `500 ${34 * s}px ${sans}`;
    x.fillText(stampLines(rec), tx, base - 2 * s);
    return c;
  }
  function renderReview() {
    const c = drawStamp(shot.canvas, shot);
    c.toBlob((b) => {
      if (!b) return;
      if (reviewURL) URL.revokeObjectURL(reviewURL);
      reviewURL = URL.createObjectURL(b); $('review-img').src = reviewURL;
    }, 'image/jpeg', 0.85);
  }

  // ---------- EXIF(사진 안에 정보 기록) ----------
  function metaFor(rec, kind) {
    return {
      app: 'nunbody-camera', v: 1, kind, id: rec.id, setId: rec.setId,
      takenAt: rec.takenAt.toISOString(), tz: tzOffset(rec.takenAt), pose: rec.pose,
      tag: rec.tag ? TAG_CODE[rec.tag] : null, weight: rec.weight,
      roll: rec.roll, pitch: rec.pitch, brightness: rec.brightness == null ? null : Math.round(rec.brightness),
      guides: rec.guides, facing: rec.facing, zoom: rec.zoom
    };
  }
  function jpegWithExif(canvas, rec, kind, quality) {
    const dataURL = canvas.toDataURL('image/jpeg', quality);
    try {
      const d = rec.takenAt;
      const comment = 'ASCII\0\0\0' + JSON.stringify(metaFor(rec, kind));
      const exif = {
        '0th': {
          [piexif.ImageIFD.Software]: 'nunbody-camera',
          [piexif.ImageIFD.ImageDescription]: `nunbody ${rec.pose} ${kind}`,
          [piexif.ImageIFD.DateTime]: exifDate(d)
        },
        'Exif': {
          [piexif.ExifIFD.DateTimeOriginal]: exifDate(d),
          [piexif.ExifIFD.DateTimeDigitized]: exifDate(d),
          [piexif.ExifIFD.UserComment]: comment
        }
      };
      return dataURLToBlob(piexif.insert(piexif.dump(exif), dataURL));
    } catch (e) {
      console.warn('exif', e);
      return dataURLToBlob(dataURL);
    }
  }
  function dataURLToBlob(u) {
    const [h, b] = u.split(',');
    const bin = atob(b), arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: h.match(/:(.*?);/)[1] });
  }
  function thumbOf(canvas) {
    const tw = 240, th = Math.round(canvas.height * tw / canvas.width);
    const c = document.createElement('canvas'); c.width = tw; c.height = th;
    c.getContext('2d').drawImage(canvas, 0, 0, tw, th);
    return c.toDataURL('image/jpeg', 0.7);
  }
  function fileBase(rec) {
    const d = rec.takenAt;
    return `nunbody_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}_${rec.pose}`;
  }

  // 사진 앱 저장: 아이폰은 공유 시트의 "이미지 저장"으로 저장한다.
  // 공유 시트는 버튼을 누른 직후에만 열리므로, 이 함수는 await 전에 호출해야 한다.
  function shareFiles(files) {
    if (navigator.canShare && navigator.canShare({ files })) {
      return navigator.share({ files }).then(() => 'shared', (e) => (e && e.name === 'AbortError') ? 'cancelled' : 'failed');
    }
    files.forEach((f) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(f); a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    });
    return Promise.resolve('downloaded');
  }

  $('btn-save').addEventListener('click', () => {
    if (!shot) return;
    const rec = Object.assign({}, shot, { id: 'p_' + shot.takenAt.getTime() });
    // 여기까지 동기 처리: 공유 시트를 바로 열기 위해
    const stampedCanvas = drawStamp(shot.canvas, rec);
    const stamped = jpegWithExif(stampedCanvas, rec, 'stamped', 0.9);
    const original = jpegWithExif(shot.canvas, rec, 'original', 0.92);
    const base = fileBase(rec);
    const files = [new File([stamped], base + '.jpg', { type: 'image/jpeg' })];
    if (S.saveOriginal) files.push(new File([original], base + '_original.jpg', { type: 'image/jpeg' }));
    // 사진 앱 저장: 한 장마다 / 세트 끝에 한 번에 / 안 함
    let shareP = Promise.resolve('skip'), queued = false;
    if (S.photoSave === 'each') shareP = shareFiles(files);
    else if (S.photoSave === 'set') {
      if (pendingSet.length && pendingSet[0].setId !== rec.setId) pendingSet = [];
      pendingSet.push({ setId: rec.setId, files });
      const setDone = !S.setMode || rec.pose === POSES[POSES.length - 1];
      if (setDone) {
        const all = pendingSet.flatMap((x) => x.files); pendingSet = [];
        shareP = shareFiles(all).then((r) => (r === 'shared' || r === 'downloaded') ? 'shared-set' : r);
      } else queued = true;
    }

    const stored = {
      id: rec.id, setId: rec.setId, takenAt: rec.takenAt.toISOString(), pose: rec.pose,
      tag: rec.tag, weight: rec.weight, roll: rec.roll, pitch: rec.pitch,
      brightness: rec.brightness, guides: rec.guides, ddayOn: S.ddayOn, facing: rec.facing, zoom: rec.zoom,
      original, stamped, thumb: thumbOf(shot.canvas)
    };
    const saveP = dbPut(stored);
    Promise.all([saveP, shareP]).then(([, r]) => {
      if (r === 'cancelled') toast('앱에는 저장했어요. 사진 앱 저장은 취소됐어요. 기록에서 다시 저장할 수 있어요.', 3200);
      else if (r === 'failed') toast('앱에는 저장했어요. 사진 앱 저장은 실패했어요.', 2800);
      else if (queued) toast(`${POSE_KO[rec.pose]} 저장했어요. 사진 앱에는 세트 끝에 한 번에 저장돼요.`, 2600);
      else toast(`${POSE_KO[rec.pose]} 저장했어요`);
      afterSave(rec.pose);
    }).catch(() => toast('저장 중 문제가 생겼어요. 다시 시도해 주세요.', 3000));
  });
  function afterSave(pose) {
    shot = null;
    if (S.setMode) {
      const i = POSES.indexOf(pose);
      if (i < POSES.length - 1) S.pose = POSES[i + 1];
      else { S.pose = 'front'; setTimeout(() => toast('세트 촬영 완료'), 2300); }
      saveSettings();
    }
    show('screen-camera'); renderPose();
  }
  $('btn-retake').addEventListener('click', () => { shot = null; show('screen-camera'); });
  $('btn-back-review').addEventListener('click', () => { shot = null; show('screen-camera'); });

  // ---------- 기록 화면 ----------
  let recFilter = 'all', thumbs = [];
  async function renderRecords() {
    const list = (await dbList().catch(() => [])).filter((r) => recFilter === 'all' || r.pose === recFilter);
    const box = $('rec-list'); box.innerHTML = '';
    if (!list.length) {
      const e = document.createElement('div'); e.className = 'empty';
      e.textContent = '아직 저장한 사진이 없어요.'; box.appendChild(e); return;
    }
    const byDay = new Map();
    list.forEach((r) => {
      const d = new Date(r.takenAt), k = `${fmtDate(d)} ${DAYS[d.getDay()]}요일`;
      if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(r);
    });
    byDay.forEach((items, k) => {
      const sec = document.createElement('div'); sec.className = 'rec-day';
      const h = document.createElement('h3'); h.textContent = k; sec.appendChild(h);
      const grid = document.createElement('div'); grid.className = 'rec-grid';
      items.forEach((r) => {
        const b = document.createElement('button'); b.className = 'rec-item';
        b.style.backgroundImage = `url(${r.thumb})`;
        const d = new Date(r.takenAt);
        b.setAttribute('aria-label', `${fmtShort(d)} ${fmtTime(d)} ${POSE_KO[r.pose]}`);
        const i = document.createElement('i'); i.textContent = `${POSE_KO[r.pose]} ${fmtTime(d)}`; b.appendChild(i);
        b.addEventListener('click', () => openDetail(r.id));
        grid.appendChild(b);
      });
      sec.appendChild(grid); box.appendChild(sec);
    });
  }
  document.querySelectorAll('#rec-seg button').forEach((b) => b.addEventListener('click', () => {
    recFilter = b.dataset.pose;
    document.querySelectorAll('#rec-seg button').forEach((x) => x.classList.toggle('on', x === b));
    renderRecords();
  }));
  $('btn-records').addEventListener('click', () => { show('screen-records'); renderRecords(); });
  $('btn-back-records').addEventListener('click', () => { show('screen-camera'); renderPose(); });

  // ---------- 상세 ----------
  let detailRec = null, detailURL = null;
  async function openDetail(id) {
    detailRec = await dbGet(id); if (!detailRec) return;
    if (detailURL) URL.revokeObjectURL(detailURL);
    detailURL = URL.createObjectURL(detailRec.stamped);
    $('detail-img').src = detailURL;
    const d = new Date(detailRec.takenAt);
    $('detail-title').textContent = `${fmtShort(d)} ${POSE_KO[detailRec.pose]}`;
    const parts = [`${fmtDate(d)} ${fmtTime(d)}`];
    if (detailRec.tag) parts.push(detailRec.tag);
    if (detailRec.weight) parts.push(detailRec.weight + 'kg');
    if (typeof detailRec.roll === 'number') parts.push(`좌우 ${Math.abs(detailRec.roll).toFixed(1)}°`);
    $('detail-meta').textContent = parts.join(' / ');
    show('screen-detail');
  }
  $('btn-back-detail').addEventListener('click', () => { show('screen-records'); renderRecords(); });
  $('btn-share').addEventListener('click', () => {
    if (!detailRec) return;
    const rec = Object.assign({}, detailRec, { takenAt: new Date(detailRec.takenAt) });
    const base = fileBase(rec);
    const files = [new File([detailRec.stamped], base + '.jpg', { type: 'image/jpeg' })];
    if (S.saveOriginal) files.push(new File([detailRec.original], base + '_original.jpg', { type: 'image/jpeg' }));
    shareFiles(files).then((r) => { if (r === 'failed') toast('사진 앱 저장에 실패했어요'); });
  });
  $('btn-ghost-this').addEventListener('click', () => {
    if (!detailRec) return;
    S.ghostId[detailRec.pose] = detailRec.id; S.pose = detailRec.pose; saveSettings();
    toast(`${POSE_KO[detailRec.pose]} 겹쳐보기 기준으로 정했어요`);
  });
  $('btn-del').addEventListener('click', async () => {
    if (!detailRec || !confirm('이 사진을 삭제할까요? 사진 앱에 저장한 사진은 그대로 남아요.')) return;
    await dbDel(detailRec.id);
    POSES.forEach((p) => { if (S.ghostId[p] === detailRec.id) S.ghostId[p] = null; });
    saveSettings(); detailRec = null;
    show('screen-records'); renderRecords();
  });

  // ---------- 설정 ----------
  function openSheet() {
    $('dday-date').value = S.ddayDate || '';
    $('dday-name').value = S.ddayName || '';
    $('opt-save-original').checked = S.saveOriginal;
    $('opt-photo-save').value = S.photoSave;
    $('opt-guides').checked = S.showGuides;
    $('sheet').classList.remove('hidden');
  }
  function closeSheet() { $('sheet').classList.add('hidden'); }
  $('btn-settings').addEventListener('click', openSheet);
  $('btn-sheet-close').addEventListener('click', closeSheet);
  $('sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });
  $('dday-date').addEventListener('change', (e) => { S.ddayDate = e.target.value; saveSettings(); });
  $('dday-name').addEventListener('input', (e) => { S.ddayName = e.target.value.trim(); saveSettings(); });
  $('opt-photo-save').addEventListener('change', (e) => { S.photoSave = e.target.value; saveSettings(); });
  $('opt-save-original').addEventListener('change', (e) => { S.saveOriginal = e.target.checked; saveSettings(); });
  $('opt-guides').addEventListener('change', (e) => { S.showGuides = e.target.checked; saveSettings(); renderGuides(); });
  $('btn-edit-guides').addEventListener('click', () => { closeSheet(); setGuideEdit(true); });

  // ---------- 시작 ----------
  if (document.fonts && document.fonts.load) document.fonts.load('600 100px "Barlow Condensed"').catch(() => {});
  // 새 버전이 올라오면 자동으로 한 번 새로고침
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then((r) => r.update()).catch(() => {});
  }
  $('app-version').textContent = APP_VERSION;
  renderTimer(); renderGuides(); renderPose(); initMotion();
  startCamera(); layoutVF();
  // 처음 열 때: 목표 날짜와 이름 입력
  function closeOnboard() { localStorage.setItem('nb.onboarded', '1'); $('onboard').classList.add('hidden'); }
  $('ob-skip').addEventListener('click', closeOnboard);
  $('ob-save').addEventListener('click', () => {
    const d = $('ob-date').value, n = $('ob-name').value.trim();
    if (!d) { toast('날짜를 골라 주세요'); return; }
    S.ddayDate = d; S.ddayName = n; S.ddayOn = true; saveSettings();
    closeOnboard(); toast('저장했어요. 가이드선은 설정에서 맞출 수 있어요', 2800);
  });
  if (!localStorage.getItem('nb.onboarded') && !S.ddayDate) $('onboard').classList.remove('hidden');

  // 테스트용 노출
  window.__nb = { ddayText, stampLines, metaFor, fmtDate, S };
})();
