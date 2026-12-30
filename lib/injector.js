'use strict';

/**
 * Scripts executados dentro da página.
 *
 * Tudo aqui roda no contexto do site, então:
 *  - sintaxe conservadora (ES5), sem depender de bundler;
 *  - nada de propriedades novas e visíveis em `window` (antibots olham isso);
 *  - a comunicação com o Node é via binding do CDP, exposto como BINDING.
 */

const { midiasNoTexto } = require('./detect');

const BINDING = '_0x7f3a';

/** Regex de URL de mídia, compartilhado por todos os interceptadores. */
const IS_MEDIA_FN = `
  function _isVid(url) {
    if (!url || typeof url !== 'string') return false;
    if (url.indexOf('blob:') === 0 || url.indexOf('data:') === 0) return false;
    var u = url.toLowerCase();
    if (/(doubleclick|googlesyndication|google-analytics|googletagmanager|scorecardresearch|adnxs|criteo|taboola|outbrain|exoclick|juicyads|trafficjunky|popads|adsterra)\\./.test(u)) return false;
    return u.indexOf('.m3u8') !== -1 || u.indexOf('mpegurl') !== -1 || u.indexOf('.mpd') !== -1 ||
      /\\.(mp4|webm|m4v|mov|mkv|avi|flv|f4v|wmv|mpg|mpeg|ogv|3gp)(\\?|#|\\/|$)/i.test(u) ||
      /\\.(mp3|aac|m4a|ogg|oga|opus|wav|flac|weba)(\\?|#|\\/|$)/i.test(u) ||
      u.indexOf('/videoplayback') !== -1 || u.indexOf('googlevideo.com') !== -1 ||
      u.indexOf('/get_file/') !== -1 || /[?&]function_name=get_file/i.test(u) ||
      /\\/(stream|play|download|dl)\\.php/i.test(u) ||
      /\\/v\\d+\\/(video|media|stream|hls|dash)/i.test(u) ||
      (u.indexOf('hls') !== -1 && (u.indexOf('master') !== -1 || u.indexOf('index') !== -1 || u.indexOf('playlist') !== -1));
  }
`;

/**
 * Interceptadores instalados no document_start de toda navegação.
 */
function interceptorScript(options = {}) {
  const mse = options.mseCapture ? 'true' : 'false';
  const mseMax = Number(options.mseMaxBytes) || 1536 * 1024 * 1024;

  return `(function() {
  var _s = Symbol.for('_m');
  if (window[_s]) return;
  try { Object.defineProperty(window, _s, { value: true, enumerable: false, configurable: false }); } catch (e) { return; }

  // Numa aba recém-aberta a página pode rodar antes de o canal existir. O que
  // for visto nesse meio-tempo espera, em vez de se perder.
  var _espera = [];
  function _entregar() {
    try {
      if (typeof ${BINDING} !== 'function') return false;
      while (_espera.length) ${BINDING}(_espera.shift());
      return true;
    } catch (e) { return false; }
  }
  function _send(type, url, pageUrl, meta) {
    try {
      _espera.push(JSON.stringify([type, url, pageUrl || location.href, meta || null]));
      if (_entregar() || _espera.length > 1) return;
      var voltas = 0;
      var timer = setInterval(function () {
        if (_entregar() || ++voltas > 100) clearInterval(timer);
      }, 100);
    } catch (e) {}
  }

  ${IS_MEDIA_FN}

  // Não repete a mesma URL mil vezes (players pedem o mesmo arquivo em loop)
  var _seen = Object.create(null);
  function _once(url) {
    if (!url || _seen[url]) return false;
    _seen[url] = 1;
    return true;
  }
  function _report(type, url, meta) {
    if (_once(type + '|' + url)) _send(type, url, location.href, meta);
  }

  // Preserva toString nativo para não denunciar o patch
  function _patch(obj, method, wrapper) {
    try {
      if (!obj || !obj[method] || obj[method][_s]) return;
      var orig = obj[method];
      var patched = wrapper(orig);
      Object.defineProperty(patched, 'name', { value: method, configurable: true });
      Object.defineProperty(patched, 'length', { value: orig.length, configurable: true });
      Object.defineProperty(patched, _s, { value: true, enumerable: false });
      var nativeStr = 'function ' + method + '() { [native code] }';
      Object.defineProperty(patched, 'toString', { value: function () { return nativeStr; }, enumerable: false, configurable: true });
      obj[method] = patched;
    } catch (e) {}
  }

  // ---------------------------------------------------------
  // 1. Proxy no Blob — captura manifests HLS/DASH gerados em JS
  // ---------------------------------------------------------
  try {
    var OrigBlob = self.Blob;
    if (OrigBlob && !OrigBlob[_s]) {
      var proxied = new Proxy(OrigBlob, {
        construct: function (Target, args) {
          try {
            var blobType = (args[1] && args[1].type) ? String(args[1].type).toLowerCase() : '';
            var isManifest = blobType.indexOf('mpegurl') !== -1 || blobType.indexOf('dash+xml') !== -1 ||
              blobType.indexOf('x-mpegurl') !== -1;
            var content = '';
            var parts = args[0];
            if (parts && parts.length) {
              for (var i = 0; i < parts.length; i++) {
                var part = parts[i];
                if (typeof part === 'string') content += part;
                else if (part instanceof ArrayBuffer) content += new TextDecoder().decode(part);
                else if (part && part.buffer instanceof ArrayBuffer) content += new TextDecoder().decode(part);
              }
            }
            // Alguns players criam o manifest sem informar o mime — olha o conteúdo
            if (!isManifest && content && content.length < 5000000) {
              if (content.indexOf('#EXTM3U') === 0) { isManifest = true; blobType = 'application/vnd.apple.mpegurl'; }
              else if (content.indexOf('<MPD') !== -1) { isManifest = true; blobType = 'application/dash+xml'; }
            }
            if (isManifest && content) {
              _report(blobType, 'data:' + blobType + ';base64,' + btoa(unescape(encodeURIComponent(content))));
            }
          } catch (e) {}
          return new Target(...args);
        }
      });
      try { Object.defineProperty(proxied, 'name', { value: 'Blob' }); } catch (e) {}
      proxied.prototype = OrigBlob.prototype;
      try { Object.defineProperty(OrigBlob.prototype, 'constructor', { value: proxied }); } catch (e) {}
      self.Blob = proxied;
      Object.defineProperty(OrigBlob, _s, { value: true, enumerable: false });
    }
  } catch (e) {}

  // ---------------------------------------------------------
  // 2. <video>/<audio>.src
  // ---------------------------------------------------------
  try {
    var srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    if (srcDesc && srcDesc.set && !srcDesc.set[_s]) {
      var origSet = srcDesc.set, origGet = srcDesc.get;
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        set: function (value) {
          try {
            if (value && typeof value === 'string' && value.indexOf('blob:') !== 0 && value.indexOf('data:') !== 0) {
              _report('video-src', value);
            }
          } catch (e) {}
          return origSet.call(this, value);
        },
        get: function () { return origGet.call(this); },
        configurable: true
      });
      Object.defineProperty(origSet, _s, { value: true, enumerable: false });
    }
  } catch (e) {}

  // ---------------------------------------------------------
  // 3. <source> inserido em <video>/<audio>
  // ---------------------------------------------------------
  function _chk(child) {
    try {
      if (child && child.tagName === 'SOURCE' && child.src &&
          child.src.indexOf('blob:') !== 0 && child.src.indexOf('data:') !== 0 &&
          (this.tagName === 'VIDEO' || this.tagName === 'AUDIO')) {
        _report('source-element', child.src);
      }
    } catch (e) {}
  }
  _patch(Element.prototype, 'appendChild', function (o) { return function (c) { _chk.call(this, c); return o.call(this, c); }; });
  _patch(Element.prototype, 'insertBefore', function (o) { return function (c, r) { _chk.call(this, c); return o.call(this, c, r); }; });
  _patch(Element.prototype, 'append', function (o) { return function () { for (var i = 0; i < arguments.length; i++) _chk.call(this, arguments[i]); return o.apply(this, arguments); }; });

  _patch(Element.prototype, 'setAttribute', function (o) {
    return function (name, value) {
      try {
        if (name === 'src' && value && typeof value === 'string' &&
            value.indexOf('blob:') !== 0 && value.indexOf('data:') !== 0 &&
            (this.tagName === 'VIDEO' || this.tagName === 'AUDIO' || this.tagName === 'SOURCE')) {
          _report('video-src', value);
        }
      } catch (e) {}
      return o.call(this, name, value);
    };
  });

  // ---------------------------------------------------------
  // 4. fetch / XHR
  // ---------------------------------------------------------
  _patch(self, 'fetch', function (o) {
    return function (input, init) {
      try {
        var url = (typeof input === 'string') ? input : (input && input.url ? input.url : '');
        if (url && _isVid(url)) _report('video-src', new URL(url, location.href).href);
      } catch (e) {}
      return o.apply(this, arguments);
    };
  });

  _patch(XMLHttpRequest.prototype, 'open', function (o) {
    return function (method, url) {
      try {
        var s = (typeof url === 'string') ? url : String(url || '');
        if (s && _isVid(s)) _report('video-src', new URL(s, location.href).href);
      } catch (e) {}
      return o.apply(this, arguments);
    };
  });

  // ---------------------------------------------------------
  // 5. MediaSource — sinaliza players MSE e (opcional) grava os chunks
  // ---------------------------------------------------------
  try {
    if (self.MediaSource) {
      var CAPTURE = ${mse};
      var MAX = ${mseMax};

      // Uma trilha por SourceBuffer. Players mandam vídeo e áudio em buffers
      // separados: juntar tudo numa fila só intercala dois arquivos diferentes,
      // e o resultado sai mudo e cortado.
      if (CAPTURE && !self.__mseStore) {
        Object.defineProperty(self, '__mseStore', {
          value: { trilhas: [], bytes: 0, truncated: false },
          enumerable: false, configurable: true, writable: true
        });
      }
      var _fontes = new WeakMap();     // MediaSource -> número
      var _trilhas = new WeakMap();    // SourceBuffer -> trilha
      var _nFontes = 0;

      // Sem espaço: antes de parar de gravar, descarta o que é de um player antigo
      var _abrirEspaco = function (store, trilha) {
        for (var i = 0; i < store.trilhas.length && store.bytes >= MAX; i++) {
          var t = store.trilhas[i];
          if (t.fonte === trilha.fonte || !t.bytes) continue;
          store.bytes -= t.bytes;
          t.buffers = []; t.bytes = 0; t.marcas = [];
        }
      };

      _patch(MediaSource.prototype, 'addSourceBuffer', function (o) {
        return function (mime) {
          var sb = o.apply(this, arguments);
          try {
            var fonte = _fontes.get(this);
            if (!fonte) {
              fonte = ++_nFontes;
              _fontes.set(this, fonte);
              // Avisa a cada player novo: numa SPA o próximo vídeo não recarrega a página
              _send('mse-detected', 'mse:' + (mime || 'desconhecido'), location.href, { mime: mime || '' });
            }
            if (CAPTURE && self.__mseStore) {
              var nova = { fonte: fonte, mime: String(mime || ''), buffers: [], bytes: 0, ultimo: 0, marcas: [] };
              self.__mseStore.trilhas.push(nova);
              _trilhas.set(sb, nova);
            }
          } catch (e) {}
          if (CAPTURE) {
            try {
              _patch(Object.getPrototypeOf(sb), 'appendBuffer', function (orig) {
                return function (data) {
                  try {
                    var store = self.__mseStore;
                    var trilha = _trilhas.get(this);
                    if (store && trilha && data) {
                      if (store.bytes >= MAX) _abrirEspaco(store, trilha);
                      if (store.bytes < MAX) {
                        var view = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                        // O player pode deslocar no tempo o que manda (timestampOffset):
                        // sem guardar isso, trechos diferentes parecem o mesmo
                        var desl = this.timestampOffset || 0, m = trilha.marcas;
                        if (desl !== (m.length ? m[m.length - 1].desl : 0)) m.push({ pos: trilha.bytes, desl: desl });
                        trilha.buffers.push(new Uint8Array(view));
                        trilha.bytes += view.byteLength;
                        trilha.ultimo = Date.now();
                        store.bytes += view.byteLength;
                      } else {
                        store.truncated = true;
                      }
                    }
                  } catch (e) {}
                  return orig.apply(this, arguments);
                };
              });
            } catch (e) {}
          }
          return sb;
        };
      });
    }
  } catch (e) {}

  // ---------------------------------------------------------
  // 6. Mídia montada em JavaScript: blob: e WebAudio
  // ---------------------------------------------------------
  // Guarda o Blob, não só o endereço: o site costuma revogar a URL logo depois
  // de usá-la, e aí não haveria mais o que baixar.
  try {
    var _blobs = new Map();
    Object.defineProperty(self, '__blobStore', { value: _blobs, enumerable: false, configurable: true });

    var _farejar = function (b) {
      var s = ''; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
      if (s.slice(4, 8) === 'ftyp') return /^(avif|avis|heic|heix|mif1)/.test(s.slice(8, 12)) ? '' : (s.slice(8, 11) === 'M4A' ? 'audio/mp4' : 'video/mp4');
      if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
      if (s.slice(0, 4) === 'OggS') return 'audio/ogg';
      if (s.slice(0, 4) === 'fLaC') return 'audio/flac';
      if (s.slice(0, 4) === 'RIFF' && s.slice(8, 12) === 'WAVE') return 'audio/wav';
      if (s.slice(0, 4) === 'RIFF' && s.slice(8, 11) === 'AVI') return 'video/x-msvideo';
      if (s.slice(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2)) return 'audio/mpeg';
      if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/aac';
      return '';
    };
    var _registrarBlob = function (url, blob, dica) {
      if (!blob || blob.size < 15000 || (self.File && blob instanceof File)) return;   // File = arquivo do próprio usuário
      var avisar = function (mime) {
        if (!/^(video|audio)\\//.test(mime)) return;
        _blobs.set(url, blob);
        if (_blobs.size > 40) _blobs.delete(_blobs.keys().next().value);
        _send('blob-media', url, location.href, { mime: mime, size: blob.size });
      };
      var tipo = String(blob.type || dica || '').toLowerCase().split(';')[0];
      if (/^(video|audio)\\//.test(tipo)) { avisar(tipo); return; }
      if (tipo && !/octet-stream|binary/.test(tipo)) return;
      blob.slice(0, 16).arrayBuffer().then(function (a) { avisar(_farejar(new Uint8Array(a))); }).catch(function () {});
    };

    _patch(URL, 'createObjectURL', function (o) {
      return function (obj) {
        var url = o.apply(this, arguments);
        try { if (obj && typeof obj.slice === 'function' && typeof obj.size === 'number') _registrarBlob(url, obj); } catch (e) {}
        return url;
      };
    });

    var _nAudio = 0;
    if (self.BaseAudioContext) {
      _patch(BaseAudioContext.prototype, 'decodeAudioData', function (o) {
        return function (buf) {
          // A cópia vem antes: decodificar esvazia o buffer original
          try {
            if (buf && buf.byteLength >= 60000) _registrarBlob('blob:webaudio/' + location.host + '/' + (++_nAudio), new OrigBlob([buf.slice(0)]));
          } catch (e) {}
          return o.apply(this, arguments);
        };
      });
    }
  } catch (e) {}

  // ---------------------------------------------------------
  // 7. Ao vivo por WebRTC (e players em Worker): só existe enquanto toca
  // ---------------------------------------------------------
  try {
    var _aoVivo = new Map(), _nVivo = 0;
    Object.defineProperty(self, '__aoVivo', { value: _aoVivo, enumerable: false, configurable: true });
    var objDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
    if (objDesc && objDesc.set) {
      var _conhecidos = new WeakMap();
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        get: function () { return objDesc.get.call(this); },
        set: function (v) {
          objDesc.set.call(this, v);
          try {
            if (!v) return;
            var id = _conhecidos.get(this);
            if (!id) { id = ++_nVivo; _conhecidos.set(this, id); _aoVivo.set(id, { el: new WeakRef(this), rec: null, partes: [], fim: false }); }
            _send('ao-vivo', 'aovivo:' + id, location.href, { id: id });
          } catch (e) {}
        },
        configurable: true, enumerable: true
      });
    }
  } catch (e) {}
})();`;
}

/**
 * Nas páginas que saem pelo proxy, impede que o WebRTC entregue o IP de verdade: ele
 * fala por UDP, fora do proxy, e um site consegue ler o endereço sem pedir licença.
 * A conexão continua existindo para o código da página, só que sem nenhum caminho.
 * Vale também para os quadros internos, e não muda nada nos outros sites.
 */
function semIpRealScript(sites) {
  return `(function() {
  try {
    var sites = ${JSON.stringify(sites)}, a = location.ancestorOrigins;
    var topo = a && a.length ? new URL(a[a.length - 1]).hostname : location.hostname;
    if (!sites.some(function (s) { return topo === s || topo.slice(-s.length - 1) === '.' + s; })) return;
    var fechar = function (c) { return Object.assign({}, c || {}, { iceServers: [], iceTransportPolicy: 'relay' }); };
    var feitos = new Map();
    ['RTCPeerConnection', 'webkitRTCPeerConnection'].forEach(function (nome) {
      var N = self[nome];
      if (!N) return;
      if (!feitos.has(N)) {
        var P = new Proxy(N, { construct: function (alvo, args, novo) { return Reflect.construct(alvo, [fechar(args[0])].concat([].slice.call(args, 1)), novo); } });
        var trocar = N.prototype.setConfiguration;
        N.prototype.setConfiguration = function (c) { return trocar.call(this, fechar(c)); };
        N.prototype.constructor = P;
        feitos.set(N, P);
      }
      Object.defineProperty(self, nome, { value: feitos.get(N), writable: true, configurable: true, enumerable: false });
    });
  } catch (e) {}
})();`;
}

/**
 * Varredura retroativa: pega o que já estava carregado antes da injeção.
 * Roda a cada `load` e periodicamente.
 */
function retroScanScript() {
  return `(function() {
  function _send(type, url, meta) {
    try { ${BINDING}(JSON.stringify([type, url, location.href, meta || null])); } catch (e) {}
  }
  ${IS_MEDIA_FN}

  var out = [];
  function push(type, url, meta) {
    if (!url || typeof url !== 'string') return;
    if (url.indexOf('blob:') === 0 || url.indexOf('data:') === 0) return;
    try { url = new URL(url, location.href).href; } catch (e) { return; }
    if (url.indexOf('http') !== 0) return;
    out.push([type, url, meta || null]);
  }

  // --- <video>/<audio>/<source> presentes no DOM ---
  try {
    document.querySelectorAll('video, audio').forEach(function (el) {
      push('video-src', el.src || el.currentSrc);
      el.querySelectorAll('source').forEach(function (s) { push('source-element', s.src || s.getAttribute('src')); });
      el.querySelectorAll('track').forEach(function (t) {
        if (t.src) push('subtitle', t.src, { lang: t.srclang || '', label: t.label || '' });
      });
      if (el.poster) push('poster', el.poster);
    });
  } catch (e) {}

  // --- Performance API: tudo que a página já baixou ---
  try {
    var entries = performance.getEntriesByType('resource');
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e.name) continue;
      var ct = e.contentType || '';
      if (ct.indexOf('video/') === 0 || ct.indexOf('audio/') === 0 || _isVid(e.name)) {
        push('video-src', e.name, { size: e.transferSize || e.encodedBodySize || 0 });
      }
    }
  } catch (e) {}

  // --- Players conhecidos ---
  try {
    if (self.jwplayer) {
      var pl = self.jwplayer().getPlaylist ? self.jwplayer().getPlaylist() : [];
      for (var j = 0; j < pl.length; j++) {
        if (pl[j].file) push('player', pl[j].file, { player: 'jwplayer' });
        var srcs = pl[j].sources || [];
        for (var k = 0; k < srcs.length; k++) if (srcs[k].file) push('player', srcs[k].file, { player: 'jwplayer', label: srcs[k].label || '' });
        var trk = pl[j].tracks || [];
        for (var t = 0; t < trk.length; t++) if (trk[t].file && trk[t].kind === 'captions') push('subtitle', trk[t].file, { label: trk[t].label || '' });
      }
    }
  } catch (e) {}

  try {
    var handleVjs = function (p) {
      try {
        var cur = p.tech && p.tech(true) && p.tech(true).currentSource_;
        if (cur && cur.src) push('player', cur.src, { player: 'videojs', type: cur.type || '' });
        if (p.currentSources) p.currentSources().forEach(function (s) { if (s.src) push('player', s.src, { player: 'videojs', type: s.type || '' }); });
      } catch (e) {}
    };
    if (self.videojs && self.videojs.getAllPlayers) self.videojs.getAllPlayers().forEach(handleVjs);
    document.querySelectorAll('video-js, .video-js').forEach(function (el) { if (el.player) handleVjs(el.player); });
  } catch (e) {}

  // hls.js / dash.js / Shaka / Clappr / Flowplayer / Plyr
  try {
    var scan = function (obj, depth) {
      if (!obj || depth > 2) return;
      try {
        if (obj.url && typeof obj.url === 'string' && _isVid(obj.url)) push('player', obj.url, { player: 'hls.js' });
        if (typeof obj.getSource === 'function') { var s = obj.getSource(); if (typeof s === 'string') push('player', s, { player: 'dash.js' }); }
        if (obj.manifestUri) push('player', obj.manifestUri, { player: 'shaka' });
        if (obj.assetUrl) push('player', obj.assetUrl, { player: 'shaka' });
      } catch (e) {}
    };
    for (var key in self) {
      if (!Object.prototype.hasOwnProperty.call(self, key)) continue;
      if (!/^(hls|dash|player|shaka|clappr|flowplayer|plyr|jw|vjs|_player|videoPlayer)/i.test(key)) continue;
      try { scan(self[key], 0); } catch (e) {}
    }
  } catch (e) {}

  // --- URLs de vídeo em scripts inline ---
  try {
    ${midiasNoTexto.toString()}
    var scripts = document.querySelectorAll('script:not([src])');
    for (var si = 0; si < scripts.length; si++) {
      var text = scripts[si].textContent || '';
      if (text.length < 10 || text.length > 1000000) continue;
      midiasNoTexto(text).forEach(function (u) { push('inline-script', u); });
    }
  } catch (e) {}

  // --- Links diretos de download na página ---
  try {
    document.querySelectorAll('a[href]').forEach(function (a) {
      var href = a.href;
      if (/\\.(mp4|webm|mkv|m4v|mov|avi|flv|mp3|m4a|flac|wav)(\\?|#|$)/i.test(href)) {
        push('page-link', href, { text: (a.textContent || '').trim().slice(0, 60) });
      }
    });
  } catch (e) {}

  // Envia em lote, sem repetir
  var sent = Object.create(null);
  for (var i2 = 0; i2 < out.length; i2++) {
    var key2 = out[i2][0] + '|' + out[i2][1];
    if (sent[key2]) continue;
    sent[key2] = 1;
    _send(out[i2][0], out[i2][1], out[i2][2]);
  }
  return out.length;
})();`;
}

/**
 * Lê o estado do gravador MSE e escolhe as trilhas que formam o vídeo atual.
 *
 * Uma página pode ter criado vários players (anúncio antes do vídeo, o próximo
 * vídeo de uma SPA). Vale o que recebeu dados por último, ignorando os muito
 * menores que o maior: esses são anúncio ou prévia.
 */
const MSE_STATUS_SCRIPT = `(function () {
  var s = self.__mseStore;
  if (!s || !s.trilhas.length) return null;
  var fontes = {}, maior = 0, i, t;
  for (i = 0; i < s.trilhas.length; i++) {
    t = s.trilhas[i];
    var f = fontes[t.fonte] || (fontes[t.fonte] = { bytes: 0, ultimo: 0, trilhas: [] });
    f.bytes += t.bytes;
    f.ultimo = Math.max(f.ultimo, t.ultimo);
    f.trilhas.push({ indice: i, mime: t.mime, bytes: t.bytes, marcas: t.marcas, tipo: /^audio\\//i.test(t.mime) ? 'audio' : 'video' });
    if (f.bytes > maior) maior = f.bytes;
  }
  var melhor = null;
  for (var k in fontes) {
    if (fontes[k].bytes < maior * 0.1) continue;
    if (!melhor || fontes[k].ultimo > melhor.ultimo) melhor = fontes[k];
  }
  // A maior trilha de cada tipo: as outras são idiomas ou qualidades alternativas
  var escolha = {};
  melhor.trilhas.forEach(function (x) {
    if (x.bytes && (!escolha[x.tipo] || x.bytes > escolha[x.tipo].bytes)) escolha[x.tipo] = x;
  });
  var trilhas = [escolha.video, escolha.audio].filter(Boolean);
  var total = 0;
  trilhas.forEach(function (x) { total += x.bytes; });
  return { bytes: total, trilhas: trilhas, truncated: !!s.truncated };
})()`;

/** Extrai uma fatia de uma trilha MSE em base64 (transferência em pedaços). */
function mseSliceScript(trilha, offset, length) {
  return `(function () {
    var s = self.__mseStore && self.__mseStore.trilhas[${Number(trilha)}];
    if (!s || !s.buffers.length) return null;
    var start = ${offset}, want = ${length};
    var out = new Uint8Array(want);
    var written = 0, pos = 0;
    for (var i = 0; i < s.buffers.length && written < want; i++) {
      var b = s.buffers[i];
      var bEnd = pos + b.byteLength;
      if (bEnd > start) {
        var from = Math.max(0, start - pos);
        var take = Math.min(b.byteLength - from, want - written);
        out.set(b.subarray(from, from + take), written);
        written += take;
      }
      pos = bEnd;
    }
    if (written === 0) return null;
    var bin = '';
    var chunk = 0x8000;
    for (var j = 0; j < written; j += chunk) {
      bin += String.fromCharCode.apply(null, out.subarray(j, Math.min(j + chunk, written)));
    }
    return { b64: btoa(bin), length: written };
  })()`;
}

/** Lê uma fatia de um Blob guardado, em base64. */
function blobSliceScript(url, offset, length) {
  return `(async function () {
    var b = self.__blobStore && self.__blobStore.get(${JSON.stringify(url)});
    if (!b) return null;
    var u = new Uint8Array(await b.slice(${offset}, ${offset + length}).arrayBuffer());
    var s = '';
    for (var j = 0; j < u.length; j += 0x8000) s += String.fromCharCode.apply(null, u.subarray(j, j + 0x8000));
    return { b64: btoa(s), total: b.size };
  })()`;
}

/** Começa a gravar o que um <video>/<audio> está tocando. */
function gravarScript(id) {
  return `(function () {
    var g = self.__aoVivo && self.__aoVivo.get(${Number(id)});
    var el = g && g.el.deref();
    if (!el) return { erro: 'O player não está mais na página' };
    var fluxo;
    try { fluxo = self.MediaStream && el.srcObject instanceof MediaStream ? el.srcObject : el.captureStream(); }
    catch (e) { return { erro: 'O navegador não deixa gravar este player (provável DRM)' }; }
    if (!fluxo.getTracks().some(function (t) { return t.readyState === 'live'; })) return { erro: 'Nada tocando agora — dê play e tente de novo' };
    var temVideo = fluxo.getVideoTracks().length > 0;
    var tipos = temVideo ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'] : ['audio/webm;codecs=opus', 'audio/webm'];
    var mime = tipos.filter(function (t) { return MediaRecorder.isTypeSupported(t); })[0];
    g.partes = []; g.fim = false;
    try {
      g.rec = new MediaRecorder(fluxo, { mimeType: mime, videoBitsPerSecond: 8000000, audioBitsPerSecond: 160000 });
      g.rec.ondataavailable = function (e) { if (e.data && e.data.size) g.partes.push(e.data); };
      g.rec.onstop = g.rec.onerror = function () { g.fim = true; };
      g.rec.start(1000);
    } catch (e) { return { erro: 'Não foi possível gravar: ' + e.message }; }
    return { mime: mime, video: temVideo };
  })()`;
}

/** Entrega o que já foi gravado; `parar` encerra a gravação. */
function coletarGravacaoScript(id, parar) {
  return `(async function () {
    var g = self.__aoVivo && self.__aoVivo.get(${Number(id)});
    if (!g || !g.rec) return null;
    if (${Boolean(parar)} && g.rec.state !== 'inactive') g.rec.stop();
    var fim = g.fim;                       // antes de ler: o último pedaço chega antes do 'stop'
    var partes = g.partes.splice(0, 8);
    if (!partes.length) return { b64: '', fim: fim };
    var u = new Uint8Array(await new Blob(partes).arrayBuffer());
    var s = '';
    for (var j = 0; j < u.length; j += 0x8000) s += String.fromCharCode.apply(null, u.subarray(j, j + 0x8000));
    return { b64: btoa(s), fim: fim && !g.partes.length };
  })()`;
}

module.exports = {
  BINDING,
  blobSliceScript,
  gravarScript,
  coletarGravacaoScript,
  interceptorScript,
  retroScanScript,
  semIpRealScript,
  MSE_STATUS_SCRIPT,
  mseSliceScript,
};
