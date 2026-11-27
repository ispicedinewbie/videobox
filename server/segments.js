'use strict';
// Détection du générique de début et de fin des épisodes, enregistrée dans segments.json (dossier des visuels).
// Les fichiers vidéo ne sont jamais modifiés.
//  1. Chapitres du fichier nommés « Intro », « Opening », « Générique », « Credits »… s'il y en a.
//  2. Sinon, comparaison du son avec les épisodes voisins de la même saison : le générique est le passage
//     de plus de 15 s que deux épisodes ont en commun (au début pour l'ouverture, à la fin pour le générique de fin).
// Temps en secondes depuis le début du fichier.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Worker } = require('worker_threads');

// Version de l'analyse : une version plus récente refait les épisodes analysés avant elle.
const VERSION = 1;
const RATE = 8000;
const WIN = 2048;
const HOP = 800;
const STEP = HOP / RATE; // 0,1 s par empreinte
// Début analysé (au plus 40 % de l'épisode) et fin analysée (au plus 35 %).
const HEAD_SECONDS = 600;
const TAIL_SECONDS = 360;
const LIMITS = { intro: [15, 180], credits: [15, 300] };
// Deux empreintes « pareilles » : au plus 10 bits différents sur 32.
const MAX_BITS = 10;
// Trous tolérés dans un passage commun (bruit, réencodage) et part minimale d'empreintes pareilles.
const MAX_GAP = 15;
const MIN_DENSITY = 0.6;
const ERROR_RETRY_MS = 3600 * 1000;
const PREEMPT = new Error('préemption');

const INTRO_CHAPTER = /^(intro|introduction|opening|op|ouverture|g[ée]n[ée]rique( de d[ée]but| d'ouverture)?|opening credits|title sequence)\b/i;
const CREDITS_CHAPTER = /^(credits|end credits|ending|ed|outro|g[ée]n[ée]rique de fin|fin)\b/i;

/* ---------- Empreinte du son ----------
   Énergie de 33 bandes de fréquence (300 à 3 000 Hz) toutes les 0,1 s. Chaque bit dit si l'écart entre deux
   bandes voisines grandit ou diminue d'un instant au suivant : 32 bits par instant, peu sensibles au volume
   et à la compression (méthode de Haitsma et Kalker). */

const BANDS = 33;
const fft = (() => {
  const n = WIN;
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos(2 * Math.PI * i / n);
    sin[i] = -Math.sin(2 * Math.PI * i / n);
  }
  const window = new Float64Array(n);
  for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  // Spectre de puissance de samples[start .. start + n].
  return (samples, start, power) => {
    for (let i = 0; i < n; i++) {
      re[rev[i]] = samples[start + i] * window[i];
      im[rev[i]] = 0;
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < half; j++) {
          const k = j * step;
          const a = i + j;
          const b = a + half;
          const tr = re[b] * cos[k] - im[b] * sin[k];
          const ti = re[b] * sin[k] + im[b] * cos[k];
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    for (let i = 0; i < n / 2; i++) power[i] = re[i] * re[i] + im[i] * im[i];
  };
})();

// Limites des bandes (en cases du spectre), espacées régulièrement sur une échelle logarithmique.
const EDGES = (() => {
  const edges = [];
  for (let b = 0; b <= BANDS; b++) edges.push(Math.round(300 * Math.pow(3000 / 300, b / BANDS) * WIN / RATE));
  return edges;
})();

// samples : Int16Array à RATE Hz. Renvoie { hashes, loud } : une empreinte et un indicateur « son audible » par 0,1 s.
function fingerprint(samples) {
  const frames = Math.max(0, Math.floor((samples.length - WIN) / HOP) + 1);
  const hashes = new Uint32Array(frames);
  const loud = new Uint8Array(frames);
  const power = new Float64Array(WIN / 2);
  let prev = new Float64Array(BANDS);
  let cur = new Float64Array(BANDS);
  for (let f = 0; f < frames; f++) {
    fft(samples, f * HOP, power);
    let total = 0;
    for (let b = 0; b < BANDS; b++) {
      let e = 0;
      for (let k = EDGES[b]; k < Math.max(EDGES[b + 1], EDGES[b] + 1); k++) e += power[k];
      cur[b] = e;
      total += e;
    }
    // Silence (fondu au noir, coupure) : il se ressemble d'un épisode à l'autre sans être le générique.
    loud[f] = total / (WIN * WIN) > 50 ? 1 : 0;
    let h = 0;
    if (f > 0) {
      for (let b = 0; b < 32; b++) {
        if ((cur[b] - cur[b + 1]) - (prev[b] - prev[b + 1]) > 0) h |= 1 << b;
      }
    }
    hashes[f] = h >>> 0;
    const t = prev; prev = cur; cur = t;
  }
  return { hashes, loud };
}

function bits(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

// Plus long passage commun aux deux empreintes, en essayant tous les décalages entre elles.
// Renvoie { a: [début, fin], b: [début, fin] } en nombre d'empreintes, ou null.
function longestCommon(A, B, minFrames) {
  const ha = A.hashes, hb = B.hashes, la = A.loud, lb = B.loud;
  let best = null;
  let bestLen = minFrames - 1;
  for (let shift = -(ha.length - 1); shift < hb.length; shift++) {
    const i0 = Math.max(0, -shift);
    const i1 = Math.min(ha.length, hb.length - shift);
    if (i1 - i0 <= bestLen) continue;
    let start = -1, last = -1, good = 0;
    const close = () => {
      const len = last - start + 1;
      if (start >= 0 && len > bestLen && good / len >= MIN_DENSITY) {
        bestLen = len;
        best = { a: [start, last + 1], b: [start + shift, last + 1 + shift] };
      }
    };
    for (let i = i0; i < i1; i++) {
      const j = i + shift;
      if (!(la[i] && lb[j] && bits(ha[i] ^ hb[j]) <= MAX_BITS)) continue;
      if (start >= 0 && i - last > MAX_GAP) { close(); start = -1; }
      if (start < 0) { start = i; good = 0; }
      last = i;
      good++;
    }
    close();
  }
  return best;
}

/* ---------- Lecture du son et des chapitres ---------- */

function collect(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // Priorité basse : la lecture sur la TV passe avant.
    try { os.setPriority(child.pid, 15); } catch (e) { /* processus déjà terminé */ }
    const chunks = [];
    let err = '';
    child.stdout.on('data', c => chunks.push(c));
    child.stderr.on('data', d => { if (err.length < 2000) err += d; });
    child.on('error', reject);
    child.on('close', code => code ? reject(new Error(err.trim().split('\n').pop() || 'ffmpeg code ' + code)) : resolve(Buffer.concat(chunks)));
  });
}

module.exports.createSegments = function createSegments(options) {
  const dir = options.dir;
  const indexPath = path.join(dir, 'segments.json');
  const ffmpeg = options.ffmpeg;
  const ffprobe = options.ffprobe;
  let index = {};
  // Une tâche par saison : { key, label, eps: [{ id, path, size, mtime }], todo: Set d'ids, priority }.
  const queue = [];
  const queuedKeys = new Map();
  let working = false;
  let currentLabel = '';
  let paused = false;
  let done = 0;
  let total = 0;
  let saveTimer = null;
  // Pause demandée dans l'administration (retenue après un redémarrage par le serveur, via onPause).
  let stopped = !!options.paused;
  let worker = null;
  let nextCall = 0;
  const calls = new Map();

  try {
    index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (e) {
    index = {};
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fsp.mkdir(dir, { recursive: true })
        .then(() => fsp.writeFile(indexPath + '.tmp', JSON.stringify(index, null, 1)))
        .then(() => fsp.rename(indexPath + '.tmp', indexPath))
        .catch(e => console.error('Génériques non enregistrés :', e.message));
    }, 1000);
  }

  // Résultat encore valable : même fichier (taille et date) et même version de l'analyse.
  function fresh(ep) {
    const e = index[ep.id];
    if (!e || e.size !== ep.size || e.mtime !== ep.mtime || e.v !== VERSION) return false;
    return !e.error || Date.now() - e.at < ERROR_RETRY_MS;
  }

  // Après chaque lecture des dossiers : les saisons qui ont des épisodes nouveaux ou modifiés sont mises en file.
  // seasons : [{ key, label, eps: [{ id, path, size, mtime }] }], dans l'ordre des épisodes.
  function attach(seasons) {
    seasons.forEach(season => {
      const todo = new Set(season.eps.filter(ep => !fresh(ep)).map(ep => ep.id));
      if (!todo.size) return;
      const queued = queuedKeys.get(season.key);
      // Saison en cours d'analyse : les nouveaux épisodes passent dans une nouvelle tâche.
      if (queued && queued !== working) {
        queued.eps = season.eps;
        todo.forEach(id => { if (!queued.todo.has(id)) { queued.todo.add(id); total++; } });
        return;
      }
      const job = Object.assign({}, season, { todo, priority: false });
      queuedKeys.set(season.key, job);
      queue.push(job);
      total += todo.size;
    });
    work();
  }

  // Épisode lancé sur la TV sans générique connu : sa saison passe en tête de file, même pendant la lecture.
  function prioritize(id) {
    if (working && working.todo.has(id)) {
      working.priority = true;
      return true;
    }
    const i = queue.findIndex(job => job.todo.has(id));
    if (i === -1) return false;
    const job = queue.splice(i, 1)[0];
    job.priority = true;
    queue.unshift(job);
    work();
    return true;
  }

  function pending(id) {
    return queue.some(job => job.todo.has(id)) || (working && working.todo.has(id));
  }

  // Générique connu pour cet épisode, ou null. file : { size, mtime } du fichier actuel.
  function get(id, file) {
    const e = index[id];
    if (!e || e.error || (file && (e.size !== file.size || e.mtime !== file.mtime))) return null;
    const pick = s => s ? { start: s.start, end: s.end } : null;
    return { intro: pick(e.intro), credits: pick(e.credits) };
  }

  function status() {
    const t = { analyzed: 0, intros: 0, credits: 0 };
    Object.keys(index).forEach(id => {
      const e = index[id];
      if (e.error) return;
      t.analyzed++;
      if (e.intro) t.intros++;
      if (e.credits) t.credits++;
    });
    const running = queue.length || working;
    return Object.assign(t, {
      stopped,
      progress: running ? { done, total, current: currentLabel, paused: paused && !stopped } : null
    });
  }

  // Calcul confié au fil à part (créé au premier besoin, recréé s'il s'arrête).
  function compute(message, transfer) {
    if (!worker) {
      worker = new Worker(path.join(__dirname, 'segments-worker.js'));
      worker.unref();
      worker.on('message', m => {
        const call = calls.get(m.id);
        if (!call) return;
        calls.delete(m.id);
        if (m.error) call.reject(new Error(m.error));
        else call.resolve(m.result);
      });
      const fail = e => {
        worker = null;
        calls.forEach(c => c.reject(e instanceof Error ? e : new Error('Calcul interrompu')));
        calls.clear();
      };
      worker.on('error', fail);
      worker.on('exit', fail);
    }
    const id = ++nextCall;
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      worker.postMessage(Object.assign({ id }, message), transfer || []);
    });
  }

  // Pause demandée dans l'administration : l'épisode en cours termine son étape, puis tout attend.
  // Pendant une lecture sur la TV, l'analyse attend aussi, sauf pour la saison de l'épisode regardé.
  // Une saison en attente cède sa place à celle-ci (PREEMPT), et reprend ensuite où elle en était.
  async function waitIdle(job) {
    for (;;) {
      if (!job.priority && queue[0] && queue[0].priority) throw PREEMPT;
      if (!stopped && (job.priority || !options.busy())) break;
      paused = true;
      await new Promise(r => setTimeout(r, 1000));
    }
    paused = false;
  }

  function setPaused(value) {
    stopped = !!value;
    console.log('Analyse des génériques ' + (stopped ? 'mise en pause' : 'reprise'));
  }

  async function chapters(file) {
    const out = await collect(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_chapters', file]);
    const list = (JSON.parse(out.toString()).chapters || []).map(c => ({
      start: Number(c.start_time), end: Number(c.end_time), title: String((c.tags && c.tags.title) || '').trim()
    }));
    const find = (re, other) => list.find(c => re.test(c.title) && !(other && other.test(c.title)) && c.end > c.start);
    const round = c => c ? { start: Math.round(c.start * 10) / 10, end: Math.round(c.end * 10) / 10, source: 'chapitres' } : null;
    return { intro: round(find(INTRO_CHAPTER, CREDITS_CHAPTER)), credits: round(find(CREDITS_CHAPTER)) };
  }

  // Son mono 8 kHz de [from, from + length] secondes, de la piste audio principale.
  async function audio(file, info, from, length) {
    const args = ['-hide_banner', '-v', 'error', '-nostdin'];
    if (from > 0) args.push('-ss', from.toFixed(2));
    args.push('-i', file, '-t', length.toFixed(2), '-map', '0:' + info.audio.index, '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1');
    const buf = await collect(ffmpeg, args);
    // Copie à part (nombre pair d'octets), transmise au fil de calcul sans nouvelle copie.
    const samples = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - buf.length % 2);
    return compute({ op: 'fp', buf: samples }, [samples]);
  }

  // Empreintes du début et de la fin d'un épisode, gardées le temps d'analyser la saison.
  async function prints(ep, cache, job) {
    if (cache.has(ep.id)) return cache.get(ep.id);
    await waitIdle(job);
    const info = await options.probe(ep.path);
    if (!info.audio || !info.duration) {
      cache.set(ep.id, null);
      return null;
    }
    const d = info.duration;
    const head = Math.min(HEAD_SECONDS, d * 0.4);
    const tailStart = Math.max(d - TAIL_SECONDS, d * 0.65);
    const result = {
      duration: d,
      head: await audio(ep.path, info, 0, head),
      tailStart,
      tail: await audio(ep.path, info, tailStart, d - tailStart)
    };
    cache.set(ep.id, result);
    return result;
  }

  // Générique trouvé en comparant l'épisode à ses voisins : le passage commun le plus long.
  async function compare(kind, mine, others) {
    const [min, max] = LIMITS[kind];
    const part = kind === 'intro' ? 'head' : 'tail';
    let best = null;
    for (const other of others) {
      if (!other) continue;
      const hit = await compute({ op: 'cmp', a: mine[part], b: other[part], min: Math.round(min / STEP) });
      if (!hit) continue;
      const offset = kind === 'intro' ? 0 : mine.tailStart;
      let start = offset + hit.a[0] * STEP;
      let end = offset + hit.a[1] * STEP + (WIN / RATE - STEP);
      // Générique de fin qui va jusqu'au bout du fichier.
      if (kind === 'credits' && mine.duration - end < 5) end = mine.duration;
      if (end - start < min || end - start > max) continue;
      if (!best || end - start > best.end - best.start) best = { start, end };
    }
    return best ? { start: Math.round(best.start * 10) / 10, end: Math.round(best.end * 10) / 10, source: 'comparaison' } : null;
  }

  async function analyzeSeason(job) {
    const cache = new Map();
    const eps = job.eps;
    for (let i = 0; i < eps.length; i++) {
      const ep = eps[i];
      if (!job.todo.has(ep.id)) continue;
      const began = Date.now();
      try {
        await fsp.access(ep.path);
      } catch (e) {
        // Disque débranché ou fichier déplacé : rien n'est enregistré, l'épisode sera repris à la prochaine lecture des dossiers.
        job.todo.delete(ep.id);
        done++;
        continue;
      }
      try {
        await waitIdle(job);
        const entry = { size: ep.size, mtime: ep.mtime, v: VERSION, at: Date.now() };
        const fromChapters = await chapters(ep.path).catch(() => ({ intro: null, credits: null }));
        entry.intro = fromChapters.intro;
        entry.credits = fromChapters.credits;
        if (!entry.intro || !entry.credits) {
          const mine = await prints(ep, cache, job);
          // Voisins : l'épisode d'avant et celui d'après ; à défaut, les deux suivants ou les deux précédents.
          const near = [eps[i - 1], eps[i + 1]].filter(Boolean);
          if (near.length < 2) near.push(eps[i + 2] || eps[i - 2]);
          const others = [];
          for (const n of near.filter(Boolean)) {
            try {
              others.push(await prints(n, cache, job));
            } catch (e) {
              if (e === PREEMPT) throw e;
              /* voisin illisible */
            }
          }
          if (mine && !entry.intro) entry.intro = await compare('intro', mine, others);
          if (mine && !entry.credits) entry.credits = await compare('credits', mine, others);
        }
        index[ep.id] = entry;
        const show = s => s ? Math.round(s.start) + '–' + Math.round(s.end) + ' s' : 'non trouvé';
        console.log('Génériques :', path.basename(ep.path), '› début ' + show(entry.intro) + ', fin ' + show(entry.credits),
          '(' + ((Date.now() - began) / 1000).toFixed(1) + ' s)');
      } catch (e) {
        if (e === PREEMPT) throw e;
        console.error('Génériques non analysés :', ep.path, e.message);
        index[ep.id] = { size: ep.size, mtime: ep.mtime, v: VERSION, at: Date.now(), error: e.message };
      }
      job.todo.delete(ep.id);
      done++;
      save();
    }
  }

  async function work() {
    if (working) return;
    while (queue.length) {
      const job = queue.shift();
      working = job;
      currentLabel = job.label;
      try {
        await analyzeSeason(job);
      } catch (e) {
        if (e === PREEMPT) {
          queue.splice(1, 0, job);
          continue;
        }
        console.error('Analyse des génériques interrompue :', job.label, e.message);
      }
      if (queuedKeys.get(job.key) === job) queuedKeys.delete(job.key);
    }
    working = false;
    currentLabel = '';
    done = 0;
    total = 0;
  }

  return { attach, prioritize, pending, get, status, setPaused };
};

module.exports.fingerprint = fingerprint;
module.exports.longestCommon = longestCommon;
