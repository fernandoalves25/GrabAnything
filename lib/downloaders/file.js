'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { CONFIG } = require('../config');
const { formatBytes, formatDuration, debug, log } = require('../logger');
const http = require('../http');
const { fecharParcial } = require('../parcial');
const { urlEstavel } = require('../url');

/**
 * Rastreia velocidade e ETA com média móvel curta.
 */
class SpeedMeter {
  constructor(total = 0, already = 0) {
    this.total = total;
    this.downloaded = already;
    this.startedAt = Date.now();
    this.samples = [];
    this.lastBytes = already;
    this.lastTime = Date.now();
  }
  add(bytes) {
    this.downloaded += bytes;
  }
  tick() {
    const now = Date.now();
    const elapsed = (now - this.lastTime) / 1000;
    if (elapsed >= 0.4) {
      const speed = Math.max(0, this.downloaded - this.lastBytes) / elapsed;   // uma tentativa perdida desconta
      this.samples.push(speed);
      if (this.samples.length > 6) this.samples.shift();
      this.lastBytes = this.downloaded;
      this.lastTime = now;
    }
  }
  get speed() {
    if (!this.samples.length) return 0;
    return this.samples.reduce((a, b) => a + b, 0) / this.samples.length;
  }
  get percent() {
    if (!this.total) return 0;
    return Math.min(100, Math.round((this.downloaded / this.total) * 100));
  }
  get eta() {
    const s = this.speed;
    if (!s || !this.total) return Infinity;
    return (this.total - this.downloaded) / s;
  }
  get stats() {
    return {
      downloaded: this.downloaded,
      total: this.total,
      percent: this.percent,
      speed: this.speed,
      speedText: this.speed ? formatBytes(Math.round(this.speed)) + '/s' : '',
      eta: this.eta,
    };
  }
}

function sidecarPath(partPath) {
  return partPath + '.meta.json';
}

/**
 * Lê os metadados de um `.part`, se ele for do mesmo arquivo e do mesmo modo.
 * O modo importa: por pedaços o `.part` já nasce com o tamanho final e cheio de
 * buracos; em conexão única ele cresce do começo. Trocar um pelo outro
 * entregaria um vídeo corrompido.
 */
async function readSidecar(partPath, expect) {
  try {
    const raw = JSON.parse(await fsp.readFile(sidecarPath(partPath), 'utf-8'));
    if (raw.modo !== expect.modo) return null;
    if (raw.totalSize !== expect.totalSize) return null;
    if (raw.chunkSize !== expect.chunkSize) return null;
    if (raw.urlKey !== expect.urlKey) return null;
    if (raw.etag && expect.etag && raw.etag !== expect.etag) return null;   // o arquivo mudou no servidor
    if (expect.modo === 'pedacos' && !Array.isArray(raw.completed)) return null;
    return raw;
  } catch (e) {
    return null;
  }
}

async function writeSidecar(partPath, data) {
  try {
    // Atômico: um metadado pela metade joga fora tudo que já foi baixado
    const alvo = sidecarPath(partPath);
    await fsp.writeFile(alvo + '.tmp', JSON.stringify(data), 'utf-8');
    await renomear(alvo + '.tmp', alvo);
  } catch (e) { /* não é fatal */ }
}

/** Renomeia insistindo um pouco: no Windows o antivírus segura arquivos recém-escritos. */
async function renomear(de, para) {
  for (let tentativa = 1; ; tentativa++) {
    try {
      return await fsp.rename(de, para);
    } catch (e) {
      if (tentativa >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await new Promise(r => setTimeout(r, 150 * tentativa));
    }
  }
}

/** Existe um `.part` deste mesmo link, em `outputPath`, para continuar? */
function podeRetomar(outputPath, url) {
  try {
    const raw = JSON.parse(fs.readFileSync(sidecarPath(outputPath + '.part'), 'utf-8'));
    return Boolean(raw.modo) && raw.totalSize > 0 && raw.urlKey === urlEstavel(url);
  } catch (e) {
    return false;
  }
}

async function removeSidecar(partPath) {
  try { await fsp.unlink(sidecarPath(partPath)); } catch (e) { /* ok */ }
}

/**
 * Até onde o link deixa baixar. Alguns servidores assinam no próprio link um teto
 * (`response_limit`) e respondem vazio dali em diante: é a prévia que o site libera.
 * Mexer nele invalida a assinatura; o que dá é baixar até ali e avisar.
 */
function limiteDoLink(url) {
  try {
    const n = parseInt(new URL(url).searchParams.get('response_limit') || '0', 10);
    return n > 0 ? n : 0;
  } catch (e) {
    return 0;
  }
}

/** Marca o erro de rede com o que dá para aproveitar: os bytes seguidos desde o começo. */
function interrompido(erro, partPath, contiguo) {
  if (!http.isFatalStatus(erro.status)) Object.assign(erro, { contiguo, partPath });
  return erro;
}

/**
 * Pede o link outra vez, a quem o entregou. Só serve se levar ao mesmo arquivo:
 * emendar pedaços de arquivos diferentes daria um vídeo corrompido.
 */
async function linkNovo({ urlOriginal, headers, totalSize, signal, renovar }, atual) {
  for (const pedir of [renovar, () => urlOriginal]) {
    try {
      const u = pedir && await pedir();
      if (!u) continue;
      const probe = await http.probe(u, headers, { signal });
      if (probe.ok && probe.totalSize === totalSize && probe.finalUrl !== atual) return probe.finalUrl;
    } catch (e) {
      debug(`link novo: ${e.message}`);
    }
  }
  return null;
}

/**
 * Download com N conexões paralelas por range, com retomada.
 *
 * @returns {Promise<{bytes:number, resumed:boolean, threads:number}>}
 */
async function downloadRanged(opts) {
  const {
    url, headers, outputPath, totalSize,
    threads = CONFIG.threads,
    chunkSize = CONFIG.chunkSize,
    urlOriginal = url, etag = '',
    onProgress, signal,
  } = opts;

  const partPath = outputPath + '.part';
  const totalChunks = Math.ceil(totalSize / chunkSize);
  const expect = { modo: 'pedacos', totalSize, chunkSize, urlKey: urlEstavel(urlOriginal), etag };

  let completed = new Set();
  let resumed = false;

  // Tenta retomar um download interrompido
  if (fs.existsSync(partPath)) {
    const sidecar = await readSidecar(partPath, expect);
    if (sidecar) {
      completed = new Set(sidecar.completed.filter(i => Number.isInteger(i) && i >= 0 && i < totalChunks));
      resumed = completed.size > 0;
      if (resumed) {
        log(`   ↻ Retomando: ${completed.size}/${totalChunks} pedaços já baixados`, 'cyan');
      }
    } else {
      // Sidecar incompatível — recomeça do zero
      try { await fsp.unlink(partPath); } catch (e) {}
      await removeSidecar(partPath);
    }
  }

  const handle = await fsp.open(partPath, fs.existsSync(partPath) ? 'r+' : 'w+');
  // Pré-aloca para evitar fragmentação e falhar cedo se não houver espaço
  try { await handle.truncate(totalSize); } catch (e) { /* alguns FS não suportam */ }

  // O último pedaço costuma ser menor que os outros
  const tamanhoDe = i => Math.min(chunkSize, totalSize - i * chunkSize);
  const meter = new SpeedMeter(totalSize, [...completed].reduce((soma, i) => soma + tamanhoDe(i), 0));

  let persistTimer = null;
  const persist = () => {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writeSidecar(partPath, { ...expect, completed: [...completed] });
    }, 2000);
  };

  let aborted = false;
  let endereco = url;
  let maisConexoes = 0;
  const parcial = new Map();             // pedaço -> bytes já gravados do começo dele
  const cancelado = () => Boolean(signal && signal.aborted);
  const inicioDe = i => i * chunkSize + (parcial.get(i) || 0);
  const contar = n => {
    meter.add(n);
    meter.tick();
    if (onProgress && n > 0) onProgress(meter.stats);
  };
  const gravados = () => [...completed].reduce((soma, i) => soma + tamanhoDe(i), 0) + [...parcial].reduce((soma, [i, n]) => soma + (completed.has(i) ? 0 : n), 0);

  /** Vários pedaços ao mesmo tempo. Quem falha devolve o pedaço e para; os outros seguem. */
  const porPedacos = async ({ conexoes, tentativas }) => {
    const fila = [];
    for (let i = 0; i < totalChunks; i++) if (!completed.has(i) && (!limite || i * chunkSize < limite)) fila.push(i);
    const quantas = Math.max(1, Math.min(conexoes, fila.length));
    maisConexoes = Math.max(maisConexoes, quantas);
    let erro = null;
    await Promise.all(Array.from({ length: quantas }, async () => {
      while (fila.length && !cancelado()) {
        const index = fila.shift();
        const fimDoPedaco = index * chunkSize + tamanhoDe(index) - 1;
        const end = limite ? Math.min(fimDoPedaco, limite - 1) : fimDoPedaco;
        try {
          // Servidores às vezes entregam menos bytes que o pedido, ou caem no meio: completa o buraco
          for (let volta = 0; inicioDe(index) <= end; volta++) {
            if (volta >= 40) throw new Error(`Pedaço ${index} incompleto após várias tentativas`);
            const cursor = inicioDe(index);
            // Conta conforme chega: num servidor lento um pedaço leva mais de um minuto,
            // e a barra pareceria travada até ele terminar
            const buf = await http.downloadRange(endereco, headers, cursor, end, { signal, retries: tentativas, aceitarParcial: true, onBytes: contar });
            await handle.write(buf, 0, buf.length, cursor);
            parcial.set(index, cursor + buf.length - index * chunkSize);
          }
          // Cortado pelo teto do link: o resto deste pedaço nunca vem, e ele não conta como inteiro
          if (end === fimDoPedaco) { completed.add(index); persist(); }
        } catch (e) {
          fila.unshift(index);
          erro = e;
          return;
        }
      }
    }));
    return fila.length ? erro : null;
  };

  /** Um pedido só, do primeiro buraco até o fim: é assim que o player do navegador lê. */
  const continuo = async () => {
    let i = 0;
    while (completed.has(i)) i++;
    let pos = inicioDe(i);
    try {
      const r = await http.request(endereco, { headers, range: { start: pos }, timeout: CONFIG.downloadTimeout, signal });
      if (r.status !== 206) {
        r.res.destroy();
        const e = new Error(`HTTP ${r.status}`);
        e.status = r.status;
        throw e;
      }
      for await (const c of r.res) {
        const atual = Math.floor(pos / chunkSize);
        await handle.write(c, 0, c.length, pos);
        pos += c.length;
        if (!completed.has(atual)) contar(c.length);
        for (let k = atual; k * chunkSize < pos && k < totalChunks; k++) {
          const veio = Math.min(pos - k * chunkSize, tamanhoDe(k));
          if (!completed.has(k)) parcial.set(k, Math.max(parcial.get(k) || 0, veio));
          if (veio === tamanhoDe(k)) { completed.add(k); persist(); }
        }
      }
      return completed.size < totalChunks ? new Error('o servidor encerrou antes do fim') : null;
    } catch (e) {
      return e;
    }
  };

  // Do mais rápido ao mais comportado. Só muda de jeito quando o atual não anda mais
  let limite = limiteDoLink(endereco);
  if (limite >= totalSize) limite = 0;
  if (limite) log(`   ⚠️ O link deste vídeo só libera os primeiros ${formatBytes(limite)} de ${formatBytes(totalSize)}. Baixando até ali.`, 'yellow');
  const contiguo = () => { let i = 0; while (completed.has(i)) i++; return Math.min(totalSize, inicioDe(i)); };
  const noTeto = () => limite > 0 && contiguo() >= limite;

  const jeitos = [
    { faz: () => porPedacos({ conexoes: threads, tentativas: 3 }) },
    { nome: 'uma conexão só, com o link renovado', novoLink: true, faz: () => porPedacos({ conexoes: 1, tentativas: 2 }) },
    { nome: 'um pedido contínuo, como o player', faz: continuo },
  ];
  let erro = null;

  try {
    for (let n = 0, voltas = 0; n < jeitos.length && completed.size < totalChunks && !noTeto() && !cancelado();) {
      const jeito = jeitos[n], antes = gravados();
      if (jeito.novoLink && !jeito.renovado) {
        jeito.renovado = true;
        const novo = await linkNovo(opts, endereco);
        if (novo) endereco = novo;
        else if (erro && http.isFatalStatus(erro.status)) break;      // recusado, e não há outro link
      }
      erro = await jeito.faz();
      if (!erro || cancelado()) continue;
      // Andou: a conexão é ruim, mas o jeito funciona
      if (gravados() - antes >= Math.min(chunkSize, 512 * 1024) && voltas < 60) { voltas += 1; await http.esperar(500, signal); continue; }
      n += 1;
      if (n < jeitos.length) log(`   ⚠️ O servidor parou de responder (${erro.message}). Tentando de outro jeito: ${jeitos[n].nome}...`, 'yellow');
    }
  } finally {
    aborted = cancelado();
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    await writeSidecar(partPath, { ...expect, completed: [...completed] });
    try { await handle.sync(); } catch (e) { /* ok */ }
    await handle.close();
  }

  if (aborted) throw new Error('Cancelado pelo usuário');
  if (completed.size !== totalChunks) {
    const e = interrompido(noTeto() ? new Error('limite do link') : erro || new Error('Download incompleto'), partPath, contiguo());
    if (noTeto()) e.limite = limite;
    throw e;
  }

  await renomear(partPath, outputPath);
  await removeSidecar(partPath);

  return { bytes: totalSize, resumed, threads: maisConexoes };
}

/**
 * Download em conexão única (servidor sem suporte a Range, ou arquivo pequeno),
 * com retomada oportunista: se o servidor aceitar Range numa nova tentativa,
 * continua de onde parou. Entre execuções só retoma com tamanho conhecido — sem
 * ele não há como saber se o arquivo no servidor ainda é o mesmo.
 */
async function downloadStreamed(opts) {
  const {
    url, headers, outputPath, totalSize = 0,
    urlOriginal = url, etag = '',
    onProgress, signal,
    retries = CONFIG.retryAttempts,
  } = opts;

  const partPath = outputPath + '.part';
  const expect = { modo: 'continuo', totalSize, urlKey: urlEstavel(urlOriginal), etag };
  let downloaded = 0;

  // Retoma se houver .part de uma tentativa anterior deste mesmo arquivo
  if (fs.existsSync(partPath)) {
    const sidecar = totalSize > 0 ? await readSidecar(partPath, expect) : null;
    const tamanho = (await fsp.stat(partPath)).size;
    if (sidecar && tamanho === totalSize) {
      // Já estava inteiro: só faltou renomear
      await renomear(partPath, outputPath);
      await removeSidecar(partPath);
      return { bytes: tamanho, resumed: true, threads: 1 };
    }
    if (sidecar && tamanho < totalSize) downloaded = tamanho;
    else await fsp.unlink(partPath);
  }
  const resumed = downloaded > 0;
  if (resumed) log(`   ↻ Retomando de ${formatBytes(downloaded)}`, 'cyan');
  if (totalSize > 0) await writeSidecar(partPath, expect);

  const meter = new SpeedMeter(totalSize, downloaded);
  let lastError = null;

  for (let attempt = 1, voltas = 0; attempt <= retries; attempt++) {
    if (signal && signal.aborted) throw new Error('Cancelado pelo usuário');
    const antes = downloaded;

    let writeStream = null;
    try {
      const r = await http.request(url, {
        headers,
        range: downloaded > 0 ? { start: downloaded } : null,
        timeout: CONFIG.downloadTimeout,
        signal,
      });

      if (r.status === 200 && downloaded > 0) {
        // Servidor ignorou o Range — recomeça do zero
        debug('Servidor ignorou Range no retry; reiniciando do zero');
        downloaded = 0;
        meter.downloaded = 0;
        try { await fsp.unlink(partPath); } catch (e) {}
      } else if (r.status === 416) {
        // O que temos não corresponde ao arquivo do servidor: do zero na próxima
        r.res.destroy();
        try { await fsp.unlink(partPath); } catch (e) {}
        throw new Error('o servidor recusou continuar de onde parou');
      } else if (r.status !== 200 && r.status !== 206) {
        r.res.destroy();
        const err = new Error(`HTTP ${r.status}`);
        err.status = r.status;
        throw err;
      }

      if (!meter.total) {
        const cl = parseInt(r.headers['content-length'] || '0', 10);
        const cr = (r.headers['content-range'] || '').match(/\/(\d+)$/);
        if (cr) meter.total = parseInt(cr[1], 10);
        else if (cl > 0 && !r.compressed) meter.total = cl + downloaded;
      }

      writeStream = fs.createWriteStream(partPath, { flags: downloaded > 0 ? 'a' : 'w' });

      await new Promise((resolve, reject) => {
        let idleTimer = null;
        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            r.res.destroy(new Error('Stream parou de responder'));
          }, CONFIG.streamIdleTimeout);
        };
        resetIdle();

        const onAbort = () => { r.res.destroy(new Error('Cancelado pelo usuário')); };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        r.res.on('data', chunk => {
          resetIdle();
          downloaded += chunk.length;
          meter.add(chunk.length);
          meter.tick();
          if (!writeStream.write(chunk)) {
            r.res.pause();
            writeStream.once('drain', () => r.res.resume());
          }
          if (onProgress) onProgress(meter.stats);
        });

        r.res.on('end', () => {
          if (idleTimer) clearTimeout(idleTimer);
          if (signal) signal.removeEventListener('abort', onAbort);
          writeStream.end(resolve);
        });

        r.res.on('error', err => {
          if (idleTimer) clearTimeout(idleTimer);
          if (signal) signal.removeEventListener('abort', onAbort);
          writeStream.destroy();
          reject(err);
        });

        writeStream.on('error', err => {
          if (idleTimer) clearTimeout(idleTimer);
          r.res.destroy();
          reject(err);
        });
      });

      // Chegou ao fim: valida o tamanho quando conhecido
      const finalSize = (await fsp.stat(partPath)).size;
      if (meter.total > 0 && finalSize < meter.total) {
        throw new Error(`Download truncado: ${formatBytes(finalSize)} de ${formatBytes(meter.total)}`);
      }

      await renomear(partPath, outputPath);
      await removeSidecar(partPath);
      return { bytes: finalSize, resumed, threads: 1 };
    } catch (err) {
      lastError = err;
      try { if (writeStream) writeStream.destroy(); } catch (e) {}
      if (signal && signal.aborted) throw new Error('Cancelado pelo usuário');
      if (http.isFatalStatus(err.status)) break;
      if (downloaded - antes > 512 * 1024 && voltas < 60) { voltas += 1; attempt = 0; }      // andou: não conta como falha
      if (attempt < retries) {
        const delay = http.backoff(Math.max(1, attempt));
        log(`   ⚠️ Tentativa ${Math.max(1, attempt)}/${retries} falhou (${err.message}). Retomando em ${Math.round(delay / 1000)}s...`, 'yellow');
        await http.esperar(delay, signal);
        try {
          const st = await fsp.stat(partPath);
          downloaded = st.size;
        } catch (e) { downloaded = 0; }
        meter.downloaded = downloaded;
      }
    }
  }

  const ficou = await fsp.stat(partPath).then(st => st.size, () => 0);
  throw interrompido(lastError || new Error('Falha no download direto'), partPath, ficou);
}

/**
 * Ponto de entrada: sonda o servidor e escolhe a melhor estratégia.
 */
async function baixar(opts) {
  const { url, headers, outputPath, onProgress, signal, knownSize = 0 } = opts;

  const probe = await http.probe(url, headers, { signal });

  if (probe.error && !probe.totalSize) {
    throw new Error(`Não foi possível acessar o arquivo: ${probe.error.message}`);
  }
  if (probe.status && probe.status >= 400) {
    throw new Error(`Servidor respondeu HTTP ${probe.status}${probe.status === 403 ? ' (link expirado ou anti-hotlink — recarregue a página)' : ''}`);
  }

  // O tamanho que a página informou é só uma pista (às vezes inclui os headers,
  // ou é de um trecho). Usá-lo no lugar do que o servidor disse faria o
  // download parecer truncado para sempre.
  const totalSize = probe.totalSize || 0;
  const tamanhoProvavel = totalSize || knownSize || 0;
  const finalUrl = probe.finalUrl || url;
  const base = {
    ...opts, url: finalUrl, urlOriginal: url, etag: probe.etag,
    headers: http.headersPara(headers, url, finalUrl), totalSize, onProgress, signal,
  };

  // Um "vídeo" de poucos KB é quase sempre uma página de erro disfarçada
  if (tamanhoProvavel > 0 && tamanhoProvavel < CONFIG.minVideoSize) {
    const ct = probe.contentType || '';
    // Legendas (e faixas curtas de DASH) são pequenas e de texto por natureza:
    // para elas só uma página HTML denuncia a recusa.
    // Um clipe ou recado curto também é pequeno: aí quem decide é o tipo declarado.
    const ehMidia = /^(video|audio|image)\//.test(ct);
    if (opts.pequenoOk ? ct.includes('text/html') : ct.includes('text/') || ct.includes('json') || (!ehMidia && tamanhoProvavel < 64 * 1024)) {
      throw new Error(
        `Resposta de ${formatBytes(tamanhoProvavel)}${ct ? ' (' + ct + ')' : ''} — o servidor recusou o download. ` +
        'Reproduza o vídeo de novo na página e tente outra vez.'
      );
    }
  }

  const useRanged = probe.rangeable && totalSize >= CONFIG.minChunkedSize;

  if (useRanged) {
    log(`   ✓ Arquivo sólido: ${formatBytes(totalSize)} — ${CONFIG.threads} conexões paralelas`, 'green');
    // Pedaços que dão trabalho a todas as conexões: muitos sites limitam a velocidade
    // de cada uma, e 6 MB em pedaços de 4 MB ocupariam só duas
    const chunkSize = Math.max(256 * 1024, Math.min(CONFIG.chunkSize, Math.ceil(totalSize / CONFIG.threads)));
    return downloadRanged({ ...base, chunkSize });
  }

  log(`   ✓ ${totalSize ? formatBytes(totalSize) : 'Tamanho desconhecido'} — conexão única${probe.rangeable ? '' : ' (servidor sem Range)'}`, 'yellow');
  return downloadStreamed(base);
}

/**
 * Baixa um arquivo. Se a rede falhar de todos os jeitos, fecha o que veio num vídeo que
 * abre, e conta isso no erro. Cancelar não passa por aqui: quem cancelou não quer o resto.
 */
async function downloadFile(opts) {
  try {
    return await baixar(opts);
  } catch (err) {
    if (!err.contiguo || opts.pequenoOk || (opts.signal && opts.signal.aborted)) throw err;
    const salvo = await fecharParcial({ partPath: err.partPath, bytes: err.contiguo, outputPath: opts.outputPath })
      .catch(e => { debug(`trecho não fechado: ${e.message}`); return null; });
    const motivo = err.limite ? 'O site só libera este vídeo até'
      : /^(aborted|socket hang up|Resposta vazia)$|ECONNRESET|caiu antes do fim/i.test(err.message) ? 'O servidor parou de enviar o arquivo em' : err.message + ' em';
    const depois = err.limite ? 'O limite vem assinado no próprio link: para o vídeo inteiro é preciso o acesso completo no site.' : 'Tentar de novo continua de onde parou.';
    const e = new Error(salvo
      ? `${motivo} ${formatDuration(salvo.duracao)}${salvo.total ? ' de ' + formatDuration(salvo.total) : ''}. Esse trecho foi salvo em "${path.basename(salvo.output)}". ${depois}`
      : `${motivo} ${formatBytes(err.contiguo)} baixados. ${depois}`);
    e.salvo = salvo;
    throw e;
  }
}

module.exports = { downloadFile, podeRetomar, downloadRanged, downloadStreamed, SpeedMeter };
