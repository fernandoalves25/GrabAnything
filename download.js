'use strict';

/**
 * GrabAnything
 *
 * Abre um Chrome real (sem flags de automação), escuta a rede e o DOM para
 * capturar mídia, e injeta um painel na página para baixar o que foi capturado.
 *
 * Uso:
 *   node download.js              → modo normal (navegador + bandeja)
 *   node download.js <url>        → baixa uma URL direto pelo terminal
 *   node download.js --check      → diagnóstico do ambiente
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const {
  CONFIG, DEFAULTS, LIMITES, SETTINGS_FILE, avisos: avisosConfig,
  load: loadConfig, save: saveConfig, normalizar, fromEnv, ensureDirs, cleanTemp, RAPIDA, DATA_DIR,
} = require('./lib/config');
const { log, debug, logError, formatBytes, formatDuration, colors, LOG_FILE } = require('./lib/logger');
const httpLib = require('./lib/http');
const ffmpeg = require('./lib/ffmpeg');
const fmp4 = require('./lib/fmp4');
const imagensLib = require('./lib/imagens');
const chrome = require('./lib/chrome');
const detect = require('./lib/detect');
const manifestLib = require('./lib/manifest');
const injector = require('./lib/injector');
const ui = require('./lib/ui');
const tray = require('./lib/tray');
const nameLib = require('./lib/filename');
const { urlEstavel, dominioBase } = require('./lib/url');
const { lerProxy, mascarar, montar, idDe } = require('./lib/proxy');
const { Rota } = require('./lib/rota');
const verificacao = require('./lib/verificacao');
const limpeza = require('./lib/limpeza');
const abasLib = require('./lib/abas');
const guardadas = require('./lib/guardadas');
const panicoLib = require('./lib/panico');
const { Vigia } = require('./lib/vigia');
const gestos = require('./lib/gestos');
const { secundarios, caixaDeAnuncio } = require('./lib/relevancia');
const { MundoIsolado } = require('./lib/mundo');
const { Rastro } = require('./lib/rastro');
const { DownloadQueue, criarLimitador } = require('./lib/queue');
const folderLib = require('./lib/folder');
const sessionsLib = require('./lib/sessions');
const fileDl = require('./lib/downloaders/file');
const streamDl = require('./lib/downloaders/stream');

loadConfig();

// =============================================
// ESTADO GLOBAL
// =============================================

const state = {
  browser: null,
  chromePid: 0,              // o navegador aberto por nós, enquanto existir
  launching: false,
  media: new Map(),          // key -> entry
  pages: new Map(),          // page -> { id, intervalId, cdp, mundo, ... }
  queue: new DownloadQueue(CONFIG.maxConcurrentDownloads),
  uiTimers: new Map(),       // page -> timeout
  progressStamps: new Map(), // key -> timestamp do último update
  fotoLogo: false,           // o retrato marcado é para já, e não a espera depois de uma aba fechar
  fotoAbas: null,            // último retrato das abas abertas, para o auto-save
  anonimas: new WeakSet(),   // abas de janela anônima
  perfisAnonimos: new Set(), // perfis anônimos criados por nós, a descartar no fim
  contextoNormal: '',        // id do perfil normal do Chrome: o que não for dele é anônimo
  fotoTimer: null,
  abasFechadas: 0,
};

// Ler manifests e sondar tamanhos é em segundo plano: 4 por vez, o resto espera
const enriquecer = criarLimitador(4);

let pageCounter = 0;

// Nenhuma página honesta tem mais que isso de mídia distinta ao mesmo tempo
const MAX_MIDIAS_POR_PAGINA = 40;
const ESPERA_PLAYLIST = 250;      // ms até acreditar que um .mp4 avisado pela página é um vídeo

// =============================================
// UTILITÁRIOS DE ESTADO
// =============================================

/** Chave estável, ignorando tokens de expiração que mudam a cada carregamento. */
function mediaKey(pageId, kind, url) {
  let stable = urlEstavel(url);
  if (stable.length > 160) {
    let h = 0;
    for (let i = 0; i < stable.length; i++) h = ((h << 5) - h + stable.charCodeAt(i)) | 0;
    stable = stable.slice(0, 120) + '#' + (h >>> 0).toString(36);
  }
  return `${pageId}|${kind}|${stable}`;
}

function pageIdOf(page) {
  const info = state.pages.get(page);
  return info ? info.id : 'p0';
}

function mediaFor(page) {
  const out = [];
  for (const [, entry] of state.media) if (entry.page === page) out.push(entry);
  const resto = secundarios(out, page.url());
  for (const entry of out) entry.secundario = resto.has(entry);

  // Legenda vem depois do vídeo: há sites com mais de vinte idiomas.
  // Alguns sites entregam uma playlist por qualidade: ficam juntas, da melhor para a pior
  const altura = e => parseInt((String(e.quality).match(/(\d{3,4})p/i) || [])[1] || '0', 10);
  const grupoDe = e => ((e.kind === 'HLS' || e.kind === 'DASH') && e.duration > 0 ? `${e.kind}|${Math.round(e.duration)}` : e.key);
  const chegada = new Map();
  for (const e of out) chegada.set(grupoDe(e), Math.max(chegada.get(grupoDe(e)) || 0, e.createdAt));
  return out.sort((a, b) => {
    const rank = e => (e.secundario ? 5 : e.state === 'downloading' ? 0 : e.state === 'queued' ? 1 : e.state === 'error' ? 2 : e.state === 'done' ? 4 : e.kind === 'SUBTITLE' ? 3.5 : 3);
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    const ga = grupoDe(a), gb = grupoDe(b);
    if (ga !== gb) return (chegada.get(gb) - chegada.get(ga)) || (ga < gb ? -1 : 1);
    return (altura(b) - altura(a)) || (b.createdAt - a.createdAt);
  });
}

/** Cookies do navegador para uma URL — sem isso muitos CDNs recusam o download. */
async function cookieHeader(url, page) {
  if (!state.browser) return null;
  try {
    // Guia anônima tem cookies só dela. Os da janela normal misturariam as duas contas
    if (page && state.anonimas.has(page)) {
      const info = state.pages.get(page);
      if (!info || !info.cdp) return null;
      const { cookies: dela } = await info.cdp.send('Network.getCookies', { urls: [url] });
      return dela.length ? dela.map(c => `${c.name}=${c.value}`).join('; ') : null;
    }
    const ctx = state.browser.contexts()[0];
    if (!ctx) return null;
    const cookies = await ctx.cookies(url);
    if (!cookies.length) return null;
    return cookies.map(c => `${c.name}=${c.value}`).join('; ');
  } catch (e) {
    return null;
  }
}

/** Headers prontos para download: sanitizados + UA real + referer + cookies. */
/**
 * Os cabeçalhos que o Chrome mandou de verdade. `headers()` do Playwright esconde os
 * `sec-*`, e há servidor que devolve 403 a quem chega sem eles. Os cookies ficam de
 * fora: são lidos na hora de baixar, porque mudam.
 */
async function cabecalhosDoNavegador(request) {
  const { cookie, ...resto } = await comTeto(request.allHeaders(), 1500, null) || request.headers();
  return resto;
}

/** O que o Chrome diria deste pedido, para um link que ele ainda não abriu. */
function cabecalhosDePlayer({ kind, url, pageUrl }) {
  let lugar = 'cross-site';
  try {
    const a = new URL(url), b = new URL(pageUrl);
    if (a.origin === b.origin) lugar = 'same-origin';
    else if (a.protocol === b.protocol && dominioBase(a.hostname) === dominioBase(b.hostname)) lugar = 'same-site';
  } catch (e) { /* sem página de origem */ }
  const direto = kind === 'VIDEO' || kind === 'AUDIO';
  return { 'sec-fetch-dest': direto ? kind.toLowerCase() : 'empty', 'sec-fetch-mode': direto ? 'no-cors' : 'cors', 'sec-fetch-site': lugar };
}

async function buildHeaders(entry) {
  const vistos = entry.headers || {};
  const player = entry.kind && !vistos['sec-fetch-dest'] ? cabecalhosDePlayer(entry) : {};
  const headers = httpLib.sanitizeHeaders({ ...player, ...vistos }, {
    'user-agent': CONFIG.realUserAgent || undefined,
    // De um player em quadro interno, a origem é o quadro, e não a página em volta
    'referer': vistos.referer || entry.pageUrl || undefined,
  });
  const cookies = await cookieHeader(entry.url.startsWith('http') ? entry.url : entry.pageUrl, entry.page);
  if (cookies) httpLib.mergeCookies(headers, cookies);
  return headers;
}

// =============================================
// UI
// =============================================

/** Avalia algo no mundo da própria página (ou de um frame dela). */
async function safeEval(page, fn, arg) {
  try {
    if (!page || (page.isClosed ? page.isClosed() : page.isDetached())) return null;
    return await page.evaluate(fn, arg);
  } catch (e) {
    // Navegar no meio de uma avaliação é rotina, não é erro
    if (!NAVEGOU.test(e.message)) debug(`evaluate falhou: ${e.message}`);
    return null;
  }
}

const NAVEGOU = /context was destroyed|cannot find context|documento trocado|because of a navigation/i;

/** Executa uma função do painel, no mundo isolado da página. */
async function uiEval(page, fn, arg) {
  const info = state.pages.get(page);
  if (!info || !info.mundo || info.travada || page.isClosed()) return null;
  try {
    return await info.mundo.executar(fn, arg);
  } catch (e) {
    if (!page.isClosed() && !NAVEGOU.test(e.message)) debug(`painel: ${e.message.split('\n')[0]}`);
    return null;
  }
}

async function injectUI(page) {
  await uiEval(page, ui.installQueue, ui.QUEUE);
  const pronto = await uiEval(page, ui.buildUI, {
    style: ui.STYLE,
    queue: ui.QUEUE,
    icons: ui.ICONS,
    kindIcons: ui.KIND_ICONS,
  });
  if (pronto) await mostrarOriginal(page);
  return pronto;
}

/** O aviso "esta guia foi redirecionada", com o botão de voltar. Some quando não há para onde. */
async function mostrarOriginal(page) {
  const info = state.pages.get(page);
  if (!info) return;
  const url = info.rastro.original;
  let nome = '';
  try {
    const u = new URL(url);
    nome = (u.hostname.replace(/^www\./, '') + decodeURIComponent(u.pathname + u.search)).replace(/\/$/, '').slice(0, 90);
  } catch (e) { nome = url; }
  await uiEval(page, ui.renderOriginal, { queue: ui.QUEUE, nome, url });
}

/** Volta à página de onde a guia foi tirada, pelo histórico se ela ainda estiver nele. */
async function voltarOriginal(page) {
  const info = state.pages.get(page);
  const url = info && info.rastro.voltar();
  if (!url) return;
  const h = info.cdp ? await comTeto(info.cdp.send('Page.getNavigationHistory'), 2000, null) : null;
  const ponto = h && h.entries.slice(0, h.currentIndex).reverse().find(e => e.url === url);
  if (ponto) {
    try { await info.cdp.send('Page.navigateToHistoryEntry', { entryId: ponto.id }); return; } catch (e) { debug(`histórico: ${e.message}`); }
  }
  await page.goto(url, { waitUntil: 'commit', timeout: 45000 }).catch(e => log(`⚠️  Não deu para voltar: ${e.message.split('\n')[0]}`, 'yellow'));
}

async function toast(page, message, type = 'info') {
  await uiEval(page, ui.showToastFn, { message, type });
}

/** Serializa uma entrada para o formato que o painel entende. */
function serialize(entry) {
  const variants = entry.variants && entry.variants.length > 1
    ? entry.variants.map((v, i) => ({ index: i, label: v.label }))
    : null;

  let buttonText = 'Baixar';
  if (entry.state === 'downloading') {
    buttonText = entry.percent > 0
      ? `${entry.percent}%`
      : (entry.processado ? `Baixando · ${entry.processado}` : 'Baixando...');
    if (entry.speedText) buttonText += ` · ${entry.speedText}`;
  }

  return {
    key: entry.key,
    title: entry.title || entry.source,
    url: entry.url,
    kind: entry.kind,
    quality: entry.quality || '',
    size: entry.totalSize ? formatBytes(entry.totalSize) : (entry.kind === 'MSE' && entry.mseBytes ? formatBytes(entry.mseBytes) : ''),
    duration: entry.duration ? formatDuration(entry.duration) : '',
    source: entry.source || '',
    secundario: Boolean(entry.secundario),
    state: entry.state || 'idle',
    percent: entry.percent || 0,
    substatus: entry.substatus || '',
    error: entry.error || '',
    position: entry.state === 'queued' ? state.queue.positionOf(entry.key) : 0,
    variants,
    buttonText,
  };
}

/** Redesenho completo — agendado com debounce para não inundar o CDP. */
function scheduleRender(page, immediate = false) {
  if (!page || page.isClosed()) return;
  const existing = state.uiTimers.get(page);
  if (existing) clearTimeout(existing);
  const delay = immediate ? 0 : 120;
  state.uiTimers.set(page, setTimeout(async () => {
    state.uiTimers.delete(page);
    const videos = mediaFor(page).map(serialize);
    const r = await uiEval(page, ui.renderList, { videos, busy: state.queue.activeCount > 0 });
    // Clique em andamento: tenta de novo já, a menos que outro redesenho tenha sido pedido
    if (r === 'ocupado' && !state.uiTimers.has(page)) scheduleRender(page);
  }, delay));
}

/** Atualização barata de progresso, limitada por tempo. */
async function pushProgress(entry) {
  const now = Date.now();
  const last = state.progressStamps.get(entry.key) || 0;
  if (now - last < CONFIG.progressThrottle) return;
  state.progressStamps.set(entry.key, now);

  let buttonText = entry.percent > 0
    ? `${entry.percent}%`
    : (entry.processado ? `Baixando · ${entry.processado}` : 'Baixando...');
  if (entry.speedText) buttonText += ` · ${entry.speedText}`;

  await uiEval(entry.page, ui.patchProgress, {
    key: entry.key,
    percent: entry.percent,
    buttonText,
    substatus: entry.substatus || '',
  });
}

// =============================================
// REGISTRO DE MÍDIA
// =============================================

/** Rótulo legível a partir do caminho de uma URL. */
function fileLabelFromUrl(url) {
  try {
    const base = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
    const semExt = base.replace(/\.[^.]+$/, '');
    return semExt.replace(/[-_]+/g, ' ').trim().slice(0, 90) || null;
  } catch (e) {
    return null;
  }
}

function registerMedia(page, data) {
  if (!page || page.isClosed()) return null;
  const { kind, url } = data;
  if (!url) return null;

  const pageId = pageIdOf(page);
  const key = mediaKey(pageId, kind, url);
  const existing = state.media.get(key);

  if (existing) {
    // Enriquece o que já temos: headers reais e tamanho valem mais que heurística
    existing.lastSeen = Date.now();
    existing.deOutraPagina = false;
    if (data.headers && Object.keys(data.headers).length > Object.keys(existing.headers || {}).length) {
      existing.headers = data.headers;
    }
    if (data.url && data.url !== existing.url && data.url.startsWith('http')) existing.url = data.url;
    if (data.totalSize && data.totalSize > (existing.totalSize || 0)) existing.totalSize = data.totalSize;
    if (data.quality && !existing.quality) existing.quality = data.quality;
    if (data.container && !existing.container) existing.container = data.container;
    if (data.duration && !existing.duration) existing.duration = data.duration;
    // Visto também na própria página: não é (só) coisa de anúncio
    if (data.moldura !== undefined && existing.moldura !== '') existing.moldura = data.moldura;
    scheduleRender(page);
    return existing;
  }

  // Teto por aba: se uma chave escapar da normalização, o painel não pode virar
  // uma lista infinita da mesma mídia. Descarta o mais antigo que estiver ocioso.
  const daPagina = [];
  for (const [k, e] of state.media) if (e.page === page) daPagina.push([k, e]);
  if (daPagina.length >= MAX_MIDIAS_POR_PAGINA) {
    const descartaveis = daPagina
      .filter(([, e]) => e.state === 'idle' || e.state === 'error')
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    if (!descartaveis.length) return null;                 // tudo ocupado: não engole mais
    const [chaveVelha] = descartaveis[0];
    state.media.delete(chaveVelha);
    state.progressStamps.delete(chaveVelha);
    debug(`teto de ${MAX_MIDIAS_POR_PAGINA} mídias na aba: descartada a mais antiga`);
  }

  const pageUrl = data.pageUrl || page.url();
  const entry = {
    key,
    kind,
    url,
    headers: data.headers || {},
    source: data.source || detect.sourceName(pageUrl),
    pageUrl,
    page,
    title: data.title || '',
    quality: data.quality || '',
    container: data.container || '',
    totalSize: data.totalSize || 0,
    duration: data.duration || 0,
    variants: null,
    vivo: data.vivo || 0,
    moldura: data.moldura,       // 'pequena' = veio de um iframe com tamanho de anúncio
    state: 'idle',
    percent: 0,
    substatus: '',
    error: '',
    origin: data.origin || 'rede',
    createdAt: Date.now(),
    lastSeen: Date.now(),
  };

  state.media.set(key, entry);

  const icon = { HLS: '📡', DASH: '📡', VIDEO: '🎬', AUDIO: '🎵', SUBTITLE: '💬', MSE: '🎥', REC: '🔴' }[kind] || '🎬';
  log(`${icon} ${kind}${entry.quality ? ' ' + entry.quality : ''} de ${entry.source} (${entry.origin})`, 'green');

  // Título da página em background — page.title() é async e não pode bloquear o registro
  // URL colada à mão não deve herdar o título da página: com vários itens da
  // mesma aba, todos ficariam com o mesmo nome e ninguém distingue qual é qual.
  if (entry.origin === 'manual') {
    entry.title = fileLabelFromUrl(url) || entry.source;
  } else {
    page.title().then(t => {
      if (t && !entry.title) { entry.title = t; scheduleRender(page); }
    }).catch(() => {});
  }

  mediaFor(page);                                    // atualiza o que é secundário
  if (!entry.secundario) toast(page, `${kind} capturado: ${entry.quality || entry.source}`, 'success');
  scheduleRender(page, true);

  // Enriquecimento em background
  const aindaVale = () => state.media.get(key) === entry && !page.isClosed();
  if (kind === 'HLS' || kind === 'DASH') enriquecer(() => aindaVale() && enrichManifest(entry));
  else if ((kind === 'VIDEO' || kind === 'AUDIO') && !entry.totalSize) enriquecer(() => aindaVale() && enrichSize(entry));

  return entry;
}

/** Lê o manifest para descobrir qualidades disponíveis e duração. */
async function enrichManifest(entry) {
  try {
    const headers = await buildHeaders(entry);
    const resolved = await streamDl.resolveStream(entry.url, headers, {
      quality: CONFIG.quality,
      baseUrl: entry.pageUrl,
    });

    const videos = (resolved.allVariants || []).filter(v => v.type === 'VIDEO');
    if (videos.length) {
      const sorted = manifestLib.sortVariants(videos);
      entry.variants = sorted.map(v => ({ label: manifestLib.variantLabel(v), uri: v.uri }));
      entry.quality = manifestLib.variantLabel(sorted[0]).split(' ')[0];
    } else if (resolved.chosen) {
      entry.quality = manifestLib.variantLabel(resolved.chosen).split(' ')[0];
    }
    if (resolved.duration) entry.duration = resolved.duration;
    if (resolved.isLive) entry.substatus = '🔴 ao vivo';
    if (resolved.audioUri) entry.hasSeparateAudio = true;

    // As qualidades já estão no seletor deste item: soltas na lista, só repetem
    const info = state.pages.get(entry.page);
    if (info && videos.length && entry.url.startsWith('http')) {
      lembrar(info.variantes, resolved.allVariants.filter(v => v.uri).map(v => urlEstavel(v.uri)));
      for (const [k, e] of state.media) {
        if (e !== entry && e.page === entry.page && e.kind === entry.kind && e.state === 'idle' && e.origin !== 'manual'
            && info.variantes.has(urlEstavel(e.url))) state.media.delete(k);
      }
    }

    // O mesmo stream costuma ser visto duas vezes: pela rede e pelo proxy de Blob.
    // Se dois registros resolvem para a mesma playlist de mídia, mantém o que tem
    // URL http (o de data: depende de reescrever URIs relativas).
    if (resolved.videoUri) {
      entry.streamId = resolved.videoUri;
      for (const [otherKey, other] of state.media) {
        if (other === entry || other.page !== entry.page) continue;
        if (other.streamId !== entry.streamId) continue;
        if (other.state !== 'idle') continue;
        const entryIsHttp = entry.url.startsWith('http');
        const otherIsHttp = other.url.startsWith('http');
        if (otherIsHttp && !entryIsHttp) { state.media.delete(entry.key); debug(`duplicata descartada: ${entry.key}`); return; }
        if (entryIsHttp && !otherIsHttp) { state.media.delete(otherKey); debug(`duplicata descartada: ${otherKey}`); }
      }
    }

    debug(`manifest lido: ${entry.key} — ${videos.length} variantes, ${Math.round(resolved.duration)}s`);
    scheduleRender(entry.page);
  } catch (e) {
    debug(`enrichManifest falhou para ${entry.url}: ${e.message}`);
    // Link achado no código da página, que o navegador nunca chegou a abrir, e o
    // servidor diz que não existe: só ocuparia lugar na lista.
    if (/HTTP (404|410)\b/.test(e.message) && entry.origin !== 'rede' && entry.origin !== 'manual' && entry.state === 'idle') {
      const info = state.pages.get(entry.page);
      if (info) lembrar(info.mortos, [entry.url]);
      if (state.media.get(entry.key) === entry) state.media.delete(entry.key);
      scheduleRender(entry.page);
    }
  }
}

/** Guarda num Set com teto, descartando os mais antigos. */
function lembrar(conjunto, valores, teto = 5000) {
  for (const v of valores) conjunto.add(v);
  for (const v of conjunto) { if (conjunto.size <= teto) break; conjunto.delete(v); }
}

/**
 * Anota os pedaços de um stream. Em fMP4 eles se chamam `.mp4` e vêm como
 * `video/mp4`: sem isso, uma transmissão enche a lista de "vídeos" de 2 segundos.
 */
function anotarPedacos(page, url, texto) {
  const info = state.pages.get(page);
  if (!info) return;
  const m = manifestLib.parseManifest(texto, url);
  const listas = m.format === 'hls' ? [m.segments] : (m.variants || []).map(v => v.segments || []);
  const pedacos = [];
  for (const segs of listas) {
    // Um arquivo só, ou trechos de um mesmo arquivo: ele é o vídeo inteiro
    if (segs.length < 2 && !m.isLive) continue;
    for (const s of segs) {
      if (s.uri && !s.byterange && !s.range) pedacos.push(s.uri);
      if (s.map && s.map.uri && !s.map.byterange) pedacos.push(s.map.uri);
    }
  }
  if (!pedacos.length) return;
  lembrar(info.pedacos, pedacos);
  let mudou = false;
  for (const [k, e] of state.media) {
    if (e.page === page && (e.kind === 'VIDEO' || e.kind === 'AUDIO') && e.state === 'idle' && info.pedacos.has(e.url)) {
      state.media.delete(k);
      mudou = true;
    }
  }
  if (mudou) scheduleRender(page);
}

/** Mídia que já está representada por outro item, ou que não existe mais. */
function jaRepresentada(page, kind, url) {
  const info = state.pages.get(page);
  if (!info) return false;
  if (info.mortos.has(url)) return true;
  if (kind === 'HLS' || kind === 'DASH') return info.variantes.has(urlEstavel(url));
  return info.pedacos.has(url);
}

/** 'pequena' quando o iframe tem tamanho de anúncio; '' quando é player ou a própria página. */
async function molduraDe(page, frame) {
  for (let f = frame; f && f !== page.mainFrame(); f = f.parentFrame()) {
    const caixa = await comTeto(f.frameElement().then(el => el.boundingBox().finally(() => el.dispose().catch(() => {}))), 1500, null);
    if (caixa && caixaDeAnuncio(caixa.width, caixa.height)) return 'pequena';
  }
  return '';
}

/** Descobre o tamanho de um arquivo detectado pelos interceptadores. */
async function enrichSize(entry) {
  try {
    const headers = await buildHeaders(entry);
    const probe = await httpLib.probe(entry.url, headers, { timeout: 12000 });
    if (probe.totalSize) {
      entry.totalSize = probe.totalSize;
      scheduleRender(entry.page);
    }
    // Muitos sites liberam as qualidades baixas e guardam a maior para quem tem conta
    if (/^text\/html/.test(probe.contentType || '') && /\/(log-?in|sign-?in|entrar|account)\b/i.test(probe.finalUrl || '') && entry.state === 'idle') {
      entry.substatus = 'O site pede login para esta qualidade';
      scheduleRender(entry.page);
    } else if (probe.ok && entry.state === 'idle' && entry.origin !== 'rede' && entry.origin !== 'manual'
        && (/^(image|text)\//.test(probe.contentType || '') || (probe.totalSize > 0 && probe.totalSize < 2048))) {
      // Endereço de fachada no código da página: responde uma imagem, um texto ou quase nada
      const info = state.pages.get(entry.page);
      if (info) lembrar(info.mortos, [entry.url]);
      if (state.media.get(entry.key) === entry) state.media.delete(entry.key);
      scheduleRender(entry.page);
      return;
    }
    // Link do código da página que responde uma página de recusa: costuma ser o endereço do
    // servidor de arquivos, e não o vídeo. Fica guardado, mas não disputa com o de verdade
    entry.recusado = (probe.status === 401 || probe.status === 403) && /^text\/html/.test(probe.contentType || '') && entry.origin !== 'rede' && entry.origin !== 'manual';
    if (entry.recusado) scheduleRender(entry.page);
    if (probe.contentType && probe.contentType.startsWith('audio/') && entry.kind === 'VIDEO') {
      entry.kind = 'AUDIO';
      entry.container = detect.mimeToExt(probe.contentType);
      scheduleRender(entry.page);
    }
  } catch (e) {
    debug(`enrichSize falhou: ${e.message}`);
  }
}

// =============================================
// CAPTURA VIA REDE
// =============================================

/** Só a referência: o conteúdo continua no navegador até alguém pedir. */
function guardarResposta(page, url, response) {
  const info = state.pages.get(page);
  if (!info || info.respostas.has(url) || !/^https?:/i.test(url)) return;
  info.respostas.set(url, response);
  if (info.respostas.size > 1500) info.respostas.delete(info.respostas.keys().next().value);
}

/**
 * Player que pergunta à API do site onde está o vídeo: a resposta traz todas as
 * qualidades, e chega antes de alguém apertar o play.
 */
async function lerJson(page, response, url, aindaVale) {
  if (parseInt(response.headers()['content-length'] || '0', 10) > 3 * 1024 * 1024) return;
  if (detect.isAdOrTracker(url)) return;
  const texto = await comTeto(response.text(), 8000, '');
  if (!/\.(m3u8|mpd|mp4|webm|m4a|mp3)/i.test(texto)) return;
  const achados = detect.midiasNoTexto(texto);
  // Uma lista enorme é o catálogo do site, não o vídeo desta página
  if (achados.length > MAX_MIDIAS_POR_PAGINA / 2) return;
  if (!aindaVale()) return;
  for (const u of achados) await handleDetected(page, 'json', u, page.url(), null);
}

async function handleResponse(page, response) {
  try {
    if (page.isClosed()) return;
    const status = response.status();
    if (status !== 200 && status !== 206) return;

    const url = response.url();
    // A leitura leva um tempo, e a guia pode ter mudado de página enquanto isso
    const daGuia = state.pages.get(page);
    const documento = daGuia && daGuia.documento, abrindo = response.request().isNavigationRequest();
    const aindaVale = () => abrindo || !daGuia || daGuia.documento === documento;
    if (response.request().resourceType() === 'image') guardarResposta(page, url, response);
    const headers = response.headers();
    const hit = detect.classify(url, headers);
    if (!hit) {
      if (/^application\/([\w.+-]*\+)?json\b/i.test(headers['content-type'] || '')) await lerJson(page, response, url, aindaVale);
      return;
    }

    // Segmentos avisam que existe um stream, mas o manifest é o que interessa
    if (hit.kind === 'SEGMENT') return;

    const contentRange = headers['content-range'] || '';
    const rangeMatch = contentRange.match(/bytes \d+-\d+\/(\d+)/);
    const totalSize = rangeMatch
      ? parseInt(rangeMatch[1], 10)
      : parseInt(headers['content-length'] || '0', 10);

    const minimo = { VIDEO: CONFIG.minVideoSize, AUDIO: CONFIG.minAudioSize }[hit.kind] || 0;
    if (totalSize > 0 && totalSize < minimo) return;

    const isManifest = hit.kind === 'HLS' || hit.kind === 'DASH';
    const info = state.pages.get(page);
    if (!info) return;
    info.mortos.delete(url);                      // respondeu agora: existe
    if (isManifest) {
      const leitura = comTeto(response.text().then(t => anotarPedacos(page, url, t)), 5000, null);
      info.lendo.add(leitura);
      leitura.finally(() => info.lendo.delete(leitura));
    } else if (info.lendo.size) {
      await Promise.all(info.lendo);            // a playlist diz se isto é só um pedaço
    }
    if (hit.kind === 'SUBTITLE' && /#xywh=/.test(await comTeto(response.text(), 5000, ''))) {
      // Não é legenda: são as miniaturas que aparecem ao passar o mouse na barra de tempo
      lembrar(info.pedacos, [url]);
      state.media.delete(mediaKey(info.id, 'SUBTITLE', url));
      scheduleRender(page);
      return;
    }
    if (jaRepresentada(page, hit.kind, url)) return;

    let moldura = '';
    try {
      const frame = response.frame();
      const conhecido = state.media.get(mediaKey(info.id, hit.kind, url));
      if (frame !== page.mainFrame()) moldura = conhecido && conhecido.moldura !== undefined ? conhecido.moldura : await molduraDe(page, frame);
    } catch (e) { moldura = undefined; /* service worker: não tem frame */ }

    if (!aindaVale()) return;
    registerMedia(page, {
      kind: hit.kind,
      url,
      headers: await cabecalhosDoNavegador(response.request()),
      quality: detect.qualityFromUrl(url) || '',
      container: hit.container,
      // O content-length de um manifest é o tamanho do texto, não do vídeo
      totalSize: isManifest ? 0 : totalSize,
      moldura,
      origin: 'rede',
    });
  } catch (e) {
    // Respostas de páginas que fecharam falham silenciosamente — não é erro
    debug(`handleResponse: ${e.message}`);
  }
}

// =============================================
// CAPTURA VIA INTERCEPTADORES DA PÁGINA
// =============================================

async function handleDetected(page, type, url, pageUrl, meta) {
  try {
    if (page.isClosed() || !url) return;

    const baseHeaders = {
      'user-agent': CONFIG.realUserAgent || httpLib.DEFAULT_UA,
      'referer': pageUrl || page.url(),
    };

    // Manifest embutido num Blob → chega como data: URL
    if (type.includes('mpegurl') || type.includes('x-mpegurl')) {
      registerMedia(page, { kind: 'HLS', url, headers: baseHeaders, pageUrl, origin: 'blob' });
      return;
    }
    if (type.includes('dash+xml')) {
      registerMedia(page, { kind: 'DASH', url, headers: baseHeaders, pageUrl, origin: 'blob' });
      return;
    }

    if (type === 'mse-detected') {
      if (!CONFIG.mseCapture) return;
      const key = mediaKey(pageIdOf(page), 'MSE', 'mse://' + (pageUrl || page.url()));
      // O gravador só entrega o vídeo atual: numa SPA, o item do vídeo anterior
      // baixaria este, com o título errado.
      for (const [outra, e] of state.media) {
        if (e.page === page && e.kind === 'MSE' && outra !== key && (e.state === 'idle' || e.state === 'error')) state.media.delete(outra);
      }
      if (!state.media.has(key)) {
        registerMedia(page, {
          kind: 'MSE',
          url: 'mse://' + (pageUrl || page.url()),
          headers: baseHeaders,
          pageUrl,
          origin: 'MediaSource',
        });
      }
      return;
    }

    if (type === 'subtitle') {
      if (!CONFIG.captureSubtitles || !url.startsWith('http') || jaRepresentada(page, 'SUBTITLE', url)) return;
      registerMedia(page, {
        kind: 'SUBTITLE', url, headers: baseHeaders, pageUrl,
        quality: (meta && meta.lang) || '', container: (url.match(/\.(vtt|srt|ass|ssa)/i) || [])[1] || 'vtt',
        origin: 'faixa',
      });
      return;
    }

    if (type === 'blob-media') {
      const mime = String((meta && meta.mime) || '');
      const kind = mime.startsWith('audio/') ? 'AUDIO' : 'VIDEO';
      if (kind === 'AUDIO' && !CONFIG.captureAudio) return;
      // O site baixou o arquivo e o embrulhou num Blob: é o mesmo que a rede já mostrou
      const size = (meta && meta.size) || 0;
      for (const [, e] of state.media) if (e.page === page && e.kind === kind && e.url.startsWith('http') && e.totalSize === size) return;
      registerMedia(page, {
        kind, url, headers: baseHeaders, pageUrl, container: detect.mimeToExt(mime), totalSize: size, origin: 'blob',
      });
      return;
    }

    if (type === 'ao-vivo') {
      registerMedia(page, { kind: 'REC', url: `aovivo://${(meta && meta.id) || 0}/${pageUrl}`, headers: baseHeaders, pageUrl, vivo: meta && meta.id, origin: 'ao vivo' });
      return;
    }

    if (type === 'poster') return;

    if (!url.startsWith('http')) return;

    const hit = detect.classify(url, {}, { trustHeuristic: true });
    if (!hit || hit.kind === 'SEGMENT' || jaRepresentada(page, hit.kind, url)) return;

    // A página avisa do pedaço alguns milésimos antes de a playlist que o lista acabar
    // de ser lida. Sem esperar, uma câmera ao vivo põe e tira um "vídeo" a cada 2 s.
    if ((hit.kind === 'VIDEO' || hit.kind === 'AUDIO') && type !== 'json' && !state.media.has(mediaKey(pageIdOf(page), hit.kind, url))) {
      const info = state.pages.get(page), documento = info && info.documento;
      await new Promise(r => setTimeout(r, ESPERA_PLAYLIST));
      if (!info || !state.pages.has(page)) return;          // a aba fechou enquanto isso
      if (info.lendo.size) await Promise.all(info.lendo);
      if (page.isClosed() || info.documento !== documento || jaRepresentada(page, hit.kind, url)) return;
    }

    registerMedia(page, {
      kind: hit.kind,
      url,
      headers: baseHeaders,
      pageUrl,
      quality: detect.qualityFromUrl(url) || '',
      container: hit.container,
      // transferSize de um manifest é o tamanho do texto, não do vídeo
      totalSize: (hit.kind === 'HLS' || hit.kind === 'DASH') ? 0 : ((meta && meta.size) || 0),
      origin: { 'player': 'player', 'inline-script': 'script', 'page-link': 'link', 'source-element': 'DOM', 'video-src': 'DOM' }[type] || type,
    });
  } catch (e) {
    logError('handleDetected', e);
  }
}

// =============================================
// AÇÕES VINDAS DO PAINEL
// =============================================

async function handleAction(page, action) {
  if (!action || !action.action) return;

  if (action.action === 'download') {
    const entry = state.media.get(action.key);
    if (!entry) return;
    if (entry.state === 'downloading' || entry.state === 'queued') return;
    entry.variantIndex = action.variant !== null && action.variant !== undefined ? parseInt(action.variant, 10) : null;
    enqueueDownload(entry);
    return;
  }

  if (action.action === 'cancel') {
    const entry = state.media.get(action.key);
    if (!entry) return;
    if (state.queue.cancel(action.key)) {
      entry.substatus = 'cancelando...';
      await toast(page, 'Cancelando download...', 'info');
      scheduleRender(page, true);
    }
    return;
  }

  if (action.action === 'voltar-original') { await voltarOriginal(page); return; }
  if (action.action === 'dispensar-original') {
    const info = state.pages.get(page);
    if (info) info.rastro.esquecer();
    await mostrarOriginal(page);
    return;
  }

  if (action.action === 'open-images') {
    await procurarImagens(page);
    return;
  }

  if (action.action === 'download-images') {
    baixarImagens(page, Array.isArray(action.urls) ? action.urls : []);
    return;
  }

  if (action.action === 'cancel-images') {
    state.queue.cancel(`imagens|${pageIdOf(page)}`);
    return;
  }

  if (action.action === 'open-sessions') {
    await pushSessions(page);
    return;
  }

  if (action.action === 'save-session') {
    await salvarSessaoAtual(page);
    await pushSessions(page);
    return;
  }

  if (action.action === 'restore-session') {
    const modos = ['adicionar', 'nova-janela', 'substituir'];
    const modo = modos.includes(action.modo) ? action.modo : 'adicionar';
    await restaurarSessao(action.id, page, Array.isArray(action.urls) ? action.urls : null, modo);
    return;
  }

  if (action.action === 'update-session') {
    await atualizarSessao(action.id, page);
    await pushSessions(page);
    return;
  }

  if (action.action === 'remove-tab') {
    const r = sessionsLib.removeTab(action.id, action.url);
    if (!r.ok) {
      await toast(page, r.erro, 'error');
    } else if (r.esvaziou) {
      // Tirar a última aba apaga a sessão — isso não pode acontecer em silêncio
      log(`Sessão "${r.sessao.name}" ficou sem abas e foi removida`, 'yellow');
      await toast(page, `"${r.sessao.name}" ficou sem abas e foi removida`, 'info');
    } else {
      log(`Aba removida de "${r.sessao.name}" (${r.sessao.tabCount} restantes)`, 'gray');
    }
    await pushSessions(page);
    return;
  }

  if (action.action === 'open-tab') {
    const url = String(action.url || '');
    if (!/^https?:\/\//i.test(url)) return;
    if (!state.browser) { await toast(page, 'Abra o navegador primeiro', 'error'); return; }
    try {
      const ctx = state.browser.contexts()[0];
      const nova = await ctx.newPage();
      // Sem esperar o load: a aba abre e carrega no seu tempo
      nova.goto(url, { waitUntil: 'commit', timeout: 20000 }).catch(() => {});
    } catch (e) {
      logError('openTab', e);
      await toast(page, 'Não foi possível abrir a aba', 'error');
    }
    return;
  }

  if (action.action === 'delete-session') {
    const r = sessionsLib.remove(action.id);
    if (!r.ok) await toast(page, r.erro, 'error');
    await pushSessions(page);
    return;
  }

  if (action.action === 'rename-session') {
    const r = sessionsLib.rename(action.id, action.value);
    if (!r.ok) await toast(page, r.erro, 'error');
    await pushSessions(page);
    return;
  }

  if (action.action === 'import-sessions') {
    // Diálogo nativo pode ficar aberto minutos — segue fora do polling
    folderLib.pickFiles({ titulo: 'Escolha os backups de sessão (.json)' })
      .then(async caminhos => {
        if (!caminhos || !caminhos.length) { await pushSessions(page); return; }
        const r = sessionsLib.importFiles(caminhos, { incluirHistorico: Boolean(action.incluirHistorico) });

        const partes = [];
        if (r.importadas) partes.push(`${r.importadas} sessão(ões) importada(s)`);
        if (r.duplicadas) partes.push(`${r.duplicadas} já existia(m)`);
        if (r.absorvidas) partes.push(`${r.absorvidas} consolidada(s) antes`);
        if (!partes.length) partes.push('Nada novo para importar');
        const resumo = partes.join(', ');

        log(`Importação: ${resumo} (${r.arquivos} arquivo(s), ${r.abas} abas)`, 'green');
        if (r.historicoIgnorado) {
          log(`   ${r.historicoIgnorado} instantâneo(s) automático(s) ignorado(s) — marque a opção no painel para incluí-los.`, 'gray');
        }
        for (const e of r.erros) log(`   ⚠️  ${e}`, 'yellow');

        await pushSessions(page);
        await toast(page, resumo, r.erros.length && !r.importadas ? 'error' : 'success');
        if (r.historicoIgnorado) {
          await toast(page, `${r.historicoIgnorado} instantâneos automáticos ficaram de fora`, 'info');
        }
        if (r.erros.length) await toast(page, `${r.erros.length} arquivo(s) com problema — veja o log`, 'error');
      })
      .catch(async err => {
        logError('importSessions', err);
        await toast(page, 'Não foi possível abrir o seletor de arquivos', 'error');
      });
    return;
  }

  if (action.action === 'consolidate-sessions') {
    const r = sessionsLib.consolidate();
    await pushSessions(page);
    if (r.erro) { await toast(page, r.erro, 'error'); return; }
    await toast(
      page,
      r.removidas
        ? `${r.removidas} sessão(ões) redundante(s) absorvida(s) — restam ${r.restantes}`
        : 'Nenhuma sessão redundante encontrada',
      r.removidas ? 'success' : 'info'
    );
    if (r.removidas) log(`Consolidação: ${r.removidas} removida(s), ${r.restantes} restante(s)`, 'green');
    return;
  }

  if (action.action === 'open-settings') {
    await pushSettings(page);
    return;
  }

  if (action.action === 'open-folder') {
    ensureDirs();
    openInExplorer(path.resolve(CONFIG.outputDir));
    return;
  }

  if (action.action === 'abrir-treino') {
    // Abre no navegador padrão da pessoa, à parte: lá nada é escondido
    spawn(process.execPath, [path.join(__dirname, 'treino.js')], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    await toast(page, 'Abrindo o treino dos gestos no seu navegador padrão', 'info');
    return;
  }

  if (action.action === 'proxy-site') { await abrirPeloProxy(page, true); return; }

  if (action.action === 'proxy-tirar') {
    const site = String(action.site || '');
    saveConfig({ proxySites: CONFIG.proxySites.filter(s => s !== site) });
    atualizarRota();
    rota.derrubar(site);
    await pushSettings(page);
    await toast(page, `${site} volta a abrir pelo seu IP normal`, 'success');
    return;
  }

  if (action.action === 'proxy-remover' || action.action === 'proxy-primeiro') {
    const lista = listaDeProxies();
    const este = lista.find(t => idDe(lerProxy(t)) === action.id);
    if (!este) { await pushSettings(page); return; }
    const resto = lista.filter(t => t !== este);
    guardarProxies(action.action === 'proxy-primeiro' ? [este, ...resto] : resto);
    for (const site of CONFIG.proxySites) rota.derrubar(site);
    await pushSettings(page);
    await toast(page, action.action === 'proxy-primeiro' ? 'Esse proxy passa a ser o primeiro'
      : resto.length ? 'Proxy removido' : 'Proxy removido: tudo abre pelo seu IP normal', 'success');
    return;
  }

  if (action.action === 'proxy-preferir') {
    const site = String(action.site || ''), id = String(action.id || '');
    if (!CONFIG.proxySites.includes(site) || (id && !rota.proxies.some(p => p.id === id))) return;
    const { [site]: _, ...outros } = CONFIG.proxyPorSite;
    saveConfig({ proxyPorSite: id ? { ...outros, [site]: id } : outros });
    atualizarRota();
    rota.derrubar(site);
    await pushSettings(page);
    await toast(page, `${site}: vale a partir da próxima página`, 'success');
    return;
  }

  if (action.action === 'proxy-colar') {
    // Quem compra vários recebe uma lista, um por linha
    const copiado = await folderLib.textoCopiado().catch(() => null);
    const novos = [...new Set(String(copiado || '').split(/[\s,;]+/))].filter(lerProxy).slice(0, 50);
    if (!novos.length) {
      await pushSettings(page);
      await toast(page, 'O que está copiado não é um endereço de proxy. Copie algo como usuario:senha@endereco:porta', 'error');
      return;
    }
    await toast(page, novos.length > 1 ? `Testando ${novos.length} proxies...` : 'Testando o proxy...', 'info');
    const testes = await Promise.all(novos.map(conferirProxy));
    const bons = testes.filter(t => !t.falha).map(t => t.endereco);
    if (!bons.length) {
      await pushSettings(page);
      await toast(page, novos.length > 1 ? `Nenhum dos ${novos.length} funcionou: ${testes[0].falha}` : `Esse proxy não funcionou e não foi salvo: ${testes[0].falha}`, 'error');
      return;
    }
    // O mesmo proxy com senha nova substitui o antigo, no mesmo lugar da fila
    const ids = new Map(bons.map(t => [idDe(lerProxy(t)), t]));
    const lista = listaDeProxies().map(t => { const id = idDe(lerProxy(t)); const novo = ids.get(id); ids.delete(id); return novo || t; });
    guardarProxies([...lista, ...ids.values()]);
    for (const t of bons) log(`configuração: proxy adicionado ${mascarar(t)}`, 'gray');
    await conferirSaida();
    await pushSettings(page);
    const ruins = novos.length - bons.length;
    await toast(page, `${bons.length > 1 ? bons.length + ' proxies salvos' : 'Proxy salvo'}${ruins ? `, ${ruins} não funcionou e ficou de fora` : ''}`
      + (rota.atendidos ? '' : '. Feche o navegador e abra de novo pelo GrabAnything para valer'), 'success');
    return;
  }

  if (action.action === 'pick-folder') {
    // Diálogo nativo pode ficar aberto minutos — não pode travar o polling.
    folderLib.pickFolder(CONFIG.outputDir)
      .then(async escolhida => {
        if (!escolhida) { await pushSettings(page); return; }
        await applyConfig(page, 'outputDir', escolhida);
      })
      .catch(async err => {
        logError('pickFolder', err);
        await pushSettings(page, 'Não foi possível abrir o seletor de pastas.');
      });
    return;
  }

  if (action.action === 'set-config') {
    await applyConfig(page, action.key, action.value);
    return;
  }

  if (action.action === 'panico-nivel') {
    const nivel = gestos.NIVEIS[action.nivel];
    if (!nivel) return;
    saveConfig({ ...nivel });
    vigia.atualizarGestos();
    await pushSettings(page);
    return;
  }

  if (action.action === 'add-url') {
    const raw = String(action.value || '').trim();
    if (!/^https?:\/\//i.test(raw)) {
      await toast(page, 'Informe uma URL http(s) completa', 'error');
      return;
    }
    const hit = detect.classify(raw, {}, { trustHeuristic: true }) || { kind: 'VIDEO', container: '' };
    const entry = registerMedia(page, {
      kind: hit.kind === 'SEGMENT' ? 'VIDEO' : hit.kind,
      url: raw,
      headers: { 'user-agent': CONFIG.realUserAgent || httpLib.DEFAULT_UA, 'referer': page.url() },
      quality: detect.qualityFromUrl(raw) || '',
      container: hit.container,
      origin: 'manual',
    });
    if (entry) await toast(page, 'URL adicionada à lista', 'success');
  }
}

// =============================================
// PROXY SÓ PARA OS SITES QUE PEDEM VERIFICAÇÃO
// =============================================

const rota = new Rota();
const semProxyAvisado = new Set();     // sites sobre os quais a pessoa já foi avisada
const tentadosPorSite = new Map();     // site -> ids dos proxies em que ele continuou bloqueado

rota.aoTrocar = (caiu, assumiu) => {
  log(`⚠️  O proxy ${caiu.host} não respondeu (${caiu.motivo}). Usando ${assumiu.host}`, 'yellow');
};

/** Os endereços salvos, sem repetir. `proxy` é a forma antiga, de um só. */
function listaDeProxies() {
  const vistos = new Set();
  return [CONFIG.proxy, ...CONFIG.proxies].filter(t => {
    const p = lerProxy(t);
    if (!p || vistos.has(idDe(p))) return false;
    vistos.add(idDe(p));
    return true;
  });
}

function guardarProxies(lista) {
  const ids = new Set(lista.map(t => idDe(lerProxy(t))));
  saveConfig({
    proxy: null, proxies: lista,
    proxyPorSite: Object.fromEntries(Object.entries(CONFIG.proxyPorSite).filter(([, id]) => ids.has(id))),
  });
  tentadosPorSite.clear();
  atualizarRota();
}

/** Descobre de que país cada proxy sai, e quais não respondem. */
async function conferirSaida() {
  await Promise.all(rota.proxies.map(async p => {
    if (p.saida) return;
    p.saida = await rota.saida(p);
    if (p.saida) { log(`   🌎 ${p.host} sai por: ${p.saida.pais}${p.saida.cidade ? ' (' + p.saida.cidade + ')' : ''}`, 'gray'); return; }
    const falha = await rota.testar('www.google.com', 443, p);
    if (falha) { rota.falhou(p, new Error(falha)); log(`⚠️  O proxy ${p.host} não está funcionando: ${falha}`, 'yellow'); }
  }));
}

/**
 * Fuso da aba igual ao do lugar por onde ela sai. Um site que compara o relógio do
 * navegador com o IP continuaria vendo o Brasil.
 */
function alinharFuso(info) {
  const fuso = info.proxy && info.proxy.saida ? info.proxy.saida.fuso : '';
  if (!info.cdp || (info.fuso || '') === fuso) return;
  info.fuso = fuso;
  info.cdp.send('Emulation.setTimezoneOverride', { timezoneId: fuso }).catch(e => debug(`fuso: ${e.message}`));
}

function atualizarRota() {
  rota.definir({ proxies: listaDeProxies(), sites: CONFIG.proxySites, porSite: CONFIG.proxyPorSite });
}

/**
 * O endereço quase sempre vem sem dizer se é HTTP ou SOCKS5, e no tipo errado o proxy
 * só responde um erro sem sentido. Tenta os dois e fica com o que funcionar.
 */
async function conferirProxy(texto) {
  const p = lerProxy(texto);
  const tipos = /:\/\//.test(texto) ? [p.tipo] : ['http', 'socks5'];
  const falhas = [];
  for (const tipo of tipos) {
    const teste = new Rota();
    const endereco = montar({ ...p, tipo });
    teste.definir({ proxies: [endereco] });
    const falha = await teste.testar('www.google.com', 443);
    if (!falha) return { endereco, falha: '' };
    falhas.push(falha);
  }
  return { endereco: '', falha: falhas[0] };
}

/** Domínio do site, ou '' para o que não é site público (IP, localhost, chrome://). */
function siteDe(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return '';
    const base = dominioBase(u.hostname);
    return /[a-z]/i.test(base) && base.includes('.') && !base.startsWith('[') ? base : '';
  } catch (e) {
    return '';
  }
}

/**
 * De que site é esta aba, e que endereço a pessoa quis abrir. O caminho até aqui
 * pode ter passado por um buscador (não é o site) ou terminado na empresa que
 * confere a idade (também não é).
 */
function destinoDaAba(page) {
  const info = state.pages.get(page);
  // A verificação pode ter levado a uma página genérica, que não diz mais o que era
  const perdida = info && info.rastro.modo === 'verificacao' ? [info.rastro.original] : [];
  const caminho = [...perdida, ...((info && info.caminho) || []), page.url()];
  const principal = siteDe(caminho.filter(u => !verificacao.ehConferente(u)).pop() || '');
  if (!principal) return null;
  // redtube.com leva a redtube.com.br: é o mesmo site em dois domínios
  const nome = principal.split('.')[0];
  const sites = [...new Set(caminho.map(siteDe).filter(s => s && s.split('.')[0] === nome))];
  return { sites, principal, url: caminho.find(u => sites.includes(siteDe(u)) && !verificacao.ehDesvio(u)) || `https://${principal}/` };
}

/** Apaga os cookies de um site só. Os dos outros nem são tocados. */
async function limparCookiesDe(info, sites) {
  const { cookies } = await info.cdp.send('Storage.getCookies', info.anonima ? { browserContextId: info.contexto } : {});
  const deles = cookies.filter(c => sites.includes(dominioBase(c.domain.replace(/^\./, ''))));
  for (const c of deles) {
    await info.cdp.send('Network.deleteCookies', {
      name: c.name, domain: c.domain, path: c.path, ...(c.partitionKey && { partitionKey: c.partitionKey }),
    });
  }
  return deles.length;
}

/** Passa o site desta aba para o proxy: confere o proxy, limpa os cookies dele e recarrega. */
async function abrirPeloProxy(page, pedido) {
  const info = state.pages.get(page);
  const destino = destinoDaAba(page);
  if (!info || !info.cdp || !destino) return;
  const { sites, principal, url } = destino;

  if (!rota.proxies.length) {
    if (pedido || !semProxyAvisado.has(principal)) {
      semProxyAvisado.add(principal);
      await toast(page, 'Este site pede verificação. Para abri-lo por um proxy, configure o endereço na engrenagem', 'info');
    }
    return;
  }
  if (!rota.atendidos) {
    await toast(page, 'Feche o navegador e abra de novo pelo GrabAnything para o proxy valer', 'info');
    return;
  }

  // Antes de mexer em qualquer coisa: com o proxy fora do ar, a pessoa perderia
  // o login e ficaria sem o site
  const { hostname, port, protocol } = new URL(url);
  await toast(page, `Abrindo ${principal} pelo proxy...`, 'info');
  const falha = await rota.testar(hostname, +port || (protocol === 'http:' ? 80 : 443));
  if (falha) {
    log(`⚠️  Proxy: ${falha}`, 'yellow');
    await toast(page, `Não deu para usar o proxy: ${falha}`, 'error');
    return;
  }

  try {
    // Outra aba do mesmo site já fez a troca: os cookies de agora são os novos
    const jaTrocado = sites.every(s => CONFIG.proxySites.includes(s));
    const apagados = jaTrocado ? 0 : await limparCookiesDe(info, sites);
    saveConfig({ proxySites: [...new Set([...CONFIG.proxySites, ...sites])] });
    atualizarRota();
    if (!jaTrocado) {
      for (const site of sites) rota.derrubar(site);
      await page.context().addInitScript(injector.semIpRealScript(sites));
    }
    log(`🌎 ${principal} agora abre pelo proxy (${apagados} cookie(s) apagado(s)). Downloads continuam pelo seu IP.`, 'cyan');
    await recarregarPelaRota(page, info, url, `${principal} aberto pelo proxy. Os downloads continuam pelo seu IP normal`);
  } catch (e) {
    if (!page.isClosed()) log(`⚠️  ${principal} não abriu pelo proxy: ${e.message.split('\n')[0]}`, 'yellow');
  }
}

/** O site continuou bloqueado com este proxy: tenta o próximo da lista. */
async function tentarOutroProxy(page, { sites, principal, url }) {
  const info = state.pages.get(page);
  const { hostname } = new URL(page.url());
  const usado = info.proxy, atual = rota.proxyDe(hostname);
  // Outra aba do mesmo site já trocou: esta só precisa recarregar
  if (atual && usado && atual.id !== usado.id) { await recarregarPelaRota(page, info, url, ''); return; }

  const tentados = tentadosPorSite.get(principal) || new Set();
  if (usado) tentados.add(usado.id);
  tentadosPorSite.set(principal, tentados);
  const proximo = rota.candidatos(hostname).find(p => !tentados.has(p.id) && p.ruimAte <= Date.now());
  if (!proximo) {
    await toast(page, tentados.size > 1 ? `${principal} pede verificação em todos os seus proxies` : `${principal} pede verificação mesmo pelo proxy. Tente um proxy de outro lugar`, 'info');
    return;
  }
  log(`🌎 ${principal} continua bloqueado por ${usado ? usado.host : 'este proxy'}. Tentando ${proximo.host}`, 'cyan');
  await limparCookiesDe(info, sites);
  saveConfig({ proxyPorSite: { ...CONFIG.proxyPorSite, ...Object.fromEntries(sites.map(s => [s, proximo.id])) } });
  atualizarRota();
  for (const site of sites) rota.derrubar(site);
  await recarregarPelaRota(page, info, url, `${principal} aberto por outro proxy`);
}

async function recarregarPelaRota(page, info, url, aviso) {
  try {
    info.avisoAoAbrir = aviso;
    // Sem o cache: um redirecionamento permanente guardado valeria também para a rota nova
    await info.cdp.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } finally {
    if (!page.isClosed()) await info.cdp.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});
  }
}

/**
 * Tira borrados e popups da aba. Nos quadros internos só o borrado: ali costuma
 * estar o player, e o que o cobre é controle dele.
 */
function limparPagina(page, frame = null) {
  let host = '';
  try { const u = new URL(page.url()); if (/^https?:$/.test(u.protocol)) host = u.hostname; } catch (e) { /* about:blank */ }
  if (!host || verificacao.soSePedir(dominioBase(host))) return;
  const { tirarBorrado: borrado, tirarPopups: popups } = CONFIG;
  if (!frame) uiEval(page, limpeza.limpar, limpeza.argumento({ borrado, popups }));
  for (const f of frame ? [frame] : page.frames()) {
    if (f !== page.mainFrame()) safeEval(f, limpeza.limpar, limpeza.argumento({ borrado, popups: false }));
  }
}

/** Olha a página algumas vezes: a tela de verificação costuma aparecer depois do HTML. */
async function vigiarVerificacao(page) {
  const info = state.pages.get(page);
  if (!info) return;
  info.vezVerificacao += 1;
  const vez = info.vezVerificacao;
  for (const ms of [600, 1500, 3000]) {
    await new Promise(r => setTimeout(r, ms));
    if (page.isClosed() || shuttingDown || info.vezVerificacao !== vez) return;
    const url = page.url();
    if (!siteDe(url)) return;
    const tipo = verificacao.classificar({ url, doc: info.doc, tela: await uiEval(page, verificacao.lerTela) });
    if (info.vezVerificacao !== vez || tipo === 'robo') return;      // robô: quem responde é a pessoa
    if (info.rastro.confirmar(tipo)) await mostrarOriginal(page);
    if (tipo !== 'idade' && tipo !== 'regiao') continue;

    const destino = destinoDaAba(page);
    if (!destino) return;
    debug(`verificação (${tipo}) em ${destino.principal}`);
    if (CONFIG.proxySites.includes(destino.principal) && info.peloProxy) {
      if (CONFIG.proxyAuto) await tentarOutroProxy(page, destino).catch(e => log(`⚠️  ${destino.principal}: ${e.message.split('\n')[0]}`, 'yellow'));
      return;
    }
    // Perder o login destes por engano sai caro: neles, só pelo botão
    if (CONFIG.proxyAuto && !verificacao.soSePedir(destino.principal)) await abrirPeloProxy(page, false);
    return;
  }
}

// =============================================
// IMAGENS
// =============================================

/** Varre a página (e os iframes dela) e mostra o que achou. */
async function procurarImagens(page) {
  const info = state.pages.get(page);
  if (!info) return;
  await uiEval(page, ui.renderImages, { queue: ui.QUEUE, imagens: null, procurando: true, andamento: info.andamentoImagens });

  const porFrame = await Promise.all(page.frames().map(async frame => {
    const lista = await comTeto(safeEval(frame, imagensLib.coletar), 15000, null);
    return (lista || []).map(i => ({ ...i, frame }));
  }));

  info.imagens = new Map();
  for (const item of porFrame.flat()) {
    // `canvas:0` se repete entre frames; as demais identificam a imagem sozinhas
    if (item.url.startsWith('canvas:') && info.imagens.has(item.url)) continue;
    if (!info.imagens.has(item.url)) info.imagens.set(item.url, item);
  }
  const imagens = [...info.imagens.values()].map(({ frame, ...resto }) => resto);
  debug(`imagens: ${imagens.length} encontradas em ${porFrame.length} frame(s)`);
  await uiEval(page, ui.renderImages, { queue: ui.QUEUE, imagens, procurando: false, andamento: info.andamentoImagens });
}

/** Conteúdo que o navegador já tem carregado, sem passar pela rede de novo. */
async function jaCarregada(page, url) {
  const info = state.pages.get(page);
  if (!info) return null;

  // A resposta original, enquanto o Chrome ainda a guarda
  const resposta = info.respostas.get(url);
  const corpo = resposta ? await comTeto(resposta.body(), 8000, null) : null;
  if (corpo && corpo.length) return corpo;

  if (!info.cdp) return null;
  await info.cdp.send('Page.enable');          // sem isto o Chrome não entrega o conteúdo
  const { frameTree } = await info.cdp.send('Page.getResourceTree');
  const procurar = no => {
    if ((no.resources || []).some(r => r.url === url)) return no.frame.id;
    for (const f of no.childFrames || []) { const id = procurar(f); if (id) return id; }
    return null;
  };
  const frameId = procurar(frameTree);
  if (!frameId) return null;
  const r = await info.cdp.send('Page.getResourceContent', { frameId, url });
  return Buffer.from(r.content, r.base64Encoded ? 'base64' : 'utf-8');
}

function baixarImagens(page, urls) {
  const info = state.pages.get(page);
  if (!info || !info.imagens) return;
  const itens = urls.map(u => info.imagens.get(u)).filter(Boolean);
  if (!itens.length) { toast(page, 'Nenhuma imagem para baixar', 'error'); return; }
  const chave = `imagens|${info.id}`;
  if (state.queue.has(chave)) { toast(page, 'As imagens desta aba já estão baixando', 'info'); return; }

  const mostrar = andamento => {
    info.andamentoImagens = andamento;
    return uiEval(page, ui.renderImages, { queue: ui.QUEUE, imagens: null, procurando: false, andamento });
  };
  const pageUrl = page.url();
  let ultimo = 0;

  state.queue.add(chave, async signal => {
    const titulo = await comTeto(page.title(), 1500, '');
    // Um lote vai para uma pasta própria: cem arquivos soltos soterram os vídeos
    const dir = itens.length > 1
      ? path.join(CONFIG.outputDir, nameLib.sanitize(`Imagens - ${titulo || detect.sourceName(pageUrl)}`, 90))
      : CONFIG.outputDir;
    log(`\n🖼️  Baixando ${itens.length} imagem(ns) para ${dir}`, 'cyan');
    await mostrar({ feitas: 0, total: itens.length });

    return imagensLib.baixar(itens, {
      dir,
      signal,
      frameDe: item => item.frame,
      doNavegador: url => jaCarregada(page, url),
      headers: url => buildHeaders({ url, pageUrl, page, headers: { accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' } }),
      onProgress: (feitas, total) => {
        if (feitas < total && Date.now() - ultimo < CONFIG.progressThrottle) return;
        ultimo = Date.now();
        mostrar({ feitas, total }).catch(() => {});
      },
    }).then(r => ({ ...r, cancelado: signal.aborted }));
  }).then(async r => {
    const partes = [`${r.salvas} imagem(ns) salva(s)`];
    if (r.repetidas) partes.push(`${r.repetidas} já existia(m)`);
    if (r.falhas.length) partes.push(`${r.falhas.length} falhou(aram)`);
    if (r.cancelado) partes.unshift('Interrompido');
    const resumo = partes.join(', ');
    log(`${r.falhas.length ? '⚠️ ' : '✅'} ${resumo}: ${r.dir}`, r.falhas.length ? 'yellow' : 'green');
    await toast(page, resumo, r.salvas || r.repetidas ? 'success' : 'error');
  }).catch(async err => {
    if (/cancelad/i.test(err.message || '')) return;
    logError('imagens', err);
    await toast(page, String(err.message).slice(0, 200), 'error');
  }).finally(() => {
    mostrar(null).catch(() => {});
    updateTrayTooltip();
  });
  updateTrayTooltip();
}

// =============================================
// SESSÕES DE ABAS
// =============================================

/**
 * Fotografa as abas abertas, agrupadas por janela.
 * O agrupamento sai do CDP: `Browser.getWindowForTarget` é a única forma de
 * saber em qual janela cada aba está.
 */
/**
 * Abas abertas que ainda não responderam ao Playwright. Com dezenas carregando podem ser
 * a maioria, e uma sessão salva sem elas perderia o que estava aberto.
 */
async function abasForaDoPlaywright(paginas) {
  return comTeto((async () => {
    const sessao = await state.browser.newBrowserCDPSession();
    try {
      const { targetInfos } = await sessao.send('Target.getTargets');
      const vistas = new Map();
      for (const p of paginas) vistas.set(p.url(), (vistas.get(p.url()) || 0) + 1);
      const fora = targetInfos.filter(t => {
        if (t.type !== 'page' || !sessionsLib.abaUtil(t.url)) return false;
        const n = vistas.get(t.url) || 0;
        if (n) vistas.set(t.url, n - 1);
        return !n;
      });
      return await Promise.all(fora.map(async t => {
        const anonima = Boolean(state.contextoNormal && t.browserContextId && t.browserContextId !== state.contextoNormal);
        const janela = await comTeto(sessao.send('Browser.getWindowForTarget', { targetId: t.targetId }), 1500, null);
        return { janelaId: (janela && janela.windowId) || (anonima ? -1 : 0), anonima, aba: { url: t.url, title: t.title || t.url, mediaCount: 0 } };
      }));
    } finally {
      await sessao.detach().catch(() => {});
    }
  })(), 4000, []);
}

async function capturarAbas() {
  if (!state.browser) return [];
  const ctx = state.browser.contexts()[0];
  if (!ctx) return [];

  const porJanela = new Map(), anonimas = new Set();
  const paginas = ctx.pages().filter(p => !p.isClosed() && sessionsLib.abaUtil(p.url()));

  // Em paralelo e com teto: uma aba travada não pode segurar o retrato das outras
  const abas = await Promise.all(paginas.map(async page => {
    const url = page.url();
    const info = state.pages.get(page);
    const [titulo, janelaId] = await Promise.all([
      comTeto(page.title(), 1500, ''),
      info && info.cdp
        ? comTeto(info.cdp.send('Browser.getWindowForTarget').then(r => (r && r.windowId) || 0), 1500, 0)
        : 0,   // sem o id da janela tudo cai no mesmo grupo — não é motivo para desistir
    ]);

    // Quantas mídias esta aba rendeu — é o que torna a sessão útil aqui
    let mediaCount = 0;
    for (const [, entry] of state.media) if (entry.page === page) mediaCount += 1;
    // Sem o id da janela, ao menos anônimas e normais não se misturam
    const anonima = Boolean(info && info.anonima);
    return { janelaId: anonima && !janelaId ? -1 : janelaId, anonima, aba: { url, title: titulo || url, mediaCount } };
  }));

  abas.push(...await abasForaDoPlaywright(paginas));

  for (const { janelaId, anonima, aba } of abas) {
    if (anonima) anonimas.add(janelaId);
    if (!porJanela.has(janelaId)) porJanela.set(janelaId, []);
    porJanela.get(janelaId).push(aba);
  }

  return sessionsLib.dedupe([...porJanela].map(([id, tabs]) => ({ ...(anonimas.has(id) && { anonima: true }), tabs })));
}

/** Resultado da promise, ou `reserva` se ela falhar ou demorar demais. */
function comTeto(promessa, ms, reserva) {
  let timer;
  return Promise.race([
    Promise.resolve(promessa).catch(() => reserva),
    new Promise(r => { timer = setTimeout(r, ms, reserva); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Agenda um retrato das abas abertas.
 *
 * Quando o navegador fecha, as abas somem ANTES do evento `disconnected`: ali já
 * não há o que fotografar. O auto-save usa o último retrato guardado aqui.
 */
function agendarFoto(espera = 1500) {
  if (shuttingDown) return;                    // o último retrato já foi tirado
  const logo = espera <= 1500;
  // Já há um para daqui a pouco. Adiar a cada novidade, com dezenas de guias
  // carregando, deixaria o retrato para nunca, e a sessão salva sairia velha
  if (state.fotoTimer && state.fotoLogo && logo) return;
  if (state.fotoTimer) clearTimeout(state.fotoTimer);
  state.fotoLogo = logo;
  state.fotoTimer = setTimeout(async () => {
    state.fotoTimer = null;
    if (!state.browser) return;
    const fechadasAntes = state.abasFechadas;
    const janelas = await capturarAbas().catch(() => null);
    // Uma aba fechou no meio: pode ser o navegador saindo, e o retrato viria incompleto
    if (!janelas || !state.browser || shuttingDown || state.abasFechadas !== fechadasAntes) return;
    if (janelas.length) state.fotoAbas = janelas;
    sessionsLib.gravarRetrato(janelas);          // no disco: travamento ou queda de luz não avisa
  }, espera);
}

/**
 * Abre guias de uma sessão salva numa janela anônima. Todas dividem o mesmo perfil temporário, como no
 * Chrome, e ele é jogado fora quando a última fecha (ver setupPage).
 * @param {string[][]} janelas  endereços, por janela
 */
async function abrirAnonimas(janelas, titulos = new Map()) {
  if (!janelas.length || !state.browser) return 0;
  const sessao = await state.browser.newBrowserCDPSession();
  let abertas = 0;
  try {
    const { browserContextId } = await sessao.send('Target.createBrowserContext', { disposeOnDetach: false });
    state.perfisAnonimos.add(browserContextId);
    for (const urls of janelas) {
      for (const [i, url] of urls.entries()) {
        try {
          if (i > 0 && CONFIG.abasSobDemanda) await abrirGuardada(sessao, url, titulos.get(url), { browserContextId });
          else await sessao.send('Target.createTarget', { url, browserContextId, newWindow: i === 0 });
          abertas += 1;
        } catch (e) {
          debug(`guia anônima não abriu: ${e.message}`);
        }
        await new Promise(r => setTimeout(r, 120));         // não abre dezenas de uma vez
      }
    }
  } finally {
    await sessao.detach().catch(() => {});
  }
  return abertas;
}

let numeroGuardada = 0;

/** Abre uma aba em segundo plano que só carrega ao ser ativada. */
async function abrirGuardada(sessao, url, titulo, extra = {}) {
  const ctx = state.browser.contexts()[0];
  vigia.abrindoAte = 0;                        // esta já nasce em espera, e não por ele
  numeroGuardada += 1;
  const marca = `about:blank#guardada-${numeroGuardada}`;
  const chegada = ctx.waitForEvent('page', { predicate: p => p.url() === marca, timeout: 8000 }).catch(() => null);
  const { targetId } = await sessao.send('Target.createTarget', { url: marca, background: true, ...extra });
  const nova = await chegada;
  try {
    if (!nova) throw new Error('a aba não apareceu');
    await guardadas.guardar(nova, { url, titulo });
  } catch (e) {
    // Melhor carregada do que perdida
    debug(`aba sob demanda: ${e.message}`);
    await sessao.send('Target.createTarget', { url, background: true, ...extra });
    await sessao.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

/** Ao abrir o Chrome com as abas de antes: as que não estão à vista param de carregar. */
async function guardarSeFundo(page) {
  const visivel = await comTeto(page.evaluate(() => document.visibilityState), 3000, 'visible');
  if (visivel !== 'hidden' || page.isClosed()) return false;
  const { url, title } = await guardadas.atual(page);
  if (!/^https?:/i.test(url) || guardadas.intocavel(url)) return false;
  await guardadas.guardar(page, { titulo: title });
  return true;
}

/** Fechou a última guia de um perfil anônimo que nós criamos: os cookies dele vão junto. */
async function descartarPerfilAnonimo(contexto) {
  await new Promise(r => setTimeout(r, 1500));
  if (!state.browser || !state.perfisAnonimos.has(contexto)) return;
  try {
    const sessao = await state.browser.newBrowserCDPSession();
    const { targetInfos } = await sessao.send('Target.getTargets');
    if (!targetInfos.some(t => t.type === 'page' && t.browserContextId === contexto)) {
      state.perfisAnonimos.delete(contexto);
      await sessao.send('Target.disposeBrowserContext', { browserContextId: contexto });
    }
    await sessao.detach();
  } catch (e) {
    debug(`perfil anônimo: ${e.message}`);
  }
}

/** Id do perfil normal do Chrome. Vazio em versões antigas, que não o informam. */
async function perfilNormal(browser) {
  try {
    const sessao = await browser.newBrowserCDPSession();
    const r = await sessao.send('Target.getBrowserContexts');
    await sessao.detach();
    return r.defaultBrowserContextId || '';
  } catch (e) {
    return '';
  }
}

/** Abre uma URL numa janela nova do navegador (não numa aba). */
async function abrirEmNovaJanela(url) {
  const sessao = await state.browser.newBrowserCDPSession();
  try {
    const r = await sessao.send('Target.createTarget', { url, newWindow: true });
    return r && r.targetId;
  } finally {
    await sessao.detach().catch(() => {});
  }
}

/**
 * Reabre as abas de uma sessão.
 * @param {string[]|null} apenas  restaura só estas URLs; null = todas
 * @param {'adicionar'|'nova-janela'|'substituir'} modo
 */
async function restaurarSessao(id, page, apenas = null, modo = 'adicionar') {
  const sessao = sessionsLib.get(id);
  if (!sessao) { await toast(page, 'Sessão não encontrada', 'error'); return; }
  if (!state.browser) { await toast(page, 'Abra o navegador primeiro', 'error'); return; }

  const ctx = state.browser.contexts()[0];
  if (!ctx) return;

  const abertas = new Set(ctx.pages().filter(p => !p.isClosed() && !state.anonimas.has(p)).map(p => p.url()));
  const anonimasAbertas = new Set(ctx.pages().filter(p => !p.isClosed() && state.anonimas.has(p)).map(p => p.url()));
  let alvo = sessao.windows.filter(j => !j.anonima).flatMap(j => j.tabs);
  let anonimas = sessao.windows.filter(j => j.anonima).map(j => j.tabs.map(t => t.url));

  if (Array.isArray(apenas) && apenas.length) {
    const escolhidas = new Set(apenas);
    alvo = alvo.filter(t => escolhidas.has(t.url));
    anonimas = anonimas.map(urls => urls.filter(u => escolhidas.has(u)));
    if (!alvo.length && !anonimas.flat().length) { await toast(page, 'Nenhuma das abas escolhidas foi encontrada', 'error'); return; }
  }
  let abertasAgora = 0;
  let puladas = 0;
  if (modo === 'adicionar') {
    const antes = anonimas.flat().length;
    anonimas = anonimas.map(urls => urls.filter(u => !anonimasAbertas.has(u)));
    puladas += antes - anonimas.flat().length;
  }
  anonimas = anonimas.filter(urls => urls.length);
  const total = alvo.length + anonimas.flat().length;

  const rotulo = Array.isArray(apenas) && apenas.length ? `${total} aba(s) escolhida(s)` : `${total} abas`;
  const comoTexto = { 'nova-janela': ' numa janela nova', substituir: ', substituindo as abertas' }[modo] || '';
  log(`\nRestaurando "${sessao.name}" (${rotulo})${comoTexto}...`, 'cyan');

  // No modo substituir, guarda quem estava aberto ANTES de abrir as novas.
  // Fechar primeiro derrubaria o navegador junto com a última aba.
  const antigas = modo === 'substituir'
    ? ctx.pages().filter(p => !p.isClosed() && /^https?:/i.test(p.url()))
    : [];

  let janelaNova = null;
  // Uma aba só foi pedida para ver agora; várias, para ter à mão
  const sobDemanda = CONFIG.abasSobDemanda && total > 1;
  const titulos = new Map(sessao.windows.flatMap(j => j.tabs).map(t => [t.url, t.title]));
  const sessaoNavegador = await state.browser.newBrowserCDPSession();
  for (const aba of alvo) {
    if (modo === 'adicionar' && abertas.has(aba.url)) { puladas += 1; continue; }
    try {
      if (modo === 'nova-janela' && !janelaNova) {
        // A primeira abre a janela; as seguintes viram abas dentro dela
        janelaNova = await abrirEmNovaJanela(aba.url);
        abertasAgora += 1;
      } else if (sobDemanda) {
        await abrirGuardada(sessaoNavegador, aba.url, aba.title);
        abertasAgora += 1;
      } else {
        const nova = await ctx.newPage();
        // Sem esperar o load: uma aba lenta não pode travar a restauração das outras
        nova.goto(aba.url, { waitUntil: 'commit', timeout: 20000 }).catch(() => {});
        abertasAgora += 1;
      }
      await new Promise(r => setTimeout(r, 120));           // não abre 50 abas de uma vez
    } catch (e) {
      debug(`falha ao abrir ${aba.url}: ${e.message}`);
    }
  }

  await sessaoNavegador.detach().catch(() => {});
  abertasAgora += await abrirAnonimas(anonimas, titulos).catch(e => { debug(`anônimas: ${e.message}`); return 0; });

  if (modo === 'substituir' && abertasAgora > 0) {
    for (const p of antigas) {
      if (p.isClosed()) continue;
      await p.close().catch(() => {});
    }
    log(`   ${antigas.length} aba(s) anterior(es) fechada(s)`, 'gray');
  }

  const resumo = `${abertasAgora} aba(s) aberta(s)`
    + (puladas ? `, ${puladas} já estavam abertas` : '')
    + (modo === 'substituir' && antigas.length ? `, ${antigas.length} fechada(s)` : '');
  log(`   ${resumo}`, 'green');

  // No modo substituir a aba que pediu foi fechada — o toast iria para o vazio
  if (modo !== 'substituir') await toast(page, resumo, 'success');
}

/** Sobrescreve uma sessão salva com as abas abertas agora. */
async function atualizarSessao(id, page) {
  const sessao = sessionsLib.get(id);
  if (!sessao) { await toast(page, 'Sessão não encontrada', 'error'); return; }

  const janelas = await capturarAbas();
  if (!janelas.length) { await toast(page, 'Nenhuma aba com endereço para salvar', 'error'); return; }

  const r = sessionsLib.replaceTabs(id, janelas);
  if (!r.ok) { await toast(page, r.erro, 'error'); return; }

  log(`Sessão "${r.sessao.name}" atualizada: ${r.antes} -> ${r.sessao.tabCount} aba(s)`, 'green');
  await toast(page, `Atualizada: ${r.antes} -> ${r.sessao.tabCount} abas`, 'success');
}

/**
 * Salva as abas atuais e devolve o resultado para o painel.
 * `options.janelas` salva um retrato já tirado em vez do que está aberto agora.
 */
async function salvarSessaoAtual(page, options = {}) {
  const janelas = options.janelas || await capturarAbas();
  if (!janelas.length) {
    if (!options.auto) await toast(page, 'Nenhuma aba com endereço para salvar', 'error');
    return null;
  }

  const r = sessionsLib.save(janelas, options);
  if (!r.ok) {
    if (!options.auto) await toast(page, r.erro, 'error');
    return null;
  }

  log(`Sessão salva: "${r.sessao.name}" — ${r.sessao.tabCount} aba(s)`, 'green');
  if (!options.auto && page) {
    await toast(page, `Sessão salva: ${r.sessao.tabCount} aba(s)`, 'success');
  }
  return r.sessao;
}

// Quantas abas de cada sessão vão para a prévia. O painel mostra o resto como
// "mostrando N de M" — restaurar continua trazendo todas.
const ABAS_NA_PREVIA = 150;

/**
 * Envia as sessões para o painel, com as abas embutidas.
 *
 * Mandar tudo de uma vez (algumas centenas de linhas) troca ~100 KB de payload
 * por seleção instantânea no painel. A alternativa — pedir o detalhe a cada
 * clique — passaria pelo polling de 400 ms e deixaria a navegação arrastada.
 */
async function pushSessions(page) {
  const sessoes = sessionsLib.list().map(s => {
    let restante = ABAS_NA_PREVIA;
    const windows = [];
    for (const janela of s.windows || []) {
      if (restante <= 0) break;
      const tabs = (janela.tabs || []).slice(0, restante).map(t => ({ url: t.url, title: t.title || '' }));
      restante -= tabs.length;
      if (tabs.length) windows.push({ tabs, anonima: Boolean(janela.anonima) });
    }

    return {
      id: s.id,
      name: s.name,
      auto: Boolean(s.auto),
      importada: Boolean(s.importada),
      origem: s.origem || '',
      tabCount: s.tabCount,
      mediaCount: s.mediaCount,
      quando: new Date(s.updatedAt || s.createdAt).toLocaleString('pt-BR', {
        day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit',
      }),
      windows,
    };
  });

  await uiEval(page, ui.renderSessions, { queue: ui.QUEUE, sessoes });
}

// =============================================
// CONFIGURAÇÕES
// =============================================

// Só estas chaves podem ser mudadas pelo painel. O resto (caminhos de binário,
// porta CDP, perfil do navegador) exige editar o settings.json — são coisas que
// não fazem sentido trocar no meio de uma sessão.
const CONFIG_EDITAVEL = {
  outputDir: 'texto',
  quality: ['highest', 'lowest'],
  maxConcurrentDownloads: LIMITES.maxConcurrentDownloads,
  threads: LIMITES.threads,
  segmentThreads: LIMITES.segmentThreads,
  retryAttempts: LIMITES.retryAttempts,
  captureAudio: 'bool',
  captureSubtitles: 'bool',
  mimeWatch: 'bool',
  mseCapture: 'bool',
  filenameTemplate: 'texto',
  proxyAuto: 'bool',
  tirarBorrado: 'bool',
  tirarPopups: 'bool',
  abasSobDemanda: 'bool',
  atalhoPanico: 'bool',
  panicoTela: 'texto',
  panicoTelas: 'telas',
  ...Object.fromEntries(Object.keys(gestos.PADRAO).map(k => [k, gestos.LIMITES[k] || 'bool'])),
};

/** Envia o estado atual das configurações para o painel. */
async function pushSettings(page, erroPasta) {
  const config = {};
  for (const key of Object.keys(CONFIG_EDITAVEL)) config[key] = CONFIG[key];
  if (erroPasta) config.folderError = erroPasta;
  const atual = siteDe(page.url());
  config.rota = {
    // Sem as senhas: elas não saem do programa
    proxies: rota.proxies.map(p => ({
      id: p.id, texto: mascarar(montar(p)),
      saida: p.saida ? [p.saida.pais, p.saida.cidade].filter(Boolean).join(', ') : '',
      falha: p.ruimAte > Date.now() ? p.motivo : '',
    })),
    sites: CONFIG.proxySites.map(site => ({ site, prefere: CONFIG.proxyPorSite[site] || '' })),
    atual: atual && !CONFIG.proxySites.includes(atual) ? atual : '',
  };

  const agora = new Date();
  await uiEval(page, ui.renderSettings, {
    config,
    queue: ui.QUEUE,
    canPick: ['win32', 'darwin', 'linux'].includes(process.platform),
    sample: {
      title: 'Nome do Vídeo',
      site: 'exemplo',
      quality: '1080P',
      type: 'HLS',
      date: agora.toISOString().slice(0, 10),
      time: agora.toTimeString().slice(0, 5).replace(':', '-'),
    },
  });
}

/** Valida, aplica e persiste uma configuração vinda do painel. */
async function applyConfig(page, key, value) {
  const regra = CONFIG_EDITAVEL[key];
  if (!regra) { debug(`configuração não editável ignorada: ${key}`); return; }

  if (key === 'outputDir') {
    const r = folderLib.validateFolder(value);
    if (!r.ok) {
      await pushSettings(page, r.erro);
      await toast(page, r.erro, 'error');
      return;
    }
    value = r.path;
  } else if (Array.isArray(regra) && typeof regra[0] === 'number') {
    const n = parseInt(value, 10);
    if (isNaN(n)) return;
    value = Math.max(regra[0], Math.min(regra[1], n));
  } else if (Array.isArray(regra)) {
    if (!regra.includes(value)) return;
  } else if (regra === 'bool') {
    value = Boolean(value);
  } else if (regra === 'telas') {
    value = normalizar(key, value);
    if (!value) return;
  } else if (regra === 'texto') {
    value = String(value == null ? '' : value).trim();
    if (key === 'filenameTemplate' && !value) value = DEFAULTS.filenameTemplate;
    if (key === 'panicoTela' && value && !/^https?:\/\/\S+$/i.test(value)) {
      await pushSettings(page);
      await toast(page, 'Informe um endereço completo, começando com http:// ou https://', 'error');
      return;
    }
  }

  if (JSON.stringify(CONFIG[key]) === JSON.stringify(value)) { await pushSettings(page); return; }

  saveConfig({ [key]: value });
  log(`configuração: ${key} = ${JSON.stringify(value)}`, 'gray');

  // Alguns valores precisam alcançar componentes já em execução
  if (key === 'atalhoPanico') { if (value) ligarPanico().catch(e => debug(`pânico: ${e.message}`)); else panico.parar(); }
  if (key in gestos.PADRAO) vigia.atualizarGestos();
  if (key === 'panicoTela' || key === 'panicoTelas') trocarTela().catch(e => debug(`pânico: ${e.message}`));
  if (key === 'tirarBorrado' || key === 'tirarPopups') for (const aberta of state.pages.keys()) limparPagina(aberta);
  if (key === 'maxConcurrentDownloads') state.queue.setLimit(value);
  if (key === 'outputDir') { ensureDirs(); await toast(page, `Salvando em: ${value}`, 'success'); }

  await pushSettings(page);
  if (['captureAudio', 'captureSubtitles', 'mimeWatch', 'mseCapture'].includes(key)) scheduleRender(page, true);
}

// =============================================
// CONFIGURAÇÃO DE PÁGINA
// =============================================

/** DevTools e páginas internas de extensão nunca hospedam mídia da web. */
function instrumentable(page) {
  if (!page || page.isClosed()) return false;
  const u = page.url() || '';
  return !u.startsWith('devtools://') && !u.startsWith('chrome-extension://');
}

function scriptInterceptador() {
  return injector.interceptorScript({ mseCapture: CONFIG.mseCapture, mseMaxBytes: CONFIG.mseMaxBytes });
}

async function setupPage(page) {
  if (page._vdlReady) return;
  page._vdlReady = true;

  pageCounter += 1;
  const info = {
    id: 'p' + pageCounter, intervalId: null, cdp: null, mundo: null,
    travada: false,        // o processo da aba caiu; nada responde até recarregar
    falhasPainel: 0,
    respostas: new Map(),  // url -> resposta das imagens já recebidas
    variantes: new Set(),  // playlists que já aparecem como qualidade de um item
    pedacos: new Set(),    // trechos de streams, que não são vídeos por si
    mortos: new Set(),     // links que o servidor disse não existirem
    lendo: new Set(),      // playlists sendo lidas agora
    caminho: [],           // endereços percorridos até o documento atual
    doc: null,             // { status, robo } da resposta do documento
    vezVerificacao: 0,
    anonima: false,        // guia de janela anônima
    contexto: '',          // perfil do Chrome a que ela pertence
    documento: '',         // id do documento atual
    rastro: new Rastro(),  // de onde um redirecionamento tirou esta guia
    guardadas: new Map(),  // documento anterior -> mídias dele, para o botão Voltar
    peloProxy: false,      // o documento atual foi pedido pelo proxy
    proxy: null,           // e por qual deles
    avisoAoAbrir: '',
  };
  state.pages.set(page, info);

  page.once('close', () => {
    state.abasFechadas += 1;
    cleanupPage(page);
    if (info.anonima) descartarPerfilAnonimo(info.contexto);
    // Com folga: se for o navegador inteiro fechando, vale o retrato anterior
    agendarFoto(5000);
  });
  page.on('crash', () => {
    info.travada = true;
    log(`⚠️  A aba "${detect.sourceName(page.url())}" travou. Recarregue-a para continuar.`, 'yellow');
  });

  const onPayload = payload => {
    try {
      const [type, url, pageUrl, meta] = JSON.parse(payload);
      handleDetected(page, type, url, pageUrl, meta).catch(e => logError('detected', e));
    } catch (e) {
      debug(`payload inválido do binding: ${e.message}`);
    }
  };

  // Os ouvintes vêm antes de qualquer espera: a página já está carregando, e o que
  // acontecesse durante a preparação abaixo passaria despercebido.
  const interceptors = scriptInterceptador();
  page.on('request', request => {
    // Documento novo a caminho: o conteúdo das imagens do anterior deixa de existir
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    info.respostas.clear();
    info.doc = null;
    const url = request.url();
    try { info.proxy = rota.proxyDe(new URL(url).hostname); } catch (e) { info.proxy = null; }
    info.peloProxy = Boolean(info.proxy);
    alinharFuso(info);
    // Redirecionamento e desvio para a verificação continuam o caminho; o resto começa outro
    // (só dentro do mesmo site: um link clicado num buscador não faz dele o site bloqueado)
    const anterior = info.caminho[info.caminho.length - 1] || '';
    // Aba nova: o começo do caminho passou antes de haver quem ouvisse
    if (request.redirectedFrom() && !info.caminho.length) info.caminho = passos(request);
    else if (request.redirectedFrom() || (anterior && siteDe(anterior) === siteDe(url) && verificacao.ehDesvio(url))) info.caminho.push(url);
    else info.caminho = request.method() === 'GET' ? [url] : [];
  });
  page.on('response', response => {
    try {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        info.doc = { status: response.status(), robo: response.headers()['cf-mitigated'] === 'challenge' };
      }
    } catch (e) { /* service worker: não tem frame */ }
    handleResponse(page, response).catch(() => {});
  });
  page.on('framenavigated', frame => {
    // Players em iframe: reinjeta os interceptadores no frame
    if (frame === page.mainFrame()) { agendarFoto(); return; }
    ligarFrame(page, frame, onPayload).catch(() => {});
    frame.evaluate(interceptors).catch(() => {});
    limparPagina(page, frame);
  });
  for (const frame of page.frames()) if (frame !== page.mainFrame()) ligarFrame(page, frame, onPayload).catch(() => {});

  // Binding via CDP: menos maquinário injetado que exposeFunction.
  // ATENÇÃO: Runtime.addBinding só tem efeito depois de Runtime.enable — sem
  // isso o binding simplesmente não existe na página e TODOS os interceptadores
  // (proxy de Blob, video.src, fetch/XHR, varredura de players) falham calados.
  let bound = false;
  try {
    const cdp = await page.context().newCDPSession(page);
    info.cdp = cdp;
    info.mundo = new MundoIsolado(cdp);
    cdp.on('Runtime.executionContextsCleared', () => {   // documento novo
      info.travada = false;
      info.falhasPainel = 0;
    });
    let principal = '';
    cdp.on('Page.frameNavigated', ({ frame, type }) => {
      if (frame.parentId) return;
      principal = frame.id;
      const voltou = type === 'BackForwardCacheRestore';
      trocarDocumento(page, info, frame.loaderId, voltou);
      seguirRastro(page, info, frame.unreachableUrl || frame.url, voltou).catch(e => debug(`rastro: ${e.message}`));
    });
    cdp.on('Page.frameRequestedNavigation', ({ frameId, reason, url, disposition }) => {
      if (frameId === principal && disposition === 'currentTab') info.rastro.pediu(reason, url);
    });
    cdp.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
      if (frameId !== principal) return;
      const antes = info.rastro.original;
      info.rastro.dentro(url);
      if (info.rastro.original !== antes) mostrarOriginal(page).catch(() => {});
    });
    await cdp.send('Page.enable');
    const arvore = await comTeto(cdp.send('Page.getFrameTree'), 3000, null);
    if (arvore && !info.documento) {
      info.documento = arvore.frameTree.frame.loaderId;
      principal = principal || arvore.frameTree.frame.id;
      const { url, unreachableUrl } = arvore.frameTree.frame;
      // O site pode ter trocado o endereço por script antes de haver quem visse. O próprio
      // documento lembra com qual ele abriu
      const abriu = await safeEval(page, () => { const n = performance.getEntriesByType('navigation')[0]; return (n && n.name) || ''; });
      const final = unreachableUrl || url;
      if (!info.rastro.atual) info.rastro.mudou(final, { raiz: raizDe(info, final) || (/^https?:/.test(abriu || '') ? abriu : '') });
    }
    const alvo = await comTeto(cdp.send('Target.getTargetInfo'), 3000, null);
    info.contexto = (alvo && alvo.targetInfo.browserContextId) || '';
    info.anonima = Boolean(info.contexto && state.contextoNormal && info.contexto !== state.contextoNormal);
    if (info.anonima) state.anonimas.add(page);

    await cdp.send('Runtime.enable');
    await cdp.send('Runtime.addBinding', { name: injector.BINDING });
    cdp.on('Runtime.bindingCalled', ({ name, payload }) => {
      if (name === panicoLib.AVISO) { aoPanico(); return; }
      if (name === injector.BINDING) onPayload(payload);
    });
    await instalarPanico(cdp);
    page.once('close', () => { cdp.detach().catch(() => {}); });

    // Confia, mas confere: se o binding não chegou à página, cai no fallback
    const check = await safeEval(page, `typeof self['${injector.BINDING}']`);
    bound = check === 'function';
    if (!bound) debug('addBinding não expôs a função; usando exposeFunction');
  } catch (e) {
    debug(`CDP addBinding falhou: ${e.message}`);
  }

  if (!bound) {
    try {
      await page.exposeFunction(injector.BINDING, onPayload);
      bound = true;
    } catch (e) {
      if (page.isClosed() || shuttingDown) return;     // a aba fechou no meio da preparação
      // exposeFunction estoura se o nome já existe — nesse caso já está tudo certo
      if (!/already registered/i.test(e.message || '')) {
        logError('binding', new Error(`nenhum canal de detecção disponível: ${e.message}`));
      } else {
        bound = true;
      }
    }
  }
  debug(`página ${info.id}: canal de detecção ${bound ? 'ativo' : 'INDISPONÍVEL'}`);

  const retroScan = injector.retroScanScript();

  // As próximas navegações já recebem os interceptadores pelo contexto
  // (ver launchBrowser). Aqui é para a página que já está carregada.
  await safeEval(page, interceptors);
  await injectUI(page);
  await safeEval(page, retroScan);
  limparPagina(page);
  // A página pode ter carregado antes de estes ouvintes existirem (aba que já estava
  // aberta, ou página muito leve): sem isto a verificação dela nunca seria vista
  vigiarVerificacao(page).catch(e => logError('verificacao', e));

  // Assim que o HTML chega: em página pesada o 'load' pode levar dezenas de segundos
  page.on('domcontentloaded', async () => {
    vigiarVerificacao(page).catch(e => logError('verificacao', e));
    limparPagina(page);
    await injectUI(page);
    scheduleRender(page, true);
    if (info.avisoAoAbrir) {
      const aviso = info.avisoAoAbrir;
      info.avisoAoAbrir = '';
      await toast(page, aviso, 'success');
    }
  });

  page.on('load', async () => {
    if (page.isClosed()) return;
    agendarFoto();
    try {
      await safeEval(page, interceptors);
      await injectUI(page);
      await safeEval(page, retroScan);
      scheduleRender(page, true);
    } catch (e) {
      if (!page.isClosed()) logError('pageLoad', e);
    }
  });

  // Drena as ações do painel e reescaneia a página de tempos em tempos
  let scanTick = 0;
  let ocupado = false;
  info.intervalId = setInterval(async () => {
    if (page.isClosed()) {
      cleanupPage(page);
      return;
    }
    if (info.travada || ocupado) return;   // aba lenta não pode acumular voltas
    ocupado = true;
    try {
      const actions = await uiEval(page, ui.drainQueue, ui.QUEUE);
      // Painel ausente: navegou, ou o site trocou o documento e o levou junto.
      // Depois de muitas falhas insiste mais devagar, mas nunca desiste
      if (actions === null && (info.falhasPainel < 20 || scanTick % 10 === 0)) {
        if (await injectUI(page)) { info.falhasPainel = 0; scheduleRender(page, true); }
        else info.falhasPainel += 1;
      }
      if (actions && actions.length) {
        for (const action of actions) await handleAction(page, action);
      }

      // Varredura periódica: pega players que só aparecem depois de um clique
      scanTick += 1;
      if (scanTick % 12 === 0) await safeEval(page, retroScan);

      // Atualiza o tamanho gravado pelo MediaSource
      if (CONFIG.mseCapture && scanTick % 6 === 0) await refreshMseSize(page);
    } catch (e) {
      if (page.isClosed()) cleanupPage(page);
      else logError('painel', e);
    } finally {
      ocupado = false;
    }
  }, CONFIG.pollInterval);

  scheduleRender(page, true);
  agendarFoto();
}

/**
 * Canal de detecção para um iframe de outra origem. O Chrome o roda em outro
 * processo, onde o binding da página não existe — e boa parte dos players fica
 * embutida assim. Iframes da mesma origem já são cobertos pela página.
 */
async function ligarFrame(page, frame, onPayload) {
  if (!/^https?:/i.test(frame.url())) return;
  const vez = (canaisDeFrame.get(frame) || { vez: 0 }).vez + 1;
  const anterior = canaisDeFrame.get(frame);
  canaisDeFrame.set(frame, { vez, cdp: null });
  if (anterior && anterior.cdp) await anterior.cdp.detach().catch(() => {});

  // Logo após a navegação o Chrome pode ainda estar trocando o iframe de processo:
  // a sessão não existe, ou é a do processo que está saindo. Os interceptadores
  // guardam o que viram por 10 s, então dá tempo de insistir.
  for (let tentativa = 1; tentativa <= 12; tentativa++) {
    const atual = canaisDeFrame.get(frame);
    if (!atual || atual.vez !== vez || page.isClosed() || frame.isDetached()) return;   // navegou de novo
    if (await comTeto(frame.evaluate(`typeof self['${injector.BINDING}']`), 2000, '') === 'function') return;

    let cdp = null;
    try {
      cdp = await page.context().newCDPSession(frame);
      cdp.on('Runtime.bindingCalled', ({ name, payload }) => {
        if (name === panicoLib.AVISO) aoPanico();
        else if (name === injector.BINDING) onPayload(payload);
      });
      await cdp.send('Runtime.enable');
      await cdp.send('Runtime.addBinding', { name: injector.BINDING });
      // Com o foco no player do quadro, as teclas nem passam pela página em volta
      await instalarPanico(cdp);
      if (atual.cdp) await atual.cdp.detach().catch(() => {});
      atual.cdp = cdp;
    } catch (e) {
      if (cdp) await cdp.detach().catch(() => {});
    }
    await new Promise(r => setTimeout(r, 100 * tentativa));
  }
}

const canaisDeFrame = new WeakMap();     // frame -> { vez, cdp }

const raizes = new Map();       // endereço final -> { raiz, quando }, dos redirecionamentos recentes

/**
 * Anota de onde cada redirecionamento partiu, no navegador inteiro. Uma guia nova
 * redireciona antes de existir para o programa, e só por aqui dá para saber o pedido.
 */
function anotarRaiz(request) {
  if (!request.isNavigationRequest() || !request.redirectedFrom()) return;
  raizes.delete(request.url());
  raizes.set(request.url(), { raiz: passos(request)[0], quando: Date.now() });
  while (raizes.size > 200) raizes.delete(raizes.keys().next().value);
}

/** Os endereços de um pedido, do primeiro até o atual. */
function passos(request) {
  const lista = [];
  for (let r = request; r; r = r.redirectedFrom()) lista.unshift(r.url());
  return lista;
}

/** O primeiro endereço pedido, antes de o servidor redirecionar até `url`. */
function raizDe(info, url) {
  if (info.caminho.length && info.caminho[0] !== url) return info.caminho[0];
  const r = raizes.get(url);
  return r && Date.now() - r.quando < 60000 ? r.raiz : '';
}

/** Anota a troca de página, para poder desfazê-la se foi o site que a fez. */
async function seguirRastro(page, info, url, voltou) {
  const { atual, pedido } = info.rastro;
  info.rastro.mudou(url, { voltou, raiz: raizDe(info, url) });
  // Trocada por outra do mesmo site depois de a pessoa já estar nela: só é problema se
  // sumiu do histórico, porque aí o botão Voltar não chega mais lá
  if (!info.rastro.original && atual && pedido && !voltou && /^(scriptInitiated|metaTagRefresh|httpHeaderRefresh)$/.test(pedido.motivo) && atual.url !== url && Date.now() - atual.desde > 4000 && /^https?:/.test(atual.url)) {
    const h = await comTeto(info.cdp.send('Page.getNavigationHistory'), 2000, null);
    if (h && !h.entries.some(e => e.url === atual.url) && info.rastro.atual.url === url) info.rastro.substituida(atual.url);
  }
  await mostrarOriginal(page);
}

/**
 * A guia mostra outra página: a lista passa a ser só dela. Atualizar conta como outra
 * página, e o que ela carregar entra de novo.
 *
 * Roda no instante da troca, antes de a página nova pedir qualquer coisa. Ficam o que
 * está baixando, que some ao terminar, o que a pessoa colou à mão, e o próprio endereço
 * aberto quando ele já é um vídeo.
 */
function trocarDocumento(page, info, documento, voltou) {
  const saiu = [];
  for (const [key, entry] of state.media) {
    if (entry.page !== page || entry.origin === 'manual' || (!voltou && info.caminho.includes(entry.url))) continue;
    if (entry.state === 'downloading' || entry.state === 'queued') { entry.deOutraPagina = true; continue; }
    state.media.delete(key);
    state.progressStamps.delete(key);
    saiu.push(entry);
  }
  // No botão Voltar o Chrome devolve a página pronta, sem carregar nada de novo
  if (info.documento && saiu.length) info.guardadas.set(info.documento, saiu);
  while (info.guardadas.size > 6) info.guardadas.delete(info.guardadas.keys().next().value);
  info.documento = documento;
  if (voltou) {
    for (const entry of info.guardadas.get(documento) || []) if (!state.media.has(entry.key)) state.media.set(entry.key, entry);
    info.guardadas.delete(documento);
  }
  for (const conjunto of [info.mortos, info.variantes, info.pedacos]) conjunto.clear();
  scheduleRender(page, true);
}

/**
 * Frame onde está o gravador de MediaSource com mais dados. Muitos players
 * ficam num iframe, e olhar só o frame principal diria "nada gravado ainda".
 */
async function gravadorMse(page) {
  const lidos = await Promise.all(page.frames().map(async frame => {
    const status = await comTeto(frame.evaluate(injector.MSE_STATUS_SCRIPT), 3000, null);
    return status && status.bytes ? { frame, status, moldura: await molduraDe(page, frame) } : null;
  }));
  // Um anúncio ao vivo no canto grava sem parar e passaria à frente do vídeo da página
  return lidos.filter(Boolean).sort((a, b) => (a.moldura ? 1 : 0) - (b.moldura ? 1 : 0) || b.status.bytes - a.status.bytes)[0] || null;
}

async function refreshMseSize(page) {
  const mseEntry = [...state.media.values()].find(e => e.page === page && e.kind === 'MSE');
  if (!mseEntry) return;
  const gravador = await gravadorMse(page);
  if (!gravador) return;
  const { status } = gravador;
  const changed = status.bytes !== mseEntry.mseBytes || mseEntry.moldura !== gravador.moldura;
  mseEntry.mseBytes = status.bytes;
  mseEntry.moldura = gravador.moldura;
  mseEntry.substatus = status.truncated
    ? `gravado ${formatBytes(status.bytes)} (limite atingido)`
    : `gravando... ${formatBytes(status.bytes)}`;
  if (changed && mseEntry.state !== 'downloading') scheduleRender(page);
}

function cleanupPage(page) {
  const info = state.pages.get(page);
  if (info && info.intervalId) clearInterval(info.intervalId);
  state.pages.delete(page);

  const timer = state.uiTimers.get(page);
  if (timer) { clearTimeout(timer); state.uiTimers.delete(page); }

  for (const [key, entry] of state.media) {
    if (entry.page === page && entry.state !== 'downloading' && entry.state !== 'queued') {
      state.media.delete(key);
      state.progressStamps.delete(key);
    }
  }
}

// =============================================
// DOWNLOAD
// =============================================

function enqueueDownload(entry) {
  entry.state = 'queued';
  entry.error = '';
  entry.percent = 0;
  entry.substatus = state.queue.activeCount >= state.queue.limit ? 'aguardando vaga...' : '';
  scheduleRender(entry.page, true);

  state.queue.add(entry.key, signal => runDownload(entry, signal))
    .then(result => {
      // Uma transmissão pode ser gravada quantas vezes a pessoa quiser
      entry.state = entry.kind === 'REC' ? 'idle' : 'done';
      entry.percent = 100;
      const nome = result && result.output ? path.basename(result.output) : '';
      if (result && result.partial) {
        entry.substatus = `${nome} (parcial)`;
        log(`⏹️  Cancelado — trecho salvo: ${result.output}`, 'yellow');
        toast(entry.page, `Cancelado — trecho salvo em ${nome}`, 'info');
      } else {
        entry.substatus = nome;
        log(`✅ Salvo: ${result.output}`, 'green');
        toast(entry.page, `Concluído: ${nome}`, 'success');
      }
    })
    .catch(err => {
      const cancelled = /cancelad/i.test(err.message || '');
      entry.state = cancelled ? 'idle' : 'error';
      entry.error = cancelled ? '' : (err.message || String(err));
      // O link nasceu numa página aberta pelo proxy, e o download sai pelo IP normal
      if (/HTTP (401|403|451)\b/.test(entry.error) && rota.proxies.length && CONFIG.proxySites.includes(siteDe(entry.pageUrl))) {
        entry.error = 'O site recusou o download pelo seu IP normal: este link deve valer só para o IP do proxy que abriu a página.';
      }
      entry.substatus = '';
      if (cancelled) {
        log('⛔ Download cancelado.', 'yellow');
        toast(entry.page, 'Download cancelado', 'info');
      } else {
        logError('download', err);
        toast(entry.page, String(err.message).slice(0, 200), 'error');
      }
    })
    .finally(() => {
      // Era de uma página que já saiu da guia: terminou, sai da lista (o erro fica à vista)
      if ((entry.deOutraPagina || entry.page.isClosed()) && entry.state !== 'error') state.media.delete(entry.key);
      entry.speedText = '';
      scheduleRender(entry.page, true);
      updateTrayTooltip();
      if (state.queue.total === 0 && !state.browser) {
        log('\n✅ Todos os downloads terminaram.', 'green');
      }
      // Reordena a fila visual das outras páginas
      for (const page of state.pages.keys()) scheduleRender(page);
    });

  updateTrayTooltip();
}

/**
 * O link de agora para o mesmo arquivo: muitos valem por minutos, e a página dá outro.
 * Lê a página de novo por fora, sem recarregar a guia da pessoa.
 */
async function renovarLink(entry) {
  const { pageUrl, page, url } = entry;
  // Página que só abre pelo proxy não responde ao IP normal
  if (!/^https?:/i.test(pageUrl || '') || CONFIG.proxySites.includes(siteDe(pageUrl))) return null;
  const headers = await buildHeaders({ url: pageUrl, pageUrl, page });
  const { text } = await httpLib.fetchText(pageUrl, { headers, retries: 1, maxBytes: 5 * 1024 * 1024 });
  return detect.midiasNoTexto(text).find(u => u !== url && urlEstavel(u) === urlEstavel(url)) || null;
}

async function runDownload(entry, signal) {
  entry.state = 'downloading';
  entry.percent = 0;
  entry.substatus = 'preparando...';
  scheduleRender(entry.page, true);

  entry.processado = '';
  const outputPath = nameLib.buildOutputPath(CONFIG.outputDir, entry, CONFIG.filenameTemplate,
    caminho => fileDl.podeRetomar(caminho, entry.url));
  log(`\n💾 ${path.basename(outputPath)}`, 'cyan');

  const onProgress = stats => {
    if (typeof stats === 'number') {
      entry.percent = stats;
    } else if (stats) {
      if (typeof stats.percent === 'number') entry.percent = stats.percent;
      entry.speedText = stats.speedText || '';
      // Sem duração conhecida não há porcentagem — mostrar o tempo já processado
      // é melhor que um "Baixando..." parado por minutos
      if (entry.percent < 0 && typeof stats.seconds === 'number') {
        entry.processado = formatDuration(stats.seconds);
      }
      if (stats.segments) entry.substatus = `segmentos ${stats.segments}`;
      else if (stats.stage === 'remux') entry.substatus = 'remuxando...';
      else if (stats.total) entry.substatus = `${formatBytes(stats.downloaded)} de ${formatBytes(stats.total)}${isFinite(stats.eta) ? ' · faltam ' + formatDuration(stats.eta) : ''}`;
      else if (stats.downloaded) entry.substatus = formatBytes(stats.downloaded);
    }
    pushProgress(entry).catch(() => {});
  };

  const onStage = text => {
    entry.substatus = text;
    pushProgress(entry).catch(() => {});
  };

  const headers = await buildHeaders(entry);

  try {
    let result;

    if (entry.kind === 'HLS' || entry.kind === 'DASH') {
      result = await streamDl.downloadStream({
        source: entry.url,
        headers,
        outputPath,
        type: entry.kind,
        quality: CONFIG.quality,
        variantIndex: entry.variantIndex,
        baseUrl: entry.pageUrl,
        signal,
        onProgress,
        onStage,
      });
    } else if (entry.kind === 'MSE') {
      result = await downloadMse(entry, outputPath, signal, onProgress, onStage);
    } else if (entry.kind === 'REC') {
      result = await gravarAoVivo(entry, outputPath, signal, onProgress, onStage);
    } else if (entry.url.startsWith('blob:')) {
      result = await downloadBlob(entry, outputPath, signal, onProgress);
    } else {
      onStage('sondando servidor...');
      const r = await fileDl.downloadFile({
        url: entry.url,
        headers,
        outputPath,
        knownSize: entry.totalSize,
        pequenoOk: entry.kind === 'SUBTITLE',
        renovar: () => renovarLink(entry),
        signal,
        onProgress,
      });
      result = { output: outputPath, bytes: r.bytes, mode: r.threads > 1 ? `${r.threads} threads` : 'stream' };
      log(`   ${formatBytes(r.bytes)} baixados${r.resumed ? ' (retomado)' : ''}`, 'blue');
    }

    entry.outputPath = result.output;
    // O ffmpeg pode ter caído para .mkv; libera o nome .mp4 que não foi usado
    if (result.output !== outputPath) nameLib.release(outputPath);
    return result;
  } catch (err) {
    // O .part fica: é dele que a próxima tentativa continua
    nameLib.release(outputPath);
    throw err;
  }
}

/** Primeiro frame da página em que o script devolve algo. */
async function frameQueResponde(page, script) {
  for (const frame of page.frames()) {
    const valor = await comTeto(safeEval(frame, script), 5000, null);
    if (valor) return { frame, valor };
  }
  return null;
}

/** Baixa um arquivo que o site montou em JavaScript (blob:, WebAudio). */
async function downloadBlob(entry, outputPath, signal, onProgress) {
  const page = entry.page;
  if (!page || page.isClosed()) throw new Error('A aba da mídia foi fechada');
  const CHUNK = 4 * 1024 * 1024;
  const achado = await frameQueResponde(page, injector.blobSliceScript(entry.url, 0, CHUNK));
  if (!achado) throw new Error('O site já descartou esta mídia — recarregue a página e reproduza de novo');

  const { total } = achado.valor;
  const part = outputPath + '.part';
  const handle = await fsp.open(part, 'w');
  let completo = false;
  try {
    let fatia = achado.valor;
    for (let lido = 0; lido < total;) {
      if (signal && signal.aborted) throw new Error('Cancelado pelo usuário');
      if (!fatia) fatia = await safeEval(achado.frame, injector.blobSliceScript(entry.url, lido, CHUNK));
      if (!fatia || !fatia.b64) throw new Error('A página mudou durante a leitura — reproduza de novo e tente outra vez');
      const buf = Buffer.from(fatia.b64, 'base64');
      await handle.writeFile(buf);
      lido += buf.length;
      fatia = null;
      onProgress({ percent: Math.round((lido / total) * 100), downloaded: lido, total });
    }
    completo = true;
  } finally {
    await handle.close();
    if (!completo) await fsp.unlink(part).catch(() => {});
  }
  await fsp.rename(part, outputPath);
  return { output: outputPath, bytes: total };
}

/**
 * Grava uma transmissão que só existe enquanto toca (WebRTC). Cancelar é o jeito
 * normal de terminar: encerra e salva o que foi gravado.
 */
async function gravarAoVivo(entry, outputPath, signal, onProgress, onStage) {
  const page = entry.page;
  if (!page || page.isClosed()) throw new Error('A aba da transmissão foi fechada');
  const achado = await frameQueResponde(page, injector.gravarScript(entry.vivo));
  if (!achado) throw new Error('O player não está mais na página');
  if (achado.valor.erro) throw new Error(achado.valor.erro);

  ensureDirs();
  const tmpDir = await fsp.mkdtemp(path.join(CONFIG.tempDir, 'rec-'));
  const bruto = path.join(tmpDir, 'gravacao.webm');
  const inicio = Date.now();
  let bytes = 0;
  log('   🔴 Gravando — cancele no painel para encerrar e salvar', 'cyan');

  try {
    const handle = await fsp.open(bruto, 'w');
    try {
      for (let paradas = 0; paradas < 40;) {
        const parar = Boolean(signal && signal.aborted);
        if (parar) paradas += 1;
        const r = await safeEval(achado.frame, injector.coletarGravacaoScript(entry.vivo, parar));
        if (!r) break;                                    // a página se foi: fica o que já veio
        if (r.b64) { const buf = Buffer.from(r.b64, 'base64'); await handle.writeFile(buf); bytes += buf.length; }
        if (r.fim) break;
        const segundos = (Date.now() - inicio) / 1000;
        onProgress({ percent: -1, seconds: segundos, downloaded: bytes });
        if (!r.b64 || !parar) await httpLib.esperar(parar ? 100 : 1000, parar ? null : signal);
      }
    } finally {
      await handle.close();
    }
    if (bytes < 1024) throw new Error(signal && signal.aborted ? 'Cancelado pelo usuário' : 'Nada foi gravado — a transmissão está tocando?');

    // Remuxar acrescenta a duração e o índice, que o gravador do navegador não escreve.
    // Sem `signal`: ele já foi acionado, e aqui é a parte de salvar.
    onStage('finalizando gravação...');
    return await streamDl.runFfmpegLadder([bruto], outputPath, { headers: {}, duration: 0 });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Extrai o que o gravador MediaSource acumulou na página e remuxa. */
async function downloadMse(entry, outputPath, signal, onProgress, onStage) {
  const page = entry.page;
  if (!page || page.isClosed()) throw new Error('A aba do vídeo foi fechada');

  onStage('lendo buffer da página...');
  const gravador = await gravadorMse(page);
  if (!gravador) {
    throw new Error('Nada gravado ainda — reproduza o vídeo desde o início e tente de novo');
  }
  const { frame, status } = gravador;

  ensureDirs();
  const tmpDir = await fsp.mkdtemp(path.join(CONFIG.tempDir, 'mse-'));
  const CHUNK = 4 * 1024 * 1024;
  let written = 0;

  try {
    // Cada trilha vira um arquivo; o ffmpeg junta vídeo e áudio no fim
    const arquivos = [];
    const emendados = new Set();
    let noTempo = true;            // todas as trilhas remontadas pela linha do tempo?
    for (const trilha of status.trilhas) {
      const alvo = path.join(tmpDir, `${trilha.tipo}.bin`);
      const handle = await fsp.open(alvo, 'w');
      try {
        // Até o tamanho do início: o player continua gravando enquanto lemos
        for (let offset = 0; offset < trilha.bytes; offset += CHUNK) {
          if (signal && signal.aborted) throw new Error('Cancelado pelo usuário');
          const slice = await safeEval(frame, injector.mseSliceScript(trilha.indice, offset, Math.min(CHUNK, trilha.bytes - offset)));
          if (!slice || !slice.b64) throw new Error('A página mudou durante a leitura — reproduza o vídeo e tente de novo');
          const buf = Buffer.from(slice.b64, 'base64');
          await handle.writeFile(buf);
          written += buf.length;
          onProgress({ percent: Math.round((written / status.bytes) * 90), downloaded: written, total: status.bytes });
        }
      } finally {
        await handle.close();
      }

      // Pula, volta e troca de qualidade deixam os pedaços fora de ordem
      const r = await fmp4.organizar(alvo, tmpDir, trilha.tipo, trilha.marcas);
      if (!r) { noTempo = false; arquivos.push(alvo); continue; }
      if (r.reordenado) debug(`MSE ${trilha.tipo}: pedaços remontados pela linha do tempo`);
      if (r.partes.length === 1) { arquivos.push(r.partes[0]); continue; }
      onStage('emendando trechos de qualidades diferentes...');
      arquivos.push(await streamDl.emendar(
        r.partes.map(p => ({ arquivos: [p], inicio: null })), tmpDir, `${trilha.tipo}-emenda`, { ts: r.h26x, signal }
      ));
      emendados.add(arquivos.length - 1);
      if (!r.h26x) noTempo = false;
    }

    if (written < 1024) throw new Error('Buffer do MediaSource veio vazio');
    log(`   ${formatBytes(written)} extraídos do MediaSource (${status.trilhas.map(t => t.tipo).join(' + ')})${status.truncated ? ' — truncado no limite' : ''}`, 'blue');
    onStage('remuxando...');

    return await streamDl.runFfmpegLadder(arquivos, outputPath, {
      headers: {},
      duration: 0,
      tempoReal: noTempo,
      // A trilha emendada sai adiantada pela folga da emenda: a outra acompanha
      atrasos: noTempo && emendados.size ? arquivos.map((_, i) => (emendados.has(i) ? 0 : streamDl.FOLGA_EMENDA)) : [],
      signal,
      onProgress: p => onProgress({ percent: 90 + Math.round(Math.max(0, p) / 10), stage: 'remux' }),
    });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// =============================================
// NAVEGADOR
// =============================================

/**
 * Conecta no Chrome sem depender de todas as abas estarem saudáveis: as que não
 * respondem são fechadas para a conexão terminar, e reabertas no mesmo endereço.
 */
async function conectarAoChrome() {
  let terminou = false;
  const fechadas = [];
  const espera = async ms => { for (let t = 0; t < ms && !terminou; t += 250) await new Promise(r => setTimeout(r, 250)); };
  const vigia = (async () => {
    await espera(12000);                         // com dezenas de abas carregando, demorar é normal
    if (!terminou) log('   ⏳ Alguma aba não está respondendo. Vou recarregá-la para o painel poder aparecer...', 'yellow');
    while (!terminou) {
      fechadas.push(...await abasLib.fecharTravadas(CONFIG.debugPort, 8000, () => !terminou));
      await espera(2000);
    }
  })().catch(e => debug(`vigia das abas: ${e.message}`));

  let browser = null;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CONFIG.debugPort}`, { timeout: 120000 });
    return browser;
  } finally {
    terminou = true;
    await vigia;
    const voltar = fechadas.filter(u => /^https?:/i.test(u));
    if (voltar.length) {
      log(`   ↻ ${voltar.length} aba(s) travada(s) reaberta(s)`, 'yellow');
      const sessao = browser ? await browser.newBrowserCDPSession().catch(() => null) : null;
      for (const url of voltar) {
        if (sessao) await sessao.send('Target.createTarget', { url, background: true }).catch(e => debug(`reabrir aba: ${e.message}`));
        else await abasLib.abrir(CONFIG.debugPort, url);
      }
      if (sessao) await sessao.detach().catch(() => {});
    }
  }
}

/**
 * A ligação caiu. O navegador fechou mesmo, ou só ela se perdeu? Quando o computador
 * dorme é o segundo caso: sem religar, o pânico para de funcionar e o Sair não fecha nada.
 * @returns {Promise<boolean>}  true se há navegador de novo (ou alguém já cuida disso)
 */
async function religar() {
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (shuttingDown || state.browser || state.launching) return true;
    if (state.chromePid && !chrome.vivo(state.chromePid)) return false;
    const info = await chrome.debuggerInfo(CONFIG.debugPort);
    if (!info) { if (state.chromePid) continue; return false; }
    if (shuttingDown || state.browser || state.launching) return true;
    try {
      await launchBrowser(info);
      debug('ligação com o navegador refeita');
      return true;
    } catch (e) {
      debug(`religar: ${e.message}`);
    }
  }
  return false;
}

/**
 * @param religando  dados do navegador já aberto, quando só a ligação com ele se perdeu
 * @param segunda  o navegador caiu ao abrir: tenta de novo sem mexer nas abas
 */
async function launchBrowser(religando = null, segunda = false) {
  if (state.launching) return;
  let caiu = false;

  if (state.browser) {
    try {
      const ctx = state.browser.contexts()[0];
      const pages = ctx ? ctx.pages().filter(p => !p.isClosed()) : [];
      if (pages.length) {
        // Pela janela, e não pela aba: assim a que estava aberta continua sendo a da frente
        if (!panico.frente()) await pages[0].bringToFront();
        log('🌐 Navegador já está aberto.', 'blue');
        return;
      }
    } catch (e) {
      state.browser = null;
    }
  }

  state.launching = true;
  try {
    if (!religando) log('🌐 Abrindo navegador...', 'blue');

    atualizarRota();
    // O cache é o que o navegador mais grava, e não precisa morar com o perfil
    const args = RAPIDA !== DATA_DIR ? [`--disk-cache-dir=${path.join(RAPIDA, 'cache-navegador')}`] : [];
    if (rota.proxies.length && !religando) {
      // Na faixa das portas sorteadas pelo Windows, a vizinha pode ser de outro programa
      await rota.iniciar(CONFIG.debugPort < 49000 ? CONFIG.debugPort + 1 : 0);
      args.push(rota.argumento());
      conferirSaida().catch(e => debug(`saída do proxy: ${e.message}`));
      log(`   🌎 Proxy pronto para os sites com verificação: ${rota.proxies.map(p => mascarar(montar(p))).join(', ')}`, 'gray');
    }

    const { info, process: child, reused } = religando ? { info: religando, process: null, reused: true } : await chrome.ensureBrowser({
      port: CONFIG.debugPort,
      userDataDir: CONFIG.userDataDir,
      args,
    });
    if (child) state.chromePid = child.pid;
    if (religando) log('🔌 A ligação com o navegador tinha caído e foi refeita.', 'gray');
    else if (reused) log('   Conectado a um navegador já em execução.', 'gray');
    else {
      const recuperada = sessionsLib.recuperarRetrato();
      if (recuperada) log(`   🛟 O último fechamento não foi normal. As ${recuperada.tabCount} aba(s) estão na sessão "${recuperada.name}"`, 'yellow');
    }

    // User-Agent real, sem precisar abrir aba
    if (info && info['User-Agent']) {
      CONFIG.realUserAgent = info['User-Agent'].replace(/Headless/gi, '');
    }

    // O pânico e a espera das abas não dependem da conexão completa, que vem depois
    if (child) panico.navegador(child.pid);
    const vigiando = await vigia.conectar(info && info.webSocketDebuggerUrl);
    let emEspera = vigiando && !reused && CONFIG.abasSobDemanda ? await vigia.guardarFundo({ soAcordar: segunda }) : 0;
    state.browser = await conectarAoChrome();
    state.perfisAnonimos.clear();
    state.contextoNormal = await perfilNormal(state.browser);

    const context = state.browser.contexts()[0];
    if (!context) throw new Error('Nenhum contexto disponível no navegador');

    if (!CONFIG.realUserAgent) {
      try {
        const session = await state.browser.newBrowserCDPSession();
        const { userAgent } = await session.send('Browser.getVersion');
        CONFIG.realUserAgent = userAgent;
        await session.detach();
      } catch (e) {
        CONFIG.realUserAgent = httpLib.DEFAULT_UA;
      }
    }
    debug(`User-Agent real: ${CONFIG.realUserAgent}`);

    // Instrumenta TODAS as abas, inclusive chrome://newtab e about:blank:
    // elas podem virar um site de verdade a qualquer momento, e o listener de
    // 'load' reinjeta tudo depois da navegação. Nada de fechar abas do usuário.
    // No contexto, e não em cada página: assim vale desde o primeiro instante das
    // abas novas. Por página, um link aberto em outra aba já estaria rodando.
    await context.addInitScript(scriptInterceptador());
    if (rota.proxies.length && CONFIG.proxySites.length) await context.addInitScript(injector.semIpRealScript(CONFIG.proxySites));

    context.on('request', anotarRaiz);

    // O ouvinte vem antes da varredura: uma aba aberta no meio dela ficaria de fora.
    context.on('page', async page => {
      try {
        if (!instrumentable(page)) return;
        await setupPage(page);
      } catch (e) {
        logError('novaAba', e);
      }
    });

    // Várias ao mesmo tempo e com teto: uma aba lenta não segura o painel das outras
    // (ela continua sendo preparada por trás, e recebe o painel quando responder)
    const fila = context.pages().filter(instrumentable);
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let page = fila.shift(); page; page = fila.shift()) {
        if (!vigiando && !reused && !segunda && CONFIG.abasSobDemanda && await comTeto(guardarSeFundo(page), 8000, false)) emEspera += 1;
        await comTeto(setupPage(page).catch(e => logError('setupPage', e)), 10000, null);
      }
    }));

    if (emEspera) log(`   💤 ${emEspera} aba(s) em espera: cada uma carrega quando você a ativar`, 'gray');
    if (!child) {
      const pid = await avisarPanico();
      // Sobrou de uma execução que caiu, ou a ligação se perdeu: continua sendo nosso, e o Sair o fecha
      if (pid && pid !== state.chromePid) state.chromePid = await chrome.usaPerfil(pid, CONFIG.userDataDir) ? pid : 0;
    }

    state.browser.on('disconnected', async () => {
      vigia.fechar();
      if (state.fotoTimer) { clearTimeout(state.fotoTimer); state.fotoTimer = null; }
      if (shuttingDown) return;
      state.browser = null;
      for (const page of [...state.pages.keys()]) cleanupPage(page);
      if (await religar()) return;
      panico.navegador(0);

      // Fechar o navegador sem querer não pode custar o conjunto de abas que você
      // levou meia hora montando. Aqui as abas já se foram: vale o último retrato.
      // No encerramento do programa quem salva é o shutdown.
      if (state.fotoAbas) {
        salvarSessaoAtual(null, {
          auto: true, name: `Automática — ${new Date().toLocaleString('pt-BR')}`, janelas: state.fotoAbas,
        }).then(s => { if (s) sessionsLib.apagarRetrato(); }).catch(e => debug(`auto-save de sessão falhou: ${e.message}`));
      }
      state.fotoAbas = null;

      log('\n🔒 Navegador fechado.', 'yellow');
      if (!chrome.vivo(state.chromePid)) state.chromePid = 0;
      if (state.queue.total > 0) {
        log(`   ⬇️ ${state.queue.total} download(s) continuam em andamento.`, 'yellow');
      }
      log('   O programa segue na bandeja do sistema.\n', 'yellow');
      tray.updateItem('browser', { title: '🌐  Abrir Navegador', enabled: true });
    });

    log('✅ Navegador pronto.', 'green');
    log('   Reproduza um vídeo e clique em 📥 para baixar.\n', 'blue');
    tray.updateItem('browser', { title: '🌐  Focar Navegador', enabled: true });
  } catch (e) {
    if (religando || segunda || shuttingDown || !state.chromePid || chrome.vivo(state.chromePid)) throw e;
    caiu = true;
    debug(`o navegador caiu ao abrir: ${e.message}`);
  } finally {
    state.launching = false;
  }
  if (!caiu) return;
  log('   ↻ O navegador fechou sozinho ao abrir. Tentando de novo...', 'yellow');
  vigia.fechar();
  state.browser = null;
  state.chromePid = 0;
  await launchBrowser(null, true);
}

// =============================================
// BANDEJA
// =============================================

function updateTrayTooltip() {
  const active = state.queue.activeCount;
  const pending = state.queue.pendingCount;
  if (active || pending) {
    tray.setTooltip(`GrabAnything — ${active} baixando${pending ? `, ${pending} na fila` : ''}`);
    tray.updateItem('cancel', { title: `⛔  Cancelar Downloads (${active + pending})`, enabled: true });
  } else {
    tray.setTooltip('GrabAnything');
    tray.updateItem('cancel', { title: '⛔  Cancelar Downloads', enabled: false });
  }
}

function openInExplorer(target) {
  try {
    if (process.platform === 'win32') {
      spawn('explorer', [target.replace(/\//g, '\\')], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (e) {
    logError('abrirPasta', e);
  }
}

const panico = new panicoLib.Panico({ aoMudar: escondido => { if (escondido) calarAbas().catch(() => {}); } });

/** Só com a bandeja: sem ela não haveria como trazer as janelas de volta. */
const panicoLigado = () => CONFIG.atalhoPanico && CONFIG.tray && process.platform === 'win32';

const vigia = new Vigia({
  aoPanico: () => aoPanico(),
  // Caiu só ela: sem religar, o atalho pararia em silêncio
  aoCair: () => setTimeout(async () => {
    if (shuttingDown || state.launching || !state.browser || vigia.viva) return;
    const info = await chrome.debuggerInfo(CONFIG.debugPort);
    if (info && state.browser && !state.launching && !vigia.viva) await vigia.conectar(info.webSocketDebuggerUrl);
  }, 1000),
});

function aoPanico() {
  // Primeiro a troca; registrar é escrita em disco, e pode esperar
  if (panicoLigado()) { panico.iniciar(); panico.esconder(); }
  debug('toques de pânico');
}

/** Põe o vigia das teclas nesta página ou quadro, agora e a cada navegação. */
async function instalarPanico(cdp) {
  if (vigia.viva) return;                      // ele já cuida disso
  await cdp.send('Page.enable');
  await cdp.send('Runtime.addBinding', { name: panicoLib.AVISO, executionContextName: panicoLib.MUNDO });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: panicoLib.scriptTeclas(), worldName: panicoLib.MUNDO, runImmediately: true });
}

const TELA = path.join(RAPIDA, 'chrome-tela');

/** A tela morava ao lado do programa. Nada ali é da pessoa: só o perfil descartável dela. */
function apagarTelaAntiga() {
  const antiga = path.join(DATA_DIR, 'chrome-tela');
  if (antiga !== TELA) fsp.rm(antiga, { recursive: true, force: true }).catch(() => {});
}

async function ligarPanico() {
  if (!panicoLigado()) return;
  panico.iniciar();
  if (state.browser) await avisarPanico();
  const nav = chrome.findBrowser();
  if (nav) await panico.prepararTela(nav.path, TELA, CONFIG.extraChromeArgs || [], CONFIG.panicoTela, CONFIG.panicoTelas);
}

/** Fecha a tela atual e prepara a outra. */
async function trocarTela() {
  panico.parar();
  await new Promise(r => setTimeout(r, 2000));             // o perfil só fica livre depois de o Chrome dela sair
  await ligarPanico();
}

/**
 * A página de treino grava os ajustes direto no settings.json. Sem acompanhar, eles só
 * valeriam ao reabrir, e o próximo ajuste feito no painel os apagaria.
 */
function acompanharTreino() {
  fs.watchFile(SETTINGS_FILE, { interval: 1000 }, () => {
    let bruto;
    try { bruto = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8').replace(/^\uFEFF/, '')); } catch (e) { bruto = fs.existsSync(SETTINGS_FILE) ? null : {}; }
    if (!bruto) return;                                     // no meio de uma gravação
    let mudou = false;
    for (const key of Object.keys(gestos.PADRAO)) {
      const lido = bruto[key] === undefined ? undefined : normalizar(key, bruto[key]);
      const valor = lido === undefined ? DEFAULTS[key] : lido;
      if (!fromEnv.has(key) && CONFIG[key] !== valor) { CONFIG[key] = valor; mudou = true; }
    }
    if (mudou) { vigia.atualizarGestos(); log('configuração: atalhos de pânico ajustados no treino', 'gray'); }
  }).unref();
}

/** Diz ao atalho de qual navegador são as janelas. */
async function avisarPanico() {
  try {
    const s = await state.browser.newBrowserCDPSession();
    const { processInfo } = await s.send('SystemInfo.getProcessInfo');
    await s.detach();
    const dono = processInfo.find(p => p.type === 'browser');
    panico.navegador(dono ? dono.id : 0);
    return dono ? dono.id : 0;
  } catch (e) {
    debug(`pânico: ${e.message}`);
    return 0;
  }
}

/** Janela escondida com som não adianta. Ao voltar, a pessoa dá o play. */
async function calarAbas() {
  const ctx = state.browser && state.browser.contexts()[0];
  if (!ctx) return;
  const calar = () => { for (const m of document.querySelectorAll('video, audio')) m.pause(); };
  await Promise.all(ctx.pages().flatMap(p => p.frames()).map(f => comTeto(safeEval(f, calar), 3000, null)));
}

/** Traz as janelas para a frente; sem navegador aberto, abre. */
function mostrarTudo() {
  panico.mostrar();
  return launchBrowser().catch(err => {
    logError('launchBrowser', err);
    log(`\n${err.message}\n`, 'red');
  });
}

/**
 * Aberto pelo grabanything.exe, abrir de novo com ele já aberto manda "mostrar" pela entrada: a
 * pessoa quer ver as janelas. A entrada fechar (o grabanything.exe saiu) não encerra nada.
 */
function atenderSegundaAbertura() {
  if (!process.env.ASTALA_ABRIDOR) return;
  require('readline').createInterface({ input: process.stdin }).on('line', l => {
    if (l.trim() === 'mostrar' && !shuttingDown) { debug('aberto de novo: mostrando as janelas'); mostrarTudo(); }
  }).on('error', () => {});
}

function setupTray() {
  return tray.create({
    // Nada para trazer de volta: o navegador não está aberto
    panico: () => (panico.escondido && !chrome.vivo(state.chromePid) && !state.browser ? mostrarTudo() : panico.alternar()),
    browser: mostrarTudo,
    folder: () => { ensureDirs(); openInExplorer(path.resolve(CONFIG.outputDir)); },
    log: () => openInExplorer(LOG_FILE),
    cancel: () => {
      const n = state.queue.total;
      state.queue.cancelAll();
      log(`⛔ ${n} download(s) cancelado(s).`, 'yellow');
    },
    clear: async () => {
      if (!state.browser) { log('⚠️ Abra o navegador primeiro.', 'yellow'); return; }
      const ctx = state.browser.contexts()[0];
      if (!ctx) return;
      await ctx.clearCookies();
      for (const page of ctx.pages()) {
        try {
          if (page.isClosed()) continue;
          const url = page.url();
          if (!url.startsWith('http')) continue;
          const session = await ctx.newCDPSession(page);
          await session.send('Storage.clearDataForOrigin', { origin: new URL(url).origin, storageTypes: 'all' });
          await session.detach();
          log(`🧹 Dados limpos: ${new URL(url).origin}`, 'cyan');
        } catch (e) { /* aba fechou */ }
      }
      log('✅ Cookies e storage limpos. Recarregue a página (F5).', 'green');
    },
    exit: () => { shutdown(0).catch(() => process.exit(0)); },
  });
}

// =============================================
// ENCERRAMENTO
// =============================================

let shuttingDown = false;

async function shutdown(code = 0) {
  if (shuttingDown) {
    // Segundo Ctrl+C: a pessoa não quer esperar
    log('   Encerrando agora.', 'gray');
    process.exit(code || 1);
  }
  shuttingDown = true;
  // Some tudo já; salvar as abas e fechar o navegador leva alguns segundos
  if (chrome.vivo(state.chromePid)) panico.encerrar();
  if (state.fotoTimer) { clearTimeout(state.fotoTimer); state.fotoTimer = null; }

  if (state.queue.total > 0) {
    log(`\n⚠️ Encerrando com ${state.queue.total} download(s) em andamento.`, 'yellow');
    log('   O que já baixou fica salvo: baixar de novo o mesmo vídeo continua de onde parou.', 'gray');
  }

  // Cancela já, para o ffmpeg fechar os arquivos enquanto as abas são salvas
  state.queue.cancelAll();

  // Fotografa as abas ANTES de derrubar o navegador, e espera de verdade.
  // Antes isto só acontecia no evento `disconnected`, disparado e esquecido: o
  // process.exit em 300 ms chegava primeiro e encerrar o programa custava o
  // conjunto de abas que estava aberto.
  if (state.browser) {
    try {
      log('   Salvando as abas abertas...', 'gray');
      const nome = `Ao encerrar — ${new Date().toLocaleString('pt-BR')}`;
      const salva = await comTeto(salvarSessaoAtual(null, { auto: true, name: nome }), 8000, null);
      if (salva) sessionsLib.apagarRetrato();
    } catch (e) {
      logError('sessaoAoEncerrar', e);
    }
  }

  // Sair antes de o ffmpeg escrever o fim do arquivo deixaria um mp4 que não abre
  if (!await state.queue.ocioso(10000)) debug('encerrando com download que não respondeu ao cancelamento');

  for (const page of [...state.pages.keys()]) cleanupPage(page);
  await tray.destroy();

  if (state.browser) {
    const browser = state.browser;
    state.browser = null;
    await chrome.fecharNavegador(CONFIG.debugPort, state.chromePid);
    browser.close().catch(() => {});
  } else await chrome.fecharNavegador(CONFIG.debugPort, state.chromePid);
  vigia.fechar();
  panico.parar();
  rota.parar();

  setTimeout(() => process.exit(code), 300).unref();
}

// =============================================
// DIAGNÓSTICO
// =============================================

async function runCheck() {
  log('\n🔎 Diagnóstico do ambiente\n', 'cyan');

  const rows = [];
  const browser = chrome.findBrowser();
  rows.push(['Navegador', browser ? `${browser.label} — ${browser.path}` : 'NÃO ENCONTRADO', Boolean(browser)]);

  const ff = ffmpeg.resolveBinary('ffmpeg');
  rows.push(['FFmpeg', ff ? `${ff} (v${ffmpeg.ffmpegMajor()})` : 'NÃO ENCONTRADO', Boolean(ff)]);

  const fp = ffmpeg.resolveBinary('ffprobe');
  rows.push(['FFprobe', fp || 'não encontrado (opcional)', true]);

  rows.push(['Node', process.version, true]);
  rows.push(['Pasta de downloads', CONFIG.outputDir, fs.existsSync(CONFIG.outputDir)]);
  rows.push(['Pasta temporária', CONFIG.tempDir, fs.existsSync(CONFIG.tempDir)]);
  for (const t of listaDeProxies()) rows.push(['Proxy (só para abrir sites)', `${mascarar(t)} — ${CONFIG.proxySites.length} site(s)`, true]);
  rows.push([
    'Perfil do navegador',
    CONFIG.userDataDir + (CONFIG.profileDirectory ? `  (perfil: ${CONFIG.profileDirectory})` : ''),
    true,
  ]);

  // Extensões só sobem se o navegador ainda aceitar --load-extension
  const extDir = path.join(__dirname, 'extensions');
  if (fs.existsSync(extDir)) {
    const major = browser ? chrome.browserMajor(browser.path) : 0;
    const podeCarregar = major > 0 && major < chrome.PRIMEIRA_VERSAO_SEM_LOAD_EXTENSION;
    rows.push([
      'Extensões (extensions/)',
      podeCarregar
        ? 'serão carregadas'
        : `IGNORADAS — ${browser ? browser.label : 'o navegador'} ${major || '?'} removeu --load-extension`,
      podeCarregar,
    ]);
  }
  rows.push(['Configurações', fs.existsSync(SETTINGS_FILE) ? SETTINGS_FILE : '(usando padrões)', true]);
  rows.push(['Log', LOG_FILE, true]);

  const portBusy = await chrome.isPortOpen(CONFIG.debugPort);
  const cdp = portBusy ? await chrome.debuggerInfo(CONFIG.debugPort) : null;
  rows.push([
    `Porta ${CONFIG.debugPort}`,
    portBusy ? (cdp ? `ocupada por ${cdp.Browser} (será reaproveitada)` : 'OCUPADA por outro processo') : 'livre',
    !portBusy || Boolean(cdp),
  ]);

  const width = Math.max(...rows.map(r => r[0].length));
  for (const [label, value, ok] of rows) {
    const mark = ok ? `${colors.green}✓${colors.reset}` : `${colors.red}✗${colors.reset}`;
    console.log(`  ${mark} ${label.padEnd(width)}  ${value}`);
  }

  const problems = rows.filter(r => !r[2]);
  console.log('');
  if (!ff) log(ffmpeg.missingMessage() + '\n', 'yellow');
  if (!browser) log('Instale o Google Chrome ou defina "chromePath" no settings.json.\n', 'yellow');
  if (!problems.length) log('Tudo certo.\n', 'green');
  return problems.length === 0;
}

// =============================================
// MODO CLI (baixar uma URL direto)
// =============================================

// No modo CLI, Ctrl+C cancela o download e espera o arquivo ser fechado
let cancelarCli = null;

async function runCli(url) {
  ensureDirs();
  log(`\n⬇️  Baixando: ${url}\n`, 'cyan');

  const hit = detect.classify(url, {}, { trustHeuristic: true }) || { kind: 'VIDEO', container: '' };
  const kind = hit.kind === 'SEGMENT' ? 'VIDEO' : hit.kind;
  const entry = {
    kind,
    url,
    source: detect.sourceName(url),
    title: path.basename(new URL(url).pathname).replace(/\.[^.]+$/, '') || detect.sourceName(url),
    quality: detect.qualityFromUrl(url) || '',
    container: hit.container,
  };
  const outputPath = nameLib.buildOutputPath(CONFIG.outputDir, entry, CONFIG.filenameTemplate,
    caminho => fileDl.podeRetomar(caminho, url));
  const headers = httpLib.sanitizeHeaders({ referer: new URL(url).origin + '/' });

  let lastLine = '';
  const onProgress = stats => {
    const s = typeof stats === 'number' ? { percent: stats } : (stats || {});
    const line = `   ${s.percent >= 0 ? s.percent + '%' : ''} ${s.speedText || ''} ${s.segments ? '· segmentos ' + s.segments : ''}`;
    if (line !== lastLine) { lastLine = line; process.stdout.write('\r' + line.padEnd(60)); }
  };

  const controller = new AbortController();
  cancelarCli = () => controller.abort();

  try {
    let result;
    if (kind === 'HLS' || kind === 'DASH') {
      result = await streamDl.downloadStream({
        source: url, headers, outputPath, type: kind,
        quality: CONFIG.quality, signal: controller.signal,
        onProgress, onStage: s => log(`   ${s}`, 'gray'),
      });
    } else {
      const r = await fileDl.downloadFile({
        url, headers, outputPath, signal: controller.signal, onProgress, pequenoOk: kind === 'SUBTITLE',
      });
      result = { output: outputPath, bytes: r.bytes };
    }
    console.log('');
    if (result.partial) log(`⏹️  Cancelado — trecho salvo: ${result.output}\n`, 'yellow');
    else log(`✅ Salvo: ${result.output}\n`, 'green');
    return result.partial ? 130 : 0;
  } catch (err) {
    console.log('');
    logError('cli', err);
    return 1;
  }
}

// =============================================
// MAIN
// =============================================

async function main() {
  const args = process.argv.slice(2);
  for (const aviso of avisosConfig) log(`⚠️  ${aviso}`, 'yellow');

  if (args.includes('--check') || args.includes('-c')) {
    const ok = await runCheck();
    process.exit(ok ? 0 : 1);
  }

  const urlArg = args.find(a => /^https?:\/\//i.test(a));
  if (urlArg) {
    const code = await runCli(urlArg);
    process.exit(code);
  }

  ensureDirs();
  cleanTemp();
  // O pânico também esconde o terminal do programa, e o reconhece por este título
  if (process.stdout.isTTY) process.title = 'GrabAnything';

  log('\n🎬 GrabAnything', 'cyan');
  log('═══════════════════════\n', 'cyan');

  if (!ffmpeg.isAvailable() && process.platform === 'win32' && CONFIG.ffmpegAuto !== false) {
    // Primeira vez: baixa sozinho enquanto o navegador abre. Só HLS/DASH esperam por ele
    log('📦 FFmpeg não encontrado: baixando (só na primeira vez, cerca de 120 MB)...', 'yellow');
    ffmpeg.baixar({ aoAndar: f => { if (Math.round(f * 100) % 25 < 5) log(`   ffmpeg: ${Math.round(f * 100)}%`, 'gray'); } })
      .then(p => log(`✅ FFmpeg pronto (${p}).`, 'green'))
      .catch(e => { log(`⚠️  Não consegui baixar o FFmpeg: ${e.message}`, 'yellow'); log(ffmpeg.missingMessage(), 'gray'); });
  } else if (!ffmpeg.isAvailable()) {
    log('⚠️  FFmpeg não encontrado — downloads de HLS/DASH não vão funcionar.', 'yellow');
    log(ffmpeg.missingMessage(), 'gray');
    console.log('');
  }

  guardadas.semFocoFalso();
  acompanharTreino();
  atenderSegundaAbertura();
  // Antes do navegador: a tela precisa estar pronta quando ele aparecer
  ligarPanico().catch(e => debug(`pânico: ${e.message}`));

  try {
    if (CONFIG.tray && setupTray()) {
      updateTrayTooltip();
      log('🔔 Ícone na bandeja do sistema ativo.', 'green');
    } else if (CONFIG.tray) {
      log('⚠️  Sem o grabanything.exe não há ícone na bandeja nem atalho de pânico. Para criar: npm run casca', 'yellow');
    }
  } catch (err) {
    // Sem bandeja o programa ainda funciona — só perde o menu
    logError('bandeja', err);
    log('⚠️  Bandeja indisponível; use Ctrl+C para encerrar.', 'yellow');
  }

  try {
    await launchBrowser();
  } catch (err) {
    log(`\n❌ ${err.message}\n`, 'red');
    log('   Use o menu da bandeja para tentar de novo.\n', 'yellow');
  }

  setTimeout(apagarTelaAntiga, 60000).unref();

  // Mantém o processo vivo
  await new Promise(() => {});
}

process.on('SIGINT', () => {
  if (cancelarCli) { const cancelar = cancelarCli; cancelarCli = null; cancelar(); return; }
  log('\n👋 Encerrando...', 'yellow');
  shutdown(0).catch(() => process.exit(0));
});
process.on('SIGTERM', () => { shutdown(0).catch(() => process.exit(0)); });

// Fechar a janela do terminal no X manda CTRL_CLOSE_EVENT, que o Node entrega
// como SIGHUP; Ctrl+Break vira SIGBREAK. Sem tratar, o auxiliar da bandeja
// sobrevivia e o ícone ficava lá.
for (const sinal of ['SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sinal, () => {
      log(`
👋 Encerrando (${sinal})...`, 'yellow');
      shutdown(0).catch(() => process.exit(0));
    });
  } catch (e) { /* sinal não existe nesta plataforma */ }
}

// Gerenciadores de processo (pm2 no Windows) não têm sinal para mandar: avisam por
// mensagem, e sem isto o encerramento seria um kill seco.
if (process.send) process.on('message', m => { if (m === 'shutdown') shutdown(0).catch(() => process.exit(0)); });

process.on('unhandledRejection', err => {
  logError('unhandledRejection', err instanceof Error ? err : new Error(String(err)));
});

// Sem isso, qualquer exceção síncrona derruba o programa inteiro
process.on('uncaughtException', err => {
  logError('uncaughtException', err);
  if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) shutdown(1).catch(() => process.exit(1));
});

main().catch(err => {
  logError('fatal', err);
  shutdown(1).catch(() => process.exit(1));
});
