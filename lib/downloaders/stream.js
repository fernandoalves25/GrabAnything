'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { CONFIG } = require('../config');
const { log, debug, logError, formatBytes, formatDuration } = require('../logger');
const httpLib = require('../http');
const ffmpeg = require('../ffmpeg');
const manifestLib = require('../manifest');
const fileDl = require('./file');
const { trocarExtensao } = require('../filename');

// =============================================
// CARREGAMENTO DE MANIFEST
// =============================================

/** Lê um manifest de uma URL http(s), de um data: URL, ou de texto cru. */
async function loadManifest(source, headers, options = {}) {
  const { signal, baseUrl } = options;

  // data: URL — vem do proxy de Blob na página
  if (typeof source === 'string' && source.startsWith('data:')) {
    const m = source.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
    if (!m) throw new Error('data: URL de manifest inválido');
    const text = m[2] ? Buffer.from(m[3], 'base64').toString('utf-8') : decodeURIComponent(m[3]);
    return { text, finalUrl: baseUrl || null, fromData: true };
  }

  // Já é o conteúdo do manifest
  if (typeof source === 'string' && (source.includes('\n#EXT') || source.trimStart().startsWith('#EXTM3U') || source.trimStart().startsWith('<MPD') || source.includes('<MPD '))) {
    return { text: source, finalUrl: baseUrl || null, fromData: true };
  }

  const r = await httpLib.fetchText(source, { headers, signal });
  return { text: r.text, finalUrl: r.url, fromData: false };
}

/**
 * Resolve o manifest até a playlist de mídia, escolhendo qualidade.
 * Retorna { manifest, videoUri, audioUri, chosen, allVariants, duration, isLive }
 */
async function resolveStream(source, headers, options = {}) {
  const { signal, quality = CONFIG.quality, baseUrl, variantIndex = null } = options;

  const loaded = await loadManifest(source, headers, { signal, baseUrl });
  let base = loaded.finalUrl || baseUrl || null;

  // Manifest vindo de data: URL costuma ter URIs relativas — precisa de uma base
  if (!base && headers) {
    base = headers['referer'] || headers['Referer'] || null;
  }

  let manifest;
  try {
    manifest = manifestLib.parseManifest(loaded.text, base);
  } catch (e) {
    throw new Error(`Não foi possível interpretar o manifest: ${e.message}`);
  }

  const allVariants = manifest.variants || [];

  // Playlist de mídia direta (sem variantes)
  if (manifest.kind === 'media') {
    return {
      manifest,
      // Manifest embutido não tem endereço próprio: `finalUrl` ali é só a página
      // usada como base, e entregá-la ao ffmpeg seria baixar o HTML.
      videoUri: loaded.fromData ? null : loaded.finalUrl,
      audioUri: null,
      chosen: null,
      allVariants: [],
      duration: manifest.duration,
      isLive: manifest.isLive,
      format: manifest.format,
      segments: manifest.segments,
    };
  }

  // Master: escolhe a variante
  const chosen = variantIndex !== null && variantIndex !== undefined
    ? manifestLib.sortVariants(allVariants.filter(v => v.type === 'VIDEO'))[variantIndex] || manifestLib.pickVariant(allVariants, quality)
    : manifestLib.pickVariant(allVariants, quality);

  if (!chosen) throw new Error('Nenhuma variante de vídeo encontrada no manifest');

  let audio = null;
  if (manifest.format === 'hls') {
    const rendition = manifestLib.pickAudioRendition(manifest, chosen);
    // Só usa faixa de áudio separada se ela realmente tiver URI própria
    if (rendition && rendition.uri && rendition.uri !== chosen.uri) audio = rendition.uri;
  } else if (manifest.format === 'dash') {
    const audios = allVariants.filter(v => v.type === 'AUDIO');
    if (audios.length) {
      audios.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      audio = audios[0];
    }
  }

  // Um master playlist não tem duração: ela está na playlist da variante.
  // Sem buscá-la o ffmpeg roda sem saber o total e o painel fica sem porcentagem.
  let duracao = manifest.duration;
  if (!duracao && chosen.uri && /^https?:/i.test(chosen.uri)) {
    try {
      const r = await httpLib.fetchText(chosen.uri, { headers, signal, retries: 2 });
      const media = manifestLib.parseM3U8(r.text, r.url);
      if (media.duration > 0) duracao = media.duration;
      if (media.isLive) manifest.isLive = true;
    } catch (e) {
      debug(`não deu para medir a duração da variante: ${e.message}`);
    }
  }

  return {
    manifest,
    videoUri: chosen.uri,
    videoVariant: chosen,
    audioUri: typeof audio === 'string' ? audio : (audio ? audio.uri : null),
    audioVariant: typeof audio === 'object' ? audio : null,
    chosen,
    allVariants,
    duration: duracao,
    isLive: manifest.isLive,
    format: manifest.format,
  };
}

// =============================================
// ESTRATÉGIA 1 — FFMPEG
// =============================================

function buildFfmpegArgs(inputs, outputPath, opts) {
  const { headers, isHls, isDash, codecMode = 'copy', extraOutput = [], mapArgs = null, tempoReal = false, atrasos = [] } = opts;
  // Cada entrada seria deslocada para começar em zero por conta própria. Quando as
  // trilhas começam em instantes diferentes, isso dessincroniza áudio e vídeo.
  const args = tempoReal ? ['-copyts'] : [];

  for (const [i, input] of inputs.entries()) {
    if (atrasos[i]) args.push('-itsoffset', String(atrasos[i]));
    const isLocal = !/^https?:/i.test(input);
    args.push(...ffmpeg.inputArgs({ headers, isLocal, isHls, isDash }));
    args.push('-i', input);
  }

  if (mapArgs && mapArgs.length) {
    // Seleção explícita — no DASH o MPD expõe todas as representações como streams
    args.push(...mapArgs);
  } else if (inputs.length > 1) {
    // Vídeo do primeiro input, áudio do segundo (renditions HLS separadas)
    args.push('-map', '0:v:0', '-map', '1:a:0');
  } else {
    // O '?' evita erro quando um tipo não existe
    args.push('-map', '0:v:0?', '-map', '0:a?', '-map', '0:s?');
  }

  if (codecMode === 'copy') {
    args.push('-c', 'copy');
  } else if (codecMode === 'audio-aac') {
    args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
  } else if (codecMode === 'transcode') {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '192k');
  }

  args.push('-fflags', '+genpts');
  if (tempoReal) args.push('-avoid_negative_ts', 'make_zero');
  if (outputPath.toLowerCase().endsWith('.mp4')) {
    args.push('-movflags', '+faststart');
    args.push('-max_muxing_queue_size', '4096');
    // Legendas em MP4 só aceitam mov_text
    args.push('-c:s', 'mov_text');
  }
  args.push(...extraOutput);
  args.push('-y', outputPath);
  return args;
}

/**
 * Num MPD o ffmpeg enxerga TODAS as representações como streams do mesmo input.
 * Como o parser já escolheu a representação, mapeamos exatamente ela — assim a
 * qualidade selecionada na interface é a que sai no arquivo.
 */
function dashMapArgs(probeResult, chosen) {
  if (!probeResult || !Array.isArray(probeResult.streams)) return null;
  const videos = probeResult.streams.filter(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audios = probeResult.streams.filter(s => s.codec_type === 'audio');
  if (!videos.length) return null;

  const area = s => (s.width || 0) * (s.height || 0);
  videos.sort((a, b) => area(b) - area(a));

  let video = videos[0];
  if (chosen && chosen.resolution) {
    const exact = videos.find(s => s.height === chosen.resolution.height && s.width === chosen.resolution.width);
    if (exact) video = exact;
  }

  audios.sort((a, b) => (parseInt(b.bit_rate || '0', 10) || 0) - (parseInt(a.bit_rate || '0', 10) || 0));

  const args = ['-map', `0:${video.index}`];
  if (audios[0]) args.push('-map', `0:${audios[0].index}`);
  return args;
}

// Falhas de rede ou de permissão: trocar o container não resolve, e cada degrau
// da escada baixa o stream inteiro de novo.
const SEM_CONSERTO = /\b(401|403|404|5xx)\b|timeout|drm|ffmpeg não encontrado/i;

/**
 * Roda o ffmpeg com uma escada de fallbacks: cada modo cobre uma família
 * de falhas conhecida (container incompatível, áudio incompatível, etc).
 */
async function runFfmpegLadder(inputs, outputPath, opts) {
  const attempts = [
    { label: 'copy → mp4', output: outputPath, codecMode: 'copy' },
    // Nome livre: um .mkv de outro download não pode ser sobrescrito nem apagado
    { label: 'copy → mkv', output: trocarExtensao(outputPath, '.mkv'), codecMode: 'copy' },
    { label: 'áudio re-encodado → mp4', output: outputPath, codecMode: 'audio-aac' },
  ];

  let lastError = null;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    if (i > 0) log(`   ↻ Nova tentativa (${attempt.label})...`, 'yellow');

    const args = buildFfmpegArgs(inputs, attempt.output, { ...opts, codecMode: attempt.codecMode });
    const promise = ffmpeg.run(args, {
      onProgress: opts.onProgress,
      duration: opts.duration,
      signal: opts.signal,
      label: 'stream',
    });
    if (opts.onProcess) opts.onProcess(promise.process);

    try {
      const outcome = await promise;
      // Sanidade: ffmpeg pode sair 0 e deixar um arquivo vazio
      const st = await fsp.stat(attempt.output).catch(() => null);
      if (outcome && outcome.aborted) {
        if (st && st.size > 64 * 1024) {
          return { output: attempt.output, mode: attempt.codecMode, bytes: st.size, partial: true };
        }
        if (st) { try { await fsp.unlink(attempt.output); } catch (e) {} }
        throw new Error('Cancelado pelo usuário');
      }
      if (!st || st.size < 1024) throw new Error('ffmpeg gerou um arquivo vazio');
      return { output: attempt.output, mode: attempt.codecMode, bytes: st.size };
    } catch (err) {
      lastError = err;
      if (opts.signal && opts.signal.aborted) throw err;
      try { if (fs.existsSync(attempt.output)) await fsp.unlink(attempt.output); } catch (e) {}
      if (SEM_CONSERTO.test(String(err.message || ''))) throw err;
    }
  }
  throw lastError || new Error('ffmpeg falhou em todas as tentativas');
}

// =============================================
// ESTRATÉGIA 2 — DOWNLOAD NATIVO DE SEGMENTOS
// =============================================

const keyCache = new Map();

async function fetchKey(uri, headers, signal) {
  if (keyCache.has(uri)) return keyCache.get(uri);
  const r = await httpLib.fetchBuffer(uri, { headers, signal, maxBytes: 1024 });
  if (r.body.length !== 16) throw new Error(`Chave AES com tamanho inesperado (${r.body.length} bytes)`);
  keyCache.set(uri, r.body);
  return r.body;
}

function ivFor(segment, keyInfo) {
  if (keyInfo.iv) {
    const hex = keyInfo.iv.replace(/^0x/i, '');
    return Buffer.from(hex.padStart(32, '0'), 'hex');
  }
  // Sem IV explícito: usa o media sequence number em big-endian de 128 bits
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(segment.sequence >>> 0, 12);
  return iv;
}

async function decryptSegment(buffer, segment, headers, signal) {
  const keyInfo = segment.key;
  if (!keyInfo || keyInfo.method === 'NONE') return buffer;
  if (keyInfo.method !== 'AES-128') {
    throw new Error(`Criptografia ${keyInfo.method} não suportada (provável DRM)`);
  }
  if (!keyInfo.uri) throw new Error('Segmento criptografado sem URI de chave');

  const key = await fetchKey(keyInfo.uri, headers, signal);
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, ivFor(segment, keyInfo));
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(buffer), decipher.final()]);
}

/**
 * Intercala os segmentos de inicialização (EXT-X-MAP / Initialization) na lista.
 * O init pode mudar no meio do stream; sem o novo, dali em diante nada decodifica.
 */
function comInicializacao(segments, initUnico = null) {
  const out = [];
  let atual = null;
  for (const seg of segments) {
    const init = seg.map || (initUnico ? { uri: initUnico, byterange: null } : null);
    const id = init ? `${init.uri}|${init.byterange ? `${init.byterange.offset}+${init.byterange.length}` : ''}` : null;
    if (id && id !== atual) {
      atual = id;
      out.push({ uri: init.uri, byterange: init.byterange, key: init.key || null, sequence: 0, essencial: true });
    }
    out.push(seg);
  }
  return out;
}

/** Baixa o conteúdo cru de um segmento, inteiro ou por byterange. */
async function buscarSegmento(segment, headers, signal) {
  if (!segment.byterange) {
    const r = await httpLib.fetchBuffer(segment.uri, { headers, signal, maxBytes: 256 * 1024 * 1024 });
    return r.body;
  }
  const inicio = segment.byterange.offset || 0;
  const corpo = await httpLib.downloadRange(segment.uri, headers, inicio, inicio + segment.byterange.length - 1, { signal });
  // Um trecho mais curto passaria despercebido e viraria um defeito no vídeo
  if (corpo.length < segment.byterange.length) {
    throw new Error(`segmento incompleto: ${corpo.length} de ${segment.byterange.length} bytes`);
  }
  return corpo;
}

/**
 * Baixa uma lista de segmentos em paralelo, gravando em ordem num arquivo único.
 */
async function downloadSegments(segments, headers, targetPath, opts = {}) {
  const {
    signal, onProgress,
    concurrency = CONFIG.segmentThreads,
    maxFailures = CONFIG.hlsMaxSegmentFailures,
  } = opts;

  const handle = await fsp.open(targetPath, 'w');
  const total = segments.length;
  const buffers = new Map();     // index -> Buffer pronto, aguardando a vez de escrever
  let nextToWrite = 0;
  let downloadedBytes = 0;
  let completedCount = 0;
  let failures = 0;
  let fatal = null;
  let cursor = 0;

  const startedAt = Date.now();
  let lastProgress = 0;

  const emit = () => {
    const now = Date.now();
    if (onProgress && now - lastProgress >= 300) {
      lastProgress = now;
      const elapsed = (now - startedAt) / 1000;
      onProgress({
        percent: total ? Math.round((completedCount / total) * 100) : 0,
        downloaded: downloadedBytes,
        total: 0,
        segments: `${completedCount}/${total}`,
        speed: elapsed > 0 ? downloadedBytes / elapsed : 0,
        speedText: elapsed > 0 ? formatBytes(Math.round(downloadedBytes / elapsed)) + '/s' : '',
        eta: completedCount > 0 ? ((total - completedCount) * (elapsed / completedCount)) : Infinity,
      });
    }
  };

  const flush = async () => {
    while (buffers.has(nextToWrite)) {
      const buf = buffers.get(nextToWrite);
      buffers.delete(nextToWrite);
      await handle.write(buf);
      nextToWrite += 1;
    }
  };

  try {
    const worker = async () => {
      while (!fatal) {
        if (signal && signal.aborted) { fatal = new Error('Cancelado pelo usuário'); break; }
        const index = cursor;
        if (index >= total) break;
        cursor += 1;
        const segment = segments[index];

        // Segura o consumo de RAM: não deixa a janela de segmentos prontos crescer demais
        while (buffers.size > concurrency * 3 && !fatal) {
          await new Promise(r => setTimeout(r, 50));
        }

        let attempt = 0;
        let saved = false;
        while (attempt < CONFIG.segmentRetries && !saved && !fatal) {
          attempt += 1;
          try {
            const corpo = await buscarSegmento(segment, headers, signal);
            const data = await decryptSegment(corpo, segment, headers, signal);
            buffers.set(index, data);
            downloadedBytes += data.length;
            completedCount += 1;
            saved = true;
            await flush();
            emit();
          } catch (err) {
            if (signal && signal.aborted) { fatal = new Error('Cancelado pelo usuário'); break; }
            if (String(err.message).includes('não suportada')) { fatal = err; break; }

            // Um 404 nos últimos segmentos é normal: templates DASH baseados em
            // duração costumam calcular um segmento a mais do que existe.
            if (err.status === 404 && index >= total - 2) {
              debug(`segmento ${index}/${total} não existe (404) — fim do stream`);
              buffers.set(index, Buffer.alloc(0));
              completedCount += 1;
              saved = true;
              await flush();
              break;
            }

            if (attempt >= CONFIG.segmentRetries && segment.essencial) {
              fatal = new Error(`o segmento de inicialização falhou (${err.message})`);
            } else if (attempt >= CONFIG.segmentRetries) {
              failures += 1;
              debug(`Segmento ${index} falhou definitivamente: ${err.message}`);
              if (failures > maxFailures) {
                fatal = new Error(`${failures} segmentos falharam — download abortado (${err.message})`);
              } else {
                // Tolera um buraco pequeno em vez de perder o vídeo inteiro
                buffers.set(index, Buffer.alloc(0));
                completedCount += 1;
                await flush();
              }
            } else {
              await httpLib.esperar(httpLib.backoff(attempt), signal);
            }
          }
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, total) || 1 }, () => worker()));
    await flush();

    if (fatal) { fatal.gravados = nextToWrite; throw fatal; }
    if (nextToWrite < total) throw new Error(`Só foi possível gravar ${nextToWrite} de ${total} segmentos`);
  } finally {
    try { await handle.sync(); } catch (e) {}
    await handle.close();
  }

  if (failures > 0) {
    log(`   ⚠️ ${failures} segmento(s) perdido(s) — o vídeo pode ter pequenos saltos`, 'yellow');
  }

  return { bytes: downloadedBytes, segments: total, failures };
}

/** Extensão do arquivo bruto conforme o tipo de segmento. */
function rawExtension(segments) {
  const first = segments.find(s => s.uri) || {};
  const uri = (first.uri || '').toLowerCase();
  if (uri.includes('.m4s') || uri.includes('.mp4')) return '.m4s';
  if (uri.includes('.aac')) return '.aac';
  if (uri.includes('.webm')) return '.webm';
  return '.ts';
}

/** Traduz o progresso de uma etapa para a fatia que ela ocupa no total. */
function progressoEntre(onProgress, de, ate) {
  return stats => {
    if (!onProgress) return;
    const s = typeof stats === 'number' ? { percent: stats, stage: 'remux' } : stats;
    onProgress({ ...s, percent: Math.round(de + (Math.max(0, s.percent || 0) / 100) * (ate - de)) });
  };
}

/** Lê uma playlist de mídia HLS e confere se há o que baixar. */
async function lerPlaylistDeMidia(uri, headers, opts) {
  const loaded = await loadManifest(uri, headers, { signal: opts.signal, baseUrl: opts.baseUrl });
  return manifestLib.parseM3U8(loaded.text, loaded.finalUrl || opts.baseUrl || uri);
}

/**
 * Dá para colar os segmentos byte a byte sem perder nada? Emendas de tempo,
 * transmissões ao vivo e cifras fora do comum ficam com o ffmpeg.
 */
function podeColar(playlist) {
  if (playlist.isLive || playlist.descontinuidades || playlist.segments.length < 2) return false;
  const mapas = new Set(playlist.segments.map(s => (s.map ? s.map.uri : '')));
  return mapas.size === 1 && playlist.segments.every(s => !s.key || s.key.method === 'NONE'
    || (s.key.method === 'AES-128' && s.key.uri && s.key.keyFormat === 'identity'));
}

/** Há espaço para os segmentos além do arquivo final? Sem saber o tamanho, exige folga. */
async function cabeNoTemp(bytes) {
  try {
    const { bavail, bsize } = await fsp.statfs(CONFIG.tempDir);
    return bavail * bsize > Math.max(bytes * 2.5, 2 * 1024 ** 3);
  } catch (e) {
    return true;
  }
}

/**
 * Baixa uma playlist de mídia HLS por segmentos e remuxa com ffmpeg.
 * `opts.audioUri` é a faixa de áudio separada, quando o stream tem uma.
 * `opts.exigente`: só aceita o que dá para colar com segurança e confere o
 * resultado; se não servir, quem chamou ainda tem o ffmpeg.
 */
async function nativeHlsDownload(mediaUri, headers, outputPath, opts = {}) {
  const { signal, onProgress, onStage, audioUri = null } = opts;

  if (onStage) onStage('Lendo playlist...');
  const parsed = await lerPlaylistDeMidia(mediaUri, headers, opts);

  if (parsed.kind === 'master') {
    const variant = manifestLib.pickVariant(parsed.variants, CONFIG.quality);
    if (!variant) throw new Error('Master playlist sem variantes utilizáveis');
    const faixa = manifestLib.pickAudioRendition(parsed, variant);
    const audio = faixa && faixa.uri && faixa.uri !== variant.uri ? faixa.uri : audioUri;
    return nativeHlsDownload(variant.uri, headers, outputPath, { ...opts, audioUri: audio });
  }
  if (!parsed.segments.length) throw new Error('Playlist sem segmentos');
  if (parsed.isLive) log('   ⚠️ Stream ao vivo — será baixado o que está disponível agora', 'yellow');

  const audio = audioUri ? await lerPlaylistDeMidia(audioUri, headers, opts) : null;
  const temAudio = Boolean(audio && audio.segments.length);
  if (opts.exigente && !(podeColar(parsed) && (!audio || podeColar(audio)))) throw new Error('playlist fora do padrão para o download paralelo');

  await fsp.mkdir(CONFIG.tempDir, { recursive: true });
  const tmpDir = await fsp.mkdtemp(path.join(CONFIG.tempDir, 'hls-'));

  try {
    const baixar = async (playlist, nome, de, ate) => {
      const alvo = path.join(tmpDir, nome + rawExtension(playlist.segments));
      const lista = comInicializacao(playlist.segments);
      try {
        return { alvo, ...await downloadSegments(lista, headers, alvo, { signal, onProgress: progressoEntre(onProgress, de, ate) }) };
      } catch (e) {
        if (signal && signal.aborted) e.parcial = { alvo, segundos: lista.slice(0, e.gravados || 0).reduce((s, x) => s + (x.duration || 0), 0) };
        throw e;
      }
    };

    // O áudio vem antes: se a pessoa cancelar no meio, o trecho salvo não sai mudo
    const partes = [];
    if (temAudio) {
      if (onStage) onStage(`Baixando áudio (${audio.segments.length} segmentos)...`);
      partes.push(await baixar(audio, 'audio', 0, 15));
    }
    if (onStage) onStage(`Baixando ${parsed.segments.length} segmentos...`);
    try {
      partes.unshift(await baixar(parsed, 'video', temAudio ? 15 : 0, 90));
    } catch (e) {
      const { alvo, segundos } = e.parcial || {};
      if (!segundos) throw e;
      if (onStage) onStage('Salvando o trecho baixado...');
      const r = await runFfmpegLadder([alvo, ...partes.map(p => p.alvo)], outputPath, {
        headers: {}, isHls: false, duration: segundos, extraOutput: ['-t', String(segundos)],
      }).catch(() => { throw e; });
      return { ...r, partial: true };
    }

    if (onStage) onStage(temAudio ? 'Mesclando...' : 'Remuxando...');
    const remuxed = await runFfmpegLadder(partes.map(p => p.alvo), outputPath, {
      headers: {},
      isHls: false,
      duration: parsed.duration,
      signal,
      onProgress: progressoEntre(onProgress, 90, 100),
      onProcess: opts.onProcess,
    });

    if (opts.exigente && !remuxed.partial) {
      const m = ffmpeg.bestStreams(await ffmpeg.probeStreams(remuxed.output).catch(() => null));
      if (m && m.duration && parsed.duration && m.duration < parsed.duration * 0.95 - 2) {
        await fsp.unlink(remuxed.output).catch(() => {});
        throw new Error(`o arquivo saiu com ${Math.round(m.duration)}s de ${Math.round(parsed.duration)}s`);
      }
    }

    return {
      ...remuxed,
      downloadedBytes: partes.reduce((soma, p) => soma + p.bytes, 0),
      segments: parsed.segments.length,
      failures: partes.reduce((soma, p) => soma + p.failures, 0),
    };
  } finally {
    try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
}

/**
 * Emenda vídeos que se sucedem no tempo num arquivo intermediário só.
 *
 * Em MPEG-TS os parâmetros do H.264/H.265 viajam junto dos quadros, então as
 * partes podem até ter resoluções diferentes sem recodificar nada. Outros codecs
 * não cabem em TS: vão em Matroska, que aceita o mesmo tipo de emenda.
 *
 * @param {{arquivos: string[], inicio: number|null}[]} partes  `inicio` null
 *   mantém os tempos que já estão no arquivo
 *
 * Tudo sai FOLGA_EMENDA segundos adiante. Quadros B e a preparação do AAC começam
 * antes do zero, e o muxer empurraria só a primeira parte para caber: ela
 * invadiria a segunda.
 */
const FOLGA_EMENDA = 1;

async function emendar(partes, dir, nome, { ts = true, signal } = {}) {
  const prontas = [];
  for (const [i, parte] of partes.entries()) {
    const alvo = path.join(dir, `${nome}-${i}.${ts ? 'ts' : 'mkv'}`);
    const args = [];
    if (parte.inicio === null) args.push('-copyts');
    for (const a of parte.arquivos) args.push('-i', a);
    args.push('-map', '0:v:0?', '-map', parte.arquivos.length > 1 ? '1:a:0?' : '0:a:0?', '-c', 'copy');
    if (ts) args.push('-output_ts_offset', String((parte.inicio || 0) + FOLGA_EMENDA));
    if (ts) args.push('-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts');
    args.push('-y', alvo);
    const r = await ffmpeg.run(args, { signal, label: 'emenda' });
    if (r.aborted) throw new Error('Cancelado pelo usuário');
    prontas.push(alvo);
  }

  const saida = path.join(dir, `${nome}.${ts ? 'ts' : 'mkv'}`);
  if (ts) {
    // TS foi feito para ser colado byte a byte
    for (const p of prontas) await pipeline(fs.createReadStream(p), fs.createWriteStream(saida, { flags: 'a' }));
  } else {
    const lista = path.join(dir, `${nome}.txt`);
    await fsp.writeFile(lista, prontas.map(p => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
    const r = await ffmpeg.run(['-f', 'concat', '-safe', '0', '-i', lista, '-c', 'copy', '-y', saida], { signal, label: 'emenda' });
    if (r.aborted) throw new Error('Cancelado pelo usuário');
  }
  for (const p of prontas) await fsp.unlink(p).catch(() => {});
  return saida;
}

/**
 * Baixa DASH pelos segmentos, sem depender do demuxer dash do ffmpeg — que
 * falha em várias builds ("Error when loading first fragment of playlist").
 * Vídeo e áudio são representações separadas: baixa cada uma e mescla no fim.
 */
async function nativeDashDownload(resolved, headers, outputPath, opts = {}) {
  const { signal, onProgress, onStage } = opts;
  const video = resolved.chosen;
  const audio = resolved.audioVariant;

  if (!video) throw new Error('Nenhuma representação de vídeo no MPD');

  const tmpDir = await fsp.mkdtemp(path.join(CONFIG.tempDir, 'dash-'));

  // Um MPD pode vir em períodos (blocos separados por anúncio, por exemplo), cada
  // um com seus segmentos. Baixar só um entregaria um vídeo pela metade.
  const daVez = p => ({
    inicio: p.inicio,
    duracao: p.duracao,
    video: p.variants.includes(video) ? video : manifestLib.correspondente(p.variants, video),
    audio: audio && (p.variants.includes(audio) ? audio : manifestLib.correspondente(p.variants, audio)),
  });
  let periodos = ((resolved.manifest && resolved.manifest.periodos) || []).map(daVez).filter(p => p.video);
  // Arquivo único repetido em todos os períodos: já é o vídeo inteiro
  const mesmoArquivo = periodos.every(p => p.video.singleFile && p.video.uri === video.uri);
  if (periodos.length < 2 || mesmoArquivo) periodos = [{ inicio: 0, duracao: 1, video, audio }];

  // Baixa uma representação (por segmentos ou como arquivo único)
  const grab = async (repr, name, weightFrom, weightTo) => {
    const target = path.join(tmpDir, name);
    const report = progressoEntre(onProgress, weightFrom, weightTo);

    if (repr.singleFile || !repr.segments.length) {
      // SegmentBase: a representação é um arquivo só
      await fileDl.downloadFile({
        url: repr.uri, headers, outputPath: target, signal, onProgress: report, pequenoOk: true,
      });
    } else {
      await downloadSegments(comInicializacao(repr.segments, repr.initSegment), headers, target, {
        signal, onProgress: report,
      });
    }
    return target;
  };

  try {
    if (periodos.length > 1) log(`   🧩 ${periodos.length} blocos — serão emendados`, 'cyan');
    const duracaoTotal = periodos.reduce((soma, p) => soma + p.duracao, 0) || 1;
    const partes = [];
    let feito = 0;

    for (const [i, p] of periodos.entries()) {
      const qual = periodos.length > 1 ? ` do bloco ${i + 1}/${periodos.length}` : '';
      const de = (feito / duracaoTotal) * 90;
      const ate = ((feito += p.duracao) / duracaoTotal) * 90;
      const temAudio = p.audio && (p.audio.segments.length || p.audio.singleFile);
      const meio = temAudio ? de + (ate - de) * 0.72 : ate;

      if (onStage) onStage(`Baixando vídeo${qual} (${p.video.segments.length || 1} partes)...`);
      const arquivos = [await grab(p.video, `video${i}.mp4`, de, meio)];
      if (temAudio) {
        if (onStage) onStage(`Baixando áudio${qual} (${p.audio.segments.length || 1} partes)...`);
        arquivos.push(await grab(p.audio, `audio${i}.mp4`, meio, ate));
      }
      partes.push({ arquivos, inicio: p.inicio });
    }

    if (onStage) onStage('Mesclando...');
    let inputs = partes[0].arquivos;
    if (partes.length > 1) {
      const ts = periodos.every(p => /avc|hvc|hev/i.test(p.video.codecs));
      inputs = [await emendar(partes, tmpDir, 'emenda', { ts, signal })];
    }
    const result = await runFfmpegLadder(inputs, outputPath, {
      headers: {},
      duration: resolved.duration,
      signal,
      onProgress: progressoEntre(onProgress, 90, 100),
      onProcess: opts.onProcess,
    });
    return result;
  } finally {
    try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch (e) { /* ok */ }
  }
}

// =============================================
// ENTRADA PRINCIPAL
// =============================================

/**
 * Baixa um stream HLS ou DASH.
 *
 * @param {object} opts
 * @param {string} opts.source   URL do manifest, data: URL ou o texto do manifest
 * @param {object} opts.headers  headers já sanitizados (com cookies)
 * @param {string} opts.outputPath
 * @param {string} opts.quality  'highest' | 'lowest' | índice numérico
 */
async function downloadStream(opts) {
  const {
    source, headers, outputPath, signal,
    onProgress, onStage, onProcess,
    quality = CONFIG.quality,
    variantIndex = null,
    baseUrl = null,
    type = 'HLS',
  } = opts;

  if (!ffmpeg.isAvailable()) throw new Error(ffmpeg.missingMessage());

  if (onStage) onStage('Lendo manifest...');

  let resolved;
  try {
    resolved = await resolveStream(source, headers, { signal, quality, baseUrl, variantIndex });
  } catch (err) {
    // Manifest ilegível: ainda vale tentar entregar a URL crua ao ffmpeg
    debug(`resolveStream falhou (${err.message}); indo direto no ffmpeg`);
    resolved = null;
  }

  const isHls = type === 'HLS' || (resolved && resolved.format === 'hls');
  const isDash = type === 'DASH' || (resolved && resolved.format === 'dash');

  // Manifest de data: URL precisa virar arquivo em disco para o ffmpeg ler
  let tempManifest = null;
  let tentouNativo = false;      // já falhou baixando por segmentos: não adianta repetir
  const cleanup = async () => {
    if (tempManifest) { try { await fsp.unlink(tempManifest); } catch (e) {} }
  };

  try {
    let inputs;
    let mapArgs = null;
    let duration = resolved ? resolved.duration : 0;

    // Manifest vindo de data: URL precisa virar arquivo, com URIs relativas resolvidas
    const materialize = async () => {
      const loaded = await loadManifest(source, headers, { signal, baseUrl });
      let text = loaded.text;
      const ref = baseUrl || headers['referer'] || headers['Referer'] || '';
      if (ref) text = rewriteRelativeUris(text, ref);
      tempManifest = path.join(CONFIG.tempDir, `manifest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${isDash ? 'mpd' : 'm3u8'}`);
      await fsp.writeFile(tempManifest, text, 'utf-8');
      return tempManifest;
    };

    const isDataUrl = typeof source === 'string' && source.startsWith('data:');

    // Playlist embutida na página: o ffmpeg não repassa cookies nem Referer aos
    // segmentos quando o manifest é um arquivo local. Baixando nós mesmos, vão.
    if (isHls && isDataUrl && resolved && resolved.segments && resolved.segments.length) {
      if (duration > 0) log(`   ⏱️ Duração: ${formatDuration(duration)}`, 'gray');
      return await nativeHlsDownload(source, headers, outputPath, { signal, onProgress, onStage, onProcess, baseUrl });
    }

    if (isDash) {
      // Caminho preferido: baixar os segmentos direto. O demuxer dash do ffmpeg
      // falha em muitas builds, e assim a qualidade escolhida é garantida.
      if (resolved && resolved.chosen && (resolved.chosen.segments.length || resolved.chosen.singleFile)) {
        const label = manifestLib.variantLabel(resolved.chosen);
        const total = resolved.allVariants.filter(v => v.type === 'VIDEO').length;
        log(`   🎞️ Qualidade escolhida: ${label}${total > 1 ? ` (de ${total} opções)` : ''}`, 'green');
        if (duration > 0) log(`   ⏱️ Duração: ${formatDuration(duration)}`, 'gray');
        if (resolved.audioVariant) log('   🎵 Faixa de áudio separada — será mesclada', 'cyan');
        return await nativeDashDownload(resolved, headers, outputPath, { signal, onProgress, onStage, onProcess });
      }

      // Sem segmentos utilizáveis: entrega o MPD ao ffmpeg e mapeia o stream certo
      inputs = [isDataUrl ? await materialize() : source];
      if (resolved && resolved.chosen) {
        if (onStage) onStage('Analisando faixas...');
        const probeResult = await ffmpeg.probeStreams(inputs[0], { headers, isDash: true });
        mapArgs = dashMapArgs(probeResult, resolved.chosen);
        const best = ffmpeg.bestStreams(probeResult);
        if (best && best.duration && !duration) duration = best.duration;
      }
    } else if (resolved && resolved.videoUri && /^https?:/i.test(resolved.videoUri)) {
      inputs = [resolved.videoUri];
      if (resolved.audioUri && /^https?:/i.test(resolved.audioUri)) {
        inputs.push(resolved.audioUri);
        log('   🎵 Faixa de áudio separada detectada — será mesclada', 'cyan');
      }
    } else {
      inputs = [isDataUrl ? await materialize() : source];
    }

    if (resolved && resolved.chosen) {
      const label = manifestLib.variantLabel(resolved.chosen);
      const total = resolved.allVariants.filter(v => v.type === 'VIDEO').length;
      log(`   🎞️ Qualidade escolhida: ${label}${total > 1 ? ` (de ${total} opções)` : ''}`, 'green');
    }
    if (duration > 0) log(`   ⏱️ Duração: ${formatDuration(duration)}`, 'gray');
    if (resolved && resolved.isLive) log('   ⚠️ Stream ao vivo — use Cancelar para encerrar a gravação', 'yellow');

    // Vários segmentos ao mesmo tempo: o ffmpeg pede um de cada vez, e num CDN que
    // limita a velocidade por conexão isso é a diferença entre minutos e segundos.
    if (isHls && resolved && !resolved.isLive && /^https?:/i.test(resolved.videoUri || '')
        && await cabeNoTemp(((resolved.chosen && resolved.chosen.bandwidth) || 0) / 8 * duration)) {
      try {
        return await nativeHlsDownload(resolved.videoUri, headers, outputPath, {
          signal, onProgress, onStage, onProcess, baseUrl, audioUri: resolved.audioUri, exigente: true,
        });
      } catch (e) {
        if (signal && signal.aborted) throw e;
        debug(`download paralelo não serviu (${e.message}); usando o ffmpeg`);
        tentouNativo = !/fora do padrão|saiu com/.test(e.message);
      }
    }

    if (onStage) onStage('Baixando com ffmpeg...');

    const result = await runFfmpegLadder(inputs, outputPath, {
      headers,
      isHls,
      isDash,
      mapArgs,
      duration,
      signal,
      // O tempo processado é o que o painel mostra quando não há porcentagem (ao vivo)
      onProgress: (p, extra) => onProgress && onProgress({ ...extra, percent: p, stage: 'ffmpeg' }),
      onProcess,
    });

    return result;
  } catch (ffmpegError) {
    if (signal && signal.aborted) throw ffmpegError;

    // ffmpeg desistiu: tenta baixar segmento por segmento (funciona onde o
    // demuxer HLS do ffmpeg engasga com headers, chaves ou CDNs esquisitos)
    if (isHls && !tentouNativo && resolved && resolved.videoUri && /^https?:/i.test(resolved.videoUri)) {
      log(`   ⚠️ ffmpeg falhou (${ffmpegError.message})`, 'yellow');
      log('   ↻ Tentando download nativo por segmentos...', 'cyan');
      if (onStage) onStage('Download nativo...');
      try {
        return await nativeHlsDownload(resolved.videoUri, headers, outputPath, {
          signal, onProgress, onStage, onProcess, baseUrl, audioUri: resolved.audioUri,
        });
      } catch (nativeError) {
        const err = new Error(`${ffmpegError.message} | nativo: ${nativeError.message}`);
        err.original = ffmpegError;
        throw err;
      }
    }
    throw ffmpegError;
  } finally {
    await cleanup();
  }
}

/** Converte URIs relativas de um manifest em absolutas, usando a página como base. */
function rewriteRelativeUris(text, referer) {
  let baseOrigin, basePath;
  try {
    const u = new URL(referer);
    baseOrigin = u.origin;
    basePath = u.pathname.replace(/[^/]*$/, '');
  } catch (e) {
    return text;
  }

  return text.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    // Reescreve também o atributo URI= das tags (chaves AES, mapas de init, renditions)
    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (full, uri) => {
        if (/^(https?:|data:)/i.test(uri)) return full;
        if (uri.startsWith('//')) return `URI="https:${uri}"`;
        if (uri.startsWith('/')) return `URI="${baseOrigin}${uri}"`;
        return `URI="${baseOrigin}${basePath}${uri}"`;
      });
    }
    if (/^(https?:|data:)/i.test(trimmed)) return line;
    if (trimmed.startsWith('//')) return 'https:' + trimmed;
    if (trimmed.startsWith('/')) return baseOrigin + trimmed;
    return baseOrigin + basePath + trimmed;
  }).join('\n');
}

module.exports = {
  downloadStream,
  resolveStream,
  loadManifest,
  nativeHlsDownload,
  nativeDashDownload,
  downloadSegments,
  comInicializacao,
  emendar,
  FOLGA_EMENDA,
  rewriteRelativeUris,
  runFfmpegLadder,
};
