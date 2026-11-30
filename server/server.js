'use strict';
// Serveur de VidéoBox (vidéothèque de la maison), sans dépendance.
// Il ne lit QUE les dossiers déclarés manuellement dans la page /admin.
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { execFile, spawn } = require('child_process');
const { createVisuals } = require('./visuals');
const { createSegments } = require('./segments');
const { createAccess, isRemote, clientIp, allowedPath } = require('./access');
const { createHttps } = require('./https');

const CONFIG_PATH = process.env.VIDEOTHEQUE_CONFIG || path.join(__dirname, 'config.json');
const PORT = Number(process.env.PORT) || 8765;
const ADMIN_HTML = path.join(__dirname, 'admin.html');
// Aperçu de l'application TV dans un navigateur : http://localhost:8765/tv/ (seulement ces fichiers).
const TV_APP_DIR = path.join(__dirname, '..', 'tv-app');
const TV_APP_FILES = {
  'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'sounds.js': 'text/javascript; charset=utf-8', 'style.css': 'text/css; charset=utf-8',
  'icon.png': 'image/png', 'largeIcon.png': 'image/png', 'fredoka-600.woff': 'font/woff'
};
const CACHE_MS = 60 * 1000;
// Dossier où macOS monte les disques externes et les partages réseau.
const VOLUMES_DIR = process.env.VIDEOTHEQUE_VOLUMES || '/Volumes';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';

const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg'
};
const SUB_FILES = ['.srt', '.vtt', '.ass', '.ssa'];
const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

function loadConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      directories: Array.isArray(parsed.directories) ? parsed.directories : [],
      tmdbKey: typeof parsed.tmdbKey === 'string' ? parsed.tmdbKey : '',
      visualsDir: typeof parsed.visualsDir === 'string' ? parsed.visualsDir : '',
      access: parsed.access && typeof parsed.access === 'object' ? parsed.access : undefined,
      segmentsPaused: parsed.segmentsPaused === true,
      https: parsed.https && typeof parsed.https === 'object' ? parsed.https : undefined
    };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('config.json illisible :', e.message);
    return { directories: [], tmdbKey: '', visualsDir: '' };
  }
}
let config = loadConfig();
// Accès depuis Internet : réglages gardés dans config.json (code chiffré, jetons des appareils connectés).
const access = createAccess({ get: () => config.access, set: a => { config.access = a; saveConfig(); } });
// Relais HTTPS (Caddy), lancé par le serveur si un nom est réglé dans l'administration.
const https = createHttps({
  file: path.join(path.dirname(CONFIG_PATH), 'Caddyfile'),
  port: PORT,
  get: () => config.https,
  set: h => { config.https = h; saveConfig(); }
});
// Application Mac : visuels rangés avec les réglages (VIDEOTHEQUE_VISUALS) ; sinon dans le dossier du projet.
const VISUALS_DIR = path.resolve(config.visualsDir || process.env.VIDEOTHEQUE_VISUALS || path.join(__dirname, '..', 'visuels'));

function saveConfig() {
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
  fs.renameSync(tmp, CONFIG_PATH);
}

function cleanTitle(fileBase, allowEmpty) {
  const junk = /\b(480p|576p|720p|1080p|2160p|4k|uhd|hdr|x264|x265|h264|h265|hevc|xvid|bluray|blu-ray|brrip|bdrip|webrip|web-dl|web|dvdrip|hdtv|multi|french|truefrench|vff|vfi|vostfr|vostf|vost|vf2?|proper|repack)\b.*$/i;
  let t = fileBase.replace(/[._]+/g, ' ').replace(junk, '').replace(/[\s\-[(]+$/, '').trim();
  const year = t.match(/^(.*\S)\s+\(?((?:19|20)\d{2})\)?$/);
  if (year) t = year[1] + ' (' + year[2] + ')';
  return t || (allowEmpty ? '' : fileBase);
}

function findPoster(dir, base, names) {
  const candidates = [base, 'poster', 'folder', 'cover'];
  for (const c of candidates) {
    for (const ext of Object.keys(IMAGE_TYPES)) {
      if (names.has(c + ext)) return path.join(dir, c + ext);
    }
  }
  return null;
}

// Numéro d'épisode lu dans le nom : S01E02, 1x02, Episode 12, « 001 … », « Ma Serie - 012 ».
// strong = la saison est indiquée, show = nom de la série écrit avant le numéro.
function episodeInfo(base) {
  const year = n => /^(19|20)\d{2}$/.test(n);
  let m = /^(.*?)[\s._-]*\bS(\d{1,2})[\s._-]?E(\d{1,4})(?:[\s._-]?E\d{1,4})?(.*)$/i.exec(base);
  if (m) return { show: m[1], season: Number(m[2]), ep: Number(m[3]), rest: m[4], strong: true };
  m = /^(.*?)[\s._-]*\b(\d{1,2})x(\d{2,3})\b(.*)$/i.exec(base);
  if (m) return { show: m[1], season: Number(m[2]), ep: Number(m[3]), rest: m[4], strong: true };
  m = /^(.*?)[\s._-]*\b(?:ep|episode|épisode|e)[\s._-]?(\d{1,4})\b(.*)$/i.exec(base);
  if (m) return { show: m[1], season: null, ep: Number(m[2]), rest: m[3], strong: false };
  m = /^(\d{1,4})(?:[\s._-]+(.*))?$/.exec(base);
  if (m && !year(m[1])) return { show: '', season: null, ep: Number(m[1]), rest: m[2] || '', strong: false };
  m = /^(.*?)[\s._]+-[\s._]+(\d{1,4})\b(.*)$/.exec(base);
  if (m && !year(m[2])) return { show: m[1], season: null, ep: Number(m[2]), rest: m[3], strong: false };
  // « Death Note 01 Renaissance » : moins sûr (« Toy Story 2 » aussi), d'où weak.
  m = /^(.*?[^\d\s._-])[\s._-]+(\d{1,3})(?:[\s._-]+(.*))?$/.exec(base);
  if (m && !/^\(?(19|20)\d{2}\)?$/.test((m[3] || '').trim())) {
    return { show: m[1], season: null, ep: Number(m[2]), rest: m[3] || '', strong: false, weak: true };
  }
  return null;
}

// Dossier de saison : « Saison 2 », « Arcane S01 », « [S02] Demon Slayer … », « L'Attaque des Titans - Saison 3 »
// (season = numéro, show = nom de la série écrit autour), ou de découpage : « Volume 01 », « 31-60 » (season = null).
function seasonInfo(name) {
  const n = name.trim();
  if (/^(specials?|spéciaux|sp[ée]cial|ova|oav)$/i.test(n)) return { season: 0, show: '' };
  const m = /^(.*?)[\s._\-–[(]*\b(?:saison|season|staffel|temporada)[\s._-]*(\d{1,2})\b[\])]?(.*)$/i.exec(n) ||
    /^(.*?)[\s._\-–[(]*\bS(\d{1,2})\b(?![\s._-]?E\d)[\])]?(.*)$/i.exec(n);
  if (m) return { season: Number(m[2]), show: (m[1].trim() || m[3].replace(/^[\s._\-–\])]+/, '')).trim() };
  if (/^(?:vol(?:ume)?\.?|tome|part(?:ie)?|dis[ck]|disque|cd)[\s._-]*\d{1,3}$/i.test(n) || /^\d{1,4}\s*[-–à]\s*\d{1,4}$/.test(n)) {
    return { season: null, show: '' };
  }
  return null;
}

function seasonOf(name) {
  const info = seasonInfo(name);
  return info ? info.season : null;
}

// Titre de série affiché : sans « INTEGRALE », « VOSTFR »… ; un titre tout en majuscules est remis en minuscules.
function seriesTitle(name) {
  let t = cleanTitle(name.replace(/\[[^\]]*\]/g, ' ').replace(/\((?!\d{4}\))[^)]*\)/g, ' ').replace(/\b(?:19|20)\d{2}\s*-\s*(?:19|20)\d{2}\b/g, ' '))
    .replace(/\b(?:int[ée]grale?|integral|compl[eè]te?|vostfr|vostf|vost|vf|vff|multi|remastered|remaster|nc|raw)\b/gi, ' ')
    .replace(/\s+/g, ' ').replace(/[\s\-–]+$/, '').trim() || name;
  if (!/[a-zà-ÿ]/.test(t)) t = t.toLowerCase().replace(/(^|[\s'’-])([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase());
  return t;
}

function idOf(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

// Lit l'arborescence. Les liens symboliques sont ignorés : le scan ne sort jamais d'un dossier déclaré.
async function readTree(dir, files) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const names = new Set(entries.filter(e => e.isFile()).map(e => e.name));
  // Noms en NFC : macOS stocke souvent « é » en deux caractères (e + accent), ce qui gênerait le nettoyage des titres.
  const node = { dir, name: path.basename(dir).normalize('NFC'), names, videos: [], children: [] };
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      try {
        node.children.push(await readTree(full, files));
      } catch (e) {
        console.error('Dossier ignoré :', full, e.code);
        files.unreadable.push({ path: full, code: e.code || e.message });
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!VIDEO_TYPES[ext]) continue;
    const base = entry.name.slice(0, entry.name.length - path.extname(entry.name).length);
    const id = idOf(full);
    // Un dossier et son sous-dossier peuvent être ajoutés tous les deux : pas de doublon.
    if (files.has(id)) continue;
    const poster = findPoster(dir, base, names);
    // Sous-titres à côté de la vidéo : MonFilm.srt, MonFilm.fr.srt, MonFilm.en.forced.srt…
    const subs = [];
    names.forEach(n => {
      const e = path.extname(n).toLowerCase();
      const b = n.slice(0, n.length - e.length);
      if (SUB_FILES.includes(e) && (b === base || b.startsWith(base + '.'))) subs.push({ path: path.join(dir, n), tag: b.slice(base.length + 1) });
    });
    subs.sort((a, b) => a.tag.localeCompare(b.tag));
    // Image au nom de la vidéo (MonEpisode.jpg), par opposition au poster.jpg du dossier.
    const ownPoster = Object.keys(IMAGE_TYPES).some(e => names.has(base + e));
    let added = 0;
    let size = 0;
    let mtime = 0;
    try {
      const st = await fsp.stat(full);
      added = Math.round(st.birthtimeMs || st.mtimeMs);
      size = st.size;
      mtime = st.mtimeMs;
    } catch (e) { /* date inconnue : la vidéo n'apparaît pas dans « Ajouts récents » */ }
    files.set(id, { path: full, ext, poster, ownPoster, subs, size, mtime });
    const title = base.normalize('NFC');
    node.videos.push({ id, base: title, ext, poster: !!poster, ownPoster, path: full, added, epi: episodeInfo(title) });
  }
  return node;
}

function countVideos(node) {
  return node.videos.length + node.children.reduce((n, c) => n + countVideos(c), 0);
}

function showKey(name) {
  return cleanTitle(name).toLowerCase().replace(/\(\d{4}\)/, '').replace(/[^a-z0-9à-ÿ]+/g, ' ').trim();
}

function seasonKids(node) {
  return node.children.filter(c => seasonInfo(c.name) && countVideos(c));
}

// Les sous-dossiers de saison appartiennent au dossier lui-même s'ils ne nomment pas de série
// (« Saison 1 », « Volume 01 ») ou s'ils reprennent son nom (« Demon Slayer » › « [S01] Demon Slayer … »).
function seasonsBelongTo(node) {
  const kids = seasonKids(node);
  if (!kids.length) return false;
  const keys = kids.map(c => showKey(seasonInfo(c.name).show)).filter(Boolean);
  if (!keys.length) return true;
  const own = showKey(node.name);
  return !!own && keys.every(k => k.indexOf(own) !== -1 || own.indexOf(k) !== -1);
}

// Dossier de série : sous-dossiers de saison à son nom, ou vidéos presque toutes numérotées
// (et pas plusieurs séries différentes mélangées).
function isSeriesDir(node) {
  if (seasonsBelongTo(node)) return true;
  const marked = node.videos.filter(v => v.epi);
  if (node.videos.length < 2 || marked.length < Math.max(2, Math.ceil(node.videos.length * 0.6))) return false;
  if (marked.every(v => v.epi.weak) && marked.length < 3) return false;
  // Saga de films (« L.Age.De.Glace.2.2006… », « L.Age.De.Glace.3.2009… ») : années de sortie différentes.
  if (marked.every(v => v.epi.weak)) {
    const years = new Set(marked.map(v => (/^\W*((?:19|20)\d{2})\b/.exec(v.epi.rest) || [])[1]).filter(Boolean));
    if (years.size > 1) return false;
  }
  const shows = new Set(marked.filter(v => v.epi.strong && v.epi.show).map(v => showKey(v.epi.show)));
  return shows.size <= 1;
}

// Numéro de classement devant un film : « 94. Wall-E (2008) ». Il faut un point ou une parenthèse puis un espace :
// « 12 Monkeys », « 101 Dalmatiens » ou « 12.Monkeys.1995 » gardent leur nombre.
const LIST_NUMBER = /^(\d{1,3})\s*[.)]\s+(?=\S)/;

function movieItem(v) {
  return { id: v.id, title: cleanTitle(v.base.replace(LIST_NUMBER, '')), listNo: (LIST_NUMBER.exec(v.base) || [])[1], ext: v.ext.slice(1), poster: v.poster, added: v.added };
}

// « Épisode 3 · Titre », sans les mentions techniques (1080p, x265…).
function episodeTitle(v) {
  if (!v.epi) return cleanTitle(v.base);
  const rest = cleanTitle(v.epi.rest.replace(/^[\s._-]+/, ''), true);
  return 'Épisode ' + v.epi.ep + (rest && !/^\d+$/.test(rest) ? ' · ' + rest : '');
}

// Carte de série : épisodes regroupés par saison, triés par numéro.
function seriesItem(id, title, poster, entries, series) {
  const groups = new Map();
  entries.forEach(e => {
    const season = e.season !== null ? e.season : e.v.epi && e.v.epi.season !== null ? e.v.epi.season : e.group ? null : 1;
    const key = season !== null ? 'n' + season : 'g' + e.group;
    if (!groups.has(key)) groups.set(key, { season, name: e.group, list: [] });
    groups.get(key).list.push(e.v);
  });
  const ordered = Array.from(groups.values()).sort((a, b) => {
    if (a.season !== null && b.season !== null) return (a.season || 99) - (b.season || 99);
    if (a.season !== null) return -1;
    if (b.season !== null) return 1;
    return a.name.localeCompare(b.name, 'fr', { numeric: true });
  });
  const explicit = ordered.length > 1 || ordered.some(g => g.season !== 1);
  const seasons = ordered.map(g => {
    g.list.sort((a, b) => {
      const ea = a.epi ? a.epi.ep : Infinity;
      const eb = b.epi ? b.epi.ep : Infinity;
      return ea !== eb ? ea - eb : a.base.localeCompare(b.base, 'fr', { numeric: true });
    });
    return {
      title: g.season === null ? g.name : g.season === 0 ? 'Épisodes spéciaux' : explicit ? 'Saison ' + g.season : 'Épisodes',
      items: g.list.map(v => ({ id: v.id, title: episodeTitle(v), ext: v.ext.slice(1), poster: v.ownPoster, seriesId: id, show: title, file: v.base + v.ext }))
    };
  });
  if (poster) series.set(id, { poster });
  const added = entries.reduce((max, e) => Math.max(max, e.v.added || 0), 0);
  return { type: 'series', id, title, poster: !!poster, count: entries.length, seasons, added };
}

function collectEpisodes(n, season, group, entries) {
  n.videos.forEach(v => entries.push({ v, season, group }));
  n.children.forEach(c => {
    const s = seasonOf(c.name);
    collectEpisodes(c, s !== null ? s : season, s !== null ? null : group || c.name, entries);
  });
  return entries;
}

function seriesFromDir(node, series) {
  // Dossier générique (« Anime ») dont les saisons portent toutes le même nom de série : on prend ce nom.
  const shows = seasonKids(node).map(c => seasonInfo(c.name).show).filter(Boolean);
  const same = shows.length && shows.every(x => showKey(x) === showKey(shows[0]));
  const title = seriesTitle(same && showKey(shows[0]).indexOf(showKey(node.name)) === -1 ? shows[0] : node.name);
  return seriesItem(idOf('series:' + node.dir), title, findPoster(node.dir, '\0', node.names), collectEpisodes(node, null, null, []), series);
}

// Saisons d'une même série posées côte à côte (« Arcane S01 », « Arcane S02 ») : regroupées
// d'après les deux premiers mots de leur nom, la série prend la partie commune des noms.
function seriesFromSeasonFolders(node, kids, series) {
  const groups = new Map();
  kids.forEach(c => {
    const show = seasonInfo(c.name).show;
    const key = showKey(show).split(' ').slice(0, 2).join(' ');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ c, show });
  });
  const items = [];
  groups.forEach((list, key) => {
    let words = showKey(list[0].show).split(' ');
    list.forEach(x => {
      const w = showKey(x.show).split(' ');
      let i = 0;
      while (i < words.length && words[i] === w[i]) i++;
      words = words.slice(0, i);
    });
    // Nom affiché : le début du nom d'origine, autant de mots que la partie commune.
    const original = cleanTitle(list[0].show).split(/\s+/).slice(0, Math.max(words.length, 1)).join(' ');
    const entries = [];
    list.forEach(x => {
      const s = seasonInfo(x.c.name).season;
      collectEpisodes(x.c, s, s === null ? x.c.name : null, entries);
    });
    items.push(seriesItem(idOf('series:' + node.dir + '|' + key), seriesTitle(original), null, entries, series));
  });
  return items;
}

// Une rangée par dossier de films. Chaque série devient une carte dans la rangée de son dossier parent.
function buildRows(root, node, rows, series) {
  const items = [];
  const loose = [];
  const byShow = new Map();
  node.videos.forEach(v => {
    if (v.epi && v.epi.strong && v.epi.show) {
      const key = showKey(v.epi.show);
      if (!byShow.has(key)) byShow.set(key, { name: seriesTitle(v.epi.show), list: [] });
      byShow.get(key).list.push(v);
    } else {
      loose.push(v);
    }
  });
  // Dossier mélangé : les fichiers « Serie.S01E02… » d'une même série sont regroupés.
  byShow.forEach((g, key) => {
    if (g.list.length < 2) { loose.push.apply(loose, g.list); return; }
    items.push(seriesItem(idOf('series:' + node.dir + '|' + key), g.name, null, g.list.map(v => ({ v, season: null, group: null })), series));
  });
  loose.forEach(v => items.push(movieItem(v)));
  const grouped = seasonKids(node).filter(c => showKey(seasonInfo(c.name).show));
  items.push.apply(items, seriesFromSeasonFolders(node, grouped, series));
  node.children.forEach(c => {
    if (!countVideos(c) || grouped.indexOf(c) !== -1) return;
    if (isSeriesDir(c)) items.push(seriesFromDir(c, series));
    else buildRows(root, c, rows, series);
  });
  if (items.length) {
    items.sort((a, b) => a.title.localeCompare(b.title, 'fr', { numeric: true }));
    const rel = path.relative(root, node.dir);
    const label = path.basename(root) + (rel ? ' · ' + rel.split(path.sep).join(' · ') : '');
    rows.push({ title: label, items });
  }
}

async function walk(root, dir, rows, files, series) {
  const tree = await readTree(dir, files);
  // Un dossier déclaré qui est lui-même une série donne une rangée avec sa seule carte.
  if (isSeriesDir(tree)) rows.push({ title: path.basename(root), items: [seriesFromDir(tree, series)] });
  else buildRows(root, tree, rows, series);
}

let library = { rows: [], errors: {}, files: new Map(), series: new Map(), items: new Map(), scannedAt: 0, offline: new Set(), unreadable: [] };

const visuals = createVisuals({
  dir: VISUALS_DIR,
  tmdbKey: config.tmdbKey,
  ffmpeg: FFMPEG,
  run: (cmd, args) => run(cmd, args),
  probe: p => probe({ path: p }),
  lookup: id => library.items.get(id),
  // Une vidéo est en cours de conversion pour la TV : les miniatures attendent.
  busy: () => activeFfmpeg.size > 0
});

// Génériques des épisodes (segments.json, à côté des visuels), analysés en tâche de fond.
const segments = createSegments({
  dir: VISUALS_DIR,
  ffmpeg: FFMPEG,
  ffprobe: FFPROBE,
  probe: p => probe({ path: p }),
  busy: () => activeFfmpeg.size > 0,
  paused: config.segmentsPaused
});

// Une tâche d'analyse par saison de chaque série.
function attachSegments(rows, files) {
  const seasons = [];
  rows.forEach(row => row.items.forEach(item => {
    if (item.type !== 'series') return;
    item.seasons.forEach(season => {
      const eps = season.items.map(ep => files.get(ep.id) && Object.assign({ id: ep.id }, files.get(ep.id))).filter(Boolean)
        .map(f => ({ id: f.id, path: f.path, size: f.size, mtime: f.mtime }));
      if (eps.length) seasons.push({ key: item.id + '|' + season.title, label: item.title + ' · ' + season.title, eps });
    });
  }));
  segments.attach(seasons);
}

// Visuels automatiques pour tout ce qui n'a pas d'image posée à côté de la vidéo.
function attachVisuals(rows, files) {
  const items = new Map();
  rows.forEach(row => row.items.forEach(item => {
    items.set(item.id, item);
    if (item.type === 'series') {
      const episodes = [].concat.apply([], item.seasons.map(s => s.items));
      const first = episodes[0] && files.get(episodes[0].id);
      if (!item.poster) visuals.attach(item, { id: item.id, kind: 'series', title: item.title, file: first && first.path });
      episodes.forEach(ep => {
        items.set(ep.id, ep);
        if (!ep.poster) visuals.attach(ep, { id: ep.id, kind: 'episode', title: ep.show + ' ' + ep.title, file: files.get(ep.id).path });
      });
    } else if (!item.poster) {
      visuals.attach(item, { id: item.id, kind: 'movie', title: item.title, file: files.get(item.id).path });
    }
  }));
  return items;
}
let scanning = null;

// Disque d'un chemin (« /Volumes/Films ») ; null pour le disque interne.
function volumeOf(p) {
  const rel = path.relative(VOLUMES_DIR, p);
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : path.join(VOLUMES_DIR, rel.split(path.sep)[0]);
}

// Un disque est branché s'il est monté. Un dossier vide resté dans /Volumes après débranchement ne compte pas :
// il est sur le même système de fichiers que /Volumes. Lien symbolique : le disque interne (« Macintosh HD »).
async function isMounted(volume) {
  try {
    const st = await fsp.lstat(volume);
    return st.isSymbolicLink() || st.dev !== (await fsp.stat(VOLUMES_DIR)).dev;
  } catch (e) {
    return false;
  }
}

// D'où viennent les vidéos d'une fiche : dossiers déclarés et disque.
function sourcesOf(paths) {
  const from = new Set();
  paths.forEach(p => {
    config.directories.forEach(d => { if (p.startsWith(d.endsWith(path.sep) ? d : d + path.sep)) from.add(d); });
    if (volumeOf(p)) from.add(volumeOf(p));
  });
  return from;
}

// Dossiers déclarés et disques absents ou illisibles : leurs fiches ne sont pas vérifiées. Un sous-dossier illisible
// (unreadable) ne protège que ce qu'il contient, pas tout le disque.
async function offlineSources(errors, unreadable) {
  const offline = new Set(Object.keys(errors));
  offline.unreadable = unreadable.map(u => u.path);
  const volumes = new Set(Array.from(visuals.sources()).concat(config.directories).map(volumeOf).filter(Boolean));
  for (const v of volumes) if (!await isMounted(v)) offline.add(v);
  return offline;
}

async function checkMounted(dir) {
  const volume = volumeOf(dir);
  if (volume && !await isMounted(volume)) throw Object.assign(new Error('Support non branché'), { code: 'UNPLUGGED' });
}

function scan() {
  if (scanning) return scanning;
  scanning = (async () => {
    const rows = [];
    const files = new Map();
    const series = new Map();
    const errors = {};
    files.unreadable = [];
    for (const dir of config.directories) {
      try {
        await checkMounted(dir);
        await walk(dir, dir, rows, files, series);
        // Débranché pendant la lecture : ce qui a été lu est peut-être incomplet.
        await checkMounted(dir);
      } catch (e) {
        errors[dir] = e.code || e.message;
      }
    }
    rows.sort((a, b) => a.title.localeCompare(b.title, 'fr', { numeric: true }));
    mergeSeries(rows);
    const items = attachVisuals(rows, files);
    attachSegments(rows, files);
    const offline = await offlineSources(errors, files.unreadable);
    const fromOf = new Map();
    const dirsOf = new Map();
    items.forEach((item, id) => {
      const ids = item.type === 'series' ? [].concat.apply([], item.seasons.map(s => s.items)).map(ep => ep.id) : [id];
      fromOf.set(id, sourcesOf(ids.map(i => files.get(i).path)));
      if (item.type === 'series') dirsOf.set(id, Array.from(new Set(ids.map(i => path.dirname(files.get(i).path)))));
    });
    visuals.markSources(fromOf, offline, id => (files.get(id) || {}).path, dirsOf);
    // Nettoyage automatique : un dossier sans aucune vidéo est traité comme absent (partage réseau non monté…).
    const used = sourcesOf(Array.from(files.values()).map(f => f.path));
    const empty = config.directories.filter(d => !used.has(d));
    const guarded = new Set(Array.from(offline).concat(empty));
    guarded.unreadable = offline.unreadable;
    guarded.strict = true;
    visuals.prune(items, guarded);
    library = { rows, errors, files, series, items, offline, unreadable: files.unreadable, scannedAt: Date.now() };
    return library;
  })().finally(() => { scanning = null; });
  return scanning;
}

async function getLibrary(force) {
  if (force || Date.now() - library.scannedAt > CACHE_MS) return scan();
  return library;
}

function sendJson(res, status, body, extraHeaders) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extraHeaders));
  res.end(JSON.stringify(body));
}

function pipeFile(res, filePath, options) {
  pipeline(fs.createReadStream(filePath, options), res, () => {});
}

async function serveVideo(req, res, file) {
  let stat;
  try {
    stat = await fsp.stat(file.path);
  } catch (e) {
    return sendJson(res, 404, { error: 'Fichier introuvable' });
  }
  const size = stat.size;
  const headers = { 'Content-Type': VIDEO_TYPES[file.ext], 'Accept-Ranges': 'bytes' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (!req.headers.range || !range || (range[1] === '' && range[2] === '')) {
    res.writeHead(200, Object.assign(headers, { 'Content-Length': size }));
    if (req.method === 'HEAD') return res.end();
    return pipeFile(res, file.path);
  }
  let start, end;
  if (range[1] === '') {
    start = Math.max(size - Number(range[2]), 0);
    end = size - 1;
  } else {
    start = Number(range[1]);
    end = range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
  }
  if (size === 0 || start > end || start >= size) {
    res.writeHead(416, { 'Content-Range': 'bytes */' + size });
    return res.end();
  }
  res.writeHead(206, Object.assign(headers, {
    'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Content-Length': end - start + 1
  }));
  if (req.method === 'HEAD') return res.end();
  pipeFile(res, file.path, { start, end });
}

/* ---------- Conversion à la volée (ffmpeg) ----------
   La TV lit directement ce qu'elle sait décoder. Le reste est converti par ffmpeg
   en MPEG-TS, en ne réencodant que la piste qui pose problème. */

const DIRECT_CONTAINERS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.ts', '.m2ts']);
const COPY_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3']);
const probeCache = new Map();
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const IMAGE_SUBS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle']);
const LANGS = {
  fr: 'Français', fre: 'Français', fra: 'Français', french: 'Français', vf: 'Français', vff: 'Français', vfq: 'Français',
  en: 'Anglais', eng: 'Anglais', english: 'Anglais', vo: 'VO', ja: 'Japonais', jpn: 'Japonais', es: 'Espagnol', spa: 'Espagnol',
  de: 'Allemand', ger: 'Allemand', deu: 'Allemand', it: 'Italien', ita: 'Italien', pt: 'Portugais', por: 'Portugais',
  ko: 'Coréen', kor: 'Coréen', zh: 'Chinois', chi: 'Chinois', zho: 'Chinois', ru: 'Russe', rus: 'Russe',
  nl: 'Néerlandais', dut: 'Néerlandais', nld: 'Néerlandais', ar: 'Arabe', ara: 'Arabe'
};
const subCache = new Map();

function langName(code) {
  const c = String(code).toLowerCase();
  if (!c || c === 'und') return '';
  return LANGS[c] || c;
}
let videoEncoder = null;
let hevcEncoder = false;
// Conversions en cours, une par appareil (adresse IP) : la TV et un navigateur peuvent regarder en même temps.
const activeFfmpeg = new Map();

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 128 * 1024 * 1024 }, (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

async function getVideoEncoder() {
  if (videoEncoder) return videoEncoder;
  try {
    const list = await run(FFMPEG, ['-hide_banner', '-encoders']);
    videoEncoder = /h264_videotoolbox/.test(list) ? 'h264_videotoolbox' : 'libx264';
    hevcEncoder = /hevc_videotoolbox/.test(list);
  } catch (e) {
    videoEncoder = 'libx264';
  }
  return videoEncoder;
}

async function probe(file) {
  const stat = await fsp.stat(file.path);
  const cached = probeCache.get(file.path);
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.info;
  const out = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file.path]);
  const data = JSON.parse(out);
  const streams = data.streams || [];
  const video = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const track = s => ({
    index: s.index,
    codec: s.codec_name,
    channels: s.channels || 2,
    lang: langName((s.tags && s.tags.language) || ''),
    title: (s.tags && s.tags.title) || '',
    def: !!(s.disposition && s.disposition.default),
    forced: !!(s.disposition && s.disposition.forced) || /forc/i.test((s.tags && s.tags.title) || '')
  });
  const audios = streams.filter(s => s.codec_type === 'audio').map(track);
  const subs = streams.filter(s => s.codec_type === 'subtitle').map(track)
    .map(t => Object.assign(t, { kind: TEXT_SUBS.has(t.codec) ? 'text' : IMAGE_SUBS.has(t.codec) ? 'image' : null }))
    .filter(t => t.kind);
  const info = {
    duration: Number(data.format && data.format.duration) || 0,
    startTime: Number(data.format && data.format.start_time) || 0,
    video: video ? {
      index: video.index, codec: video.codec_name, pixFmt: video.pix_fmt || '', profile: video.profile || '',
      width: video.width || 0, transfer: video.color_transfer || ''
    } : null,
    audios,
    audio: audios.find(a => a.def) || audios[0] || null,
    subs
  };
  probeCache.set(file.path, { mtime: stat.mtimeMs, size: stat.size, info });
  return info;
}

function channelsLabel(n) {
  return n === 1 ? 'mono' : n === 2 ? 'stéréo' : n === 6 ? '5.1' : n === 8 ? '7.1' : n + ' canaux';
}

function trackLabel(t, n, extra) {
  const parts = [t.lang || 'Piste ' + n];
  if (t.title && t.title.toLowerCase() !== (t.lang || '').toLowerCase()) parts.push(t.title);
  return parts.join(' – ') + (extra ? ' (' + extra + ')' : '');
}

// Pistes proposées à la TV. Sous-titres : « s » + index de flux, ou « f » + n° de fichier à côté.
function tracksFor(file, info) {
  const audio = info.audios.map((a, i) => ({ index: a.index, lang: a.lang, label: trackLabel(a, i + 1, channelsLabel(a.channels)) }));
  const subs = info.subs.map((t, i) => ({
    id: 's' + t.index, kind: t.kind, lang: t.lang, def: t.def, forced: t.forced,
    label: trackLabel(t, i + 1, [t.forced ? 'forcés' : '', t.kind === 'image' ? 'incrustés' : ''].filter(Boolean).join(', '))
  }));
  (file.subs || []).forEach((f, i) => {
    const tags = f.tag.toLowerCase().split('.').filter(Boolean);
    const lang = langName(tags.find(x => LANGS[x]) || tags[0] || '');
    const forced = tags.indexOf('forced') !== -1;
    subs.push({ id: 'f' + i, kind: 'text', lang, def: false, forced, label: (lang || 'Fichier ' + (i + 1)) + (forced ? ' (forcés, fichier)' : ' (fichier)') });
  });
  return { audio, subs, defaultAudio: info.audio ? info.audio.index : null };
}

function parseVtt(text) {
  const time = v => {
    const p = v.trim().split(':').map(Number);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  };
  const cues = [];
  text.replace(/\r/g, '').split(/\n\n+/).forEach(block => {
    const lines = block.split('\n');
    const at = lines.findIndex(l => l.indexOf('-->') !== -1);
    if (at === -1) return;
    const m = /([\d:.]+)\s*-->\s*([\d:.]+)/.exec(lines[at]);
    if (!m) return;
    const body = lines.slice(at + 1).join('\n')
      .replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
    if (body) cues.push([Math.round(time(m[1]) * 1000) / 1000, Math.round(time(m[2]) * 1000) / 1000, body]);
  });
  return cues.sort((a, b) => a[0] - b[0]);
}

// Sous-titres texte convertis en WebVTT par ffmpeg, puis en liste [début, fin, texte].
// Pour une piste du MKV, ffmpeg lit tout le fichier : le résultat est gardé en mémoire.
function subtitleCues(file, info, id) {
  let args;
  if (id[0] === 'f') {
    const f = (file.subs || [])[Number(id.slice(1))];
    if (!f) return Promise.reject(new Error('Sous-titres inconnus'));
    args = ['-i', f.path];
  } else {
    const t = info.subs.find(x => 's' + x.index === id && x.kind === 'text');
    if (!t) return Promise.reject(new Error('Sous-titres inconnus'));
    args = ['-i', file.path, '-map', '0:' + t.index];
  }
  const key = file.path + '|' + id;
  if (!subCache.has(key)) {
    const began = Date.now();
    const job = run(FFMPEG, ['-hide_banner', '-v', 'error', '-nostdin'].concat(args, ['-c:s', 'webvtt', '-f', 'webvtt', '-']))
      .then(out => {
        const cues = parseVtt(out);
        console.log('Sous-titres prêts :', cues.length, 'répliques en', Math.round((Date.now() - began) / 1000) + ' s :', file.path);
        return cues;
      });
    job.catch(() => subCache.delete(key));
    subCache.set(key, job);
  }
  return subCache.get(key);
}

// La TV ne décode ni le 10 bits (H.264 ou HEVC) ni le 4:4:4 : l'image est alors réencodée.
function videoCopyable(v) {
  if (!v) return true;
  if (!/^(yuv420p|yuvj420p)$/.test(v.pixFmt)) return false;
  return v.codec === 'h264' || v.codec === 'hevc';
}

// Navigateur (aperçu /tv/, autre ordinateur, tablette) : bien moins de formats que la TV.
const BROWSER_CONTAINERS = new Set(['.mp4', '.m4v', '.webm']);
const BROWSER_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis']);

function browserVideo(v) {
  return !v || (v.codec === 'h264' && /^(yuv420p|yuvj420p)$/.test(v.pixFmt));
}

function playPlan(file, info, browser, remote) {
  const reasons = [];
  if (remote) return { mode: 'stream', reason: 'à distance, qualité réduite' };
  if (browser) {
    if (!BROWSER_CONTAINERS.has(file.ext)) reasons.push('conteneur ' + file.ext.slice(1).toUpperCase());
    const v = info.video;
    if (!(browserVideo(v) || (v.codec === 'vp9' && file.ext === '.webm'))) reasons.push('vidéo ' + v.codec);
    if (info.audio && !BROWSER_AUDIO.has(info.audio.codec)) reasons.push('audio ' + info.audio.codec);
    return { mode: reasons.length ? 'stream' : 'direct', reason: reasons.join(', ') };
  }
  if (!DIRECT_CONTAINERS.has(file.ext)) reasons.push('conteneur ' + file.ext.slice(1).toUpperCase());
  const v = info.video;
  const directVideo = !v || videoCopyable(v) || (v.codec === 'vp9' && (file.ext === '.webm' || file.ext === '.mkv'));
  if (!directVideo) reasons.push('vidéo ' + v.codec);
  if (info.audio && !COPY_AUDIO.has(info.audio.codec)) reasons.push('audio ' + info.audio.codec);
  return { mode: reasons.length ? 'stream' : 'direct', reason: reasons.join(', ') };
}

// Sans réencodage, ffmpeg repart d'une image clé avant t, choisie selon le conteneur.
// On lui fait faire le même saut pour lire l'horodatage de la première image envoyée.
async function streamStart(file, info, t, copyVideo) {
  if (t <= 0 || !copyVideo) return t;
  try {
    const out = await run(FFMPEG, ['-hide_banner', '-v', 'error', '-nostdin', '-ss', t.toFixed(3), '-i', file.path,
      '-map', '0:' + info.video.index, '-c', 'copy', '-copyts', '-frames:v', '1', '-f', 'framemd5', '-']);
    const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(out);
    const pkt = /^0,\s*(-?\d+),/m.exec(out);
    if (!tb || !pkt) return t;
    const k = Number(pkt[1]) * Number(tb[1]) / Number(tb[2]) - info.startTime;
    return isFinite(k) && k >= 0 && k <= t + 0.5 ? k : t;
  } catch (e) {
    return t;
  }
}

// Piste audio choisie (a), sous-titres image à incruster (b), réencodage forcé (full).
// remote : qualité réduite demandée depuis l'extérieur ({ width, bitrate }), sinon null.
function streamChoice(info, url, remote) {
  const a = url.searchParams.get('a');
  const b = url.searchParams.get('b');
  const audio = (a !== null && info.audios.find(x => String(x.index) === a)) || info.audio;
  const burn = info.video && b !== null ? info.subs.find(x => String(x.index) === b && x.kind === 'image') || null : null;
  // fmt=mp4 : flux pour navigateur, qui ne lit que le H.264 8 bits (pas le HEVC partout).
  const browser = url.searchParams.get('fmt') === 'mp4';
  const copyVideo = !!info.video && !remote && url.searchParams.get('full') !== '1' && !burn &&
    (browser ? browserVideo(info.video) : videoCopyable(info.video));
  return { audio, burn, copyVideo, browser, remote: remote || null };
}

async function serveStream(req, res, file, url, remote) {
  let info;
  try {
    info = await probe(file);
  } catch (e) {
    console.error('Analyse impossible :', file.path, e.code || e.message);
    return sendJson(res, e.code === 'ENOENT' && e.path === FFPROBE ? 503 : 500, { error: 'Analyse impossible' });
  }
  const start = Math.max(0, Number(url.searchParams.get('t')) || 0);
  const full = url.searchParams.get('full') === '1';
  const { audio, burn, copyVideo, browser } = streamChoice(info, url, remote);
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  // Image recopiée : le son part de la même image clé, sinon il manque au début.
  if (start > 0 && copyVideo) args.push('-noaccurate_seek');
  if (start > 0) args.push('-ss', start.toFixed(3));
  // Réencodage : la puce du Mac décode. Pour le HEVC (dont le HDR 4K) et le H.264 8 bits, elle redimensionne
  // aussi et convertit en SDR (BT.709) : une TV de 2016 refuse un H.264 marqué HDR (BT.2020 / PQ).
  const enc = info.video && !copyVideo ? await getVideoEncoder() : null;
  const gpu = enc === 'h264_videotoolbox' &&
    (info.video.codec === 'hevc' || (info.video.codec === 'h264' && /^(yuv420p|yuvj420p)$/.test(info.video.pixFmt)));
  if (gpu) args.push('-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld');
  else if (enc) args.push('-hwaccel', 'videotoolbox');
  args.push('-i', file.path);
  // Sans la puce : image toujours marquée en couleurs standard (BT.709), sinon la TV refuse une source HDR.
  const scale = "scale='min(" + (remote ? remote.width : 1920) + ",iw)':-2,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709";
  // Meilleure qualité : HEVC 8 bits SDR à la résolution d'origine (jusqu'à la 4K), que la TV lit comme ses
  // fichiers HEVC. Si elle refuse, l'appli redemande en « full » : H.264 1080p, la version sûre.
  // Les sous-titres image restent en H.264 1080p (les incruster en 4K demanderait trop de calcul).
  const hevcOut = gpu && !burn && !full && !browser && !remote && hevcEncoder;
  const width = Math.min(remote ? remote.width : hevcOut ? 3840 : 1920, info.video && info.video.width || 1920);
  const gpuScale = 'scale_vt=w=' + width + ':h=-2:color_matrix=bt709:color_primaries=bt709:color_transfer=bt709';
  if (burn && gpu) {
    // Sous-titres image (Blu-ray, DVD) avec la puce : image convertie et réduite d'abord, puis sous-titres
    // ramenés à la même largeur et incrustés (moins de calcul qu'en 4K).
    const tenBit = /10|12/.test(info.video.pixFmt);
    args.push('-filter_complex', '[0:' + info.video.index + ']' + gpuScale + ',hwdownload,format=' + (tenBit ? 'p010le' : 'nv12') +
      ',format=yuv420p[b];[0:' + burn.index + ']scale=' + width + ':-2[s];[b][s]overlay=(W-w)/2:H-h:format=yuv420[v]', '-map', '[v]');
  } else if (burn) {
    // Sous-titres image sans la puce : incrustés en bas de l'image.
    args.push('-filter_complex', '[0:' + info.video.index + '][0:' + burn.index + ']overlay=(W-w)/2:H-h,' + scale + '[v]', '-map', '[v]');
  } else if (info.video) {
    args.push('-map', '0:' + info.video.index);
  }
  if (audio) args.push('-map', '0:' + audio.index);
  args.push('-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1');

  if (info.video) {
    if (copyVideo) {
      args.push('-c:v', 'copy');
    } else {
      if (!burn) args.push('-vf', gpu ? gpuScale : scale);
      if (hevcOut) args.push('-c:v', 'hevc_videotoolbox', '-profile:v', 'main', '-b:v', width > 1920 ? '25M' : '10M');
      // Depuis l'extérieur : débit plafonné, pour passer par la connexion Internet.
      else if (remote && enc === 'libx264') args.push('-c:v', enc, '-preset', 'veryfast', '-b:v', remote.bitrate, '-maxrate', remote.bitrate, '-bufsize', parseInt(remote.bitrate, 10) * 2 + 'M');
      else if (remote) args.push('-c:v', enc, '-b:v', remote.bitrate, '-maxrate', remote.bitrate, '-profile:v', 'high');
      else if (enc === 'libx264') args.push('-c:v', enc, '-preset', 'veryfast', '-crf', '18');
      else args.push('-c:v', enc, '-b:v', '12M', '-profile:v', 'high');
      args.push('-g', '60');
    }
  }
  if (audio) {
    // Son recopié seulement avec l'image recopiée : sinon il ne part pas du même point.
    if (remote) {
      args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
    } else if ((copyVideo || !info.video) && (browser ? BROWSER_AUDIO.has(audio.codec) && audio.codec !== 'vorbis' : COPY_AUDIO.has(audio.codec))) {
      args.push('-c:a', 'copy');
    } else {
      args.push('-c:a', 'aac', '-b:a', audio.channels > 2 ? '384k' : '192k');
      if (audio.channels > 6) args.push('-ac', '6');
    }
  }
  // MPEG-TS : le format des chaînes TV, lisible en continu sans index ni taille connue.
  if (browser) {
    // MP4 fragmenté : lisible en continu par les navigateurs (qui ne lisent pas le MPEG-TS).
    args.push('-avoid_negative_ts', 'make_zero', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '2000000', '-f', 'mp4', 'pipe:1');
  } else {
    args.push('-avoid_negative_ts', 'make_zero', '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', 'pipe:1');
  }
  const hdr = info.video && /smpte2084|arib-std-b67/.test(info.video.transfer) ? ' HDR → SDR' : '';
  console.log('Flux vers ' + (browser ? 'le navigateur' : 'la TV') + (remote ? ' à distance' : '') + ' :', file.path, 'à ' + Math.round(start) + ' s',
    copyVideo ? '(image recopiée)' : '(image réencodée' + (hevcOut ? ' en HEVC ' + (width > 1920 ? '4K 25 Mb/s' : 'HD 10 Mb/s') : remote ? ' en H.264 ' + width + ' px ' + remote.bitrate + 'b/s' : enc === 'libx264' ? '' : ' en H.264 1080p 12 Mb/s') +
      (gpu ? ' par la puce du Mac' + hdr : '') + ')',
    audio ? 'son ' + (audio.lang || '#' + audio.index) : '', burn ? 'sous-titres incrustés ' + (burn.lang || '#' + burn.index) : '',
    req.headers.range ? '[Range ' + req.headers.range + ']' : '');

  // Une conversion par appareil : un saut dans la vidéo remplace la précédente du même appareil.
  const client = req.socket.remoteAddress || '';
  if (activeFfmpeg.has(client)) activeFfmpeg.get(client).kill('SIGKILL');
  const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  activeFfmpeg.set(client, child);
  let stderr = '';
  child.stderr.on('data', d => { if (stderr.length < 4000) stderr += d; });
  child.on('error', e => {
    console.error('ffmpeg introuvable :', e.message, '— installe-le avec « brew install ffmpeg »');
    if (!res.headersSent) sendJson(res, 503, { error: 'ffmpeg introuvable' });
    else res.destroy();
  });
  let sent = 0;
  child.stdout.on('data', chunk => { sent += chunk.length; });
  child.on('close', code => {
    if (activeFfmpeg.get(client) === child) activeFfmpeg.delete(client);
    console.log('Flux terminé :', Math.round(sent / 1048576) + ' Mo envoyés :', file.path);
    if (code && code !== 255 && !res.destroyed) console.error('Conversion échouée :', file.path, stderr.trim());
  });
  res.on('close', () => child.kill('SIGKILL'));
  child.stdout.once('data', () => {
    if (res.headersSent) return;
    res.writeHead(200, { 'Content-Type': browser ? 'video/mp4' : 'video/mp2t', 'Accept-Ranges': 'none', 'Cache-Control': 'no-store' });
  });
  child.stdout.on('data', chunk => {
    if (res.destroyed) return;
    if (!res.write(chunk)) {
      child.stdout.pause();
      res.once('drain', () => child.stdout.resume());
    }
  });
  child.stdout.on('end', () => {
    if (res.destroyed) return;
    if (!res.headersSent) sendJson(res, 500, { error: 'Conversion impossible' });
    else res.end();
  });
}

// Séries de même nom dans plusieurs dossiers (copie, spéciaux rangés à part…) : une seule carte.
// Les saisons de même nom sont réunies ; un épisode n'est écarté que s'il est une copie (même nom de fichier).
function mergeSeries(rows) {
  const byKey = new Map();
  rows.forEach(row => {
    row.items = row.items.filter(item => {
      if (item.type !== 'series') return true;
      const key = showKey(item.title);
      const main = byKey.get(key);
      if (!main) { byKey.set(key, item); return true; }
      item.seasons.forEach(season => {
        let target = main.seasons.find(s => s.title === season.title);
        if (!target) { target = { title: season.title, items: [] }; main.seasons.push(target); }
        season.items.forEach(ep => {
          if (target.items.some(e => e.file === ep.file)) return;
          ep.seriesId = main.id;
          ep.show = main.title;
          target.items.push(ep);
        });
      });
      main.seasons.forEach(s => s.items.sort((a, b) => a.title.localeCompare(b.title, 'fr', { numeric: true })));
      main.count = main.seasons.reduce((n, s) => n + s.items.length, 0);
      main.added = Math.max(main.added || 0, item.added || 0);
      return false;
    });
  });
  for (let i = rows.length - 1; i >= 0; i--) if (!rows[i].items.length) rows.splice(i, 1);
}

// Nom de studio court, et le même pour les filiales d'un groupe : « Walt Disney Pictures » et
// « Walt Disney Animation Studios » deviennent « Walt Disney », « Pixar Animation Studios » devient « Pixar ».
function studioName(name) {
  return name.replace(/,?\s*(?:inc|ltd|llc|co|corp)\.?$/i, '').replace(/\s+(?:animation studios?|feature animation|pictures|studios|productions|entertainment|films)$/i, '')
    .replace(/\s+animation$/i, m => /^(toei|dreamworks|sony pictures)/i.test(name) ? m : '').trim() || name;
}

// Doublons : le même film en plusieurs fichiers (autre qualité, copie dans un autre dossier…).
// Même film = même titre officiel trouvé en ligne et même année ; à défaut, même titre de fichier
// nettoyé et même année (« Mon.Film.2021.2160p.mkv » et « Mon Film (2021).mp4 »). Une seule carte reste : la
// version la plus lourde, en général la meilleure qualité ; les autres sont masquées (accueil et recherche).
let lastHidden = '';
function dedupeMovies(lib, all, items) {
  const pathOf = item => (lib.files.get(item.id) || {}).path || item.fileTitle;
  const sizeOf = item => (lib.files.get(item.id) || {}).size || 0;
  // Deux clés par film : le titre officiel (si trouvé) et le titre du fichier. Dans le doute, on ne masque pas :
  // il faut une année (ou, sans année, la même taille à l'octet près : une copie), et les mêmes numéros
  // (« CD1 » et « CD2 », « film 1 » et « film 2 » sont des vidéos différentes).
  const plain = t => t.normalize('NFC').toLowerCase().replace(/\(\d{4}\)$/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // La fiche trouvée en ligne peut être fausse (un film sans année confondu avec sa suite) : elle ne suffit que si
  // les deux fichiers portent la même année ; sans année, il faut aussi le même titre, aux accents et espaces près.
  // « 1. Rocky » et « 2. Rocky », sans année, restent deux films.
  const sure = (name, year, listNo) => year || (listNo || '') + name.normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '');
  const keysOf = item => {
    const keys = [];
    const name = plain(item.fileTitle);
    const year = (/\((\d{4})\)$/.exec(item.fileTitle) || [])[1] || '';
    const numbers = (name.match(/\d+/g) || []).filter(n => !/^(19|20)\d{2}$/.test(n)).map(Number).join(',');
    const named = visuals.nameOf(item.id);
    if (named && named.name && named.year) keys.push('w:' + plain(named.name) + '|' + named.year + '|' + numbers + '|' + sure(name, year, item.listNo));
    if (name && year) keys.push('f:' + name + '|' + year);
    else if (name && sizeOf(item)) keys.push('c:' + name + '|' + sizeOf(item));
    return keys;
  };
  const best = new Map();
  const hidden = [];
  all.forEach(item => {
    if (item.type === 'series') return;
    const keys = keysOf(item);
    const other = keys.map(k => best.get(k)).find(Boolean);
    if (!other) { keys.forEach(k => best.set(k, item)); return; }
    const keep = sizeOf(item) > sizeOf(other) ? item : other;
    const drop = keep === item ? other : item;
    best.forEach((v, k) => { if (v === drop) best.set(k, keep); });
    keys.forEach(k => best.set(k, keep));
    delete items[drop.id];
    hidden.push(pathOf(drop) + '\n    gardé : ' + pathOf(keep));
  });
  if (hidden.length && hidden.join() !== lastHidden) console.log('Doublons masqués : ' + hidden.length + '\n  ' + hidden.join('\n  '));
  lastHidden = hidden.join();
  for (let i = all.length - 1; i >= 0; i--) if (!items[all[i].id]) all.splice(i, 1);
}

// Accueil : chaque film ou série est envoyé une fois (items), les rangées ne listent que des ids.
// Hormis « Ajouts récents », chaque vidéo n'apparaît que dans une rangée : Animes (séries japonaises),
// Films d'animation, Séries, puis les films par genre principal, et « Autres vidéos » pour le reste.
function homeRows(lib) {
  const items = {};
  const all = [];
  lib.rows.forEach(r => r.items.forEach(item => {
    if (items[item.id]) return;
    item.genres = visuals.genresOf(item.id);
    // Titre officiel (Wikidata) pour les films ; le nom du fichier reste cherchable (alt).
    const official = item.type !== 'series' && visuals.nameOf(item.id);
    item.fileTitle = item.fileTitle || item.title;
    const named = visuals.nameOf(item.id);
    item.year = Number((named && named.year) || (/\((\d{4})\)$/.exec(item.fileTitle) || [])[1]) || 0;
    if (official) {
      const year = official.year || (/\((\d{4})\)$/.exec(item.fileTitle) || [])[1];
      item.title = official.name + (year ? ' (' + year + ')' : '');
      item.alt = item.fileTitle;
    } else {
      item.title = item.fileTitle;
    }
    items[item.id] = item;
    all.push(item);
  }));
  dedupeMovies(lib, all, items);
  const byTitle = (a, b) => a.title.localeCompare(b.title, 'fr', { numeric: true });
  const rows = [];
  const recent = all.filter(i => i.added).sort((a, b) => b.added - a.added).slice(0, 20);
  if (recent.length) rows.push({ title: 'Ajouts récents', ids: recent.map(i => i.id) });

  const groups = new Map();
  const put = (title, item) => {
    if (!groups.has(title)) groups.set(title, []);
    groups.get(title).push(item);
  };
  all.forEach(item => {
    const g = item.genres;
    const animated = g.indexOf('Animes') !== -1 || g.indexOf('Animation') !== -1;
    if (item.type === 'series') put(g.indexOf('Animes') !== -1 ? 'Animes' : 'Séries', item);
    else if (animated) put('Films d\'animation', item);
    else if (g.length) put(g[0] === 'Famille & enfants' && g[1] ? g[1] : g[0], item);
    else put('Autres vidéos', item);
  });
  // Sagas et studios (Wikidata) : une rangée dès 2 vidéos. Une saga est rangée par année de sortie.
  // Regroupe par nom ; garde aussi les identifiants Wikidata réunis sous ce nom (logo d'un studio).
  const qidsOf = new Map();
  const collections = (field, label) => {
    const map = new Map();
    all.forEach(item => {
      const seen = {};
      visuals.metaOf(item.id)[field].forEach(x => {
        const name = label(x.name);
        if (!qidsOf.has(field + name)) qidsOf.set(field + name, []);
        if (x.id && qidsOf.get(field + name).indexOf(x.id) === -1) qidsOf.get(field + name).push(x.id);
        if (seen[name]) return;
        seen[name] = true;
        if (!map.has(name)) map.set(name, []);
        map.get(name).push(item);
      });
    });
    return Array.from(map.entries()).filter(e => e[1].length >= 2);
  };
  const byYear = (a, b) => (a.year || 9999) - (b.year || 9999) || byTitle(a, b);
  // Une seule rangée « Collections » (les sagas) et une seule « Studios » : une carte par saga ou par studio, qui ouvre
  // la liste de ses films et séries (saga : par année de sortie ; studio : par titre).
  // L'image de la carte est celle du premier titre qui en a une.
  const collectionRow = (type, field, label, rowTitle, order) => {
    const ids = collections(field, label).map(([name, list]) => {
      list.sort(order);
      let cover = list.find(i => i.poster && i.art === 'tall') || list.find(i => i.poster);
      let backdrop = list.find(i => i.wide);
      // Studio : son logo, jamais l'image d'un de ses films (trompeur). Sans logo, la carte affiche son nom.
      if (type === 'studio') {
        const logo = qidsOf.get(field + name).map(q => visuals.studioLogo(q, name)).find(Boolean);
        cover = logo ? { id: logo, art: 'logo' } : null;
        backdrop = null;
      }
      const c = {
        type, id: type + '-' + idOf(type + ':' + name), title: name, members: list.map(i => i.id),
        count: list.length, series: list.filter(i => i.type === 'series').length,
        poster: !!cover, posterId: cover ? cover.id : null, art: cover ? cover.art : null,
        wide: !!backdrop, wideId: backdrop ? backdrop.id : null,
        added: list.reduce((max, i) => Math.max(max, i.added || 0), 0)
      };
      items[c.id] = c;
      return c;
    });
    // Studios : les plus fournis d'abord ; sagas : par ordre alphabétique.
    ids.sort(type === 'studio' ? (a, b) => b.count - a.count || byTitle(a, b) : byTitle);
    return ids.length ? [{ title: rowTitle, ids: ids.map(c => c.id) }] : [];
  };
  const sagas = collectionRow('saga', 'sagas', n => n, 'Collections', byYear);
  const studios = collectionRow('studio', 'studios', studioName, 'Studios', byTitle);

  const fixed = ['Animes', 'Films d\'animation', 'Séries'];
  fixed.forEach(t => { if (groups.has(t)) rows.push({ title: t, ids: groups.get(t).sort(byTitle).map(i => i.id) }); });
  rows.push.apply(rows, sagas);
  rows.push.apply(rows, studios);
  Array.from(groups.keys()).filter(t => fixed.indexOf(t) === -1 && t !== 'Autres vidéos')
    .sort((a, b) => groups.get(b).length - groups.get(a).length)
    .forEach(t => rows.push({ title: t, ids: groups.get(t).sort(byTitle).map(i => i.id) }));
  if (groups.has('Autres vidéos')) rows.push({ title: 'Autres vidéos', ids: groups.get('Autres vidéos').sort(byTitle).map(i => i.id) });
  return { items, rows };
}

// Image posée par l'utilisateur d'abord (pour un épisode : seulement à son nom), sinon visuel généré.
// wide : l'image large (fond d'écran) ; à défaut, l'image des cartes.
function servePoster(req, res, id, wide) {
  const file = library.files.get(id) || library.series.get(id);
  const item = library.items.get(id);
  let poster = file && file.poster;
  if (poster && item && item.seriesId && !file.ownPoster) poster = null;
  if (wide && visuals.pathFor(id, true) && fs.existsSync(visuals.pathFor(id, true))) poster = visuals.pathFor(id, true);
  if (!poster) poster = visuals.pathFor(id);
  let stat = null;
  try { stat = poster && fs.statSync(poster); } catch (e) { /* image supprimée */ }
  if (!stat) return sendJson(res, 404, { error: 'Pas de visuel' });
  // Un visuel peut être remplacé sous la même adresse : la TV garde l'image, mais demande si elle a changé (304 sinon).
  const headers = { 'Cache-Control': 'no-cache', ETag: '"' + idOf(poster + stat.size + stat.mtimeMs) + '"' };
  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, Object.assign({ 'Content-Type': IMAGE_TYPES[path.extname(poster).toLowerCase()] || 'image/jpeg' }, headers));
  return pipeFile(res, poster);
}

// L'administration n'est accessible que depuis l'ordinateur lui-même.
// Host et Origin sont vérifiés pour bloquer une requête lancée par un site web.
function isLoopback(req) {
  const addr = req.socket.remoteAddress;
  if (addr !== '127.0.0.1' && addr !== '::1' && addr !== '::ffff:127.0.0.1') return false;
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  return host === 'localhost' || host === '127.0.0.1';
}

function isLocalAdmin(req) {
  if (!isLoopback(req) || isRemote(req)) return false;
  const origin = req.headers.origin;
  return !origin || origin === 'http://' + req.headers.host;
}

function readText(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1024) { reject(new Error('Requête trop volumineuse')); req.destroy(); }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 64 * 1024) { reject(new Error('Requête trop volumineuse')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON invalide')); }
    });
    req.on('error', reject);
  });
}

function directoryStatus() {
  return config.directories.map(dir => {
    const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
    let count = 0;
    library.files.forEach(f => { if (f.path.startsWith(prefix)) count++; });
    const error = library.errors[dir] || null;
    return { path: dir, videos: count, error, unplugged: error === 'UNPLUGGED' ? path.basename(volumeOf(dir)) : null,
      unreadable: library.unreadable.filter(u => u.path.startsWith(prefix)) };
  });
}

// Noms des supports non branchés, affichés sur la TV et dans l'administration.
function unpluggedNames() {
  return Array.from(new Set(directoryStatus().map(d => d.unplugged).filter(Boolean)));
}

function adminState() {
  return { directories: directoryStatus(), urls: lanUrls(), visuals: visualsState(),
    access: Object.assign(access.status(), { folders: shareFolders(), watching: watchingNow() }), https: https.status() };
}

/* ---------- Partage (invitations) ---------- */

// Dossiers proposés pour une invitation : les dossiers de la bibliothèque et leurs sous-dossiers directs.
function shareFolders() {
  return config.directories.map(dir => {
    let subs = [];
    try {
      subs = fs.readdirSync(dir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => ({ path: path.join(dir, e.name), name: e.name.normalize('NFC') }))
        .sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }));
    } catch (e) { /* disque débranché ou illisible : seulement le dossier lui-même */ }
    return { path: dir, name: path.basename(dir).normalize('NFC'), subs };
  });
}

// Catalogue vu par une invitation : seulement les vidéos de ses dossiers (séries réduites à leurs épisodes ouverts).
// Gardé en mémoire par invitation jusqu'à la prochaine actualisation de la bibliothèque.
const guestViews = new Map();
function guestView(lib, guest) {
  const key = guest.id + '|' + JSON.stringify(guest.folders);
  const cached = guestViews.get(key);
  if (cached && cached.scannedAt === lib.scannedAt) return cached;
  const ok = id => { const f = lib.files.get(id); return !!f && allowedPath(f.path, guest.folders); };
  const rows = lib.rows.map(r => Object.assign({}, r, {
    items: r.items.map(item => {
      if (item.type !== 'series') return ok(item.id) ? item : null;
      const seasons = item.seasons.map(se => Object.assign({}, se, { items: se.items.filter(ep => ok(ep.id)) }))
        .filter(se => se.items.length);
      if (!seasons.length) return null;
      return Object.assign({}, item, { seasons, count: seasons.reduce((n, se) => n + se.items.length, 0) });
    }).filter(Boolean)
  })).filter(r => r.items.length);
  const home = homeRows(Object.assign({}, lib, { rows }));
  const ids = new Set(Object.keys(home.items));
  Object.keys(home.items).forEach(id => (home.items[id].seasons || []).forEach(se => se.items.forEach(ep => ids.add(ep.id))));
  const view = { scannedAt: lib.scannedAt, home, ids };
  guestViews.set(key, view);
  return view;
}

// Lectures en cours depuis l'extérieur : appareil (jeton) → { invitation, titre, début, connexions }.
const guestStreams = new Map();
function watchingNow() {
  return Array.from(guestStreams.values()).map(w => ({ name: w.name, title: w.title, since: w.since }));
}

// Limite de lectures simultanées d'une invitation : un appareil qui regarde déjà garde sa place (avance, recul).
function streamLimitReached(guest) {
  const others = Array.from(guestStreams.entries()).filter(e => e[1].invite === guest.id && e[0] !== guest.token);
  return others.length >= guest.maxStreams;
}

function trackGuestStream(res, guest, file) {
  const w = guestStreams.get(guest.token) || { invite: guest.id, name: guest.name, since: Date.now(), conns: 0 };
  w.title = path.basename(file.path, file.ext).normalize('NFC');
  w.conns++;
  guestStreams.set(guest.token, w);
  res.on('close', () => {
    w.conns--;
    // Court délai : une avance rapide relance la lecture sans perdre la place.
    if (w.conns <= 0) setTimeout(() => { if (w.conns <= 0 && guestStreams.get(guest.token) === w) guestStreams.delete(guest.token); }, 15000);
  });
}

const LIMIT_MESSAGE = 'Nombre de lectures simultanées atteint pour ce partage : termine une autre lecture, puis réessaie.';

function visualsState() {
  return Object.assign(visuals.status(), { segments: segments.status() });
}

// Génériques d'un épisode pour la TV. pending : analyse pas encore faite (elle passe alors en tête de file).
function segmentsFor(id, file) {
  const found = segments.get(id, file);
  if (found) return { segments: found, segmentsPending: false };
  return { segments: null, segmentsPending: segments.prioritize(id) || segments.pending(id) };
}

function lanUrls() {
  const urls = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach(name => {
    nets[name].forEach(n => {
      if (n.family === 'IPv4' && !n.internal) urls.push('http://' + n.address + ':' + PORT);
    });
  });
  return urls;
}

// Liste uniquement les sous-dossiers directs du dossier ouvert par l'utilisateur.
async function browse(requested) {
  if (requested && !path.isAbsolute(requested)) {
    const err = new Error('Chemin invalide');
    err.status = 400;
    throw err;
  }
  const current = path.resolve(requested || os.homedir());
  let entries;
  try {
    entries = await fsp.readdir(current, { withFileTypes: true });
  } catch (e) {
    const denied = e.code === 'EACCES' || e.code === 'EPERM';
    const err = new Error(denied ? "macOS refuse l'accès à ce dossier" : 'Ce dossier est introuvable');
    err.status = denied ? 403 : 404;
    throw err;
  }
  const dirs = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(current, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = (await fsp.stat(full)).isDirectory();
      } catch (e) {
        isDir = false;
      }
    }
    if (isDir) dirs.push({ name: entry.name, path: full });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }));

  const root = path.parse(current).root;
  const crumbs = [{ name: root, path: root }];
  let walked = root;
  path.relative(root, current).split(path.sep).filter(Boolean).forEach(part => {
    walked = path.join(walked, part);
    crumbs.push({ name: part, path: walked });
  });

  const shortcuts = [{ name: 'Dossier personnel', path: os.homedir() }];
  if (fs.existsSync('/Volumes')) shortcuts.push({ name: 'Disques', path: '/Volumes' });

  return {
    path: current,
    parent: current === root ? null : path.dirname(current),
    crumbs,
    dirs,
    shortcuts
  };
}

async function handleAdmin(req, res, url) {
  if (url.pathname === '/admin' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return pipeFile(res, ADMIN_HTML);
  }
  if (url.pathname === '/api/browse' && req.method === 'GET') {
    try {
      return sendJson(res, 200, await browse(url.searchParams.get('path')));
    } catch (e) {
      if (!e.status) throw e;
      return sendJson(res, e.status, { error: e.message });
    }
  }
  if (url.pathname === '/api/directories' && req.method === 'GET') {
    await getLibrary(false);
    return sendJson(res, 200, adminState());
  }
  // Avancement des visuels, demandé chaque seconde par la page : ne relit pas les dossiers.
  if (url.pathname === '/api/visuals' && req.method === 'GET') return sendJson(res, 200, visualsState());
  if (req.method === 'POST' && (req.headers['content-type'] || '').split(';')[0] !== 'application/json') {
    return sendJson(res, 415, { error: 'JSON attendu' });
  }
  // Actualiser : relit les dossiers puis liste les fiches qui n'ont plus de vidéo. Elles ne sont supprimées qu'au
  // second appel, avec l'empreinte de la liste acceptée (approved) : si la liste a changé entre-temps, on redemande.
  if (url.pathname === '/api/rescan' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (scanning) await scanning.catch(() => {});
    const lib = await scan();
    const state = adminState();
    const found = visuals.orphans(lib.items, lib.offline);
    const cleanup = {
      removable: found.ids.length,
      list: found.list,
      token: idOf(found.ids.slice().sort().join()),
      kept: found.kept,
      unreadable: lib.unreadable.map(u => u.path),
      unplugged: unpluggedNames(),
      removed: 0,
      empty: state.directories.filter(d => !d.error && !d.videos).map(d => d.path)
    };
    if (cleanup.removable && body.approved === cleanup.token) {
      cleanup.removed = visuals.removeOrphans(lib.items, lib.offline);
      cleanup.removable = 0;
      cleanup.list = [];
    }
    return sendJson(res, 200, Object.assign(adminState(), { cleanup }));
  }
  if (url.pathname === '/api/directories' && req.method === 'POST') {
    const body = await readJsonBody(req);
    let dir = String(body.path || '').trim();
    if (dir === '~' || dir.startsWith('~/')) dir = path.join(os.homedir(), dir.slice(1));
    if (!path.isAbsolute(dir)) return sendJson(res, 400, { error: 'Indique un chemin complet, par exemple /Users/moi/Films' });
    dir = path.resolve(dir);
    let stat;
    try {
      stat = await fsp.stat(dir);
    } catch (e) {
      return sendJson(res, 400, { error: 'Ce dossier est introuvable' });
    }
    if (!stat.isDirectory()) return sendJson(res, 400, { error: "Ce chemin n'est pas un dossier" });
    if (!config.directories.includes(dir)) {
      config.directories.push(dir);
      saveConfig();
    }
    await getLibrary(true);
    return sendJson(res, 200, adminState());
  }
  if (url.pathname === '/api/visuals' && req.method === 'POST') {
    const body = await readJsonBody(req);
    config.tmdbKey = String(body.tmdbKey || '').trim();
    saveConfig();
    visuals.setTmdbKey(config.tmdbKey);
    await getLibrary(true);
    return sendJson(res, 200, adminState());
  }
  // Analyse des génériques : pause ou reprise (retenue dans config.json).
  if (url.pathname === '/api/segments' && req.method === 'POST') {
    const body = await readJsonBody(req);
    config.segmentsPaused = !!body.paused;
    saveConfig();
    segments.setPaused(config.segmentsPaused);
    return sendJson(res, 200, adminState());
  }
  // HTTPS : nom DynDNS de la box et activation du relais Caddy.
  if (url.pathname === '/api/https' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try {
      await https.configure(body);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    return sendJson(res, 200, adminState());
  }
  // Partage : invitations (création, réglages, nouveau code, déconnexion des appareils, suppression).
  // Le code d'une invitation n'est renvoyé qu'une fois, à sa création ou quand il est renouvelé.
  if (url.pathname === '/api/access' && req.method === 'POST') {
    const body = await readJsonBody(req);
    let created = null;
    try {
      const opts = { name: body.name, folders: body.folders, quality: body.quality, maxStreams: body.maxStreams };
      if (body.action === 'create') created = await access.create(opts, config.directories);
      else if (body.action === 'update') access.update(String(body.id), opts, config.directories);
      else if (body.action === 'reset') created = await access.resetCode(String(body.id));
      else if (body.action === 'revoke') access.revokeDevices(String(body.id));
      else if (body.action === 'delete') access.remove(String(body.id));
      else throw new Error('Action inconnue');
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    return sendJson(res, 200, Object.assign(adminState(), created ? { created } : {}));
  }
  if (url.pathname === '/api/directories/remove' && req.method === 'POST') {
    const body = await readJsonBody(req);
    config.directories = config.directories.filter(d => d !== body.path);
    saveConfig();
    await getLibrary(true);
    return sendJson(res, 200, adminState());
  }
  return sendJson(res, 404, { error: 'Introuvable' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const isAdminRoute = url.pathname === '/admin' || url.pathname === '/api/rescan' || url.pathname === '/api/browse' || url.pathname === '/api/visuals' ||
      url.pathname === '/api/access' || url.pathname === '/api/segments' || url.pathname === '/api/https' || url.pathname.startsWith('/api/directories');
    if (isAdminRoute) {
      if (!isLocalAdmin(req)) {
        return sendJson(res, 403, { error: "Sur l'ordinateur qui héberge le serveur, ouvre http://localhost:" + PORT + '/admin' });
      }
      return await handleAdmin(req, res, url);
    }
    if (/^\/(video|stream|api\/play|api\/start|api\/subs)\//.test(url.pathname)) {
      const name = (library.files.get(url.pathname.split('/').pop()) || {}).path;
      console.log(new Date().toLocaleTimeString('fr-FR'), req.method, url.pathname.split('/').slice(0, -1).join('/') + url.search.replace(/([?&])k=[^&]*&?/, '$1').replace(/[?&]$/, ''),
        name || '', req.headers.range ? '[Range ' + req.headers.range + ']' : '');
    }
    // L'adresse seule (« https://monnom.ddns.net ») ouvre l'appli.
    // Un lien d'invitation (« /?invitation=12345678 ») garde son code jusqu'à l'appli.
    if (url.pathname === '/tv' || url.pathname === '/') {
      res.writeHead(302, { Location: '/tv/' + url.search });
      return res.end();
    }
    const tvFile = /^\/tv\/([A-Za-z0-9._-]*)$/.exec(url.pathname);
    if (tvFile && req.method === 'GET') {
      const name = tvFile[1] || 'index.html';
      if (!TV_APP_FILES[name]) return sendJson(res, 404, { error: 'Introuvable' });
      res.writeHead(200, { 'Content-Type': TV_APP_FILES[name], 'Cache-Control': 'no-store' });
      return pipeFile(res, path.join(TV_APP_DIR, name));
    }
    // Depuis l'extérieur : code d'accès (POST en texte brut, sans demande préalable du navigateur), puis jeton k
    // dans chaque adresse (les images et la vidéo ne peuvent pas envoyer d'en-tête).
    const remote = isRemote(req);
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const cors = { 'Access-Control-Allow-Origin': '*' };
      let code = '';
      try {
        code = (await readText(req)).trim();
      } catch (e) {
        return sendJson(res, 400, { error: e.message }, cors);
      }
      if (!remote) return sendJson(res, 200, { token: '' }, cors);
      const result = await access.login(code, clientIp(req));
      return sendJson(res, result.token ? 200 : result.status, result.token ? { token: result.token, name: result.name } : { error: result.error, auth: true }, cors);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Méthode non autorisée' });
    // Invitation de l'appareil (depuis l'extérieur seulement) : dossiers visibles, qualité, lectures simultanées.
    let guest = null;
    if (remote) {
      const cors = { 'Access-Control-Allow-Origin': '*' };
      if (!access.enabled()) return sendJson(res, 403, { error: 'Le partage est désactivé : crée une invitation dans l\'administration' }, cors);
      guest = access.check(url.searchParams.get('k'));
      if (!guest) return sendJson(res, 401, { error: 'Code d\'accès demandé', auth: true }, cors);
    }
    const remoteQuality = guest ? guest.quality : null;
    // Vidéo hors des dossiers de l'invitation : comme si elle n'existait pas.
    const hidden = file => !!guest && !!file && !allowedPath(file.path, guest.folders);

    // L'application TV tourne depuis file:// : elle a besoin de CORS pour lire le catalogue.
    if (url.pathname === '/api/library') {
      const lib = await getLibrary(false);
      const home = guest && guest.folders ? guestView(lib, guest).home : homeRows(lib);
      // Disques débranchés : seulement à la maison (les noms des disques ne regardent pas les invités).
      return sendJson(res, 200, Object.assign({}, home, { scannedAt: lib.scannedAt, unplugged: guest ? [] : unpluggedNames(), share: guest ? guest.name : null }),
        { 'Access-Control-Allow-Origin': '*' });
    }
    // Permet à l'application de distinguer un format illisible d'un fichier inaccessible.
    const check = /^\/api\/check\/([0-9a-f]{16})$/.exec(url.pathname);
    if (check) {
      const cors = { 'Access-Control-Allow-Origin': '*' };
      const file = library.files.get(check[1]) || (await getLibrary(true)).files.get(check[1]);
      if (!file || hidden(file)) return sendJson(res, 200, { readable: false }, cors);
      try {
        const handle = await fsp.open(file.path, 'r');
        await handle.close();
        return sendJson(res, 200, { readable: true }, cors);
      } catch (e) {
        console.error('Lecture impossible :', file.path, e.code);
        return sendJson(res, 200, { readable: false }, cors);
      }
    }
    // Indique à la TV si elle peut lire le fichier tel quel, ou s'il faut le convertir.
    const planMatch = /^\/api\/play\/([0-9a-f]{16})$/.exec(url.pathname);
    if (planMatch) {
      const cors = { 'Access-Control-Allow-Origin': '*' };
      const file = library.files.get(planMatch[1]) || (await getLibrary(true)).files.get(planMatch[1]);
      if (!file || hidden(file)) return sendJson(res, 404, { error: 'Vidéo inconnue' }, cors);
      if (guest && streamLimitReached(guest)) return sendJson(res, 429, { error: LIMIT_MESSAGE, limit: true }, cors);
      try {
        const info = await probe(file);
        const plan = playPlan(file, info, url.searchParams.get('browser') === '1', remoteQuality);
        const v = info.video ? info.video.codec + ' ' + info.video.pixFmt : 'sans image';
        const au = info.audio ? info.audio.codec + ' ' + info.audio.channels + ' canaux' : 'sans son';
        console.log((url.searchParams.get('browser') === '1' ? '[navigateur] ' : '') + (plan.mode === 'stream' ? 'Conversion (' + plan.reason + ')' : 'Lecture directe') + ' — ' + file.ext.slice(1) + ', ' + v + ', ' + au + ' :', file.path);
        return sendJson(res, 200, Object.assign({ mode: plan.mode, reason: plan.reason, duration: info.duration }, tracksFor(file, info), segmentsFor(planMatch[1], file)), cors);
      } catch (e) {
        console.error('Analyse impossible (ffprobe absent ?) :', file.path, e.code || e.message);
        return sendJson(res, 200, Object.assign({ mode: 'direct', reason: '', duration: 0, audio: [], subs: [], defaultAudio: null }, segmentsFor(planMatch[1], file)), cors);
      }
    }
    // Génériques d'un épisode, redemandés par la TV tant que l'analyse n'est pas finie.
    const segMatch = /^\/api\/segments\/([0-9a-f]{16})$/.exec(url.pathname);
    if (segMatch) {
      const file = library.files.get(segMatch[1]);
      if (!file || hidden(file)) return sendJson(res, 404, { error: 'Vidéo inconnue' }, { 'Access-Control-Allow-Origin': '*' });
      return sendJson(res, 200, segmentsFor(segMatch[1], file), { 'Access-Control-Allow-Origin': '*' });
    }
    // La TV signale ici les erreurs de son lecteur, pour les voir dans ce terminal.
    if (url.pathname === '/api/log') {
      console.log('TV :', String(url.searchParams.get('m') || '').slice(0, 300),
        (library.files.get(url.searchParams.get('id')) || {}).path || '');
      return sendJson(res, 200, { ok: true }, { 'Access-Control-Allow-Origin': '*' });
    }
    const subMatch = /^\/api\/subs\/([0-9a-f]{16})$/.exec(url.pathname);
    if (subMatch) {
      const cors = { 'Access-Control-Allow-Origin': '*' };
      const file = library.files.get(subMatch[1]);
      if (!file || hidden(file)) return sendJson(res, 404, { error: 'Vidéo inconnue' }, cors);
      try {
        const cues = await subtitleCues(file, await probe(file), String(url.searchParams.get('s') || ''));
        return sendJson(res, 200, { cues }, cors);
      } catch (e) {
        console.error('Sous-titres illisibles :', file.path, (e.message || '').split('\n').slice(-2).join(' '));
        return sendJson(res, 500, { error: 'Sous-titres illisibles' }, cors);
      }
    }
    const startMatch = /^\/api\/start\/([0-9a-f]{16})$/.exec(url.pathname);
    if (startMatch) {
      const cors = { 'Access-Control-Allow-Origin': '*' };
      const file = library.files.get(startMatch[1]);
      const t = Math.max(0, Number(url.searchParams.get('t')) || 0);
      if (!file || hidden(file)) return sendJson(res, 404, { error: 'Vidéo inconnue' }, cors);
      try {
        const info = await probe(file);
        const began = Date.now();
        const real = await streamStart(file, info, t, streamChoice(info, url, remoteQuality).copyVideo);
        console.log('Départ réel : ' + real.toFixed(1) + ' s pour ' + t + ' s demandé (' + (Date.now() - began) + ' ms)');
        return sendJson(res, 200, { t: real }, cors);
      } catch (e) {
        return sendJson(res, 200, { t }, cors);
      }
    }
    const match = /^\/(video|poster|stream)\/([0-9a-f]{16})$/.exec(url.pathname);
    if (match) {
      if (match[1] === 'poster') {
        // Invité : seulement les visuels de ce qu'il peut voir.
        if (guest && guest.folders && !guestView(await getLibrary(false), guest).ids.has(match[2])) return sendJson(res, 404, { error: 'Introuvable' });
        return servePoster(req, res, match[2], url.searchParams.get('w') === '1');
      }
      let file = library.files.get(match[2]);
      if (!file) file = (await getLibrary(true)).files.get(match[2]);
      if (!file || hidden(file)) return sendJson(res, 404, { error: 'Vidéo inconnue' });
      if (guest && req.method === 'GET') {
        if (streamLimitReached(guest)) return sendJson(res, 429, { error: LIMIT_MESSAGE, limit: true });
        trackGuestStream(res, guest, file);
      }
      if (match[1] === 'video') return await serveVideo(req, res, file);
      if (match[1] === 'stream') {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Accept-Ranges': 'none' });
          return res.end();
        }
        return await serveStream(req, res, file, url, remoteQuality);
      }
    }
    return sendJson(res, 404, { error: 'Introuvable' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 400, { error: e.message });
    else res.destroy();
  }
});

// Lancé par l'application Mac : s'arrête si elle disparaît (plantage, arrêt forcé), avec Caddy (voir https.js).
const PARENT_PID = Number(process.env.VIDEOBOX_PARENT_PID) || 0;
if (PARENT_PID) {
  setInterval(() => {
    try { process.kill(PARENT_PID, 0); } catch (e) { process.exit(0); }
  }, 3000).unref();
}

// Port déjà pris (un autre serveur VidéoBox lancé avec npm start, par exemple) : message clair, puis arrêt.
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error('Le port ' + PORT + ' est déjà utilisé : un autre serveur VidéoBox tourne sans doute déjà.');
  else console.error('Serveur :', e.message);
  process.exit(98);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Administration (sur cet ordinateur) : http://localhost:' + PORT + '/admin');
  console.log('Aperçu de l\'appli TV dans un navigateur : http://localhost:' + PORT + '/tv/');
  lanUrls().forEach(u => console.log('Adresse à saisir sur la TV : ' + u));
  scan();
  https.start();
});
