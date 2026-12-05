// 멋진헛간 무언극 큐 — 곡을 처음부터 끝까지 이어서 틀고, 파트별로 반복·전환을 제어한다.
// 시간 단위는 초. 경계와 반복 지점은 마디(약 2.087초) 단위로 맞춰 두었다.
{
const PARTS = [
  {key:'1', name:'민재 1', title:'결혼 한 달 전, 안정된 일상', desc:'도입 → 1절 → 첫 고조',          start:0,      end:89.163,  loop:[18.221, 72.461]},
  {key:'2', name:'민재 2', title:'해고, 대낮의 술',            desc:'힘이 빠지는 중반부',            start:89.163, end:126.70,  headEnd:122.562, loop:[89.163, 122.562]},
  {key:'3', name:'민재 3', title:'놀이터, 개미 흉내',          desc:'멈췄다 다시 터지는 순간부터',    start:126.70, end:153.844, loop:[128.806, 153.844]},
  {key:'4', name:'지현 1', title:'졸업 공연의 기억',           desc:'고조 2 후반 → 최고조 직전 빌드', start:153.844,end:174.709, loop:[153.844, 174.709]},
  {key:'5', name:'지현 2', title:'가방 실랑이, 깨달음',        desc:'곡의 최고조',                    start:174.709,end:195.574, loop:[174.709, 195.574]},
  {key:'6', name:'엔딩',   title:'막 내릴 때',                 desc:'아웃트로 → 잦아듦 → 마지막 화음', start:195.574,end:null,    loop:null}
];
const XF = 0.12;          // 반복 이음새 크로스페이드 길이
const LOOK = 1.5;         // 미리 예약하는 시간
const $ = id => document.getElementById(id);
const fmt = s => { s = Math.max(0, s); return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'); };
const probe = document.createElement('span'); probe.style.display = 'none'; document.body.appendChild(probe);
const rc = v => { probe.style.color = `var(${v})`; return getComputedStyle(probe).color; };
const AC = window.AudioContext || window.webkitAudioContext;
const store = {get(k, d){try{const v = localStorage.getItem(k); return v === null ? d : +v}catch(e){return d}}, set(k, v){try{localStorage.setItem(k, v)}catch(e){}}};

let ctx = null, buf = null, master = null, cur = null, peaks = null, wakeLock = null, hold = false;
const endOf = P => P.end ?? (buf ? buf.duration : 237.6);
const headEndOf = P => P.headEnd ?? endOf(P);

// ---------- 화면 ----------
const fadeEl = $('fade'), volEl = $('vol');
fadeEl.value = store.get('fade', 3); volEl.value = store.get('vol', 1);
const showFade = () => { $('fadeOut').textContent = (+fadeEl.value).toFixed(1) + '초'; };
const showVol = () => { $('volOut').textContent = Math.round(volEl.value * 100) + '%'; if (master) master.gain.setTargetAtTime(+volEl.value, ctx.currentTime, 0.05); };
showFade(); showVol();
fadeEl.addEventListener('input', () => { showFade(); store.set('fade', fadeEl.value); });
volEl.addEventListener('input', () => { showVol(); store.set('vol', volEl.value); });

function drawList() {
  $('cues').innerHTML = PARTS.map((P, i) => {
    const range = `곡 ${fmt(P.start)}–${P.end == null ? '끝' : fmt(P.end)}`;
    const lp = P.loop ? `반복 ${fmt(P.loop[0])}–${fmt(P.loop[1])} (${Math.round(P.loop[1] - P.loop[0])}초)` : '반복 없음';
    return `<button class="cue" id="cue${i}" data-i="${i}" ${buf ? '' : 'disabled'}><span class="n">${P.key}</span><span class="nm">${P.name}</span><span class="tm">${range}</span><span class="t">${P.title}</span><span class="d s">${P.desc} · ${lp}</span></button>`;
  }).join('');
}
drawList();

// ---------- 재생 엔진 ----------
function curve(from, to, n, up) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = i / (n - 1); const w = up ? Math.sin(x * Math.PI / 2) : Math.cos(x * Math.PI / 2); a[i] = up ? from + (to - from) * w : to + (from - to) * w; }
  return a;
}
function headOf(p) { const P = PARTS[p]; return {p, a:P.start, b:headEndOf(P), kind:'head'}; }

// 직전 조각 L 다음에 올 조각. 파트 반복이 켜져 있으면 파트 안에서 돌고, 꺼져 있으면 곡 순서대로 이어진다.
function nextPiece(L) {
  const P = PARTS[L.p], he = headEndOf(P);
  if (L.kind === 'tail') return L.p + 1 < PARTS.length ? headOf(L.p + 1) : null;
  const atHeadEnd = L.b >= he - 0.05;
  if (L.kind === 'loop' || atHeadEnd) {
    if (hold && P.loop) return {p:L.p, a:P.loop[0], b:P.loop[1], kind:'loop'};
    if (L.kind === 'loop' && P.loop[1] < he - 0.05) return {p:L.p, a:P.loop[1], b:he, kind:'head'};
    if (endOf(P) > he + 0.05) return {p:L.p, a:he, b:endOf(P), kind:'tail'};
    return L.p + 1 < PARTS.length ? headOf(L.p + 1) : null;
  }
  return null;
}

class Player {
  constructor(p) {
    this.g = ctx.createGain(); this.g.gain.value = 0; this.g.connect(master);
    this.items = []; this.done = false; this.first = headOf(p);
    this.t0 = ctx.currentTime + 0.05; this.loops = 0;
  }
  last() { return this.items[this.items.length - 1]; }
  // 조각 하나를 예약. 앞 조각의 끝 처리는 다음 조각이 정해질 때 결정한다(곡이 이어지면 이음새 없이, 점프면 크로스페이드).
  add(piece) {
    const L = this.last();
    const T = L ? L.T + (L.b - L.a) : this.t0;
    const contig = L && Math.abs(piece.a - L.b) < 0.05;
    if (contig) piece.a = L.b;
    const src = ctx.createBufferSource(); src.buffer = buf;
    const sg = ctx.createGain(); src.connect(sg); sg.connect(this.g);
    let st = T;
    if (!L || contig) {
      src.start(T, piece.a);
      if (L) { L.src.stop(T); L.endSet = 'cut'; }
    } else {
      st = T - XF / 2;
      sg.gain.setValueAtTime(0, st); sg.gain.setValueCurveAtTime(curve(0, 1, 64, true), st, XF);
      src.start(st, Math.max(0, piece.a - XF / 2));
      L.sg.gain.setValueCurveAtTime(curve(1, 0, 64, false), st, XF); L.src.stop(st + XF + 0.01); L.endSet = 'fade';
    }
    if (piece.kind === 'loop') this.loops++;
    const item = {...piece, T, st, src, sg, loopNo: piece.kind === 'loop' ? this.loops : 0};
    src.onended = () => { if (this.done && item === this.last() && cur === this) { cur = null; release(); render(); } };
    this.items.push(item);
    if (this.items.length > 6) this.items.splice(0, this.items.length - 6);
  }
  schedule() {
    if (!this.items.length) this.add(this.first);
    while (!this.done) {
      const L = this.last(), end = L.T + (L.b - L.a);
      if (end > ctx.currentTime + LOOK) break;
      const n = nextPiece(L);
      if (!n) { this.done = true; if (L.b < buf.duration - 0.05) L.src.stop(end); break; }
      this.add(n);
    }
  }
  // 반복을 켜고 끄면, 아직 시작 전인 조각을 취소하고 다시 예약한다.
  replan() {
    const now = ctx.currentTime, L = this.last();
    if (this.items.length > 1 && L.st > now + 0.05) {
      try { L.src.stop(); } catch (e) {}
      this.items.pop(); if (L.kind === 'loop') this.loops--;
      const P = this.last();
      P.sg.gain.cancelScheduledValues(0); P.sg.gain.setValueAtTime(1, now);
      try { P.src.stop(1e9); } catch (e) {}
      P.endSet = null;
    }
    this.done = false; this.schedule();
  }
  now() {
    const t = ctx.currentTime; let e = this.items[0];
    for (const x of this.items) if (x.T <= t) e = x;
    return {p:e.p, t:Math.min(e.b, e.a + Math.max(0, t - e.T)), kind:e.kind, loopNo:e.loopNo};
  }
  ramp(to, d) {
    const g = this.g.gain, now = ctx.currentTime, v = g.value;
    if (g.cancelAndHoldAtTime) g.cancelAndHoldAtTime(now); else g.cancelScheduledValues(now);
    g.setValueAtTime(v, now);
    if (d <= 0.02) { g.setValueAtTime(to, now + 0.01); return; }
    g.setValueCurveAtTime(curve(v, to, 128, to > v), now + 0.005, d);
  }
  stop(d) {
    this.done = true; this.ramp(0, d);
    setTimeout(() => { for (const x of this.items) { try { x.src.stop(); } catch (e) {} } this.g.disconnect(); }, (d + 0.3) * 1000);
  }
}

// ---------- 제어 ----------
async function ensure() { if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) {} } }
async function wake() { try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch (e) {} }
function release() { try { wakeLock && wakeLock.release(); } catch (e) {} wakeLock = null; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && cur) wake(); });

const curPart = () => cur ? cur.now().p : -1;
async function play(i) {
  if (!buf) return; await ensure();
  if (cur && curPart() === i) return;
  const d = +fadeEl.value; if (cur) cur.stop(d);
  cur = new Player(i); cur.schedule(); cur.ramp(1, d); wake(); render();
}
function fadeStop() { if (cur) { cur.stop(+fadeEl.value); cur = null; release(); render(); } }
function kill() { if (cur) { cur.stop(0.05); cur = null; release(); render(); } }
function setHold(v) {
  hold = v; const b = $('holdBtn');
  b.setAttribute('aria-pressed', String(hold)); b.textContent = hold ? '파트 반복 켜짐' : '파트 반복 꺼짐';
  if (cur) cur.replan();
}
const nextIdx = () => Math.min(PARTS.length - 1, curPart() + 1);
function render() {
  const p = curPart();
  PARTS.forEach((P, i) => { const el = $('cue' + i); if (el) el.classList.toggle('on', i === p); });
  $('nextBtn').textContent = cur ? `다음: ${PARTS[nextIdx()].name}` : '처음부터 재생';
  if (!cur) { $('nowName').textContent = '대기'; $('nowMeta').textContent = buf ? '처음부터 재생하거나 파트를 고르세요' : '음원 불러오는 중'; }
}
$('cues').addEventListener('click', e => { const b = e.target.closest('.cue'); if (b) { play(+b.dataset.i); if (e.detail > 0) b.blur(); } });
$('nextBtn').addEventListener('click', e => { play(cur ? nextIdx() : 0); if (e.detail > 0) e.currentTarget.blur(); });
$('holdBtn').addEventListener('click', e => { setHold(!hold); if (e.detail > 0) e.currentTarget.blur(); });
$('stopBtn').addEventListener('click', fadeStop); $('killBtn').addEventListener('click', kill);
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' && e.key !== 'Escape') return;
  if (/^[1-6]$/.test(e.key)) { play(+e.key - 1); e.preventDefault(); }
  else if (e.key === 'ArrowRight' || e.key === 'n') { play(cur ? nextIdx() : 0); e.preventDefault(); }
  else if (e.key === 'h' || e.key === 'H' || e.key === 'ㅗ') { setHold(!hold); e.preventDefault(); }
  else if (e.key === ' ') { fadeStop(); e.preventDefault(); }
  else if (e.key === 'Escape') kill();
});
document.addEventListener('keyup', e => { if (e.key === ' ' && e.target.tagName === 'BUTTON') e.preventDefault(); });

// ---------- 파형 ----------
const cv = $('wave');
function draw() {
  const W = cv.clientWidth, H = cv.clientHeight, dpr = window.devicePixelRatio || 1; if (!W) return;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const ink = rc('--ink'), mute = rc('--mute'), line = rc('--line'), D = buf ? buf.duration : 237.6, x = t => t / D * W;
  const st = cur ? cur.now() : null, P = st ? PARTS[st.p] : null;
  if (P && P.loop && hold) { g.fillStyle = line; g.fillRect(x(P.loop[0]), 0, x(P.loop[1]) - x(P.loop[0]), H); }
  if (peaks) {
    const n = peaks.length, mid = H / 2;
    for (let i = 0; i < n; i++) {
      const t = (i + .5) / n * D, h = Math.max(1, peaks[i] * H * .8), on = P && t >= P.start && t <= endOf(P);
      g.fillStyle = on ? ink : mute; g.globalAlpha = on ? .9 : .35; g.fillRect(i * W / n, mid - h / 2, Math.max(1, W / n - 1), h);
    }
    g.globalAlpha = 1;
  }
  g.fillStyle = line; for (const Q of PARTS.slice(1)) g.fillRect(x(Q.start), 0, 1, H);
  if (st) { g.fillStyle = ink; g.fillRect(x(st.t) - 1, 0, 2, H); }
}
new ResizeObserver(draw).observe(cv);

let lastP = -2;
function tick() {
  if (cur) {
    cur.schedule(); const st = cur.now(), P = PARTS[st.p];
    if (st.p !== lastP) { lastP = st.p; render(); }
    $('nowName').textContent = P.name;
    const mode = st.kind === 'loop' ? `파트 반복 ${st.loopNo}회째` : (hold && P.loop ? '파트 끝까지 간 뒤 반복' : '곡 흐름대로 진행');
    $('nowMeta').textContent = `${P.title} · 곡 위치 ${fmt(st.t)} / ${fmt(buf.duration)} · ${mode}`;
  } else if (lastP !== -1) { lastP = -1; render(); }
  draw(); requestAnimationFrame(tick);
}
setInterval(() => { if (cur) cur.schedule(); }, 200);

// ---------- 음원 불러오기 ----------
async function decode(bytes) {
  $('status').textContent = '해독 중';
  buf = await new Promise((res, rej) => { const p = ctx.decodeAudioData(bytes, res, rej); if (p && p.then) p.then(res, rej); });
  const N = 600, ch = buf.getChannelData(0), step = Math.floor(ch.length / N); peaks = new Float32Array(N); let mx = 0;
  for (let i = 0; i < N; i++) { let m = 0; for (let j = i * step; j < (i + 1) * step; j += 16) { const v = Math.abs(ch[j]); if (v > m) m = v; } peaks[i] = m; if (m > mx) mx = m; }
  for (let i = 0; i < N; i++) peaks[i] /= mx || 1;
  drawList(); $('pick').hidden = true; $('status').textContent = '준비됨'; render();
}
async function load() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
  ctx = new AC(); master = ctx.createGain(); master.gain.value = +volEl.value; master.connect(ctx.destination);
  try {
    const r = await fetch('song.mp3'); if (!r.ok) throw new Error(r.status);
    const total = +r.headers.get('Content-Length') || 0; let got = 0, chunks = [];
    if (r.body && r.body.getReader) {
      const rd = r.body.getReader();
      for (;;) { const {done, value} = await rd.read(); if (done) break; chunks.push(value); got += value.length;
        $('status').textContent = `불러오는 중 ${(got / 1048576).toFixed(1)}${total ? ' / ' + (total / 1048576).toFixed(1) : ''} MB`; }
    } else chunks = [new Uint8Array(await r.arrayBuffer())];
    const all = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0)); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
    await decode(all.buffer);
  } catch (err) { $('status').textContent = '음원 없음'; $('pick').hidden = false; }
}
$('file').addEventListener('change', async e => { const f = e.target.files[0]; if (!f) return; try { await decode(await f.arrayBuffer()); } catch (err) { $('status').textContent = '이 파일은 열 수 없습니다'; } });
render(); load(); requestAnimationFrame(tick);
}
