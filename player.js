/* 雪の夜の窓 — レコードプレーヤー
 * 端末の音楽ファイルを選んで、部屋のレコードプレーヤーで再生する。
 * ファイルはこの端末のブラウザの中だけで再生し、どこにも送信しない。
 */
'use strict';
(() => {
  const Scene = window.Scene;
  const deck = Scene.deck;
  const $ = (id) => document.getElementById(id);
  const screenEl = $('screen');

  // ------------------------------------------------------------ pixel icons
  const ICONS = {
    play: ['.........', '.##......', '.###.....', '.#####...', '.######..', '.#####...', '.###.....', '.##......', '.........'],
    pause: ['.........', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.........'],
    next: ['.........', '.#.....#.', '.##....#.', '.###...#.', '.####..#.', '.###...#.', '.##....#.', '.#.....#.', '.........'],
    list: ['.........', '.#.#####.', '.........', '.#.#####.', '.........', '.#.#####.', '.........', '.........', '.........'],
    sliders: ['.........', '.##......', '.#######.', '.##......', '.........', '......##.', '.#######.', '......##.', '.........'],
    shuffle: ['.........', '#......##', '.#....#.#', '..#..#...', '...##....', '...##....', '..#..#...', '.#....#.#', '#......##'],
    repeat: ['......#..', '.#######.', '.#....#..', '.#.......', '.........', '.......#.', '..#....#.', '.#######.', '..#......'],
    close: ['.........', '.#.....#.', '..#...#..', '...#.#...', '....#....', '...#.#...', '..#...#..', '.#.....#.', '.........'],
    plus: ['.........', '....#....', '....#....', '....#....', '.#######.', '....#....', '....#....', '....#....', '.........'],
  };
  ICONS.prev = ICONS.next.map((r) => r.split('').reverse().join(''));
  const svgOf = (rows) => {
    let d = '';
    rows.forEach((r, y) => { for (let x = 0; x < r.length; x++) if (r[x] === '#') d += `M${x} ${y}h1v1h-1z`; });
    return `<svg viewBox="0 0 ${rows[0].length} ${rows.length}" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="${d}"/></svg>`;
  };
  const setIcon = (el, name) => { el.innerHTML = svgOf(ICONS[name]); };
  document.querySelectorAll('[data-icon]').forEach((el) => setIcon(el, el.dataset.icon));

  // ------------------------------------------------------------ prefs
  const prefs = { vinyl: 1, ambient: 0, repeat: 'all', shuffle: 0 };
  try {
    const p = JSON.parse(localStorage.getItem('snowwin-player') || '{}');
    if (p.vinyl === 0 || p.vinyl === 1) prefs.vinyl = p.vinyl;
    if (['all', 'one', 'off'].includes(p.repeat)) prefs.repeat = p.repeat;
    if (p.shuffle === 0 || p.shuffle === 1) prefs.shuffle = p.shuffle;
  } catch (e) { /* noop */ }
  const savePrefs = () => {
    try { localStorage.setItem('snowwin-player', JSON.stringify({ vinyl: prefs.vinyl, repeat: prefs.repeat, shuffle: prefs.shuffle })); } catch (e) { /* noop */ }
  };

  // ------------------------------------------------------------ state
  const tracks = [];
  let cur = -1, playing = false, busy = false, seq = 0, nextId = 1, order = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (s) => {
    if (!isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60), r = Math.floor(s % 60);
    return `${m}:${r < 10 ? '0' : ''}${r}`;
  };

  // ------------------------------------------------------------ audio
  const el = new Audio();
  el.preload = 'auto';
  el.setAttribute('playsinline', '');
  el.preservesPitch = false; el.mozPreservesPitch = false; el.webkitPreservesPitch = false;

  let A = null;
  function ensureAudio() {
    if (A) { if (A.ac.state !== 'running') A.ac.resume().catch(() => {}); return A; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* noop */ }
    const ac = new AC();
    const bq = (type, f, q, gain) => {
      const b = ac.createBiquadFilter(); b.type = type; b.frequency.value = f;
      if (q !== undefined) b.Q.value = q;
      if (gain !== undefined) b.gain.value = gain;
      return b;
    };
    const src = ac.createMediaElementSource(el);
    const music = ac.createGain(); music.gain.value = 0;
    const dry = ac.createGain(), wet = ac.createGain();
    // レコードらしい音：低すぎる・高すぎる帯域を少し落とし、低域をあたためて軽く飽和させる
    const hp = bq('highpass', 28, 0.7), lp = bq('lowpass', 11000, 0.5), warm = bq('lowshelf', 180, undefined, 2.5);
    const shaper = ac.createWaveShaper();
    {
      const n = 1024, c = new Float32Array(n), k = 1.25;
      for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(k * x) / Math.tanh(k); }
      shaper.curve = c; shaper.oversample = '2x';
    }
    // 回転のゆらぎ（ワウ：1回転ごと / フラッター：細かいゆれ）
    const delay = ac.createDelay(0.05); delay.delayTime.value = 0.006;
    const wow = ac.createOscillator(); wow.frequency.value = 0.555;
    const wowG = ac.createGain(); wowG.gain.value = 0.00026;
    const flut = ac.createOscillator(); flut.frequency.value = 6.3;
    const flutG = ac.createGain(); flutG.gain.value = 0.00004;
    wow.connect(wowG).connect(delay.delayTime);
    flut.connect(flutG).connect(delay.delayTime);
    // 入り口は2つ：ふつうの再生（audio 要素）と、切れ目のないループ（メモリに読み込んだ曲）
    const inG = ac.createGain(), elG = ac.createGain(), bufG = ac.createGain();
    src.connect(elG); elG.connect(inG); bufG.connect(inG);
    inG.connect(dry);
    inG.connect(hp); hp.connect(lp).connect(warm).connect(shaper).connect(delay).connect(wet);
    dry.connect(music); wet.connect(music);
    const analyser = ac.createAnalyser(); analyser.fftSize = 512; analyser.smoothingTimeConstant = 0.6;
    const master = ac.createGain();
    music.connect(analyser); music.connect(master);
    // 盤面のノイズ（パチパチ + 1回転ごとの小さなキズ）
    const crackle = ac.createBufferSource(); crackle.buffer = makeCrackle(ac); crackle.loop = true;
    const crackleG = ac.createGain(); crackleG.gain.value = 0;
    crackle.connect(bq('highpass', 700, 0.5)).connect(crackleG).connect(master);
    // 環境音（窓の外の風）
    const wind = ac.createBufferSource(); wind.buffer = makeBrown(ac); wind.loop = true;
    const wlp = bq('lowpass', 420, 0.7), windG = ac.createGain(); windG.gain.value = 0;
    const lfo = ac.createOscillator(); lfo.frequency.value = 0.07;
    const lfoG = ac.createGain(); lfoG.gain.value = 0.12;
    const lfo2 = ac.createOscillator(); lfo2.frequency.value = 0.031;
    const lfo2G = ac.createGain(); lfo2G.gain.value = 180;
    lfo2.connect(lfo2G).connect(wlp.frequency);
    const windAmt = ac.createGain(); windAmt.gain.value = 1;
    lfo.connect(lfoG).connect(windAmt.gain);
    wind.connect(wlp).connect(windAmt).connect(windG).connect(master);
    master.connect(ac.destination);
    [wow, flut, crackle, wind, lfo, lfo2].forEach((n) => n.start());
    A = { ac, music, dry, wet, elG, bufG, crackleG, windG, analyser, master, data: new Uint8Array(analyser.frequencyBinCount) };
    applyVinyl(); applyAmbient();
    return A;
  }

  function makeCrackle(ac) {
    const sr = ac.sampleRate, rev = 60 / 33.333, len = Math.round(sr * rev * 4);
    const b = ac.createBuffer(1, len, sr), d = b.getChannelData(0);
    const pop = (i, amp, decay) => { for (let k = 0; k < decay * 6 && i + k < len; k++) d[i + k] += (Math.random() * 2 - 1) * amp * Math.exp(-k / decay); };
    for (let i = 0; i < len; i++) {
      d[i] += (Math.random() * 2 - 1) * 0.006;
      if (Math.random() < 5 / sr) pop(i, 0.15 + Math.random() * 0.35, 4 + Math.random() * 6);
      if (Math.random() < 0.25 / sr) pop(i, 0.6 + Math.random() * 0.4, 10);
    }
    for (let r = 0; r < 4; r++) pop(Math.round((r + 0.37) * rev * sr), 0.45 + Math.random() * 0.15, 6);
    return b;
  }
  function makeBrown(ac) {
    const sr = ac.sampleRate, len = sr * 6, b = ac.createBuffer(1, len, sr), d = b.getChannelData(0);
    let v = 0;
    for (let i = 0; i < len; i++) { v = (v + 0.02 * (Math.random() * 2 - 1)) / 1.02; d[i] = v * 3.5; }
    const drift = d[len - 1] - d[0];
    for (let i = 0; i < len; i++) d[i] -= (drift * i) / len;
    return b;
  }
  // 針を落とす音・上げる音・最後の溝のクリック
  function sfx(kind) {
    if (!A || !prefs.vinyl) return;
    const ac = A.ac, sr = ac.sampleRate;
    const dur = kind === 'drop' ? 0.45 : kind === 'runout' ? 0.12 : 0.06;
    const b = ac.createBuffer(1, Math.round(sr * dur), sr), d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) {
      const t = i / sr;
      let v = 0;
      if (kind === 'drop') {
        v = Math.sin(2 * Math.PI * 52 * t) * Math.exp(-t * 18) * 0.9 + (Math.random() * 2 - 1) * Math.exp(-t * 9) * 0.22;
        if (Math.random() < 0.0015) v += (Math.random() * 2 - 1) * 0.6;
      } else if (kind === 'runout') {
        v = Math.sin(2 * Math.PI * 70 * t) * Math.exp(-t * 40) * 0.7 + (Math.random() * 2 - 1) * Math.exp(-t * 60) * 0.3;
      } else {
        v = (Math.random() * 2 - 1) * Math.exp(-t * 120) * 0.35;
      }
      d[i] = v;
    }
    const s = ac.createBufferSource(); s.buffer = b;
    const g = ac.createGain(); g.gain.value = 0.55;
    s.connect(g).connect(A.master);
    s.start();
  }

  function applyVinyl() {
    if (!A) return;
    const now = A.ac.currentTime, on = !!prefs.vinyl;
    A.dry.gain.setTargetAtTime(on ? 0 : 1, now, 0.08);
    A.wet.gain.setTargetAtTime(on ? 0.92 : 0, now, 0.08);
    A.crackleG.gain.setTargetAtTime(on && playing ? 0.12 : 0, now, 0.3);
  }
  function applyAmbient() {
    if (!A) return;
    A.windG.gain.setTargetAtTime(prefs.ambient ? (Scene.snow === 2 ? 0.55 : 0.32) : 0, A.ac.currentTime, 0.8);
  }
  const fadeMusic = (to, tc) => { if (A) A.music.gain.setTargetAtTime(to, A.ac.currentTime, tc); };

  let rateRaf = 0;
  function rampRate(from, to, ms) {
    cancelAnimationFrame(rateRaf);
    const t0 = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      const v = from + (to - from) * (1 - (1 - k) * (1 - k));
      try { el.playbackRate = v; } catch (e) { /* noop */ }
      if (k < 1) rateRaf = requestAnimationFrame(step);
    };
    step();
  }

  // ------------------------------------------------------------ transport
  // ループ（1曲リピート、または全曲リピートで棚に1曲だけ）のときは、
  // 針の上げ下ろしをせず、切れ目なくそのまま頭に戻して回し続ける。
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const loopMode = () => prefs.repeat === 'one' || (prefs.repeat === 'all' && tracks.length === 1);
  const MAX_DECODE_SEC = 600; // これより長い曲はメモリに読み込まず、audio 要素のループで鳴らす

  // 切れ目のないループ用：曲をまるごとメモリに読み込み、Web Audio でサンプル単位でループさせる
  let bufNode = null, bufActive = false, bufT0 = 0, bufOff = 0, lockP = null;
  function decodeTrack(t) {
    if (!t || t.buffer) return Promise.resolve(t && t.buffer);
    if (t.decoding) return t.decoding;
    if (t.noDecode || (t.duration && t.duration > MAX_DECODE_SEC) || t.file.size > 150 * 1024 * 1024) return Promise.resolve(null);
    const a = ensureAudio();
    if (!a) return Promise.resolve(null);
    t.decoding = t.file.arrayBuffer()
      .then((ab) => new Promise((res, rej) => {
        const p = a.ac.decodeAudioData(ab, res, rej);
        if (p && p.then) p.then(res, rej);
      }))
      .then((b) => { t.buffer = b; t.decoding = null; return b; })
      .catch(() => { t.noDecode = true; t.decoding = null; return null; });
    return t.decoding;
  }
  const curBuf = () => (cur >= 0 && tracks[cur] ? tracks[cur].buffer : null);
  // 今の再生位置と曲の長さ（どちらの入り口で鳴っていても同じように読める）
  function pos() {
    const b = curBuf();
    if (bufActive && b) {
      if (!bufNode) return bufOff;
      const p = A.ac.currentTime - bufT0 + bufOff, d = b.duration;
      return bufNode.loop ? ((p % d) + d) % d : clamp(p, 0, d);
    }
    return el.currentTime || 0;
  }
  function dur() {
    const b = curBuf();
    if (bufActive && b) return b.duration;
    return (isFinite(el.duration) && el.duration) || (tracks[cur] && tracks[cur].duration) || 0;
  }
  function startBuffer(offset, when) {
    const b = curBuf();
    stopBuffer(true);
    const n = A.ac.createBufferSource();
    n.buffer = b; n.loop = loopMode();
    n.connect(A.bufG);
    const at = when || A.ac.currentTime, d = b.duration;
    const off = ((offset % d) + d) % d;
    n.onended = () => { if (n === bufNode && !n.stopped) onTrackEnd(); };
    n.start(at, off);
    bufNode = n; bufActive = true; bufT0 = at; bufOff = off;
    return n;
  }
  function stopBuffer(keepActive) {
    if (bufNode) {
      bufOff = pos();
      bufNode.stopped = true;
      try { bufNode.stop(); } catch (e) { /* noop */ }
      bufNode.disconnect();
      bufNode = null;
    }
    if (!keepActive) bufActive = false;
  }
  // audio 要素で鳴っている途中に、読み込みが終わったら切れ目なしの再生へ乗り換える（50ms で重ねて切り替え）
  function switchToBuffer(my) {
    if (my !== seq || !playing || busy || bufActive || !curBuf() || !loopMode() || !A) return;
    const ac = A.ac, when = ac.currentTime + 0.06;
    startBuffer(el.currentTime + 0.06 * (el.playbackRate || 1), when);
    A.bufG.gain.cancelScheduledValues(ac.currentTime);
    A.bufG.gain.setValueAtTime(0, when); A.bufG.gain.linearRampToValueAtTime(1, when + 0.05);
    A.elG.gain.cancelScheduledValues(ac.currentTime);
    A.elG.gain.setValueAtTime(1, when); A.elG.gain.linearRampToValueAtTime(0, when + 0.05);
    setTimeout(() => {
      if (bufActive) el.pause();
      A.elG.gain.cancelScheduledValues(0); A.elG.gain.value = 1;
    }, 220);
  }
  // リピートの設定や棚の枚数が変わったとき
  function applyLoop() {
    const lm = loopMode();
    el.loop = lm;
    if (bufNode && bufNode.loop !== lm) {
      const p = pos();
      bufT0 = A.ac.currentTime; bufOff = p;
      bufNode.loop = lm; // ループをやめたら、最後まで鳴ってから次の曲へ
    }
    if (!lm) lockP = null;
    if (lm && cur >= 0) { const my = seq; decodeTrack(tracks[cur]).then(() => switchToBuffer(my)); }
  }

  const hasNext = (dir) => nextIndex(dir) >= 0;
  function rebuildOrder() {
    order = tracks.map((_, i) => i);
    if (prefs.shuffle) {
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      if (cur >= 0) { order.splice(order.indexOf(cur), 1); order.unshift(cur); }
    }
  }
  function nextIndex(dir) {
    if (!tracks.length) return -1;
    if (order.length !== tracks.length) rebuildOrder();
    const p0 = order.indexOf(cur);
    let p = p0 + dir;
    if (p >= order.length || p < 0) {
      if (prefs.repeat === 'off') return -1;
      p = (p + order.length) % order.length;
    }
    return order[p];
  }

  function cue(i) {
    stopBuffer();
    cur = i;
    lockP = null;
    const t = tracks[i];
    el.src = t.url;
    el.loop = loopMode();
    el.currentTime = 0;
    deck.progress = 0;
    deck.color = t.label;
    deck.sleeve = t.sleeve; deck.sleeveId++;
    if (loopMode()) decodeTrack(t);
    updateSession();
    renderCard(); renderList();
  }

  // 針を盤に落として鳴らしはじめる（タップの中で呼ぶこと：iPhone はタップの中でしか再生を始められない）
  async function needleDown(from) {
    const my = ++seq;
    const a = ensureAudio();
    const t = tracks[cur];
    playing = true; busy = true;
    deck.playing = true;
    const fromRest = deck.arm === 'rest';
    deck.arm = 'play'; deck.lift = true;
    const d = dur();
    deck.progress = loopMode() && lockP !== null ? lockP : d ? from / d : 0;
    fadeMusic(0, 0.02);
    el.loop = loopMode();
    const useBuf = !!(a && loopMode() && t.buffer);
    if (useBuf) {
      el.pause();
      stopBuffer();
      bufActive = true; bufOff = from;
    } else {
      stopBuffer();
      if (a) { a.elG.gain.cancelScheduledValues(0); a.elG.gain.value = 1; }
      try { el.playbackRate = 1; await el.play(); } catch (e) {
        if (my !== seq) return;
        playing = false; busy = false; deck.playing = false; deck.lift = true;
        toast('再生できませんでした。もう一度タップしてください');
        renderCard(); return;
      }
    }
    renderCard(); updateSession();
    await wait(fromRest ? 1100 : 450);
    if (my !== seq) return;
    deck.lift = false;
    await wait(420);
    if (my !== seq) return;
    sfx('drop');
    if (useBuf) {
      const now = a.ac.currentTime;
      a.bufG.gain.cancelScheduledValues(now); a.bufG.gain.setValueAtTime(1, now);
      const n = startBuffer(from);
      if (prefs.vinyl) { n.playbackRate.setValueAtTime(0.82, now); n.playbackRate.linearRampToValueAtTime(1, now + 0.42); }
    } else {
      try { el.currentTime = from; } catch (e) { /* noop */ }
      if (A && prefs.vinyl) rampRate(0.82, 1, 420);
    }
    if (A && prefs.vinyl) A.crackleG.gain.setTargetAtTime(0.12, A.ac.currentTime, 0.2);
    fadeMusic(1, A && prefs.vinyl ? 0.12 : 0.05);
    busy = false;
    if (!A) el.volume = 1;
    // まだ読み込み中だった曲は、読み込めしだい切れ目なしの再生へ乗り換える
    if (!useBuf && loopMode()) decodeTrack(t).then(() => switchToBuffer(my));
  }

  async function liftAndStop(toRest) {
    const my = ++seq;
    const wasPlaying = playing;
    playing = false; busy = true;
    deck.lift = true;
    if (wasPlaying) {
      sfx('lift');
      if (A && prefs.vinyl) {
        if (bufNode) { const now = A.ac.currentTime; bufNode.playbackRate.setValueAtTime(1, now); bufNode.playbackRate.linearRampToValueAtTime(0.5, now + 0.65); }
        else rampRate(1, 0.5, 650);
        fadeMusic(0, 0.22); A.crackleG.gain.setTargetAtTime(0, A.ac.currentTime, 0.15);
        await wait(650);
      } else { fadeMusic(0, 0.05); await wait(160); }
    }
    if (my !== seq) return;
    el.pause();
    stopBuffer(true);
    try { el.playbackRate = 1; } catch (e) { /* noop */ }
    deck.playing = false;
    if (toRest) { deck.arm = 'rest'; stopBuffer(); }
    busy = false;
    renderCard(); updateSession();
  }

  function play() {
    if (!tracks.length) { openPicker(); return; }
    if (cur < 0) cue(order.length ? order[0] : 0);
    needleDown(pos());
  }
  function pause() { liftAndStop(false); }
  function togglePlay() { if (playing) pause(); else play(); }

  // i 番目のレコードに替える（autoplay: 止まっていても鳴らす）
  async function go(i, autoplay) {
    if (i < 0 || i >= tracks.length) return;
    const my = ++seq;
    const was = playing;
    if (was) {
      deck.lift = true;
      sfx('lift');
      fadeMusic(0, 0.05);
      await wait(140);
      if (my !== seq) return;
    }
    el.pause();
    cue(i);
    if (was || autoplay) needleDown(0);
    else { playing = false; deck.playing = false; renderCard(); }
  }
  function next() { const i = nextIndex(1); if (i >= 0) go(i, false); }
  function prev() {
    if (pos() > 3 && cur >= 0) { go(cur, false); return; }
    const i = nextIndex(-1);
    if (i >= 0) go(i, false);
  }
  function seekTo(frac) {
    const d = dur();
    if (!d) return;
    const tt = clamp(frac, 0, 1) * d;
    if (bufActive) {
      if (bufNode && playing && !busy) {
        const now = A.ac.currentTime;
        A.bufG.gain.cancelScheduledValues(now);
        A.bufG.gain.setValueAtTime(0, now + 0.004); A.bufG.gain.linearRampToValueAtTime(1, now + 0.03);
        startBuffer(tt, now + 0.005);
      } else bufOff = tt;
    } else el.currentTime = tt;
    if (!loopMode()) deck.progress = tt / d;
  }

  // 曲の終わり：最後の溝でクリックが鳴ってから、次のレコードへ（ループ中はここに来ない）
  async function onTrackEnd() {
    const my = ++seq;
    if (loopMode()) {
      // 念のため：ループのはずが終わってしまったら、そのまま頭から回す
      if (bufActive && curBuf()) startBuffer(0); else { el.currentTime = 0; el.play().catch(() => {}); }
      busy = false;
      return;
    }
    busy = true;
    deck.progress = 1;
    stopBuffer();
    if (prefs.vinyl && A) {
      A.crackleG.gain.setTargetAtTime(0.16, A.ac.currentTime, 0.1);
      sfx('runout'); await wait(900); if (my !== seq) return;
      sfx('runout'); await wait(700); if (my !== seq) return;
    }
    const i = nextIndex(1);
    if (i < 0) { await liftAndStop(true); return; }
    deck.lift = true;
    el.pause();
    cue(i);
    needleDown(0);
  }
  el.addEventListener('ended', onTrackEnd);
  el.addEventListener('error', () => {
    if (!el.getAttribute('src') || cur < 0 || bufActive) return;
    const t = tracks[cur];
    toast(`「${t.title}」は再生できないファイルでした`);
    playing = false; busy = false; deck.playing = false; deck.lift = true;
    renderCard();
  });

  // ------------------------------------------------------------ files & tags
  const AUDIO_RE = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|webm|aif|aiff|caf|mp4|alac)$/i;
  const fileInput = $('file');
  function openPicker() { fileInput.value = ''; fileInput.click(); }
  fileInput.addEventListener('change', () => { if (fileInput.files.length) addFiles(fileInput.files); });

  function fromName(name) {
    let base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
    base = base.replace(/^\d{1,3}[\s.\-_]+/, '');
    const m = base.split(/\s+-\s+/);
    return m.length >= 2 ? { artist: m[0].trim(), title: m.slice(1).join(' - ').trim() } : { artist: '', title: base || name };
  }

  async function addFiles(list) {
    const files = [...list].filter((f) => (f.type && f.type.startsWith('audio/')) || AUDIO_RE.test(f.name));
    if (!files.length) { toast('音楽ファイルが見つかりませんでした'); return; }
    const first = tracks.length;
    for (const f of files) {
      const n = fromName(f.name);
      const t = { id: nextId++, file: f, url: URL.createObjectURL(f), title: n.title, artist: n.artist, album: '', duration: 0, cover: null };
      makeArt(t, null);
      tracks.push(t);
      readTags(f).then((meta) => applyMeta(t, meta)).catch(() => {});
    }
    rebuildOrder();
    toast(`${files.length} 枚のレコードを棚に入れました`);
    if (cur < 0) cue(prefs.shuffle ? order[0] : first);
    applyLoop();
    renderCard(); renderList();
    probeDurations();
    showCard(true);
  }

  async function applyMeta(t, meta) {
    if (!meta) return;
    if (meta.title) t.title = meta.title;
    if (meta.artist) t.artist = meta.artist;
    if (meta.album) t.album = meta.album;
    if (meta.pic) {
      t.cover = URL.createObjectURL(meta.pic);
      try {
        const img = await loadImage(t.cover);
        makeArt(t, img);
      } catch (e) { /* 画像が読めないときは自動生成のジャケットのまま */ }
    }
    const i = tracks.indexOf(t);
    if (i < 0) return;
    if (i === cur) { deck.color = t.label; deck.sleeve = t.sleeve; deck.sleeveId++; updateSession(); renderCard(); }
    renderList();
  }
  const loadImage = (url) => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });

  const dec = (bytes, enc) => {
    let s = '';
    try {
      if (enc === 1) s = new TextDecoder(bytes[0] === 0xfe ? 'utf-16be' : 'utf-16le').decode(bytes[0] === 0xff || bytes[0] === 0xfe ? bytes.subarray(2) : bytes);
      else if (enc === 2) s = new TextDecoder('utf-16be').decode(bytes);
      else if (enc === 3) s = new TextDecoder('utf-8').decode(bytes);
      else {
        // 古い日本語のタグは Shift_JIS のことが多い
        const high = bytes.some((b) => b > 0x7f);
        if (high) { try { s = new TextDecoder('shift_jis', { fatal: true }).decode(bytes); } catch (e) { s = new TextDecoder('windows-1252').decode(bytes); } }
        else s = new TextDecoder('windows-1252').decode(bytes);
      }
    } catch (e) { s = ''; }
    return s.replace(/\u0000+$/g, '').replace(/\u0000/g, ' ').trim();
  };
  const be = (b, o, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[o + i]; return v; };
  const ss = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

  async function readTags(file) {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return readID3(file, head);
    if (String.fromCharCode(head[4], head[5], head[6], head[7]) === 'ftyp') return readMP4(file);
    return null;
  }

  async function readID3(file, head) {
    const ver = head[3], flags = head[5], size = ss(head, 6);
    const buf = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
    const out = {};
    let p = 0;
    if (flags & 0x40 && ver >= 3) p += ver === 4 ? ss(buf, 0) : be(buf, 0, 4) + 4;
    const v2 = ver === 2;
    const hl = v2 ? 6 : 10;
    while (p + hl <= buf.length) {
      const id = String.fromCharCode(...buf.subarray(p, p + (v2 ? 3 : 4)));
      if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
      const fs = v2 ? be(buf, p + 3, 3) : ver === 4 ? ss(buf, p + 4) : be(buf, p + 4, 4);
      if (fs <= 0) break;
      const d = buf.subarray(p + hl, p + hl + fs);
      if (id === 'TIT2' || id === 'TT2') out.title = dec(d.subarray(1), d[0]);
      else if (id === 'TPE1' || id === 'TP1') out.artist = dec(d.subarray(1), d[0]);
      else if (id === 'TALB' || id === 'TAL') out.album = dec(d.subarray(1), d[0]);
      else if ((id === 'APIC' || id === 'PIC') && !out.pic) out.pic = picID3(d, v2);
      p += hl + fs;
    }
    return out;
  }
  function picID3(d, v2) {
    const enc = d[0];
    let i = 1, mime;
    if (v2) { const f = String.fromCharCode(d[1], d[2], d[3]).toLowerCase(); mime = f === 'png' ? 'image/png' : 'image/jpeg'; i = 4; }
    else { const s = i; while (i < d.length && d[i] !== 0) i++; mime = String.fromCharCode(...d.subarray(s, i)) || 'image/jpeg'; i++; if (!mime.includes('/')) mime = 'image/' + mime.toLowerCase(); }
    i++; // picture type
    if (enc === 1 || enc === 2) { while (i + 1 < d.length && !(d[i] === 0 && d[i + 1] === 0)) i += 2; i += 2; }
    else { while (i < d.length && d[i] !== 0) i++; i++; }
    return new Blob([d.slice(i)], { type: mime });
  }

  async function readMP4(file) {
    let off = 0;
    for (let guard = 0; guard < 64 && off + 8 <= file.size; guard++) {
      const h = new DataView(await file.slice(off, off + 16).arrayBuffer());
      let len = h.getUint32(0);
      const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
      if (len === 1) len = Number(h.getBigUint64(8)); else if (len === 0) len = file.size - off;
      if (len < 8) return null;
      if (type === 'moov') {
        if (len > 40 * 1024 * 1024) return null;
        return parseMoov(new Uint8Array(await file.slice(off, off + len).arrayBuffer()));
      }
      off += len;
    }
    return null;
  }
  function parseMoov(b) {
    const kids = (s, e) => {
      const out = [];
      while (s + 8 <= e) {
        const len = be(b, s, 4), type = String.fromCharCode(b[s + 4], b[s + 5], b[s + 6], b[s + 7]);
        if (len < 8 || s + len > e) break;
        out.push({ type, s: s + 8, e: s + len });
        s += len;
      }
      return out;
    };
    const find = (list, type) => list.find((k) => k.type === type);
    const moov = { s: 8, e: b.length };
    const udta = find(kids(moov.s, moov.e), 'udta');
    const meta = udta && find(kids(udta.s, udta.e), 'meta');
    const ilst = meta && find(kids(meta.s + 4, meta.e), 'ilst');
    if (!ilst) return null;
    const out = {};
    for (const it of kids(ilst.s, ilst.e)) {
      const data = find(kids(it.s, it.e), 'data');
      if (!data) continue;
      const kind = be(b, data.s, 4) & 0xffffff, payload = b.subarray(data.s + 8, data.e);
      if (it.type === '©nam') out.title = new TextDecoder('utf-8').decode(payload);
      else if (it.type === '©ART') out.artist = new TextDecoder('utf-8').decode(payload);
      else if (it.type === '©alb') out.album = new TextDecoder('utf-8').decode(payload);
      else if (it.type === 'covr') out.pic = new Blob([payload.slice()], { type: kind === 14 ? 'image/png' : 'image/jpeg' });
    }
    return out;
  }

  // ------------------------------------------------------------ jackets (ドット絵のジャケット)
  const PALS = [
    ['#2b1d3a', '#ff9e6d', '#ffd28a', '#6b4a8a'], ['#16263a', '#5fb3c9', '#e8d9b0', '#f07a6a'],
    ['#2a2a24', '#d9a441', '#efe6cf', '#7a8f5a'], ['#3a1d2b', '#e86a7a', '#f6c6a8', '#5a3a6a'],
    ['#1d2b2a', '#7ac9a8', '#f2e4c4', '#c96a4a'], ['#20203a', '#9a8cff', '#f0e6d2', '#ff8a5c'],
  ];
  const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
  function drawGenerated(c, seed) {
    const g = c.getContext('2d'), N = c.width, p = PALS[seed % PALS.length], style = (seed >>> 8) % 3;
    const BAY = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
    if (style === 0) {
      // 夕焼け
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const t = y / N, th = (BAY[(y & 3) * 4 + (x & 3)] + 0.5) / 16;
        g.fillStyle = t * 2 > th + 0.6 ? p[3] : p[0];
        if (t > 0.5) g.fillStyle = (t - 0.5) * 3 > th ? p[0] : p[3];
        g.fillRect(x, y, 1, 1);
      }
      g.fillStyle = p[1];
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const dx = x - N * 0.5 + 0.5, dy = y - N * 0.56 + 0.5;
        if (dx * dx + dy * dy < (N * 0.27) ** 2 && y < N * 0.62 && !(y > N * 0.42 && y % 3 === 0)) g.fillRect(x, y, 1, 1);
      }
      g.fillStyle = p[2]; g.fillRect(0, Math.round(N * 0.62), N, Math.max(1, N / 32));
    } else if (style === 1) {
      // スリーブからのぞくレコード
      g.fillStyle = p[2]; g.fillRect(0, 0, N, N);
      g.fillStyle = '#141218'; g.beginPath(); g.arc(N * 0.68, N * 0.42, N * 0.36, 0, 7); g.fill();
      g.fillStyle = p[1]; g.beginPath(); g.arc(N * 0.68, N * 0.42, N * 0.12, 0, 7); g.fill();
      g.fillStyle = p[0]; g.fillRect(0, 0, N * 0.5, N);
      g.fillStyle = p[3]; g.fillRect(N * 0.08, N * 0.72, N * 0.3, Math.max(1, N / 16));
      g.fillRect(N * 0.08, N * 0.8, N * 0.2, Math.max(1, N / 16));
    } else {
      // 幾何学
      g.fillStyle = p[2]; g.fillRect(0, 0, N, N);
      g.fillStyle = p[1]; g.beginPath(); g.moveTo(0, N); g.arc(0, N, N * 0.75, -Math.PI / 2, 0); g.fill();
      g.fillStyle = p[3]; g.fillRect(N * 0.55, N * 0.1, N * 0.34, N * 0.34);
      g.fillStyle = p[0]; g.beginPath(); g.arc(N * 0.72, N * 0.72, N * 0.12, 0, 7); g.fill();
    }
    return p[1];
  }
  function makeArt(t, img) {
    const art = document.createElement('canvas'); art.width = art.height = 32;
    const sl = document.createElement('canvas'); sl.width = sl.height = 16;
    let color;
    if (img) {
      const s = Math.min(img.naturalWidth, img.naturalHeight), sx = (img.naturalWidth - s) / 2, sy = (img.naturalHeight - s) / 2;
      for (const c of [art, sl]) { const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, sx, sy, s, s, 0, 0, c.width, c.height); }
      // レーベルの色：色相ごとに集計して、いちばん目立つ（多くて鮮やかな）色を選ぶ
      const d = sl.getContext('2d').getImageData(0, 0, 16, 16).data;
      const bins = Array.from({ length: 13 }, () => ({ r: 0, g: 0, b: 0, n: 0, s: 0 }));
      for (let i = 0; i < d.length; i += 4) {
        const R = d[i], G = d[i + 1], B = d[i + 2];
        const mx = Math.max(R, G, B), mn = Math.min(R, G, B), sat = mx ? (mx - mn) / mx : 0;
        let k = 12;
        if (sat > 0.2 && mx > 40) {
          let h = mx === R ? (G - B) / (mx - mn) : mx === G ? 2 + (B - R) / (mx - mn) : 4 + (R - G) / (mx - mn);
          h = (h * 60 + 360) % 360; k = Math.floor(h / 30);
        }
        const bn = bins[k]; bn.r += R; bn.g += G; bn.b += B; bn.n++; bn.s += sat;
      }
      let best = bins[12], score = -1;
      bins.forEach((bn, k) => {
        if (!bn.n) return;
        const sc = bn.n * Math.pow(bn.s / bn.n + (k === 12 ? 0.05 : 0.2), 1.5);
        if (sc > score) { score = sc; best = bn; }
      });
      let r = best.r / best.n, gg = best.g / best.n, b = best.b / best.n;
      const lum = 0.3 * r + 0.59 * gg + 0.11 * b;
      if (lum < 70) { const f = 70 / Math.max(1, lum); r *= f; gg *= f; b *= f; }
      color = `rgb(${Math.min(255, r) | 0},${Math.min(255, gg) | 0},${Math.min(255, b) | 0})`;
    } else {
      const seed = hash(t.title + t.artist + t.id);
      const hex = drawGenerated(art, seed), v = parseInt(hex.slice(1), 16);
      color = `rgb(${v >> 16},${(v >> 8) & 255},${v & 255})`;
      sl.getContext('2d').drawImage(art, 0, 0, 16, 16);
    }
    t.art = art; t.sleeve = sl; t.color = color;
    // 部屋の中のレーベルは、薄暗い部屋に合わせて少し暗くする
    const m = color.match(/\d+/g), hx = (c) => '#' + c.map((v) => Math.round(+v).toString(16).padStart(2, '0')).join('');
    t.label = m ? hx(m.slice(0, 3).map((v) => v * 0.62)) : color;
  }

  // ------------------------------------------------------------ durations
  let probing = false;
  const probe = (url) => new Promise((res) => {
    const a = new Audio(); let done = false;
    const fin = (v) => { if (done) return; done = true; a.removeAttribute('src'); try { a.load(); } catch (e) { /* noop */ } res(v); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => fin(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => fin(0);
    setTimeout(() => fin(0), 8000);
    a.src = url;
  });
  async function probeDurations() {
    if (probing) return;
    probing = true;
    for (const t of tracks.slice()) {
      if (t.duration || t.probed) continue;
      t.probed = true;
      t.duration = await probe(t.url);
      renderList();
      if (tracks[cur] === t) renderCard();
    }
    probing = false;
  }
  el.addEventListener('loadedmetadata', () => {
    const t = tracks[cur];
    if (t && isFinite(el.duration) && !bufActive) { t.duration = el.duration; renderList(); renderCard(); }
  });

  // ------------------------------------------------------------ media session（ロック画面の操作）
  function updateSession() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const t = tracks[cur];
    try {
      if (t && window.MediaMetadata) {
        let art = t.cover;
        if (!art) {
          const c = document.createElement('canvas'); c.width = c.height = 256;
          const g = c.getContext('2d'); g.imageSmoothingEnabled = false; g.drawImage(t.art, 0, 0, 256, 256);
          art = c.toDataURL('image/png');
        }
        ms.metadata = new MediaMetadata({ title: t.title, artist: t.artist || '雪の夜の窓', album: t.album || 'レコード棚', artwork: [{ src: art, sizes: '256x256' }] });
      }
      ms.playbackState = playing ? 'playing' : 'paused';
    } catch (e) { /* noop */ }
  }
  if (navigator.mediaSession) {
    const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch (e) { /* noop */ } };
    h('play', () => play()); h('pause', () => pause());
    h('nexttrack', () => next()); h('previoustrack', () => prev());
    h('seekto', (d) => { if (dur() && d.seekTime !== undefined) seekTo(d.seekTime / dur()); });
  }

  // ------------------------------------------------------------ UI
  const card = $('card'), titleEl = $('title'), artistEl = $('artist'), eyebrow = $('eyebrow');
  const artC = $('art'), seek = $('seek'), tCur = $('tCur'), tDur = $('tDur');
  const playBtn = $('playBtn'), shuffleBtn = $('shuffleBtn'), repeatBtn = $('repeatBtn');
  const crate = $('crate'), settingsEl = $('settings'), scrim = $('scrim'), list = $('list');

  function setMarquee(box, text) {
    const span = box.querySelector('span') || box.appendChild(document.createElement('span'));
    if (span.textContent === text) return;
    span.textContent = text;
    box.classList.remove('marquee');
    requestAnimationFrame(() => {
      const over = span.scrollWidth - box.clientWidth;
      if (over > 4) { box.style.setProperty('--dist', `-${over + 12}px`); box.style.setProperty('--dur', `${Math.max(6, over / 18 + 4)}s`); box.classList.add('marquee'); }
    });
  }

  function renderCard() {
    const t = tracks[cur];
    card.classList.toggle('empty', !tracks.length);
    if (!t) {
      eyebrow.textContent = 'NO RECORD';
      setMarquee(titleEl, 'レコードがありません');
      artistEl.textContent = '音楽ファイルを選んでください';
      const g = artC.getContext('2d'); g.clearRect(0, 0, 32, 32);
    } else {
      eyebrow.textContent = `33⅓ RPM ・ ${order.indexOf(cur) + 1} / ${tracks.length}`;
      setMarquee(titleEl, t.title);
      artistEl.textContent = [t.artist, t.album].filter(Boolean).join(' — ') || 'Unknown artist';
      const g = artC.getContext('2d'); g.imageSmoothingEnabled = false; g.clearRect(0, 0, 32, 32); g.drawImage(t.art, 0, 0);
    }
    setIcon(playBtn, playing ? 'pause' : 'play');
    playBtn.setAttribute('aria-label', playing ? '一時停止' : '再生');
    playBtn.classList.toggle('idle', !!t && !playing);
    shuffleBtn.setAttribute('aria-pressed', String(!!prefs.shuffle));
    repeatBtn.dataset.mode = prefs.repeat;
    repeatBtn.setAttribute('aria-pressed', String(prefs.repeat !== 'off'));
    repeatBtn.setAttribute('aria-label', { all: 'リピート：全曲', one: 'リピート：1曲', off: 'リピート：なし' }[prefs.repeat]);
    tDur.textContent = fmt(t ? dur() : 0);
    renderTicker();
  }

  function renderList() {
    $('crateCount').textContent = `${tracks.length} 枚`;
    list.innerHTML = '';
    if (!tracks.length) {
      const li = document.createElement('li'); li.className = 'none';
      li.textContent = 'まだ何も入っていません';
      list.appendChild(li);
      return;
    }
    tracks.forEach((t, i) => {
      const li = document.createElement('li');
      li.className = 'trk' + (i === cur ? ' on' : '') + (i === cur && playing ? ' spin' : '');
      const row = document.createElement('button'); row.className = 'row'; row.type = 'button';
      const mini = document.createElement('canvas'); mini.width = mini.height = 16; mini.className = 'mini';
      mini.getContext('2d').drawImage(t.sleeve, 0, 0);
      const no = document.createElement('span'); no.className = 'no'; no.textContent = String(i + 1).padStart(2, '0');
      const tx = document.createElement('span'); tx.className = 'tx';
      const b = document.createElement('b'); b.textContent = t.title;
      const sm = document.createElement('small'); sm.textContent = t.artist || '—';
      tx.append(b, sm);
      const du = document.createElement('span'); du.className = 'du'; du.textContent = t.duration ? fmt(t.duration) : '';
      row.append(no, mini, tx, du);
      row.addEventListener('click', () => { ensureAudio(); go(i, true); closeSheets(); });
      const rm = document.createElement('button'); rm.className = 'rm'; rm.type = 'button'; rm.setAttribute('aria-label', `「${t.title}」を棚から外す`);
      setIcon(rm, 'close');
      rm.addEventListener('click', () => removeTrack(i));
      li.append(row, rm);
      list.appendChild(li);
    });
  }

  function removeTrack(i) {
    const t = tracks[i];
    const wasCur = i === cur;
    if (wasCur) { seq++; el.pause(); stopBuffer(); fadeMusic(0, 0.02); playing = false; deck.playing = false; deck.lift = true; deck.arm = 'rest'; }
    tracks.splice(i, 1);
    URL.revokeObjectURL(t.url); if (t.cover) URL.revokeObjectURL(t.cover);
    if (i < cur) cur--;
    rebuildOrder();
    if (wasCur) {
      if (tracks.length) cue(Math.min(i, tracks.length - 1));
      else { cur = -1; el.removeAttribute('src'); el.load(); deck.color = null; deck.sleeve = null; deck.sleeveId++; }
    }
    applyLoop();
    renderCard(); renderList(); updateSession();
  }
  function clearAll() {
    seq++; el.pause(); stopBuffer(); fadeMusic(0, 0.02);
    playing = false; deck.playing = false; deck.lift = true; deck.arm = 'rest';
    tracks.splice(0).forEach((t) => { URL.revokeObjectURL(t.url); if (t.cover) URL.revokeObjectURL(t.cover); });
    cur = -1; el.removeAttribute('src'); el.load();
    deck.color = null; deck.sleeve = null; deck.sleeveId++;
    rebuildOrder(); renderCard(); renderList(); updateSession();
  }

  // 画面上部の曲名（パネルが隠れているあいだだけ出す。長い曲名はラジオの表示のように流れる）
  const ticker = $('ticker'), tkText = $('tkText');
  let tkTitle = null;
  function renderTicker() {
    const t = tracks[cur];
    const show = !!t && card.classList.contains('hidden') && !crate.classList.contains('open') && !settingsEl.classList.contains('open');
    ticker.classList.toggle('show', show);
    ticker.classList.toggle('paused', !playing);
    const title = t ? t.title : '';
    if (title === tkTitle) return;
    tkTitle = title;
    ticker.classList.remove('scroll');
    tkText.textContent = title;
    ticker.setAttribute('aria-label', title ? `再生中：${title}（タップで操作パネル）` : '操作パネルを出す');
    requestAnimationFrame(() => {
      const w = tkText.scrollWidth;
      if (w > screenEl.clientWidth - 56) {
        const gap = '\u3000\u3000\u3000';
        tkText.textContent = title + gap + title + gap;
        ticker.style.setProperty('--tdur', `${Math.max(8, (w + 40) / 22)}s`);
        ticker.classList.add('scroll');
      }
    });
  }
  ticker.addEventListener('click', () => showCard(true));

  // card の表示・自動で隠す
  let hideT = 0;
  function showCard(on) {
    card.classList.toggle('hidden', !on);
    clearTimeout(hideT);
    if (on) armHide();
    renderTicker();
  }
  function armHide() {
    clearTimeout(hideT);
    hideT = setTimeout(() => {
      if (tracks.length && playing && !crate.classList.contains('open') && !settingsEl.classList.contains('open')) { card.classList.add('hidden'); renderTicker(); }
      else armHide();
    }, 7000);
  }
  card.addEventListener('pointerdown', armHide);

  function openSheet(s) {
    closeSheets(true);
    s.classList.add('open'); s.setAttribute('aria-hidden', 'false');
    scrim.classList.add('on');
    if (s === crate) renderList();
    renderTicker();
  }
  function closeSheets(silent) {
    [crate, settingsEl].forEach((s) => { s.classList.remove('open'); s.setAttribute('aria-hidden', 'true'); });
    scrim.classList.remove('on');
    if (!silent) armHide();
    renderTicker();
  }
  scrim.addEventListener('click', () => closeSheets());
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closeSheets()));

  playBtn.addEventListener('click', () => { ensureAudio(); togglePlay(); });
  $('nextBtn').addEventListener('click', () => { ensureAudio(); next(); });
  $('prevBtn').addEventListener('click', () => { ensureAudio(); prev(); });
  shuffleBtn.addEventListener('click', () => { prefs.shuffle = prefs.shuffle ? 0 : 1; rebuildOrder(); savePrefs(); renderCard(); toast(prefs.shuffle ? 'シャッフル：オン' : 'シャッフル：オフ'); });
  repeatBtn.addEventListener('click', () => {
    prefs.repeat = { all: 'one', one: 'off', off: 'all' }[prefs.repeat];
    savePrefs(); applyLoop(); renderCard();
    toast({ all: 'リピート：全曲', one: 'リピート：1曲', off: 'リピート：なし' }[prefs.repeat]);
  });
  $('crateBtn').addEventListener('click', () => openSheet(crate));
  $('artBtn').addEventListener('click', () => openSheet(crate));
  $('setBtn').addEventListener('click', () => openSheet(settingsEl));
  $('addBtn').addEventListener('click', openPicker);
  $('addMore').addEventListener('click', openPicker);
  $('clearAll').addEventListener('click', () => { if (tracks.length) clearAll(); });

  let seeking = false;
  seek.addEventListener('input', () => {
    seeking = true;
    const f = seek.value / 1000;
    seek.style.setProperty('--p', `${f * 100}%`);
    tCur.textContent = fmt(f * dur());
  });
  seek.addEventListener('change', () => { seekTo(seek.value / 1000); seeking = false; });

  // 設定
  function refreshSeg() {
    const vals = { snow: Scene.snow, ambient: prefs.ambient, vinyl: prefs.vinyl };
    document.querySelectorAll('.seg').forEach((seg) => {
      seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.v === vals[seg.dataset.key])));
    });
  }
  settingsEl.addEventListener('click', (e) => {
    const b = e.target.closest('.seg button');
    if (!b) return;
    const key = b.closest('.seg').dataset.key, v = +b.dataset.v;
    if (key === 'snow') { Scene.setSnow(v); applyAmbient(); }
    if (key === 'ambient') { prefs.ambient = v; ensureAudio(); applyAmbient(); }
    if (key === 'vinyl') { prefs.vinyl = v; savePrefs(); applyVinyl(); }
    refreshSeg();
  });
  const fsBtn = $('fs'), fsT = document.documentElement;
  if (!(fsT.requestFullscreen || fsT.webkitRequestFullscreen)) fsBtn.hidden = true;
  fsBtn.addEventListener('click', () => {
    const d = document;
    if (d.fullscreenElement || d.webkitFullscreenElement) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
    else (fsT.requestFullscreen || fsT.webkitRequestFullscreen).call(fsT);
  });

  // 画面のタップ：レコードプレーヤー → 再生/一時停止、ジャケット → 棚、それ以外 → 操作パネルの表示切り替え
  screenEl.addEventListener('click', (e) => {
    if (e.target.closest('#card, .sheet, #scrim, #toast, #ticker')) return;
    Scene.wake();
    const hit = Scene.hit(e.clientX, e.clientY);
    if (hit === 'deck') { ensureAudio(); if (tracks.length) { togglePlay(); showCard(true); } else openPicker(); return; }
    if (hit === 'sleeve') { openSheet(crate); return; }
    if (!tracks.length) { showCard(true); return; }
    showCard(card.classList.contains('hidden'));
  });

  // キーボード（PC）
  document.addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('input, textarea')) { if (e.key !== ' ') return; }
    if (e.key === ' ') { e.preventDefault(); ensureAudio(); togglePlay(); showCard(true); }
    else if (e.key === 'ArrowRight' && !e.shiftKey && dur()) { seekTo(Math.min(dur() - 0.5, pos() + 5) / dur()); }
    else if (e.key === 'ArrowLeft' && !e.shiftKey && dur()) { seekTo(Math.max(0, pos() - 5) / dur()); }
    else if (e.key === 'n' || (e.key === 'ArrowRight' && e.shiftKey)) { ensureAudio(); next(); showCard(true); }
    else if (e.key === 'p' || (e.key === 'ArrowLeft' && e.shiftKey)) { ensureAudio(); prev(); showCard(true); }
    else if (e.key === 'Escape') closeSheets();
  });

  // ドラッグ＆ドロップ（PC）
  const drop = $('drop');
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; drop.classList.add('on'); });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) drop.classList.remove('on'); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0; drop.classList.remove('on');
    addFiles(e.dataTransfer.files);
  });

  // トースト
  const toastEl = $('toast');
  let toastT = 0;
  function toast(msg) {
    toastEl.textContent = msg; toastEl.classList.add('on');
    clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('on'), 2600);
  }

  // ------------------------------------------------------------ per-frame（進み具合・音の大きさを部屋に伝える）
  let lvl = 0, lvlMax = 0.25, lastUi = 0;
  function tick(now) {
    requestAnimationFrame(tick);
    if (cur >= 0 && !busy) {
      // ループ中は同じ溝を回り続ける（アームは止めたまま）
      if (loopMode()) { if (lockP === null) lockP = deck.progress; deck.progress = lockP; }
      else if (dur()) deck.progress = pos() / dur();
    }
    let raw = 0;
    if (A && playing) {
      A.analyser.getByteFrequencyData(A.data);
      for (let i = 1; i < 10; i++) raw += A.data[i];
      raw /= 9 * 255;
    }
    lvlMax = Math.max(lvlMax * 0.997, raw, 0.15);
    const target = raw / lvlMax;
    lvl += (target - lvl) * (target > lvl ? 0.5 : 0.08);
    deck.level = playing ? lvl : deck.level * 0.95;
    if (now - lastUi > 200) {
      lastUi = now;
      if (!seeking && cur >= 0) {
        const d = dur(), p = pos(), f = d ? p / d : 0;
        seek.value = Math.round(f * 1000);
        seek.style.setProperty('--p', `${f * 100}%`);
        tCur.textContent = fmt(p);
      }
      const d2 = dur();
      if (navigator.mediaSession && navigator.mediaSession.setPositionState && d2 && isFinite(d2)) {
        try { navigator.mediaSession.setPositionState({ duration: d2, position: Math.min(pos(), d2), playbackRate: 1 }); } catch (e) { /* noop */ }
      }
    }
  }
  requestAnimationFrame(tick);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && A && playing) A.ac.resume().catch(() => {}); });

  rebuildOrder();
  renderCard(); renderList(); refreshSeg();
  showCard(true);
  window.__player = { addFiles, get tracks() { return tracks; }, get cur() { return cur; }, play, pause, next, prev, seekTo, el, pos, dur, get bufActive() { return bufActive; }, get loop() { return loopMode(); }, get seq() { return seq; }, get bufLoop() { return !!(bufNode && bufNode.loop); } };
})();
