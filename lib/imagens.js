'use strict';

/**
 * Imagens da página: encontrar e baixar.
 *
 * Diferente de vídeo, imagem não é capturada sozinha: uma página comum tem
 * centenas, e elas soterrariam os vídeos na lista. A varredura roda quando a
 * pessoa abre a tela de imagens.
 */

const fsp = require('fs/promises');
const path = require('path');
const httpLib = require('./http');
const { sanitize } = require('./filename');
const { criarLimitador } = require('./queue');
const { debug } = require('./logger');

const MAX_BYTES = 200 * 1024 * 1024;

/**
 * Roda dentro de cada frame. Precisa ser autossuficiente.
 * Devolve [{ url, w, h, thumb, alt }], na ordem em que aparecem.
 */
function coletar() {
  const EXT = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|svg|ico|tiff?|heic|jxl)(\?|#|$)/i;
  const achadas = new Map();
  const ignoradas = new Set();        // pixels de rastreamento, que voltariam pela Performance API

  const juntar = (bruta, dados) => {
    if (!bruta || typeof bruta !== 'string' || achadas.size >= 1500) return;
    let url = bruta.trim();
    const d = dados || {};
    if (/^data:/i.test(url)) { if (!/^data:image\//i.test(url) || (url.length < 800 && !d.vetor)) return; }
    else if (!/^(blob|canvas):/i.test(url)) {
      try { url = new URL(url, document.baseURI).href; } catch (e) { return; }
      if (!/^https?:/i.test(url)) return;
    }
    if (d.w && d.h && d.w <= 3 && d.h <= 3) { ignoradas.add(url); return; }
    if (ignoradas.has(url)) return;
    const ja = achadas.get(url);
    if (ja) {
      if ((d.w || 0) > ja.w) { ja.w = d.w; ja.h = d.h || 0; }
      if (!ja.alt && d.alt) ja.alt = d.alt;
      return;
    }
    achadas.set(url, { url, w: d.w || 0, h: d.h || 0, thumb: d.thumb || '', alt: String(d.alt || '').trim().slice(0, 90) });
  };

  // O srcset lista a mesma imagem em vários tamanhos: interessa a maior
  const maiorDoSrcset = texto => {
    let melhor = null, peso = -1;
    for (const m of String(texto || '').matchAll(/([^\s,]\S*[^\s,])(?:\s+(\d+(?:\.\d+)?)([wx]))?\s*(?:,|$)/g)) {
      const p = m[2] ? parseFloat(m[2]) * (m[3] === 'x' ? 1000 : 1) : 0;
      if (p > peso) { peso = p; melhor = { url: m[1], w: m[3] === 'w' ? Math.round(p) : 0 }; }
    }
    return melhor;
  };

  const LAZY = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-full', 'data-full-src', 'data-large', 'data-zoom-image', 'data-hi-res-src', 'data-image'];
  const LAZY_SET = ['data-srcset', 'data-lazy-srcset'];
  let canvases = 0, svgs = 0;
  const telas = [];

  const varrer = raiz => {
    raiz.querySelectorAll('*').forEach(el => {
      const tag = el.tagName.toLowerCase();
      if (el.id === 'vdl-host') return;
      if (el.shadowRoot) varrer(el.shadowRoot);

      if (tag === 'img' || (tag === 'input' && el.type === 'image')) {
        const alt = el.alt || el.title;
        const w = el.naturalWidth || 0, h = el.naturalHeight || 0;
        const atual = el.currentSrc || el.src;
        const conj = [el.getAttribute('srcset'), ...LAZY_SET.map(a => el.getAttribute(a))];
        if (el.parentElement && el.parentElement.tagName === 'PICTURE') {
          el.parentElement.querySelectorAll('source').forEach(s => conj.push(s.srcset || s.getAttribute('data-srcset')));
        }
        let maior = null;
        for (const c of conj) { const m = maiorDoSrcset(c); if (m && (!maior || m.w > maior.w)) maior = m; }
        const lazy = LAZY.map(a => el.getAttribute(a)).filter(v => v && (EXT.test(v) || /^(https?:)?\/\//.test(v)));
        if (maior && maior.w > w) juntar(maior.url, { w: maior.w, h: w ? Math.round(h * maior.w / w) : 0, alt, thumb: atual });
        else juntar(atual, { w, h, alt });
        for (const l of lazy) juntar(l, { alt, thumb: w > 3 ? atual : '' });
      } else if (tag === 'video') {
        if (el.poster) juntar(el.poster, { alt: 'capa do vídeo' });
      } else if (tag === 'image') {
        juntar(el.getAttribute('href') || el.getAttribute('xlink:href'));
      } else if (tag === 'a') {
        // Miniatura que aponta para a imagem grande
        const dentro = el.querySelector('img');
        if (EXT.test(el.pathname || '')) juntar(el.href, { alt: (dentro && dentro.alt) || el.textContent, thumb: dentro ? dentro.currentSrc : '' });
      } else if (tag === 'meta') {
        if (/^(og:image(:secure_url|:url)?|twitter:image(:src)?)$/i.test(el.getAttribute('property') || el.name || '')) juntar(el.content, { alt: 'imagem de destaque' });
      } else if (tag === 'canvas') {
        // Leitores de mangá e editores desenham a imagem em vez de usar <img>
        if (canvases < 60 && el.width >= 100 && el.height >= 100) {
          try {
            const mini = document.createElement('canvas');
            const k = Math.min(1, 200 / Math.max(el.width, el.height));
            mini.width = Math.max(1, el.width * k); mini.height = Math.max(1, el.height * k);
            mini.getContext('2d').drawImage(el, 0, 0, mini.width, mini.height);
            const thumb = mini.toDataURL('image/jpeg', .7);     // falha se a tela tiver imagem de outro site
            telas.push(new WeakRef(el)); canvases += 1;
            juntar(`canvas:${telas.length - 1}`, { w: el.width, h: el.height, alt: 'desenho', thumb });
          } catch (e) { /* tela protegida */ }
        }
      } else if (tag === 'svg') {
        if (svgs < 60 && !el.parentElement?.closest('svg')) {
          const r = el.getBoundingClientRect();
          if (r.width >= 64 && r.height >= 64) {
            const copia = el.cloneNode(true);
            copia.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
            if (!copia.getAttribute('width')) { copia.setAttribute('width', Math.round(r.width)); copia.setAttribute('height', Math.round(r.height)); }
            const texto = new XMLSerializer().serializeToString(copia);
            if (texto.length < 500000) {
              svgs += 1;
              juntar('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(texto), { w: Math.round(r.width), h: Math.round(r.height), alt: 'vetor', vetor: true });
            }
          }
        }
        return;
      }

      const fundo = getComputedStyle(el).backgroundImage;
      if (fundo && fundo !== 'none') {
        for (const m of fundo.matchAll(/url\((["']?)(.*?)\1\)/g)) juntar(m[2], { alt: el.getAttribute('aria-label') || '' });
      }
    });
  };
  try { varrer(document); } catch (e) { /* documento em troca */ }

  // O que já passou pela página e saiu do DOM (carrosséis, visualizadores)
  try {
    for (const e of performance.getEntriesByType('resource')) {
      if (/^(img|image|input)$/.test(e.initiatorType) || EXT.test(e.name.split('?')[0])) juntar(e.name);
    }
  } catch (e) { /* sem Performance API */ }

  Object.defineProperty(self, '__telas', { value: telas, enumerable: false, configurable: true });
  return [...achadas.values()];
}

/** Lê, dentro da página, uma imagem que só existe nela (blob: ou canvas). */
async function lerDaPagina(url) {
  let blob;
  if (url.startsWith('canvas:')) {
    const ref = (self.__telas || [])[parseInt(url.slice(7), 10)];
    const tela = ref && ref.deref();
    if (!tela) return null;
    blob = await new Promise(r => tela.toBlob(r, 'image/png'));
  } else {
    blob = await (await fetch(url)).blob();
  }
  if (!blob) return null;
  const u = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Extensão pelo conteúdo. A URL e o Content-Type mentem com frequência. */
function extensaoDe(buf) {
  const s = buf.toString('latin1', 0, 16);
  if (s.startsWith('\x89PNG')) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (s.startsWith('GIF8')) return 'gif';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return 'webp';
  if (s.slice(4, 8) === 'ftyp') {
    if (/^avi[fs]/.test(s.slice(8, 12))) return 'avif';
    if (/^(heic|heix|hevc|mif1|msf1)/.test(s.slice(8, 12))) return 'heic';
  }
  if (s.startsWith('BM')) return 'bmp';
  if (s.startsWith('\0\0\x01\0')) return 'ico';
  if (s.startsWith('II*\0') || s.startsWith('MM\0*')) return 'tif';
  if (s.startsWith('\xff\x0a') || s.slice(4, 8) === 'JXL ') return 'jxl';
  const texto = buf.toString('utf-8', 0, 1024).replace(/^\uFEFF/, '').trimStart();
  if (/^(<\?xml[\s\S]*?\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[\s\S]*?>\s*)?<svg[\s>]/i.test(texto)) return 'svg';
  return null;
}

/** Nome legível, a partir do endereço ou da descrição da imagem. */
function nomeBase(item) {
  let nome = '';
  if (/^https?:/i.test(item.url)) {
    try { nome = decodeURIComponent(new URL(item.url).pathname.split('/').filter(Boolean).pop() || ''); } catch (e) { /* url estranha */ }
    nome = nome.replace(/\.[a-z0-9]{2,5}$/i, '');
  }
  // Nomes que são só um código não dizem nada; a descrição, sim
  if ((!nome || /^[0-9a-f_-]{16,}$/i.test(nome) || nome.length > 80) && item.alt) nome = item.alt;
  return sanitize(nome || item.alt || 'imagem', 80);
}

/** Conteúdo da imagem, por onde ela estiver acessível. */
async function obter(item, { headers, signal, frame, doNavegador }) {
  if (/^data:/i.test(item.url)) {
    const m = item.url.match(/^data:([^,]*),([\s\S]*)$/);
    if (!m) throw new Error('data: inválido');
    return /;base64/i.test(m[1]) ? Buffer.from(m[2], 'base64') : Buffer.from(decodeURIComponent(m[2]), 'utf-8');
  }
  if (/^(blob|canvas):/i.test(item.url)) {
    const b64 = frame ? await frame.evaluate(lerDaPagina, item.url) : null;
    if (!b64) throw new Error('a página já descartou esta imagem');
    return Buffer.from(b64, 'base64');
  }

  // O navegador já recebeu quase tudo que está na página. Usar isso é mais rápido,
  // não repete o pedido ao site e funciona com anti-hotlink e links de uso único.
  const pronto = doNavegador ? await doNavegador(item.url).catch(() => null) : null;
  if (pronto && extensaoDe(pronto)) return pronto;
  if (signal && signal.aborted) throw new Error('Cancelado');

  let erro;
  try {
    const r = await httpLib.fetchBuffer(item.url, { headers: await headers(item.url), signal, retries: 2, maxBytes: MAX_BYTES });
    if (extensaoDe(r.body)) return r.body;
    erro = new Error('o servidor respondeu algo que não é imagem');
  } catch (e) {
    erro = e;
  }
  throw erro;
}

/** Grava sem sobrescrever. Se já houver um arquivo idêntico, aproveita. */
async function gravar(dir, base, ext, buf) {
  for (let n = 0; n < 10000; n++) {
    const alvo = path.join(dir, `${base}${n ? ` (${n})` : ''}.${ext}`);
    try {
      await fsp.writeFile(alvo, buf, { flag: 'wx' });
      return { alvo, novo: true };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const st = await fsp.stat(alvo);
      if (st.size === buf.length && (await fsp.readFile(alvo)).equals(buf)) return { alvo, novo: false };
    }
  }
  throw new Error('nomes demais iguais na pasta');
}

/**
 * Baixa uma lista de imagens.
 * @returns {Promise<{salvas: number, repetidas: number, falhas: {url, erro}[], arquivos: string[], dir: string}>}
 */
async function baixar(itens, { dir, headers, signal, frameDe = () => null, doNavegador = null, onProgress }) {
  await fsp.mkdir(dir, { recursive: true });
  const vez = criarLimitador(6);
  const r = { salvas: 0, repetidas: 0, falhas: [], arquivos: [], dir };
  let feitas = 0;

  await Promise.all(itens.map(item => vez(async () => {
    if (signal && signal.aborted) return;
    try {
      const buf = await obter(item, { headers, signal, frame: frameDe(item), doNavegador });
      const ext = extensaoDe(buf);
      if (!ext) throw new Error('formato de imagem desconhecido');
      const { alvo, novo } = await gravar(dir, nomeBase(item), ext, buf);
      r.arquivos.push(alvo);
      if (novo) r.salvas += 1; else r.repetidas += 1;
    } catch (e) {
      if (signal && signal.aborted) return;
      r.falhas.push({ url: item.url.slice(0, 200), erro: e.message });
      debug(`imagem falhou: ${item.url.slice(0, 200)} — ${e.message}`);
    }
    feitas += 1;
    if (onProgress) onProgress(feitas, itens.length);
  })));
  return r;
}

module.exports = { coletar, baixar, extensaoDe, nomeBase };
