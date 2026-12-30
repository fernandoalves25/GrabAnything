'use strict';

const { URL } = require('url');
const { CONFIG } = require('./config');
const { dominioBase } = require('./url');

// 'ts' fica de fora de propósito: na web é quase sempre um segmento de HLS,
// e baixar segmentos avulsos não serve para nada — o manifest é que importa.
const VIDEO_EXT = ['mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'flv', 'f4v', 'wmv', 'mpg', 'mpeg', 'ogv', '3gp', 'divx'];
const AUDIO_EXT = ['mp3', 'aac', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac', 'wma', 'weba'];
const SUB_EXT = ['vtt', 'webvtt', 'srt', 'ass', 'ssa'];

const EXT_RE = ext => new RegExp(`\\.(${ext.join('|')})(\\?|#|/|$)`, 'i');
const VIDEO_RE = EXT_RE(VIDEO_EXT);
const AUDIO_RE = EXT_RE(AUDIO_EXT);
const SUB_RE = EXT_RE(SUB_EXT);

// Recursos que nunca são o vídeo principal
const IGNORE_RE = /\.(js|mjs|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|json|xml|html?|php|map)(\?|#|$)/i;
const AD_HOSTS = [
  'doubleclick.net', 'googlesyndication.com', 'google-analytics.com', 'googletagmanager.com',
  'scorecardresearch.com', 'adnxs.com', 'criteo', 'taboola', 'outbrain', 'pubmatic',
  'amazon-adsystem.com', 'facebook.com/tr', 'hotjar', 'segment.io', 'sentry.io',
  'exoclick', 'juicyads', 'trafficjunky', 'popads', 'adsterra', 'hilltopads',
];
const AD_PATH_RE = /\/(ads?|advert|banner|prerolls?|midrolls?|postrolls?|vast|vmap|beacon|pixel|track(ing)?)[\/._-]/i;

// Segmentos individuais: úteis para saber que há um stream, mas não se baixa um a um
const SEGMENT_RE = /\.(ts|m4s|aac|dash)(\?|#|$)|\/(seg|segment|chunk|frag|fragment)[-_]?\d+/i;

// Miniaturas e sprites derivados de um vídeo. CDNs de imagem servem URLs como
//   .../original_123.mp4/plain/rs:fill:320:180/vts:340?...
// que casam com ".mp4/" e passariam por vídeo. São o preview que aparece ao
// passar o mouse na lista — capturar isso enche o painel de lixo.
const THUMB_PATH_RE = /\/(plain|thumbs?|sprites?|previews?|posters?|screenshots?)\//i;
const IMG_OPS_RE = /(^|[/:])(rs:(fill|fit|auto)|bg:\d|gravity:|vts:|vtk:|ex:\d|q:\d|blur:)/i;
const THUMB_HOST_RE = /(^|\.)(pix|img|image|thumb|static|preview)[-.]/i;

// Endereço-modelo que o player ainda vai preencher (`{quality}` no lugar da
// qualidade). `_TPL_` NÃO entra: no xhamster ele faz parte do endereço de verdade
// da playlist principal, a que tem todas as qualidades.
const MODELO_RE = /\{(quality|resolution|bitrate)\}|%7B(quality|resolution|bitrate)%7D/i;

/** A URL é uma miniatura/sprite derivada, não a mídia em si? */
function isDerivedImage(url) {
  if (THUMB_PATH_RE.test(url) && IMG_OPS_RE.test(url)) return true;
  // Host de imagens + operações de redimensionamento = preview, sem dúvida
  try {
    const host = new URL(url).hostname;
    if (THUMB_HOST_RE.test(host) && IMG_OPS_RE.test(url)) return true;
  } catch (e) { /* url estranha */ }
  return false;
}

/** CDNs e padrões de URL sem extensão que quase sempre são mídia. */
function looksLikeMedia(url) {
  const u = String(url).toLowerCase();
  return (
    u.includes('/videoplayback') ||                  // YouTube e clones
    u.includes('googlevideo.com') ||
    u.includes('/get_file/') ||                      // KVS (Kernel Video Sharing)
    /[?&]function_name=get_file/i.test(u) ||
    u.includes('/manifest/video') ||
    /\/v\d+\/(video|media|stream|hls|dash)/i.test(u) ||
    (u.includes('akamaized.net') && /(video|media|stream)/.test(u)) ||
    (u.includes('cloudfront.net') && /(video|media|stream)/.test(u)) ||
    (u.includes('.cdn.') && /(video|media)/.test(u)) ||
    /\/media\/[a-f0-9]{8,}/i.test(u) ||
    (u.includes('video') && /(token|expires|signature|md5|hash)/.test(u)) ||
    u.includes('.mp4/range/') ||
    /\/(stream|play|download|dl)\.php/i.test(u) ||
    /\/hls\/.*\/(index|master|playlist)/i.test(u)
  );
}

function isAdOrTracker(url) {
  const u = String(url).toLowerCase();
  if (AD_HOSTS.some(h => u.includes(h))) return true;
  if (AD_PATH_RE.test(u)) return true;
  return false;
}

/**
 * Classifica uma URL + headers de resposta.
 * Retorna { kind, container, reason } ou null quando não é mídia.
 * kind: 'HLS' | 'DASH' | 'VIDEO' | 'AUDIO' | 'SUBTITLE' | 'SEGMENT'
 */
function classify(url, responseHeaders = {}, options = {}) {
  if (!url || typeof url !== 'string') return null;
  if (url.startsWith('data:') || url.startsWith('blob:')) return null;

  const contentType = String(responseHeaders['content-type'] || '').toLowerCase().split(';')[0].trim();
  const contentLength = parseInt(responseHeaders['content-length'] || '0', 10);
  const hasRange = Boolean(responseHeaders['content-range']);

  if (isAdOrTracker(url)) return null;
  if (isDerivedImage(url)) return null;
  if (MODELO_RE.test(url)) return null;

  // --- Manifests ---
  if (/\.m3u8(\?|#|$)/i.test(url) || contentType.includes('mpegurl')) {
    return { kind: 'HLS', container: 'm3u8', reason: 'manifest' };
  }
  if (/\.mpd(\?|#|$)/i.test(url) || contentType.includes('dash+xml')) {
    return { kind: 'DASH', container: 'mpd', reason: 'manifest' };
  }

  // --- Legendas ---
  if (CONFIG.captureSubtitles && (SUB_RE.test(url) || contentType.includes('text/vtt') || contentType.includes('application/x-subrip'))) {
    return { kind: 'SUBTITLE', container: (url.match(SUB_RE) || [])[1] || 'vtt', reason: 'extensão' };
  }

  // --- Segmentos (sinalizam stream, mas não são baixáveis isoladamente) ---
  if (SEGMENT_RE.test(url) && !VIDEO_RE.test(url)) {
    return { kind: 'SEGMENT', container: 'ts', reason: 'fragmento' };
  }
  if (contentType.includes('mp2t')) return { kind: 'SEGMENT', container: 'ts', reason: 'mime' };

  if (IGNORE_RE.test(url) && !contentType.startsWith('video/') && !contentType.startsWith('audio/')) return null;

  // --- Arquivos completos por extensão ---
  const videoMatch = url.match(VIDEO_RE);
  if (videoMatch) return { kind: 'VIDEO', container: videoMatch[1].toLowerCase(), reason: 'extensão' };

  if (CONFIG.captureAudio) {
    const audioMatch = url.match(AUDIO_RE);
    if (audioMatch) return { kind: 'AUDIO', container: audioMatch[1].toLowerCase(), reason: 'extensão' };
  }

  // --- Por Content-Type (CDNs sem extensão na URL) ---
  if (CONFIG.mimeWatch) {
    if (contentType.startsWith('video/')) {
      return { kind: 'VIDEO', container: mimeToExt(contentType), reason: 'content-type' };
    }
    if (CONFIG.captureAudio && contentType.startsWith('audio/')) {
      return { kind: 'AUDIO', container: mimeToExt(contentType), reason: 'content-type' };
    }
  }

  // --- Heurísticas de CDN ---
  if (looksLikeMedia(url)) {
    const bigEnough = contentLength > CONFIG.minVideoSize || hasRange;
    const genericBinary = contentType === '' || contentType === 'application/octet-stream' || contentType === 'binary/octet-stream';
    if (bigEnough || options.trustHeuristic) {
      if (genericBinary || contentType.startsWith('video/') || contentType.startsWith('audio/')) {
        return { kind: 'VIDEO', container: 'mp4', reason: 'heurística de CDN' };
      }
    }
  }

  return null;
}

function mimeToExt(contentType) {
  const map = {
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv',
    'video/quicktime': 'mov', 'video/x-msvideo': 'avi', 'video/x-flv': 'flv',
    'video/mpeg': 'mpg', 'video/3gpp': '3gp', 'video/ogg': 'ogv',
    'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
    'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav',
    'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/webm': 'weba',
  };
  return map[contentType] || (contentType.startsWith('audio/') ? 'm4a' : 'mp4');
}

/**
 * Endereços de mídia escritos num texto: configuração do player dentro da página,
 * resposta de uma API. Vêm quase sempre como JSON, com as barras escapadas
 * (`https:\/\/`) e a chave entre aspas.
 *
 * Roda também dentro da página (ver injector.js), por isso não usa nada de fora.
 */
function midiasNoTexto(texto) {
  const t = String(texto).replace(/\\u002f/gi, '/').replace(/\\+\//g, '/').replace(/\\u0026/gi, '&').replace(/&amp;/g, '&');
  const padroes = [
    /setVideo(?:HLS|Url(?:High|Low)?)\s*\(\s*['"](https?:[^'"\s]+)['"]/g,
    /(?:hls_?url|m3u8_?url|video_?url|video_?file|source_?url|file_?url|stream_?url|media_?url|mp4_?url|content_?url|play_?url)["']?\s*[:=]\s*["'](https?:[^'"\s]+)["']/gi,
    /["']?(?:url|file|src|source|stream|video|hls|dash|playlist|link|hd|sd|fhd|uhd|high|low|medium|original|mp4|webm|\d{3,4}p?)["']?\s*[:=]\s*["'](https?:[^'"\s]+\.(?:m3u8|mpd|mp4|webm|m4a|mp3)[^'"\s]*)["']/gi,
    /https?:\/\/[^\s'"<>\\]+\.(?:m3u8|mpd)[^\s'"<>\\]*/gi,
  ];
  const previa = /(^|[/_.-])(previews?|thumbs?|teasers?|hover|sprites?)([/_.-]|$)/i;
  const achados = [];
  for (const re of padroes) {
    let m;
    while ((m = re.exec(t)) !== null && achados.length < 200) {
      const u = m[1] || m[0];
      // A miniatura animada de cada vídeo da lista não é um vídeo que alguém queira
      if (!achados.includes(u) && !previa.test(u.split('?')[0])) achados.push(u);
    }
  }
  return achados;
}

/** Nome curto do site a partir da URL da página. */
function sourceName(pageUrl) {
  try {
    const host = new URL(pageUrl).hostname.replace(/^www\./, '');
    // Endereços IP e hosts locais não têm "domínio" para extrair
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host === 'localhost' || host.startsWith('[')) return 'local';
    return dominioBase(host).split('.')[0];
  } catch (e) {
    return 'video';
  }
}

/** Rótulo de qualidade extraído da URL, quando existir. */
function qualityFromUrl(url) {
  const texto = String(url);
  // O mesmo vídeo costuma vir em dois codecs; sem isso seriam dois "720P" iguais
  const c = texto.match(/[-_./](av1|hevc|h265|x265|vp9)(?=[-_./?]|$)/i);
  const codec = c ? ' ' + c[1].toUpperCase() : '';
  const m = texto.match(/(\d{3,4})[pP](?:\b|_|-|\.)/);
  if (m) return m[1] + 'P' + codec;
  const res = texto.match(/(\d{3,4})x(\d{3,4})/);
  if (res) return Math.min(+res[1], +res[2]) + 'P' + codec;   // vídeo em pé: vale a largura
  return null;
}

module.exports = {
  classify,
  midiasNoTexto,
  looksLikeMedia,
  isAdOrTracker,
  isDerivedImage,
  sourceName,
  qualityFromUrl,
  mimeToExt,
  VIDEO_EXT,
  AUDIO_EXT,
  SUB_EXT,
};
