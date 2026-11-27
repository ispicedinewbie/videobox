'use strict';
// Calculs de l'analyse des génériques (empreintes du son, comparaisons), dans un fil à part :
// le serveur continue de répondre à la TV pendant qu'ils tournent.
const { parentPort } = require('worker_threads');
const { fingerprint, longestCommon } = require('./segments');

parentPort.on('message', m => {
  try {
    if (m.op === 'fp') {
      const r = fingerprint(new Int16Array(m.buf));
      parentPort.postMessage({ id: m.id, result: r }, [r.hashes.buffer, r.loud.buffer]);
    } else {
      parentPort.postMessage({ id: m.id, result: longestCommon(m.a, m.b, m.min) });
    }
  } catch (e) {
    parentPort.postMessage({ id: m.id, error: e.message });
  }
});
