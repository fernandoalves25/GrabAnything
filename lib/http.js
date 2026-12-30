'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { pipeline } = require('stream');
const { URL } = require('url');
const { CONFIG } = require('./config');
const { debug } = require('./logger');
const { mesmoSite } = require('./url');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Agentes com keep-alive: reaproveitar sockets é o que dá velocidade no multi-thread
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, timeout: 60000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, timeout: 60000 });

// Headers que NUNCA podem ser repassados numa nova requisição.
// `:authority`/`:method`/... vêm do Playwright quando a página usa HTTP/2 e fazem
// o http.request do Node estourar ERR_INVALID_HTTP_TOKEN.
const FORBIDDEN_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
  'transfer-encoding', 'upgrade', 'te', 'trailer', 'expect',
  'content-length', 'content-encoding',
  'range', 'if-range', 'if-none-match', 'if-modified-since',
  'accept-encoding', // pedimos identity para não ter que descomprimir por range
]);

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Deixa um objeto de headers seguro para uso com http.request:
 * remove pseudo-headers HTTP/2, hop-by-hop, nomes inválidos e valores com CR/LF.
 */
function sanitizeHeaders(headers = {}, extra = {}) {
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(headers || {})) {
    if (!rawKey || rawValue === undefined || rawValue === null) continue;
    const key = String(rawKey).toLowerCase();
    if (key.startsWith(':')) continue;             // pseudo-header HTTP/2
    if (FORBIDDEN_HEADERS.has(key)) continue;
    if (!TOKEN_RE.test(key)) continue;             // nome inválido derrubaria a request
    const value = String(rawValue).replace(/[\r\n]+/g, ' ').trim();
    if (!value) continue;
    out[key] = value;
  }
  for (const [k, v] of Object.entries(extra || {})) {
    if (v === undefined || v === null || v === '') continue;
    out[String(k).toLowerCase()] = String(v).replace(/[\r\n]+/g, ' ').trim();
  }
  if (!out['user-agent']) out['user-agent'] = CONFIG.realUserAgent || DEFAULT_UA;
  if (!out['accept']) out['accept'] = '*/*';
  out['accept-encoding'] = 'identity';
  return out;
}

/** Junta cookies novos sem duplicar os que já existem no header. */
function mergeCookies(headers, cookieString) {
  if (!cookieString) return headers;
  const existing = headers['cookie'];
  if (!existing) {
    headers['cookie'] = cookieString;
    return headers;
  }
  const seen = new Set(existing.split(';').map(c => c.split('=')[0].trim()));
  const add = cookieString.split(';')
    .map(c => c.trim())
    .filter(c => c && !seen.has(c.split('=')[0].trim()));
  if (add.length) headers['cookie'] = existing + '; ' + add.join('; ');
  return headers;
}

/**
 * Headers para seguir de uma URL a outra. Cookies e credenciais são do site de
 * origem: ao cair em outro domínio eles não vão junto, como no navegador.
 */
function headersPara(headers, de, para) {
  if (mesmoSite(de, para)) return headers;
  const out = { ...headers };
  delete out.cookie;
  delete out.authorization;
  return out;
}

/** Espera que termina na hora se o download for cancelado. */
function esperar(ms, signal) {
  return new Promise(resolve => {
    if (signal && signal.aborted) return resolve();
    const fim = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', fim);
      resolve();
    };
    const timer = setTimeout(fim, ms);
    if (signal) signal.addEventListener('abort', fim, { once: true });
  });
}

function isRedirect(status) {
  return [301, 302, 303, 307, 308].includes(status);
}

/**
 * Requisição HTTP(S) crua com redirects, timeout de inatividade e descompressão.
 * Resolve com { res, url, status, headers } — `res` é um stream já descomprimido.
 * O chamador é responsável por consumir ou destruir `res`.
 */
function request(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    range = null,
    timeout = CONFIG.downloadTimeout,
    maxRedirects = 6,
    signal = null,
  } = options;

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };

    const go = (currentUrl, redirectsLeft, cookieJar, headersAtuais) => {
      let urlObj;
      try {
        urlObj = new URL(currentUrl);
      } catch (e) {
        return done(reject, new Error(`URL inválida: ${currentUrl}`));
      }
      if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
        return done(reject, new Error(`Protocolo não suportado: ${urlObj.protocol}`));
      }

      const isHttps = urlObj.protocol === 'https:';
      const proto = isHttps ? https : http;

      const reqHeaders = { ...headersAtuais };
      if (cookieJar) mergeCookies(reqHeaders, cookieJar);
      if (range) reqHeaders['range'] = `bytes=${range.start}-${range.end === undefined ? '' : range.end}`;

      const req = proto.request(currentUrl, {
        method,
        headers: reqHeaders,
        agent: isHttps ? httpsAgent : httpAgent,
      }, (res) => {
        if (isRedirect(res.statusCode) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return done(reject, new Error('Muitos redirects'));
          let next;
          try {
            next = new URL(res.headers.location, currentUrl).href;
          } catch (e) {
            return done(reject, new Error('Location de redirect inválido'));
          }
          // Alguns CDNs entregam a sessão no redirect
          const setCookie = res.headers['set-cookie'];
          let jar = setCookie
            ? [cookieJar, setCookie.map(c => c.split(';')[0]).join('; ')].filter(Boolean).join('; ')
            : cookieJar;
          if (!mesmoSite(currentUrl, next)) jar = null;
          return go(next, redirectsLeft - 1, jar, headersPara(headersAtuais, currentUrl, next));
        }

        // Descomprime se o servidor ignorou o `identity`
        const encoding = (res.headers['content-encoding'] || '').toLowerCase();
        let stream = res;
        let descompressor = null;
        if (encoding === 'gzip' || encoding === 'x-gzip') descompressor = zlib.createGunzip();
        else if (encoding === 'deflate') descompressor = zlib.createInflate();
        else if (encoding === 'br') descompressor = zlib.createBrotliDecompress();
        // pipeline e não pipe: com pipe, uma conexão que cai no meio não chega ao
        // descompressor e a leitura espera para sempre por um fim que não vem.
        if (descompressor) stream = pipeline(res, descompressor, () => {});

        done(resolve, {
          res: stream,
          raw: res,
          url: currentUrl,
          status: res.statusCode,
          headers: res.headers,
          compressed: stream !== res,
        });
      });

      // Timeout de inatividade — dispara se o socket ficar mudo, não no total
      req.setTimeout(timeout, () => {
        req.destroy(new Error(`Timeout (${timeout}ms) em ${urlObj.hostname}`));
      });
      req.on('error', err => done(reject, err));

      if (signal) {
        if (signal.aborted) { req.destroy(); return done(reject, new Error('Cancelado')); }
        const aoCancelar = () => {
          req.destroy();
          done(reject, new Error('Cancelado'));
        };
        signal.addEventListener('abort', aoCancelar, { once: true });
        // Um stream longo faz milhares de requisições com o mesmo signal
        req.once('close', () => signal.removeEventListener('abort', aoCancelar));
      }

      req.end();
    };

    go(url, maxRedirects, null, headers);
  });
}

/** Lê uma resposta inteira em Buffer, com teto de tamanho. */
function readBody(res, maxBytes = Infinity) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        res.destroy();
        reject(new Error(`Resposta maior que o limite (${maxBytes} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
    // Depois de um 'end' normal isto não tem efeito: a promise já resolveu
    res.on('close', () => reject(new Error('A conexão caiu antes do fim da resposta')));
  });
}

/**
 * GET completo devolvendo Buffer, com retry.
 * Um 503 passageiro no manifest não pode derrubar o download inteiro.
 */
async function fetchBuffer(url, options = {}) {
  const tentativas = options.retries === undefined ? 3 : options.retries;
  let ultimoErro;

  for (let n = 1; n <= Math.max(1, tentativas); n++) {
    try {
      const r = await request(url, options);
      if (r.status < 200 || r.status >= 300) {
        r.res.destroy();
        const err = new Error(`HTTP ${r.status}`);
        err.status = r.status;
        throw err;
      }
      const body = await readBody(r.res, options.maxBytes || 64 * 1024 * 1024);
      return { body, url: r.url, headers: r.headers, status: r.status };
    } catch (err) {
      ultimoErro = err;
      if (options.signal && options.signal.aborted) break;
      if (err.status && isFatalStatus(err.status)) break;
      if (n < tentativas) await esperar(backoff(n), options.signal);
      if (options.signal && options.signal.aborted) break;
    }
  }
  throw ultimoErro;
}

/** GET completo devolvendo texto (manifests, playlists). */
async function fetchText(url, options = {}) {
  const r = await fetchBuffer(url, { maxBytes: 16 * 1024 * 1024, ...options });
  return { text: r.body.toString('utf-8'), url: r.url, headers: r.headers };
}

/** Erros que não adianta retentar. */
function isFatalStatus(status) {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/** Espera com backoff exponencial + jitter. */
function backoff(attempt) {
  const base = CONFIG.retryDelay * Math.pow(1.8, attempt - 1);
  const jitter = Math.random() * 400;
  return Math.min(base + jitter, 20000);
}

/**
 * Baixa um intervalo [start, end] com retry.
 * Retorna um Buffer com no máximo o tamanho pedido: pode vir menos.
 */
async function downloadRange(url, headers, start, end, options = {}) {
  const attempts = options.retries || CONFIG.retryAttempts;
  const expected = end - start + 1;
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let contados = 0;                      // já informados em onBytes nesta tentativa
    const contar = n => { contados += n; if (options.onBytes && n) options.onBytes(n); };
    const veio = [];                       // o que chegou, se a conexão cair no meio
    try {
      const r = await request(url, {
        headers,
        range: { start, end },
        timeout: options.timeout || CONFIG.downloadTimeout,
        signal: options.signal,
      });

      if (r.status === 200 && start > 0) {
        r.res.destroy();
        throw new Error('Servidor ignorou o Range (retornou 200)');
      }
      if (r.status !== 206 && r.status !== 200) {
        r.res.destroy();
        const err = new Error(`HTTP ${r.status}`);
        err.status = r.status;
        throw err;
      }

      if (options.onBytes) r.res.on('data', c => contar(Math.min(c.length, expected - contados)));
      if (options.aceitarParcial && !r.compressed) r.res.on('data', c => veio.push(c));
      const body = await readBody(r.res, expected + 1024 * 1024);
      if (body.length === 0) throw new Error('Resposta vazia');
      // Servidores flakey às vezes entregam menos que o pedido; devolvemos o que veio
      // e o chamador reposiciona o cursor — mas só se não for o range inteiro faltando.
      // A mais nunca: o excedente é do pedaço seguinte.
      return body.length > expected ? body.subarray(0, expected) : body;
    } catch (err) {
      lastError = err;
      if (veio.length && !(options.signal && options.signal.aborted)) return Buffer.concat(veio).subarray(0, expected);
      contar(-contados);                   // o que veio nesta tentativa se perdeu
      if (err.status && isFatalStatus(err.status)) break;
      if (options.signal && options.signal.aborted) break;
      if (attempt < attempts) {
        const delay = backoff(attempt);
        debug(`downloadRange retry ${attempt}/${attempts} (${err.message}) em ${delay}ms — ${url.slice(0, 120)}`);
        if (options.onRetry) options.onRetry(attempt, err, delay);
        await esperar(delay, options.signal);
        if (options.signal && options.signal.aborted) break;
      }
    }
  }
  throw lastError || new Error('Falha desconhecida no range');
}

/**
 * Sonda o servidor: descobre tamanho, suporte a Range, URL final e content-type.
 * Usa GET com Range: bytes=0-0 (HEAD é bloqueado/mentiroso em muitos CDNs).
 */
async function probe(url, headers, options = {}) {
  const result = {
    rangeable: false,
    totalSize: 0,
    finalUrl: url,
    contentType: '',
    contentDisposition: '',
    etag: '',
    status: 0,
    ok: false,
    error: null,
  };

  try {
    const r = await request(url, {
      headers,
      range: { start: 0, end: 0 },
      timeout: options.timeout || 15000,
      signal: options.signal,
    });

    result.status = r.status;
    result.finalUrl = r.url;
    result.contentType = (r.headers['content-type'] || '').toLowerCase();
    result.contentDisposition = r.headers['content-disposition'] || '';
    result.etag = r.headers['etag'] || '';
    result.ok = r.status >= 200 && r.status < 300;

    const acceptRanges = (r.headers['accept-ranges'] || '').toLowerCase();
    const contentRange = r.headers['content-range'] || '';
    const contentLength = parseInt(r.headers['content-length'] || '0', 10);

    // Corta o socket assim que temos os headers — se o servidor ignorou o Range,
    // o body pode ser o arquivo inteiro.
    try { r.raw.destroy(); } catch (e) {}
    try { r.res.destroy(); } catch (e) {}

    const m = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
    if (m) result.totalSize = parseInt(m[1], 10);
    else if (r.status === 200 && contentLength > 0 && !r.compressed) result.totalSize = contentLength;

    result.rangeable = result.totalSize > 0 && (acceptRanges === 'bytes' || r.status === 206);
  } catch (err) {
    result.error = err;
  }

  // Fallback: se o probe com Range falhou, tenta um GET normal só para pegar o tamanho
  if (!result.ok && !result.totalSize) {
    try {
      const r = await request(url, { headers, timeout: 15000, signal: options.signal });
      result.status = r.status;
      result.finalUrl = r.url;
      result.contentType = (r.headers['content-type'] || '').toLowerCase();
      result.ok = r.status >= 200 && r.status < 300;
      const cl = parseInt(r.headers['content-length'] || '0', 10);
      result.etag = r.headers['etag'] || '';
      if (cl > 0 && !r.compressed) result.totalSize = cl;
      result.rangeable = (r.headers['accept-ranges'] || '').toLowerCase() === 'bytes' && result.totalSize > 0;
      try { r.raw.destroy(); } catch (e) {}
      try { r.res.destroy(); } catch (e) {}
      result.error = null;
    } catch (e) { /* mantém o erro original */ }
  }

  return result;
}

/** Extrai nome de arquivo do Content-Disposition, se houver. */
function filenameFromDisposition(disposition) {
  if (!disposition) return null;
  const star = disposition.match(/filename\*=(?:UTF-8'')?([^;]+)/i);
  if (star) {
    try { return decodeURIComponent(star[1].replace(/["']/g, '')); } catch (e) {}
  }
  const plain = disposition.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : null;
}

module.exports = {
  request,
  readBody,
  fetchBuffer,
  fetchText,
  downloadRange,
  probe,
  sanitizeHeaders,
  mergeCookies,
  headersPara,
  filenameFromDisposition,
  isFatalStatus,
  backoff,
  esperar,
  DEFAULT_UA,
};
