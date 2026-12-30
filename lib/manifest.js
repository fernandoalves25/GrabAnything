'use strict';

const { URL } = require('url');

// =============================================
// UTILITÁRIOS
// =============================================

/** Parser de lista de atributos no formato HLS: KEY=VALUE,KEY="VALUE,COM,VIRGULA" */
function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Za-z0-9\-]+)\s*=\s*("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    let value = m[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[m[1].toUpperCase()] = value;
  }
  return attrs;
}

function absolute(uri, base) {
  if (!uri) return uri;
  try {
    return new URL(uri, base).href;
  } catch (e) {
    return uri;
  }
}

function parseResolution(value) {
  if (!value) return null;
  const m = String(value).match(/(\d+)\s*[xX]\s*(\d+)/);
  return m ? { width: parseInt(m[1], 10), height: parseInt(m[2], 10) } : null;
}

/**
 * Qualidade como as pessoas chamam: num vídeo em pé (1080x1920) quem manda é a
 * largura, senão ele apareceria como "1920p".
 */
function linhas(resolution) {
  return resolution ? Math.min(resolution.width || resolution.height, resolution.height) : 0;
}

/** Rótulo humano para uma variante: "1080p", "720p · 2.4 Mbps", "audio (pt)". */
function variantLabel(v) {
  if (v.resolution) {
    const base = `${linhas(v.resolution)}p`;
    return v.bandwidth ? `${base} · ${(v.bandwidth / 1e6).toFixed(1)} Mbps` : base;
  }
  if (v.type === 'AUDIO') {
    return `áudio${v.language ? ' (' + v.language + ')' : ''}${v.bandwidth ? ' · ' + Math.round(v.bandwidth / 1000) + ' kbps' : ''}`;
  }
  if (v.bandwidth) return `${(v.bandwidth / 1e6).toFixed(1)} Mbps`;
  return v.name || 'stream';
}

/** Ordena do melhor para o pior. */
function sortVariants(variants) {
  return variants.slice().sort((a, b) => {
    const ah = linhas(a.resolution);
    const bh = linhas(b.resolution);
    if (bh !== ah) return bh - ah;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });
}

/** Escolhe uma variante conforme a preferência ('highest' | 'lowest' | índice). */
function pickVariant(variants, quality = 'highest') {
  if (!variants || !variants.length) return null;
  const sorted = sortVariants(variants.filter(v => v.type !== 'AUDIO' && v.type !== 'SUBTITLES'));
  const pool = sorted.length ? sorted : sortVariants(variants);
  if (typeof quality === 'number') return pool[Math.min(quality, pool.length - 1)];
  if (quality === 'lowest') return pool[pool.length - 1];
  return pool[0];
}

// =============================================
// HLS (M3U8)
// =============================================

/**
 * Parseia um manifest HLS.
 * Retorna { kind: 'master'|'media', variants[], media[], segments[], duration, isLive }
 */
function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  if (!lines.length) throw new Error('Manifest HLS vazio');
  if (!lines[0].startsWith('#EXTM3U')) {
    // Alguns servidores mandam BOM ou lixo antes; só rejeita se não houver nenhuma tag
    if (!lines.some(l => l.startsWith('#EXT'))) throw new Error('Não parece um manifest HLS');
  }

  const variants = [];
  const media = [];
  const segments = [];

  let pendingStreamInf = null;
  let pendingSegment = null;
  let currentKey = null;
  let currentMap = null;
  let totalDuration = 0;
  let isLive = true;
  let mediaSequence = 0;
  let fimAnterior = null;      // onde terminou o último byterange, e de qual arquivo
  let descontinuidades = 0;    // emendas em que o relógio do vídeo recomeça

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      pendingStreamInf = {
        type: 'VIDEO',
        bandwidth: parseInt(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || '0', 10),
        resolution: parseResolution(a.RESOLUTION),
        codecs: a.CODECS || '',
        frameRate: a['FRAME-RATE'] ? parseFloat(a['FRAME-RATE']) : null,
        audioGroup: a.AUDIO || null,
        subtitleGroup: a.SUBTITLES || null,
        name: a.NAME || '',
      };
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      media.push({
        type: (a.TYPE || '').toUpperCase(),
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || '',
        language: a.LANGUAGE || '',
        default: a.DEFAULT === 'YES',
        autoselect: a.AUTOSELECT === 'YES',
        forced: a.FORCED === 'YES',
        channels: a.CHANNELS || '',
        uri: a.URI ? absolute(a.URI, baseUrl) : null,
      });
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const a = parseAttributes(line.slice(line.indexOf(':') + 1));
      const method = (a.METHOD || 'NONE').toUpperCase();
      currentKey = method === 'NONE' ? null : {
        method,
        uri: a.URI ? absolute(a.URI, baseUrl) : null,
        iv: a.IV || null,
        keyFormat: a.KEYFORMAT || 'identity',
      };
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      currentMap = {
        uri: absolute(a.URI, baseUrl),
        byterange: a.BYTERANGE ? parseByteRange(a.BYTERANGE) : null,
        // Pela especificação, um init cifrado exige IV explícito
        key: currentKey && currentKey.iv ? currentKey : null,
      };
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const dur = parseFloat(line.slice('#EXTINF:'.length).split(',')[0]) || 0;
      pendingSegment = { duration: dur };
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      if (!pendingSegment) pendingSegment = { duration: 0 };
      pendingSegment.byterange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length));
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-ENDLIST')) { isLive = false; continue; }
    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      if (line === '#EXT-X-DISCONTINUITY') descontinuidades += 1;
      if (pendingSegment) pendingSegment.discontinuity = true;
      continue;
    }
    if (line.startsWith('#')) continue; // outras tags: ignoradas

    // Linha de URI
    const uri = absolute(line, baseUrl);
    if (pendingStreamInf) {
      variants.push({ ...pendingStreamInf, uri });
      pendingStreamInf = null;
    } else {
      const seg = pendingSegment || { duration: 0 };
      seg.uri = uri;
      if (seg.byterange) {
        // Sem "@offset" o trecho começa onde o anterior do mesmo arquivo acabou
        if (seg.byterange.offset === null) {
          seg.byterange.offset = fimAnterior && fimAnterior.uri === uri ? fimAnterior.fim : 0;
        }
        fimAnterior = { uri, fim: seg.byterange.offset + seg.byterange.length };
      }
      seg.key = currentKey;
      seg.map = currentMap;
      seg.index = segments.length;
      seg.sequence = mediaSequence + segments.length;
      totalDuration += seg.duration;
      segments.push(seg);
      pendingSegment = null;
    }
  }

  // Anexa as renditions de áudio/legenda como variantes selecionáveis
  for (const m of media) {
    if (!m.uri) continue;
    if (m.type === 'AUDIO' || m.type === 'SUBTITLES') {
      variants.push({
        type: m.type,
        uri: m.uri,
        groupId: m.groupId,
        name: m.name,
        language: m.language,
        bandwidth: 0,
        resolution: null,
        codecs: '',
        default: m.default,
      });
    }
  }

  const kind = segments.length ? 'media' : 'master';
  return {
    format: 'hls',
    kind,
    variants,
    media,
    segments,
    duration: totalDuration,
    isLive: kind === 'media' ? isLive : false,
    descontinuidades,
    baseUrl,
  };
}

function parseByteRange(value) {
  const [len, off] = String(value).split('@');
  const length = parseInt(len, 10);
  const offset = off !== undefined ? parseInt(off, 10) : null;
  return { length, offset };
}

// =============================================
// XML mínimo (para DASH)
// =============================================

/** Desfaz as entidades do XML: um `&amp;` cru na URL quebra a assinatura do link. */
function decodificarEntidades(texto) {
  if (!texto || texto.indexOf('&') === -1) return texto;
  const nomes = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return texto.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (tudo, hex, dec, nome) => {
    if (nome) return nomes[nome.toLowerCase()];
    const codigo = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return codigo > 0 && codigo <= 0x10ffff ? String.fromCodePoint(codigo) : tudo;
  });
}

function parseXml(xml) {
  const clean = xml
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) => c);

  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tagRe = /<\s*(\/?)\s*([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)\s*>/g;

  let match;
  let lastIndex = 0;
  while ((match = tagRe.exec(clean)) !== null) {
    const [full, closing, name, attrString, selfClosing] = match;
    const between = clean.slice(lastIndex, match.index).trim();
    if (between) stack[stack.length - 1].text += decodificarEntidades(between);
    lastIndex = match.index + full.length;

    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === name) { stack.length = i; break; }
      }
      continue;
    }

    const attrs = {};
    const attrRe = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let a;
    while ((a = attrRe.exec(attrString)) !== null) attrs[a[1]] = decodificarEntidades(a[2] !== undefined ? a[2] : a[3]);

    const node = { name, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }

  return root;
}

function findChildren(node, name) {
  return node.children.filter(c => c.name === name || c.name.split(':').pop() === name);
}

function findChild(node, name) {
  return findChildren(node, name)[0] || null;
}

/** Converte duração ISO-8601 (PT1H2M3.5S) em segundos. */
function parseIsoDuration(value) {
  if (!value) return 0;
  const m = String(value).match(/^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?)?$/);
  if (!m) return 0;
  const [, y, mo, d, h, mi, s] = m;
  return (parseFloat(y || 0) * 31536000) + (parseFloat(mo || 0) * 2592000) + (parseFloat(d || 0) * 86400) +
    (parseFloat(h || 0) * 3600) + (parseFloat(mi || 0) * 60) + parseFloat(s || 0);
}

// =============================================
// DASH (MPD)
// =============================================

function fillTemplate(template, vars) {
  return String(template).replace(/\$(\w+)(?:%0(\d+)d)?\$/g, (full, name, pad) => {
    if (name === '$') return '$';
    const value = vars[name];
    if (value === undefined) return full;
    return pad ? String(value).padStart(parseInt(pad, 10), '0') : String(value);
  }).replace(/\$\$/g, '$');
}

function joinBase(bases, baseUrl) {
  let url = baseUrl;
  for (const b of bases) {
    if (!b) continue;
    url = absolute(b, url);
  }
  return url;
}

function buildSegmentsFromTemplate(template, repr, base, periodDuration) {
  const segments = [];
  const timescale = parseInt(template.attrs.timescale || '1', 10);
  const startNumber = parseInt(template.attrs.startNumber || '1', 10);
  const vars = { RepresentationID: repr.id, Bandwidth: repr.bandwidth };

  if (template.attrs.initialization) {
    repr.initSegment = absolute(fillTemplate(template.attrs.initialization, vars), base);
  }

  const timeline = findChild(template, 'SegmentTimeline');
  if (timeline) {
    let time = 0;
    let number = startNumber;
    const entradas = findChildren(timeline, 'S');
    const fimDoPeriodo = periodDuration * timescale + parseInt(template.attrs.presentationTimeOffset || '0', 10);
    for (const [posicao, s] of entradas.entries()) {
      const t = s.attrs.t !== undefined ? parseInt(s.attrs.t, 10) : time;
      const d = parseInt(s.attrs.d || '0', 10);
      let r = parseInt(s.attrs.r || '0', 10);
      if (r < 0) {
        // r="-1": repete até o próximo <S> ou até o fim do período
        const proximo = entradas[posicao + 1];
        const ate = proximo && proximo.attrs.t !== undefined ? parseInt(proximo.attrs.t, 10) : fimDoPeriodo;
        r = d > 0 && ate > t ? Math.ceil((ate - t) / d) - 1 : 0;
      }
      time = t;
      for (let i = 0; i <= r; i++) {
        segments.push({
          uri: absolute(fillTemplate(template.attrs.media, { ...vars, Number: number, Time: time }), base),
          duration: d / timescale,
          index: segments.length,
        });
        time += d;
        number += 1;
      }
    }
    return segments;
  }

  const segDuration = parseFloat(template.attrs.duration || '0') / timescale;
  if (segDuration > 0 && periodDuration > 0) {
    const count = Math.ceil(periodDuration / segDuration);
    for (let i = 0; i < count; i++) {
      segments.push({
        uri: absolute(fillTemplate(template.attrs.media, { ...vars, Number: startNumber + i, Time: Math.round(i * segDuration * timescale) }), base),
        duration: segDuration,
        index: i,
      });
    }
  }
  return segments;
}

function buildSegmentsFromList(list, base) {
  const segments = [];
  for (const url of findChildren(list, 'SegmentURL')) {
    const media = url.attrs.media || url.attrs.mediaRange;
    if (!media) continue;
    segments.push({
      uri: absolute(media, base),
      duration: 0,
      index: segments.length,
      byterange: url.attrs.mediaRange ? parseRangeHeader(url.attrs.mediaRange) : null,
    });
  }
  return segments;
}

function parseRangeHeader(value) {
  const [start, end] = String(value).split('-').map(n => parseInt(n, 10));
  return { offset: start, length: (end - start + 1) };
}

/**
 * Parseia um MPD (DASH). Cobre SegmentTemplate (timeline e duração fixa),
 * SegmentList e SegmentBase (arquivo único).
 */
function parseMPD(xmlText, baseUrl) {
  const root = parseXml(xmlText);
  const mpd = findChild(root, 'MPD');
  if (!mpd) throw new Error('MPD inválido');

  const mpdBase = joinBase(findChildren(mpd, 'BaseURL').map(n => n.text.trim()), baseUrl);
  const totalDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const isLive = (mpd.attrs.type || 'static') === 'dynamic';

  const periodos = [];
  const nos = findChildren(mpd, 'Period');

  // Início de cada período: explícito, ou onde o anterior terminou
  const inicios = [];
  for (const [i, no] of nos.entries()) {
    const anterior = i ? inicios[i - 1] + parseIsoDuration(nos[i - 1].attrs.duration) : 0;
    inicios.push(no.attrs.start !== undefined ? parseIsoDuration(no.attrs.start) : anterior);
  }

  for (const [indice, period] of nos.entries()) {
    const variants = [];
    const fimDoPeriodo = indice + 1 < nos.length ? inicios[indice + 1] : totalDuration;
    const periodBase = joinBase(findChildren(period, 'BaseURL').map(n => n.text.trim()), mpdBase);
    const periodDuration = parseIsoDuration(period.attrs.duration)
      || (fimDoPeriodo > inicios[indice] ? fimDoPeriodo - inicios[indice] : totalDuration);

    for (const adaptation of findChildren(period, 'AdaptationSet')) {
      const adaptBase = joinBase(findChildren(adaptation, 'BaseURL').map(n => n.text.trim()), periodBase);
      const adaptMime = adaptation.attrs.mimeType || adaptation.attrs.contentType || '';
      const lang = adaptation.attrs.lang || '';
      const adaptTemplate = findChild(adaptation, 'SegmentTemplate');
      const adaptList = findChild(adaptation, 'SegmentList');

      for (const representation of findChildren(adaptation, 'Representation')) {
        const reprBase = joinBase(findChildren(representation, 'BaseURL').map(n => n.text.trim()), adaptBase);
        const mime = representation.attrs.mimeType || adaptMime;
        const kind = mime.startsWith('audio') ? 'AUDIO' : (mime.startsWith('text') ? 'SUBTITLES' : 'VIDEO');

        const repr = {
          type: kind,
          id: representation.attrs.id || '',
          bandwidth: parseInt(representation.attrs.bandwidth || '0', 10),
          resolution: (representation.attrs.width && representation.attrs.height)
            ? { width: parseInt(representation.attrs.width, 10), height: parseInt(representation.attrs.height, 10) }
            : (adaptation.attrs.width && adaptation.attrs.height
              ? { width: parseInt(adaptation.attrs.width, 10), height: parseInt(adaptation.attrs.height, 10) }
              : null),
          codecs: representation.attrs.codecs || adaptation.attrs.codecs || '',
          mimeType: mime,
          language: lang,
          uri: reprBase,
          segments: [],
          initSegment: null,
        };

        const template = findChild(representation, 'SegmentTemplate') || adaptTemplate;
        const list = findChild(representation, 'SegmentList') || adaptList;

        if (template && template.attrs.media) {
          repr.segments = buildSegmentsFromTemplate(template, repr, reprBase, periodDuration);
        } else if (list) {
          const init = findChild(list, 'Initialization');
          if (init && init.attrs.sourceURL) repr.initSegment = absolute(init.attrs.sourceURL, reprBase);
          repr.segments = buildSegmentsFromList(list, reprBase);
        } else {
          // SegmentBase ou representação de arquivo único
          repr.singleFile = true;
        }

        if (kind === 'VIDEO' || kind === 'AUDIO') variants.push(repr);
      }
    }
    if (variants.length) periodos.push({ inicio: inicios[indice], duracao: periodDuration, variants });
  }

  // As qualidades oferecidas são as do período mais longo: os curtos costumam ser anúncio
  const comVideo = periodos.filter(p => p.variants.some(v => v.type === 'VIDEO'));
  const principal = comVideo.slice().sort((a, b) => b.duracao - a.duracao)[0] || periodos[0];
  const variants = principal ? principal.variants : [];

  return {
    format: 'dash',
    kind: 'master',
    variants,
    periodos,
    media: [],
    segments: [],
    duration: totalDuration || periodos.reduce((soma, p) => soma + p.duracao, 0),
    isLive,
    baseUrl: mpdBase,
  };
}

/** A representação de outro período que mais se parece com a escolhida. */
function correspondente(variants, modelo) {
  const candidatas = variants.filter(v => v.type === modelo.type);
  const altura = v => linhas(v.resolution);
  const distancia = v => [
    v.id && v.id === modelo.id ? 0 : 1,
    v.language === modelo.language ? 0 : 1,
    Math.abs(altura(v) - altura(modelo)),
    Math.abs((v.bandwidth || 0) - (modelo.bandwidth || 0)),
  ];
  return candidatas.map(v => ({ v, d: distancia(v) })).sort((a, b) => {
    // O id só vale se a resolução também bater: anúncios reaproveitam "0", "1"...
    const ka = a.d[0] === 0 && a.d[2] === 0 ? -1 : 0, kb = b.d[0] === 0 && b.d[2] === 0 ? -1 : 0;
    return ka - kb || a.d[1] - b.d[1] || a.d[2] - b.d[2] || a.d[3] - b.d[3];
  }).map(x => x.v)[0] || null;
}

/** Detecta o formato pelo conteúdo e delega ao parser certo. */
function parseManifest(text, baseUrl) {
  const head = text.slice(0, 2048);
  if (/<\s*MPD[\s>]/i.test(head) || /urn:mpeg:dash/i.test(head)) return parseMPD(text, baseUrl);
  return parseM3U8(text, baseUrl);
}

/** Escolhe a melhor rendition de áudio para um variant de vídeo HLS. */
function pickAudioRendition(manifest, videoVariant, language = null) {
  const group = videoVariant && videoVariant.audioGroup;
  const audios = (manifest.media || []).filter(m => m.type === 'AUDIO' && m.uri && (!group || m.groupId === group));
  if (!audios.length) return null;
  if (language) {
    const byLang = audios.find(a => (a.language || '').toLowerCase().startsWith(language.toLowerCase()));
    if (byLang) return byLang;
  }
  return audios.find(a => a.default) || audios[0];
}

module.exports = {
  parseM3U8,
  parseMPD,
  parseManifest,
  parseAttributes,
  parseXml,
  parseIsoDuration,
  pickVariant,
  pickAudioRendition,
  correspondente,
  sortVariants,
  variantLabel,
  absolute,
};
