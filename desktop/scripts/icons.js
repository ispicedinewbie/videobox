'use strict';
// Icônes de l'application Mac, dessinées par Google Chrome sans fenêtre :
// - build/icon.icns (Dock, Finder) depuis tools/icon.svg ;
// - build/trayTemplate.png et @2x (barre des menus) : silhouette noire que macOS colore selon le thème.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BUILD = path.join(__dirname, '..', 'build');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'videobox-icons-'));

// Boîte vue de trois quarts, bouton lecture évidé dans la face avant.
const TRAY_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18">' +
  '<path d="M2 6.2 L5.2 3 L16 3 L12.8 6.2 Z" fill="#000" opacity=".55"/>' +
  '<path d="M12.8 6.2 L16 3 L16 12.6 L12.8 15.8 Z" fill="#000" opacity=".8"/>' +
  '<path fill="#000" fill-rule="evenodd" d="M2 6.2 H12.8 V15.8 H2 Z M5.6 8.3 V13.7 L9.9 11 Z"/></svg>';

function render(svg, size, out) {
  const page = path.join(tmp, 'icon.html');
  fs.writeFileSync(page, '<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:' +
    size + 'px;height:' + size + 'px}</style>' + svg);
  execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--default-background-color=00000000', '--window-size=' + size + ',' + size, '--screenshot=' + out, 'file://' + page],
  { stdio: 'ignore' });
}

fs.mkdirSync(BUILD, { recursive: true });
render(TRAY_SVG, 18, path.join(BUILD, 'trayTemplate.png'));
render(TRAY_SVG, 36, path.join(BUILD, 'trayTemplate@2x.png'));

// L'icône d'application macOS a une marge (824 px de dessin sur 1024) : on l'ajoute autour de tools/icon.svg.
const appSvg = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'icon.svg'), 'utf8')
  .replace('viewBox="0 0 130 130"', 'viewBox="-16 -16 162 162"');
const iconset = path.join(tmp, 'icon.iconset');
fs.mkdirSync(iconset);
[16, 32, 128, 256, 512].forEach(s => {
  render(appSvg, s, path.join(iconset, 'icon_' + s + 'x' + s + '.png'));
  render(appSvg, s * 2, path.join(iconset, 'icon_' + s + 'x' + s + '@2x.png'));
});
execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(BUILD, 'icon.icns')]);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('icônes créées dans desktop/build/');
