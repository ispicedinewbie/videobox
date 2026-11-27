'use strict';
// Accès depuis l'extérieur (Internet) : code d'accès, appareils connectés et qualité vidéo.
// Sur le réseau de la maison, rien ne change : ni code, ni qualité réduite.
// Une requête est « extérieure » si elle ne vient pas d'une adresse privée, ou si elle passe par un relais
// (Caddy, qui ajoute X-Forwarded-For) : ce relais tourne sur le Mac, mais transmet des requêtes d'Internet.
const crypto = require('crypto');

// Qualité à l'extérieur : largeur maximale et débit de l'image. max : comme à la maison.
const QUALITIES = {
  low: { width: 1280, bitrate: '3M', label: '720p, 3 Mb/s' },
  medium: { width: 1920, bitrate: '6M', label: '1080p, 6 Mb/s' },
  max: null
};
const MAX_DEVICES = 50;
// Essais de code ratés : 5 par adresse en 15 min, et 30 en tout par heure (une adresse peut se déguiser).
const IP_FAILS = 5;
const IP_WINDOW_MS = 15 * 60 * 1000;
const ALL_FAILS = 30;
const ALL_WINDOW_MS = 3600 * 1000;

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

function hashCode(code, salt) {
  return crypto.scryptSync(code, salt, 32).toString('hex');
}

// store : { get() → réglages enregistrés (ou undefined), set(réglages) → les enregistre }.
function createAccess(store) {
  const fails = new Map();
  let allFails = [];

  function settings() {
    const s = store.get() || {};
    return { salt: s.salt || '', hash: s.hash || '', tokens: Array.isArray(s.tokens) ? s.tokens : [], quality: QUALITIES.hasOwnProperty(s.quality) ? s.quality : 'medium' };
  }

  function enabled() {
    return !!settings().hash;
  }

  // Nouveau code : les appareils déjà connectés doivent le saisir à nouveau.
  function setCode(code) {
    if (!/^\d{6,12}$/.test(code)) throw new Error('Le code doit faire 6 à 12 chiffres');
    const s = settings();
    s.salt = crypto.randomBytes(16).toString('hex');
    s.hash = hashCode(code, s.salt);
    s.tokens = [];
    store.set(s);
  }

  function disable() {
    const s = settings();
    s.salt = '';
    s.hash = '';
    s.tokens = [];
    store.set(s);
  }

  function revokeAll() {
    const s = settings();
    s.tokens = [];
    store.set(s);
  }

  function setQuality(q) {
    if (!QUALITIES.hasOwnProperty(q)) throw new Error('Qualité inconnue');
    const s = settings();
    s.quality = q;
    store.set(s);
  }

  // Réglages de qualité pour une requête extérieure (null : comme à la maison).
  function quality() {
    return QUALITIES[settings().quality];
  }

  // Code saisi sur un appareil : renvoie { token } ou { error }.
  function login(code, ip) {
    const now = Date.now();
    allFails = allFails.filter(t => now - t < ALL_WINDOW_MS);
    const mine = (fails.get(ip) || []).filter(t => now - t < IP_WINDOW_MS);
    if (mine.length >= IP_FAILS || allFails.length >= ALL_FAILS) {
      return { error: 'Trop d\'essais. Réessaie plus tard.', status: 429 };
    }
    const s = settings();
    if (!s.hash) return { error: 'L\'accès depuis l\'extérieur est désactivé', status: 403 };
    const given = Buffer.from(hashCode(String(code || ''), s.salt), 'hex');
    if (!crypto.timingSafeEqual(given, Buffer.from(s.hash, 'hex'))) {
      mine.push(now);
      fails.set(ip, mine);
      allFails.push(now);
      console.log('Accès extérieur : code erroné depuis', ip);
      return { error: 'Code incorrect', status: 401 };
    }
    fails.delete(ip);
    const token = crypto.randomBytes(24).toString('hex');
    s.tokens.push({ h: sha(token), at: now });
    s.tokens = s.tokens.slice(-MAX_DEVICES);
    store.set(s);
    console.log('Accès extérieur : nouvel appareil connecté depuis', ip);
    return { token };
  }

  function check(token) {
    if (!token || typeof token !== 'string') return false;
    const h = sha(token);
    return settings().tokens.some(t => t.h === h);
  }

  function status() {
    const s = settings();
    return {
      enabled: !!s.hash,
      devices: s.tokens.length,
      quality: s.quality,
      qualities: Object.keys(QUALITIES).map(k => ({ id: k, label: QUALITIES[k] ? QUALITIES[k].label : 'comme à la maison' }))
    };
  }

  return { enabled, setCode, disable, revokeAll, setQuality, quality, login, check, status };
}

module.exports = { createAccess, isRemote, clientIp };
