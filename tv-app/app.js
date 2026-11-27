// ES5 et XMLHttpRequest : la TV visée (webOS 3) embarque Chromium 38.
(function () {
  'use strict';

  var KEY = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 461, BACKSPACE: 8, ESC: 27, PLAY: 415, PAUSE: 19, STOP: 413, FF: 417, RW: 412 };
  var ROW_HEIGHT = 440;
  var CARD_WIDTH = 260;
  var DEFAULT_SERVER = 'http://192.168.1.12:8765';
  var SEEK_SECONDS = 30;
  var TOP_BUTTONS = ['btn-search', 'btn-youtube', 'btn-refresh', 'btn-server', 'btn-sound'];
  var SEARCH_KEYS = 'abcdefghijklmnopqrstuvwxyz1234567890'.split('').concat(['espace', 'effacer', 'vider']);
  var SEARCH_COLS = 6;
  var RESULT_COLS = 4;
  var RESULT_HEIGHT = 390;
  var YOUTUBE_APP_ID = 'youtube.leanback.v4';
  var COLORS = ['#7b1e3a', '#1e4d7b', '#1e7b5a', '#6a1e7b', '#7b5a1e', '#1e6a7b', '#7b3a1e', '#3a1e7b'];

  // Appli ouverte depuis le serveur lui-même (aperçu dans un navigateur, /tv/) : c'est lui le serveur.
  // Hors TV (navigateur d'un ordinateur ou d'une tablette) : le serveur envoie un flux MP4, seul format
  // continu que les navigateurs savent lire, et ne propose en direct que les fichiers qu'ils lisent.
  var BROWSER = !window.PalmServiceBridge;
  var served = /^https?:$/.test(location.protocol) && /\/tv\/?/.test(location.pathname);
  var server = served ? location.protocol + '//' + location.host : store('server');
  // Jeton donné par le serveur après le code d'accès (seulement depuis l'extérieur de la maison).
  var token = store('token') || '';
  var progress = parse(store('progress')) || {};
  // Méthode qui a fonctionné pour chaque vidéo : la suivante démarre sans réessayer les autres.
  // (« modes2 » : mémoire remise à zéro avec l'arrivée de la conversion HEVC 4K.)
  var modes = parse(store('modes2')) || {};
  // Langues préférées, reprises d'une vidéo à l'autre. sub : '' = celle de la vidéo, 'off' = aucun.
  var langs = parse(store('langs')) || { audio: '', sub: '' };
  var opened = false;
  // Sons absents (serveur pas encore mis à jour) : l'appli fonctionne sans.
  var Sounds = window.Sounds || { play: function () {}, wake: function () {}, supported: false, setEnabled: function () {}, isEnabled: function () { return false; } };
  var subTimer = null;
  var menu = null;
  var library = [];
  var byId = {};
  var seriesById = {};
  var seriesView = null;
  var EPISODE_HEIGHT = 124;
  var rows = [];
  var screen = 'setup';
  var area = 'rows';
  var rowIdx = 0;
  var cols = [];
  var topIdx = 0;
  var setupIdx = 0;
  var current = null;
  var hideTimer = null;
  var saveTimer = null;
  var seeked = false;
  var seekTimer = null;
  var seekTarget = null;
  var watchdog = null;
  var STALL_MS = 15000;
  var segTimer = null;

  function $(id) { return document.getElementById(id); }

  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
    } catch (e) { /* le stockage peut être indisponible : l'appli reste utilisable */ }
    return null;
  }

  function parse(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  function show(name) {
    screen = name;
    ['setup', 'home', 'series', 'search', 'player'].forEach(function (s) {
      $(s).classList.toggle('hidden', s !== name);
    });
  }

  // « 192.168.1.12 » devient http://192.168.1.12:8765 ; une adresse https:// garde son port (443 par défaut).
  function normalizeServer(value) {
    var v = value.replace(/^\s+|\s+$/g, '').replace(/\/+$/, '');
    if (!v) return '';
    if (!/^https?:\/\//i.test(v)) v = 'http://' + v;
    if (/^http:/i.test(v) && !/:\d+$/.test(v)) v += ':8765';
    return v;
  }

  // Adresse d'une ressource du serveur, avec le jeton d'accès s'il y en a un.
  function api(path, base) {
    var k = base && base !== server ? '' : token;
    return (base || server) + path + (k ? (path.indexOf('?') === -1 ? '?' : '&') + 'k=' + k : '');
  }

  function postText(url, text, cb) {
    var xhr = new XMLHttpRequest();
    try {
      xhr.open('POST', url);
    } catch (e) {
      cb(new Error('Adresse invalide'));
      return;
    }
    xhr.timeout = 15000;
    xhr.setRequestHeader('Content-Type', 'text/plain');
    xhr.onload = function () {
      var data = parse(xhr.responseText);
      cb(xhr.status === 200 && data ? null : new Error((data && data.error) || 'Réponse invalide'), data);
    };
    xhr.onerror = xhr.ontimeout = function () { cb(new Error('Serveur injoignable')); };
    xhr.send(text);
  }

  function getJson(url, cb, timeout) {
    var xhr = new XMLHttpRequest();
    try {
      xhr.open('GET', url);
    } catch (e) {
      cb(new Error('Adresse invalide'));
      return;
    }
    xhr.timeout = timeout || 15000;
    xhr.onload = function () {
      var data = xhr.status === 200 ? parse(xhr.responseText) : null;
      var err = data ? null : new Error('Réponse invalide');
      // Depuis l'extérieur : code d'accès demandé (401), ou accès désactivé sur le serveur (403).
      if (err && (xhr.status === 401 || xhr.status === 403)) {
        var body = parse(xhr.responseText);
        err = new Error((body && body.error) || 'Accès refusé');
        err.auth = xhr.status === 401;
        err.denied = true;
      }
      cb(err, data);
    };
    xhr.onerror = xhr.ontimeout = function () { cb(new Error('Serveur injoignable')); };
    xhr.send();
  }

  /* ---------- Configuration ---------- */

  // askCode : le serveur demande le code d'accès (TV hors de la maison).
  function openSetup(message, askCode) {
    show('setup');
    $('server-input').value = server || DEFAULT_SERVER;
    $('code-box').classList.toggle('hidden', !askCode);
    $('code-input').value = '';
    $('setup-error').textContent = message || '';
    setupIdx = askCode ? 1 : 0;
    updateSetupFocus();
  }

  function setupFields() {
    return $('code-box').classList.contains('hidden') ? ['server-input', 'server-save'] : ['server-input', 'code-input', 'server-save'];
  }

  function updateSetupFocus() {
    var fields = setupFields();
    setupIdx = Math.min(setupIdx, fields.length - 1);
    ['server-input', 'code-input', 'server-save'].forEach(function (id) {
      $(id).classList.toggle('focused', id === fields[setupIdx]);
    });
    var el = $(fields[setupIdx]);
    if (el.tagName === 'INPUT') el.focus();
    else if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  function submitServer() {
    var value = normalizeServer($('server-input').value);
    if (!value) return;
    var code = $('code-box').classList.contains('hidden') ? '' : $('code-input').value.replace(/\D/g, '');
    $('setup-error').textContent = 'Connexion…';
    if (code) {
      postText(value + '/api/login', code, function (err, data) {
        if (err) {
          $('setup-error').textContent = err.message === 'Serveur injoignable' ? 'Impossible de joindre ' + value + '.' : err.message + '.';
          $('code-input').value = '';
          return;
        }
        server = value;
        store('server', server);
        token = data.token || '';
        store('token', token);
        connect(value);
      });
      return;
    }
    connect(value);
  }

  function connect(value) {
    var sameServer = value === server;
    getJson(api('/api/library', sameServer ? null : value), function (err, data) {
      if (err && err.denied) {
        openSetup(err.auth ? 'Hors de la maison, le serveur demande le code d\'accès choisi dans son administration.' : err.message + '.', err.auth);
        $('server-input').value = value;
        if (!sameServer) { server = value; store('server', server); token = ''; store('token', ''); }
        return;
      }
      if (err) {
        $('setup-error').textContent = 'Impossible de joindre ' + value + '. Vérifie que le serveur est lancé, et l\'adresse (à la maison : celle affichée dans l\'administration ; ailleurs : l\'adresse https://).';
        return;
      }
      if (!sameServer) { token = ''; store('token', ''); }
      server = value;
      store('server', server);
      applyLibrary(data);
    });
  }

  /* ---------- Accueil ---------- */

  function loadLibrary() {
    getJson(api('/api/library'), function (err, data) {
      if (err && err.denied) { openSetup(err.auth ? 'Code d\'accès demandé.' : err.message + '.', err.auth); return; }
      if (err) { openSetup('Impossible de joindre ' + server + '.'); return; }
      applyLibrary(data);
    });
  }

  // Chaque film ou série est envoyé une fois : les rangées (catégories) pointent vers les mêmes objets.
  function applyLibrary(data) {
    if (!opened) { opened = true; Sounds.play('open'); }
    var items = data.items || {};
    var unplugged = data.unplugged || [];
    $('unplugged').classList.toggle('hidden', !unplugged.length);
    $('unplugged-text').textContent = (unplugged.length > 1 ? 'Supports non branchés : ' : 'Support non branché : ') + unplugged.join(', ');
    library = (data.rows || []).map(function (row) {
      return { title: row.title, items: (row.ids || []).map(function (id) { return items[id]; }).filter(Boolean) };
    });
    byId = {};
    seriesById = {};
    // Saga ou studio : ses films et séries, présentés comme une saison unique.
    Object.keys(items).forEach(function (id) {
      var c = items[id];
      if (!isCollection(c)) return;
      var members = (c.members || []).map(function (m) { return items[m]; }).filter(Boolean);
      var what = c.series ? (c.series === members.length ? 'Séries' : 'Films et séries') : 'Films';
      c.seasons = [{ title: what + (c.type === 'saga' ? ', dans l\'ordre de sortie' : ''), items: members }];
    });
    library.forEach(function (row) {
      row.items.forEach(function (item) {
        if (isCollection(item)) return;
        if (item.type !== 'series') { byId[item.id] = item; return; }
        seriesById[item.id] = item;
        episodesOf(item).forEach(function (ep) { byId[ep.id] = ep; });
      });
    });
    show('home');
    buildRows();
  }

  function episodesOf(series) {
    var list = [];
    series.seasons.forEach(function (season) { list = list.concat(season.items); });
    return list;
  }

  // Une seule carte par série : l'épisode regardé le plus récemment.
  function continueRow() {
    var items = [];
    var seen = {};
    Object.keys(progress).sort(function (a, b) {
      return progress[b].at - progress[a].at;
    }).forEach(function (id) {
      var item = byId[id];
      if (!item || (item.seriesId && seen[item.seriesId])) return;
      if (item.seriesId) seen[item.seriesId] = true;
      items.push(item);
    });
    return items.length ? [{ title: 'Continuer à regarder', items: items }] : [];
  }

  function colorFor(id) {
    return COLORS[parseInt(id.slice(0, 4), 16) % COLORS.length];
  }

  // Une saga prend l'image d'un de ses films (posterId).
  // r=1 : nouvelle adresse, pour ne plus lire les images gardées une heure en cache par les anciennes versions.
  function posterUrl(item) {
    return api('/poster/' + (item.posterId || item.id) + '?r=1');
  }

  // Image large (fond d'écran) : bannière, fond TVmaze, ou scène tirée de la vidéo.
  function wideUrl(item) {
    return api('/poster/' + (item.wideId || item.id) + '?w=1&r=1');
  }

  // Fond du grand visuel (accueil) ou d'une page : l'image large si elle existe, sinon l'affiche
  // en entier à droite, sinon une couleur.
  function setBackdrop(el, item) {
    var tall = !!(item && !item.wide && item.poster && item.art === 'tall');
    el.classList.toggle('tall', tall);
    // Un logo de studio ne sert pas de fond : couleur unie.
    if (item && (item.wide || (item.poster && item.art !== 'logo'))) {
      el.style.backgroundColor = '';
      el.style.backgroundImage = 'url("' + (item.wide ? wideUrl(item) : posterUrl(item)) + '")';
    } else {
      el.style.backgroundImage = '';
      el.style.backgroundColor = item ? colorFor(item.id) : '#222';
    }
  }

  // Carte verticale, au format affiche. Un épisode (« Continuer à regarder ») prend l'affiche de sa série.
  // Le titre n'est écrit que si l'image ne le montre pas déjà (pas d'affiche, ou scène tirée de la vidéo).
  function buildCard(item, r, c) {
    var card = document.createElement('div');
    var series = item.seriesId && seriesById[item.seriesId];
    var art = series && series.poster ? series : item;
    var poster = art.poster && art.art === 'tall';
    var logo = art.poster && art.art === 'logo';
    // Studio : son logo sur fond clair, ou à défaut son nom en grand (jamais l'image d'un de ses films).
    card.className = 'card' + (poster ? ' poster' : '') + (logo ? ' logo' : '') + (item.type === 'studio' && !logo ? ' name' : '');
    card.setAttribute('data-r', r);
    card.setAttribute('data-c', c);
    card.style.backgroundColor = colorFor(item.id);
    if (art.poster) card.style.backgroundImage = 'url("' + posterUrl(art) + '")';
    var title = document.createElement('div');
    title.className = 'card-title' + ((poster || logo) && !item.seriesId ? ' hidden' : '');
    title.textContent = item.show ? item.show + ' · ' + item.title : item.title;
    card.appendChild(title);
    var badge = null;
    if (item.type === 'series') badge = 'SÉRIE · ' + item.count + ' ép.';
    // La rangée s'appelle déjà « Collections » ou « Studios » : le badge ne donne que le nombre.
    else if (isCollection(item)) badge = sagaCount(item).toUpperCase();
    if (badge) {
      var el = document.createElement('div');
      el.className = 'card-badge';
      el.textContent = badge;
      card.appendChild(el);
    }
    var p = progress[item.id];
    if (p && p.d) {
      var bar = document.createElement('div');
      bar.className = 'card-progress';
      bar.style.width = Math.min(100, p.t / p.d * 100) + '%';
      card.appendChild(bar);
    }
    return card;
  }

  function buildRows(keepFocus) {
    var oldRow = rowIdx;
    var oldCols = cols.slice();
    var oldArea = area;
    rows = continueRow().concat(library);
    var container = $('rows');
    container.innerHTML = '';
    cols = [];
    rows.forEach(function (row, r) {
      cols.push(0);
      var el = document.createElement('div');
      el.className = 'row';
      var title = document.createElement('h2');
      title.className = 'row-title';
      title.textContent = row.title;
      var track = document.createElement('div');
      track.className = 'row-track';
      track.id = 'track-' + r;
      row.items.forEach(function (item, c) { track.appendChild(buildCard(item, r, c)); });
      el.appendChild(title);
      el.appendChild(track);
      container.appendChild(el);
    });
    rowIdx = 0;
    area = rows.length ? 'rows' : 'top';
    topIdx = 0;
    if (keepFocus && rows.length) {
      rowIdx = Math.min(oldRow, rows.length - 1);
      cols.forEach(function (c, r) { cols[r] = Math.min(oldCols[r] || 0, rows[r].items.length - 1); });
      area = oldArea;
    }
    var empty = $('empty');
    empty.classList.toggle('hidden', rows.length > 0);
    empty.textContent = "Aucune vidéo pour l'instant. Sur ton ordinateur, ouvre http://localhost:8765/admin et ajoute un dossier.";
    updateFocus(true);
  }

  function clearFocus() {
    var old = document.querySelectorAll('#home .focused');
    for (var i = 0; i < old.length; i++) old[i].classList.remove('focused');
  }

  function translate(el, x, y) {
    var value = 'translate(' + x + 'px,' + y + 'px)';
    el.style.webkitTransform = value;
    el.style.transform = value;
  }

  function updateFocus(scroll) {
    clearFocus();
    if (area === 'top') {
      $(TOP_BUTTONS[topIdx]).classList.add('focused');
      if (!rows.length) { updateHero(null); }
      return;
    }
    var c = cols[rowIdx];
    var card = document.querySelector('.card[data-r="' + rowIdx + '"][data-c="' + c + '"]');
    if (card) card.classList.add('focused');
    if (scroll) {
      translate($('rows'), 0, -rowIdx * ROW_HEIGHT);
      translate($('track-' + rowIdx), -c * CARD_WIDTH, 0);
    }
    updateHero(rows[rowIdx]);
  }

  function updateHero(row) {
    var item = row ? row.items[cols[rowIdx]] : null;
    $('hero-title').textContent = item ? item.title : '';
    var meta = '';
    var genres = item && item.genres && item.genres.length ? item.genres.join(' · ') + ' · ' : '';
    if (item && isCollection(item)) meta = sagaCount(item);
    else if (item && item.type === 'series') meta = 'Série · ' + genres + item.count + ' épisodes' + (item.seasons.length > 1 ? ' · ' + item.seasons.length + ' saisons' : '');
    else if (item && item.show) meta = item.show + ' · ' + item.ext.toUpperCase();
    else if (item) meta = (genres || 'Film · ') + item.ext.toUpperCase();
    $('hero-title').textContent = item ? (item.show ? item.show + ' – ' + item.title : item.title) : '';
    $('hero-meta').textContent = meta;
    // Un épisode : sa miniature (scène de l'épisode), sinon l'image large de sa série.
    var series = item && item.seriesId && seriesById[item.seriesId];
    setBackdrop($('hero-bg'), item && item.seriesId && !item.poster && series ? series : item);
  }

  function homeKey(code) {
    if (code === KEY.BACK || code === KEY.ESC) {
      window.close();
      return;
    }
    if (area === 'top') {
      if (code === KEY.LEFT) topIdx = Math.max(0, topIdx - 1);
      else if (code === KEY.RIGHT) topIdx = Math.min(TOP_BUTTONS.length - 1, topIdx + 1);
      else if (code === KEY.DOWN && rows.length) area = 'rows';
      else if (code === KEY.OK) {
        var button = TOP_BUTTONS[topIdx];
        if (button === 'btn-search') openSearch();
        else if (button === 'btn-youtube') openYoutube();
        else if (button === 'btn-refresh') loadLibrary();
        else if (button === 'btn-sound') toggleSound();
        else openSetup();
        return;
      } else return;
      updateFocus(true);
      return;
    }
    var row = rows[rowIdx];
    if (code === KEY.LEFT) cols[rowIdx] = Math.max(0, cols[rowIdx] - 1);
    else if (code === KEY.RIGHT) cols[rowIdx] = Math.min(row.items.length - 1, cols[rowIdx] + 1);
    else if (code === KEY.UP) {
      if (rowIdx === 0) area = 'top';
      else rowIdx--;
    } else if (code === KEY.DOWN) rowIdx = Math.min(rows.length - 1, rowIdx + 1);
    else if (code === KEY.OK || code === KEY.PLAY) {
      openItem(row, cols[rowIdx]);
      return;
    } else return;
    updateFocus(true);
  }

  function openItem(row, index) {
    var item = row.items[index];
    if (item.type === 'series' || isCollection(item)) openSeries(item);
    else play(row, index);
  }

  // Saga ou studio : une carte qui ouvre la liste de ses films et séries.
  function isCollection(item) {
    return !!item && (item.type === 'saga' || item.type === 'studio');
  }

  function sagaCount(c) {
    if (!c.series) return c.count + ' films';
    return c.series === c.count ? c.count + ' séries' : c.count + ' titres';
  }

  function collectionLabel(c) {
    return (c.type === 'saga' ? 'Collection · ' : 'Studio · ') + sagaCount(c);
  }

  /* ---------- Page d'une série ---------- */

  // Se place sur l'épisode en cours (le plus récent de la série), sinon sur le premier.
  // Page d'une série ou d'une saga. Une série ouverte depuis une saga garde la saga (parent) pour le retour.
  function openSeries(series) {
    var parent = screen === 'series' ? seriesView : null;
    seriesView = { item: series, season: 0, idx: 0, area: 'episodes', parent: parent,
      from: parent ? parent.from : screen === 'search' ? 'search' : 'home' };
    var best = null;
    series.seasons.forEach(function (season, s) {
      season.items.forEach(function (ep, i) {
        var p = progress[ep.id];
        if (p && (!best || p.at > best.at)) best = { at: p.at, s: s, i: i };
      });
    });
    if (best) { seriesView.season = best.s; seriesView.idx = best.i; }
    setBackdrop($('series-bg'), series);
    $('series-title').textContent = series.title;
    $('series-meta').textContent = isCollection(series) ? collectionLabel(series) :
      series.count + ' épisodes' + (series.seasons.length > 1 ? ' · ' + series.seasons.length + ' saisons' : '');
    show('series');
    renderSeries(true);
  }

  // Revient sur une page déjà ouverte (la saga d'où l'on était entré dans une série), sans recalculer la sélection.
  function restoreSeries(view) {
    seriesView = view;
    var item = view.item;
    setBackdrop($('series-bg'), item);
    $('series-title').textContent = item.title;
    $('series-meta').textContent = isCollection(item) ? collectionLabel(item) :
      item.count + ' épisodes' + (item.seasons.length > 1 ? ' · ' + item.seasons.length + ' saisons' : '');
    show('series');
    renderSeries(true);
  }

  function renderSeries(rebuild) {
    var v = seriesView;
    var tabs = $('series-tabs');
    if (rebuild || tabs.children.length !== v.item.seasons.length) {
      tabs.innerHTML = '';
      v.item.seasons.forEach(function (season, s) {
        var tab = document.createElement('span');
        tab.className = 'tab';
        tab.textContent = season.title + ' (' + season.items.length + ')';
        tab.setAttribute('data-s', s);
        tabs.appendChild(tab);
      });
    }
    for (var s = 0; s < tabs.children.length; s++) {
      tabs.children[s].className = 'tab' + (s === v.season ? ' selected' : '') + (s === v.season && v.area === 'tabs' ? ' focused' : '');
    }
    var selectedTab = tabs.children[v.season];
    translate(tabs, -Math.max(0, (selectedTab ? selectedTab.offsetLeft : 0) - 1000), 0);

    var list = $('episodes');
    if (rebuild || list.getAttribute('data-season') !== String(v.season)) {
      list.innerHTML = '';
      list.setAttribute('data-season', v.season);
      v.item.seasons[v.season].items.forEach(function (ep, i) {
        var line = document.createElement('div');
        line.className = 'episode';
        line.setAttribute('data-i', i);
        var num = document.createElement('div');
        num.className = 'ep-num';
        num.textContent = i + 1;
        if (ep.poster) num.setAttribute('data-bg', posterUrl(ep));
        var title = document.createElement('div');
        title.className = 'ep-title';
        title.textContent = ep.title;
        line.appendChild(num);
        line.appendChild(title);
        var p = progress[ep.id];
        if (p && p.d) {
          var bar = document.createElement('div');
          bar.className = 'ep-progress';
          bar.innerHTML = '<div style="width:' + Math.min(100, p.t / p.d * 100) + '%"></div>';
          line.appendChild(bar);
        }
        list.appendChild(line);
      });
    }
    for (var i = 0; i < list.children.length; i++) {
      var line = list.children[i];
      line.className = 'episode' + (i === v.idx && v.area === 'episodes' ? ' focused' : '');
      // Miniatures chargées seulement autour de l'épisode affiché : une série peut en compter des centaines.
      var thumb = line.firstChild;
      if (i >= v.idx - 3 && i <= v.idx + 8 && thumb.getAttribute('data-bg')) {
        thumb.style.backgroundImage = 'url("' + thumb.getAttribute('data-bg') + '")';
        thumb.className = 'ep-num thumb';
        thumb.removeAttribute('data-bg');
      }
    }
    translate(list, 0, -Math.max(0, v.idx - 2) * EPISODE_HEIGHT);
  }

  function changeSeason(delta) {
    var v = seriesView;
    var next = Math.max(0, Math.min(v.item.seasons.length - 1, v.season + delta));
    if (next === v.season) return;
    v.season = next;
    v.idx = 0;
  }

  function playEpisode() {
    var v = seriesView;
    var ep = v.item.seasons[v.season].items[v.idx];
    // Dans une saga ou un studio : une série ouvre sa page, un film se lit seul (pas d'enchaînement).
    if (isCollection(v.item)) {
      if (ep.type === 'series') openSeries(ep);
      else play({ title: v.item.title, items: [ep] }, 0);
      return;
    }
    var all = episodesOf(v.item);
    play({ title: v.item.title, items: all }, all.indexOf(ep));
  }

  function seriesKey(code) {
    var v = seriesView;
    if (code === KEY.BACK || code === KEY.BACKSPACE || code === KEY.ESC) {
      seriesView = null;
      if (v.parent) restoreSeries(v.parent);
      else if (v.from === 'search') {
        show('search');
        renderSearch();
      } else {
        show('home');
        buildRows(true);
      }
      return;
    }
    var count = v.item.seasons[v.season].items.length;
    if (v.area === 'tabs') {
      if (code === KEY.LEFT) changeSeason(-1);
      else if (code === KEY.RIGHT) changeSeason(1);
      else if (code === KEY.DOWN || code === KEY.OK) v.area = 'episodes';
      else return;
    } else {
      if (code === KEY.UP) {
        if (v.idx === 0) v.area = 'tabs';
        else v.idx--;
      } else if (code === KEY.DOWN) v.idx = Math.min(count - 1, v.idx + 1);
      else if (code === KEY.LEFT) changeSeason(-1);
      else if (code === KEY.RIGHT) changeSeason(1);
      else if (code === KEY.OK || code === KEY.PLAY) { playEpisode(); return; }
      else return;
    }
    renderSeries(false);
  }

  /* ---------- Recherche ---------- */

  var search = { query: '', results: [], area: 'keys', key: 0, result: 0 };

  function plain(text) {
    var t = String(text || '').toLowerCase();
    if (t.normalize) t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return t.replace(/[^a-z0-9]+/g, ' ');
  }

  // Films et séries dont le titre (ou, pour une série, un titre d'épisode) contient tous les mots tapés.
  // Les titres qui commencent par la recherche passent devant.
  function runSearch() {
    var words = plain(search.query).split(' ').filter(Boolean);
    var found = [];
    if (words.length) {
      var seen = {};
      library.forEach(function (row) {
        row.items.forEach(function (item) {
          if (seen[item.id]) return;
          seen[item.id] = true;
          var title = ' ' + plain(item.title) + ' ';
          // alt : nom du fichier, quand le titre affiché est le titre officiel trouvé en ligne.
          var text = title + ' ' + plain(item.alt);
          if (item.type === 'series') episodesOf(item).forEach(function (ep) { text += ' ' + plain(ep.title); });
          for (var i = 0; i < words.length; i++) if (text.indexOf(words[i]) === -1) return;
          var q = words.join(' ');
          var score = title.indexOf(' ' + q) === 0 ? 0 : title.indexOf(' ' + q) !== -1 ? 1 : title.indexOf(q) !== -1 ? 2 : 3;
          found.push({ item: item, score: score });
        });
      });
      found.sort(function (a, b) {
        return a.score - b.score || a.item.title.localeCompare(b.item.title);
      });
    }
    search.results = found.slice(0, 60).map(function (f) { return f.item; });
    search.result = Math.min(search.result, Math.max(0, search.results.length - 1));
    renderResults();
  }

  function openSearch() {
    search.area = 'keys';
    show('search');
    renderSearch();
  }

  function renderSearch() {
    var keys = $('search-keys');
    if (!keys.children.length) {
      SEARCH_KEYS.forEach(function (k, i) {
        var el = document.createElement('div');
        el.className = 'key' + (k.length > 1 ? ' wide' : '');
        el.textContent = k === 'espace' ? 'Espace' : k === 'effacer' ? 'Effacer' : k === 'vider' ? 'Vider' : k.toUpperCase();
        el.setAttribute('data-i', i);
        keys.appendChild(el);
      });
    }
    for (var i = 0; i < keys.children.length; i++) {
      keys.children[i].className = 'key' + (SEARCH_KEYS[i].length > 1 ? ' wide' : '') + (search.area === 'keys' && i === search.key ? ' focused' : '');
    }
    $('search-query').textContent = search.query || 'Titre d\'un film ou d\'une série';
    $('search-query').classList.toggle('empty', !search.query);
    renderResults();
  }

  function renderResults() {
    var list = $('search-results');
    list.innerHTML = '';
    search.results.forEach(function (item, i) {
      var card = buildCard(item, 0, i);
      card.setAttribute('data-i', i);
      if (search.area === 'results' && i === search.result) card.classList.add('focused');
      list.appendChild(card);
    });
    var msg = $('search-empty');
    msg.textContent = !search.query ? 'Tape quelques lettres : les résultats s\'affichent ici.' : search.results.length ? '' : 'Aucun résultat pour « ' + search.query + ' ».';
    msg.classList.toggle('hidden', !msg.textContent);
    var row = Math.floor(search.result / RESULT_COLS);
    translate(list, 0, -Math.max(0, search.area === 'results' ? row - 1 : 0) * RESULT_HEIGHT);
  }

  function typeKey(k) {
    if (k === 'effacer') search.query = search.query.slice(0, -1);
    else if (k === 'vider') search.query = '';
    else if (k === 'espace') { if (search.query && search.query.slice(-1) !== ' ') search.query += ' '; }
    else if (search.query.length < 40) search.query += k;
    search.result = 0;
    runSearch();
    renderSearch();
  }

  function searchKey(code) {
    if (code === KEY.BACK || code === KEY.ESC) {
      show('home');
      buildRows(true);
      return;
    }
    // Clavier physique : lettres, chiffres, espace, effacement.
    if (code >= 65 && code <= 90) { typeKey(String.fromCharCode(code + 32)); return; }
    if (code >= 48 && code <= 57) { typeKey(String.fromCharCode(code)); return; }
    if (code === 32) { typeKey('espace'); return; }
    if (code === KEY.BACKSPACE) { typeKey('effacer'); return; }
    var n = SEARCH_KEYS.length;
    if (search.area === 'keys') {
      var col = search.key % SEARCH_COLS;
      if (code === KEY.LEFT && col > 0) search.key--;
      else if (code === KEY.RIGHT) {
        if (col < SEARCH_COLS - 1 && search.key + 1 < n) search.key++;
        else if (search.results.length) { search.area = 'results'; search.result = 0; }
      } else if (code === KEY.UP && search.key - SEARCH_COLS >= 0) search.key -= SEARCH_COLS;
      else if (code === KEY.DOWN) search.key = Math.min(n - 1, search.key + SEARCH_COLS);
      else if (code === KEY.OK) { typeKey(SEARCH_KEYS[search.key]); return; }
      else return;
    } else {
      var c = search.result % RESULT_COLS;
      if (code === KEY.LEFT) {
        if (c > 0) search.result--;
        else search.area = 'keys';
      } else if (code === KEY.RIGHT && c < RESULT_COLS - 1 && search.result + 1 < search.results.length) search.result++;
      else if (code === KEY.UP && search.result - RESULT_COLS >= 0) search.result -= RESULT_COLS;
      else if (code === KEY.DOWN && search.result + RESULT_COLS < search.results.length) search.result += RESULT_COLS;
      else if (code === KEY.OK || code === KEY.PLAY) { openSearchResult(search.result); return; }
      else return;
    }
    renderSearch();
  }

  // Un film se lit seul (pas d'enchaînement sur les autres résultats) ; une série ouvre sa page.
  function openSearchResult(i) {
    var item = search.results[i];
    if (!item) return;
    search.result = i;
    if (item.type === 'series' || isCollection(item)) openSeries(item);
    else play({ title: 'Recherche', items: [item] }, 0);
  }

  // YouTube passe par l'appli YouTube AdFree (youtube-webos), installée à part sur la TV.
  function openYoutube() {
    if (!window.PalmServiceBridge) {
      showNotice('Le bouton YouTube fonctionne uniquement sur la TV.');
      return;
    }
    var bridge = new PalmServiceBridge();
    bridge.onservicecallback = function (text) {
      var reply = parse(text);
      if (!reply || !reply.returnValue) {
        showNotice("Impossible d'ouvrir YouTube AdFree : " + ((reply && reply.errorText) || 'appli introuvable') + '.');
      }
    };
    bridge.call('luna://com.webos.applicationManager/launch', JSON.stringify({ id: YOUTUBE_APP_ID }));
  }

  function showNotice(message) {
    $('hero-title').textContent = message;
    $('hero-meta').textContent = '';
  }

  /* ---------- Lecteur ---------- */

  // En conversion, la vidéo reçue commence au point de départ demandé (offset).
  function position() {
    if (!current) return 0;
    if (seekTarget !== null) return seekTarget;
    var t = $('video').currentTime || 0;
    return current.mode === 'stream' ? current.offset + t : t;
  }

  function totalDuration() {
    if (!current) return 0;
    var d = $('video').duration;
    if (current.mode === 'direct' && d && isFinite(d)) return d;
    return current.duration || 0;
  }

  function saveProgress() {
    if (!current) return;
    var t = position();
    var d = totalDuration();
    if (!d || !isFinite(d)) return;
    if (t / d > 0.95) {
      delete progress[current.item.id];
      markNextEpisode();
    }
    else if (t > 10) progress[current.item.id] = { t: t, d: d, at: new Date().getTime() };
    store('progress', JSON.stringify(progress));
  }

  // Fin de la vidéo (ou générique de fin passé) : la suivante de la liste démarre.
  function finishEpisode() {
    delete progress[current.item.id];
    markNextEpisode();
    store('progress', JSON.stringify(progress));
    if (current.index + 1 < current.row.items.length) play(current.row, current.index + 1);
    else closePlayer();
  }

  // Épisode terminé : le suivant apparaît dans « Continuer à regarder ».
  function markNextEpisode() {
    if (!current || !current.item.seriesId) return;
    var next = current.row.items[current.index + 1];
    if (next && !progress[next.id]) progress[next.id] = { t: 0, d: 0, at: new Date().getTime() };
  }

  function safePlay() {
    var promise = $('video').play();
    if (promise && promise.catch) promise.catch(function () { /* l'échec est signalé par l'événement error */ });
  }

  function play(row, index) {
    var item = row.items[index];
    // Un épisode, même lancé depuis « Continuer », enchaîne sur les suivants de sa série.
    var series = item.seriesId && seriesById[item.seriesId];
    if (series) {
      row = { title: series.title, items: episodesOf(series) };
      index = row.items.indexOf(item);
    }
    // Retour après la lecture : l'écran d'origine, conservé quand l'épisode suivant s'enchaîne.
    var from = screen === 'player' && current ? current.from : screen === 'series' || screen === 'search' ? screen : 'home';
    current = { row: row, index: index, item: item, mode: 'direct', full: modes[item.id] === 'full', offset: 0, duration: 0,
      tracks: { audio: [], subs: [], defaultAudio: null }, audio: null, sub: null, cues: [], plan: 'direct', from: from,
      segments: null, skipped: {} };
    clearTimeout(segTimer);
    updateSkip();
    closeMenu();
    showSubtitle('');
    seeked = false;
    clearTimeout(seekTimer);
    seekTarget = null;
    show('player');
    $('player-error').classList.add('hidden');
    $('player-title').textContent = item.title;
    $('bar-fill').style.width = '0';
    $('player-time').textContent = 'Chargement…';
    clearInterval(saveTimer);
    saveTimer = setInterval(saveProgress, 5000);
    wakeUi();
    // Le serveur indique si la TV sait lire le fichier, sinon il le convertit.
    getJson(api('/api/play/' + item.id + (BROWSER ? '?browser=1' : '')), function (err, data) {
      if (!current || current.item !== item) return;
      if (data) {
        current.duration = data.duration || 0;
        current.plan = data.mode;
        current.tracks = { audio: data.audio || [], subs: data.subs || [], defaultAudio: data.defaultAudio };
        current.segments = data.segments || null;
        if (data.segmentsPending) pollSegments(item, 0);
      }
      pickTracks();
      loadCues();
      var saved = progress[item.id];
      var start = saved && (!current.duration || saved.t < current.duration - 30) ? saved.t : 0;
      if (needStream()) startStream(start);
      else startDirect(start);
    });
  }

  /* ---------- Génériques ---------- */

  // Analyse en cours sur le serveur : on redemande toutes les 10 s, pendant 5 minutes au plus.
  function pollSegments(item, tries) {
    clearTimeout(segTimer);
    if (tries >= 30) return;
    segTimer = setTimeout(function () {
      if (!current || current.item !== item) return;
      getJson(api('/api/segments/' + item.id), function (err, data) {
        if (!current || current.item !== item) return;
        if (data && data.segments) current.segments = data.segments;
        else if (err || (data && data.segmentsPending)) pollSegments(item, tries + 1);
      });
    }, 10000);
  }

  // Passage en cours : 'intro' (générique de début) ou 'credits' (générique de fin, s'il y a un épisode après).
  function skipKind() {
    if (!current || !current.segments || menu) return null;
    var t = position();
    var s = current.segments;
    if (s.intro && !current.skipped.intro && t >= s.intro.start - 1 && t < s.intro.end - 3) return 'intro';
    if (s.credits && !current.skipped.credits && current.item.seriesId && current.index + 1 < current.row.items.length &&
      t >= s.credits.start && t < s.credits.end - 3) return 'credits';
    return null;
  }

  function updateSkip() {
    var kind = skipKind();
    var box = $('skip');
    box.textContent = kind === 'intro' ? 'OK : passer le générique' : kind === 'credits' ? 'OK : épisode suivant' : '';
    box.className = kind ? '' : 'hidden';
  }

  function doSkip(kind) {
    current.skipped[kind] = true;
    updateSkip();
    if (kind === 'credits') finishEpisode();
    else seekTo(current.segments.intro.end);
  }

  function report(message) {
    if (!current) return;
    getJson(api('/api/log?m=' + encodeURIComponent(message + ' (' + current.mode + (current.full ? ' complet' : '') + ') : ' + current.item.title) + '&id=' + current.item.id), function () {});
  }

  // Certaines vidéos bloquent le lecteur de la TV sans erreur : sans image après
  // STALL_MS, on passe à l'étape suivante comme pour une erreur.
  function armWatchdog() {
    var token = current.token;
    current.started = false;
    clearTimeout(watchdog);
    watchdog = setTimeout(function () {
      if (!current || current.token !== token || current.started) return;
      var video = $('video');
      report('bloqué sans image après ' + STALL_MS / 1000 + ' s, readyState=' + video.readyState + ' networkState=' + video.networkState);
      nextAttempt();
    }, STALL_MS);
  }

  function startDirect(at) {
    var video = $('video');
    current.token = (current.token || 0) + 1;
    current.mode = 'direct';
    current.resumeAt = at || 0;
    video.src = api('/video/' + current.item.id);
    video.load();
    safePlay();
    armWatchdog();
  }

  function startStream(at) {
    var video = $('video');
    var item = current.item;
    var full = streamParams();
    var asked = Math.max(0, Math.floor(at));
    var token = current.token = (current.token || 0) + 1;
    current.mode = 'stream';
    seeked = true;
    video.pause();
    $('player-time').textContent = 'Conversion…';
    // Le serveur donne le point de départ réel (image clé), pour afficher le bon temps.
    getJson(api('/api/start/' + item.id + '?t=' + asked + full), function (err, data) {
      if (!current || current.item !== item || current.token !== token) return;
      // Même saut demandé à ffmpeg : la vidéo reçue commence à data.t.
      current.offset = !err && data && isFinite(data.t) ? data.t : asked;
      video.src = api('/stream/' + item.id + '?t=' + asked + full);
      video.load();
      safePlay();
      armWatchdog();
    });
  }

  function closePlayer() {
    var video = $('video');
    saveProgress();
    clearInterval(saveTimer);
    clearTimeout(hideTimer);
    clearTimeout(seekTimer);
    clearTimeout(watchdog);
    clearInterval(subTimer);
    clearTimeout(segTimer);
    closeMenu();
    var from = current ? current.from : 'home';
    var item = current ? current.item : null;
    current = null;
    updateSkip();
    showSubtitle('');
    seekTarget = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (from === 'series' && seriesView) {
      // Revient sur l'épisode qui vient d'être regardé (l'enchaînement a pu changer de saison).
      seriesView.item.seasons.forEach(function (season, s) {
        var i = season.items.indexOf(item);
        if (i !== -1) { seriesView.season = s; seriesView.idx = i; }
      });
      seriesView.area = 'episodes';
      show('series');
      renderSeries(true);
    } else if (from === 'search') {
      show('search');
      renderSearch();
    } else {
      show('home');
      buildRows(true);
    }
  }

  function wakeUi() {
    $('player-ui').classList.remove('faded');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(function () {
      if (!$('video').paused) $('player-ui').classList.add('faded');
    }, 4000);
  }

  function formatTime(s) {
    if (!isFinite(s)) return '--:--';
    s = Math.floor(s);
    var h = Math.floor(s / 3600);
    var m = Math.floor(s % 3600 / 60);
    var sec = s % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
  }

  function updateTime() {
    updateSkip();
    var d = totalDuration();
    if (!d) return;
    var t = position();
    $('bar-fill').style.width = Math.min(100, t / d * 100) + '%';
    $('player-time').textContent = formatTime(t) + ' / ' + formatTime(d);
  }

  function togglePlay() {
    var video = $('video');
    if (video.paused) safePlay();
    else video.pause();
  }

  function seekTo(t) {
    var video = $('video');
    if (current.mode === 'direct') {
      video.currentTime = t;
      updateTime();
      return;
    }
    clearTimeout(seekTimer);
    seekTarget = null;
    startStream(t);
  }

  function seekBy(delta) {
    if (!current) return;
    var video = $('video');
    var d = totalDuration();
    if (!d) return;
    if (current.mode === 'direct') {
      video.currentTime = Math.max(0, Math.min(d - 1, video.currentTime + delta));
      updateTime();
      return;
    }
    // En conversion, chaque saut relance ffmpeg : on attend la fin des appuis.
    seekTarget = Math.max(0, Math.min(d - 5, position() + delta));
    updateTime();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(function () {
      var target = seekTarget;
      seekTarget = null;
      if (current && target !== null) startStream(target);
    }, 800);
  }

  /* ---------- Langue et sous-titres ---------- */

  function findLang(list, lang, filter) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].lang === lang && (!filter || filter(list[i]))) return list[i];
    }
    return null;
  }

  function pickTracks() {
    var t = current.tracks;
    var a = langs.audio && findLang(t.audio, langs.audio);
    current.audio = a ? a.index : t.defaultAudio;
    var sub = null;
    if (langs.sub && langs.sub !== 'off') {
      sub = findLang(t.subs, langs.sub, function (x) { return !x.forced; }) || findLang(t.subs, langs.sub);
    } else if (langs.sub !== 'off') {
      for (var i = 0; i < t.subs.length && !sub; i++) if (t.subs[i].def) sub = t.subs[i];
    }
    current.sub = sub;
  }

  // La TV ne sait pas changer de piste audio ni incruster des sous-titres image : le Mac s'en charge.
  function needStream() {
    return current.plan === 'stream' || !!modes[current.item.id] ||
      (current.audio !== null && current.audio !== current.tracks.defaultAudio) ||
      !!(current.sub && current.sub.kind === 'image');
  }

  function streamParams() {
    var p = '';
    if (current.audio !== null) p += '&a=' + current.audio;
    if (current.sub && current.sub.kind === 'image') p += '&b=' + current.sub.id.slice(1);
    if (current.full) p += '&full=1';
    if (BROWSER) p += '&fmt=mp4';
    return p;
  }

  function loadCues() {
    var item = current.item;
    var sub = current.sub;
    current.cues = [];
    showSubtitle('');
    clearInterval(subTimer);
    if (!sub || sub.kind !== 'text') return;
    showSubtitle('Chargement des sous-titres…');
    getJson(api('/api/subs/' + item.id + '?s=' + sub.id), function (err, data) {
      if (!current || current.item !== item || current.sub !== sub) return;
      if (err || !data.cues) {
        showSubtitle('');
        report('sous-titres indisponibles');
        return;
      }
      current.cues = data.cues;
      subTimer = setInterval(renderSubtitle, 200);
    }, 180000);
  }

  function renderSubtitle() {
    if (!current || !current.cues.length) return;
    var t = position();
    var cues = current.cues;
    var lo = 0;
    var hi = cues.length;
    // Recherche de la dernière réplique commencée, puis des répliques qui se chevauchent.
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (cues[mid][0] <= t) lo = mid + 1;
      else hi = mid;
    }
    var lines = [];
    for (var i = lo - 1; i >= 0 && i >= lo - 20; i--) {
      if (cues[i][1] > t) lines.unshift(cues[i][2]);
    }
    showSubtitle(seekTarget !== null ? '' : lines.join('\n'));
  }

  function showSubtitle(text) {
    var el = $('subtitles');
    if (el.textContent === text) return;
    el.textContent = text;
    el.classList.toggle('hidden', !text);
    if (!text && !current) clearInterval(subTimer);
  }

  function openMenu() {
    if (!current) return;
    var t = current.tracks;
    var audio = t.audio.map(function (a) { return { label: a.label, value: a.index }; });
    if (!audio.length) audio = [{ label: 'Piste par défaut', value: null }];
    var subs = [{ label: 'Aucun', value: null }].concat(t.subs.map(function (x) { return { label: x.label, value: x }; }));
    menu = { col: 0, cols: [audio, subs], idx: [0, 0] };
    for (var i = 0; i < audio.length; i++) if (audio[i].value === current.audio) menu.idx[0] = i;
    for (var j = 0; j < subs.length; j++) if (subs[j].value === current.sub) menu.idx[1] = j;
    renderMenu();
    $('tracks').classList.remove('hidden');
    updateSkip();
  }

  function closeMenu() {
    menu = null;
    $('tracks').classList.add('hidden');
    updateSkip();
  }

  function renderMenu() {
    ['tracks-audio', 'tracks-subs'].forEach(function (id, c) {
      var list = $(id);
      list.innerHTML = '';
      menu.cols[c].forEach(function (opt, i) {
        var li = document.createElement('li');
        li.textContent = opt.label;
        var chosen = c === 0 ? opt.value === current.audio : opt.value === current.sub;
        if (chosen) li.className = 'chosen';
        if (menu.col === c && menu.idx[c] === i) li.className += ' focused';
        li.setAttribute('data-c', c);
        li.setAttribute('data-i', i);
        list.appendChild(li);
        if (menu.idx[c] === i) list.scrollTop = Math.max(0, li.offsetTop - 300);
      });
    });
  }

  function menuKey(code) {
    var c = menu.col;
    var n = menu.cols[c].length;
    if (code === KEY.BACK || code === KEY.BACKSPACE || code === KEY.ESC) closeMenu();
    else if (code === KEY.LEFT || code === KEY.RIGHT) menu.col = 1 - c;
    else if (code === KEY.UP) menu.idx[c] = Math.max(0, menu.idx[c] - 1);
    else if (code === KEY.DOWN) menu.idx[c] = Math.min(n - 1, menu.idx[c] + 1);
    else if (code === KEY.OK) {
      chooseTrack(c, menu.cols[c][menu.idx[c]].value);
      closeMenu();
      return;
    }
    if (menu) renderMenu();
  }

  function chooseTrack(col, value) {
    var at = position();
    var wasStream = needStream();
    if (col === 0) {
      if (value === current.audio) return;
      current.audio = value;
      var a = null;
      for (var i = 0; i < current.tracks.audio.length; i++) if (current.tracks.audio[i].index === value) a = current.tracks.audio[i];
      langs.audio = a ? a.lang : '';
    } else {
      if (value === current.sub) return;
      var oldImage = current.sub && current.sub.kind === 'image';
      current.sub = value;
      langs.sub = value ? value.lang : 'off';
      loadCues();
      store('langs', JSON.stringify(langs));
      // Sous-titres texte : affichés par l'appli, la vidéo continue sans coupure.
      if (!oldImage && !(value && value.kind === 'image')) return;
    }
    store('langs', JSON.stringify(langs));
    if (needStream()) startStream(at);
    else if (wasStream) startDirect(at);
  }

  function playerKey(code) {
    wakeUi();
    if (menu) menuKey(code);
    else if (code === KEY.UP || code === KEY.DOWN) openMenu();
    else if (code === KEY.BACK || code === KEY.BACKSPACE || code === KEY.ESC || code === KEY.STOP) closePlayer();
    else if (code === KEY.OK) {
      var kind = skipKind();
      if (kind) doSkip(kind);
      else togglePlay();
    }
    else if (code === KEY.PLAY) safePlay();
    else if (code === KEY.PAUSE) $('video').pause();
    else if (code === KEY.LEFT || code === KEY.RW) seekBy(-SEEK_SECONDS);
    else if (code === KEY.RIGHT || code === KEY.FF) seekBy(SEEK_SECONDS);
  }

  function setupKey(code) {
    if (code === KEY.DOWN) { setupIdx = Math.min(setupFields().length - 1, setupIdx + 1); updateSetupFocus(); }
    else if (code === KEY.UP) { setupIdx = Math.max(0, setupIdx - 1); updateSetupFocus(); }
    else if (code === KEY.OK) submitServer();
    else if (code === KEY.BACK || code === KEY.ESC) {
      if (server) loadLibrary();
      else window.close();
    }
  }

  // La TV refuse le fichier : on le fait convertir, puis réencoder entièrement si besoin.
  function nextAttempt() {
    clearTimeout(watchdog);
    current.fallback = true;
    if (current.mode === 'direct') {
      startStream(position());
      return;
    }
    if (!current.full) {
      current.full = true;
      startStream(position());
      return;
    }
    var video = $('video');
    var item = current.item;
    var code = video.error ? video.error.code : 'blocage';
    var box = $('player-error');
    box.textContent = 'Vérification du fichier…';
    box.classList.remove('hidden');
    $('player-time').textContent = '';
    getJson(api('/api/check/' + item.id), function (err, data) {
      if (!current || current.item !== item) return;
      if (err) {
        box.textContent = 'Lecture impossible : le serveur ne répond pas ou doit être relancé. Appuie sur Retour.';
      } else if (data.readable) {
        box.textContent = 'La TV n\'arrive pas à lire « ' + item.title + ' », même converti (erreur ' + code + '). Regarde les messages du serveur sur le Mac. Appuie sur Retour.';
      } else {
        box.textContent = 'Le serveur ne peut pas lire « ' + item.title + ' » : le fichier a été déplacé, ou macOS bloque son accès. Appuie sur Retour.';
      }
    });
  }

  /* ---------- Événements ---------- */

  function bindEvents() {
    var video = $('video');
    video.addEventListener('loadedmetadata', function () {
      if (current && current.mode === 'direct' && current.resumeAt && current.resumeAt < video.duration - 30) video.currentTime = current.resumeAt;
      if (current) current.resumeAt = 0;
      seeked = true;
      updateTime();
    });
    video.addEventListener('timeupdate', updateTime);
    video.addEventListener('pause', wakeUi);
    video.addEventListener('play', wakeUi);
    video.addEventListener('ended', function () {
      if (current) finishEpisode();
    });
    video.addEventListener('error', function () {
      if (!current || !video.getAttribute('src')) return;
      report('erreur lecteur ' + (video.error ? video.error.code : '?'));
      nextAttempt();
    });
    video.addEventListener('playing', function () {
      if (!current) return;
      current.started = true;
      var mode = current.mode === 'direct' ? null : (current.full ? 'full' : 'stream');
      if (mode && !current.fallback && !modes[current.item.id]) return;
      if (modes[current.item.id] !== mode) {
        if (mode) modes[current.item.id] = mode;
        else delete modes[current.item.id];
        store('modes2', JSON.stringify(modes));
      }
    });

    document.addEventListener('keydown', function (e) {
      var code = e.keyCode;
      // Dans un champ de saisie, seules ces touches servent à naviguer : le reste doit écrire.
      var typing = document.activeElement && document.activeElement.tagName === 'INPUT';
      if (typing && [KEY.UP, KEY.DOWN, KEY.OK, KEY.BACK, KEY.ESC].indexOf(code) === -1) return;
      e.preventDefault();
      Sounds.wake();
      var before = navState();
      if (screen === 'setup') setupKey(code);
      else if (screen === 'home') homeKey(code);
      else if (screen === 'series') seriesKey(code);
      else if (screen === 'search') searchKey(code);
      else playerKey(code);
      navSound(code, before, navState());
    });

    // Pointeur de la télécommande Magic Remote.
    $('rows').addEventListener('mouseover', function (e) {
      var card = closestCard(e.target);
      if (!card) return;
      area = 'rows';
      rowIdx = Number(card.getAttribute('data-r'));
      cols[rowIdx] = Number(card.getAttribute('data-c'));
      updateFocus(false);
    });
    $('rows').addEventListener('click', function (e) {
      var card = closestCard(e.target);
      if (card) openItem(rows[Number(card.getAttribute('data-r'))], Number(card.getAttribute('data-c')));
    });
    $('btn-youtube').addEventListener('click', openYoutube);
    $('btn-search').addEventListener('click', openSearch);
    $('search-keys').addEventListener('click', function (e) {
      var key = closestClass(e.target, 'key');
      if (key) typeKey(SEARCH_KEYS[Number(key.getAttribute('data-i'))]);
    });
    $('search-results').addEventListener('click', function (e) {
      var card = closestCard(e.target);
      if (card) openSearchResult(Number(card.getAttribute('data-i')));
    });
    $('btn-refresh').addEventListener('click', loadLibrary);
    $('btn-server').addEventListener('click', function () { openSetup(); });
    $('btn-sound').addEventListener('click', toggleSound);
    // Navigateur d'ordinateur : le son ne démarre qu'après un premier geste.
    document.addEventListener('mousedown', Sounds.wake);
    $('server-save').addEventListener('click', submitServer);
    $('home').addEventListener('wheel', function (e) {
      if (!rows.length) return;
      area = 'rows';
      rowIdx = Math.max(0, Math.min(rows.length - 1, rowIdx + (e.deltaY > 0 ? 1 : -1)));
      updateFocus(true);
    });
    $('tracks').addEventListener('click', function (e) {
      e.stopPropagation();
      var li = e.target;
      if (!menu || !li.getAttribute || li.getAttribute('data-c') === null) return;
      var c = Number(li.getAttribute('data-c'));
      chooseTrack(c, menu.cols[c][Number(li.getAttribute('data-i'))].value);
      closeMenu();
    });
    $('episodes').addEventListener('mouseover', function (e) {
      var line = closestClass(e.target, 'episode');
      if (!line || !seriesView) return;
      seriesView.area = 'episodes';
      seriesView.idx = Number(line.getAttribute('data-i'));
      renderSeries(false);
    });
    $('episodes').addEventListener('click', function (e) {
      var line = closestClass(e.target, 'episode');
      if (!line || !seriesView) return;
      seriesView.idx = Number(line.getAttribute('data-i'));
      playEpisode();
    });
    $('series-tabs').addEventListener('click', function (e) {
      var tab = closestClass(e.target, 'tab');
      if (!tab || !seriesView) return;
      seriesView.season = Number(tab.getAttribute('data-s'));
      seriesView.idx = 0;
      renderSeries(false);
    });
    $('player').addEventListener('mousemove', wakeUi);
    $('player').addEventListener('click', function () { wakeUi(); togglePlay(); });
    $('skip').addEventListener('click', function (e) {
      e.stopPropagation();
      var kind = skipKind();
      if (kind) doSkip(kind);
    });
  }

  function closestClass(el, name) {
    while (el && el !== document) {
      if (el.classList && el.classList.contains(name)) return el;
      el = el.parentNode;
    }
    return null;
  }

  function closestCard(el) {
    return closestClass(el, 'card');
  }

  /* ---------- Sons ---------- */

  // Position dans l'interface : si elle change après une touche, on joue le son correspondant.
  // Pendant la lecture, seul le menu des pistes fait du bruit (pas la pause ni l'avance rapide).
  function navState() {
    var v = seriesView;
    if (screen === 'player') return menu ? 'menu:' + menu.col + ':' + menu.idx.join(',') : 'play';
    return [screen, area, topIdx, rowIdx, cols[rowIdx],
      v ? v.area + ':' + v.season + ':' + v.idx + ':' + (v.item && v.item.id) : '',
      screen === 'search' ? search.area + ':' + search.key + ':' + search.result + ':' + search.query : '',
      screen === 'setup' ? setupIdx : ''].join('|');
  }

  function navSound(code, before, after) {
    var arrow = code >= KEY.LEFT && code <= KEY.DOWN;
    var back = code === KEY.BACK || code === KEY.BACKSPACE || code === KEY.ESC || code === KEY.STOP;
    if (before === 'play' && after === 'play') return;
    if (back) { if (before !== after || before.indexOf('setup') === 0) Sounds.play('back'); return; }
    if (before === 'play' && after !== 'play') { Sounds.play('select'); return; }
    if (arrow) {
      if (before === after) Sounds.play('bump');
      else Sounds.play('move', code === KEY.UP || code === KEY.DOWN);
      return;
    }
    if ((code === KEY.OK || code === KEY.PLAY) && before !== after) Sounds.play('select');
  }

  function renderSoundButton() {
    $('btn-sound').textContent = Sounds.isEnabled() ? 'Sons : oui' : 'Sons : non';
  }

  function toggleSound() {
    Sounds.setEnabled(!Sounds.isEnabled());
    store('sounds', Sounds.isEnabled() ? '1' : '0');
    renderSoundButton();
    Sounds.play('select');
  }

  // Hors TV, la page (prévue pour 1920 × 1080) est mise à l'échelle de la hauteur de la fenêtre, puis élargie
  // ou allongée (--w, --h) pour remplir toute la fenêtre, quelles que soient ses proportions.
  // Fenêtre étroite (téléphone en hauteur) : échelle prise sur une largeur de 1280, pour garder la mise en page lisible.
  function fitWindow() {
    if (window.PalmServiceBridge) return;
    var w = window.innerWidth;
    var h = window.innerHeight;
    var k = Math.min(h / 1080, w / 1280);
    document.documentElement.style.setProperty('--w', Math.ceil(w / k) + 'px');
    document.documentElement.style.setProperty('--h', Math.ceil(h / k) + 'px');
    document.body.style.zoom = k;
  }
  fitWindow();
  window.addEventListener('resize', fitWindow);

  Sounds.setEnabled(store('sounds') !== '0');
  renderSoundButton();
  if (!Sounds.supported) $('btn-sound').classList.add('hidden');
  bindEvents();
  if (server) loadLibrary();
  else openSetup();
})();
