'use strict';
// HTTPS pour l'accès depuis l'extérieur : le serveur lance Caddy (relais HTTPS) avec un Caddyfile généré
// à partir du nom réglé dans l'administration. Caddy obtient et renouvelle seul le certificat (Let's Encrypt),
// puis transmet les requêtes au serveur avec X-Forwarded-For : elles sont traitées comme venant de l'extérieur.
// Caddy s'arrête avec le serveur, et redémarre s'il s'arrête de lui-même.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const RESTART_MS = 60 * 1000;
// Caddy installé par Homebrew : PATH ne le contient pas toujours (serveur lancé hors terminal).
const CANDIDATES = [process.env.CADDY, 'caddy', '/opt/homebrew/bin/caddy', '/usr/local/bin/caddy'].filter(Boolean);

// options : { file (Caddyfile généré), port (du serveur), get() → réglages, set(réglages) }
function createHttps(options) {
  let child = null;
  let binary = null;
  let state = 'off';
  let message = '';
  let certificate = false;
  let restartTimer = null;
  let stopping = false;

  function settings() {
    const s = options.get() || {};
    return { enabled: !!s.enabled, hostname: typeof s.hostname === 'string' ? s.hostname : '' };
  }

  function findBinary() {
    if (binary) return Promise.resolve(binary);
    return CANDIDATES.reduce((found, cmd) => found.then(b => b || new Promise(resolve => {
      execFile(cmd, ['version'], err => resolve(err ? null : cmd));
    })), Promise.resolve(null)).then(b => { binary = b; return b; });
  }

  function caddyfile(host) {
    return [
      '# Généré par le serveur VidéoBox (administration › Accès depuis l\'extérieur). Ne pas modifier.',
      '{',
      '\tadmin off',
      '\tauto_https disable_redirects',
      '}',
      '',
      host + ' {',
      '\treverse_proxy 127.0.0.1:' + options.port,
      '}',
      ''
    ].join('\n');
  }

  // Messages de Caddy (une ligne JSON chacun) : certificat obtenu, erreurs.
  function onLog(line) {
    let entry;
    try { entry = JSON.parse(line); } catch (e) { return; }
    const msg = entry.msg || '';
    if (/certificate obtained successfully/i.test(msg)) {
      certificate = true;
      state = 'running';
      message = 'Certificat obtenu pour ' + settings().hostname;
      console.log('HTTPS :', message);
    } else if (/obtaining certificate/i.test(msg) && !certificate) {
      message = 'Demande du certificat en cours…';
    } else if (/serving initial configuration/i.test(msg)) {
      state = 'running';
      // Certificat déjà obtenu lors d'un démarrage précédent : Caddy le réutilise sans rien annoncer.
      if (!message || message === 'Démarrage…') message = 'En service';
    } else if (entry.level === 'error' || entry.level === 'fatal') {
      const detail = String(entry.error || msg).split('\n')[0].slice(0, 300);
      message = 'Erreur : ' + detail;
      console.error('HTTPS (Caddy) :', detail);
    }
  }

  async function start() {
    clearTimeout(restartTimer);
    const s = settings();
    if (!s.enabled || !s.hostname) {
      state = 'off';
      message = '';
      return;
    }
    const cmd = await findBinary();
    if (!cmd) {
      state = 'missing';
      message = 'Caddy n\'est pas installé : lance « brew install caddy », puis réactive le HTTPS.';
      return;
    }
    if (child) return;
    fs.writeFileSync(options.file, caddyfile(s.hostname));
    state = 'starting';
    message = 'Démarrage…';
    certificate = false;
    stopping = false;
    const proc = spawn(cmd, ['run', '--config', options.file, '--adapter', 'caddyfile'], { stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;
    let buffer = '';
    const read = chunk => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(onLog);
    };
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', read);
    proc.stderr.on('data', read);
    proc.on('error', e => {
      state = 'error';
      message = 'Caddy n\'a pas pu démarrer : ' + e.message;
    });
    proc.on('close', code => {
      if (child === proc) child = null;
      if (stopping) return;
      state = 'error';
      if (!/^Erreur/.test(message)) message = 'Caddy s\'est arrêté (code ' + code + ')';
      console.error('HTTPS : ' + message + '. Nouvel essai dans une minute.');
      restartTimer = setTimeout(start, RESTART_MS);
    });
    console.log('HTTPS : Caddy lancé pour https://' + s.hostname);
  }

  function stop() {
    clearTimeout(restartTimer);
    stopping = true;
    if (child) child.kill('SIGTERM');
    child = null;
    state = 'off';
    message = '';
  }

  // Nouveau réglage depuis l'administration : Caddy est relancé avec le nouveau nom.
  async function configure(body) {
    const s = settings();
    if (body.hostname !== undefined) {
      const host = String(body.hostname).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (host && !HOSTNAME.test(host)) throw new Error('Nom invalide : indique un nom comme monnom.ddns.net, sans « https:// »');
      s.hostname = host;
    }
    if (body.enabled !== undefined) s.enabled = !!body.enabled;
    if (s.enabled && !s.hostname) throw new Error('Indique d\'abord le nom (DynDNS) de ta box');
    options.set(s);
    stop();
    await start();
  }

  function status() {
    const s = settings();
    return { enabled: s.enabled, hostname: s.hostname, state, message, certificate };
  }

  // Caddy s'arrête avec le serveur (Ctrl+C l'arrête aussi, car il partage le terminal).
  process.on('exit', () => { if (child) child.kill('SIGTERM'); });
  process.once('SIGTERM', () => { stop(); process.exit(0); });

  return { start, stop, configure, status };
}

module.exports = { createHttps };
