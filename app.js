/* TubeCTRL — cliente alternativo de YouTube para iPad antiguo (Safari 12).
   Solo JS hasta ES2017: sin ?. ni ??, sin Promise.allSettled. */
(function () {
  'use strict';
  var APP_VERSION = '0.3.2';
  var API = 'https://www.googleapis.com/youtube/v3/';
  var $ = function (id) { return document.getElementById(id); };

  // ---------- almacenamiento local ----------
  function load(k, d) { try { var v = localStorage.getItem('tc:' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem('tc:' + k, JSON.stringify(v)); } catch (e) {} }
  var S = {
    key: load('key', ''),
    subs: load('subs', []),      // {id,title,thumb}
    hist: load('hist', []),      // video
    favs: load('favs', []),      // video
    feed: load('feed', { t: 0, items: [] }),
    meta: load('meta', { subs: {}, favs: {}, histClear: 0 }),   // marcas de tiempo para fusionar entre dispositivos
    sync: load('sync', { key: '', rev: 0, at: 0 })
  };
  if (!S.meta.subs) S.meta = { subs: {}, favs: {}, histClear: 0 };

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function toast(msg) { var t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(function () { t.hidden = true; }, 2600); }

  // ---------- API de YouTube ----------
  async function api(path, params) {
    if (!S.key) throw new Error('Falta la clave de API. Ve a Ajustes.');
    var qs = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    var r = await fetch(API + path + '?' + qs + '&key=' + encodeURIComponent(S.key));
    var j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || ('Error ' + r.status));
    return j;
  }
  function thumbOf(sn) { var t = sn.thumbnails || {}; return (t.medium || t.default || t.high || {}).url || ''; }
  function vid(id, sn) {
    return { id: id, title: sn.title, ch: sn.videoOwnerChannelTitle || sn.channelTitle || '', chId: sn.videoOwnerChannelId || sn.channelId || '', thumb: thumbOf(sn), date: sn.publishedAt || '' };
  }
  async function search(q) {
    var j = await api('search', { part: 'snippet', type: 'video,channel', maxResults: 25, q: q });
    return j.items.map(function (it) {
      if (it.id.videoId) return { kind: 'video', v: vid(it.id.videoId, it.snippet) };
      return { kind: 'channel', c: { id: it.id.channelId, title: it.snippet.title, thumb: thumbOf(it.snippet) } };
    });
  }
  async function channelVideos(chId, n) {
    var j = await api('playlistItems', { part: 'snippet', playlistId: 'UU' + chId.slice(2), maxResults: n || 8 });
    return j.items.map(function (it) { return vid(it.snippet.resourceId.videoId, it.snippet); });
  }
  async function refreshFeed(force) {
    if (!force && Date.now() - S.feed.t < 30 * 60 * 1000 && S.feed.items.length) return;
    var all = [];
    for (var i = 0; i < S.subs.length; i++) {
      try { all = all.concat(await channelVideos(S.subs[i].id, 8)); } catch (e) { if (i === 0) throw e; }
    }
    all.sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    S.feed = { t: Date.now(), items: all.slice(0, 60) };
    save('feed', S.feed);
  }

  // ---------- vistas ----------
  var tab = 'home', lastResults = [], queue = [];
  function setTab(t) {
    tab = t;
    var bs = document.querySelectorAll('.tabs button');
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute('data-tab') === t ? 'on' : '';
    render();
  }
  function cards(list) {
    return '<div class="grid">' + list.map(function (v, i) {
      return '<div class="vcard" data-i="' + i + '"><div class="thumb"><img loading="lazy" src="' + esc(v.thumb) + '" alt=""></div>' +
        '<div class="vt">' + esc(v.title) + '</div><div class="vm">' + esc(v.ch) + (v.date ? ' · ' + esc(v.date.slice(0, 10)) : '') + '</div></div>';
    }).join('') + '</div>';
  }
  function bindCards(list) {
    var els = document.querySelectorAll('#view .vcard');
    for (let i = 0; i < els.length; i++) els[i].onclick = function () { queue = list; play(list[i]); };
  }
  function isSub(id) { return S.subs.some(function (s) { return s.id === id; }); }
  function toggleSub(c) {
    var adding = !isSub(c.id);
    if (!adding) S.subs = S.subs.filter(function (s) { return s.id !== c.id; });
    else S.subs.push({ id: c.id, title: c.title, thumb: c.thumb || '' });
    S.meta.subs[c.id] = { t: Date.now(), del: !adding };
    save('subs', S.subs); save('meta', S.meta); S.feed = { t: 0, items: [] }; save('feed', S.feed);
    schedSync();
  }
  function loading(msg) { $('view').innerHTML = '<div class="empty">' + esc(msg) + '</div>'; }
  function fail(e) { $('view').innerHTML = '<div class="empty">⚠️ ' + esc(e.message) + '</div>'; }

  async function render() {
    var v = $('view');
    if (tab === 'home') {
      if (!S.subs.length) { v.innerHTML = '<h1>Inicio</h1><div class="empty">Aún no sigues ningún canal.<br>Busca uno y toca «Suscribirme».</div>'; return; }
      v.innerHTML = '<h1>Novedades</h1><div class="seg"><button id="rf" class="pill">↻ Actualizar</button></div><div id="feedBox"></div>';
      $('rf').onclick = function () { feedInto(true); };
      feedInto(false);
    } else if (tab === 'search') {
      if (!lastResults.length) { v.innerHTML = '<h1>Buscar</h1><div class="empty">Escribe arriba lo que quieras ver.</div>'; return; }
      showResults();
    } else if (tab === 'subs') {
      v.innerHTML = '<h1>Canales</h1>' + (S.subs.length ? S.subs.map(function (c, i) {
        return '<div class="row" data-i="' + i + '"><img src="' + esc(c.thumb) + '" alt=""><div class="grow"><b>' + esc(c.title) + '</b></div><button class="pill" data-open="' + i + '">Ver</button><button class="pill" data-del="' + i + '">Quitar</button></div>';
      }).join('') : '<div class="empty">Sin canales todavía.</div>');
      var o = v.querySelectorAll('[data-open]'), d = v.querySelectorAll('[data-del]');
      for (let i = 0; i < o.length; i++) o[i].onclick = function () { openChannel(S.subs[i]); };
      for (let i = 0; i < d.length; i++) d[i].onclick = function () { toggleSub(S.subs[i]); render(); };
    } else if (tab === 'lib') {
      var which = render.lib || 'favs', list = S[which];
      v.innerHTML = '<h1>Biblioteca</h1><div class="seg"><button class="pill ' + (which === 'favs' ? 'on' : '') + '" id="lf">★ Favoritos</button><button class="pill ' + (which === 'hist' ? 'on' : '') + '" id="lh">Historial</button>' +
        (which === 'hist' && list.length ? '<button class="pill" id="lc">Borrar historial</button>' : '') + '</div>' +
        (list.length ? cards(list) : '<div class="empty">Nada por aquí todavía.</div>');
      $('lf').onclick = function () { render.lib = 'favs'; render(); };
      $('lh').onclick = function () { render.lib = 'hist'; render(); };
      if ($('lc')) $('lc').onclick = function () { S.hist = []; S.meta.histClear = Date.now(); save('hist', S.hist); save('meta', S.meta); schedSync(); render(); };
      bindCards(list);
    } else if (tab === 'set') {
      v.innerHTML = '<h1>Ajustes</h1><div class="box"><b>Clave de API de YouTube</b><label class="f">Clave (se guarda solo en este iPad)</label>' +
        '<input id="k" class="t" type="text" autocapitalize="off" autocorrect="off" spellcheck="false" value="' + esc(S.key) + '">' +
        '<div style="margin-top:12px"><button id="ks" class="pill red" style="margin-left:0">Guardar</button></div>' +
        '<ol><li>Entra en console.cloud.google.com y crea un proyecto.</li><li>Activa «YouTube Data API v3».</li><li>Credenciales → Crear credencial → Clave de API.</li></ol>' +
        '<p class="note">Es gratis: unas 100 búsquedas al día; las novedades de tus canales gastan casi nada.</p></div>' +
        syncBox() +
        '<div class="box"><b>Datos</b><p class="note">Canales: ' + S.subs.length + ' · Favoritos: ' + S.favs.length + ' · Historial: ' + S.hist.length + '</p>' +
        '<button id="exp" class="pill" style="margin-left:0">Copiar copia de seguridad</button></div>' +
        '<p class="note">TubeCTRL ' + APP_VERSION + ' · Reproduce con el reproductor oficial de YouTube; el modo «Solo audio» deja el vídeo pequeño y la carátula grande, pero el sonido se corta si bloqueas el iPad o sales de la app.</p>';
      $('ks').onclick = function () { S.key = $('k').value.trim(); save('key', S.key); toast('Clave guardada'); };
      bindSync();
      $('exp').onclick = function () {
        var txt = JSON.stringify({ subs: S.subs, favs: S.favs });
        if (navigator.clipboard) navigator.clipboard.writeText(txt).then(function () { toast('Copiado'); }, function () { window.prompt('Copia esto:', txt); });
        else window.prompt('Copia esto:', txt);
      };
    }
  }
  async function feedInto(force) {
    var box = $('feedBox'); if (!box) return;
    box.innerHTML = '<div class="empty">Cargando…</div>';
    try {
      await refreshFeed(force);
      if (tab !== 'home' || !$('feedBox')) return;
      $('feedBox').innerHTML = S.feed.items.length ? cards(S.feed.items) : '<div class="empty">Sin novedades.</div>';
      bindCards(S.feed.items);
    } catch (e) { if ($('feedBox')) $('feedBox').innerHTML = '<div class="empty">⚠️ ' + esc(e.message) + '</div>'; }
  }
  function showResults() {
    var v = $('view'), vids = lastResults.filter(function (r) { return r.kind === 'video'; }).map(function (r) { return r.v; });
    var html = '<h1>Resultados</h1>';
    var chans = lastResults.filter(function (r) { return r.kind === 'channel'; });
    chans.forEach(function (r, i) {
      html += '<div class="row"><img src="' + esc(r.c.thumb) + '" alt=""><div class="grow"><b>' + esc(r.c.title) + '</b></div><button class="pill" data-ch="' + i + '">Ver</button><button class="pill ' + (isSub(r.c.id) ? 'on' : '') + '" data-sub="' + i + '">' + (isSub(r.c.id) ? 'Suscrito' : 'Suscribirme') + '</button></div>';
    });
    html += cards(vids);
    v.innerHTML = html;
    var a = v.querySelectorAll('[data-ch]'), b = v.querySelectorAll('[data-sub]');
    for (let i = 0; i < a.length; i++) a[i].onclick = function () { openChannel(chans[i].c); };
    for (let i = 0; i < b.length; i++) b[i].onclick = function () { toggleSub(chans[i].c); showResults(); };
    bindCards(vids);
  }
  async function openChannel(c) {
    tab = 'search';
    var bs = document.querySelectorAll('.tabs button');
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute('data-tab') === 'search' ? 'on' : '';
    loading('Cargando ' + c.title + '…');
    try {
      var list = await channelVideos(c.id, 24);
      lastResults = [{ kind: 'channel', c: c }].concat(list.map(function (x) { return { kind: 'video', v: x }; }));
      showResults();
    } catch (e) { fail(e); }
  }

  // ---------- reproductor ----------
  var yt = null, ytReady = false, ytWaiting = null, current = null, audioMode = false;
  function loadYT() {
    if (window.YT && window.YT.Player) { ytReady = true; return; }
    if (document.getElementById('ytapi')) return;
    var s = document.createElement('script'); s.id = 'ytapi'; s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s);
    window.onYouTubeIframeAPIReady = function () { ytReady = true; if (ytWaiting) { var w = ytWaiting; ytWaiting = null; w(); } };
  }
  function fav(v) { return S.favs.some(function (f) { return f.id === v.id; }); }
  function paintPlayer() {
    $('pTitle').textContent = current.title;
    $('pChannel').textContent = current.ch;
    $('pFav').textContent = fav(current) ? '★ Favorito' : '☆ Favorito';
    $('pFav').className = 'pill' + (fav(current) ? ' on' : '');
    $('pSub').style.display = current.chId ? '' : 'none';
    $('pSub').textContent = isSub(current.chId) ? '✓ Suscrito' : '+ Suscribirme';
    $('pCover').style.backgroundImage = 'url(' + current.thumb + ')';
    $('pWrap').className = 'pwrap' + (audioMode ? ' audio' : '');
    $('pAudio').className = 'pill' + (audioMode ? ' on' : '');
  }
  function play(v) {
    current = v;
    var hv = Object.assign({}, v, { t: Date.now() });
    S.hist = [hv].concat(S.hist.filter(function (h) { return h.id !== v.id; })).slice(0, 60); save('hist', S.hist); schedSync();
    $('player').hidden = false; document.body.style.overflow = 'hidden';
    $('pNote').textContent = '';
    paintPlayer();
    loadYT();
    var start = function () {
      if (yt) { yt.loadVideoById(v.id); return; }
      yt = new window.YT.Player('yt', {
        videoId: v.id, host: 'https://www.youtube-nocookie.com',
        playerVars: { playsinline: 1, rel: 0, modestbranding: 1, autoplay: 1 },
        events: {
          onStateChange: function (e) { if (e.data === 0) next(); },
          onError: function () { $('pNote').textContent = 'Este vídeo no se puede reproducir aquí (el autor bloquea la inserción). Prueba con el siguiente.'; }
        }
      });
    };
    if (ytReady) start(); else { ytWaiting = start; $('pNote').textContent = 'Cargando reproductor…'; }
  }
  function next() {
    if (!current) return;
    var i = -1; for (var k = 0; k < queue.length; k++) if (queue[k].id === current.id) i = k;
    if (i >= 0 && i < queue.length - 1) play(queue[i + 1]); else toast('No hay más vídeos en la lista');
  }
  function closePlayer() {
    try { if (yt && yt.pauseVideo) yt.pauseVideo(); } catch (e) {}
    $('player').hidden = true; document.body.style.overflow = '';
    if (tab === 'lib') render();
  }
  $('pClose').onclick = closePlayer;
  $('pNext').onclick = next;
  $('pFav').onclick = function () {
    var adding = !fav(current);
    if (!adding) S.favs = S.favs.filter(function (f) { return f.id !== current.id; }); else S.favs.unshift(current);
    S.meta.favs[current.id] = { t: Date.now(), del: !adding };
    save('favs', S.favs); save('meta', S.meta); paintPlayer(); schedSync();
  };
  $('pSub').onclick = function () {
    toggleSub({ id: current.chId, title: current.ch, thumb: '' }); paintPlayer();
  };
  $('pAudio').onclick = function () { audioMode = !audioMode; paintPlayer(); };


  // ---------- sincronización (clave propia, cifrada en el dispositivo) ----------
  var syncing = false, syncAgain = false, syncTimer = 0, syncMsg = '';
  var ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function newKey() {
    var b = new Uint8Array(20); crypto.getRandomValues(b);
    var out = ''; for (var i = 0; i < 20; i++) { out += ALPHA[b[i] % 32]; if (i % 5 === 4 && i < 19) out += '-'; }
    return out;
  }
  function normKey(k) { return String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
  async function sha(t) { return crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)); }
  async function creds(key) {
    var k = normKey(key);
    return { user: hex(await sha('tube-user:' + k)), auth: hex(await sha('tube-auth:' + k)), enc: await sha('tube-enc:' + k) };
  }
  function b64(u8) { var s = ''; for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); }
  function unb64(t) { var s = atob(t), u = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
  async function encrypt(raw, text) {
    var k = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    var iv = new Uint8Array(12); crypto.getRandomValues(iv);
    var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, k, new TextEncoder().encode(text)));
    var out = new Uint8Array(12 + ct.length); out.set(iv, 0); out.set(ct, 12); return b64(out);
  }
  async function decrypt(raw, blob) {
    var u = unb64(blob), k = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    var pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12) }, k, u.slice(12));
    return new TextDecoder().decode(pt);
  }
  async function post(body) {
    var r = await fetch('/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    var j = {}; try { j = await r.json(); } catch (e) {}
    return { status: r.status, json: j };
  }
  function syncError(r) {
    if (r.status === 401) return 'La clave no es válida.';
    if (r.status === 429) return 'Demasiados intentos; espera un rato.';
    if (r.status === 503) return 'El servidor aún no tiene base de datos conectada.';
    return 'Error de sincronización (' + r.status + ').';
  }

  // Fusión: por canal/vídeo gana la marca de tiempo más reciente (también al quitar); el historial es la unión.
  function mergeKind(la, ra, lm, rm) {
    var ids = {}, items = {}, meta = {}, out = [];
    [la, ra].forEach(function (arr) { (arr || []).forEach(function (x) { if (!items[x.id]) items[x.id] = x; ids[x.id] = 1; }); });
    Object.keys(lm || {}).forEach(function (k) { ids[k] = 1; }); Object.keys(rm || {}).forEach(function (k) { ids[k] = 1; });
    Object.keys(ids).sort().forEach(function (id) {
      var a = (lm || {})[id], b = (rm || {})[id];
      var w = (b && (!a || b.t >= a.t)) ? b : a;
      if (w) meta[id] = { t: w.t, del: !!w.del };
      if (!(w && w.del) && items[id]) out.push(items[id]);
    });
    return { items: out, meta: meta };
  }
  function mergeAll(L, R) {
    R = R || { subs: [], favs: [], hist: [], meta: { subs: {}, favs: {}, histClear: 0 } };
    var rmeta = R.meta || { subs: {}, favs: {} };
    var s = mergeKind(L.subs, R.subs, L.meta.subs, rmeta.subs);
    var f = mergeKind(L.favs, R.favs, L.meta.favs, rmeta.favs);
    var clear = Math.max(L.meta.histClear || 0, rmeta.histClear || 0), h = {};
    (L.hist || []).concat(R.hist || []).forEach(function (x) { if (((x.t || 0) > clear || clear === 0) && (!h[x.id] || (x.t || 0) > (h[x.id].t || 0))) h[x.id] = x; });
    var hist = Object.keys(h).map(function (k) { return h[k]; }).sort(function (a, b) { return (b.t || 0) - (a.t || 0) || (a.id < b.id ? -1 : 1); }).slice(0, 60);
    s.items.sort(function (a, b) { return a.id < b.id ? -1 : 1; });
    f.items.sort(function (a, b) { return ((f.meta[b.id] || {}).t || 0) - ((f.meta[a.id] || {}).t || 0) || (a.id < b.id ? -1 : 1); });
    return { v: 1, subs: s.items, favs: f.items, hist: hist, meta: { subs: s.meta, favs: f.meta, histClear: clear } };
  }
  function localPayload() { return { v: 1, subs: S.subs, favs: S.favs, hist: S.hist, meta: S.meta }; }
  function canon(p) { return JSON.stringify(p); }

  function schedSync() { if (!S.sync.key) return; clearTimeout(syncTimer); syncTimer = setTimeout(function () { syncNow(false); }, 2500); }
  async function syncNow(manual) {
    if (!S.sync.key) return;
    if (syncing) { syncAgain = true; return; }
    syncing = true; setSyncMsg('Sincronizando…');
    try {
      var c = await creds(S.sync.key), done = false;
      for (var attempt = 0; attempt < 3 && !done; attempt++) {
        var r = await post({ action: 'pull', user: c.user, auth: c.auth });
        if (r.status !== 200) throw new Error(syncError(r));
        var remote = r.json.blob ? JSON.parse(await decrypt(c.enc, r.json.blob)) : null;
        var merged = mergeAll(localPayload(), remote);
        var before = canon(localPayload()), idsBefore = S.subs.map(function (x) { return x.id; }).sort().join();
        S.subs = merged.subs; S.favs = merged.favs; S.hist = merged.hist; S.meta = merged.meta;
        if (canon(localPayload()) !== before) {
          save('subs', S.subs); save('favs', S.favs); save('hist', S.hist); save('meta', S.meta);
          if (S.subs.map(function (x) { return x.id; }).sort().join() !== idsBefore) { S.feed = { t: 0, items: [] }; save('feed', S.feed); }
        }
        if (remote && canon(merged) === canon(remote)) { S.sync.rev = r.json.rev; done = true; break; }
        var p = await post({ action: 'push', user: c.user, auth: c.auth, blob: await encrypt(c.enc, canon(merged)), baseRev: r.json.rev });
        if (p.status === 409) continue;
        if (p.status !== 200) throw new Error(syncError(p));
        S.sync.rev = p.json.rev; done = true;
      }
      if (!done) throw new Error('Otro dispositivo estaba guardando a la vez; reintenta.');
      S.sync.at = Date.now(); save('sync', S.sync);
      setSyncMsg('Sincronizado ✓');
      if (tab === 'subs' || tab === 'lib') render();
      if (manual) toast('Sincronizado');
    } catch (e) { setSyncMsg('⚠️ ' + e.message); }
    syncing = false;
    if (syncAgain) { syncAgain = false; schedSync(); }
  }
  function setSyncMsg(m) { syncMsg = m; var el = $('syncSt'); if (el) el.textContent = m; }
  function syncBox() {
    var h = '<div class="box"><b>Sincronización</b>';
    if (!window.crypto || !crypto.subtle) return h + '<p class="note">Este navegador no permite el cifrado necesario.</p></div>';
    if (S.sync.key) {
      h += '<p class="note">Canales, favoritos e historial iguales en todos tus dispositivos, cifrados antes de salir de aquí. Escribe esta clave en el otro dispositivo:</p>' +
        '<div class="keybox">' + esc(S.sync.key) + '</div>' +
        '<p class="note" id="syncSt">' + esc(syncMsg || (S.sync.at ? 'Última vez: ' + new Date(S.sync.at).toLocaleString() : '')) + '</p>' +
        '<button id="syNow" class="pill red" style="margin-left:0">Sincronizar ahora</button><button id="syOff" class="pill">Desconectar</button>' +
        '<p class="note">Guarda la clave: si la pierdes no se pueden recuperar los datos de la nube.</p>';
    } else {
      h += '<p class="note">Usa los mismos canales, favoritos e historial en el iPhone y en el iPad. Sin cuentas: una clave que tú guardas.</p>' +
        '<button id="syNew" class="pill red" style="margin-left:0">Crear clave nueva</button>' +
        '<label class="f">O escribe la clave de otro dispositivo</label><input id="syKey" class="t" type="text" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXXX-XXXXX-XXXXX-XXXXX">' +
        '<div style="margin-top:12px"><button id="syCon" class="pill" style="margin-left:0">Conectar</button></div>' +
        '<p class="note" id="syncSt">' + esc(syncMsg) + '</p>';
    }
    return h + '</div>';
  }
  function bindSync() {
    if ($('syNow')) $('syNow').onclick = function () { syncNow(true); };
    if ($('syOff')) $('syOff').onclick = function () { if (confirm('¿Desconectar este dispositivo? Tus datos locales se quedan.')) { S.sync = { key: '', rev: 0, at: 0 }; save('sync', S.sync); syncMsg = ''; render(); } };
    if ($('syNew')) $('syNew').onclick = async function () {
      try {
        setSyncMsg('Creando…');
        var key = newKey(), c = await creds(key), r = await post({ action: 'register', user: c.user, auth: c.auth });
        if (r.status !== 200) return setSyncMsg('⚠️ ' + (r.status === 409 ? 'Clave repetida, vuelve a intentarlo.' : syncError(r)));
        S.sync = { key: key, rev: 0, at: 0 }; save('sync', S.sync); render(); syncNow(true);
      } catch (e) { setSyncMsg('⚠️ ' + e.message); }
    };
    if ($('syCon')) $('syCon').onclick = async function () {
      var k = normKey($('syKey').value);
      if (k.length !== 20) return setSyncMsg('⚠️ La clave tiene 20 letras y números.');
      var key = k.replace(/(.{5})(?=.)/g, '$1-');
      try {
        setSyncMsg('Comprobando…');
        var c = await creds(key), r = await post({ action: 'pull', user: c.user, auth: c.auth });
        if (r.status !== 200) return setSyncMsg('⚠️ ' + syncError(r));   // clave incorrecta: no se guarda
      } catch (e) { return setSyncMsg('⚠️ ' + e.message); }
      S.sync = { key: key, rev: 0, at: 0 }; save('sync', S.sync); render(); syncNow(true);
    };
  }

  // ---------- arranque ----------
  $('searchForm').onsubmit = async function (e) {
    e.preventDefault();
    var q = $('q').value.trim(); if (!q) return;
    $('q').blur(); tab = 'search';
    var bs = document.querySelectorAll('.tabs button');
    for (var i = 0; i < bs.length; i++) bs[i].className = bs[i].getAttribute('data-tab') === 'search' ? 'on' : '';
    loading('Buscando…');
    try { lastResults = await search(q); showResults(); } catch (err) { fail(err); }
  };
  var tb = document.querySelectorAll('.tabs button');
  for (var i = 0; i < tb.length; i++) (function (b) { b.onclick = function () { setTab(b.getAttribute('data-tab')); }; })(tb[i]);
  if (!S.key) tab = 'set';
  setTab(tab);
  if (S.sync.key) { syncNow(false); document.addEventListener('visibilitychange', function () { if (!document.hidden) syncNow(false); }); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});
})();
