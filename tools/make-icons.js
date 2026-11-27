'use strict';
// Génère les icônes PNG de l'application (icon.png 80 px, largeIcon.png 130 px) à partir de tools/icon.svg,
// en les faisant dessiner par Google Chrome sans fenêtre (fond transparent).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const svg = fs.readFileSync(path.join(__dirname, 'icon.svg'), 'utf8');
const out = path.join(__dirname, '..', 'tv-app');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'icons-'));

[['icon.png', 80], ['largeIcon.png', 130]].forEach(([name, size]) => {
  const page = path.join(tmp, name + '.html');
  fs.writeFileSync(page, '<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:' +
    size + 'px;height:' + size + 'px}</style>' + svg);
  execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--default-background-color=00000000', '--window-size=' + size + ',' + size,
    '--screenshot=' + path.join(out, name), 'file://' + page], { stdio: 'ignore' });
  console.log(name, size + ' px');
});
fs.rmSync(tmp, { recursive: true, force: true });
