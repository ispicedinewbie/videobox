'use strict';
// Génération automatique des visuels, enregistrés dans un dossier à part (jamais dans les dossiers de vidéos).
// Films : TMDB (si une clé est configurée), sinon Wikipédia (anglais, puis français via Wikidata).
// Animes (films et séries) : AniList, qui fournit des bannières larges sans clé. Séries : TMDB, sinon TVmaze.
// Rien trouvé, ou épisode : une image extraite de la vidéo par ffmpeg.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const RETRY_MS = 7 * 24 * 3600 * 1000;
// Après une erreur réseau, la recherche en ligne est retentée une heure plus tard.
const ERROR_RETRY_MS = 3600 * 1000;
// Nouvelles tentatives d'extraction d'image : 2 min, 10 min, 1 h (ensuite RETRY_MS).
const FRAME_RETRY_MS = [2 * 60 * 1000, 10 * 60 * 1000, 3600 * 1000];
// Version de la recherche : les visuels de secours d'une version plus ancienne sont recherchés à nouveau.
const SEARCH_VERSION = 6;

// Catégories de l'accueil, déduites des genres (en anglais) donnés par TVmaze, Wikidata ou TMDB.
const CATEGORIES = [
  ['Animes', /\banime\b/i],
  ['Animation', /animat|cartoon/i],
  ['Action & aventure', /action|adventure|martial|swashbuckler|superhero/i],
  ['Comédies', /comed|humou?r|parody|sitcom/i],
  ['Science-fiction & fantastique', /science.?fiction|sci-?fi|fantasy|supernatural|superhero|dystopi|cyberpunk|space/i],
  ['Policiers & thrillers', /thriller|crime|mystery|detective|noir|suspense|legal/i],
  ['Drames', /drama/i],
  ['Horreur', /horror|zombie/i],
  ['Romance', /romance|romantic/i],
  ['Famille & enfants', /family|children|kids/i],
  ['Documentaires', /documentar/i],
  ['Guerre & histoire', /\bwar\b|histor/i],
  ['Sport', /sport/i],
  ['Musique', /music/i]
];

// Au plus 3 catégories par vidéo. Une animation japonaise est rangée dans Animes, pas dans Animation.
function categorize(genres, japanese) {
  const text = genres.join(' | ');
  let cats = CATEGORIES.filter(c => c[1].test(text)).map(c => c[0]);
  if (japanese && cats.indexOf('Animation') !== -1 && cats.indexOf('Animes') === -1) cats.unshift('Animes');
  if (cats.indexOf('Animes') !== -1) cats = cats.filter(c => c !== 'Animation' && c !== 'Famille & enfants');
  return cats.slice(0, 3);
}

// Genres TMDB (identifiants fixes) traduits en anglais pour categorize().
const TMDB_GENRES = {
  28: 'action', 12: 'adventure', 16: 'animation', 35: 'comedy', 80: 'crime', 99: 'documentary', 18: 'drama',
  10751: 'family', 14: 'fantasy', 36: 'history', 27: 'horror', 10402: 'music', 9648: 'mystery', 10749: 'romance',
  878: 'science fiction', 53: 'thriller', 10752: 'war', 37: 'western', 10759: 'action adventure', 10762: 'kids',
  10765: 'science fiction fantasy', 10768: 'war'
};
const UA = { 'User-Agent': 'Videotheque/1.0 (application personnelle)' };
// Délai entre deux requêtes, pour rester sous les limites de chaque service.
const PACE = { wiki: 1000, tvmaze: 600, tmdb: 150, anilist: 2100 };

// Barre de progression sur une seule ligne du terminal, redessinée sur place. Les autres messages du serveur
// s'affichent au-dessus d'elle. Hors terminal (sortie redirigée), une ligne est écrite toutes les 25 vidéos.
const progress = (() => {
  const tty = process.stdout.isTTY;
  let current = '';
  const clear = () => { if (current) process.stdout.write('\r\x1b[2K'); };
  const redraw = () => { if (current) process.stdout.write(current); };
  if (tty) {
    ['log', 'error', 'warn'].forEach(method => {
      const original = console[method].bind(console);
      console[method] = (...args) => {
        clear();
        original(...args);
        redraw();
      };
    });
  }
  return {
    show(line, milestone) {
      if (!tty) {
        if (milestone) console.log(line);
        return;
      }
      const max = (process.stdout.columns || 120) - 1;
      clear();
      current = line.length > max ? line.slice(0, max - 1) + '…' : line;
      process.stdout.write(current);
    },
    end() {
      if (tty && current) process.stdout.write('\n');
      current = '';
    }
  };
})();

function createVisuals(options) {
  const dir = options.dir;
  const indexPath = path.join(dir, 'index.json');
  let index = {};
  let tmdbKey = options.tmdbKey || '';
  // Deux files traitées en parallèle : les films et séries (recherche en ligne, une à la fois pour respecter
  // les limites des services) et les épisodes (image extraite par ffmpeg, FRAME_WORKERS à la fois).
  const titleQueue = [];
  const episodeQueue = [];
  const queued = new Set();
  const lastCall = {};
  // Délai entre requêtes, allongé après chaque refus (429) : on se fait moins bloquer qu'en insistant.
  const pacing = Object.assign({}, PACE);
  const FRAME_WORKERS = 2;
  let titleWorker = false;
  let episodeWorkers = 0;
  let batch = null;
  let ticker = null;
  // Ce que fait chaque file en ce moment, pour la barre de progression.
  let lastRun = null;
  const activity = { title: null, episodes: [] };
  const stats = { found: 0, frames: 0, missing: 0, errors: 0 };
  let saveTimer = null;

  try {
    index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (e) {
    index = {};
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fsp.mkdir(dir, { recursive: true })
        .then(() => fsp.writeFile(indexPath + '.tmp', JSON.stringify(index)))
        .then(() => fsp.rename(indexPath + '.tmp', indexPath))
        .catch(e => console.error('Index des visuels non enregistré :', e.message));
    }, 1000);
  }

  // wide : l'image large (fond d'écran), sinon l'image des cartes.
  function pathFor(id, wide) {
    const entry = index[id];
    const file = entry && (wide ? entry.wideFile : entry.file);
    return file ? path.join(dir, file) : null;
  }

  // Associe un visuel déjà généré à l'élément, ou le met en file d'attente.
  // task : { id, kind: 'movie' | 'series' | 'episode', title, file (chemin de la vidéo) }
  function attach(item, task) {
    const entry = index[task.id];
    const age = entry ? Date.now() - entry.at : 0;
    const hasFile = entry && entry.file && fs.existsSync(path.join(dir, entry.file));
    if (hasFile) {
      item.poster = true;
      item.art = entry.art;
      item.wide = !!(entry.wideFile && fs.existsSync(path.join(dir, entry.wideFile)));
    }
    // À refaire : après une erreur réseau (1 h), une ancienne version de la recherche (films et séries),
    // ou une recherche sans résultat en ligne de plus de 7 jours. Un visuel trouvé en ligne est gardé.
    let retry = false;
    if (entry && entry.error) retry = age > ERROR_RETRY_MS;
    // Film sans année confondu avec sa suite par l'ancienne recherche : une seule nouvelle recherche.
    else if (entry && task.kind === 'movie' && entry.name && !entry.exact && !splitYear(task.title).year && longerName(task.title, entry.name)) retry = true;
    // Rien trouvé en ligne, et le titre est mieux nettoyé qu'alors (« 94  Wall-E » devenu « Wall-E ») : on recommence.
    else if (entry && task.kind === 'movie' && entry.source === 'frame' && entry.title !== task.title) retry = true;
    // Corrections de la recherche (affiches libres, noms communs à toutes les langues, noms encombrés) : une seule
    // nouvelle recherche, pour les films et séries sans visuel en ligne ou sans nom.
    else if (entry && entry.kind !== 'episode' && task.kind !== 'episode' && entry.fix !== 2 &&
      (entry.source === 'frame' || !entry.file || (entry.name === '' && entry.year !== undefined))) retry = true;
    // Prise pour un épisode, reconnue depuis comme un film : jamais cherchée en ligne.
    else if (entry && entry.kind === 'episode' && task.kind === 'movie') retry = true;
    // Image impossible à extraire : souvent une vidéo encore en cours de copie. Réessayée vite, puis espacée
    // (fichier abîmé). Fiche sans image d'avant ce suivi (tries absent) : réessayée tout de suite.
    else if (entry && entry.tries) retry = age > (FRAME_RETRY_MS[entry.tries - 1] || RETRY_MS);
    else if (entry && !entry.file && entry.tries === undefined && task.file) retry = true;
    else if (entry && entry.kind !== 'episode' && (entry.v || 1) < SEARCH_VERSION) retry = true;
    // Anime trouvé avant l'ajout d'AniList : on cherche sa bannière.
    else if (entry && entry.kind !== 'episode' && !entry.ani && entry.source !== 'anilist' && entry.source !== 'tmdb' &&
      (entry.genres || []).indexOf('Animes') !== -1) retry = true;
    else if (entry && entry.kind !== 'episode' && (!entry.file || entry.source === 'frame')) retry = age > RETRY_MS;
    else if (entry && !entry.file) retry = age > RETRY_MS;
    if (entry && (hasFile || !entry.file) && !retry) return;
    if (queued.has(task.id)) return;
    queued.add(task.id);
    task.item = item;
    (task.kind === 'episode' ? episodeQueue : titleQueue).push(task);
    run();
  }

  function setTmdbKey(key) {
    if (key === tmdbKey) return;
    tmdbKey = key;
    // Nouvelle clé : les films et séries sans visuel TMDB sont recherchés à nouveau.
    Object.keys(index).forEach(id => {
      const e = index[id];
      if (e.kind !== 'episode' && e.source !== 'tmdb') {
        [e.file, e.wideFile].forEach(f => { if (f) fsp.unlink(path.join(dir, f)).catch(() => {}); });
        delete index[id];
      }
    });
    save();
  }

  // Totaux de l'index (pas seulement depuis le démarrage) : films et séries avec visuel en ligne, miniatures d'épisodes.
  function totals() {
    const t = { titles: 0, online: 0, categorized: 0, episodes: 0 };
    Object.keys(index).forEach(id => {
      const e = index[id];
      if (e.kind === 'episode') { if (e.file) t.episodes++; return; }
      if (e.kind === 'studio') return;
      t.titles++;
      if (e.file && e.source !== 'frame') t.online++;
      if (e.genres && e.genres.length) t.categorized++;
    });
    return t;
  }

  function status() {
    return Object.assign({ dir, pending: titleQueue.length + episodeQueue.length, errors: stats.errors, tmdb: !!tmdbKey, progress: snapshot(), lastRun }, totals());
  }

  async function pace(service) {
    const wait = (lastCall[service] || 0) + pacing[service] - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastCall[service] = Date.now();
  }

  const SERVICE_NAMES = { wiki: 'Wikipédia/Wikidata', tvmaze: 'TVmaze', tmdb: 'TMDB', anilist: 'AniList' };

  function step(text) {
    if (activity.title) activity.title.step = text;
  }

  // body : requête POST en JSON (AniList), sinon GET.
  async function getJson(service, url, headers, body) {
    let res;
    // « Trop de requêtes » (429) : on attend le délai demandé par le service, puis on réessaie.
    for (let attempt = 0; ; attempt++) {
      await pace(service);
      step(/wikidata/.test(url) ? 'Wikidata' : SERVICE_NAMES[service]);
      res = await fetch(url, body ? {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
        headers: Object.assign({}, UA, { 'Content-Type': 'application/json', Accept: 'application/json' }, headers)
      } : { headers: Object.assign({}, UA, headers), signal: AbortSignal.timeout(15000) });
      if (res.status !== 429 || attempt === 4) break;
      const wait = Math.min(120, Number(res.headers.get('retry-after')) || 10 * (attempt + 1));
      lastCall[service] = Date.now() + wait * 1000;
      pacing[service] = Math.min(5000, Math.round(pacing[service] * 1.5));
      step(SERVICE_NAMES[service] + ' demande d\'attendre ' + wait + ' s');
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(service + ' : HTTP ' + res.status);
    return res.json();
  }

  // Titre pour la recherche : sans crochets, saison, « INTEGRALE », « VOSTFR »… ; l'année à part.
  function splitYear(title) {
    let t = String(title);
    const y = /\((\d{4})\)|\b((?:19|20)\d{2})\b/.exec(t);
    const year = y ? y[1] || y[2] : '';
    t = t.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ').replace(/\b(?:19|20)\d{2}\s*-\s*(?:19|20)\d{2}\b/g, ' ')
      .replace(/\b(?:19|20)\d{2}\b/g, ' ').replace(/\b\d+\s*(?:ep|eps|episodes?|épisodes?)\b/gi, ' ')
      .replace(/\b(?:int[ée]grale?|integral|compl[eè]te?|vostfr|vostf|vost|vff|vfq|vf|multi|remastered|remaster|uhd|hd|4k|nc|ad|raw)\b/gi, ' ')
      .replace(/\b(?:saison|season|volume|vol|part(?:ie)?)\s*\d+\b/gi, ' ')
      .replace(/\bS\d{1,2}(?:E\d{1,4})?\b/gi, ' ')
      .replace(/\s+/g, ' ').replace(/^[\s\-–:]+|[\s\-–:]+$/g, '').trim();
    return { name: t || String(title).trim(), year };
  }

  function norm(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }

  async function tmdb(kind, title) {
    const { name, year } = splitYear(title);
    const bearer = tmdbKey.length > 40;
    const params = new URLSearchParams({ query: name, language: 'fr-FR', include_adult: 'false' });
    if (!bearer) params.set('api_key', tmdbKey);
    if (year) params.set(kind === 'movie' ? 'year' : 'first_air_date_year', year);
    const data = await getJson('tmdb', 'https://api.themoviedb.org/3/search/' + (kind === 'movie' ? 'movie' : 'tv') + '?' + params,
      bearer ? { Authorization: 'Bearer ' + tmdbKey } : {});
    const hit = data && data.results && data.results.find(r => r.backdrop_path || r.poster_path);
    if (!hit) return null;
    const genres = categorize((hit.genre_ids || []).map(id => TMDB_GENRES[id] || ''), hit.original_language === 'ja');
    const info = { genres, name: hit.title || hit.name || '', year: (hit.release_date || hit.first_air_date || '').slice(0, 4) };
    return Object.assign({
      poster: hit.poster_path ? 'https://image.tmdb.org/t/p/w500' + hit.poster_path : null,
      wide: hit.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + hit.backdrop_path : null
    }, info);
  }

  const TYPE = {
    movie: /\bfilm\b|\bmovie\b/i,
    // Série télévisée ou anime, pas le manga ni le roman dont elle est tirée.
    series: /television|t[ée]l[ée]vis|\banime\b|animated series|s[ée]rie d'animation|web series|miniseries|sitcom/i
  };
  const WIKI = lang => 'https://' + lang + '.wikipedia.org/w/api.php?format=json&action=query&';

  async function wikiImage(enTitle) {
    const props = await getJson('wiki', WIKI('en') + new URLSearchParams({ titles: enTitle, prop: 'pageprops', redirects: '1' }));
    const page = Object.values((props && props.query && props.query.pages) || {})[0];
    // page_image_free : affiche libre de droits (vieux films).
    const file = page && page.pageprops && (page.pageprops.page_image || page.pageprops.page_image_free);
    if (!file) return null;
    const info = await getJson('wiki', WIKI('en') + new URLSearchParams({ titles: 'File:' + file, prop: 'imageinfo', iiprop: 'url', iiurlwidth: '600' }));
    const img = Object.values((info && info.query && info.query.pages) || {})[0];
    const url = img && img.imageinfo && img.imageinfo[0] && (img.imageinfo[0].thumburl || img.imageinfo[0].url);
    return url ? { url, art: 'tall' } : null;
  }

  // 1. Wikipédia anglais : article dont la description indique le type (et l'année si connue).
  // 2. Wikipédia français (titres français), puis Wikidata pour rejoindre l'article anglais et son affiche.
  async function wiki(kind, title) {
    const { name, year } = splitYear(title);
    const word = kind === 'movie' ? 'film' : 'series';
    const search = await getJson('wiki', WIKI('en') + new URLSearchParams({
      generator: 'search', gsrsearch: name + (year ? ' ' + year : '') + ' ' + word, gsrlimit: '5', prop: 'pageprops'
    }));
    const pages = Object.values((search && search.query && search.query.pages) || {}).sort((a, b) => a.index - b.index);
    const en = exactFirst(pages, p => p.title, name).find(p => {
      const desc = (p.pageprops && p.pageprops['wikibase-shortdesc']) || '';
      return p.pageprops && (p.pageprops.page_image || p.pageprops.page_image_free) && typeOk(kind, desc) && (!year || desc.indexOf(year) !== -1) &&
        similar(p.title, name);
    });
    if (en) return withGenres(await wikiImage(en.title) || {}, en.pageprops.wikibase_item);

    const fr = await getJson('wiki', WIKI('fr') + new URLSearchParams({
      generator: 'search', gsrsearch: name + (year ? ' ' + year : '') + ' ' + (kind === 'movie' ? 'film' : 'série'), gsrlimit: '5', prop: 'pageprops'
    }));
    const frPages = exactFirst(Object.values((fr && fr.query && fr.query.pages) || {}).sort((a, b) => a.index - b.index)
      .filter(p => p.pageprops && p.pageprops.wikibase_item && similar(p.title, name)), p => p.title, name);
    if (!frPages.length) return wikidataSearch(kind, name, year);
    const ids = frPages.map(p => p.pageprops.wikibase_item);
    const wd = await getJson('wiki', 'https://www.wikidata.org/w/api.php?format=json&' + new URLSearchParams({
      action: 'wbgetentities', ids: ids.join('|'), props: 'descriptions|sitelinks', languages: 'en|fr', sitefilter: 'enwiki'
    }));
    const entities = ids.map(id => wd && wd.entities && wd.entities[id]).filter(Boolean);
    const desc = e => Object.values(e.descriptions || {}).map(d => d.value).join(' ');
    const typed = entities.filter(e => typeOk(kind, desc(e)));
    const pick = typed.find(e => year && desc(e).indexOf(year) !== -1) || typed[0];
    if (pick) return withGenres(pick.sitelinks && pick.sitelinks.enwiki && await wikiImage(pick.sitelinks.enwiki.title) || {}, pick.id);
    return wikidataSearch(kind, name, year);
  }

  // Description compatible : un film pour un film ; pour une série, une série télévisée ou un anime, mais pas un film.
  function typeOk(kind, desc) {
    return TYPE[kind].test(desc) && !(kind === 'series' && /\bfilm\b|\bmovie\b/i.test(desc));
  }

  // Dernier recours : recherche directe dans Wikidata (une série animée sans article Wikipédia à elle).
  async function wikidataSearch(kind, name, year) {
    for (const lang of ['en', 'fr']) {
      const data = await getJson('wiki', 'https://www.wikidata.org/w/api.php?format=json&' + new URLSearchParams({
        action: 'wbsearchentities', search: name, language: lang, uselang: 'en', type: 'item', limit: '10'
      }));
      // match.text : le nom trouvé dans la langue cherchée (label peut être en anglais : « Attack on Titan »).
      const textOf = h => (h.match && h.match.text) || h.label || '';
      const hits = exactFirst(((data && data.search) || []).filter(h => typeOk(kind, h.description || '') && similar(textOf(h), name)), textOf, name);
      const pick = hits.find(h => year && (h.description || '').indexOf(year) !== -1) || hits[0];
      if (!pick) continue;
      const links = await getJson('wiki', 'https://www.wikidata.org/w/api.php?format=json&' + new URLSearchParams({
        action: 'wbgetentities', ids: pick.id, props: 'sitelinks', sitefilter: 'enwiki'
      }));
      const enwiki = links && links.entities && links.entities[pick.id] && links.entities[pick.id].sitelinks && links.entities[pick.id].sitelinks.enwiki;
      return withGenres(enwiki && await wikiImage(enwiki.title) || {}, pick.id);
    }
    return null;
  }

  async function withGenres(hit, qid) {
    if (!hit || !qid) return hit;
    try {
      Object.assign(hit, await wikidataInfo(qid));
    } catch (e) {
      hit.genres = [];
    }
    return hit;
  }

  // Wikidata : titre français (sinon anglais), année de sortie (P577), genres : genre (P136) et nature
  // de l'œuvre (P31), libellés en anglais ; pays d'origine (P495) Japon = Q17 ;
  // saga : « fait partie de la série » (P179), sinon franchise (P8345) ; studios : sociétés de production (P272).
  async function wikidataInfo(qid) {
    const api = 'https://www.wikidata.org/w/api.php?format=json&action=wbgetentities&';
    const data = await getJson('wiki', api + new URLSearchParams({ ids: qid, props: 'claims|labels', languages: 'fr|en|mul' }));
    const entity = (data && data.entities && data.entities[qid]) || {};
    const claims = entity.claims || {};
    // mul : libellé commun à toutes les langues (« WALL-E »).
    const label = entity.labels && (entity.labels.fr || entity.labels.en || entity.labels.mul);
    const date = (claims.P577 || []).map(c => c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value && c.mainsnak.datavalue.value.time)
      .filter(Boolean).sort()[0];
    const info = { name: label ? label.value : '', enName: ((entity.labels && (entity.labels.en || entity.labels.mul)) || {}).value || '',
      year: date ? date.slice(1, 5) : '', genres: [], sagas: [], studios: [] };
    const ids = prop => (claims[prop] || []).map(c => c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value && c.mainsnak.datavalue.value.id).filter(Boolean);
    const genreIds = ids('P136').concat(ids('P31')).slice(0, 40);
    const sagaIds = ids('P179').slice(0, 3).concat(ids('P8345').slice(0, 2));
    const studioIds = ids('P272').slice(0, 4);
    const all = genreIds.concat(sagaIds, studioIds);
    if (!all.length) return info;
    const labels = await getJson('wiki', api + new URLSearchParams({ ids: all.join('|'), props: 'labels', languages: 'fr|en|mul' }));
    const labelOf = (id, lang) => {
      const l = labels && labels.entities && labels.entities[id] && labels.entities[id].labels;
      return l ? (lang === 'en' ? l.en || l.mul || l.fr : l.fr || l.en || l.mul) : null;
    };
    info.genres = categorize(genreIds.map(id => labelOf(id, 'en')).filter(Boolean).map(l => l.value), ids('P495').indexOf('Q17') !== -1);
    info.studios = studioIds.map(id => ({ id, name: (labelOf(id, 'fr') || {}).value })).filter(x => x.name);
    // Pas une saga : une liste ou une filmographie (« list of Illumination films », « Studio Ghibli Feature Films »),
    // ni le nom d'un studio (« Pixar »). La série (P179) passe avant la franchise (P8345).
    const studioWords = info.studios.map(x => norm(x.name).split(' ')[0]);
    const isSaga = x => x.name && !/\b(list|liste|films?|feature|canon|filmograph|œuvres|works)\b/i.test(x.name) &&
      studioWords.indexOf(norm(x.name).split(' ')[0]) === -1;
    const series = ids('P179').map(id => ({ id, name: (labelOf(id, 'fr') || {}).value })).filter(isSaga);
    const franchise = ids('P8345').map(id => ({ id, name: (labelOf(id, 'fr') || {}).value })).filter(isSaga);
    info.sagas = (series.length ? series : franchise).slice(0, 1);
    return info;
  }

  // Évite les homonymes : au moins deux tiers des mots du titre cherché (hors petits mots) dans le titre trouvé.
  // « Death Note » ne correspond pas à « Dr Death ».
  const SMALL = ['le', 'la', 'les', 'l', 'un', 'une', 'des', 'du', 'de', 'd', 'et', 'the', 'a', 'an', 'of', 'and'];
  function similar(found, wanted) {
    // « Spiderman » et « Spider Man » : même titre une fois les espaces retirés.
    if (norm(found).replace(/ /g, '').indexOf(norm(wanted).replace(/ /g, '')) !== -1) return true;
    const a = norm(found).split(' ');
    const b = norm(wanted).split(' ').filter(w => w.length > 1 && SMALL.indexOf(w) === -1);
    if (!b.length) return true;
    return b.filter(w => a.indexOf(w) !== -1).length >= Math.ceil(b.length * 2 / 3);
  }

  // Titre identique (hors accents, ponctuation, parenthèse finale) : passe avant un titre qui a des mots en plus.
  // « Oups ! J'ai raté l'arche… » avant « Oups ! J'ai encore raté l'arche… ».
  function sameTitle(a, b) {
    const compact = t => norm(String(t).replace(/\([^)]*\)\s*$/, '')).replace(/ /g, '');
    return !!compact(a) && compact(a) === compact(b);
  }

  function exactFirst(list, titleOf, wanted) {
    return list.filter(x => sameTitle(titleOf(x), wanted)).concat(list.filter(x => !sameTitle(titleOf(x), wanted)));
  }

  // Le nom trouvé contient tous les mots du titre, et d'autres : peut-être une suite prise pour le film.
  function longerName(title, found) {
    const a = norm(title).split(' ');
    const b = norm(found).split(' ');
    return !sameTitle(title, found) && a.every(w => b.indexOf(w) !== -1) && b.length > a.length;
  }

  /* ---------- Seconde chance : noms de fichiers encombrés ---------- */

  const TAGS = /\b(?:avi|mkv|mp4|mp3|divx|xvid|dvd ?rip|ld ?rip|br ?rip|bd ?rip|rip|dvd|sd|hd ?light|true ?french|french|fran[cç]ais|vfstfr|vostfr|vost|vff|vfq|vf2?|vo|multi|ad|integrale?|version|[ée]dition(?: (?:exclusive|collector|sp[ée]ciale|int[ée]grale|prestige|platinum|diamant))?|exclusive|collector)\b/gi;

  // Titres possibles, du plus sûr au moins sûr. cut : des mots inconnus (pseudo, équipe) ont été retirés.
  // Les numéros de suite ne sont jamais retirés (« Le Roi Lion 2 » ne devient pas « Le Roi Lion »).
  function altTitles(title) {
    const raw = String(title).normalize('NFC');
    const year = (/(?:^|[^\d])((?:19|20)\d{2})(?!\d)/.exec(raw) || [])[1] || '';
    const clean = t => t.replace(/\b(?:19|20)\d{2}\b/g, ' ').replace(/^\s*(?:walt\s+)?disney\s+-\s+/i, ' ')
      .replace(TAGS, ' ').replace(/([a-zà-ÿ]{3,})(\d{1,2})\b/gi, '$1 $2').replace(/\b\d \d\b/g, ' ')
      .replace(/[^\p{L}\p{N}'’]+/gu, ' ').trim();
    const main = clean(raw.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' '));
    const list = [];
    const add = (words, cut) => {
      const t = words.join(' ').trim();
      if (norm(t).length > 2 && !/^\d+$/.test(t) && !list.some(x => norm(x.title) === norm(t))) list.push({ title: t, cut });
    };
    let words = main.split(' ');
    add(words, false);
    // Numéro de classement devant le titre (« 34 Le Trésor… », « 2-Kuzco 2 »).
    if (/^\d{1,3}$/.test(words[0]) && words.length > 2) { words = words.slice(1); add(words, false); }
    // Titre entre parenthèses : « … (FernGully 2, 1998) ».
    (raw.match(/\([^)]*[a-zà-ÿ]{3}[^)]*\)/gi) || []).forEach(p => add(clean(p.slice(1, -1)).split(' '), false));
    const number = w => /^\d{1,2}$/.test(w);
    // Jusqu'au numéro de la suite, sans le sous-titre : « Le Roi Lion 2 ».
    const last = words.map(number).lastIndexOf(true);
    if (year && last > 0 && last < words.length - 1) add(words.slice(0, last + 1), true);
    const drop = (from, to) => {
      const removed = words.slice(0, from).concat(words.slice(to));
      const left = words.slice(from, to);
      if (left.length && !removed.some(number) && (left.length > 1 || year)) add(left, true);
    };
    drop(0, words.length - 1);
    drop(1, words.length);
    if (year) drop(0, words.length - 2);
    return { year, list: list.slice(0, 6) };
  }

  // Article dont le titre (ou une redirection, comme « Shrek 3 » vers « Shrek le troisième ») est exactement le titre
  // cherché, éventuellement suivi d'un sous-titre s'il porte un numéro, et qui décrit un film. L'année, si elle est
  // connue, doit correspondre ; on ne s'en passe que si aucun mot n'a été retiré (année d'une réédition). Sans année,
  // plusieurs films possibles : on s'abstient.
  async function wikiExact(title) {
    const { year, list } = altTitles(title);
    for (const cand of list) {
      for (const lang of ['fr', 'en']) {
        const data = await getJson('wiki', WIKI(lang) + new URLSearchParams({
          list: 'search', srsearch: cand.title + ' film', srlimit: '8', srprop: 'redirecttitle'
        }));
        const numbered = /\b\d{1,2}\b/.test(cand.title);
        const same = t => !!t && (sameTitle(t, cand.title) || (numbered && norm(t).indexOf(norm(cand.title) + ' ') === 0));
        const titles = ((data && data.query && data.query.search) || []).filter(x => same(x.title) || same(x.redirecttitle)).map(x => x.title);
        // Redirection directe : « Shrek 3 » mène à « Shrek le troisième ».
        if (numbered) titles.push(cand.title.toLowerCase().replace(/(^|\s)(\p{L})/gu, (m, a, b) => a + b.toUpperCase()));
        if (!titles.length) continue;
        const props = await getJson('wiki', WIKI(lang) + new URLSearchParams({ titles: titles.join('|'), prop: 'pageprops', redirects: '1' }));
        const pages = Object.values((props && props.query && props.query.pages) || {}).filter(p => p.pageprops && p.pageprops.wikibase_item);
        const titleOf = {};
        pages.forEach(p => { titleOf[p.pageprops.wikibase_item] = p.title; });
        const ids = Object.keys(titleOf);
        if (!ids.length) continue;
        const wd = await getJson('wiki', 'https://www.wikidata.org/w/api.php?format=json&' + new URLSearchParams({
          action: 'wbgetentities', ids: ids.join('|'), props: 'descriptions|sitelinks', languages: 'en|fr', sitefilter: 'enwiki'
        }));
        const films = ids.map(id => wd && wd.entities && wd.entities[id]).filter(Boolean)
          .map(e => ({ e, desc: Object.values(e.descriptions || {}).map(d => d.value).join(' ') }))
          .filter(x => typeOk('movie', x.desc) && !/film series|s[ée]rie de films|franchise|soundtrack|bande originale|character|personnage|video ?game|jeu vid[ée]o/i.test(x.desc));
        const dated = films.filter(x => year && x.desc.indexOf(year) !== -1);
        const exact = films.filter(x => sameTitle(titleOf[x.e.id], cand.title));
        const only = films.length === 1 ? films[0] : exact.length === 1 ? exact[0] : null;
        const pick = dated[0] || (!year || !cand.cut ? only : null);
        if (!pick) continue;
        const link = pick.e.sitelinks && pick.e.sitelinks.enwiki;
        return withGenres(link && await wikiImage(link.title) || {}, pick.e.id);
      }
    }
    return null;
  }

  async function tvmaze(title) {
    const { name } = splitYear(title);
    const data = await getJson('tvmaze', 'https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(name));
    const result = (data || []).find(r => r.show && similar(r.show.name, name));
    const hit = result && result.show;
    if (!hit) return null;
    const genres = categorize((hit.genres || []).concat(hit.type === 'Animation' ? ['animation'] : [], hit.type === 'Documentary' ? ['documentary'] : []),
      hit.language === 'Japanese');
    const images = await getJson('tvmaze', 'https://api.tvmaze.com/shows/' + hit.id + '/images');
    const bg = (images || []).filter(i => i.type === 'background' && i.resolutions && i.resolutions.original);
    const best = bg.find(i => i.main) || bg[0];
    const poster = hit.image && hit.image.original;
    if (!best && !poster) return null;
    return { poster: poster || null, wide: best ? best.resolutions.original.url : null, genres };
  }

  async function download(url, name) {
    const id = name;
    step('téléchargement de l\'image');
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error('image : HTTP ' + res.status);
    const type = res.headers.get('content-type') || '';
    const ext = /png/.test(type) ? '.png' : /webp/.test(type) ? '.webp' : '.jpg';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000) throw new Error('image vide');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, id + ext), buf);
    return id + ext;
  }

  // Image tirée de la vidéo, à 20 % de sa durée (après le générique de début).
  async function frame(task, suffix) {
    if (task.kind !== 'episode') step('extraction d\'une image de la vidéo');
    let duration = 0;
    try {
      duration = (await options.probe(task.file)).duration || 0;
    } catch (e) { /* sans durée, on prend une image vers la première minute */ }
    const at = duration ? Math.min(duration * 0.2, 900) : 60;
    await fsp.mkdir(dir, { recursive: true });
    const out = path.join(dir, task.id + (suffix || '') + '.jpg');
    await options.run(options.ffmpeg, ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-ss', at.toFixed(1), '-i', task.file,
      '-frames:v', '1', '-vf', "scale='min(960,iw)':-2", '-q:v', '4', out]);
    const stat = await fsp.stat(out);
    if (!stat.size) throw new Error('image vide');
    return task.id + (suffix || '') + '.jpg';
  }

  // AniList (API publique, sans clé) : bannière large d'un anime, sinon son affiche.
  // Retenu seulement si un de ses titres (romaji, anglais, japonais, alternatifs) correspond, au bon format
  // (film ou série) et, quand l'année est connue, de la même année (à un an près).
  const ANILIST_QUERY = 'query ($search: String) { Page(perPage: 8) { media(search: $search, type: ANIME, sort: SEARCH_MATCH) {' +
    ' format startDate { year } title { romaji english native } synonyms bannerImage coverImage { extraLarge large }' +
    ' genres countryOfOrigin } } }';

  function titlesOf(m) {
    return [m.title.romaji, m.title.english, m.title.native].concat(m.synonyms || []).filter(Boolean);
  }

  async function anilist(kind, names, year) {
    for (const name of names) {
      if (!name) continue;
      const data = await getJson('anilist', 'https://graphql.anilist.co', {}, { query: ANILIST_QUERY, variables: { search: name } });
      const list = (data && data.data && data.data.Page && data.data.Page.media) || [];
      const matches = list.filter(m => {
        const movie = m.format === 'MOVIE';
        if (kind === 'movie' ? !movie : movie || m.format === 'MUSIC') return false;
        const start = m.startDate && m.startDate.year;
        if (year && start && Math.abs(start - Number(year)) > 1) return false;
        return titlesOf(m).some(t => similar(t, name));
      });
      // Titre identique d'abord ; sinon la première fiche avec bannière (« Demon Slayer: Kimetsu no Yaiba »
      // plutôt qu'un court anime dont un titre alternatif serait « Demon Slayer ») ; sinon la première.
      const exact = matches.find(m => m.bannerImage && titlesOf(m).some(t => norm(t) === norm(name)));
      const hit = exact || matches.find(m => m.bannerImage) || matches[0];
      if (!hit) continue;
      const genres = categorize((hit.genres || []).concat(['animation'], hit.countryOfOrigin === 'JP' ? ['anime'] : []), hit.countryOfOrigin === 'JP');
      const cover = hit.coverImage && (hit.coverImage.extraLarge || hit.coverImage.large);
      if (cover || hit.bannerImage) return { poster: cover || null, wide: hit.bannerImage || null, genres };
    }
    return null;
  }

  async function find(task) {
    if (task.kind === 'episode') return null;
    // Titre générique : aucune chance de trouver la bonne œuvre, seulement un homonyme.
    const name = norm(splitYear(task.title).name);
    if (!name || /^(sans titre|untitled|video|film|movie|nouveau dossier|new folder|\d+)$/.test(name)) return null;
    // Wikidata donne saga, studios, titre et genres ; l'image vient de TMDB ou TVmaze quand ils en ont une.
    let meta = null;
    try {
      meta = await wiki(task.kind, task.title);
      if (!meta && task.kind === 'movie') meta = await wikiExact(task.title);
    } catch (e) {
      if (!tmdbKey && task.kind === 'movie') throw e;
    }
    // Chaque source peut donner une affiche (verticale, pour les cartes) et une image large (fond d'écran).
    // On prend la première affiche et la première image large dans l'ordre : TMDB, AniList, TVmaze, Wikipédia.
    const sources = [];
    let image = null;
    if (tmdbKey) {
      image = await tmdb(task.kind, task.title);
      if (image) { image.source = 'tmdb'; sources.push(image); }
    }
    // Anime : reconnu par Wikidata, ou par TVmaze pour une série. AniList donne alors affiche et bannière.
    let anime = !!(meta && meta.genres && meta.genres.indexOf('Animes') !== -1);
    let tv = null;
    if (task.kind === 'series') {
      tv = await tvmaze(task.title);
      // Titre français inconnu de TVmaze : on essaie le nom anglais donné par Wikidata (« Attack on Titan »).
      if (!tv && meta && meta.enName && norm(meta.enName) !== norm(task.title)) tv = await tvmaze(meta.enName);
      if (tv) tv.source = 'tvmaze';
      if (tv && tv.genres.indexOf('Animes') !== -1) anime = true;
    }
    if (anime && !(image && image.poster && image.wide)) {
      const { name, year } = splitYear(task.title);
      const enName = meta && meta.enName ? splitYear(meta.enName).name : '';
      const ani = await anilist(task.kind, [name, enName !== name ? enName : ''], task.kind === 'movie' ? year || (meta && meta.year) : year);
      if (ani) { ani.source = 'anilist'; sources.push(ani); }
    }
    if (tv) sources.push(tv);
    if (meta && meta.url) sources.push({ poster: meta.url, wide: null, source: 'wikipedia' });
    if (!sources.length && !meta) return null;
    const posterFrom = sources.find(x => x.poster);
    const wideFrom = sources.find(x => x.wide);
    const out = Object.assign({}, meta || {});
    delete out.url;
    out.poster = posterFrom ? posterFrom.poster : null;
    out.wide = wideFrom ? wideFrom.wide : null;
    out.source = (posterFrom || wideFrom || {}).source;
    // Genres : ceux de la première source qui en donne (TMDB, AniList, TVmaze), sinon ceux de Wikidata.
    const genreFrom = sources.find(x => x.genres && x.genres.length);
    out.genres = genreFrom ? genreFrom.genres : (meta && meta.genres) || [];
    // Titre : TVmaze donne souvent le titre anglais ; celui de Wikidata (français) passe devant.
    if (meta && meta.name) out.name = meta.name;
    return out;
  }

  async function handle(task) {
    // Support débranché pendant l'attente : rien à chercher, et surtout ne pas remplacer une fiche existante.
    if (task.file && !fs.existsSync(task.file)) return;
    let entry = null;
    let meta = {};
    let failed = false;
    let frameFailed = false;
    try {
      const hit = await find(task);
      if (hit) meta = { genres: hit.genres || [], name: hit.name || '', year: hit.year || '', sagas: hit.sagas || [], studios: hit.studios || [] };
      if (hit && (hit.poster || hit.wide)) {
        const posterFile = hit.poster ? await download(hit.poster, task.id) : null;
        const wideFile = hit.wide ? await download(hit.wide, task.id + '-wide') : null;
        entry = { file: posterFile || wideFile, art: posterFile ? 'tall' : 'wide', wideFile, source: hit.source };
        stats.found++;
      }
    } catch (e) {
      // Réseau coupé ou service indisponible : on réessaiera au prochain scan.
      stats.errors++;
      failed = true;
      console.error('Recherche en ligne impossible pour « ' + task.title + ' » :', e.message, task.file || '');
    }
    const previous = index[task.id];
    if (!entry && failed && previous && previous.file && fs.existsSync(path.join(dir, previous.file))) {
      // Image de secours déjà là : on la garde et on réessaiera plus tard.
      previous.error = true;
      previous.at = Date.now();
      save();
      return;
    }
    // Sans image en ligne, ou sans image large pour un film ou une série : une image tirée de la vidéo.
    if (task.file && (!entry || (task.kind !== 'episode' && !entry.wideFile))) {
      try {
        if (!entry) {
          entry = { file: await frame(task), art: 'wide', source: 'frame' };
          stats.frames++;
        } else {
          entry.wideFile = await frame(task, '-wide');
        }
      } catch (e) {
        frameFailed = true;
        console.error('Image impossible à extraire :', task.file, (e.message || '').split('\n').slice(-2).join(' '));
      }
    }
    if (!entry) stats.missing++;
    if (previous && entry) {
      [previous.file, previous.wideFile].forEach(f => {
        if (f && f !== entry.file && f !== entry.wideFile) fsp.unlink(path.join(dir, f)).catch(() => {});
      });
    }
    index[task.id] = Object.assign({ kind: task.kind, title: task.title, at: Date.now(), v: SEARCH_VERSION, ani: true, exact: true, fix: 2 }, entry || {}, meta, failed ? { error: true } : {},
      frameFailed ? { tries: ((previous && previous.tries) || 0) + 1 } : {}, previous && previous.from ? { from: previous.from } : {}, previous && previous.path ? { path: previous.path } : {},
      previous && previous.dirs ? { dirs: previous.dirs } : {});
    save();
    if (entry) {
      // Mise à jour immédiate du catalogue : la TV voit le visuel au prochain chargement.
      const item = options.lookup(task.id) || task.item;
      item.poster = true;
      item.art = entry.art;
      item.wide = !!entry.wideFile;
    }
  }

  function run() {
    if (!batch) {
      batch = { titles: 0, episodes: 0, titleMs: 0, episodeMs: 0, started: Date.now(), paused: false };
      ticker = setInterval(render, 500);
    }
    if (!titleWorker && titleQueue.length) {
      titleWorker = true;
      titleLoop().finally(() => { titleWorker = false; finish(); });
    }
    while (episodeWorkers < FRAME_WORKERS && episodeQueue.length > episodeWorkers) {
      episodeWorkers++;
      episodeLoop().finally(() => { episodeWorkers--; finish(); });
    }
  }

  async function titleLoop() {
    while (titleQueue.length) {
      const task = titleQueue.shift();
      activity.title = { title: task.title, step: 'recherche' };
      const began = Date.now();
      try {
        await (task.kind === 'studio' ? handleStudio(task) : handle(task));
      } finally {
        queued.delete(task.id);
        activity.title = null;
      }
      batch.titles++;
      batch.titleMs += Date.now() - began;
      milestone();
    }
  }

  async function episodeLoop() {
    while (episodeQueue.length) {
      // Pendant une lecture convertie par ffmpeg, les miniatures attendent : la vidéo reste fluide.
      while (options.busy && options.busy()) {
        batch.paused = true;
        await new Promise(r => setTimeout(r, 3000));
      }
      batch.paused = false;
      const task = episodeQueue.shift();
      if (!task) break;
      const state = { title: task.title };
      activity.episodes.push(state);
      const began = Date.now();
      try {
        await handle(task);
      } finally {
        queued.delete(task.id);
        activity.episodes.splice(activity.episodes.indexOf(state), 1);
      }
      batch.episodes++;
      batch.episodeMs += Date.now() - began;
      milestone();
    }
  }

  // Hors terminal, une ligne de progression toutes les 25 vidéos.
  function milestone() {
    if ((batch.titles + batch.episodes) % 25 === 0) render(true);
  }

  function finish() {
    if (titleWorker || episodeWorkers || !batch) return;
    if (titleQueue.length || episodeQueue.length) return run();
    clearInterval(ticker);
    render(true, true);
    progress.end();
    lastRun = { at: Date.now(), took: duration(Date.now() - batch.started), count: batch.titles + batch.episodes };
    const t = totals();
    console.log('Visuels : terminé en ' + duration(Date.now() - batch.started) + '. ' + t.online + ' films et séries sur ' + t.titles +
      ' ont un visuel trouvé en ligne, ' + t.categorized + ' sont classés par catégorie, ' + t.episodes + ' épisodes ont une miniature.');
    batch = null;
  }

  function duration(ms) {
    const min = Math.round(ms / 60000);
    return min < 1 ? 'moins d\'une minute' : min < 60 ? min + ' min' : Math.floor(min / 60) + ' h ' + String(min % 60).padStart(2, '0');
  }

  // Avancement de la recherche en cours (terminal et page d'administration) ; null si rien n'est en cours.
  function snapshot() {
    if (!batch) return null;
    const leftTitles = titleQueue.length + (activity.title ? 1 : 0);
    const leftEpisodes = episodeQueue.length + activity.episodes.length;
    const totalTitles = batch.titles + leftTitles;
    const totalEpisodes = batch.episodes + leftEpisodes;
    const total = totalTitles + totalEpisodes;
    // Temps restant : les deux files avancent en même temps, c'est la plus longue qui compte.
    const perTitle = batch.titles ? batch.titleMs / batch.titles : 10000;
    const perEpisode = batch.episodes ? batch.episodeMs / batch.episodes : 1500;
    const left = Math.max(leftTitles * perTitle, leftEpisodes * perEpisode / FRAME_WORKERS);
    return {
      ratio: total ? (batch.titles + batch.episodes) / total : 1,
      left: left < 60000 ? '< 1 min' : '~' + duration(left),
      titles: batch.titles, totalTitles, episodes: batch.episodes, totalEpisodes,
      current: activity.title ? activity.title.step + ' : ' + activity.title.title : '',
      extracting: activity.episodes.map(x => x.title),
      paused: batch.paused && leftEpisodes > 0
    };
  }

  // Une ligne : avancement global, temps restant, puis ce que fait chaque file en ce moment.
  // Visuels [████░░░░] 37 % · reste ~6 min · films et séries 40/62 › Wikidata : Mon Film · épisodes 372/1041 › extraction ×2
  function render(milestoneLine, final) {
    const p = snapshot();
    if (!p) return;
    const width = 24;
    const filled = Math.round(p.ratio * width);
    let line = 'Visuels [' + '█'.repeat(filled) + '░'.repeat(width - filled) + '] ' + String(Math.floor(p.ratio * 100)).padStart(3) + ' %';
    line += final ? ' · terminé' : ' · reste ' + p.left;
    if (p.totalTitles) {
      line += ' · films et séries ' + p.titles + '/' + p.totalTitles;
      if (p.current && !final) line += ' › ' + p.current;
    }
    if (p.totalEpisodes) {
      line += ' · épisodes ' + p.episodes + '/' + p.totalEpisodes;
      if (!final && p.paused) line += ' › en pause pendant la lecture';
      else if (!final && p.extracting.length) line += ' › extraction ×' + p.extracting.length;
    }
    progress.show(line, !!milestoneLine);
  }

  // Chaque fiche retient d'où vient sa vidéo (from : dossier déclaré et disque), pour ne jamais supprimer
  // celle d'un support absent. offline : dossiers et disques absents ou illisibles en ce moment.
  // Fiche sans provenance (ancienne, logo de studio) : protégée dès qu'un support manque.
  // offline.unreadable : sous-dossiers illisibles d'un support branché ; ils protègent leur contenu. Une fiche dont
  // l'emplacement exact est inconnu est alors protégée du nettoyage automatique (strict) ; depuis l'administration,
  // elle est proposée à l'utilisateur, qui voit la liste et les sous-dossiers concernés.
  function isProtected(e, offline) {
    if (e.from ? e.from.some(x => offline.has(x)) : offline.size > 0) return true;
    const places = e.path ? [e.path] : e.dirs || [];
    return places.length ? places.some(p => inUnreadable(p, offline)) : !!offline.strict && offline.unreadable.length > 0;
  }

  function inUnreadable(p, offline) {
    return offline.unreadable.some(u => p === u || p.startsWith(u + path.sep));
  }

  // Toutes les provenances connues, pour savoir quels disques vérifier.
  function sources() {
    const all = new Set();
    Object.keys(index).forEach(id => (index[id].from || []).forEach(x => all.add(x)));
    return all;
  }

  // fromOf : Map id → provenances vues par ce scan. Une série à cheval sur deux disques garde celui qui est débranché.
  function markSources(fromOf, offline, pathOfVideo, dirsOf) {
    fromOf.forEach((from, id) => {
      const e = index[id];
      if (!e) return;
      const kept = (e.from || []).filter(x => offline.has(x));
      // Chemin de la vidéo (pas pour une série) : affiché dans les logs si la fiche est supprimée.
      if (pathOfVideo(id)) e.path = pathOfVideo(id);
      // Dossiers des épisodes d'une série ; ceux qui sont illisibles en ce moment sont retenus.
      if (dirsOf.has(id)) e.dirs = Array.from(new Set(dirsOf.get(id).concat((e.dirs || []).filter(p => inUnreadable(p, offline)))));
      e.from = Array.from(new Set(Array.from(from).concat(kept)));
    });
  }

  // Supprime les visuels d'éléments absents du catalogue depuis 7 jours (vidéo supprimée, déplacée, série
  // regroupée…). Le délai ne court que pendant que le support de la vidéo est branché.
  function prune(validIds, offline) {
    const now = Date.now();
    const removed = [];
    Object.keys(index).forEach(id => {
      const e = index[id];
      if (validIds.has(id) || queued.has(id) || !e.seen || isProtected(e, offline)) {
        e.seen = now;
        return;
      }
      if (now - e.seen < RETRY_MS) return;
      [e.file, e.wideFile].forEach(f => { if (f) fsp.unlink(path.join(dir, f)).catch(() => {}); });
      removed.push(e.path || e.title);
      delete index[id];
    });
    if (removed.length) console.log('Visuels : ' + removed.length + ' inutiles depuis 7 jours supprimés\n  ' + removed.join('\n  '));
    save();
  }

  // Nettoyage demandé depuis la page d'administration : sans le délai de 7 jours. Ne touche qu'aux fiches des
  // vidéos et séries absentes du catalogue. Les logos de studios ne sont pas dans le catalogue : prune s'en charge.
  // kept : combien sont gardées parce que leur support est absent.
  function orphans(validIds, offline) {
    const missing = Object.keys(index).filter(id => index[id].kind !== 'studio' && !validIds.has(id));
    const ids = missing.filter(id => !isProtected(index[id], offline));
    const list = ids.map(id => ({ title: index[id].title || id, path: index[id].path || '', kind: index[id].kind || '', from: (index[id].from || [])[0] || '' }))
      .sort((a, b) => a.title.localeCompare(b.title, 'fr', { numeric: true }));
    return { ids, list, kept: missing.length - ids.length };
  }

  function removeOrphans(validIds, offline) {
    // Recherches encore en attente pour des vidéos disparues : inutiles, et elles recréeraient la fiche.
    [titleQueue, episodeQueue].forEach(queue => {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].kind === 'studio' || validIds.has(queue[i].id)) continue;
        queued.delete(queue[i].id);
        queue.splice(i, 1);
      }
    });
    const { ids, list } = orphans(validIds, offline);
    ids.forEach(id => {
      [index[id].file, index[id].wideFile].forEach(f => { if (f) fsp.unlink(path.join(dir, f)).catch(() => {}); });
      delete index[id];
    });
    if (ids.length) save();
    console.log('Visuels : ' + ids.length + ' fiche(s) supprimée(s) depuis l\'administration' +
      list.map(x => '\n  ' + x.title + (x.path ? ' : ' + x.path : '')).join(''));
    return ids.length;
  }

  /* ---------- Logos de studios ---------- */

  function studioKey(qid) {
    return crypto.createHash('sha1').update('studio:' + qid).digest('hex').slice(0, 16);
  }

  // Identifiant du logo d'un studio (Wikidata qid) s'il est prêt ; sinon le met en file d'attente.
  function studioLogo(qid, name) {
    const key = studioKey(qid);
    const e = index[key];
    if (e) e.seen = Date.now();
    if (e && e.file && fs.existsSync(path.join(dir, e.file))) return key;
    const age = e ? Date.now() - e.at : 0;
    if (e && (e.error ? age < ERROR_RETRY_MS : age < RETRY_MS)) return null;
    if (!queued.has(key)) {
      queued.add(key);
      titleQueue.push({ id: key, kind: 'studio', title: 'logo ' + name, qid, item: {} });
      run();
    }
    return null;
  }

  // Logo : propriété « logo » (P154) de Wikidata, une image de Wikimedia Commons (rendue en PNG si c'est
  // un SVG) ; sinon l'image principale de l'article Wikipédia du studio, qui est en général son logo.
  async function handleStudio(task) {
    const entry = { kind: 'studio', title: task.title, at: Date.now(), seen: Date.now() };
    try {
      const data = await getJson('wiki', 'https://www.wikidata.org/w/api.php?format=json&' + new URLSearchParams({
        action: 'wbgetentities', ids: task.qid, props: 'claims|sitelinks', sitefilter: 'enwiki'
      }));
      const e = (data && data.entities && data.entities[task.qid]) || {};
      const logos = ((e.claims && e.claims.P154) || []).map(c => c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value).filter(Boolean);
      let url = logos.length ? 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(logos[logos.length - 1]) + '?width=600' : null;
      if (!url && e.sitelinks && e.sitelinks.enwiki) {
        const img = await wikiImage(e.sitelinks.enwiki.title);
        url = img && img.url;
      }
      if (url) {
        entry.file = await download(url, task.id);
        entry.art = 'logo';
      }
    } catch (err) {
      entry.error = true;
      console.error('Logo introuvable pour ' + task.title.replace(/^logo /, '') + ' :', err.message);
    }
    index[task.id] = entry;
    save();
  }

  function genresOf(id) {
    return (index[id] && index[id].genres) || [];
  }

  // Titre officiel trouvé en ligne (Wikidata, en français si possible) et son année.
  function nameOf(id) {
    const e = index[id];
    return e && e.name ? { name: e.name, year: e.year || '' } : null;
  }

  function metaOf(id) {
    const e = index[id] || {};
    return { sagas: e.sagas || [], studios: e.studios || [] };
  }

  return { altTitles, attach, pathFor, setTmdbKey, status, prune, orphans, removeOrphans, sources, markSources, find, genresOf, nameOf, metaOf, studioLogo };
}

module.exports = { createVisuals };
