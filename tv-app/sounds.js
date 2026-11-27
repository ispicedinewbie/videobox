// Petits sons de l'interface, synthétisés (Web Audio) : aucun fichier à charger.
// Timbres doux et courts : « plic » de déplacement, deux notes montantes pour valider,
// descendantes pour revenir, carillon à l'ouverture.
// Pour la TV (processeur lent, sortie son qui se met en veille) : les sons sont calculés une fois pour toutes
// au démarrage, et un silence joue en continu pour garder la sortie son éveillée. Chaque touche ne fait
// alors que lancer un son déjà prêt.
(function () {
  var Ctx = window.AudioContext || window.webkitAudioContext;
  var ctx = null;
  var master = null;
  var buffers = null;
  var keepAlive = null;
  var enabled = true;
  var lastMove = 0;

  // Notes : [fréquence, départ (s), durée (s), volume, partiel de cloche (rapport 2,76, s'éteint plus vite)].
  var RECIPES = {
    moveH: [[1397, 0, 0.07, 0.10, 0.25]],
    moveV: [[1175, 0, 0.07, 0.10, 0.25]],
    bump: [[180, 0, 0.08, 0.14, 0]],
    select: [[1047, 0, 0.12, 0.13, 0.3], [1568, 0.06, 0.18, 0.13, 0.3]],
    back: [[1319, 0, 0.10, 0.11, 0.25], [880, 0.055, 0.16, 0.11, 0.25]],
    open: [[587, 0, 0.9, 0.09, 0.35], [740, 0.07, 0.82, 0.09, 0.35], [880, 0.14, 0.74, 0.09, 0.35],
      [1109, 0.21, 0.66, 0.09, 0.35], [1319, 0.28, 0.58, 0.09, 0.35], [1760, 0.38, 1.0, 0.05, 0.5]]
  };

  function render(notes) {
    var rate = ctx.sampleRate;
    var end = 0;
    notes.forEach(function (n) { end = Math.max(end, n[1] + n[2]); });
    var buffer = ctx.createBuffer(1, Math.ceil((end + 0.02) * rate), rate);
    var data = buffer.getChannelData(0);
    notes.forEach(function (n) {
      addTone(data, rate, n[0], n[1], n[2], n[3]);
      if (n[4]) addTone(data, rate, n[0] * 2.76, n[1], n[2] * 0.35, n[3] * n[4]);
    });
    return buffer;
  }

  // Sinusoïde : attaque de 6 ms, puis extinction exponentielle jusqu'au silence à la fin de la durée.
  function addTone(data, rate, freq, start, length, volume) {
    var from = Math.floor(start * rate);
    var count = Math.floor(length * rate);
    var attack = Math.floor(0.006 * rate);
    var decay = Math.log(10000) / count;
    for (var i = 0; i < count && from + i < data.length; i++) {
      var env = i < attack ? i / attack : Math.exp(-decay * (i - attack));
      data[from + i] += volume * env * Math.sin(2 * Math.PI * freq * i / rate);
    }
  }

  function init() {
    if (ctx || !Ctx) return ctx;
    try {
      ctx = new Ctx();
      master = ctx.createGain();
      master.gain.value = 0.5;
      master.connect(ctx.destination);
      buffers = {};
      Object.keys(RECIPES).forEach(function (name) { buffers[name] = render(RECIPES[name]); });
      // Silence en boucle : la sortie son reste ouverte, le premier « plic » n'attend pas son réveil.
      keepAlive = ctx.createBufferSource();
      keepAlive.buffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      keepAlive.loop = true;
      keepAlive.connect(master);
      keepAlive.start(0);
    } catch (e) {
      ctx = null;
    }
    return ctx;
  }

  // Navigateur d'ordinateur : le son n'est permis qu'après une action de l'utilisateur.
  function wake() {
    if (init() && ctx.state === 'suspended' && ctx.resume) ctx.resume();
  }

  function play(name, vertical) {
    if (!enabled || !init()) return;
    if (ctx.state === 'suspended') return;
    if (name === 'move' || name === 'bump') {
      // Touche maintenue enfoncée : pas plus d'un « plic » toutes les 45 ms.
      var now = Date.now();
      if (now - lastMove < 45) return;
      lastMove = now;
      if (name === 'move') name = vertical ? 'moveV' : 'moveH';
    }
    if (!buffers[name]) return;
    try {
      var src = ctx.createBufferSource();
      src.buffer = buffers[name];
      src.connect(master);
      src.start(0);
    } catch (e) { /* son indisponible : l'interface continue sans */ }
  }

  window.Sounds = {
    play: play,
    wake: wake,
    supported: !!Ctx,
    setEnabled: function (on) { enabled = !!on; },
    isEnabled: function () { return enabled; }
  };
})();
