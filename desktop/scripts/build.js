'use strict';
// Construit dist/VideoBox.app (application native, affichée « VidéoBox ») puis dist/VidéoBox.dmg.
// Étapes : compilation de VideoBox.swift, assemblage du paquet (.app), copie du serveur, de l'appli TV et de
// desktop/vendor (préparé par scripts/prepare.js), signature locale (« ad hoc », obligatoire sur Apple Silicon).
// Le nom technique n'a pas d'accent : un accent dans le nom du programme le fait planter sur macOS 26.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROJECT = path.join(ROOT, '..');
const DIST = path.join(ROOT, 'dist');
const APP = path.join(DIST, 'VideoBox.app');
const CONTENTS = path.join(APP, 'Contents');
const RES = path.join(CONTENTS, 'Resources');
const version = require('../package.json').version;
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', cwd: ROOT });

if (!fs.existsSync(path.join(ROOT, 'vendor', 'bin', 'node'))) throw new Error('Lance d\'abord « node scripts/prepare.js »');

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(CONTENTS, 'MacOS'), { recursive: true });
fs.mkdirSync(RES, { recursive: true });

// 1. Programme
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'videobox-swift-'));
run('swiftc', ['-O', '-target', 'arm64-apple-macos13', '-module-cache-path', cache,
  path.join(ROOT, 'VideoBox.swift'), '-o', path.join(CONTENTS, 'MacOS', 'VideoBox')]);
fs.rmSync(cache, { recursive: true, force: true });

// 2. Description de l'application (LSUIElement : pas d'icône dans le Dock, seulement la barre des menus)
fs.writeFileSync(path.join(CONTENTS, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>local.videobox</string>
  <key>CFBundleName</key><string>VideoBox</string>
  <key>CFBundleDisplayName</key><string>VidéoBox</string>
  <key>CFBundleExecutable</key><string>VideoBox</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.video</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSLocalNetworkUsageDescription</key><string>VidéoBox diffuse tes vidéos vers la TV et installe l'appli sur la TV, sur le réseau de la maison.</string>
</dict>
</plist>
`);

// 3. Ressources
const copy = (from, to, filter) => fs.cpSync(from, path.join(RES, to), { recursive: true, filter });
copy(path.join(ROOT, 'build', 'icon.icns'), 'icon.icns');
copy(path.join(ROOT, 'build', 'trayTemplate.png'), 'trayTemplate.png');
copy(path.join(ROOT, 'build', 'trayTemplate@2x.png'), 'trayTemplate@2x.png');
copy(path.join(ROOT, 'tv.html'), 'tv.html');
copy(path.join(PROJECT, 'server'), 'server', src => !/(config\.json|Caddyfile|\.DS_Store)$/.test(src));
copy(path.join(PROJECT, 'tv-app'), 'tv-app', src => !/\.DS_Store$/.test(src));
run('ditto', [path.join(ROOT, 'vendor'), path.join(RES, 'vendor')]);

// 4. Signature locale (les binaires déjà signés dans vendor/ gardent leur propre signature)
run('codesign', ['--force', '--sign', '-', APP]);

// 5. Image disque : glisser l'application dans Applications
const stage = path.join(DIST, 'dmg');
fs.mkdirSync(stage);
run('ditto', [APP, path.join(stage, 'VideoBox.app')]);
fs.symlinkSync('/Applications', path.join(stage, 'Applications'));
run('hdiutil', ['create', '-quiet', '-volname', 'VidéoBox', '-srcfolder', stage, '-ov', '-format', 'UDZO', path.join(DIST, 'VidéoBox.dmg')]);
fs.rmSync(stage, { recursive: true, force: true });

const size = dir => execFileSync('du', ['-sh', dir], { encoding: 'utf8' }).split('\t')[0];
console.log('\nApplication : ' + APP + ' (' + size(APP) + ')\nImage disque : ' + path.join(DIST, 'VidéoBox.dmg') + ' (' + size(path.join(DIST, 'VidéoBox.dmg')) + ')');
