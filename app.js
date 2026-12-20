/* TubeCTRL — cliente alternativo de YouTube para iPad antiguo (Safari 12).
   Solo JS hasta ES2017: sin ?. ni ??, sin Promise.allSettled. */
(function () {
  'use strict';
  var APP_VERSION = '0.2.0';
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
    feed: load('feed', { t: 0, items: [] })
  };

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
    if (isSub(c.id)) S.subs = S.subs.filter(function (s) { return s.id !== c.id; });
    else S.subs.push({ id: c.id, title: c.title, thumb: c.thumb || '' });
    save('subs', S.subs); S.feed = { t: 0, items: [] }; save('feed', S.feed);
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
      if ($('lc')) $('lc').onclick = function () { S.hist = []; save('hist', S.hist); render(); };
      bindCards(list);
    } else if (tab === 'set') {
      v.innerHTML = '<h1>Ajustes</h1><div class="box"><b>Clave de API de YouTube</b><label class="f">Clave (se guarda solo en este iPad)</label>' +
        '<input id="k" class="t" type="text" autocapitalize="off" autocorrect="off" spellcheck="false" value="' + esc(S.key) + '">' +
        '<div style="margin-top:12px"><button id="ks" class="pill red" style="margin-left:0">Guardar</button></div>' +
        '<ol><li>Entra en console.cloud.google.com y crea un proyecto.</li><li>Activa «YouTube Data API v3».</li><li>Credenciales → Crear credencial → Clave de API.</li></ol>' +
        '<p class="note">Es gratis: unas 100 búsquedas al día; las novedades de tus canales gastan casi nada.</p></div>' +
        '<div class="box"><b>Datos</b><p class="note">Canales: ' + S.subs.length + ' · Favoritos: ' + S.favs.length + ' · Historial: ' + S.hist.length + '</p>' +
        '<button id="exp" class="pill" style="margin-left:0">Copiar copia de seguridad</button></div>' +
        '<p class="note">TubeCTRL ' + APP_VERSION + ' · Reproduce con el reproductor oficial de YouTube; el modo «Solo audio» deja el vídeo pequeño y la carátula grande, pero el sonido se corta si bloqueas el iPad o sales de la app.</p>';
      $('ks').onclick = function () { S.key = $('k').value.trim(); save('key', S.key); toast('Clave guardada'); };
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
    S.hist = [v].concat(S.hist.filter(function (h) { return h.id !== v.id; })).slice(0, 60); save('hist', S.hist);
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
    if (fav(current)) S.favs = S.favs.filter(function (f) { return f.id !== current.id; }); else S.favs.unshift(current);
    save('favs', S.favs); paintPlayer();
  };
  $('pSub').onclick = function () {
    toggleSub({ id: current.chId, title: current.ch, thumb: '' }); paintPlayer();
  };
  $('pAudio').onclick = function () { audioMode = !audioMode; paintPlayer(); };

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
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});
})();
