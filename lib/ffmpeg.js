'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { CONFIG, RAPIDA } = require('./config');
const { debug, logError } = require('./logger');

/** Onde fica o ffmpeg que o programa baixa sozinho na primeira vez (ver baixar). */
const PROPRIO = path.join(RAPIDA, 'ffmpeg');

// =============================================
// DESCOBERTA DO BINÁRIO
// =============================================

const WIN = process.platform === 'win32';
const EXE = WIN ? '.exe' : '';

function candidatePaths(name) {
  const list = [];
  const local = path.resolve(__dirname, '..', 'bin', name + EXE);
  list.push(local, path.join(PROPRIO, name + EXE));

  if (WIN) {
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env['LOCALAPPDATA'] || '';
    list.push(
      path.join(programFiles, 'ffmpeg', 'bin', name + EXE),
      path.join(programFilesX86, 'ffmpeg', 'bin', name + EXE),
      path.join('C:\\', 'ffmpeg', 'bin', name + EXE),
      path.join('C:\\', 'ffmpeg', name + EXE),
    );
    if (localAppData) {
      list.push(
        path.join(localAppData, 'Microsoft', 'WinGet', 'Links', name + EXE),
        path.join(localAppData, 'Programs', 'ffmpeg', 'bin', name + EXE),
      );
    }
    const choco = 'C:\\ProgramData\\chocolatey\\bin';
    list.push(path.join(choco, name + EXE));
  } else {
    list.push(
      `/usr/bin/${name}`, `/usr/local/bin/${name}`,
      `/opt/homebrew/bin/${name}`, `/snap/bin/${name}`,
    );
  }
  return list;
}

function fromPath(name) {
  try {
    const cmd = WIN ? 'where' : 'which';
    const r = spawnSync(cmd, [name], { encoding: 'utf-8', windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const first = r.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
      if (first && fs.existsSync(first)) return first;
    }
  } catch (e) { /* ok */ }
  return null;
}

const resolved = {};

function resolveBinary(name) {
  if (resolved[name] !== undefined) return resolved[name];

  const configured = name === 'ffmpeg' ? CONFIG.ffmpegPath : CONFIG.ffprobePath;
  if (configured && fs.existsSync(configured)) {
    resolved[name] = configured;
    return configured;
  }

  const viaPath = fromPath(name);
  if (viaPath) { resolved[name] = viaPath; return viaPath; }

  for (const p of candidatePaths(name)) {
    if (fs.existsSync(p)) { resolved[name] = p; return p; }
  }

  resolved[name] = null;
  return null;
}

let _version = undefined;

/** Versão major do ffmpeg (0 se indisponível). */
function ffmpegMajor() {
  if (_version !== undefined) return _version;
  const bin = resolveBinary('ffmpeg');
  if (!bin) { _version = 0; return 0; }
  try {
    const r = spawnSync(bin, ['-version'], { encoding: 'utf-8', windowsHide: true });
    const m = (r.stdout || '').match(/ffmpeg version n?(\d+)\./);
    _version = m ? parseInt(m[1], 10) : 4;
  } catch (e) {
    _version = 0;
  }
  return _version;
}

function isAvailable() {
  return Boolean(resolveBinary('ffmpeg'));
}

// =============================================
// PRIMEIRA VEZ: BAIXAR SOZINHO
// =============================================

/** O build recomendado pelo próprio ffmpeg.org para Windows. Publica o SHA-256 ao lado. */
const FONTE = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';

let baixando = null;
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

/**
 * Baixa o ffmpeg para a pasta do programa, confere o SHA-256 publicado e extrai só
 * ffmpeg.exe e ffprobe.exe. Chamado de novo enquanto baixa, espera o mesmo download.
 * @param aoAndar (fração 0..1) => {}
 * @returns caminho do ffmpeg
 */
function baixar({ fonte = FONTE, aoAndar = () => {}, destino = PROPRIO } = {}) {
  if (!WIN) return Promise.reject(new Error('só no Windows; use o gerenciador de pacotes do sistema'));
  if (baixando) return baixando;
  baixando = (async () => {
    const crypto = require('crypto');
    const tmp = path.join(destino, '.baixando');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const zip = path.join(tmp, 'ffmpeg.zip');
      const esperado = await fetch(fonte + '.sha256', { signal: AbortSignal.timeout(30000) })
        .then(r => (r.ok ? r.text() : ''), () => '');
      const hash = (esperado.match(/\b[a-f0-9]{64}\b/i) || [])[0];
      if (!hash) throw new Error('não consegui ler o SHA-256 publicado do ffmpeg');
      const r = await fetch(fonte, { signal: AbortSignal.timeout(15 * 60000) });
      if (!r.ok || !r.body) throw new Error(`download do ffmpeg: HTTP ${r.status}`);
      const total = +r.headers.get('content-length') || 0;
      const h = crypto.createHash('sha256');
      const saida = fs.createWriteStream(zip);
      let feito = 0, avisado = 0;
      for await (const parte of r.body) {
        h.update(parte);
        feito += parte.length;
        if (!saida.write(parte)) await new Promise(ok => saida.once('drain', ok));
        if (total && feito / total - avisado >= 0.05) { avisado = feito / total; aoAndar(avisado); }
      }
      await new Promise((ok, falha) => saida.end(e => (e ? falha(e) : ok())));
      if (h.digest('hex').toLowerCase() !== hash.toLowerCase()) throw new Error('o ffmpeg baixado não confere com o SHA-256 publicado');
      // O tar do Windows 10 em diante abre zip. Pelo caminho: o do Git, se vier antes no PATH, não abre
      const x = spawnSync(TAR, ['-xf', zip, '-C', tmp], { windowsHide: true, encoding: 'utf-8' });
      if (x.status !== 0) throw new Error(`não consegui abrir o zip do ffmpeg: ${(x.stderr || '').trim()}`);
      const achar = (dir, nome) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) { const a = achar(p, nome); if (a) return a; } else if (e.name.toLowerCase() === nome) return p;
        }
        return null;
      };
      for (const nome of ['ffmpeg', 'ffprobe']) {
        const achado = achar(tmp, nome + EXE);
        if (!achado) throw new Error(`${nome}.exe não veio no zip`);
        fs.copyFileSync(achado, path.join(destino, nome + EXE));
      }
      for (const k of Object.keys(resolved)) delete resolved[k];
      _version = undefined;
      return destino === PROPRIO ? resolveBinary('ffmpeg') : path.join(destino, 'ffmpeg' + EXE);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      baixando = null;
    }
  })();
  return baixando;
}

function missingMessage() {
  return [
    'FFmpeg não encontrado.',
    'Instale de uma destas formas:',
    '  winget install Gyan.FFmpeg',
    '  choco install ffmpeg-full',
    '  ou baixe de https://www.gyan.dev/ffmpeg/builds/ e coloque ffmpeg.exe em ' +
      path.resolve(__dirname, '..', 'bin'),
    'Também é possível apontar o caminho em settings.json → "ffmpegPath".',
  ].join('\n');
}

// =============================================
// ARGUMENTOS DE ENTRADA
// =============================================

const PROTOCOL_WHITELIST = 'file,crypto,data,http,https,tcp,tls,httpproxy,pipe,rtmp,rtmps,rtp,udp,concat,subfile';

/**
 * Monta os argumentos que precisam vir ANTES do -i.
 * Corrige o bug original: sem -protocol_whitelist, um .m3u8 salvo em disco
 * com segmentos https falha com "Protocol 'https' not on whitelist".
 */
function inputArgs(opts = {}) {
  const { headers = {}, isLocal = false, isHls = false, isDash = false, seekable = true } = opts;
  const args = ['-protocol_whitelist', PROTOCOL_WHITELIST];

  const lower = {};
  for (const [k, v] of Object.entries(headers)) if (v) lower[k.toLowerCase()] = String(v);

  const userAgent = lower['user-agent'];
  const referer = lower['referer'] || lower['referrer'];

  if (!isLocal || isHls || isDash) {
    // Reconexão automática: sem isso qualquer soluço de rede aborta o download inteiro
    args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10');
    // Nada de -reconnect_at_eof: ele trata o fim normal da playlist como queda e
    // insiste até esgotar a espera. Medido: 33,5 s parados num HLS de 0,1 s.
    if (ffmpegMajor() >= 6) args.push('-reconnect_on_network_error', '1');
    args.push('-rw_timeout', '30000000'); // 30s sem bytes = erro (µs)
    args.push('-icy', '0');
    if (userAgent) args.push('-user_agent', userAgent);
    if (referer) args.push('-referer', referer);

    // Demais headers num blob só, sem duplicar UA/Referer
    const extra = Object.entries(lower)
      .filter(([k]) => !['user-agent', 'referer', 'referrer', 'host', 'connection', 'content-length', 'accept-encoding', 'range'].includes(k))
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}: ${v.replace(/[\r\n]/g, ' ')}`);
    if (extra.length) args.push('-headers', extra.join('\r\n') + '\r\n');
  }

  if (isHls) {
    args.push('-allowed_extensions', 'ALL');
    args.push('-max_reload', '1000');
    args.push('-http_persistent', '0'); // alguns CDNs quebram com conexão persistente
    if (!seekable) args.push('-live_start_index', '0');
  }
  if (isDash) {
    args.push('-allowed_extensions', 'ALL');
  }

  return args;
}

// =============================================
// EXECUÇÃO
// =============================================

/**
 * Roda o ffmpeg com progresso legível por máquina (-progress pipe:1).
 * Devolve uma promise com `.process` para permitir cancelamento.
 */
function run(args, options = {}) {
  const { onProgress, duration = 0, signal, label = 'ffmpeg' } = options;
  const bin = resolveBinary('ffmpeg');

  if (!bin) {
    const p = Promise.reject(new Error(missingMessage()));
    p.process = null;
    return p;
  }

  // Nada de -nostdin: escrever 'q' na stdin é o que faz o ffmpeg finalizar o
  // arquivo (escrever o moov atom) ao cancelar, em vez de deixar um mp4 quebrado.
  // O progresso sai do stderr (-stats), não de `-progress pipe:1`. Num pipe o
  // ffmpeg segura a saída de -progress e despeja tudo junto ao terminar: medido,
  // 34 segundos de trabalho renderam 2 callbacks, ambos no último instante.
  // O stderr é escrito sem buffer e tica de verdade.
  const fullArgs = ['-hide_banner', '-loglevel', 'warning', '-stats', ...args];
  debug(`[${label}] ${bin} ${fullArgs.map(a => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);

  const child = spawn(bin, fullArgs, { windowsHide: true });
  let stderrTail = '';
  let detectedDuration = duration;
  let lastPct = -1;
  let stdoutBuffer = '';

  // Escrever o 'q' num ffmpeg que acabou de sair emite 'error' na stdin; sem
  // ouvinte isso vira exceção não tratada.
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => { stdoutBuffer = (stdoutBuffer + chunk).slice(-2000); });

  child.stderr.on('data', chunk => {
    const str = chunk.toString();
    stderrTail = (stderrTail + str).slice(-6000);

    // Se não sabíamos a duração, tenta extrair do log
    if (!detectedDuration) {
      const m = str.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
      if (m) detectedDuration = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
    }

    // As linhas de -stats vêm separadas por \r; a última é a mais recente
    const marcas = str.match(/time=\s*(\d+):(\d+):(\d+\.?\d*)/g);
    if (!marcas || !marcas.length) return;

    const ultima = marcas[marcas.length - 1].match(/(\d+):(\d+):(\d+\.?\d*)/);
    const segundos = (+ultima[1]) * 3600 + (+ultima[2]) * 60 + parseFloat(ultima[3]);
    if (!isFinite(segundos)) return;

    if (detectedDuration > 0) {
      const pct = Math.min(99, Math.round((segundos / detectedDuration) * 100));
      // Com múltiplos inputs o tempo oscila entre as trilhas — só sobe
      if (pct > lastPct) {
        lastPct = pct;
        if (onProgress) onProgress(pct, { seconds: segundos });
      }
    } else if (onProgress) {
      // Sem duração conhecida não há porcentagem, mas dá para mostrar o tempo já processado
      onProgress(-1, { seconds: segundos });
    }
  });

  const promise = new Promise((resolve, reject) => {
    let aborted = false;

    const requestStop = () => {
      aborted = true;
      // 'q' pede parada limpa: o ffmpeg fecha o container e o arquivo fica tocável
      try { child.stdin.write('q\n'); } catch (e) { /* stdin já fechou */ }
      // Rede lenta pode demorar a soltar; só mata de verdade se travar
      const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 10000);
      child.once('close', () => clearTimeout(hard));
    };

    if (signal) {
      if (signal.aborted) requestStop();
      else {
        signal.addEventListener('abort', requestStop, { once: true });
        child.once('close', () => signal.removeEventListener('abort', requestStop));
      }
    }

    child.on('error', err => {
      if (err.code === 'ENOENT') reject(new Error(missingMessage()));
      else reject(err);
    });

    child.on('close', code => {
      if (aborted) {
        // Saída após 'q' costuma ser 0 ou 255 — nos dois casos o arquivo foi fechado
        resolve({ success: true, aborted: true, stderr: stderrTail, duration: detectedDuration });
        return;
      }
      if (code === 0) { resolve({ success: true, stderr: stderrTail, duration: detectedDuration }); return; }
      const err = new Error(explainFfmpegError(stderrTail, code));
      err.stderr = stderrTail;
      err.code = code;
      reject(err);
    });
  });

  promise.process = child;
  return promise;
}

/** Traduz a saída do ffmpeg num erro acionável em vez de "code 1". */
function explainFfmpegError(stderr, code) {
  const s = (stderr || '').toLowerCase();
  if (s.includes('not on whitelist')) return 'ffmpeg: protocolo bloqueado (whitelist). Reporte este caso — deveria estar corrigido.';
  if (s.includes('403 forbidden')) return 'ffmpeg: servidor respondeu 403 Forbidden (cookies/Referer expirados — recarregue a página e tente de novo).';
  if (s.includes('404 not found')) return 'ffmpeg: 404 Not Found (o link do stream expirou).';
  if (s.includes('401 unauthorized')) return 'ffmpeg: 401 Unauthorized (o site exige login/sessão válida).';
  if (s.includes('aac_adtstoasc')) return 'ffmpeg: filtro de áudio incompatível com este stream.';
  if (s.includes('invalid data found when processing input')) return 'ffmpeg: dados inválidos na entrada (manifest ou segmento corrompido).';
  if (s.includes('server returned 5')) return 'ffmpeg: erro 5xx no servidor de origem.';
  if (s.includes('connection timed out') || s.includes('operation timed out')) return 'ffmpeg: timeout de conexão com o servidor.';
  if (s.includes('no such file or directory')) return 'ffmpeg: arquivo de entrada não encontrado.';
  if (s.includes('unrecognized option') || s.includes('option not found')) {
    return 'ffmpeg: versão muito antiga para as opções usadas. Atualize o FFmpeg.';
  }
  if (s.includes('drm') || s.includes('encrypted') || s.includes('cenc')) {
    return 'ffmpeg: stream protegido por DRM (Widevine/PlayReady) — não é possível baixar.';
  }
  if (s.includes('i/o error')) return 'ffmpeg: erro de I/O ao abrir a entrada (URL inválida, expirada ou sem permissão).';
  const lastLine = (stderr || '').split(/\r?\n/).filter(Boolean).pop();
  // No Windows códigos negativos chegam como unsigned de 32 bits
  const readable = code > 0x7fffffff ? code - 0x100000000 : code;
  return `ffmpeg saiu com código ${readable}${lastLine ? ': ' + lastLine.slice(0, 300) : ''}`;
}

/** ffprobe em JSON. Retorna null se indisponível ou falhar. */
function probeStreams(input, opts = {}) {
  return new Promise(resolve => {
    const bin = resolveBinary('ffprobe');
    if (!bin) return resolve(null);

    const args = [
      '-hide_banner', '-loglevel', 'error',
      ...inputArgs(opts),
      '-print_format', 'json',
      '-show_streams', '-show_format',
      '-i', input,
    ];

    const child = spawn(bin, args, { windowsHide: true });
    let out = '';
    child.stdout.on('data', c => { out += c.toString(); });
    child.on('error', () => resolve(null));
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve(null); }, opts.timeout || 30000);
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out)); } catch (e) { resolve(null); }
    });
  });
}

/** Escolhe o melhor stream de vídeo e de áudio a partir de um resultado de ffprobe. */
function bestStreams(probeResult) {
  if (!probeResult || !Array.isArray(probeResult.streams)) return null;
  const videos = probeResult.streams.filter(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audios = probeResult.streams.filter(s => s.codec_type === 'audio');

  const score = s => (s.width || 0) * (s.height || 0) * 1e6 + (parseInt(s.bit_rate || '0', 10) || 0);
  videos.sort((a, b) => score(b) - score(a));
  audios.sort((a, b) => (parseInt(b.bit_rate || '0', 10) || 0) - (parseInt(a.bit_rate || '0', 10) || 0));

  return {
    video: videos[0] || null,
    audio: audios[0] || null,
    duration: parseFloat(probeResult.format?.duration || '0') || 0,
    videoCount: videos.length,
    audioCount: audios.length,
  };
}

module.exports = {
  baixar,
  TAR,
  PROPRIO,
  resolveBinary,
  isAvailable,
  missingMessage,
  inputArgs,
  run,
  probeStreams,
  bestStreams,
  ffmpegMajor,
  explainFfmpegError,
  PROTOCOL_WHITELIST,
};
