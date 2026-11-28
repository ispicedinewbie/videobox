'use strict';
// Prépare desktop/vendor/ avant la construction de l'application Mac :
// - ffmpeg et ffprobe (copiés depuis Homebrew avec leurs bibliothèques, chemins réécrits pour fonctionner
//   depuis l'application, puis signés localement) ;
// - caddy (binaire autonome) ;
// - Node officiel (nodejs.org, empreinte SHA-256 vérifiée), qui fait tourner le serveur et les outils webOS ;
// - les outils webOS (ares-install…), réduits aux modules réellement utilisés ;
// - le paquet de l'appli TV (.ipk), construit à partir de tv-app/.
// Prérequis sur le Mac qui construit : brew install ffmpeg caddy.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { execFileSync } = require('child_process');

const NODE_VERSION = 'v24.22.3';

const ROOT = path.join(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor');
const BIN = path.join(VENDOR, 'bin');
const LIB = path.join(VENDOR, 'lib');
const BREW = process.env.HOMEBREW_PREFIX || '/opt/homebrew';

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8' });
}

function which(name) {
  const p = path.join(BREW, 'bin', name);
  if (!fs.existsSync(p)) throw new Error(name + ' introuvable dans ' + BREW + '/bin : lance « brew install ' + name + ' »');
  return fs.realpathSync(p);
}

// Bibliothèques Homebrew dont dépend un binaire (hors bibliothèques du système).
function brewDeps(file) {
  return run('otool', ['-L', file]).split('\n').slice(1)
    .map(l => l.trim().split(' (')[0])
    .filter(d => d.startsWith(BREW + '/'));
}

function bundleFfmpeg() {
  fs.mkdirSync(BIN, { recursive: true });
  fs.mkdirSync(LIB, { recursive: true });
  const libs = new Map(); // chemin Homebrew → nom dans vendor/lib
  const todo = ['ffmpeg', 'ffprobe'].map(which);
  const seen = new Set();
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    brewDeps(f).forEach(d => {
      const real = fs.realpathSync(d);
      if (!libs.has(d)) libs.set(d, path.basename(d));
      todo.push(real);
    });
  }
  // Copie, puis réécriture de chaque référence Homebrew vers la copie embarquée.
  const fix = (file, prefix) => {
    fs.chmodSync(file, 0o755);
    brewDeps(file).forEach(d => run('install_name_tool', ['-change', d, prefix + libs.get(d), file]));
  };
  libs.forEach((name, from) => {
    const to = path.join(LIB, name);
    fs.copyFileSync(fs.realpathSync(from), to);
    fs.chmodSync(to, 0o755);
    run('install_name_tool', ['-id', '@rpath/' + name, to]);
    fix(to, '@loader_path/');
  });
  ['ffmpeg', 'ffprobe'].forEach(name => {
    const to = path.join(BIN, name);
    fs.copyFileSync(which(name), to);
    fix(to, '@executable_path/../lib/');
  });
  // install_name_tool invalide les signatures : signature locale (« ad hoc »), obligatoire sur Apple Silicon.
  fs.readdirSync(LIB).forEach(n => run('codesign', ['--force', '--sign', '-', path.join(LIB, n)]));
  ['ffmpeg', 'ffprobe'].forEach(n => run('codesign', ['--force', '--sign', '-', path.join(BIN, n)]));
  console.log('ffmpeg, ffprobe et ' + libs.size + ' bibliothèques copiés');
}

function bundleCaddy() {
  fs.copyFileSync(which('caddy'), path.join(BIN, 'caddy'));
  fs.chmodSync(path.join(BIN, 'caddy'), 0o755);
  console.log('caddy copié');
}

function packageTvApp() {
  const ares = path.join(ROOT, 'node_modules', '@webos-tools', 'cli', 'bin', 'ares-package.js');
  const tmp = path.join(VENDOR, 'ipk-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  run(process.execPath, [ares, path.join(ROOT, '..', 'tv-app'), '-o', tmp]);
  const ipk = fs.readdirSync(tmp).find(n => n.endsWith('.ipk'));
  fs.renameSync(path.join(tmp, ipk), path.join(VENDOR, 'videobox.ipk'));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('appli TV empaquetée : ' + ipk);
}

function download(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode !== 200) return reject(new Error(url + ' : HTTP ' + res.statusCode));
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function bundleNode() {
  const name = 'node-' + NODE_VERSION + '-darwin-arm64';
  const base = 'https://nodejs.org/dist/' + NODE_VERSION + '/';
  const sums = (await download(base + 'SHASUMS256.txt')).toString();
  const line = sums.split('\n').find(l => l.endsWith('  ' + name + '.tar.gz'));
  if (!line) throw new Error('Empreinte de ' + name + ' introuvable');
  const archive = await download(base + name + '.tar.gz');
  const hash = crypto.createHash('sha256').update(archive).digest('hex');
  if (hash !== line.split(' ')[0]) throw new Error('Empreinte de Node incorrecte : téléchargement refusé');
  const tgz = path.join(VENDOR, name + '.tar.gz');
  fs.writeFileSync(tgz, archive);
  run('tar', ['-xzf', tgz, '-C', VENDOR, name + '/bin/node']);
  fs.renameSync(path.join(VENDOR, name, 'bin', 'node'), path.join(BIN, 'node'));
  fs.rmSync(path.join(VENDOR, name), { recursive: true, force: true });
  fs.rmSync(tgz);
  console.log('Node ' + NODE_VERSION + ' (officiel, empreinte vérifiée)');
}

// Outils webOS : seulement les modules dont ils dépendent à l'exécution (sans outils de développement,
// modèles de projets ni tests).
function bundleWebos() {
  const from = path.join(ROOT, 'node_modules');
  const to = path.join(VENDOR, 'webos', 'node_modules');
  const copied = new Set();
  function resolve(name, fromDir) {
    for (let dir = fromDir; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
      if (dir === ROOT || dir === path.dirname(dir)) return null;
    }
  }
  function visit(pkgDir) {
    if (copied.has(pkgDir)) return;
    copied.add(pkgDir);
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    Object.keys(Object.assign({}, pkg.dependencies, pkg.optionalDependencies)).forEach(dep => {
      const found = resolve(dep, pkgDir);
      if (found) visit(found);
    });
  }
  visit(path.join(from, '@webos-tools', 'cli'));
  copied.forEach(dir => {
    const rel = path.relative(from, dir);
    fs.cpSync(dir, path.join(to, rel), {
      recursive: true,
      // Sous-dossier node_modules copié pour lui-même s'il est utile ; modèles, tests, documentation,
      // sources TypeScript et cartes de débogage inutiles à l'exécution.
      filter: src => {
        const r = path.relative(dir, src);
        return !/^node_modules(\/|$)/.test(r) && !/^(files\/templates|spec|test|tests|docs?)(\/|$)/.test(r) &&
          !/\.(map|d\.ts|d\.mts|d\.cts|md|markdown|ts|mts|cts)$/i.test(r);
      }
    });
  });
  console.log('outils webOS : ' + copied.size + ' modules');
}

(async () => {
  fs.rmSync(VENDOR, { recursive: true, force: true });
  bundleFfmpeg();
  bundleCaddy();
  await bundleNode();
  bundleWebos();
  packageTvApp();
})().catch(e => { console.error(e.message); process.exit(1); });
