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
  const APP_VERSION = 'v25 (12.12)';

  const DEFAULTS = {
    pose: 'front', setMode: true, timer: 5, ghostOp: 40, showGuides: true,
    guides: { shoulder: 0.30, navel: 0.60, center: 0.5 },
    ddayDate: '', ddayName: '', ddayOn: true, saveOriginal: false,
    ghostId: { front: null, side: null, back: null }, lastTag: null,
    facing: 'environment', zoom: { environment: 1, user: 1 }, photoSave: 'set', beep: false,
    refManual: { front: false, side: false, back: false }, refSig: {}, guideMode: 'outline', autoShot: true
  };
  // 가이드선은 포즈마다 따로: { front: {shoulder, navel, center}, side: {...}, back: {...} }
  function migrateGuides(g) {
    const base = { shoulder: 0.30, navel: 0.60, center: 0.5 };
    if (!g) return { front: Object.assign({}, base), side: Object.assign({}, base), back: Object.assign({}, base) };
    if (typeof g.shoulder === 'number') { const one = Object.assign({}, base, g); return { front: Object.assign({}, one), side: Object.assign({}, one), back: Object.assign({}, one) }; }
    return { front: Object.assign({}, base, g.front || {}), side: Object.assign({}, base, g.side || {}), back: Object.assign({}, base, g.back || {}) };
  }
  let S = loadSettings();
  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem('nb.settings') || '{}');
      return Object.assign({}, DEFAULTS, raw, {
        guides: migrateGuides(raw.guides),
        ghostId: Object.assign({}, DEFAULTS.ghostId, raw.ghostId || {}),
        zoom: Object.assign({}, DEFAULTS.zoom, raw.zoom || {}),
        refManual: Object.assign({}, DEFAULTS.refManual, raw.refManual || {})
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
          roll: v.roll, pitch: v.pitch, brightness: v.brightness, points: v.points || null });
        c.continue();
      };
      r.onerror = () => rej(r.error);
    });
  }

  // 아이폰 사파리는 IndexedDB에 넣은 Blob을 다시 꺼내 저장하면 깨지는 문제가 있어서,
  // 사진은 ArrayBuffer(바이트)로 저장한다.
  async function blobToBin(blob) { return { orig: await blob.arrayBuffer(), origType: blob.type || 'image/jpeg' }; }
  function origBlob(rec) {
    if (rec.orig) return new Blob([rec.orig], { type: rec.origType || 'image/jpeg' });
    return rec.original || null;
  }
  // 예전 방식(Blob)으로 저장된 사진을 바이트 방식으로 옮기기
  async function migrateBlobs() {
    try {
      if (localStorage.getItem('nb.migrated2')) throw 0;
      const d = await db();
      const ids = await new Promise((res, rej) => {
        const r = d.transaction('photos').objectStore('photos').getAllKeys();
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      for (const id of ids) {
        const rec = await dbGet(id);
        if (!rec || rec.orig || !rec.original) continue;
        try {
          Object.assign(rec, await blobToBin(rec.original));
          delete rec.original; delete rec.stamped;
          await dbPut(rec);
        } catch (e) { rec.broken = true; delete rec.original; delete rec.stamped; await dbPut(rec).catch(() => {}); }
      }
      localStorage.setItem('nb.migrated2', '1');
    } catch (e) {}
    try {
      if (localStorage.getItem('nb.migrated3')) return;
      const d = await db();
      const ids = await new Promise((res, rej) => {
        const r = d.transaction('photos').objectStore('photos').getAllKeys();
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      for (const id of ids) {
        const rec = await dbGet(id);
        if (!rec || !rec.points || rec.ptsV === 2) continue;
        if (rec.pose === 'side') rec.points.ls = [(rec.points.ls[0] + rec.points.rs[0]) / 2, (rec.points.ls[1] + rec.points.rs[1]) / 2];
        rec.ptsV = 2; await dbPut(rec);
      }
      localStorage.setItem('nb.migrated3', '1');
    } catch (e) {}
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
    if (typeof renderMatch === 'function') renderMatch();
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
    if (typeof drawOutline === 'function') requestAnimationFrame(drawOutline);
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
    renderGuides();
    if (editingGuides) $('guide-edit-hint').textContent = `${POSE_KO[S.pose]} 가이드선: 선을 끌어서 맞추고 완료. 다른 포즈는 위 탭으로 바꿔서 따로 맞춰요`;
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
    if (rec && !origBlob(rec)) rec = null;
    if (ghostURL) { URL.revokeObjectURL(ghostURL); ghostURL = null; }
    ghostRec = rec;
    const thumb = $('ghost-thumb');
    if (rec) {
      ghostURL = URL.createObjectURL(origBlob(rec) || new Blob());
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
    prepareOutline();
  }
  function applyGhostOp() {
    ghost.style.opacity = S.guideMode === 'outline' ? '0' : String(S.ghostOp / 100);
    $('ghost-op').value = S.ghostOp;
    $('ghost-op-label').textContent = S.ghostOp + '%';
  }
  $('ghost-op').addEventListener('input', (e) => { S.ghostOp = +e.target.value; applyGhostOp(); saveSettings(); });
  // ---------- 윤곽 가이드 + 실시간 일치도 ----------
  // 기준 사진의 몸 실루엣을 테두리 선으로 그리고, 촬영 중 내 몸과 얼마나 겹치는지 계속 보여준다
  let olRef = null, liveDet = null, liveScore = null, liveBusy = false;
  const outlineCv = $('outline');
  async function prepareOutline() {
    olRef = null; liveScore = null; liveDet = null; drawOutline(); renderMatch();
    const pose = S.pose;
    const ref = await getRef(pose).catch(() => null);
    if (pose !== S.pose) return;
    if (ref && ref.rec.mask && ref.rec.lm) {
      const md = maskData(ref.rec);
      // 윤곽선은 고해상도 실루엣으로(기준 사진마다 한 번 만들어 저장)
      if (!ref.rec.maskHi) {
        const det = await detectPose(ref.im.img, 256).catch(() => null);
        if (det && det.mask) { ref.rec.maskHi = det.mask; await dbPut(ref.rec).catch(() => {}); }
      }
      if (pose !== S.pose) return;
      const hi = ref.rec.maskHi ? { w: ref.rec.maskHi.w, h: ref.rec.maskHi.h, data: ref.rec.maskHi.data instanceof Uint8Array ? ref.rec.maskHi.data : new Uint8Array(ref.rec.maskHi.data) } : md;
      olRef = { id: ref.rec.id, w: ref.im.w, h: ref.im.h, md, lm: ref.rec.lm, segs: contourSegs(largestBlob(hi)),
        zones: exclZones({ lm: ref.rec.lm, pose }, ref.im.w, ref.im.h) };
    }
    drawOutline(); renderMatch();
  }
  // 몸으로 잘못 잡힌 주변 조각을 지우고 가장 큰 덩어리(몸)만 남기기
  function largestBlob(md) {
    const w = md.w, h = md.h, lab = new Int32Array(w * h), out = new Uint8Array(w * h);
    let best = 0, bestN = 0, id = 0;
    const stack = [];
    for (let i = 0; i < w * h; i++) {
      if (!md.data[i] || lab[i]) continue;
      id++; let n = 0; stack.push(i); lab[i] = id;
      while (stack.length) {
        const k = stack.pop(); n++;
        const x = k % w, y = (k / w) | 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const j = yy * w + xx; if (md.data[j] && !lab[j]) { lab[j] = id; stack.push(j); }
        }
      }
      if (n > bestN) { bestN = n; best = id; }
    }
    for (let i = 0; i < w * h; i++) out[i] = lab[i] === best ? 1 : 0;
    return { w, h, data: out };
  }
  // 실루엣 테두리 뽑기(마칭 스퀘어). 결과는 0~1 정규 좌표의 선분 목록
  function contourSegs(md) {
    const w = md.w, h = md.h, src = md.data, f = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue; s += src[yy * w + xx]; n++;
      }
      f[y * w + x] = s / n;
    }
    const segs = [], N = (x, y) => [(x + 0.5) / w, (y + 0.5) / h];
    const it = (p, q) => (Math.abs(q - p) < 1e-6 ? 0.5 : (0.5 - p) / (q - p));
    for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
      const a = f[y * w + x], b = f[y * w + x + 1], c = f[(y + 1) * w + x + 1], d = f[(y + 1) * w + x];
      const k = (a > 0.5 ? 8 : 0) | (b > 0.5 ? 4 : 0) | (c > 0.5 ? 2 : 0) | (d > 0.5 ? 1 : 0);
      if (k === 0 || k === 15) continue;
      const T = () => N(x + it(a, b), y), Rr = () => N(x + 1, y + it(b, c)), B = () => N(x + it(d, c), y + 1), Lf = () => N(x, y + it(a, d));
      const add = (p, q) => segs.push([p[0], p[1], q[0], q[1]]);
      switch (k) {
        case 1: case 14: add(Lf(), B()); break;
        case 2: case 13: add(B(), Rr()); break;
        case 3: case 12: add(Lf(), Rr()); break;
        case 4: case 11: add(T(), Rr()); break;
        case 6: case 9: add(T(), B()); break;
        case 7: case 8: add(T(), Lf()); break;
        case 5: add(T(), Lf()); add(B(), Rr()); break;
        case 10: add(T(), Rr()); add(Lf(), B()); break;
      }
    }
    return segs;
  }
  // 좌표 변환: 기준 사진(화면 폭에 맞춰 원래 비율로 표시) / 카메라 영상(줌, 거울 반영) ↔ 화면
  function refBox() {
    const W = vf.clientWidth, H = vf.clientHeight, ar = olRef.w / olRef.h;
    if (ar > W / H) { const dh = W / ar; return { ox: 0, oy: (H - dh) / 2, dw: W, dh }; }
    const dw = H * ar; return { ox: (W - dw) / 2, oy: 0, dw, dh: H };
  }
  function vidToDisp(vx, vy) {
    const W = vf.clientWidth, H = vf.clientHeight, mx = S.facing === 'user' ? -1 : 1;
    return [(0.5 + (vx - 0.5) * digitalZoom * mx) * W, (0.5 + (vy - 0.5) * digitalZoom) * H];
  }
  function dispToVid(x, y) {
    const W = vf.clientWidth, H = vf.clientHeight, mx = S.facing === 'user' ? -1 : 1;
    return [0.5 + (x / W - 0.5) / (digitalZoom * mx), 0.5 + (y / H - 0.5) / digitalZoom];
  }
  function drawOutline() {
    const W = vf.clientWidth, H = vf.clientHeight, dpr = window.devicePixelRatio || 1;
    if (outlineCv.width !== Math.round(W * dpr) || outlineCv.height !== Math.round(H * dpr)) { outlineCv.width = Math.round(W * dpr); outlineCv.height = Math.round(H * dpr); }
    const x = outlineCv.getContext('2d');
    x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, outlineCv.width, outlineCv.height);
    if (!olRef || S.guideMode !== 'outline') return;
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bx = refBox(), good = liveScore != null && liveScore >= 0.9;
    x.lineWidth = 3; x.lineCap = 'round'; x.strokeStyle = good ? '#6EE7A0' : '#FF8A3D';
    x.shadowColor = 'rgba(0,0,0,0.6)'; x.shadowBlur = 4;
    x.beginPath();
    olRef.segs.forEach((s) => {
      x.moveTo(bx.ox + s[0] * bx.dw, bx.oy + s[1] * bx.dh); x.lineTo(bx.ox + s[2] * bx.dw, bx.oy + s[3] * bx.dh);
    });
    x.stroke();
    x.shadowBlur = 0;
    // 목표 지점(어깨, 골반): 속 빈 원 / 지금 내 위치: 흰 점
    const KP = [11, 12, 23, 24];
    KP.forEach((i) => {
      const l = olRef.lm[i]; if (!l || l[2] < 0.5) return;
      x.beginPath(); x.arc(bx.ox + l[0] * bx.dw, bx.oy + l[1] * bx.dh, 9, 0, Math.PI * 2);
      x.lineWidth = 2.5; x.strokeStyle = good ? '#6EE7A0' : '#FF8A3D'; x.stroke();
    });
    if (liveDet && liveDet.lm) KP.forEach((i) => {
      const l = liveDet.lm[i]; if (!l || l[2] < 0.5) return;
      const p = vidToDisp(l[0], l[1]);
      x.beginPath(); x.arc(p[0], p[1], 5, 0, Math.PI * 2); x.fillStyle = '#FFFFFF'; x.fill();
    });
  }
  // 화면 위 격자에서 기준 실루엣과 지금 실루엣이 겹치는 비율(머리, 폰 든 팔은 제외)
  function matchScore(det) {
    if (!olRef || !det || !det.mask) return null;
    const W = vf.clientWidth, H = vf.clientHeight, GX = 45, GY = 60;
    const bx = refBox(), rm = olRef.md, lm = det.mask;
    const vw = video.videoWidth || 1, vh = video.videoHeight || 1;
    const lz = exclZones({ lm: det.lm, pose: S.pose }, vw, vh);
    let I = 0, U = 0;
    for (let gy = Math.floor(GY * 0.1); gy < Math.ceil(GY * 0.92); gy++) {
      const y = (gy + 0.5) / GY * H;
      for (let gx = 0; gx < GX; gx++) {
        const xx = (gx + 0.5) / GX * W;
        const rx = (xx - bx.ox) / bx.dw, ry = (y - bx.oy) / bx.dh;
        let a = 0;
        if (rx >= 0 && ry >= 0 && rx < 1 && ry < 1) {
          if (olRef.zones && inZones(olRef.zones, rx * olRef.w, ry * olRef.h)) continue;
          a = rm.data[Math.floor(ry * rm.h) * rm.w + Math.floor(rx * rm.w)];
        }
        const v = dispToVid(xx, y);
        let b = 0;
        if (v[0] >= 0 && v[1] >= 0 && v[0] < 1 && v[1] < 1) {
          if (lz && inZones(lz, v[0] * vw, v[1] * vh)) continue;
          b = lm.data[Math.floor(v[1] * lm.h) * lm.w + Math.floor(v[0] * lm.w)];
        }
        I += a & b; U += a | b;
      }
    }
    return U ? I / U : 0;
  }
  // 폰 높이: 폰을 든 손(검지 끝, 없으면 손목)이 어깨 가운데보다 몸통 길이의 몇 배만큼 위에 있는지
  function phoneHeight(L, w, h) {
    if (!L || !L[11] || !L[23]) return null;
    const P = (i) => [L[i][0] * w, L[i][1] * h];
    const sm = [(P(11)[0] + P(12)[0]) / 2, (P(11)[1] + P(12)[1]) / 2], hm = [(P(23)[0] + P(24)[0]) / 2, (P(23)[1] + P(24)[1]) / 2];
    const torso = Math.hypot(sm[0] - hm[0], sm[1] - hm[1]); if (!torso) return null;
    const side = L[15][1] < L[16][1] ? 0 : 1; // 더 높이 든 손
    const wr = side ? 16 : 15, fi = side ? 20 : 19;
    if (L[wr][1] * h > hm[1]) return null; // 폰을 든 손이 없음
    const tip = (L[fi] && L[fi][2] > 0.3) ? P(fi) : P(wr);
    return (sm[1] - tip[1]) / torso;
  }
  // 방향 안내: 기준 윤곽과 지금 몸의 크기, 위치, 기울기, 돌아선 정도를 비교해 가장 큰 차이 하나를 알려준다
  let liveHint = '';
  function computeHint(det) {
    if (!olRef || !det || !det.lm) return '';
    const L = det.lm, Rl = olRef.lm, bx = refBox();
    const vis = (l) => l && l[2] > 0.5;
    if (![11, 12, 23, 24].every((i) => vis(L[i]) && vis(Rl[i]) || (S.pose === 'side' && L[i] && Rl[i]))) return '몸 전체가 화면에 들어오게';
    const rd = (i) => [bx.ox + Rl[i][0] * bx.dw, bx.oy + Rl[i][1] * bx.dh], ld = (i) => vidToDisp(L[i][0], L[i][1]);
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const rS = mid(rd(11), rd(12)), rH = mid(rd(23), rd(24)), lS = mid(ld(11), ld(12)), lH = mid(ld(23), ld(24));
    const rT = Math.hypot(rS[0] - rH[0], rS[1] - rH[1]), lT = Math.hypot(lS[0] - lH[0], lS[1] - lH[1]);
    if (!rT || !lT) return '';
    const size = lT / rT;
    const rC = mid(rS, rH), lC = mid(lS, lH), dx = (lC[0] - rC[0]) / rT, dy = (lC[1] - rC[1]) / rT;
    const ang = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
    const tilt = ang(lH, lS) - ang(rH, rS); // 몸통 축 기울기 차이
    const span = (P, T) => Math.hypot(P(11)[0] - P(12)[0], P(11)[1] - P(12)[1]) / T;
    const turn = span(ld, lT) / span(rd, rT);
    const c = [];
    if (size > 1.06) c.push([size - 1, '거울에서 반 걸음 뒤로']);
    if (size < 0.94) c.push([1 - size, '거울 쪽으로 반 걸음 앞으로']);
    if (S.pose === 'side' && turn > 1.18) c.push([(turn - 1) * 0.6, '몸을 조금 더 옆으로 돌려요']);
    if (S.pose === 'side' && turn < 0.85) c.push([(1 - turn) * 0.6, '몸을 조금 덜 돌려요']);
    if (S.pose !== 'side' && turn < 0.9) c.push([(1 - turn) * 0.6, '거울을 정면으로 봐요']);
    if (Math.abs(dx) > 0.08) c.push([Math.abs(dx) * 0.8, dx > 0 ? '몸이 화면 오른쪽에 치우쳤어요' : '몸이 화면 왼쪽에 치우쳤어요']);
    if (Math.abs(dy) > 0.08) c.push([Math.abs(dy) * 0.8, dy > 0 ? '몸이 화면 아래쪽이에요, 폰을 조금 아래로' : '몸이 화면 위쪽이에요, 폰을 조금 위로']);
    if (Math.abs(tilt) > 3) c.push([Math.abs(tilt) / 40, '몸이 기울었어요, 똑바로 서요']);
    // 어깨선 기울기(한쪽 어깨가 내려감): 정면, 후면만
    if (S.pose !== 'side') {
      const sh = ang(ld(12), ld(11)) - ang(rd(12), rd(11));
      const shn = ((sh + 540) % 360) - 180;
      if (Math.abs(shn) > 3) c.push([Math.abs(shn) / 35, '어깨 높이를 기준처럼 맞춰요, 한쪽이 내려갔어요']);
    }
    const ph = phoneHeight(L, video.videoWidth || 1, video.videoHeight || 1), rph = phoneHeight(Rl, olRef.w, olRef.h);
    if (ph != null && rph != null && Math.abs(ph - rph) > 0.1) c.push([Math.abs(ph - rph) * 0.9, ph > rph ? '폰을 조금 낮게 들어요' : '폰을 조금 높게 들어요']);
    if (!c.length) return '';
    c.sort((a, b) => b[0] - a[0]);
    return c[0][1];
  }
  // 자동 촬영: 일치도 90% 이상이 1초 넘게 유지되면 찰칵(소리 없음)
  let goodSince = 0, autoCooldown = 0;
  function checkAutoShot() {
    if (!S.autoShot || S.guideMode !== 'outline' || counting || editingGuides) { goodSince = 0; return; }
    const now = Date.now();
    if (now < autoCooldown) { goodSince = 0; return; }
    if (liveScore != null && liveScore >= 0.9) {
      if (!goodSince) goodSince = now;
      const left = 1000 - (now - goodSince);
      if (left <= 0) {
        goodSince = 0; autoCooldown = now + 3000;
        if ($('screen-camera').classList.contains('active') && video.videoWidth) { toast('자동 촬영', 900); capture(); }
      }
    } else goodSince = 0;
  }
  function renderAutoBtn() {
    $('btn-auto').textContent = S.autoShot ? '자동 촬영 켬' : '자동 촬영 끔';
    $('btn-auto').classList.toggle('on', !!S.autoShot);
  }
  $('btn-auto').addEventListener('click', () => { S.autoShot = !S.autoShot; saveSettings(); renderAutoBtn(); goodSince = 0; });
  function renderMatch() {
    const el = $('match');
    const on = S.guideMode === 'outline' && olRef && $('screen-camera').classList.contains('active');
    el.classList.toggle('hidden', !on);
    $('btn-auto').classList.toggle('hidden', !on);
    const hint = $('hint');
    hint.classList.toggle('hidden', !on || !liveHint || (liveScore != null && liveScore >= 0.9));
    hint.textContent = liveHint;
    if (!on) return;
    if (liveScore == null) { el.textContent = liveDet === null ? '몸을 찾는 중' : '몸이 안 보여요'; el.className = 'pill match'; return; }
    const pct = Math.round(liveScore * 100);
    const holding = S.autoShot && goodSince ? ' 그대로 멈춰요' : '';
    el.textContent = `일치 ${pct}%${holding}`;
    el.className = 'pill match ' + (liveScore >= 0.9 ? 'good' : liveScore >= 0.75 ? 'mid' : '');
  }
  function liveLoop() {
    const active = $('screen-camera').classList.contains('active') && !document.hidden && S.guideMode === 'outline' &&
      olRef && video.videoWidth && !counting && !$('screen-review').classList.contains('active');
    if (!active || liveBusy) { setTimeout(liveLoop, 400); return; }
    liveBusy = true;
    detectPose(video).then((det) => {
      liveDet = det || false;
      const v = det ? matchScore(det) : null;
      liveScore = v == null ? null : (liveScore == null ? v : liveScore * 0.5 + v * 0.5);
      liveHint = det ? computeHint(det) : '';
      checkAutoShot();
    }).catch(() => {}).finally(() => {
      liveBusy = false; drawOutline(); renderMatch(); setTimeout(liveLoop, 80);
    });
  }
  function applyGuideMode() {
    const outline = S.guideMode === 'outline';
    $('btn-guide-mode').textContent = outline ? '윤곽' : '사진';
    $('ghost-op').classList.toggle('hidden', outline); $('ghost-op-label').classList.toggle('hidden', outline);
    ghost.style.opacity = outline ? '0' : String(S.ghostOp / 100);
    drawOutline(); renderMatch();
  }
  $('btn-guide-mode').addEventListener('click', () => {
    S.guideMode = S.guideMode === 'outline' ? 'photo' : 'outline'; saveSettings(); applyGuideMode();
    toast(S.guideMode === 'outline' ? '윤곽선 가이드' : '사진 겹쳐보기', 1200);
  });
  window.addEventListener('resize', () => setTimeout(drawOutline, 80));

  document.querySelectorAll('#pose-seg button').forEach((b) =>
    b.addEventListener('click', () => { S.pose = b.dataset.pose; saveSettings(); renderPose(); }));
  $('btn-set').addEventListener('click', () => { S.setMode = !S.setMode; saveSettings(); renderPose(); });

  // ---------- 가이드선 ----------
  let editingGuides = false;
  function curGuides() {
    if (!S.guides[S.pose]) S.guides = migrateGuides(S.guides);
    return S.guides[S.pose];
  }
  function renderGuides() {
    guidesEl.classList.toggle('hidden', !S.showGuides && !editingGuides);
    guidesEl.querySelectorAll('.guide').forEach((g) => {
      const v = curGuides()[g.dataset.key];
      if (g.classList.contains('h')) g.style.top = (v * 100) + '%';
      else g.style.left = (v * 100) + '%';
    });
  }
  function setGuideEdit(on) {
    editingGuides = on;
    $('guide-edit-hint').textContent = `${POSE_KO[S.pose]} 가이드선: 선을 끌어서 맞추고 완료. 다른 포즈는 위 탭으로 바꿔서 따로 맞춰요`;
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
    curGuides()[dragKey] = Math.min(0.97, Math.max(0.03, v));
    renderGuides();
  });
  const endDrag = () => { if (dragKey) { dragKey = null; saveSettings(); } };
  guidesEl.addEventListener('pointerup', endDrag);
  guidesEl.addEventListener('pointercancel', endDrag);
  $('btn-guide-done').addEventListener('click', () => { setGuideEdit(false); saveSettings(); toast(`${POSE_KO[S.pose]} 가이드선 위치를 저장했어요`); });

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
    if (freq && !S.beep) return; // 타이머 소리는 설정에서 켤 때만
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
      brightness: lumaOf(c), guides: Object.assign({}, curGuides()),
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
      thumb: thumbOf(shot.canvas)
    };
    const saveP = blobToBin(original).then((bin) => dbPut(Object.assign(stored, bin))).then(() => { alignInBackground(stored.id); });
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

  function maybeStamp(c, r) { return r.noStamp ? c : drawStamp(c, r); }

  // ---------- 자세 인식(MediaPipe Pose, 폰 안에서 실행) ----------
  let poseP = null, poseChain = Promise.resolve();
  function busy(on, text, sub, cancellable) {
    $('busy').classList.toggle('hidden', !on);
    if (text) $('busy-text').textContent = text;
    $('busy-sub').textContent = sub || ''; $('busy-sub').classList.toggle('hidden', !sub);
    $('busy-cancel').classList.toggle('hidden', !cancellable);
  }
  $('busy-cancel').addEventListener('click', () => busy(false));
  function getPose() {
    if (poseP) return poseP;
    poseP = new Promise((res, rej) => {
      const sc = document.createElement('script');
      sc.src = 'vendor/mediapipe-pose/pose.js';
      sc.onload = async () => {
        try {
          const p = new Pose({ locateFile: (f) => 'vendor/mediapipe-pose/' + f });
          p.setOptions({ modelComplexity: 1, staticImageMode: true, smoothLandmarks: false, enableSegmentation: true, minDetectionConfidence: 0.3 });
          await p.initialize();
          res(p);
        } catch (e) { poseP = null; rej(e); }
      };
      sc.onerror = () => { poseP = null; rej(new Error('pose load')); };
      document.head.appendChild(sc);
    });
    return poseP;
  }
  // 한 번에 하나씩 인식
  function detectPose(src, maskW) {
    const job = poseChain.then(async () => {
      const p = await getPose();
      return new Promise((res) => {
        p.onResults((r) => {
          if (!r.poseLandmarks) return res(null);
          res({ L: r.poseLandmarks, lm: compactLm(r.poseLandmarks), mask: grabMask(r.segmentationMask, maskW) });
        });
        p.send({ image: src }).catch(() => res(null));
      });
    });
    poseChain = job.catch(() => {});
    return job;
  }
  function compactLm(L) { return L.map((l) => [+l.x.toFixed(4), +l.y.toFixed(4), +(l.visibility || 0).toFixed(2)]); }
  // 몸 실루엣을 작은 흑백 배열로 저장(윤곽 맞추기용)
  const MW = 96;
  function grabMask(m, wantW) {
    try {
      if (!m) return null;
      const mw = wantW || MW, mh = Math.max(1, Math.round(MW * (m.height || 1) / (m.width || 1)));
      const c = document.createElement('canvas'); c.width = mw; c.height = mh;
      const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(m, 0, 0, mw, mh);
      const d = x.getImageData(0, 0, mw, mh).data, out = new Uint8Array(mw * mh);
      for (let i = 0; i < out.length; i++) out[i] = d[i * 4] > 127 ? 1 : 0;
      let n = 0; for (let i = 0; i < out.length; i++) n += out[i];
      if (n === 0) for (let i = 0; i < out.length; i++) out[i] = d[i * 4 + 3] > 127 ? 1 : 0;
      return { w: mw, h: mh, data: out };
    } catch (e) { return null; }
  }
  // 랜드마크 → 저장용 3점(양쪽 어깨, 골반 가운데) + 포즈 추정
  function pointsFromLandmarks(det, w, h) {
    if (!det) return null;
    const L = det.L || det;
    if (!L || !L[11]) return null;
    const ls = [L[11].x, L[11].y], rs = [L[12].x, L[12].y];
    const hip = [(L[23].x + L[24].x) / 2, (L[23].y + L[24].y) / 2];
    const sw = Math.hypot((ls[0] - rs[0]) * w, (ls[1] - rs[1]) * h);
    const sm = [(ls[0] + rs[0]) / 2, (ls[1] + rs[1]) / 2];
    const torso = Math.hypot((sm[0] - hip[0]) * w, (sm[1] - hip[1]) * h);
    let pose = sw / Math.max(1, torso) < 0.55 ? 'side' : 'front';
    // 거울 셀카: 정면이면 몸의 왼쪽 어깨(11)가 사진 오른쪽, 후면이면 사진 왼쪽에 찍힌다
    if (pose === 'front') {
      const leftOnRight = L[11].x > L[12].x;
      const faceVis = L[0].visibility || 0;
      if (!leftOnRight || faceVis < 0.15) pose = 'back';
    }
    // 측면은 안 보이는 쪽 어깨, 골반이 추측값이라 보이는 쪽만 쓴다
    const vis = (i) => L[i].visibility || 0;
    const leftNear = vis(11) + vis(23) >= vis(12) + vis(24);
    const near = { sh: leftNear ? [L[11].x, L[11].y] : [L[12].x, L[12].y], hip: leftNear ? [L[23].x, L[23].y] : [L[24].x, L[24].y] };
    return { points: { ls, rs, hip }, pose, side: { ls: near.sh, rs: rs, hip: near.hip }, lm: det.lm || null, mask: det.mask || null };
  }
  // 포즈에 맞는 점 고르기(측면이면 보이는 쪽)
  function pickPoints(r, pose) { return pose === 'side' && r.side ? r.side : r.points; }
  function defaultPoints() { return { ls: [0.6, 0.35], rs: [0.4, 0.35], hip: [0.5, 0.62] }; }

  // ---------- 정렬 ----------
  // 모든 사진을 같은 틀(1080x1440)에 맞춘다: 어깨 가운데는 27% 높이, 골반 가운데는 61% 높이, 몸 중심은 가운데
  const AW = 1080, AH = 1440, SY = 0.27, HY = 0.61, MAX_ROT = 8 * Math.PI / 180;
  function alignParams(pts, w, h, pose) {
    const ls = [pts.ls[0] * w, pts.ls[1] * h], rs = [pts.rs[0] * w, pts.rs[1] * h], hp = [pts.hip[0] * w, pts.hip[1] * h];
    const sm = pose === 'side' ? ls : [(ls[0] + rs[0]) / 2, (ls[1] + rs[1]) / 2];
    const torso = Math.max(10, Math.hypot(sm[0] - hp[0], sm[1] - hp[1]));
    const s = (HY - SY) * AH / torso;
    let ang = 0;
    if (pose !== 'side') {
      let a = Math.atan2(ls[1] - rs[1], ls[0] - rs[0]);
      while (a > Math.PI / 2) a -= Math.PI;
      while (a < -Math.PI / 2) a += Math.PI;
      ang = Math.max(-MAX_ROT, Math.min(MAX_ROT, a));
    }
    const C = [(sm[0] + hp[0]) / 2, (sm[1] + hp[1]) / 2];
    return { s, ang, C };
  }
  // 정면 기본 틀: 귀, 어깨, 골반, 무릎 8곳의 표준 위치(1080x1440 기준, 거울 셀카 방향)
  const TPL_IDX = [7, 8, 11, 12, 23, 24, 25, 26];
  const TPL = [[597, 175], [483, 175], [715.5, 389], [364.5, 389], [630.5, 878], [449.5, 878], [629, 1200], [451, 1200]];
  const TPL_W = [0.4, 0.4, 1, 1, 1, 1, 0.6, 0.6];
  // 정면은 8곳을 한꺼번에 가장 잘 맞추는 방식(가중 최소제곱), 나머지는 어깨, 골반 3점 방식
  function lsMatrix(rec, w, h) {
    const L = rec.lm; if (!L) return null;
    const flip = L[11][0] < L[12][0]; // 거울이 아닌 사진이면 좌우가 반대
    const swap = { 0: 1, 1: 0, 2: 3, 3: 2, 4: 5, 5: 4, 6: 7, 7: 6 };
    const src = [], dst = [], wt = [];
    TPL_IDX.forEach((li, k) => {
      const l = L[li]; if (!l) return;
      const t = TPL[flip ? swap[k] : k];
      src.push([l[0] * w, l[1] * h]); dst.push(t);
      wt.push(TPL_W[k] * Math.max(0.05, l[2]) ** 2);
    });
    if (src.length < 4) return null;
    const W_ = wt.reduce((a, b) => a + b, 0);
    const ms = [0, 0], md = [0, 0];
    src.forEach((p, i) => { ms[0] += wt[i] * p[0] / W_; ms[1] += wt[i] * p[1] / W_; md[0] += wt[i] * dst[i][0] / W_; md[1] += wt[i] * dst[i][1] / W_; });
    let A = 0, B = 0, V = 0;
    src.forEach((p, i) => {
      const sx = p[0] - ms[0], sy = p[1] - ms[1], dx = dst[i][0] - md[0], dy = dst[i][1] - md[1];
      A += wt[i] * (sx * dx + sy * dy); B += wt[i] * (sx * dy - sy * dx); V += wt[i] * (sx * sx + sy * sy);
    });
    if (V <= 0) return null;
    const sc = A / V, ss = B / V;
    if (Math.abs(Math.atan2(ss, sc)) > 15 * Math.PI / 180) return null; // 이상하면 3점 방식으로
    // out = md + [[sc,-ss],[ss,sc]](p - ms)
    return { a: sc, b: ss, c: -ss, d: sc, e: md[0] - sc * ms[0] + ss * ms[1], f: md[1] - ss * ms[0] - sc * ms[1] };
  }
  function pointMatrix(rec, w, h) {
    const { s, ang, C } = alignParams(rec.points, w, h, rec.pose);
    const co = Math.cos(-ang) * s, si = Math.sin(-ang) * s;
    const Tx = AW / 2, Ty = (SY + HY) / 2 * AH;
    // out = T + [[co,-si],[si,co]](p - C)
    return { a: co, b: si, c: -si, d: co, e: Tx - co * C[0] + si * C[1], f: Ty - si * C[0] - co * C[1] };
  }
  function baseMatrix(rec, w, h) {
    if ((rec.pose === 'front' || rec.pose === 'back') && !rec.manual && rec.lm) { const m = lsMatrix(rec, w, h); if (m) return m; }
    return pointMatrix(rec, w, h);
  }
  // 미세 조정(이동 dx, dy는 틀 대비 비율, ds는 배율)을 틀 중심 기준으로 덧붙이기
  // 미세 조정: 틀 중심 기준으로 회전(dr, 라디안), 크기(ds), 이동(dx, dy)
  function withAdjust(m, adj) {
    if (!adj) return m;
    const Tx = AW / 2, Ty = (SY + HY) / 2 * AH, k = adj.ds || 1, r = adj.dr || 0;
    const co = k * Math.cos(r), si = k * Math.sin(r);
    // out' = T + d + [[co,-si],[si,co]](out - T)
    const a = co * m.a - si * m.b, b = si * m.a + co * m.b;
    const c = co * m.c - si * m.d, d = si * m.c + co * m.d;
    const e0 = m.e - Tx, f0 = m.f - Ty;
    const e = Tx + adj.dx * AW + co * e0 - si * f0, f = Ty + adj.dy * AH + si * e0 + co * f0;
    return { a, b, c, d, e, f };
  }
  function fullMatrix(rec, w, h, adjOverride) {
    return withAdjust(baseMatrix(rec, w, h), adjOverride !== undefined ? adjOverride : (rec.adjust || rec.autoAdj));
  }
  function drawAligned(ctx, img, w, h, rec, ox, oy, scale, adjOverride) {
    // ox, oy, scale: 출력 위치와 배율(미리보기용). 기본 1080x1440 전체.
    const m = fullMatrix(rec, w, h, adjOverride);
    ctx.save();
    ctx.fillStyle = '#111111'; ctx.fillRect(ox, oy, AW * scale, AH * scale);
    ctx.beginPath(); ctx.rect(ox, oy, AW * scale, AH * scale); ctx.clip();
    ctx.translate(ox, oy); ctx.scale(scale, scale);
    ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    ctx.restore();
  }

  // ---------- 윤곽으로 자동 미세 조정 ----------
  // 기준 사진의 몸 실루엣과 가장 많이 겹치도록 이동, 크기를 찾는다
  const GW = 108, GH = 144, BAND0 = Math.round(0.12 * GH), BAND1 = Math.round(0.8 * GH);
  function maskData(rec) {
    const m = rec.mask; if (!m || !m.data) return null;
    return { w: m.w, h: m.h, data: m.data instanceof Uint8Array ? m.data : new Uint8Array(m.data) };
  }
  // 찍을 때마다 달라지는 부위(머리와 폰, 폰을 든 팔)는 맞추기 계산에서 뺀다. 원본 픽셀 좌표 기준.
  function exclZones(rec, w, h) {
    const L = rec.lm; if (!L) return null;
    const P = (i) => [L[i][0] * w, L[i][1] * h];
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const torso = Math.hypot(...[0, 1].map((k) => mid(P(11), P(12))[k] - mid(P(23), P(24))[k]));
    const zones = [];
    // 머리(마스크, 폰 포함): 코를 중심으로 머리 폭보다 조금 크게
    const ear = Math.hypot(P(7)[0] - P(8)[0], P(7)[1] - P(8)[1]);
    zones.push({ a: P(0), b: P(0), r: Math.max(0.32 * torso, 1.0 * ear) });
    // 손목이 골반보다 위에 있는 팔 = 폰을 든 팔
    const hipY = mid(P(23), P(24))[1];
    [[11, 13, 15, 19], [12, 14, 16, 20]].forEach(([sh, el, wr, fi]) => {
      if (L[wr][1] * h > hipY - 0.05 * torso) return;
      const r = 0.14 * torso, f = P(fi), wv = P(wr);
      const tip = [f[0] + (f[0] - wv[0]) * 1.5, f[1] + (f[1] - wv[1]) * 1.5]; // 손 너머 폰까지
      zones.push({ a: P(el), b: P(wr), r }, { a: P(wr), b: tip, r: r * 1.3 }, { a: mid(P(sh), P(el)), b: P(el), r });
      // 후면에서 폰을 어깨 너머로 들면 그쪽 어깨, 날개뼈 위쪽 모양이 매번 달라진다
      if (rec.pose === 'back') zones.push({ a: P(sh), b: mid(P(sh), P(el)), r: 0.24 * torso });
    });
    return zones;
  }
  function inZones(z, x, y) {
    for (let i = 0; i < z.length; i++) {
      const q = z[i], ax = q.a[0], ay = q.a[1], bx = q.b[0] - ax, by = q.b[1] - ay;
      const L2 = bx * bx + by * by;
      let t = L2 ? ((x - ax) * bx + (y - ay) * by) / L2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = x - ax - t * bx, dy = y - ay - t * by;
      if (dx * dx + dy * dy < q.r * q.r) return true;
    }
    return false;
  }
  const zoneCache = new Map();
  function zonesOf(rec, w, h) {
    const k = rec.id + ':' + w + 'x' + h;
    if (!zoneCache.has(k)) { zoneCache.set(k, exclZones(rec, w, h)); if (zoneCache.size > 30) zoneCache.delete(zoneCache.keys().next().value); }
    return zoneCache.get(k);
  }
  function warpMask(rec, w, h, adj) {
    const md = maskData(rec); if (!md) return null;
    const m = fullMatrix(rec, w, h, adj);
    const det = m.a * m.d - m.b * m.c; if (!det) return null;
    // 역변환: p = M^-1 (o - t)
    const ia = m.d / det, ib = -m.b / det, ic = -m.c / det, id = m.a / det;
    const out = new Uint8Array(GW * GH), sx = AW / GW, sy = AH / GH, kx = md.w / w, ky = md.h / h;
    const z = zonesOf(rec, w, h);
    for (let y = BAND0; y < BAND1; y++) {
      const oy = (y + 0.5) * sy - m.f;
      for (let x = 0; x < GW; x++) {
        const ox = (x + 0.5) * sx - m.e;
        const qx = ia * ox + ic * oy, qy = ib * ox + id * oy;
        if (z && inZones(z, qx, qy)) { out[y * GW + x] = 2; continue; } // 2 = 계산에서 제외
        const ix = (qx * kx) | 0, iy = (qy * ky) | 0;
        if (ix >= 0 && iy >= 0 && ix < md.w && iy < md.h) out[y * GW + x] = md.data[iy * md.w + ix];
      }
    }
    return out;
  }
  function iou(a, b) {
    let i = 0, u = 0;
    for (let k = BAND0 * GW; k < BAND1 * GW; k++) { const x = a[k], y = b[k]; if (x === 2 || y === 2) continue; i += x & y; u += x | y; }
    return u ? i / u : 0;
  }
  // refRec(기준)와 rec의 원본 크기(w, h)가 필요
  function autoAdjust(refRec, rw, rh, rec, w, h, startAdj) {
    const A = warpMask(refRec, rw, rh, refRec.adjust); if (!A) return null;
    if (!maskData(rec)) return null;
    let best = { v: -1, dx: 0, dy: 0, ds: 1, dr: 0 };
    const tryAdj = (dx, dy, ds, dr) => { const B = warpMask(rec, w, h, { dx, dy, ds, dr }); if (!B) return; const v = iou(A, B); if (v > best.v) best = { v, dx, dy, ds, dr }; };
    const s0 = Object.assign({ dx: 0, dy: 0, ds: 1, dr: 0 }, startAdj || {});
    tryAdj(s0.dx, s0.dy, s0.ds, s0.dr);
    const start = best.v, deg = Math.PI / 180;
    // 이동, 크기, 기울기(최대 약 ±7도)를 거친 단계에서 고운 단계로 찾기
    [[0.025, 3, 2 * deg, 3], [0.008, 2, 0.7 * deg, 2], [0.003, 2, 0.25 * deg, 2]].forEach(([st, rg, rs, rr]) => {
      const b0 = Object.assign({}, best);
      for (let i = -rg; i <= rg; i++) for (let j = -rg; j <= rg; j++) for (let k = -1; k <= 1; k++) for (let q = -rr; q <= rr; q++) {
        tryAdj(b0.dx + i * st, b0.dy + j * st, b0.ds * (1 + k * st), b0.dr + q * rs);
      }
    });
    if (best.v < 0.5 || best.v - start < 0.005) return null; // 몸을 못 찾았거나 이미 충분히 맞음
    return { dx: best.dx, dy: best.dy, ds: best.ds, dr: best.dr };
  }
  function alignedCanvas(img, w, h, rec) {
    const c = document.createElement('canvas'); c.width = AW; c.height = AH;
    drawAligned(c.getContext('2d'), img, w, h, rec, 0, 0, 1);
    return c;
  }
  function alignedThumb(img, w, h, rec) {
    const c = document.createElement('canvas'); c.width = 240; c.height = 320;
    drawAligned(c.getContext('2d'), img, w, h, rec, 0, 0, 240 / AW);
    return c.toDataURL('image/jpeg', 0.75);
  }
  // 저장된 원본을 이미지로 (최근 것 몇 장은 기억)
  const imgCache = new Map();
  async function loadImg(rec) {
    if (imgCache.has(rec.id)) return imgCache.get(rec.id);
    const b = origBlob(rec);
    if (!b || rec.broken) throw new Error('원본 없음');
    const url = URL.createObjectURL(b);
    const im = new Image(); im.src = url;
    try { await im.decode(); } catch (e) { URL.revokeObjectURL(url); throw e; }
    const v = { img: im, w: im.naturalWidth, h: im.naturalHeight };
    imgCache.set(rec.id, v);
    if (imgCache.size > 8) { const k = imgCache.keys().next().value; URL.revokeObjectURL(imgCache.get(k).img.src); imgCache.delete(k); }
    return v;
  }
  function recWithDate(r) { return Object.assign({}, r, { takenAt: new Date(r.takenAt) }); }

  // ---------- 사진 가져오기 ----------
  function readDataURL(file) {
    return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(file); });
  }
  function parseExif(dataURL) {
    const out = { date: null, meta: null };
    try {
      if (!/^data:image\/jpe?g/.test(dataURL)) return out;
      const ex = piexif.load(dataURL);
      const dt = (ex.Exif && ex.Exif[piexif.ExifIFD.DateTimeOriginal]) || (ex['0th'] && ex['0th'][piexif.ImageIFD.DateTime]);
      if (dt) {
        const m = String(dt).match(/(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):?(\d{2})?/);
        if (m) out.date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
      }
      const uc = ex.Exif && ex.Exif[piexif.ExifIFD.UserComment];
      if (uc) { const j = String(uc).indexOf('{'); if (j >= 0) out.meta = JSON.parse(String(uc).slice(j)); }
    } catch (e) {}
    return out;
  }
  // 고른 사진을 긴 변 2048px로 줄여서 저장(용량 절약)
  async function fileToStored(file) {
    const dataURL = await readDataURL(file);
    const ex = parseExif(dataURL);
    const im = new Image(); im.src = URL.createObjectURL(file);
    await im.decode();
    const k = Math.min(1, 2048 / Math.max(im.naturalWidth, im.naturalHeight));
    const w = Math.round(im.naturalWidth * k), h = Math.round(im.naturalHeight * k);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(im, 0, 0, w, h);
    URL.revokeObjectURL(im.src);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    const date = ex.date || (file.lastModified ? new Date(file.lastModified) : new Date());
    return { canvas: c, blob, w, h, date, meta: ex.meta };
  }

  // ---------- 정렬 확인, 수정 화면 ----------
  let queue = [], qi = 0, editRec = null, editImg = null, editIsNew = true, editFrom = 'screen-home';
  const TAG_FROM_CODE = { fasted: '공복', post_workout: '운동 후', after_meal: '식후' };
  // 고른 사진을 전부 먼저 처리(줄이기 + 자세 인식)하고, 정리 화면은 기다림 없이 넘긴다
  let qItems = [], qURL = null;
  async function startImport(files) {
    if (!files.length) { busy(false); return; }
    qItems = []; qi = 0;
    const n = files.length;
    busy(true, '자세 인식 준비 중');
    await getPose().catch(() => null);
    for (let i = 0; i < n; i++) {
      busy(true, `사진 처리 중 ${i + 1}/${n}`);
      try {
        const q = await fileToStored(files[i]);
        const L = await detectPose(q.canvas).catch(() => null);
        q.auto = pointsFromLandmarks(L, q.w, q.h);
        q.canvas.width = q.canvas.height = 0; q.canvas = null; // 메모리 비우기
        qItems.push(q);
      } catch (e) {}
    }
    busy(false);
    if (!qItems.length) { toast('사진을 열 수 없어요'); return; }
    if (qItems.length < n) toast(`${n - qItems.length}장은 열 수 없어서 뺐어요`, 2200);
    editFrom = 'screen-home';
    openQueueItem();
  }
  async function openQueueItem() {
    if (qi >= qItems.length) {
      qItems = []; show('screen-home');
      for (const p of POSES) await chooseBestRef(p, true).catch(() => {});
      renderHome(); return;
    }
    const q = qItems[qi];
    if (qURL) URL.revokeObjectURL(qURL);
    qURL = URL.createObjectURL(q.blob);
    const im = new Image(); im.src = qURL;
    try { await im.decode(); } catch (e) { qi += 1; return openQueueItem(); }
    editIsNew = true;
    const m = q.meta || {};
    const pose = m.pose || (q.auto ? q.auto.pose : 'front');
    editRec = {
      id: 'p_' + q.date.getTime() + '_' + Math.random().toString(36).slice(2, 6),
      takenAt: q.date, pose, tag: TAG_FROM_CODE[m.tag] || null,
      weight: m.weight || null, original: q.blob, auto: q.auto,
      lm: q.auto ? q.auto.lm : null, mask: q.auto ? q.auto.mask : null, manual: false,
      points: q.auto ? JSON.parse(JSON.stringify(pickPoints(q.auto, pose))) : defaultPoints()
    };
    editImg = { img: im, w: q.w, h: q.h };
    $('edit-title').textContent = qItems.length > 1 ? `사진 정리 ${qi + 1}/${qItems.length}` : '사진 정리';
    $('btn-edit-skip').textContent = qItems.length > 1 ? '건너뛰기' : '취소';
    await showEdit(false);
    const st = $('edit-status');
    st.textContent = q.auto ? '자동으로 맞췄어요' : '몸을 못 찾았어요. 점을 직접 옮겨 주세요';
    st.classList.remove('hidden'); setTimeout(() => st.classList.add('hidden'), 2200);
  }
  async function openEditExisting(rec) {
    editIsNew = false; editFrom = 'screen-view';
    editRec = recWithDate(rec);
    editImg = await loadImg(rec);
    $('edit-title').textContent = '위치 수정';
    $('btn-edit-skip').textContent = '취소';
    await showEdit(!editRec.points);
  }
  async function showEdit(runDetect) {
    $('edit-img').src = editImg.img.toDataURL ? editImg.img.toDataURL('image/jpeg', 0.8) : editImg.img.src;
    show('screen-edit');
    layoutEdit();
    fillEditFields();
    if (runDetect) {
      const st = $('edit-status'); st.textContent = '자세 인식 중'; st.classList.remove('hidden');
      const L = await detectPose(editImg.img).catch(() => null);
      const r = pointsFromLandmarks(L, editImg.w, editImg.h);
      if (r) {
        editRec.auto = r; editRec.lm = r.lm; editRec.mask = r.mask;
        editRec.pose = editIsNew ? r.pose : editRec.pose;
        editRec.points = pickPoints(r, editRec.pose);
        st.textContent = '자동으로 맞췄어요';
      } else {
        editRec.points = editRec.points || defaultPoints();
        st.textContent = '몸을 못 찾았어요. 점을 직접 옮겨 주세요';
      }
      setTimeout(() => st.classList.add('hidden'), 2500);
      fillEditFields();
    }
    if (!editRec.points) editRec.points = defaultPoints();
    renderHandles(); renderEditPreview();
    $('edit-fb').classList.add('hidden'); updateEditFeedback();
  }
  function layoutEdit() {
    const st = $('edit-stage'), box = $('edit-box');
    const W = st.clientWidth, H = st.clientHeight, ar = editImg.w / editImg.h;
    let w = W, h = W / ar; if (h > H) { h = H; w = H * ar; }
    box.style.width = Math.round(w) + 'px'; box.style.height = Math.round(h) + 'px';
  }
  window.addEventListener('resize', () => { if ($('screen-edit').classList.contains('active')) { layoutEdit(); renderHandles(); } });
  function fillEditFields() {
    document.querySelectorAll('#edit-pose button').forEach((b) => b.classList.toggle('on', b.dataset.pose === editRec.pose));
    document.querySelectorAll('#edit-tags button').forEach((b) => b.classList.toggle('on', b.dataset.tag === editRec.tag));
    $('edit-weight').value = editRec.weight || '';
    $('edit-stamp').checked = !editRec.noStamp;
    const d = editRec.takenAt;
    $('edit-date').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function renderHandles() {
    const p = editRec.points; if (!p) return;
    const side = editRec.pose === 'side';
    document.querySelectorAll('#edit-box .handle').forEach((hd) => {
      const v = p[hd.dataset.k]; hd.style.left = (v[0] * 100) + '%'; hd.style.top = (v[1] * 100) + '%';
      hd.classList.toggle('hidden', side && hd.dataset.k === 'rs');
    });
    const box = $('edit-box'), W = box.clientWidth, H = box.clientHeight;
    const sm = side ? [p.ls[0] * W, p.ls[1] * H] : [(p.ls[0] + p.rs[0]) / 2 * W, (p.ls[1] + p.rs[1]) / 2 * H];
    $('edit-lines').innerHTML =
      (side ? '' : `<line x1="${p.ls[0] * W}" y1="${p.ls[1] * H}" x2="${p.rs[0] * W}" y2="${p.rs[1] * H}" stroke="#FF7A1A" stroke-width="2"/>`) +
      `<line x1="${sm[0]}" y1="${sm[1]}" x2="${p.hip[0] * W}" y2="${p.hip[1] * H}" stroke="#7FD8FF" stroke-width="2" stroke-dasharray="5 4"/>`;
    $('edit-hint').textContent = side
      ? '측면은 보이는 쪽 어깨 끝과 골반(허리띠 높이)에 점을 맞춰 주세요'
      : '점이 어긋나면 끌어서 양쪽 어깨 끝, 골반 가운데(허리띠 높이)에 맞춰 주세요';
  }
  // 정리 화면: 기준 사진과 비교한 피드백과, 기준에 맞춘 미리보기
  let fbSeq = 0;
  async function updateEditFeedback() {
    const seq = ++fbSeq, el = $('edit-fb');
    try {
      const ref = await getRef(editRec.pose);
      if (seq !== fbSeq) return;
      if (!ref || ref.rec.id === editRec.id) {
        editRec.previewAdj = null;
        el.textContent = ref ? `${POSE_KO[editRec.pose]} 기준 사진이에요` : `${POSE_KO[editRec.pose]} 첫 사진이라 기준 사진이 돼요`;
        el.classList.remove('hidden'); renderEditPreview(); return;
      }
      const r = Object.assign({}, editRec);
      if (!r.mask || !r.lm) { el.classList.add('hidden'); return; }
      const adj = fitTo(ref.r, ref.im, r, editImg);
      if (seq !== fbSeq) return;
      editRec.previewAdj = adj || null;
      const t = fbText(makeFeedback(ref, r, editImg, editRec.adjust || adj), editRec.pose);
      el.textContent = t; el.classList.toggle('hidden', !t);
      renderEditPreview();
    } catch (e) { el.classList.add('hidden'); }
  }
  let previewRAF = 0;
  function renderEditPreview() {
    cancelAnimationFrame(previewRAF);
    previewRAF = requestAnimationFrame(() => {
      const c = $('edit-preview'), x = c.getContext('2d');
      drawAligned(x, editImg.img, editImg.w, editImg.h, editRec, 0, 0, c.width / AW, editRec.adjust || editRec.previewAdj || null);
      x.strokeStyle = 'rgba(127,216,255,.9)'; x.lineWidth = 1; x.setLineDash([4, 3]);
      [SY, HY].forEach((y) => { x.beginPath(); x.moveTo(0, y * c.height); x.lineTo(c.width, y * c.height); x.stroke(); });
      x.setLineDash([]);
    });
  }
  let dragH = null;
  $('edit-box').addEventListener('pointerdown', (e) => {
    const hd = e.target.closest('.handle'); if (!hd) return;
    dragH = hd.dataset.k; hd.setPointerCapture(e.pointerId); e.preventDefault();
  });
  $('edit-box').addEventListener('pointermove', (e) => {
    if (!dragH) return;
    const r = $('edit-box').getBoundingClientRect();
    editRec.manual = true;
    editRec.points[dragH] = [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
    renderHandles(); renderEditPreview();
  });
  const endH = () => { if (dragH) { dragH = null; updateEditFeedback(); } };
  $('edit-box').addEventListener('pointerup', endH);
  $('edit-box').addEventListener('pointercancel', endH);
  document.querySelectorAll('#edit-pose button').forEach((b) => b.addEventListener('click', () => {
    const was = editRec.pose; editRec.pose = b.dataset.pose;
    if ((was === 'side') !== (editRec.pose === 'side')) {
      if (editRec.auto) editRec.points = JSON.parse(JSON.stringify(pickPoints(editRec.auto, editRec.pose)));
      else if (editRec.pose !== 'side') editRec.points.rs = [Math.max(0, editRec.points.ls[0] - 0.15), editRec.points.ls[1]];
    }
    fillEditFields(); renderHandles(); renderEditPreview(); updateEditFeedback();
  }));
  document.querySelectorAll('#edit-tags button').forEach((b) => b.addEventListener('click', () => {
    editRec.tag = editRec.tag === b.dataset.tag ? null : b.dataset.tag; fillEditFields();
  }));
  $('edit-stamp').addEventListener('change', () => { editRec.noStamp = !$('edit-stamp').checked; });
  $('edit-weight').addEventListener('input', () => {
    const v = parseFloat($('edit-weight').value); editRec.weight = isFinite(v) && v > 0 ? Math.round(v * 10) / 10 : null;
  });
  $('edit-date').addEventListener('change', () => {
    const v = $('edit-date').value; if (!v) return;
    const [d, t] = v.split('T'); const [y, mo, da] = d.split('-').map(Number); const [hh, mm] = t.split(':').map(Number);
    editRec.takenAt = new Date(y, mo - 1, da, hh, mm);
  });
  let savingEdit = false;
  $('btn-edit-save').addEventListener('click', async () => {
    if (savingEdit) return;
    savingEdit = true; $('btn-edit-save').disabled = true;
    try {
      const thumb = alignedThumb(editImg.img, editImg.w, editImg.h, editRec);
      const base = editIsNew ? {} : (await dbGet(editRec.id)) || {};
      const stored = Object.assign(base, {
        id: editRec.id, takenAt: editRec.takenAt.toISOString(), pose: editRec.pose, tag: editRec.tag,
        weight: editRec.weight, points: editRec.points, thumb, noStamp: !!editRec.noStamp, ptsV: 2,
        lm: editRec.lm || null, mask: editRec.mask || null, manual: !!editRec.manual
      });
      if (editIsNew) Object.assign(stored, await blobToBin(editRec.original));
      delete stored.original; delete stored.stamped;
      const isRef = S.ghostId[stored.pose] === stored.id;
      if (!editIsNew && isRef) stored.editedAt = Date.now();
      // 포즈가 바뀌었으면 예전 포즈의 기준 표시는 정리
      POSES.forEach((p) => { if (p !== stored.pose && S.ghostId[p] === stored.id) { S.ghostId[p] = null; saveSettings(); } });
      await dbPut(stored);
      // 이 포즈 기준 사진에 맞춰 두기(처음 사진이면 이 사진이 기준이 됨)
      await ensureFitted(stored, editImg, true).catch(() => {});
      if (!editIsNew && isRef) await refitPose(stored.pose, true);
      if (editIsNew) { toast('저장했어요', 1200); qi += 1; openQueueItem(); }
      else { toast('위치를 고쳤어요', 1200); openView(stored.id); }
    } catch (e) {
      toast('저장하지 못했어요. 다시 눌러 주세요.', 2600);
    } finally { savingEdit = false; $('btn-edit-save').disabled = false; }
  });
  $('btn-edit-skip').addEventListener('click', () => {
    if (editIsNew) { qi += 1; openQueueItem(); } else openView(editRec.id);
  });
  $('btn-edit-cancel').addEventListener('click', () => {
    if (editIsNew) { qItems = []; show('screen-home'); renderHome(); } else openView(editRec.id);
  });

  // ---------- 홈 ----------
  let homeFilter = 'all';
  async function renderHome() {
    const list = (await dbList().catch(() => [])).filter((r) => homeFilter === 'all' || r.pose === homeFilter);
    const box = $('home-list'); box.innerHTML = '';
    if (!list.length) {
      const e = document.createElement('div'); e.className = 'empty';
      e.textContent = '아직 사진이 없어요.\n찍기 또는 사진 추가로 시작해 보세요.\n예전에 찍은 눈바디 사진도 추가하면 같은 위치로 맞춰져요.';
      e.style.whiteSpace = 'pre-line';
      box.appendChild(e); return;
    }
    // 월별로 묶어서 3열 격자
    const byMonth = new Map();
    list.forEach((r) => {
      const d = new Date(r.takenAt), k = `${d.getFullYear()}년 ${d.getMonth() + 1}월`;
      if (!byMonth.has(k)) byMonth.set(k, []); byMonth.get(k).push(r);
    });
    byMonth.forEach((items, k) => {
      const h = document.createElement('h3'); h.className = 'rec-month'; h.textContent = k; box.appendChild(h);
      const grid = document.createElement('div'); grid.className = 'rec-grid month';
      items.forEach((r) => {
        const isRef = S.ghostId[r.pose] === r.id;
        const b = document.createElement('button'); b.className = 'rec-item' + (r.points ? '' : ' unaligned') + (isRef ? ' is-ref' : '');
        b.style.backgroundImage = `url(${r.thumb})`;
        const d = new Date(r.takenAt);
        b.setAttribute('aria-label', `${fmtShort(d)} ${fmtTime(d)} ${POSE_KO[r.pose]}${isRef ? ' 기준 사진' : ''}`);
        const i = document.createElement('i'); i.textContent = `${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${POSE_KO[r.pose]}`; b.appendChild(i);
        b.addEventListener('click', () => openView(r.id));
        grid.appendChild(b);
      });
      box.appendChild(grid);
    });
  }
  document.querySelectorAll('#home-seg button').forEach((b) => b.addEventListener('click', () => {
    homeFilter = b.dataset.pose;
    document.querySelectorAll('#home-seg button').forEach((x) => x.classList.toggle('on', x === b));
    renderHome();
  }));
  // 사진을 고르고 체크를 누른 뒤, 아이폰이 사진을 넘겨줄 때까지 로딩 표시
  ['lb-camera', 'lb-library'].forEach((id) => $(id).addEventListener('click', () => {
    setTimeout(() => busy(true, '사진 받는 중', '아이폰이 사진을 준비하고 있어요. 사진이 많거나 iCloud에 있으면 조금 걸려요.', true), 400);
  }));
  ['in-camera', 'in-library'].forEach((id) => {
    $(id).addEventListener('change', (e) => {
      const files = [...e.target.files]; e.target.value = '';
      startImport(files);
    });
    $(id).addEventListener('cancel', () => busy(false));
  });
  $('btn-records').addEventListener('click', () => { stopCamera(); show('screen-home'); renderHome(); });
  let motionInited = false;
  $('btn-shoot').addEventListener('click', () => {
    if (!motionInited) { motionInited = true; initMotion(); }
    show('screen-camera'); renderPose();
  });
  $('btn-settings-home').addEventListener('click', () => openSheet());

  // ---------- 사진 보기 ----------
  let viewRec = null, viewURL = null, viewStamped = null;
  async function renderStampedAligned(rec) {
    const im = await loadImg(rec);
    await ensureDetected(rec, im);
    const r = await ensureFitted(rec, im);
    return maybeStamp(alignedCanvas(im.img, im.w, im.h, r), r);
  }
  async function openView(id) {
    const rec = await dbGet(id); if (!rec) { show('screen-home'); renderHome(); return; }
    viewRec = rec;
    show('screen-view');
    const d = new Date(rec.takenAt);
    $('view-title').textContent = `${fmtShort(d)} ${POSE_KO[rec.pose]}`;
    const parts = [`${fmtDate(d)} ${fmtTime(d)}`];
    if (rec.tag) parts.push(rec.tag);
    if (rec.weight) parts.push(rec.weight + 'kg');
    $('view-meta').textContent = parts.join(' / ');
    $('view-img').removeAttribute('src'); $('view-img').classList.add('hidden'); viewStamped = null;
    if (!rec.points) busy(true, '자세 인식 중');
    try {
      const c = await renderStampedAligned(rec);
      viewStamped = jpegWithExif(c, Object.assign(recWithDate(rec), { setId: null }), 'aligned', 0.9);
      if (viewURL) URL.revokeObjectURL(viewURL);
      viewURL = URL.createObjectURL(viewStamped); $('view-img').src = viewURL;
      $('view-img').classList.remove('hidden');
      const fresh = await dbGet(rec.id);
      const isRef = S.ghostId[rec.pose] === rec.id;
      const fbt = isRef ? `${POSE_KO[rec.pose]} 기준 사진이에요` : fbText(fresh && fresh.fb, rec.pose);
      if (fbt) $('view-meta').textContent = parts.join(' / ') + '\n' + fbt;
      $('btn-view-ghost').textContent = isRef ? '기준 사진' : '기준으로';
      $('btn-view-ghost').disabled = isRef;
    } catch (e) {
      $('view-meta').textContent = '이 사진의 원본을 읽을 수 없어요. 삭제하고 다시 추가해 주세요.';
    } finally { busy(false); }
  }
  $('btn-view-back').addEventListener('click', () => { show('screen-home'); renderHome(); });
  $('btn-view-edit').addEventListener('click', () => { if (viewRec) openEditExisting(viewRec); });
  $('btn-view-share').addEventListener('click', () => {
    if (!viewRec || !viewStamped) return;
    const files = [new File([viewStamped], fileBase(recWithDate(viewRec)) + '.jpg', { type: 'image/jpeg' })];
    shareFiles(files).then((r) => { if (r === 'failed') toast('사진 앱 저장에 실패했어요'); });
  });
  $('btn-view-ghost').addEventListener('click', async () => {
    if (!viewRec || S.ghostId[viewRec.pose] === viewRec.id) return;
    if (!confirm(`이 사진을 ${POSE_KO[viewRec.pose]} 기준 사진으로 고정할까요? 같은 포즈 사진을 모두 이 사진에 다시 맞추고, 자동 선택은 꺼져요.`)) return;
    S.ghostId[viewRec.pose] = viewRec.id; S.refManual[viewRec.pose] = true; saveSettings();
    await refitPose(viewRec.pose, true);
    toast(`${POSE_KO[viewRec.pose]} 기준 사진으로 정했어요`);
    openView(viewRec.id);
  });
  $('btn-view-del').addEventListener('click', async () => {
    if (!viewRec || !confirm('이 사진을 삭제할까요? 사진 앱에 저장한 사진은 그대로 남아요.')) return;
    await dbDel(viewRec.id);
    const wasRef = S.ghostId[viewRec.pose] === viewRec.id, pose = viewRec.pose;
    POSES.forEach((p) => { if (S.ghostId[p] === viewRec.id) S.ghostId[p] = null; });
    saveSettings(); viewRec = null;
    if (!(await chooseBestRef(pose, true).catch(() => false)) && wasRef) await refitPose(pose, true);
    show('screen-home'); renderHome();
  });

  // ---------- 몸 안쪽 디테일로 한 번 더 맞추기 ----------
  // 윤곽 맞춤 뒤, 가슴선, 배꼽, 허리밴드 같은 안쪽 선(밝기 변화)이 겹치도록 조금 더 다듬는다
  const DG_W = 180, DG_H = 240;
  const DBOX = { x0: Math.round(0.3 * DG_W), x1: Math.round(0.7 * DG_W), y0: Math.round(0.24 * DG_H), y1: Math.round(0.66 * DG_H) };
  const grayCache = new Map();
  function grayOf(rec, im) {
    if (grayCache.has(rec.id)) return grayCache.get(rec.id);
    const k = Math.min(1, 480 / im.w), gw = Math.round(im.w * k), gh = Math.round(im.h * k);
    const c = document.createElement('canvas'); c.width = gw; c.height = gh;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(im.img, 0, 0, gw, gh);
    const d = x.getImageData(0, 0, gw, gh).data, g = new Float32Array(gw * gh);
    for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    const v = { w: gw, h: gh, data: g };
    grayCache.set(rec.id, v); if (grayCache.size > 6) grayCache.delete(grayCache.keys().next().value);
    return v;
  }
  // 정렬된 틀 안의 상자 영역(테두리 1칸 포함)을 흑백으로 뽑고, 밝기 변화량(경계선 세기)으로 바꾼다
  function detailPatch(rec, im, adj) {
    const g = grayOf(rec, im), m = fullMatrix(rec, im.w, im.h, adj);
    const det = m.a * m.d - m.b * m.c; if (!det) return null;
    const ia = m.d / det, ib = -m.b / det, ic = -m.c / det, id = m.a / det;
    const bw = DBOX.x1 - DBOX.x0 + 2, bh = DBOX.y1 - DBOX.y0 + 2, sx = AW / DG_W, sy = AH / DG_H, kx = g.w / im.w, ky = g.h / im.h;
    const raw = new Float32Array(bw * bh), bad = new Uint8Array(bw * bh);
    const z = zonesOf(rec, im.w, im.h), bm = maskData(rec); // 몸 실루엣 밖(배경)은 계산에서 제외
    const mkx = bm ? bm.w / im.w : 0, mky = bm ? bm.h / im.h : 0;
    for (let y = 0; y < bh; y++) {
      const oy = (DBOX.y0 - 1 + y + 0.5) * sy - m.f;
      for (let x = 0; x < bw; x++) {
        const ox = (DBOX.x0 - 1 + x + 0.5) * sx - m.e;
        const qx = ia * ox + ic * oy, qy = ib * ox + id * oy;
        const ix = (qx * kx) | 0, iy = (qy * ky) | 0;
        const inside = ix >= 0 && iy >= 0 && ix < g.w && iy < g.h;
        raw[y * bw + x] = inside ? g.data[iy * g.w + ix] : 0;
        let off = !inside || (z && inZones(z, qx, qy));
        if (!off && bm) { const mx = (qx * mkx) | 0, my = (qy * mky) | 0; off = mx < 0 || my < 0 || mx >= bm.w || my >= bm.h || !bm.data[my * bm.w + mx]; }
        if (off) bad[y * bw + x] = 1;
      }
    }
    const n = (bw - 2) * (bh - 2), out = new Float32Array(n), ok = new Uint8Array(n);
    for (let y = 1; y < bh - 1; y++) for (let x = 1; x < bw - 1; x++) {
      const k = y * bw + x, o = (y - 1) * (bw - 2) + x - 1;
      if (bad[k] || bad[k - 1] || bad[k + 1] || bad[k - bw] || bad[k + bw]) continue;
      const gx = raw[k + 1] - raw[k - 1], gy = raw[k + bw] - raw[k - bw];
      out[o] = Math.sqrt(gx * gx + gy * gy); ok[o] = 1;
    }
    return { v: out, ok };
  }
  // 두 사진 모두 계산에 쓸 수 있는 칸만으로 상관계수
  function ncc(a, b) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let i = 0; i < a.v.length; i++) {
      if (!a.ok[i] || !b.ok[i]) continue;
      const x = a.v[i], y = b.v[i]; n++; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y;
    }
    if (n < 200) return -1;
    const cov = sab - sa * sb / n, va = saa - sa * sa / n, vb = sbb - sb * sb / n;
    return cov / Math.sqrt(va * vb + 1e-9);
  }
  function detailAdjust(refRec, refIm, rec, im, start) {
    try {
      const A = detailPatch(refRec, refIm, refRec.adjust); if (!A) return start;
      let best = Object.assign({ dx: 0, dy: 0, ds: 1, dr: 0 }, start || {});
      const sc = (a) => { const B = detailPatch(rec, im, a); return B ? ncc(A, B) : -1; };
      best.v = sc(best);
      const v0 = best.v, deg = Math.PI / 180;
      [[0.006, 3, 0.5 * deg, 2], [0.002, 2, 0.2 * deg, 1]].forEach(([st, rg, rs, rr]) => {
        const b0 = Object.assign({}, best);
        for (let i = -rg; i <= rg; i++) for (let j = -rg; j <= rg; j++) for (let k = -1; k <= 1; k++) for (let q = -rr; q <= rr; q++) {
          const a = { dx: b0.dx + i * st, dy: b0.dy + j * st, ds: b0.ds * (1 + k * st), dr: b0.dr + q * rs };
          const v = sc(a); if (v > best.v) best = Object.assign(a, { v });
        }
      });
      if (best.v - v0 < 0.01) return start; // 나아진 게 거의 없으면 윤곽 맞춤 그대로
      return { dx: best.dx, dy: best.dy, ds: best.ds, dr: best.dr };
    } catch (e) { return start; }
  }
  // 기준 사진에 맞추기: 윤곽 → 디테일 순서
  // 골격으로 맞추기: 두 사진의 양쪽 어깨, 골반 4곳이 겹치도록 이동, 크기, 기울기를 계산(손에 든 물건, 옷에 안 끌림)
  function applyM(m, p) { return [m.a * p[0] + m.c * p[1] + m.e, m.b * p[0] + m.d * p[1] + m.f]; }
  function skeletonAdjust(ref, refIm, r, im, startAdj) {
    if (!ref.lm || !r.lm) return null;
    const ids = [11, 12, 23, 24].filter((i) => ref.lm[i] && r.lm[i]);
    if (ids.length < 4) return null;
    const mA = fullMatrix(ref, refIm.w, refIm.h), s0 = Object.assign({ dx: 0, dy: 0, ds: 1, dr: 0 }, startAdj || {});
    const mB = fullMatrix(r, im.w, im.h, s0);
    const pa = ids.map((i) => applyM(mA, [ref.lm[i][0] * refIm.w, ref.lm[i][1] * refIm.h]));
    const pb = ids.map((i) => applyM(mB, [r.lm[i][0] * im.w, r.lm[i][1] * im.h]));
    const n = ids.length, ma = [0, 0], mb = [0, 0];
    pa.forEach((p) => { ma[0] += p[0] / n; ma[1] += p[1] / n; }); pb.forEach((p) => { mb[0] += p[0] / n; mb[1] += p[1] / n; });
    let A = 0, B = 0, V = 0;
    for (let i = 0; i < n; i++) {
      const sx = pb[i][0] - mb[0], sy = pb[i][1] - mb[1], dx = pa[i][0] - ma[0], dy = pa[i][1] - ma[1];
      A += sx * dx + sy * dy; B += sx * dy - sy * dx; V += sx * sx + sy * sy;
    }
    if (!V) return null;
    const sc = A / V, ss = B / V, k2 = Math.hypot(sc, ss), th = Math.atan2(ss, sc);
    if (Math.abs(th) > 8 * Math.PI / 180 || k2 < 0.85 || k2 > 1.15) return null;
    // S(x) = M2 x + t2,  M2 = [[sc,-ss],[ss,sc]],  t2 = ma - M2 mb
    const t2 = [ma[0] - (sc * mb[0] - ss * mb[1]), ma[1] - (ss * mb[0] + sc * mb[1])];
    const Tx = AW / 2, Ty = (SY + HY) / 2 * AH;
    const p1 = [Tx + s0.dx * AW, Ty + s0.dy * AH]; // T + d1
    const q = [sc * p1[0] - ss * p1[1] + t2[0], ss * p1[0] + sc * p1[1] + t2[1]];
    return { dx: (q[0] - Tx) / AW, dy: (q[1] - Ty) / AH, ds: s0.ds * k2, dr: s0.dr + th };
  }
  // 두 방식(윤곽부터 / 골격부터)으로 맞춰 보고 몸 안쪽 선이 더 잘 겹치는 쪽을 쓴다
  function bestFit(ref, refIm, r, im, startAdj) {
    const cands = [];
    const a = fitTo(ref, refIm, r, im, startAdj); if (a) cands.push(a);
    const sk = skeletonAdjust(ref, refIm, r, im, startAdj);
    if (sk) { const b = detailAdjust(ref, refIm, r, im, sk) || sk; cands.push(b); }
    if (!cands.length) return null;
    const A = detailPatch(ref, refIm, ref.adjust || ref.autoAdj || undefined); if (!A) return cands[0];
    let best = null, bv = -2;
    cands.forEach((c) => { const B = detailPatch(r, im, c); const v = B ? ncc(A, B) : -1; if (v > bv) { bv = v; best = c; } });
    return best;
  }
  function fitTo(ref, refIm, r, im, startAdj) {
    const a1 = autoAdjust(ref, refIm.w, refIm.h, r, im.w, im.h, startAdj);
    return detailAdjust(ref, refIm, r, im, a1 || startAdj || { dx: 0, dy: 0, ds: 1, dr: 0 }) || a1;
  }

  // ---------- 비교 ----------
  let cmpPose = 'front', cmpList = [], cmpMode = 'slide', cmpPos = 0.5, cmpA = null, cmpB = null, cmpBImg = null;
  let fitting = false, fitAdj = null, ovOp = 0.5;
  async function openCompare() {
    const all = await dbList().catch(() => []);
    const counts = {}; all.forEach((r) => { counts[r.pose] = (counts[r.pose] || 0) + 1; });
    if (!(counts[cmpPose] >= 2)) cmpPose = POSES.find((p) => counts[p] >= 2) || cmpPose;
    show('screen-compare');
    await loadCompareList();
  }
  async function loadCompareList() {
    stopTL(); setFitting(false);
    document.querySelectorAll('#cmp-pose button').forEach((b) => b.classList.toggle('on', b.dataset.pose === cmpPose));
    cmpList = (await dbList().catch(() => [])).filter((r) => r.pose === cmpPose).reverse(); // 오래된 순
    const ok = cmpList.length >= 2;
    $('cmp-empty').classList.toggle('hidden', ok); $('cmp-box').classList.toggle('hidden', !ok);
    ['cmp-a', 'cmp-b'].forEach((id) => {
      const sel = $(id); sel.innerHTML = '';
      cmpList.forEach((r) => {
        const d = new Date(r.takenAt), o = document.createElement('option');
        o.value = r.id; o.textContent = `${fmtShort(d)} ${fmtTime(d)}`; sel.appendChild(o);
      });
    });
    tlFrames = null;
    if (!ok) { renderCmpControls(); return; }
    $('cmp-a').value = cmpList[0].id; $('cmp-b').value = cmpList[cmpList.length - 1].id;
    layoutCompare();
    if (cmpMode === 'tl') await startTL(); else await drawCompare();
  }
  function renderCmpControls() {
    const ok = cmpList.length >= 2;
    $('ctrl-overlay').classList.toggle('hidden', !ok || cmpMode !== 'overlay' || fitting);
    $('ctrl-fit').classList.toggle('hidden', !ok || !fitting);
    $('ctrl-tl').classList.toggle('hidden', !ok || cmpMode !== 'tl');
    document.querySelector('.cmp-picks').classList.toggle('hidden', cmpMode === 'tl');
    $('btn-cmp-share').classList.toggle('hidden', cmpMode === 'tl');
  }
  function layoutCompare() {
    const st = $('cmp-stage'), box = $('cmp-box');
    const ar = cmpMode === 'side' ? (2 * AW) / AH : AW / AH;
    const W = st.clientWidth, H = st.clientHeight;
    let w = W, h = W / ar; if (h > H) { h = H; w = H * ar; }
    box.style.width = Math.round(w) + 'px'; box.style.height = Math.round(h) + 'px';
    box.className = 'cmp-box ' + cmpMode + (fitting ? ' fitting' : '');
    applyCmpPos(); renderCmpControls();
  }
  function applyCmpPos() {
    const cb = $('cmp-cb');
    cb.style.opacity = cmpMode === 'overlay' ? String(ovOp) : '1';
    if (cmpMode === 'slide') { cb.style.clipPath = `inset(0 0 0 ${cmpPos * 100}%)`; $('cmp-div').style.left = (cmpPos * 100) + '%'; }
    else cb.style.clipPath = 'none';
  }
  // 예전에 저장된 사진은 윤곽, 신체 지점 정보가 없으니 한 번 인식해서 채워 둔다
  async function ensureDetected(rec, im) {
    if (!rec.points || !rec.lm || !rec.mask) {
      const det = await detectPose(im.img).catch(() => null);
      const p = pointsFromLandmarks(det, im.w, im.h);
      if (p) {
        if (!rec.points) { rec.points = pickPoints(p, rec.pose); rec.ptsV = 2; }
        rec.lm = p.lm; rec.mask = p.mask;
        try { rec.thumb = alignedThumb(im.img, im.w, im.h, recWithDate(rec)); } catch (e) {}
        await dbPut(rec).catch(() => {});
      } else if (!rec.points) rec.points = defaultPoints();
    }
    return recWithDate(rec);
  }
  // ---------- 고정 기준 사진 ----------
  // 포즈마다 기준 사진 하나에 모든 사진을 맞춰 두면, 어떤 두 장을 골라도, 타임랩스에서도 위치가 같다
  async function getRef(pose) {
    let ref = S.ghostId[pose] ? await dbGet(S.ghostId[pose]).catch(() => null) : null;
    if (!ref || ref.broken || ref.pose !== pose) {
      const list = (await dbList().catch(() => [])).filter((r) => r.pose === pose).reverse(); // 오래된 순
      ref = null;
      for (const c of list) { const r = await dbGet(c.id); if (r && !r.broken) { ref = r; break; } }
      S.ghostId[pose] = ref ? ref.id : null; saveSettings();
    }
    if (!ref) return null;
    let im; try { im = await loadImg(ref); } catch (e) { return null; }
    const r = await ensureDetected(ref, im);
    return { rec: ref, r, im, key: ref.id + ':' + (ref.editedAt || 0) };
  }
  function torsoW(rec, w, h) {
    const L = rec.lm; if (!L) return null;
    const sm = [(L[11][0] + L[12][0]) / 2 * w, (L[11][1] + L[12][1]) / 2 * h], hm = [(L[23][0] + L[24][0]) / 2 * w, (L[23][1] + L[24][1]) / 2 * h];
    return { torso: Math.hypot(sm[0] - hm[0], sm[1] - hm[1]) / w, span: Math.hypot((L[11][0] - L[12][0]) * w, (L[11][1] - L[12][1]) * h) / Math.hypot(sm[0] - hm[0], sm[1] - hm[1]) };
  }
  // 찍는 습관 피드백: 기준 사진과 비교한 일치도, 거리, 기울기, 돌아선 정도
  function makeFeedback(ref, rec, im, adj) {
    const fb = {};
    try {
      const A = warpMask(ref.r, ref.im.w, ref.im.h, ref.r.adjust), B = warpMask(rec, im.w, im.h, adj || null);
      if (A && B) fb.iou = iou(A, B);
      const ta = torsoW(ref.r, ref.im.w, ref.im.h), tb = torsoW(rec, im.w, im.h);
      if (ta && tb) { fb.size = tb.torso / ta.torso; fb.span = tb.span / ta.span; }
      const pa = phoneHeight(ref.r.lm, ref.im.w, ref.im.h), pb = phoneHeight(rec.lm, im.w, im.h);
      if (pa != null && pb != null) fb.phone = pb - pa;
      if (adj && adj.dr) fb.tilt = adj.dr * 180 / Math.PI;
    } catch (e) {}
    return fb;
  }
  function fbText(fb, pose) {
    if (!fb) return '';
    const out = [];
    if (fb.iou != null) out.push(`기준과 일치 ${Math.round(fb.iou * 100)}%`);
    if (fb.size && Math.abs(fb.size - 1) >= 0.05) out.push(`기준보다 ${Math.round(Math.abs(fb.size - 1) * 100)}% ${fb.size > 1 ? '가까이(크게)' : '멀리(작게)'} 찍힘`);
    if (fb.tilt && Math.abs(fb.tilt) >= 1.5) out.push(`몸이 ${Math.abs(fb.tilt).toFixed(0)}도 기울어짐`);
    if (fb.phone != null && Math.abs(fb.phone) >= 0.1) out.push(`폰을 기준보다 ${fb.phone > 0 ? '높게' : '낮게'} 들었음`);
    if (fb.span) {
      if (pose === 'side' && fb.span > 1.15) out.push('기준보다 덜 돌아섬');
      else if (pose === 'side' && fb.span < 0.87) out.push('기준보다 더 돌아섬');
      else if (pose !== 'side' && fb.span < 0.9) out.push('몸이 비스듬히 돌아감');
    }
    return out.join(', ');
  }
  // rec(DB 원본 객체)를 기준 사진에 맞춰 autoAdj, 피드백, 썸네일을 저장
  async function ensureFitted(rec, im, force) {
    const ref = await getRef(rec.pose);
    if (!ref || ref.rec.id === rec.id) {
      if (rec.autoAdj || rec.fitKey || (ref && ref.rec.id === rec.id && rec.fb)) {
        delete rec.autoAdj; rec.fitKey = ref ? ref.key : null; delete rec.fb;
        try { rec.thumb = alignedThumb(im.img, im.w, im.h, recWithDate(rec)); } catch (e) {}
        await dbPut(rec).catch(() => {});
      }
      return recWithDate(rec);
    }
    if (!force && rec.fitKey === ref.key) return recWithDate(rec);
    const r = await ensureDetected(rec, im);
    const adj = bestFit(ref.r, ref.im, r, im);
    if (adj && (adj.dx || adj.dy || adj.ds !== 1 || adj.dr)) rec.autoAdj = adj; else delete rec.autoAdj;
    rec.fb = makeFeedback(ref, r, im, rec.adjust || rec.autoAdj);
    rec.fitKey = ref.key;
    try { rec.thumb = alignedThumb(im.img, im.w, im.h, recWithDate(rec)); } catch (e) {}
    await dbPut(rec).catch(() => {});
    return recWithDate(rec);
  }
  // 한 포즈의 사진 전부를 기준에 다시 맞추기
  // 기준 사진 자동 선택: 같은 포즈 사진들 중 다른 사진들과 몸 윤곽이 평균적으로 가장 잘 겹치는 사진
  function iouShift(a, b, maxS) {
    let best = 0;
    for (let sy = -maxS; sy <= maxS; sy++) for (let sx = -maxS; sx <= maxS; sx++) {
      let i = 0, u = 0;
      for (let y = Math.max(BAND0, BAND0 + sy); y < Math.min(BAND1, BAND1 + sy); y++) {
        const ra = y * GW, rb = (y - sy) * GW;
        for (let x = Math.max(0, sx); x < Math.min(GW, GW + sx); x++) {
          const p = a[ra + x], q = b[rb + x - sx];
          if (p === 2 || q === 2) continue; i += p & q; u += p | q;
        }
      }
      const v = u ? i / u : 0; if (v > best) best = v;
    }
    return best;
  }
  async function chooseBestRef(pose, showBusy) {
    if (S.refManual[pose]) return false;
    const list = (await dbList().catch(() => [])).filter((r) => r.pose === pose);
    if (!list.length) return false;
    // 사진 목록이 지난번 계산 때와 같으면 다시 계산하지 않는다
    const sig = list.map((r) => r.id).sort().join(',');
    if (S.refSig && S.refSig[pose] === sig && S.ghostId[pose]) return false;
    const grids = [];
    for (let i = 0; i < list.length; i++) {
      if (showBusy) busy(true, `기준 사진 고르는 중 ${i + 1}/${list.length}`);
      const rec = await dbGet(list[i].id); if (!rec || rec.broken) continue;
      let im; try { im = await loadImg(rec); } catch (e) { continue; }
      await ensureDetected(rec, im);
      const g = rec.mask ? warpMask(recWithDate(rec), im.w, im.h, null) : null;
      if (g) grids.push({ id: rec.id, g });
    }
    let bestId = grids.length ? grids[0].id : list[list.length - 1].id;
    if (grids.length >= 3) {
      let bestScore = -1;
      grids.forEach((a, i) => {
        let sum = 0; grids.forEach((b, j) => { if (i !== j) sum += iouShift(a.g, b.g, 4); });
        const sc = sum / (grids.length - 1);
        if (sc > bestScore) { bestScore = sc; bestId = a.id; }
      });
    }
    if (showBusy) busy(false);
    S.refSig = S.refSig || {}; S.refSig[pose] = sig;
    if (S.ghostId[pose] === bestId) { saveSettings(); return false; }
    S.ghostId[pose] = bestId; saveSettings();
    await refitPose(pose, showBusy);
    return true;
  }
  async function refitPose(pose, showBusy) {
    const list = (await dbList().catch(() => [])).filter((r) => r.pose === pose);
    for (let i = 0; i < list.length; i++) {
      if (showBusy) busy(true, `기준 사진에 맞추는 중 ${i + 1}/${list.length}`);
      const rec = await dbGet(list[i].id); if (!rec || rec.broken) continue;
      let im; try { im = await loadImg(rec); } catch (e) { continue; }
      await ensureFitted(rec, im).catch(() => {});
    }
    if (showBusy) busy(false);
  }
  async function drawOne(id, canvas) {
    const rec = await dbGet(id); if (!rec) return null;
    let im; try { im = await loadImg(rec); } catch (e) { return null; }
    await ensureDetected(rec, im);
    const r = await ensureFitted(rec, im);
    drawAligned(canvas.getContext('2d'), im.img, im.w, im.h, r, 0, 0, 1);
    r._im = im;
    return r;
  }
  async function drawCompare() {
    cmpA = await drawOne($('cmp-a').value, $('cmp-ca'));
    cmpB = await drawOne($('cmp-b').value, $('cmp-cb'));
    // 두 사진은 각각 기준 사진에 맞춰져 있고, 비교할 때는 이후 사진을 이전 사진에 한 번 더 직접 맞춘다
    // (각자의 작은 오차가 더해져 밀어서 보기 경계선에서 어긋나 보이는 걸 줄이기 위해. 저장은 하지 않음)
    let paired = false;
    if (cmpA && cmpB && cmpA._im && cmpB._im && !cmpB.adjust && cmpA.id !== cmpB.id) {
      const start = cmpB.autoAdj || { dx: 0, dy: 0, ds: 1, dr: 0 };
      const adj = bestFit(cmpA, cmpA._im, cmpB, cmpB._im, start);
      if (adj && (Math.abs(adj.dx - (start.dx || 0)) > 1e-4 || Math.abs(adj.dy - (start.dy || 0)) > 1e-4 || Math.abs((adj.ds || 1) - (start.ds || 1)) > 1e-4 || Math.abs((adj.dr || 0) - (start.dr || 0)) > 1e-5)) {
        cmpB.pairAdj = adj; paired = true;
        drawAligned($('cmp-cb').getContext('2d'), cmpB._im.img, cmpB._im.w, cmpB._im.h, cmpB, 0, 0, 1, adj);
      }
    }
    const refId = S.ghostId[cmpPose];
    const lab = (r) => r ? `${fmtShort(r.takenAt)}${r.weight ? ' ' + r.weight + 'kg' : ''}${r.id === refId ? ' 기준' : ''}` : '';
    $('cmp-ta').textContent = lab(cmpA); $('cmp-tb').textContent = lab(cmpB) + (paired ? ' 맞춤' : '');
  }
  $('cmp-a').addEventListener('change', () => { setFitting(false); drawCompare(); });
  $('cmp-b').addEventListener('change', () => { setFitting(false); drawCompare(); });
  document.querySelectorAll('#cmp-pose button').forEach((b) => b.addEventListener('click', () => { cmpPose = b.dataset.pose; loadCompareList(); }));
  document.querySelectorAll('#cmp-mode button').forEach((b) => b.addEventListener('click', async () => {
    const was = cmpMode; cmpMode = b.dataset.mode;
    document.querySelectorAll('#cmp-mode button').forEach((x) => x.classList.toggle('on', x === b));
    setFitting(false);
    if (was === 'tl' && cmpMode !== 'tl') { stopTL(); layoutCompare(); await drawCompare(); return; }
    layoutCompare();
    if (cmpMode === 'tl') await startTL();
  }));
  $('ov-op').addEventListener('input', (e) => { ovOp = e.target.value / 100; applyCmpPos(); });

  // 미세 조정: 겹치기 상태에서 이후 사진을 끌고, 두 손가락으로 크기 조절
  function setFitting(on) {
    fitting = on;
    if (on && cmpB) fitAdj = Object.assign({ dx: 0, dy: 0, ds: 1, dr: 0 }, cmpB.adjust || cmpB.pairAdj || cmpB.autoAdj || {});
    $('cmp-box').classList.toggle('fitting', on);
    renderCmpControls();
  }
  let fitRAF = 0;
  function redrawB() {
    cancelAnimationFrame(fitRAF);
    fitRAF = requestAnimationFrame(() => {
      if (!cmpB || !cmpB._im) return;
      drawAligned($('cmp-cb').getContext('2d'), cmpB._im.img, cmpB._im.w, cmpB._im.h, cmpB, 0, 0, 1, fitAdj);
    });
  }
  $('btn-fit').addEventListener('click', () => { if (cmpB) setFitting(true); });
  $('btn-fit-reset').addEventListener('click', () => { fitAdj = { dx: 0, dy: 0, ds: 1, dr: 0 }; redrawB(); });
  $('btn-fit-save').addEventListener('click', async () => {
    if (!cmpB) return;
    const rec = await dbGet(cmpB.id); if (!rec) return;
    rec.adjust = fitAdj; cmpB.adjust = fitAdj;
    const isRef = S.ghostId[rec.pose] === rec.id;
    if (isRef) rec.editedAt = Date.now();
    try { rec.thumb = alignedThumb(cmpB._im.img, cmpB._im.w, cmpB._im.h, Object.assign(recWithDate(rec))); } catch (e) {}
    await dbPut(rec);
    setFitting(false); toast('이 사진의 위치를 저장했어요', 1600);
    if (isRef) { await refitPose(rec.pose, true); await drawCompare(); }
  });

  // 비교 화면 터치: 밀어서 비교 / 미세 조정
  const cPts = new Map(); let cGest = null, cmpDrag = false;
  function boxRect() { return $('cmp-box').getBoundingClientRect(); }
  $('cmp-box').addEventListener('pointerdown', (e) => {
    $('cmp-box').setPointerCapture(e.pointerId);
    if (fitting) {
      cPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const ps = [...cPts.values()];
      cGest = { adj: Object.assign({}, fitAdj), c: centroid(ps), d: ps.length > 1 ? dist(ps[0], ps[1]) : 0, a: ps.length > 1 ? angle(ps[0], ps[1]) : 0, n: ps.length };
      return;
    }
    if (cmpMode === 'slide') { cmpDrag = true; slideTo(e); }
  });
  $('cmp-box').addEventListener('pointermove', (e) => {
    if (fitting && cPts.has(e.pointerId) && cGest) {
      cPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const ps = [...cPts.values()]; if (ps.length !== cGest.n) return;
      const r = boxRect(), c = centroid(ps);
      fitAdj = Object.assign({}, cGest.adj, {
        dx: cGest.adj.dx + (c.x - cGest.c.x) / r.width,
        dy: cGest.adj.dy + (c.y - cGest.c.y) / r.height,
        ds: ps.length > 1 && cGest.d > 10 ? Math.min(1.6, Math.max(0.6, cGest.adj.ds * dist(ps[0], ps[1]) / cGest.d)) : cGest.adj.ds,
        dr: ps.length > 1 ? Math.max(-0.35, Math.min(0.35, (cGest.adj.dr || 0) + angle(ps[0], ps[1]) - cGest.a)) : (cGest.adj.dr || 0)
      });
      redrawB(); return;
    }
    if (cmpDrag) slideTo(e);
  });
  const cEnd = (e) => {
    cmpDrag = false;
    if (cPts.delete(e.pointerId) && fitting) {
      const ps = [...cPts.values()];
      cGest = ps.length ? { adj: Object.assign({}, fitAdj), c: centroid(ps), d: ps.length > 1 ? dist(ps[0], ps[1]) : 0, a: ps.length > 1 ? angle(ps[0], ps[1]) : 0, n: ps.length } : null;
    }
  };
  $('cmp-box').addEventListener('pointerup', cEnd);
  $('cmp-box').addEventListener('pointercancel', cEnd);
  function centroid(ps) { return { x: ps.reduce((a, p) => a + p.x, 0) / ps.length, y: ps.reduce((a, p) => a + p.y, 0) / ps.length }; }
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function angle(a, b) { return Math.atan2(b.y - a.y, b.x - a.x); }
  function slideTo(e) { const r = boxRect(); cmpPos = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); applyCmpPos(); }
  window.addEventListener('resize', () => { if ($('screen-compare').classList.contains('active')) layoutCompare(); });

  // ---------- 타임랩스 ----------
  let tlFrames = null, tlTimer = null, tlIdx = 0, tlPlaying = false, tlVideo = null;
  async function buildTLFrames() {
    const out = [];
    const n = cmpList.length;
    for (let i = 0; i < n; i++) {
      busy(true, `타임랩스 만드는 중 ${i + 1}/${n}`);
      const rec = await dbGet(cmpList[i].id); if (!rec) continue;
      let im; try { im = await loadImg(rec); } catch (e) { continue; }
      await ensureDetected(rec, im);
      const r = await ensureFitted(rec, im); // 기준 사진에 맞춘 값 사용
      const c = document.createElement('canvas'); c.width = AW / 2; c.height = AH / 2;
      drawAligned(c.getContext('2d'), im.img, im.w, im.h, r, 0, 0, 0.5);
      const st = r.noStamp ? c : drawStamp(c, r);
      const blob = await new Promise((res) => st.toBlob(res, 'image/jpeg', 0.85));
      const fim = new Image(); fim.src = URL.createObjectURL(blob); await fim.decode();
      out.push({ img: fim, label: `${fmtShort(r.takenAt)}${r.weight ? ' ' + r.weight + 'kg' : ''}` });
    }
    busy(false);
    return out;
  }
  function drawTLFrame() {
    if (!tlFrames || !tlFrames.length) return;
    const f = tlFrames[tlIdx % tlFrames.length];
    const x = $('cmp-ca').getContext('2d');
    x.drawImage(f.img, 0, 0, AW, AH);
    $('cmp-ta').textContent = `${f.label} (${(tlIdx % tlFrames.length) + 1}/${tlFrames.length})`;
  }
  async function startTL() {
    if (cmpList.length < 2) return;
    if (!tlFrames) tlFrames = await buildTLFrames();
    tlIdx = 0; drawTLFrame(); playTL(true);
  }
  function playTL(on) {
    clearInterval(tlTimer); tlPlaying = on;
    $('btn-tl-play').textContent = on ? '일시정지' : '재생';
    if (on) tlTimer = setInterval(() => { tlIdx += 1; drawTLFrame(); }, +$('tl-speed').value);
  }
  function stopTL() { clearInterval(tlTimer); tlPlaying = false; }
  $('btn-tl-play').addEventListener('click', () => playTL(!tlPlaying));
  $('tl-speed').addEventListener('change', () => { if (tlPlaying) playTL(true); });
  // 영상 저장: 한 바퀴를 녹화한 뒤, 버튼을 한 번 더 누르면 사진 앱에 저장
  $('btn-tl-save').addEventListener('click', async () => {
    if (tlVideo) {
      const f = tlVideo; tlVideo = null; $('btn-tl-save').textContent = '영상 저장';
      shareFiles([f]).then((r) => { if (r === 'failed') toast('영상 저장에 실패했어요'); });
      return;
    }
    const cv = $('cmp-ca');
    if (!cv.captureStream || typeof MediaRecorder === 'undefined') { toast('이 폰에서는 영상 저장을 지원하지 않아요', 2400); return; }
    const type = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t));
    if (!type) { toast('이 폰에서는 영상 저장을 지원하지 않아요', 2400); return; }
    const rec = new MediaRecorder(cv.captureStream(30), { mimeType: type });
    const chunks = []; rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const done = new Promise((res) => { rec.onstop = res; });
    busy(true, '영상 만드는 중');
    playTL(false); tlIdx = 0; drawTLFrame();
    rec.start();
    const ms = +$('tl-speed').value;
    for (let i = 1; i <= tlFrames.length; i++) {
      await new Promise((r) => setTimeout(r, ms));
      tlIdx = i % tlFrames.length; if (i < tlFrames.length) drawTLFrame();
    }
    rec.stop(); await done; busy(false);
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    tlVideo = new File([new Blob(chunks, { type: type.split(';')[0] })], `nunbody_timelapse_${cmpPose}.${ext}`, { type: type.split(';')[0] });
    $('btn-tl-save').textContent = '저장하기';
    toast('영상이 준비됐어요. 저장하기를 눌러 주세요', 2600);
    playTL(true);
  });

  $('btn-compare').addEventListener('click', openCompare);
  $('btn-cmp-back').addEventListener('click', () => { stopTL(); setFitting(false); show('screen-home'); renderHome(); });
  // 나란히 합친 사진에 각각 날짜를 찍어 저장
  $('btn-cmp-share').addEventListener('click', () => {
    if (!cmpA || !cmpB) return;
    const c = document.createElement('canvas'); c.width = AW * 2; c.height = AH;
    const x = c.getContext('2d');
    const sa = maybeStamp($('cmp-ca'), cmpA), sb = maybeStamp($('cmp-cb'), cmpB);
    x.drawImage(sa, 0, 0); x.drawImage(sb, AW, 0);
    x.fillStyle = '#FF7A1A'; x.fillRect(AW - 3, 0, 6, AH);
    const blob = dataURLToBlob(c.toDataURL('image/jpeg', 0.9));
    const d1 = cmpA.takenAt, d2 = cmpB.takenAt;
    const name = `nunbody_compare_${d1.getFullYear()}${pad(d1.getMonth() + 1)}${pad(d1.getDate())}_${d2.getFullYear()}${pad(d2.getMonth() + 1)}${pad(d2.getDate())}_${cmpPose}.jpg`;
    shareFiles([new File([blob], name, { type: 'image/jpeg' })]).then((r) => { if (r === 'failed') toast('저장에 실패했어요'); });
  });

  // 실시간 촬영으로 저장한 사진은 뒤에서 자세 인식해서 정렬 정보 추가
  async function alignInBackground(id) {
    try {
      const rec = await dbGet(id); if (!rec || rec.points) return;
      const im = await loadImg(rec);
      const L = await detectPose(im.img); const p = pointsFromLandmarks(L, im.w, im.h);
      if (!p) return;
      rec.points = pickPoints(p, rec.pose); rec.ptsV = 2; rec.lm = p.lm; rec.mask = p.mask; rec.thumb = alignedThumb(im.img, im.w, im.h, recWithDate(rec));
      await dbPut(rec);
      await ensureFitted(rec, im, true);
    } catch (e) {}
  }

  // ---------- 설정 ----------
  function openSheet() {
    $('dday-date').value = S.ddayDate || '';
    $('dday-name').value = S.ddayName || '';
    $('opt-save-original').checked = S.saveOriginal;
    $('opt-photo-save').value = S.photoSave;
    $('opt-guides').checked = S.showGuides;
    $('opt-beep').checked = !!S.beep;
    $('opt-refauto').checked = !POSES.some((p) => S.refManual[p]);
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
  $('opt-refauto').addEventListener('change', async (e) => {
    if (e.target.checked) {
      POSES.forEach((p) => { S.refManual[p] = false; }); S.refSig = {}; saveSettings(); closeSheet();
      for (const p of POSES) await chooseBestRef(p, true).catch(() => {});
      toast('가장 잘 겹치는 사진으로 기준을 골랐어요', 2200); renderHome();
    } else { POSES.forEach((p) => { S.refManual[p] = true; }); saveSettings(); }
  });
  $('opt-beep').addEventListener('change', (e) => { S.beep = e.target.checked; saveSettings(); });
  $('opt-guides').addEventListener('change', (e) => { S.showGuides = e.target.checked; saveSettings(); renderGuides(); });
  // 가이드선은 촬영 화면에 있으니, 다른 화면에서 누르면 촬영 화면을 연 뒤 편집을 켠다
  $('btn-edit-guides').addEventListener('click', () => {
    closeSheet();
    if (!$('screen-camera').classList.contains('active')) {
      if (!motionInited) { motionInited = true; initMotion(); }
      show('screen-camera'); renderPose();
    }
    setGuideEdit(true);
    toast('선을 끌어서 위치를 맞추고 완료를 눌러 주세요', 2600);
  });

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
  renderTimer(); renderGuides(); applyGuideMode(); renderAutoBtn(); liveLoop();
  // 시작할 때: 예전 형식 옮기기 → 목록 → 뒤에서 조용히 기준 사진에 맞추기
  migrateBlobs().then(renderHome).then(async () => {
    for (const p of POSES) { await chooseBestRef(p, false).catch(() => {}); await refitPose(p, false).catch(() => {}); }
    if ($('screen-home').classList.contains('active')) renderHome();
  });
  // 처음 열 때: 목표 날짜와 이름 입력
  function closeOnboard() { localStorage.setItem('nb.onboarded', '1'); $('onboard').classList.add('hidden'); }
  $('ob-skip').addEventListener('click', closeOnboard);
  $('ob-save').addEventListener('click', () => {
    const d = $('ob-date').value, n = $('ob-name').value.trim();
    if (!d) { toast('날짜를 골라 주세요'); return; }
    S.ddayDate = d; S.ddayName = n; S.ddayOn = true; saveSettings();
    closeOnboard(); toast('저장했어요', 1600);
  });
  if (!localStorage.getItem('nb.onboarded') && !S.ddayDate) $('onboard').classList.remove('hidden');

  // 테스트용 노출
  window.__nb = { ddayText, stampLines, metaFor, fmtDate, S };
})();
