'use strict';
// Partage : accès depuis l'extérieur (Internet) par invitations nominatives.
// Chaque invitation (« Paul », « Maman ») a son code, ses dossiers ouverts, sa qualité et sa limite de lectures
// simultanées. Un appareil qui saisit le code reçoit un jeton rattaché à l'invitation : révoquer une invitation
// déconnecte seulement ses appareils.
// Sur le réseau de la maison, rien ne change : ni code, ni filtre, ni qualité réduite.
// Une requête est « extérieure » si elle ne vient pas d'une adresse privée, ou si elle passe par un relais
// (Caddy, qui ajoute X-Forwarded-For) : ce relais tourne sur le Mac, mais transmet des requêtes d'Internet.
const crypto = require('crypto');
const path = require('path');

// Qualité à l'extérieur : largeur maximale et débit de l'image. max : comme à la maison.
const QUALITIES = {
  low: { width: 1280, bitrate: '3M', label: '720p, 3 Mb/s' },
  medium: { width: 1920, bitrate: '6M', label: '1080p, 6 Mb/s' },
  max: null
};
const MAX_INVITES = 50;
const MAX_DEVICES = 20; // par invitation
// Essais de code ratés : 5 par adresse en 15 min, et 30 en tout par heure (une adresse peut se déguiser).
const IP_FAILS = 5;
const IP_WINDOW_MS = 15 * 60 * 1000;
const ALL_FAILS = 30;
const ALL_WINDOW_MS = 3600 * 1000;
// Dernière visite d'un appareil : enregistrée au plus toutes les 5 minutes.
const SEEN_SAVE_MS = 5 * 60 * 1000;

function isPrivate(addr) {
  const a = String(addr).replace(/^::ffff:/, '');
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(a)) return true;
  const m = /^172\.(\d+)\./.exec(a);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  // IPv6 : la machine elle-même, adresses de lien local (fe80::) et adresses locales uniques (fc00::/7).
  return a === '::1' || /^fe[89ab][0-9a-f]:/i.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a);
}

function isRemote(req) {
  if (req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip']) return true;
  return !isPrivate(req.socket.remoteAddress || '');
}

// Adresse de l'appareil : derrière le relais, la dernière de X-Forwarded-For (celle ajoutée par le relais).
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : req.socket.remoteAddress || '';
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// Empreinte lente du code (scrypt), calculée hors du fil principal pour ne pas bloquer le serveur.
function hashCode(code, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(code, salt, 32, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))));
  });
}

// Code de 8 chiffres, facile à saisir avec une télécommande.
function newCode() {
  return String(crypto.randomInt(0, 100000000)).padStart(8, '0');
}

// Un chemin est ouvert s'il est dans l'un des dossiers de l'invitation (null : tous les dossiers).
function allowedPath(file, folders) {
  if (!folders) return true;
  return folders.some(dir => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep));
}

// store : { get() → réglages enregistrés (ou undefined), set(réglages) → les enregistre }.
function createAccess(store) {
  const fails = new Map();
  let allFails = [];
  let lastSeenSave = 0;

  function cleanInvite(i) {
    return {
      id: String(i.id),
      name: String(i.name || 'Invitation'),
      salt: String(i.salt || ''),
      hash: String(i.hash || ''),
      folders: Array.isArray(i.folders) ? i.folders.map(String) : null,
      quality: QUALITIES.hasOwnProperty(i.quality) ? i.quality : 'medium',
      maxStreams: Math.max(1, Math.min(10, Number(i.maxStreams) || 1)),
      createdAt: Number(i.createdAt) || Date.now()
    };
  }

  // Réglages enregistrés. L'ancien code unique devient l'invitation « Moi » (tous les dossiers) : ses appareils
  // restent connectés.
  function settings() {
    const s = store.get() || {};
    let invites = Array.isArray(s.invites) ? s.invites.map(cleanInvite) : [];
    let tokens = Array.isArray(s.tokens) ? s.tokens.filter(t => t && t.h) : [];
    if (!Array.isArray(s.invites) && s.hash) {
      invites = [cleanInvite({ id: 'moi', name: 'Moi', salt: s.salt, hash: s.hash, folders: null,
        quality: s.quality, maxStreams: 2, createdAt: Date.now() })];
      tokens = tokens.map(t => ({ h: t.h, at: t.at, invite: 'moi', seen: t.at }));
      store.set({ invites, tokens });
      console.log('Partage : l\'ancien code d\'accès devient l\'invitation « Moi »');
    }
    return { invites, tokens: tokens.filter(t => invites.some(i => i.id === t.invite)) };
  }

  function find(s, id) {
    const inv = s.invites.find(i => i.id === id);
    if (!inv) throw new Error('Invitation introuvable');
    return inv;
  }

  function enabled() {
    return settings().invites.length > 0;
  }

  function applyOptions(inv, body, directories) {
    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, 40);
      if (!name) throw new Error('Indique un nom (ex. Paul)');
      inv.name = name;
    }
    if (body.folders !== undefined) {
      if (body.folders === null) inv.folders = null;
      else {
        if (!Array.isArray(body.folders)) throw new Error('Dossiers invalides');
        // Seulement des dossiers de la bibliothèque (ou leurs sous-dossiers).
        const list = body.folders.map(String).filter(f => path.isAbsolute(f) && allowedPath(f, directories));
        if (!list.length) throw new Error('Choisis au moins un dossier à partager');
        inv.folders = Array.from(new Set(list));
      }
    }
    if (body.quality !== undefined) {
      if (!QUALITIES.hasOwnProperty(body.quality)) throw new Error('Qualité inconnue');
      inv.quality = body.quality;
    }
    if (body.maxStreams !== undefined) inv.maxStreams = Math.max(1, Math.min(10, Number(body.maxStreams) || 1));
  }

  // Nouvelle invitation : renvoie son code, affiché une seule fois (seule son empreinte est gardée).
  async function create(body, directories) {
    const s = settings();
    if (s.invites.length >= MAX_INVITES) throw new Error('Trop d\'invitations');
    const inv = cleanInvite({ id: crypto.randomBytes(6).toString('hex'), name: 'Invitation', folders: null,
      quality: 'medium', maxStreams: 1 });
    applyOptions(inv, Object.assign({ name: '' }, body), directories);
    const code = await uniqueCode(s);
    inv.salt = crypto.randomBytes(16).toString('hex');
    inv.hash = await hashCode(code, inv.salt);
    s.invites.push(inv);
    store.set(s);
    return { id: inv.id, code };
  }

  // Deux invitations ne doivent pas partager un code : on en tire un autre si besoin.
  async function uniqueCode(s) {
    for (let n = 0; n < 5; n++) {
      const code = newCode();
      if (!(await matchInvite(s, code))) return code;
    }
    throw new Error('Impossible de créer un code');
  }

  function update(id, body, directories) {
    const s = settings();
    applyOptions(find(s, id), body, directories);
    store.set(s);
  }

  // Nouveau code : les appareils de cette invitation doivent le saisir à nouveau.
  async function resetCode(id) {
    const s = settings();
    const inv = find(s, id);
    const code = await uniqueCode(s);
    inv.salt = crypto.randomBytes(16).toString('hex');
    inv.hash = await hashCode(code, inv.salt);
    s.tokens = s.tokens.filter(t => t.invite !== id);
    store.set(s);
    return { id, code };
  }

  function revokeDevices(id) {
    const s = settings();
    find(s, id);
    s.tokens = s.tokens.filter(t => t.invite !== id);
    store.set(s);
  }

  function remove(id) {
    const s = settings();
    find(s, id);
    s.invites = s.invites.filter(i => i.id !== id);
    s.tokens = s.tokens.filter(t => t.invite !== id);
    store.set(s);
  }

  async function matchInvite(s, code) {
    for (const inv of s.invites) {
      if (!inv.hash) continue;
      const given = Buffer.from(await hashCode(code, inv.salt), 'hex');
      if (crypto.timingSafeEqual(given, Buffer.from(inv.hash, 'hex'))) return inv;
    }
    return null;
  }

  // Code saisi sur un appareil : renvoie { token, name } ou { error, status }.
  async function login(code, ip) {
    const now = Date.now();
    allFails = allFails.filter(t => now - t < ALL_WINDOW_MS);
    const mine = (fails.get(ip) || []).filter(t => now - t < IP_WINDOW_MS);
    if (mine.length >= IP_FAILS || allFails.length >= ALL_FAILS) {
      return { error: 'Trop d\'essais. Réessaie plus tard.', status: 429 };
    }
    const s = settings();
    if (!s.invites.length) return { error: 'Le partage est désactivé', status: 403 };
    const inv = /^\d{6,12}$/.test(String(code || '')) ? await matchInvite(s, String(code)) : null;
    if (!inv) {
      mine.push(now);
      fails.set(ip, mine);
      allFails.push(now);
      console.log('Partage : code erroné depuis', ip);
      return { error: 'Code incorrect', status: 401 };
    }
    fails.delete(ip);
    const token = crypto.randomBytes(24).toString('hex');
    const fresh = settings();
    fresh.tokens.push({ h: sha(token), at: now, invite: inv.id, seen: now });
    const own = fresh.tokens.filter(t => t.invite === inv.id);
    if (own.length > MAX_DEVICES) {
      const oldest = own.sort((a, b) => (a.seen || a.at) - (b.seen || b.at))[0];
      fresh.tokens = fresh.tokens.filter(t => t !== oldest);
    }
    store.set(fresh);
    console.log('Partage : nouvel appareil pour « ' + inv.name + ' » depuis', ip);
    return { token, name: inv.name };
  }

  // Jeton d'un appareil → { id, name, folders, quality, maxStreams, token } de son invitation, ou null.
  function check(token) {
    if (!token || typeof token !== 'string') return null;
    const h = sha(token);
    const s = settings();
    const t = s.tokens.find(x => x.h === h);
    if (!t) return null;
    const inv = s.invites.find(i => i.id === t.invite);
    if (!inv) return null;
    const now = Date.now();
    t.seen = now;
    if (now - lastSeenSave > SEEN_SAVE_MS) {
      lastSeenSave = now;
      store.set(s);
    }
    return { id: inv.id, name: inv.name, folders: inv.folders, quality: QUALITIES[inv.quality], maxStreams: inv.maxStreams, token: h };
  }

  function status() {
    const s = settings();
    return {
      enabled: s.invites.length > 0,
      invites: s.invites.map(i => {
        const own = s.tokens.filter(t => t.invite === i.id);
        return {
          id: i.id, name: i.name, folders: i.folders, quality: i.quality, maxStreams: i.maxStreams, createdAt: i.createdAt,
          devices: own.length, lastSeen: own.reduce((m, t) => Math.max(m, t.seen || t.at || 0), 0) || null
        };
      }),
      qualities: Object.keys(QUALITIES).map(k => ({ id: k, label: QUALITIES[k] ? QUALITIES[k].label : 'comme à la maison' }))
    };
  }

  return { enabled, create, update, resetCode, revokeDevices, remove, login, check, status };
}

module.exports = { createAccess, isRemote, clientIp, allowedPath };
