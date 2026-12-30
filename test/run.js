'use strict';

/**
 * Suíte de testes do downloader.
 *
 *   npm test                     roda tudo
 *   npm test -- --rapido         pula os que precisam de ffmpeg ou de navegador
 *   npm test -- --parte=stream   só uma parte: logica, arquivo, stream, navegador, proxy, conexao, guias
 *                                (as partes são independentes e podem rodar juntas)
 *
 * Os testes de mídia geram os próprios fixtures com ffmpeg e servem tudo por
 * um servidor local — nenhuma dependência de rede externa.
 *
 * Tudo acontece numa pasta temporária: sessões, ajustes, downloads e logs de
 * verdade não são tocados, nem se a suíte for interrompida no meio.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

process.chdir(path.resolve(__dirname, '..'));

// Antes de qualquer require de lib/: é lá que os caminhos são decididos
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'astala-test-'));
for (const k of Object.keys(process.env)) if (k.startsWith('ASTALA_')) delete process.env[k];
process.env.ASTALA_DATA_DIR = TMP;

const { CONFIG, SETTINGS_FILE, load, ensureDirs } = require('../lib/config');
load();
ensureDirs();

const manifestLib = require('../lib/manifest');
const httpLib = require('../lib/http');
const detect = require('../lib/detect');
const nameLib = require('../lib/filename');
const ffmpeg = require('../lib/ffmpeg');
const injector = require('../lib/injector');
const { DownloadQueue } = require('../lib/queue');
const fileDl = require('../lib/downloaders/file');
const streamDl = require('../lib/downloaders/stream');

const C = { reset: '\x1b[0m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', gray: '\x1b[90m', cyan: '\x1b[36m' };

let passou = 0, falhou = 0, pulou = 0;
const falhas = [];

function grupo(nome) {
  console.log(`\n${C.cyan}▸ ${nome}${C.reset}`);
}

async function teste(nome, fn) {
  try {
    const r = await fn();
    if (r === 'skip') {
      pulou += 1;
      console.log(`  ${C.yellow}○${C.reset} ${nome} ${C.gray}(pulado)${C.reset}`);
      return;
    }
    passou += 1;
    console.log(`  ${C.green}✓${C.reset} ${nome}${r && typeof r === 'string' ? ` ${C.gray}${r}${C.reset}` : ''}`);
  } catch (err) {
    falhou += 1;
    falhas.push([nome, err]);
    console.log(`  ${C.red}✗${C.reset} ${nome}`);
    console.log(`    ${C.red}${err.message}${C.reset}`);
  }
}

function eq(atual, esperado, msg) {
  const a = JSON.stringify(atual), e = JSON.stringify(esperado);
  if (a !== e) throw new Error(`${msg || 'valores diferentes'}: esperado ${e}, veio ${a}`);
}

function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'condição falsa');
}

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);

// =============================================
// FIXTURES
// =============================================

const temFfmpeg = ffmpeg.isAvailable();
const rapido = process.argv.includes('--rapido');
const comMidia = temFfmpeg && !rapido;

const PARTES = ['logica', 'arquivo', 'stream', 'navegador', 'proxy', 'conexao', 'guias'];
const pedida = (process.argv.find(a => a.startsWith('--parte=')) || '').split('=')[1];
if (pedida && !PARTES.includes(pedida)) {
  console.error(`Parte desconhecida: ${pedida}. Use ${PARTES.join(', ')}.`);
  process.exit(2);
}
const roda = parte => !pedida || pedida === parte;

function ff(args) {
  const r = spawnSync(ffmpeg.resolveBinary('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { encoding: 'utf-8', windowsHide: true });
  if (r.status !== 0) throw new Error(`ffmpeg falhou ao gerar fixture: ${(r.stderr || '').slice(0, 300)}`);
}

async function criarFixtures() {
  await fsp.mkdir(TMP, { recursive: true });

  // Arquivo maior, para valer o download multi-thread
  if (roda('arquivo')) {
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=10',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '8M', path.join(TMP, 'grande.mp4')]);
  }
  await fsp.writeFile(path.join(TMP, 'enc.key'), crypto.randomBytes(16));
  if (!roda('stream')) return;

  // Vídeo base com keyframes regulares (para segmentar bem)
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0',
      '-c:a', 'aac', '-shortest', path.join(TMP, 'fonte.mp4')]);

  // HLS com criptografia AES-128
  await fsp.writeFile(path.join(TMP, 'keyinfo.txt'), 'http://127.0.0.1:8781/enc.key\nenc.key\n');
  const cwd = process.cwd();
  process.chdir(TMP);
  try {
    ff(['-i', 'fonte.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
        '-hls_key_info_file', 'keyinfo.txt', '-hls_segment_filename', 'seg%03d.ts', 'index.m3u8']);
    // Faixas separadas, cada uma num arquivo só, com init e segmentos por byterange
    for (const [mapa, nome] of [['0:v', 'sep-v'], ['0:a', 'sep-a']]) {
      ff(['-i', 'fonte.mp4', '-map', mapa, '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
          '-hls_segment_type', 'fmp4', '-hls_flags', 'single_file', '-hls_segment_filename', nome + '.m4s', nome + '.m3u8']);
    }
    await fsp.writeFile('separado.m3u8', ['#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="pt",DEFAULT=YES,URI="sep-a.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=640x360,AUDIO="a"', 'sep-v.m3u8', ''].join('\n'));
  } finally {
    process.chdir(cwd);
  }

  // DASH com duas qualidades de vídeo + áudio.
  // O muxer dash do ffmpeg grava os segmentos no diretório ATUAL, não ao lado
  // do .mpd — por isso o chdir.
  process.chdir(TMP);
  ff(['-i', path.join(TMP, 'fonte.mp4'),
      '-map', '0:v', '-map', '0:v', '-map', '0:a',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0',
      '-b:v:0', '1500k', '-s:v:0', '640x360', '-b:v:1', '400k', '-s:v:1', '320x180',
      '-c:a', 'aac', '-b:a', '96k',
      '-adaptation_sets', 'id=0,streams=v id=1,streams=a',
      '-f', 'dash', '-seg_duration', '2', '-use_template', '1', '-use_timeline', '0',
      'saida.mpd']);
  process.chdir(cwd);
}

/** Servidor local configurável, para simular CDNs bem e mal comportados. */
function servidor(porta, opcoes = {}) {
  const { root = TMP, modo = 'normal' } = opcoes;
  let hits = 0;
  const falhouUmaVez = new Set();
  const TIPOS = {
    '.html': 'text/html', '.mp4': 'video/mp4', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment',
    '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.key': 'application/octet-stream',
  };

  const srv = http.createServer((req, res) => {
    hits += 1;
    const nome = decodeURIComponent(req.url.split('?')[0].replace(/^\//, ''));
    const arquivo = path.join(root, nome);
    if (!arquivo.startsWith(root) || !fs.existsSync(arquivo) || fs.statSync(arquivo).isDirectory()) {
      res.writeHead(404); res.end('nao encontrado'); return;
    }

    // Cada recurso falha uma vez com 503 antes de funcionar
    if (modo === 'instavel-503' && !falhouUmaVez.has(nome)) {
      falhouUmaVez.add(nome);
      res.writeHead(503); res.end('indisponivel'); return;
    }

    const dados = fs.readFileSync(arquivo);
    const tipo = TIPOS[path.extname(arquivo)] || 'application/octet-stream';
    const sabotar = modo === 'conexao-cai' && hits % 3 === 0;
    const range = req.headers.range;

    if (modo === 'sem-range' || !range) {
      const cab = { 'content-type': tipo, 'content-length': dados.length };
      if (modo !== 'sem-range') cab['accept-ranges'] = 'bytes';
      res.writeHead(200, cab);
      if (sabotar) { res.write(dados.slice(0, dados.length >> 1)); res.destroy(); return; }
      res.end(dados);
      return;
    }

    const m = range.match(/bytes=(\d+)-(\d*)/);
    const inicio = +m[1];
    const fim = m[2] ? +m[2] : dados.length - 1;
    const fatia = dados.slice(inicio, fim + 1);
    res.writeHead(206, {
      'content-type': tipo, 'accept-ranges': 'bytes',
      'content-range': `bytes ${inicio}-${fim}/${dados.length}`, 'content-length': fatia.length,
    });
    if (sabotar) { res.write(fatia.slice(0, fatia.length >> 1)); res.destroy(); return; }
    res.end(fatia);
  });

  return new Promise(resolve => srv.listen(porta, '127.0.0.1', () => resolve(srv)));
}

// =============================================
// TESTES
// =============================================

async function testesParser() {
  grupo('Parser de manifest');

  await teste('HLS master: variantes, ordenação e escolha de qualidade', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Portugues, BR",LANGUAGE="pt",DEFAULT=YES,URI="audio/pt.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aac"', '360/i.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aac"', '1080/i.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="aac"', '720/i.m3u8',
    ].join('\n');
    const p = manifestLib.parseM3U8(master, 'https://cdn.x/v/master.m3u8');
    eq(p.kind, 'master');
    const videos = p.variants.filter(v => v.type === 'VIDEO');
    eq(videos.length, 3, 'número de variantes');
    eq(manifestLib.sortVariants(videos).map(v => v.resolution.height), [1080, 720, 360], 'ordem');
    eq(manifestLib.pickVariant(p.variants, 'highest').uri, 'https://cdn.x/v/1080/i.m3u8');
    eq(manifestLib.pickVariant(p.variants, 'lowest').uri, 'https://cdn.x/v/360/i.m3u8');
    const audio = manifestLib.pickAudioRendition(p, manifestLib.pickVariant(p.variants, 'highest'));
    eq(audio.uri, 'https://cdn.x/v/audio/pt.m3u8', 'rendition de áudio');
    return '3 variantes + áudio separado';
  });

  await teste('Vídeo em pé: a qualidade é a largura, não a altura', () => {
    const p = manifestLib.parseM3U8([
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=240x398', '240.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1080x1792', '1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=720x1194', '720.m3u8',
    ].join('\n'), 'https://cdn.x/v/m.m3u8');
    eq(manifestLib.sortVariants(p.variants).map(v => manifestLib.variantLabel(v).split(' ')[0]), ['1080p', '720p', '240p'], 'rótulos');
    eq(manifestLib.variantLabel({ resolution: { width: 1920, height: 800 } }), '800p', 'deitado continua pela altura');
    return '1080x1792 vira 1080p';
  });

  await teste('HLS media: segmentos, AES-128, byterange e URI relativa', () => {
    const media = [
      '#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-KEY:METHOD=AES-128,URI="../key.bin",IV=0x0123456789ABCDEF0123456789ABCDEF',
      '#EXTINF:9.0,', 'seg0.ts',
      '#EXTINF:9.0,', '#EXT-X-BYTERANGE:75232@0', 'seg1.ts',
      '#EXTINF:2.0,', 'https://outro.cdn/seg2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const p = manifestLib.parseM3U8(media, 'https://cdn.x/v/1080/index.m3u8');
    eq(p.kind, 'media');
    eq(p.segments.length, 3);
    eq(p.isLive, false, 'ENDLIST detectado');
    eq(Math.round(p.duration), 20);
    eq(p.segments[0].uri, 'https://cdn.x/v/1080/seg0.ts', 'URI relativa');
    eq(p.segments[0].key.method, 'AES-128');
    eq(p.segments[0].key.uri, 'https://cdn.x/v/key.bin', 'chave com ../');
    eq(p.segments[1].byterange, { length: 75232, offset: 0 });
    eq(p.segments[2].uri, 'https://outro.cdn/seg2.ts', 'URI absoluta preservada');
    return '3 segmentos';
  });

  await teste('HLS ao vivo: ausência de ENDLIST vira isLive', () => {
    const p = manifestLib.parseM3U8('#EXTM3U\n#EXTINF:4,\na.ts\n', 'https://x/i.m3u8');
    eq(p.isLive, true);
  });

  await teste('MPD: representações, SegmentTemplate e SegmentTimeline', () => {
    const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1M40S">
      <BaseURL>https://cdn.x/dash/</BaseURL>
      <Period duration="PT1M40S">
        <AdaptationSet mimeType="video/mp4">
          <SegmentTemplate timescale="90000" duration="900000" media="$RepresentationID$/s-$Number%05d$.m4s" initialization="$RepresentationID$/init.mp4" startNumber="1"/>
          <Representation id="v720" bandwidth="2400000" width="1280" height="720"/>
          <Representation id="v1080" bandwidth="5200000" width="1920" height="1080"/>
        </AdaptationSet>
        <AdaptationSet mimeType="audio/mp4" lang="pt">
          <SegmentTemplate timescale="48000" media="a/$Number$.m4s" initialization="a/init.mp4" startNumber="1">
            <SegmentTimeline><S t="0" d="96000" r="4"/><S d="48000"/></SegmentTimeline>
          </SegmentTemplate>
          <Representation id="a128" bandwidth="128000"/>
        </AdaptationSet>
      </Period></MPD>`;
    const p = manifestLib.parseMPD(mpd, 'https://site.com/p.mpd');
    eq(p.format, 'dash');
    eq(p.duration, 100, 'duração ISO-8601');
    eq(p.variants.length, 3);
    const melhor = manifestLib.pickVariant(p.variants, 'highest');
    eq(melhor.id, 'v1080');
    eq(melhor.segments.length, 10, 'contagem por duração fixa');
    eq(melhor.segments[0].uri, 'https://cdn.x/dash/v1080/s-00001.m4s', 'template $Number%05d$');
    eq(melhor.initSegment, 'https://cdn.x/dash/v1080/init.mp4');
    const audio = p.variants.find(v => v.id === 'a128');
    eq(audio.segments.length, 6, 'SegmentTimeline com r=4');
    return '2 vídeos + 1 áudio';
  });

  await teste('Detecção de formato: MPD vs M3U8', () => {
    eq(manifestLib.parseManifest('#EXTM3U\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST', 'https://x/').format, 'hls');
    eq(manifestLib.parseManifest('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period/></MPD>', 'https://x/').format, 'dash');
  });

  await teste('HLS: byterange sem offset continua do trecho anterior', () => {
    const m = manifestLib.parseM3U8(['#EXTM3U', '#EXT-X-MAP:URI="v.mp4",BYTERANGE="100@0"',
      '#EXTINF:2,', '#EXT-X-BYTERANGE:500@100', 'v.mp4', '#EXTINF:2,', '#EXT-X-BYTERANGE:400', 'v.mp4', '#EXT-X-ENDLIST'].join('\n'), 'https://c.com/');
    eq(m.segments[1].byterange, { length: 400, offset: 600 });
    const lista = streamDl.comInicializacao(m.segments);
    eq(lista.length, 3, 'init uma vez só, antes do primeiro segmento');
    eq(lista[0].byterange, { length: 100, offset: 0 }, 'o init também respeita o byterange');
  });

  await teste('MPD: r="-1" e entidades XML na URL', () => {
    const m = manifestLib.parseManifest('<MPD mediaPresentationDuration="PT8S"><Period><AdaptationSet mimeType="video/mp4">'
      + '<SegmentTemplate timescale="10" media="$Number$.m4s?a=1&amp;b=2" initialization="i.mp4?a=1&amp;b=2">'
      + '<SegmentTimeline><S t="0" d="30" r="-1"/></SegmentTimeline></SegmentTemplate>'
      + '<Representation id="v" bandwidth="1" width="640" height="360"/></AdaptationSet></Period></MPD>', 'https://c.com/x/');
    const v = m.variants[0];
    eq(v.segments.length, 3, '8s em pedaços de 3s');
    eq(v.initSegment, 'https://c.com/x/i.mp4?a=1&b=2');
    eq(v.segments[2].uri, 'https://c.com/x/3.m4s?a=1&b=2');
  });

  await teste('Manifest inválido é rejeitado com erro claro', () => {
    let erro = null;
    try { manifestLib.parseM3U8('isso nao e um manifest', 'https://x/'); } catch (e) { erro = e; }
    ok(erro, 'deveria lançar');
    ok(/manifest/i.test(erro.message), 'mensagem deve citar manifest');
  });
}

async function testesHttp() {
  grupo('Camada HTTP');

  await teste('Headers: remove pseudo-headers HTTP/2 e hop-by-hop', () => {
    const limpo = httpLib.sanitizeHeaders({
      ':method': 'GET', ':authority': 'cdn.x', ':scheme': 'https', ':path': '/v.mp4',
      'user-agent': 'Chrome/131', 'referer': 'https://site/w',
      'host': 'cdn.x', 'connection': 'keep-alive', 'content-length': '0',
      'range': 'bytes=0-1', 'if-range': 'x', 'accept-encoding': 'gzip',
      'cookie': 'a=1',
    });
    for (const proibido of [':method', ':authority', ':scheme', ':path', 'host', 'connection', 'content-length', 'range', 'if-range']) {
      ok(!(proibido in limpo), `${proibido} deveria ter sido removido`);
    }
    eq(limpo['user-agent'], 'Chrome/131');
    eq(limpo['cookie'], 'a=1');
    eq(limpo['accept-encoding'], 'identity', 'força identity para não quebrar Range');
  });

  await teste('Headers: nomes inválidos e CRLF em valores', () => {
    const limpo = httpLib.sanitizeHeaders({ 'nome invalido': 'x', 'ok': 'valor\r\ninjetado' });
    ok(!('nome invalido' in limpo), 'nome com espaço deve sumir');
    ok(!/[\r\n]/.test(limpo['ok']), 'CRLF deve ser neutralizado');
  });

  await teste('Cookies: mescla sem duplicar', () => {
    const h = { cookie: 'a=1; b=2' };
    httpLib.mergeCookies(h, 'b=9; c=3');
    eq(h.cookie, 'a=1; b=2; c=3');
  });

  await teste('Cookies não seguem um redirect para outro site', async () => {
    const vistos = {};
    const destino = http.createServer((req, res) => { vistos.fora = req.headers; res.end('ok'); });
    await new Promise(r => destino.listen(0, r));
    const origem = http.createServer((req, res) => {
      if (req.url === '/dentro') { vistos.dentro = req.headers; res.end('ok'); return; }
      const alvo = req.url === '/a' ? '/dentro' : `http://localhost:${destino.address().port}/`;
      res.writeHead(302, { location: alvo, 'set-cookie': 'novo=1; Path=/' }); res.end();
    });
    await new Promise(r => origem.listen(0, '127.0.0.1', r));
    try {
      const headers = { cookie: 'login=segredo', authorization: 'Bearer x', referer: 'https://s/' };
      const base = `http://127.0.0.1:${origem.address().port}`;
      await httpLib.fetchText(base + '/a', { headers });
      eq(vistos.dentro.cookie, 'login=segredo; novo=1', 'no mesmo site os cookies continuam');
      await httpLib.fetchText(base + '/b', { headers });
      eq([vistos.fora.cookie, vistos.fora.authorization, vistos.fora.referer], [undefined, undefined, 'https://s/']);
    } finally { origem.close(); destino.close(); }
  });

  await teste('Resposta comprimida que cai no meio vira erro, não trava', async () => {
    const corpo = require('zlib').gzipSync(crypto.randomBytes(200000));
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': corpo.length });
      res.write(corpo.subarray(0, 100000), () => res.destroy());
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    try {
      const r = await Promise.race([
        httpLib.fetchBuffer(`http://127.0.0.1:${srv.address().port}/`, { retries: 1 }).then(() => 'leu', () => 'erro'),
        new Promise(f => setTimeout(f, 4000, 'travou')),
      ]);
      eq(r, 'erro');
    } finally { srv.close(); }
  });

  await teste('Cancelar interrompe a espera entre tentativas', async () => {
    const ac = new AbortController();
    const t = Date.now();
    setTimeout(() => ac.abort(), 50);
    await httpLib.esperar(10000, ac.signal);
    ok(Date.now() - t < 1000, 'esperou o tempo todo');
  });

  await teste('Backoff cresce e tem teto', () => {
    const ds = [1, 2, 3, 4, 5, 8].map(n => httpLib.backoff(n));
    for (let i = 1; i < 5; i++) ok(ds[i] > ds[i - 1], 'deve crescer');
    ok(ds[5] <= 20000, 'não deve passar de 20s');
  });
}

async function testesDeteccao() {
  grupo('Classificação de mídia');

  const casos = [
    ['https://cdn.x/master.m3u8', 'HLS'],
    ['https://cdn.x/v.mpd', 'DASH'],
    ['https://cdn.x/f.mp4?token=1', 'VIDEO'],
    ['https://cdn.x/f.webm', 'VIDEO'],
    ['https://cdn.x/a.mp3', 'AUDIO'],
    ['https://cdn.x/leg.vtt', 'SUBTITLE'],
    ['https://cdn.x/seg-0001.ts', 'SEGMENT'],
    ['https://cdn.x/app.js', null],
    ['https://cdn.x/foto.jpg', null],
    ['https://doubleclick.net/v.mp4', null],
    ['https://cdn.x/preroll/ad.mp4', null],
  ];

  await teste('URLs classificadas corretamente', () => {
    for (const [url, esperado] of casos) {
      const r = detect.classify(url, {});
      const kind = r ? r.kind : null;
      eq(kind, esperado, url);
    }
    return `${casos.length} URLs`;
  });

  await teste('Miniaturas e sprites não viram vídeo', () => {
    // URLs reais que enchiam o painel: o CDN de imagens serve derivados sob
    // ".mp4/plain/..." e eles casavam com a regra de extensão.
    const lixo = [
      'https://pix-fl.phncdn.com/c6371/videos/202602/19/398/original_398.mp4/plain/ex:1:no/bg:0:0:0/rs:fit:320:180/vts:340?hdnea=st',
      'https://pix-fl.phncdn.com/c5871/videos/202208/26/123/abc.mp4/plain/rs:fill:200:360/vts:3.5/vtk:0/gravity:we:221:420',
      'https://pix-cdn77.phncdn.com/c6371/videos/202602/25/404/original_404.mp4/plain/rs:fit:320:180/vts:202',
    ];
    for (const u of lixo) {
      const r = detect.classify(u, {}, { trustHeuristic: true });
      ok(!r, `deveria ignorar a miniatura: ${u.slice(0, 70)}`);
    }

    // E os vídeos de verdade têm que continuar passando
    const bons = [
      ['https://www.eporner.com/dload/BOgtshKxdZb/720/7777568-720p.mp4', 'VIDEO'],
      ['https://b-cdn.heavy-r.com/vid/62/31/59/123abc.mp4', 'VIDEO'],
      ['https://thisvid.com/get_file/1/abc/13077000/13077600/13077600.mp4/?rnd=123', 'VIDEO'],
      ['https://dash-s12.eporner.com/hls/163-2160p-av1.mp4/index-v1-a1.m3u8?ip=1.2.3.4', 'HLS'],
      // O `_TPL_` faz parte do endereço de verdade: é a playlist com todas as qualidades
      ['https://video-nss.xhcdn.com/TOKEN==,1797980400/media=hls4/multi=256x144:144p:,3840x2160:2160p:/026/105/334/_TPL_.av1.mp4.m3u8', 'HLS'],
    ];
    for (const [u, esperado] of bons) {
      const r = detect.classify(u, {}, { trustHeuristic: true });
      eq(r && r.kind, esperado, u.slice(0, 60));
    }
    return `${lixo.length} miniaturas fora, ${bons.length} vídeos dentro`;
  });

  await teste('Links de mídia em JSON e código da página, com barras escapadas', () => {
    const pagina = String.raw`var flashvars = {"mediaDefinitions":[
      {"format":"hls","videoUrl":"https:\/\/cdn.x\/hls\/v.mp4\/master.m3u8?h=a%3D&e=17","quality":"1080"},
      {"format":"hls","videoUrl":"https:\/\/cdn.x\/hls\/v480.mp4\/master.m3u8?h=b\u0026e=17","quality":"480"}],
      "preview":"https:\/\/cdn.x\/previews\/v.mp4", "hd":"https:\/\/cdn.x\/alta.mp4", 'video_url': 'https://cdn.x/kvs/get_file/1.mp4/?a=1&amp;b=2'};
      setVideoHLS('https://cdn.x/solto/hls.m3u8');`;
    eq(detect.midiasNoTexto(pagina).sort(), [
      'https://cdn.x/alta.mp4', 'https://cdn.x/hls/v.mp4/master.m3u8?h=a%3D&e=17', 'https://cdn.x/hls/v480.mp4/master.m3u8?h=b&e=17',
      'https://cdn.x/kvs/get_file/1.mp4/?a=1&b=2', 'https://cdn.x/solto/hls.m3u8',
    ]);
    eq(detect.midiasNoTexto('{"img":"https://x/a.jpg","ok":true}'), []);
  });

  await teste('Codec aparece quando o mesmo vídeo vem em dois', () => {
    eq(detect.qualityFromUrl('https://x/7-720p.mp4'), '720P');
    eq(detect.qualityFromUrl('https://x/7-720p-av1.mp4'), '720P AV1');
    eq(detect.qualityFromUrl('https://x/7-1280x720.mp4'), '720P');
    eq(detect.qualityFromUrl('https://x/7-720x1280.mp4'), '720P', 'vídeo em pé');
  });

  await teste('Anúncios, prévias e repetidos saem da frente do vídeo', () => {
    const { secundarios, caixaDeAnuncio } = require('../lib/relevancia');
    const MB = 1048576;
    const item = (nome, kind, url, extra) => ({ nome, kind, url, state: 'idle', origin: 'rede', totalSize: 0, duration: 0, ...extra });
    const foraDe = (lista, pagina) => { const s = secundarios(lista, pagina); return lista.filter(e => s.has(e)).map(e => e.nome).sort(); };

    // Página com MP4 em várias qualidades, anúncio antes do vídeo e câmeras ao vivo no canto
    const mp4 = [
      item('1080', 'VIDEO', 'https://cdn.site.com/a-1080p.mp4'), item('720', 'VIDEO', 'https://cdn.site.com/a-720p.mp4', { totalSize: 137 * MB }),
      item('240', 'VIDEO', 'https://cdn.site.com/a-240p.mp4', { totalSize: 3.5 * MB }),
      item('anuncio', 'VIDEO', 'https://cdn.trafego.net/x.mp4', { totalSize: 3 * MB }), item('previa', 'VIDEO', 'https://cdn.site.com/z.mp4', { totalSize: 300 * 1024 }),
      item('camera', 'HLS', 'https://live.outra.net/1.m3u8', { duration: 5 }), item('caixinha', 'HLS', 'https://cdn.site.com/2.m3u8', { duration: 900, moldura: 'pequena' }),
    ];
    eq(foraDe(mp4), ['anuncio', 'caixinha', 'camera', 'previa']);

    // Página com HLS: a gravação do player repete o stream, e a vinheta vem do mesmo CDN
    const hls = [item('filme', 'HLS', 'https://v.site.com/m.m3u8', { duration: 612 }), item('vinheta', 'HLS', 'https://p.site.com/p.m3u8', { duration: 15 }), item('mse', 'MSE', 'mse://site.com/v')];
    eq(foraDe(hls), ['mse', 'vinheta']);

    eq(foraDe([item('botao', 'VIDEO', 'https://site.com/dload/a-720p.mp4', { totalSize: 47 * MB, quality: '720P' }), item('player', 'VIDEO', 'https://cdn.site.com/a-720p.mp4', { totalSize: 47 * MB, quality: '720P' }),
      item('mse', 'MSE', 'mse://site.com/v')]), ['mse', 'player'], 'o mesmo arquivo por dois endereços');
    eq(foraDe([item('so', 'VIDEO', 'https://x.com/preview/a.mp4', { totalSize: 200 * 1024 })]), [], 'se só há isso, fica à vista');
    eq(foraDe([item('live', 'HLS', 'https://x.com/a.m3u8', { duration: 6 }), item('mse', 'MSE', 'mse://x.com')]), [], 'transmissão que a pessoa abriu');
    eq(foraDe([...hls, item('colado', 'HLS', 'https://o.net/c.m3u8', { duration: 9, origin: 'manual' }), item('baixando', 'VIDEO', 'https://o.net/b.mp4', { totalSize: MB, state: 'downloading' })]), ['mse', 'vinheta']);

    // Vídeo curto do próprio site no meio de anúncios de 46 s: não há nada "grande" na página
    const curto = [item('video', 'VIDEO', 'https://cdn.site.com/a.mp4', { totalSize: 6.3 * MB, moldura: '' }), item('anuncio1', 'HLS', 'https://v.trafego.net/1.m3u8', { duration: 46 }),
      item('anuncio2', 'HLS', 'https://v.trafego.net/2.m3u8', { duration: 46 }), item('mse', 'MSE', 'mse://site.com/v')];
    eq(foraDe(curto, 'https://www.site.com/video/1'), ['anuncio1', 'anuncio2'], 'vídeo curto do próprio site');
    eq(foraDe(curto, 'https://www.outro.com/video/1'), [], 'sem saber qual é o principal, tudo fica à vista');
    eq(foraDe(curto.map(e => ({ ...e, moldura: undefined })), 'https://www.site.com/video/1'), [], 'só vale o que a própria página carregou');
    ok(caixaDeAnuncio(300, 250) && caixaDeAnuncio(728, 90) && !caixaDeAnuncio(640, 360) && !caixaDeAnuncio(0, 0));
  });

  await teste('Content-Type classifica CDN sem extensão', () => {
    eq(detect.classify('https://cdn.x/abc123', { 'content-type': 'video/mp4', 'content-length': '99999999' }).kind, 'VIDEO');
    eq(detect.classify('https://cdn.x/abc123', { 'content-type': 'audio/mpeg', 'content-length': '9999999' }).kind, 'AUDIO');
  });

  await teste('Nome do site a partir da URL', () => {
    eq(detect.sourceName('https://www.exemplo.com/v'), 'exemplo');
    eq(detect.sourceName('https://cdn.sub.exemplo.com.br/v'), 'exemplo');
    eq(detect.sourceName('http://127.0.0.1:8080/v'), 'local');
  });
}

async function testesProxy() {
  grupo('Proxy para sites com verificação');
  const { lerProxy, mascarar, montar, idDe } = require('../lib/proxy');
  const { Rota } = require('../lib/rota');
  const { classificar, soSePedir } = require('../lib/verificacao');
  const net = require('net');

  await teste('Endereço de proxy em todos os formatos, e nunca com a senha à mostra', () => {
    const p = { tipo: 'http', host: 'us.px.com', porta: 8080, usuario: 'ana', senha: 's3:n@ha' };
    eq(lerProxy('us.px.com:8080:ana:s3:n@ha'), p);
    eq(lerProxy('http://ana:s3%3An%40ha@us.px.com:8080'), p);
    eq(lerProxy('ana:s3:n@ha@us.px.com:8080'), p);
    eq(lerProxy(' socks5h://10.0.0.1:1080/ '), { tipo: 'socks5', host: '10.0.0.1', porta: 1080, usuario: '', senha: '' });
    for (const ruim of ['', null, 'oi', 'us.px.com', 'us.px.com:99999', 'ftp://a:1', 'http://site.com/pagina', 'um texto: 80 qualquer']) eq(lerProxy(ruim), null, String(ruim));
    eq(lerProxy(montar(p)), p, 'ida e volta');
    ok(!/s3|n@ha/.test(mascarar('us.px.com:8080:ana:s3:n@ha')), mascarar('us.px.com:8080:ana:s3:n@ha'));
  });

  await teste('Só a página do site marcado vai pelo proxy', () => {
    const r = new Rota();
    r.definir({ proxies: ['px.com:1'], sites: ['www.site.com'] });
    for (const h of ['site.com', 'www.site.com', 'pt.site.com', 'SITE.com']) ok(r.usaProxy(h), h);
    for (const h of ['cdn.site.com', 'cdn77-pic.site.com', 'video3.site.com', 'hls-a.site.com', 'gcdn.site.com', 'outro.com', 'naosite.com', 'site.com.br']) ok(!r.usaProxy(h), h);
    r.definir({ proxies: [], sites: ['site.com'] });
    ok(!r.usaProxy('site.com'), 'sem proxy, tudo direto');
  });

  await teste('Distingue verificação, região, clique de 18 anos e robô', () => {
    const tela = (texto, extra) => ({ titulo: 'Site', texto, cobre: true, vazia: false, botoes: [], quadros: [], ...extra });
    const tipo = (t, extra) => classificar({ url: 'https://site.com/v/1', doc: { status: 200, robo: false }, tela: t, ...extra });
    eq(tipo(tela('Verifique sua idade. Envie um documento ou faça uma selfie', { botoes: ['Continuar'] })), 'idade');
    eq(tipo(tela('To continue you must verify your age using a third-party provider', { botoes: ['Continue'] })), 'idade');
    eq(tipo(tela('Bem-vindo', { quadros: ['https://api.yoti.com/x'] })), 'idade');
    eq(tipo(null, { url: 'https://go.cam/verify?x' }), 'idade');
    eq(tipo(null, { doc: { status: 451 } }), 'regiao');
    eq(tipo(tela('Este site não está disponível no seu país.', { cobre: false, vazia: true })), 'regiao');
    eq(tipo(tela('This website is not available in your state', { cobre: false, vazia: true })), 'regiao');
    // As telas reais de xnxx e youporn
    eq(tipo(tela('ATENÇÃO! Este website contém conteúdo adulto! reconheço que possuo 18 anos de idade ou mais e concordo com os Termos', { botoes: ['Heterossexual : ENTRAR'] })), 'clique');
    eq(tipo(tela('This is an adult website. By entering, you affirm that you are at least 18 years of age', { botoes: ['I am 18 or older - Enter', 'I am under 18 - Exit'] })), 'clique');
    eq(tipo({ titulo: 'Um momento…', texto: 'site.com Executando verificação de segurança', cobre: false, vazia: true, botoes: [], quadros: [] }), 'robo');
    eq(tipo(tela('Verifique sua idade com documento'), { doc: { status: 403, robo: true } }), 'robo');
    eq(tipo(tela('', { cobre: false })), '', 'página normal');
    eq(tipo(tela('O vídeo não está disponível no seu país', { vazia: false })), '', 'um vídeo bloqueado não é o site bloqueado');
    ok(soSePedir('google.com') && soSePedir('youtube.com') && !soSePedir('xgoogle.com') && !soSePedir('site.com'));
  });

  await teste('Repassador: HTTP e SOCKS5 com senha, e senha errada explicada', async () => {
    const ouvir = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
    const pedidos = [];
    const site = http.createServer((req, res) => res.end('ola ' + req.url));
    const portaSite = await ouvir(site);
    const emendar = (a, b) => { a.pipe(b); b.pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); };

    const pxHttp = http.createServer();
    pxHttp.on('connect', (req, s) => {
      s.on('error', () => {});
      if (req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from('ana:123').toString('base64')) { s.end('HTTP/1.1 407 Auth\r\n\r\n'); return; }
      pedidos.push('http ' + req.url);
      const d = net.connect(portaSite, '127.0.0.1', () => { s.write('HTTP/1.1 200 OK\r\n\r\n'); emendar(s, d); });
    });
    const pxSocks = net.createServer(s => {
      s.on('error', () => {});
      let fase = 0;
      const ler = b => {
        if (fase === 0) { fase = 1; s.write(Buffer.from([5, 2])); return; }
        if (fase === 1) { fase = 2; s.write(Buffer.from([1, b.subarray(2, 5).toString() === 'ana' ? 0 : 1])); return; }
        s.off('data', ler);
        pedidos.push('socks ' + b.subarray(5, 5 + b[4]).toString() + ':' + b.readUInt16BE(5 + b[4]));
        const d = net.connect(portaSite, '127.0.0.1', () => { s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); emendar(s, d); });
      };
      s.on('data', ler);
    });
    const [p1, p2] = [await ouvir(pxHttp), await ouvir(pxSocks)];
    const r = new Rota();
    try {
      const porta = await r.iniciar(0);
      const pelaRota = () => new Promise((resolve, reject) => {
        const s = net.connect(porta, '127.0.0.1', () => s.write('CONNECT site.teste:443 HTTP/1.1\r\nHost: site.teste\r\n\r\n'));
        let t = '';
        s.on('data', d => { const antes = t; t += d; if (!antes && t.startsWith('HTTP/1.1 200')) s.write('GET /x HTTP/1.1\r\nHost: site.teste\r\nConnection: close\r\n\r\n'); });
        s.on('close', () => resolve(t)); s.on('error', reject);
      });
      r.definir({ proxies: [`ana:123@127.0.0.1:${p1}`], sites: ['site.teste'] });
      ok((await pelaRota()).includes('ola /x'), 'pelo proxy HTTP');
      // O proxy de mentira não fala TLS: a consulta só pode falhar. Uma resposta aqui
      // significaria que ela saiu direto, pelo IP da pessoa
      eq(await r.saida(r.proxies[0]), null, 'a consulta do país passa pelo proxy');
      eq(pedidos.splice(1), ['http ipwho.is:443', 'http ipinfo.io:443'], 'consultas pelo proxy');
      r.definir({ proxies: [`socks5://ana:123@127.0.0.1:${p2}`], sites: ['site.teste'] });
      ok((await pelaRota()).includes('ola /x'), 'pelo SOCKS5');
      eq(pedidos, ['http site.teste:443', 'socks site.teste:443'], 'o nome do site chega inteiro ao proxy');
      r.definir({ proxies: [`ana:errada@127.0.0.1:${p1}`], sites: ['site.teste'] });
      ok(/usuário ou a senha/.test(await r.testar('site.teste', 443)), 'senha errada');
      ok((await pelaRota()).startsWith('HTTP/1.1 502'), 'falha do proxy não vira acesso direto');
      r.definir({ proxies: ['127.0.0.1:1'], sites: ['site.teste'] });
      ok(/não consegui falar com o proxy/.test(await r.testar('site.teste', 443)), 'proxy fora do ar');

      // Reserva: um fora do ar, outro com a senha errada e o terceiro bom
      const morto = '127.0.0.1:2', senhaErrada = `ana:errada@127.0.0.1:${p1}`, bom = `socks5://ana:123@127.0.0.1:${p2}`;
      const trocas = [];
      r.aoTrocar = (a, b) => trocas.push(`${a.porta} -> ${b.porta}`);
      r.definir({ proxies: [morto, senhaErrada, bom], sites: ['site.teste'] });
      ok((await pelaRota()).includes('ola /x'), 'o reserva assume no mesmo pedido');
      ok((await pelaRota()).includes('ola /x'), 'e continua');
      eq(trocas, [`2 -> ${p2}`], 'uma troca só');
      eq(r.proxies.map(p => Boolean(p.motivo)), [true, true, false], 'os que falharam ficam marcados');
      const id = t => idDe(lerProxy(t));
      eq(r.proxyDe('www.site.teste').id, id(bom), 'as próximas páginas já saem pelo bom');
      r.definir({ proxies: [morto, senhaErrada, bom], sites: ['site.teste'], porSite: { 'site.teste': id(morto) } });
      eq(r.proxyDe('site.teste').id, id(bom), 'preferido que caiu não é insistido');
      r.definir({ proxies: [bom, morto], sites: ['site.teste', 'b.teste'], porSite: { 'b.teste': id(morto) } });
      r.proxies[1].ruimAte = 0;
      eq([r.proxyDe('site.teste').id, r.proxyDe('b.teste').id], [id(bom), id(morto)], 'cada site com o seu');
      eq(id('ana:123@px.com:8'), id('socks5://ana:outra@px.com:8'), 'senha nova não é outro proxy');
    } finally { r.parar(); site.close(); pxHttp.close(); pxSocks.close(); site.closeAllConnections(); }
  });
}

async function testesRastro() {
  grupo('Guia redirecionada');
  const { Rastro } = require('../lib/rastro');
  /** Cada passo: [url, motivo ou '' se foi a pessoa, segundos na página anterior, url pedida] */
  const seguir = (...passos) => {
    const r = new Rastro();
    let agora = 1000;
    for (const [url, motivo, seg = 5, pedida] of passos) {
      agora += seg * 1000;
      if (motivo) r.pediu(motivo, pedida || url);
      r.mudou(url, { agora, voltou: motivo === undefined });
    }
    return r.original;
  };
  const A = 'https://www.site.com/video/1', X = 'https://anuncio.net/a', Y = 'https://outro-anuncio.org/b';

  await teste('Guarda a original só quando foi o site que tirou a guia de lá', () => {
    eq(seguir([A, ''], [X, 'scriptInitiated']), A, 'anúncio por script');
    eq(seguir([A, ''], [X, 'metaTagRefresh']), A, 'anúncio por meta refresh');
    eq(seguir([A, ''], [X, 'scriptInitiated'], [Y, 'scriptInitiated', 0.2]), A, 'de anúncio em anúncio, vale a primeira');
    eq(seguir([A, ''], [X, 'anchorClick', 5, 'https://www.site.com/sai?x']), A, 'link do próprio site que acaba em outro');
    eq(seguir([A, ''], [X, 'anchorClick']), '', 'link comum para fora');
    eq(seguir([A, ''], [X, '']), '', 'digitou outro endereço');
    eq(seguir([A, ''], ['https://site.com/video/2', 'scriptInitiated']), '', 'mesmo site');
    eq(seguir(['https://encurta.dor/x', ''], [A, 'scriptInitiated', 0.3]), '', 'encurtador de link');
    eq(seguir([A, ''], [X, 'scriptInitiated'], [X, 'reload']), A, 'atualizar o anúncio não perde a original');
    eq(seguir([A, ''], [X, 'scriptInitiated'], ['https://anuncio.net/c', 'anchorClick']), '', 'seguiu navegando no site novo');
    eq(seguir([A, ''], [X, 'scriptInitiated'], ['https://site.com/', 'scriptInitiated']), '', 'já voltou ao site');
    eq(seguir([A, ''], [X, 'scriptInitiated'], [Y, '']), '', 'foi embora por conta própria');
  });

  await teste('Verificação que manda para uma página genérica não perde o endereço pedido', () => {
    /** [url final, motivo ou '' se foi a pessoa, segundos na anterior, url pedida antes dos redirecionamentos] */
    const ir = (...passos) => {
      const r = new Rastro();
      let agora = 1000;
      for (const [url, motivo, seg = 5, raiz = url] of passos) {
        agora += seg * 1000;
        if (motivo) r.pediu(motivo, raiz);
        r.mudou(url, { agora, raiz });
      }
      return r;
    };
    const V = 'https://www.site.com/video/8123/titulo', CAPA = 'https://www.site.com/', IDADE = 'https://www.site.com/age-verification';
    eq(ir([CAPA, '', 0, V]).original, V, 'o servidor mandou para a capa');
    eq(ir([IDADE, '', 0, V]).original, V, 'o servidor mandou para a verificação');
    eq(ir(['https://go.cam/verify?x=1', '', 0, V]).original, V, 'mandou para a empresa que confere');
    eq(ir(['https://br.site.com.br/', '', 0, V]).original, V, 'mandou para o domínio de outro país');
    eq(ir([CAPA, ''], [IDADE, 'anchorClick', 9, V]).original, V, 'clicou num vídeo e caiu na verificação');
    eq(ir([V, ''], [CAPA, 'scriptInitiated', 1]).original, V, 'a página abriu e um script a trocou pela capa');
    eq(ir(['https://site.com/entrar', '', 0, 'https://site.com/view_video.php?viewkey=ab12cd']).original, 'https://site.com/view_video.php?viewkey=ab12cd', 'o vídeo está na busca');

    // O endereço sobrevive a todo o processo e some ao chegar
    const processo = [[IDADE, '', 0, V], ['https://go.cam/verify', 'scriptInitiated'], ['https://go.cam/ok', 'formSubmissionPost'], [CAPA, 'scriptInitiated']];
    eq(ir(...processo).original, V, 'verificou e caiu na capa');
    eq(ir(...processo, [V, '']).original, '', 'voltou ao vídeo');
    eq(ir(...processo, ['https://www.site.com/video/9/outro', 'anchorClick']).original, '', 'preferiu outro vídeo');
    eq(ir(...processo, ['https://noticias.com/', '']).original, '', 'digitou outro site');

    // Redirecionamentos normais
    eq(ir(['https://www.site.com/video/8123/titulo', '', 0, 'http://site.com/video/8123']).original, '', 'http, www e título acrescentado');
    eq(ir(['https://pt.site.com/video/8123/titulo', '', 0, V]).original, '', 'versão em outro idioma');
    eq(ir([CAPA, '', 0, 'https://site.com/']).original, '', 'pediu a própria capa');
    eq(ir(['https://site.com/video/9', '', 0, 'https://encurta.dor/abc123']).original, '', 'encurtador');
    eq(ir(['https://accounts.google.com/', '', 0, 'https://mail.google.com/mail/u/0/inbox']).original, '', 'login do Google');

    // Página que só parece genérica depois de reconhecida
    const r = ir(['https://site.com/bem-vindo', '', 0, 'https://site.com/titulo-do-video-812']);
    eq(r.original, '', 'mesma profundidade: ainda não dá para saber');
    eq([r.confirmar('idade'), r.original], [true, 'https://site.com/titulo-do-video-812'], 'era verificação');
  });

  await teste('Página que muda de endereço sozinha volta ao último, e insistência do anúncio é coberta', () => {
    const r = new Rastro();
    r.mudou(A, { agora: 0 });
    r.dentro('https://www.site.com/video/9');
    r.pediu('scriptInitiated', X); r.mudou(X, { agora: 5000 });
    eq(r.voltar(), 'https://www.site.com/video/9');
    eq(r.original, '', 'ao voltar, o aviso some');
    r.mudou('https://www.site.com/video/9', { agora: 6000 });
    r.pediu('scriptInitiated', X); r.mudou(X, { agora: 6100 });
    eq(r.original, 'https://www.site.com/video/9', 'mandou embora de novo em 0,1 s: o botão reaparece');

    const js = new Rastro();
    js.mudou('https://site.com/video/8123', { agora: 0, raiz: 'https://site.com/video/8123' });
    js.dentro('https://site.com/', 900);
    eq(js.original, 'https://site.com/video/8123', 'site em JavaScript que troca o endereço logo ao abrir');
  });
}

async function testesPanico() {
  grupo('Atalho de pânico');
  const { Panico } = require('../lib/panico');
  const { spawn } = require('child_process');
  const semCasca = () => process.platform !== 'win32' || !require('../lib/casca').exe();
  // Uma janela que ninguém vê: transparente, fora da tela e fora da barra de tarefas
  const janela = () => {
    const j = spawn('powershell', ['-NoProfile', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms;
      Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);' -Name U -Namespace W;
      $f = New-Object Windows.Forms.Form; $f.Opacity = 0; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'; $f.Left = -9000; $f.Top = -9000;
      $h = $f.Handle; $t = New-Object Windows.Forms.Timer; $t.Interval = 100; $t.Add_Tick({ [Console]::Out.WriteLine([W.U]::IsWindowVisible($h) -and $f.Left -gt -15000); [Console]::Out.Flush() }); $t.Start();
      [Windows.Forms.Application]::Run($f)`], { windowsHide: true });
    j.vis = ''; j.visto = []; j.saiu = false;
    j.stdout.on('data', d => { j.visto.push(...String(d).trim().split(/\s+/)); j.vis = j.visto.at(-1); });
    j.on('exit', () => { j.saiu = true; });
    return j;
  };
  await teste('Troca a janela pela tela, desfaz, e desfaz sozinho se o programa cair', async () => {
    if (semCasca()) return 'skip';
    const [real, tela] = [janela(), janela()];
    const ver = async (r, t, oque) => { for (let i = 0; i < 150 && (real.vis !== r || tela.vis !== t); i++) await new Promise(x => setTimeout(x, 100)); eq([real.vis, tela.vis], [r, t], oque); };
    const mudou = [];
    const p = new Panico({ aoMudar: e => mudou.push(e), discreto: true });
    try {
      await ver('True', 'True', 'janelas abertas');
      p.iniciar(); p.navegador(real.pid); p.isca = tela.pid; p._mandar('isca ' + tela.pid);
      await ver('True', 'False', 'a tela espera escondida');
      p.esconder(); await ver('False', 'True', 'trocou');
      p.esconder(); await new Promise(x => setTimeout(x, 400)); await ver('False', 'True', 'repetir o toque não traz de volta');
      p.alternar(); await ver('True', 'False', 'a bandeja desfaz');
      p.esconder(); await ver('False', 'True', 'trocou de novo');
      p.filho.stdin.end();
      for (let i = 0; i < 80 && !(tela.saiu && real.vis === 'True'); i++) await new Promise(x => setTimeout(x, 100));
      eq([real.vis, tela.saiu], ['True', true], 'o programa caiu: a real volta e a tela fecha');
      eq(mudou, [true, false, true], 'avisos');
    } finally { p.parar(); real.kill(); tela.kill(); }
  });

  await teste('Telas de trabalho: cada uma servida no seu endereço, e só elas', async () => {
    const { servirTela } = require('../lib/panico');
    const { TELAS, normalizar } = require('../lib/config');
    const { srv, porta } = await servirTela();
    try {
      for (const t of TELAS) {
        const r = await fetch(`http://localhost:${porta}/${t}/`);
        eq([t, r.status, r.headers.get('cache-control')], [t, 200, 'no-cache'], 'tela ' + t);
        ok((await r.text()).includes('<title>'), 'sem título: ' + t);
      }
      eq((await fetch(`http://localhost:${porta}/settings/`)).status, 404, 'endereço que não é tela');
    } finally { srv.close(); }
    eq(normalizar('panicoTelas', ['email', 'x', 'email', 'planilha']), ['email', 'planilha'], 'lista de telas');
    eq(normalizar('panicoTelas', 'editor'), undefined, 'texto solto não é lista');
  });

  await teste('Disco lento: a aba que o Chrome demora a restaurar também fica em espera', async () => {
    const { Vigia } = require('../lib/vigia');
    const v = new Vigia({ aoPanico: () => {} });
    const recarregadas = [];
    v.viva = true;
    v.ws = { close() {}, send(texto) {
      const { id, method, sessionId } = JSON.parse(texto);
      const responde = result => setImmediate(() => v._chegou({ id, result }));
      if (method === 'Page.getNavigationHistory') responde({ currentIndex: 0, entries: [{ url: sessionId === 'loja' ? 'https://chromewebstore.google.com/x' : sessionId === 'nova' ? 'about:blank' : 'https://site.com/' + sessionId, title: sessionId }] });
      if (method === 'Runtime.evaluate') responde({ result: { value: sessionId === 'frente' ? 'visible' : 'hidden' } });
      if (method === 'Page.reload') { recarregadas.push(sessionId); setImmediate(() => v._chegou({ method: 'Fetch.requestPaused', params: { requestId: '1' }, sessionId })); }
    } };
    const surge = (sessionId, openerId) => v._chegou({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { type: 'page', openerId } } });
    setTimeout(() => { surge('frente'); surge('a'); surge('loja'); }, 900);
    setTimeout(() => surge('b'), 1100);
    eq(await v.guardarFundo(), 2, 'esperou o Chrome restaurar as abas');
    v.abrindoAte = Date.now() + 5000;
    surge('tarde'); surge('nova'); surge('clicada', 'a');
    await new Promise(r => setTimeout(r, 200));
    eq(v.sessoes.get('loja').guarda, null, 'a loja do Chrome não pode receber resposta que não seja dela: ele cai');
    eq(recarregadas.filter(s => s !== 'loja'), ['a', 'b', 'tarde'], 'a da frente e a aberta por um clique carregam normalmente');
    v.fechar();
  });

  await teste('Sair pela bandeja com tudo escondido: nada reaparece', async () => {
    if (semCasca()) return 'skip';
    const [real, tela] = [janela(), janela()];
    const ate = async (f, oque) => { for (let i = 0; i < 150 && !f(); i++) await new Promise(x => setTimeout(x, 100)); ok(f(), oque); };
    const p = new Panico({ aoMudar: () => {}, discreto: true });
    try {
      await ate(() => real.visto.length && tela.visto.length, 'janelas abertas');
      p.iniciar(); p.navegador(real.pid); p.isca = tela.pid; p._mandar('isca ' + tela.pid);
      p.esconder();
      await ate(() => real.visto.at(-1) === 'False', 'escondeu');
      const antes = real.visto.length;
      p.encerrar();
      await ate(() => tela.saiu, 'a tela de trabalho fecha');
      p.alternar(); p._mandar('mostrar');
      await new Promise(x => setTimeout(x, 600));
      p.parar();
      await ate(() => real.saiu, 'navegador que não fechou sozinho é encerrado');
      eq(real.visto.slice(antes).filter(v => v === 'True'), [], 'vezes em que reapareceu');
    } finally { p.parar(); real.kill(); tela.kill(); }
  });
}

async function testesNomes() {
  grupo('Nomes de arquivo');

  await teste('Sanitização preserva acentos e remove proibidos', () => {
    eq(nameLib.sanitize('Vídeo com Ação'), 'Vídeo com Ação');
    eq(nameLib.sanitize('a/b:c*d?'), 'a_b_c_d_');
    eq(nameLib.sanitize('termina com ponto.'), 'termina com ponto');
    eq(nameLib.sanitize('CON'), '_CON', 'nome reservado do Windows');
  });

  await teste('Downloads simultâneos não colidem no mesmo nome', () => {
    const e = { title: 'Colisao', source: 'teste', kind: 'HLS' };
    const dir = os.tmpdir();
    const a = nameLib.buildOutputPath(dir, e);
    const b = nameLib.buildOutputPath(dir, e);
    const c = nameLib.buildOutputPath(dir, e);
    eq(new Set([a, b, c]).size, 3, 'três nomes distintos');
    nameLib.release(a); nameLib.release(b); nameLib.release(c);
  });

  await teste('Tentar de novo reaproveita o .part do mesmo link, e só dele', () => {
    const entry = { kind: 'VIDEO', url: 'https://x.com/v.mp4?token=1', title: 'Retomar', source: 'x', container: 'mp4' };
    const montar = url => {
      const p = nameLib.buildOutputPath(TMP, entry, '[title]', c => fileDl.podeRetomar(c, url));
      nameLib.release(p);
      return path.basename(p);
    };
    const part = path.join(TMP, 'Retomar.mp4.part');
    fs.writeFileSync(part, 'metade');
    eq(montar(entry.url), 'Retomar (1).mp4', '.part sem metadados não é nosso para continuar');
    fs.writeFileSync(part + '.meta.json', JSON.stringify({ modo: 'continuo', totalSize: 99, urlKey: 'https://x.com/v.mp4' }));
    eq(montar('https://x.com/v.mp4?token=2'), 'Retomar.mp4', 'token novo, mesmo vídeo');
    eq(montar('https://x.com/outro.mp4'), 'Retomar (1).mp4', 'outro vídeo com o mesmo título');
    fs.unlinkSync(part); fs.unlinkSync(part + '.meta.json');
  });

  await teste('Imagens: extensão pelo conteúdo e nome legível', () => {
    const im = require('../lib/imagens');
    eq(im.extensaoDe(Buffer.from('GIF89a......')), 'gif');
    eq(im.extensaoDe(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
    eq(im.extensaoDe(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="x">')), 'svg');
    eq(im.extensaoDe(Buffer.from('<!doctype html><html>')), null, 'página de erro não é imagem');
    eq(im.nomeBase({ url: 'https://x.com/a/Foto%20de%20praia.jpg?w=2', alt: '' }), 'Foto de praia');
    eq(im.nomeBase({ url: 'https://x.com/3f2504e04f8911d39a0c0305e82c3301.jpg', alt: 'Gato no sofá' }), 'Gato no sofá', 'código no nome: vale a descrição');
  });

  await teste('Trocar a extensão não cai em cima de outro arquivo', () => {
    fs.writeFileSync(path.join(TMP, 'Meu.mkv'), 'precioso');
    eq(path.basename(nameLib.trocarExtensao(path.join(TMP, 'Meu.mp4'), '.mkv')), 'Meu (1).mkv');
    eq(path.basename(nameLib.trocarExtensao(path.join(TMP, 'Novo.mp4'), '.mkv')), 'Novo.mkv');
  });

  await teste('Extensão segue o tipo de mídia', () => {
    eq(nameLib.extensionFor({ kind: 'HLS' }), '.mp4');
    eq(nameLib.extensionFor({ kind: 'AUDIO', container: 'mp3' }), '.mp3');
    eq(nameLib.extensionFor({ kind: 'VIDEO', url: 'https://x/a.webm?t=1' }), '.webm');
    eq(nameLib.extensionFor({ kind: 'SUBTITLE', container: 'srt' }), '.srt');
  });
}

async function testesFila() {
  grupo('Fila de downloads');

  await teste('Respeita o limite de concorrência', async () => {
    const fila = new DownloadQueue(2);
    let ativos = 0, pico = 0;
    const tarefa = () => new Promise(r => {
      ativos += 1; pico = Math.max(pico, ativos);
      setTimeout(() => { ativos -= 1; r('ok'); }, 60);
    });
    await Promise.all([1, 2, 3, 4, 5].map(n => fila.add('t' + n, tarefa)));
    eq(pico, 2, 'nunca mais que 2 simultâneos');
  });

  await teste('Cancelamento aborta o signal', async () => {
    const fila = new DownloadQueue(1);
    let abortado = false;
    const p = fila.add('x', signal => new Promise((res, rej) => {
      signal.addEventListener('abort', () => { abortado = true; rej(new Error('Cancelado')); });
    }));
    setTimeout(() => fila.cancel('x'), 30);
    await p.catch(() => {});
    ok(abortado, 'o signal deveria ter abortado');
  });

  await teste('Cancela item que ainda está na fila de espera', async () => {
    const fila = new DownloadQueue(1);
    const lento = fila.add('a', () => new Promise(r => setTimeout(r, 120)));
    const esperando = fila.add('b', () => Promise.resolve('nunca'));
    eq(fila.pendingCount, 1);
    ok(fila.cancel('b'), 'deveria conseguir cancelar');
    await esperando.then(() => { throw new Error('não deveria resolver'); }, () => {});
    await lento;
  });
}

async function testesInjecao() {
  grupo('Scripts injetados');

  await teste('Todos os scripts têm sintaxe válida', () => {
    const vm = require('vm');
    const scripts = {
      interceptor: injector.interceptorScript({ mseCapture: true, mseMaxBytes: 1024 }),
      retroScan: injector.retroScanScript(),
      mseStatus: injector.MSE_STATUS_SCRIPT,
      mseSlice: injector.mseSliceScript(0, 0, 1024),
      blobSlice: injector.blobSliceScript('blob:https://x/1', 0, 1024),
      gravar: injector.gravarScript(1),
      coletarGravacao: injector.coletarGravacaoScript(1, true),
    };
    for (const [nome, src] of Object.entries(scripts)) {
      try { new vm.Script(src, { filename: nome }); }
      catch (e) { throw new Error(`${nome}: ${e.message}`); }
    }
    const ui = require('../lib/ui');
    const funcoes = {
      buildUI: ui.buildUI, renderList: ui.renderList, renderSettings: ui.renderSettings,
      patchProgress: ui.patchProgress, showToastFn: ui.showToastFn, renderOriginal: ui.renderOriginal, renderSessions: ui.renderSessions, renderImages: ui.renderImages,
      coletarImagens: require('../lib/imagens').coletar,
      lerTela: require('../lib/verificacao').lerTela, limpar: require('../lib/limpeza').limpar,
    };
    for (const [nome, fn] of Object.entries(funcoes)) {
      try { new vm.Script('(' + fn.toString() + ')'); }
      catch (e) { throw new Error(`ui.${nome}: ${e.message}`); }
    }
    return `${Object.keys(scripts).length + Object.keys(funcoes).length} scripts`;
  });

  await teste('Detector de URL de mídia dentro da página', () => {
    const vm = require('vm');
    const corpo = injector.retroScanScript().match(/function _isVid[\s\S]*?\n  \}/)[0];
    const isVid = vm.runInNewContext(`(function(){ ${corpo}; return _isVid; })()`, {});
    for (const [url, esperado] of [
      ['https://x/a.m3u8', true], ['https://x/a.mpd', true], ['https://x/a.mp4', true],
      ['https://x/a.mp3', true], ['https://googlevideo.com/videoplayback?x', true],
      ['https://x/app.js', false], ['blob:https://x/uuid', false], ['https://doubleclick.net/a.mp4', false],
    ]) {
      if (isVid(url) !== esperado) throw new Error(`${url}: esperado ${esperado}`);
    }
  });
}

async function testesDownloadArquivo() {
  grupo('Download de arquivo');
  if (!comMidia) { await teste('(precisa de ffmpeg)', () => 'skip'); return; }

  const origem = fs.readFileSync(path.join(TMP, 'grande.mp4'));
  const headers = httpLib.sanitizeHeaders({});
  const antes = { chunk: CONFIG.chunkSize, min: CONFIG.minChunkedSize, th: CONFIG.threads, delay: CONFIG.retryDelay };
  CONFIG.chunkSize = 1024 * 1024;
  CONFIG.minChunkedSize = 512 * 1024;
  CONFIG.threads = 4;
  CONFIG.retryDelay = 80;

  const cenarios = [
    ['servidor normal com Range', 8771, 'normal', 4],
    ['servidor derrubando conexões', 8772, 'conexao-cai', 4],
    ['servidor sem suporte a Range', 8773, 'sem-range', 1],
    ['sem Range e derrubando conexões', 8774, 'sem-range', 1],
  ];

  try {
    for (const [nome, porta, modo, threadsEsperadas] of cenarios) {
      await teste(nome, async () => {
        const srv = await servidor(porta, { modo });
        const saida = path.join(TMP, `out-${porta}.mp4`);
        for (const f of [saida, saida + '.part', saida + '.part.meta.json']) { try { fs.unlinkSync(f); } catch (e) {} }
        try {
          const r = await fileDl.downloadFile({
            url: `http://127.0.0.1:${porta}/grande.mp4`, headers, outputPath: saida,
          });
          eq(sha(fs.readFileSync(saida)), sha(origem), 'conteúdo íntegro');
          eq(r.threads, threadsEsperadas, 'estratégia escolhida');
          return `${(r.bytes / 1048576).toFixed(1)} MB, ${r.threads} conexão(ões)`;
        } finally {
          srv.close();
          nameLib.release(saida);
        }
      });
    }

    await teste('servidor que limita cada conexão: arquivo pequeno usa todas', async () => {
      const dados = require('crypto').randomBytes(2.4 * 1024 * 1024 | 0);
      let abertas = 0, pico = 0, derrubou = false;
      const srv = http.createServer((req, res) => {
        const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
        const ini = m ? +m[1] : 0, fim = m && m[2] ? Math.min(+m[2], dados.length - 1) : dados.length - 1;
        res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'content-length': fim - ini + 1, ...(m && { 'content-range': `bytes ${ini}-${fim}/${dados.length}` }) });
        if (fim - ini < 10) { res.end(dados.subarray(ini, fim + 1)); return; }        // a sondagem
        abertas += 1; pico = Math.max(pico, abertas);
        res.on('close', () => { abertas -= 1; });
        let pos = ini;
        const t = setInterval(() => {
          if (res.destroyed) { clearInterval(t); return; }
          if (!derrubou && ini > 0 && pos - ini > 200 * 1024) { derrubou = true; clearInterval(t); res.destroy(); return; }
          const ate = Math.min(pos + 50 * 1024, fim + 1);
          res.write(dados.subarray(pos, ate)); pos = ate;
          if (pos > fim) { clearInterval(t); res.end(); }
        }, 40);
      });
      await new Promise(r => srv.listen(8776, '127.0.0.1', r));
      const saida = path.join(TMP, 'limitado.mp4');
      const pedaco = CONFIG.chunkSize;
      CONFIG.chunkSize = 4 * 1024 * 1024;                   // o padrão: maior que o arquivo
      const vistos = [];
      try {
        const r = await fileDl.downloadFile({ url: 'http://127.0.0.1:8776/v.mp4', headers, outputPath: saida, onProgress: s => vistos.push(s.downloaded) });
        eq(sha(fs.readFileSync(saida)), sha(dados), 'conteúdo íntegro');
        eq([r.threads, pico], [4, 4], 'conexões ao mesmo tempo');
        ok(derrubou, 'uma conexão deveria ter caído');
        ok(vistos.length > 10 && vistos[0] < 200 * 1024, `a barra anda durante o pedaço (${vistos.length} avisos)`);
        eq(Math.max(...vistos), dados.length, 'o que se perdeu na queda não é contado duas vezes');
        return `${vistos.length} avisos de progresso`;
      } finally { CONFIG.chunkSize = pedaco; srv.close(); nameLib.release(saida); }
    });

    // Servidores que se comportam mal, cada um do seu jeito
    const inteiro = path.join(TMP, 'inteiro.mp4');
    ff(['-i', path.join(TMP, 'grande.mp4'), '-c', 'copy', '-movflags', '+faststart', inteiro]);
    const doInteiro = fs.readFileSync(inteiro);
    /** `regra(req, ini, fim)` diz quantos bytes mandar antes de cortar (Infinity = todos), ou um status de erro negativo. */
    const servidorRuim = async (porta, regra) => {
      const srv = http.createServer((req, res) => {
        const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
        const ini = m ? +m[1] : 0, fim = m && m[2] ? Math.min(+m[2], doInteiro.length - 1) : doInteiro.length - 1;
        const n = fim - ini < 10 && !(regra(req, ini, fim) < 0) ? Infinity : regra(req, ini, fim, res);
        if (n < 0) { res.writeHead(-n); res.end(); return; }
        res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': fim - ini + 1, ...(m && { 'content-range': `bytes ${ini}-${fim}/${doInteiro.length}` }) });
        if (n >= fim - ini + 1) { res.end(doInteiro.subarray(ini, fim + 1)); return; }
        res.flushHeaders();
        if (n > 0) res.write(doInteiro.subarray(ini, ini + n), () => setTimeout(() => res.destroy(), 30)); else setTimeout(() => res.destroy(), 5);
      });
      await new Promise(r => srv.listen(porta, '127.0.0.1', r));
      return srv;
    };
    const novo = nome => { const s = path.join(TMP, nome); for (const f of [s, s + '.part', s + '.part.meta.json']) fs.rmSync(f, { force: true }); return s; };

    await teste('servidor que corta sempre no mesmo ponto: salva o trecho num MP4 que abre', async () => {
      const muro = Math.floor(doInteiro.length * 0.42);
      const srv = await servidorRuim(8871, (req, ini) => Math.max(0, muro - ini));
      const saida = novo('muro.mp4');
      try {
        const e = await fileDl.downloadFile({ url: 'http://127.0.0.1:8871/v.mp4', headers, outputPath: saida }).then(() => null, x => x);
        ok(e && e.salvo, 'deveria ter salvo o trecho: ' + (e && e.message));
        ok(/parou de enviar o arquivo em \d\d:\d\d de \d\d:\d\d/.test(e.message) && e.message.includes('muro (parcial).mp4'), e.message);
        const total = ffmpeg.bestStreams(await ffmpeg.probeStreams(inteiro)).duration;
        ok(e.salvo.duracao > total * 0.3 && e.salvo.duracao < total * 0.55, `trecho de ${e.salvo.duracao}s em ${total}s`);
        ff(['-xerror', '-err_detect', 'explode', '-i', e.salvo.output, '-f', 'null', '-']);       // qualquer quadro ruim derruba
        ok(fs.existsSync(saida + '.part') && !fs.existsSync(saida), 'o .part fica, para continuar depois');
        return `${e.salvo.duracao.toFixed(1)}s de ${total.toFixed(1)}s`;
      } finally { srv.close(); srv.closeAllConnections(); }
    });

    await teste('link com teto assinado (response_limit): baixa até ali, sem insistir, e explica', async () => {
      const teto = Math.floor(doInteiro.length * 0.37);
      let pedidos = 0;
      const srv = await servidorRuim(8878, (req, ini) => { pedidos += 1; return Math.max(0, teto - ini); });
      const saida = novo('teto.mp4');
      try {
        const t0 = Date.now();
        const e = await fileDl.downloadFile({ url: `http://127.0.0.1:8878/v.mp4?response_limit=${teto}&temp_url_sig=x`, headers, outputPath: saida }).then(() => null, x => x);
        ok(e && e.salvo, 'deveria ter salvo o trecho: ' + (e && e.message));
        ok(/só libera este vídeo até \d\d:\d\d de \d\d:\d\d/.test(e.message) && /acesso completo no site/.test(e.message), e.message);
        ok(Date.now() - t0 < 8000 && pedidos < 20, `sem gastar tentativas: ${pedidos} pedidos em ${Date.now() - t0} ms`);
        ff(['-xerror', '-err_detect', 'explode', '-i', e.salvo.output, '-f', 'null', '-']);
      } finally { srv.close(); srv.closeAllConnections(); }
    });

    await teste('servidor que só aceita uma conexão: baixa inteiro de outro jeito', async () => {
      let abertas = 0;
      const srv = await servidorRuim(8872, (req, ini, fim, res) => {
        if (!res) return 0;
        abertas += 1; res.on('close', () => { abertas -= 1; });
        return abertas > 1 ? 0 : Infinity;
      });
      const saida = novo('uma.mp4');
      try {
        await fileDl.downloadFile({ url: 'http://127.0.0.1:8872/v.mp4', headers, outputPath: saida });
        eq(sha(fs.readFileSync(saida)), sha(doInteiro), 'conteúdo íntegro');
      } finally { srv.close(); srv.closeAllConnections(); }
    });

    await teste('servidor que só atende como ao player: pedido contínuo', async () => {
      const srv = await servidorRuim(8873, req => (/-\d+$/.test(req.headers.range || '') ? 0 : Infinity));
      const saida = novo('continuo.mp4');
      try {
        await fileDl.downloadFile({ url: 'http://127.0.0.1:8873/v.mp4', headers, outputPath: saida });
        eq(sha(fs.readFileSync(saida)), sha(doInteiro), 'conteúdo íntegro');
      } finally { srv.close(); srv.closeAllConnections(); }
    });

    await teste('link que vence no meio: pede outro e continua', async () => {
      let velhos = 0;
      const srv = await servidorRuim(8874, req => (req.url.includes('velho') && ++velhos > 3 ? -403 : Infinity));
      const saida = novo('vencido.mp4');
      let pedidos = 0;
      try {
        await fileDl.downloadFile({
          url: 'http://127.0.0.1:8874/v.mp4?token=velho', headers, outputPath: saida,
          renovar: async () => { pedidos += 1; return 'http://127.0.0.1:8874/v.mp4?token=novo'; },
        });
        eq(sha(fs.readFileSync(saida)), sha(doInteiro), 'conteúdo íntegro');
        eq(pedidos, 1, 'renovações');
      } finally { srv.close(); srv.closeAllConnections(); }
    });

    await teste('cancelar não cria trecho', async () => {
      const srv = await servidorRuim(8875, () => Infinity);
      const saida = novo('cancelado.mp4');
      const ac = new AbortController();
      try {
        const e = await fileDl.downloadFile({ url: 'http://127.0.0.1:8875/v.mp4', headers, outputPath: saida, signal: ac.signal, onProgress: () => ac.abort() }).then(() => null, x => x);
        ok(e && /cancelad/i.test(e.message), 'cancelado: ' + (e && e.message));
        ok(!fs.existsSync(path.join(TMP, 'cancelado (parcial).mp4')), 'nenhum trecho');
      } finally { srv.close(); srv.closeAllConnections(); }
    });

    await teste('retomada após interrupção', async () => {
      const srv = await servidor(8775, { modo: 'normal' });
      const saida = path.join(TMP, 'retomado.mp4');
      for (const f of [saida, saida + '.part', saida + '.part.meta.json']) { try { fs.unlinkSync(f); } catch (e) {} }
      try {
        const ac = new AbortController();
        await fileDl.downloadFile({
          url: 'http://127.0.0.1:8775/grande.mp4', headers, outputPath: saida, signal: ac.signal,
          // Passou disto, ao menos um pedaço fechou: só pedaço inteiro serve para retomar
          onProgress: s => { if (s.downloaded > CONFIG.threads * CONFIG.chunkSize) ac.abort(); },
        }).then(() => { throw new Error('deveria ter sido cancelado'); }, () => {});

        ok(fs.existsSync(saida + '.part'), '.part deveria existir');
        const meta = JSON.parse(fs.readFileSync(saida + '.part.meta.json', 'utf-8'));
        ok(meta.completed.length > 0, 'deveria ter pedaços salvos');

        const r = await fileDl.downloadFile({ url: 'http://127.0.0.1:8775/grande.mp4', headers, outputPath: saida });
        ok(r.resumed, 'deveria ter retomado');
        eq(sha(fs.readFileSync(saida)), sha(origem), 'conteúdo íntegro após retomada');
        ok(!fs.existsSync(saida + '.part'), '.part deveria ter sumido');
        return `retomou de ${meta.completed.length} pedaços`;
      } finally {
        srv.close();
        nameLib.release(saida);
      }
    });

    await teste('retomada em conexão única', async () => {
      const srv = await servidor(8777, { modo: 'normal' });
      const saida = path.join(TMP, 'continuo.mp4');
      const minimo = CONFIG.minChunkedSize;
      CONFIG.minChunkedSize = 1e12;                       // força conexão única
      const url = 'http://127.0.0.1:8777/grande.mp4';
      try {
        const ac = new AbortController();
        await fileDl.downloadFile({
          url, headers, outputPath: saida, signal: ac.signal,
          onProgress: s => { if (s.percent >= 30) ac.abort(); },
        }).then(() => { throw new Error('deveria ter sido cancelado'); }, () => {});
        const jaTinha = fs.statSync(saida + '.part').size;
        ok(jaTinha > 0 && fileDl.podeRetomar(saida, url), 'o .part deveria ser retomável');

        const r = await fileDl.downloadFile({ url, headers, outputPath: saida });
        ok(r.resumed, 'deveria ter retomado');
        eq(sha(fs.readFileSync(saida)), sha(origem), 'conteúdo íntegro após retomada');
        ok(!fs.existsSync(saida + '.part.meta.json'), 'metadados deveriam ter sumido');
        return `continuou de ${(jaTinha / 1048576).toFixed(1)} MB`;
      } finally { CONFIG.minChunkedSize = minimo; srv.close(); }
    });

    await teste('tamanho errado informado pela página não estraga o download', async () => {
      const srv = await servidor(8778, { modo: 'normal' });
      const saida = path.join(TMP, 'tamanho.mp4');
      try {
        await fileDl.downloadFile({ url: 'http://127.0.0.1:8778/grande.mp4', headers, outputPath: saida, knownSize: origem.length + 5000 });
        eq(sha(fs.readFileSync(saida)), sha(origem));
      } finally { srv.close(); }
    });

    await teste('legenda pequena baixa; página de erro no lugar dela, não', async () => {
      const corpo = 'WEBVTT\n\n00:00.000 --> 00:02.000\nOlá\n';
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': req.url === '/ok.vtt' ? 'text/vtt' : 'text/html', 'content-length': Buffer.byteLength(corpo) });
        res.end(corpo);
      });
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${srv.address().port}`;
      try {
        const saida = path.join(TMP, 'legenda.vtt');
        await fileDl.downloadFile({ url: base + '/ok.vtt', headers, outputPath: saida, pequenoOk: true });
        eq(fs.readFileSync(saida, 'utf-8'), corpo);
        const erro = await fileDl.downloadFile({ url: base + '/erro.vtt', headers, outputPath: saida + '2', pequenoOk: true }).then(() => null, e => e);
        ok(erro && /recusou/.test(erro.message), 'HTML no lugar da legenda deveria ser recusado');
      } finally { srv.close(); }
    });

    await teste('resposta pequena demais vira erro explicativo', async () => {
      const srv = await servidor(8776, { modo: 'normal' });
      try {
        let erro = null;
        await fileDl.downloadFile({
          url: 'http://127.0.0.1:8776/enc.key', headers, outputPath: path.join(TMP, 'nao-video.mp4'),
        }).catch(e => { erro = e; });
        ok(erro, 'deveria falhar');
        ok(/recusou|pequena|servidor/i.test(erro.message), `mensagem pouco clara: ${erro.message}`);
      } finally { srv.close(); }
    });
  } finally {
    CONFIG.chunkSize = antes.chunk;
    CONFIG.minChunkedSize = antes.min;
    CONFIG.threads = antes.th;
    CONFIG.retryDelay = antes.delay;
  }
}

/** Decodifica o vídeo inteiro: conta os quadros e diz se houve erro no caminho. */
function contarQuadros(arquivo) {
  const r = spawnSync(ffmpeg.resolveBinary('ffmpeg'), ['-v', 'error', '-stats', '-i', arquivo, '-map', '0:v', '-fps_mode', 'passthrough', '-f', 'null', '-'],
    { encoding: 'utf-8', windowsHide: true });
  const quadros = parseInt(((r.stderr.match(/frame=\s*\d+/g) || ['0']).pop().match(/\d+/) || [0])[0], 10);
  const resto = r.stderr.split(/[\r\n]+/).filter(l => l.trim() && !/^frame=/.test(l.trim()));
  if (resto.length) console.log(`    ${resto.slice(0, 3).join('\n    ')}`);
  return { quadros, limpo: !resto.length };
}

async function testesStream() {
  grupo('Download de stream (HLS / DASH)');
  if (!comMidia) { await teste('(precisa de ffmpeg)', () => 'skip'); return; }

  const headers = httpLib.sanitizeHeaders({});
  const antes = CONFIG.retryDelay;
  CONFIG.retryDelay = 80;

  try {
    // CDN que demora a responder cada pedaço, como acontece com limite por conexão
    const cdnLento = async (espera, trocar = t => t) => {
      if (!fs.existsSync(path.join(TMP, 'claro.m3u8'))) {
        ff(['-i', path.join(TMP, 'fonte.mp4'), '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
            '-hls_segment_filename', path.join(TMP, 'claro%02d.ts'), path.join(TMP, 'claro.m3u8')]);
      }
      const uso = { agora: 0, maximo: 0 };
      const srv = http.createServer((req, res) => {
        const arq = path.join(TMP, path.basename(req.url));
        if (req.url.endsWith('.m3u8')) { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); res.end(trocar(fs.readFileSync(arq, 'utf-8'))); return; }
        uso.agora += 1; uso.maximo = Math.max(uso.maximo, uso.agora);
        setTimeout(() => { uso.agora -= 1; res.writeHead(200, { 'content-type': 'video/mp2t' }); res.end(fs.readFileSync(arq)); }, espera(req.url));
      });
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      return { srv, uso, url: `http://127.0.0.1:${srv.address().port}/claro.m3u8` };
    };

    await teste('HLS gravado: baixa os pedaços em paralelo e sai inteiro', async () => {
      const { srv, uso, url } = await cdnLento(() => 250);
      const saida = path.join(TMP, 'hls-paralelo.mp4');
      try {
        const r = await streamDl.downloadStream({ source: url, headers, outputPath: saida, type: 'HLS' });
        ok(uso.maximo >= 3, `só ${uso.maximo} pedaço(s) por vez`);
        eq(contarQuadros(r.output), { quadros: 300, limpo: true });
        return `${uso.maximo} por vez`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('HLS com emenda de tempo continua com o ffmpeg', async () => {
      const { srv, url } = await cdnLento(() => 0, t => t.replace(/(#EXTINF[^\n]*\n)(claro03)/, '#EXT-X-DISCONTINUITY\n$1$2'));
      const saida = path.join(TMP, 'hls-emenda.mp4');
      try {
        const r = await streamDl.downloadStream({ source: url, headers, outputPath: saida, type: 'HLS' });
        ok(r.segments === undefined, 'não deveria colar os segmentos byte a byte');
        const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(r.output));
        ok(Math.abs(best.duration - 12) < 1, `duração ${best.duration}`);
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('Cancelar no meio do HLS salva o trecho que já veio', async () => {
      const { srv, url } = await cdnLento(u => (/claro0[3-9]/.test(u) ? 60000 : 50));
      const saida = path.join(TMP, 'hls-parcial.mp4');
      try {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 1500);
        const r = await streamDl.downloadStream({ source: url, headers, outputPath: saida, type: 'HLS', signal: ac.signal });
        ok(r.partial, 'deveria estar marcado como parcial');
        const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(r.output));
        ok(best.video && best.audio && Math.abs(best.duration - 6) < 0.7, `duração ${best.duration}, esperado ~6s`);
        return `${best.duration.toFixed(1)}s de 12s`;
      } finally { srv.closeAllConnections(); srv.close(); nameLib.release(saida); }
    });

    await teste('HLS cifrado (AES-128) sem travar no fim', async () => {
      const srv = await servidor(8781, { modo: 'normal' });
      const saida = path.join(TMP, 'hls-ffmpeg.mp4');
      try {
        const inicio = Date.now();
        const r = await streamDl.downloadStream({
          source: 'http://127.0.0.1:8781/index.m3u8', headers, outputPath: saida, type: 'HLS',
        });
        ok(Date.now() - inicio < 15000, `levou ${Date.now() - inicio} ms: o ffmpeg ficou esperando o fim da playlist`);
        const probe = await ffmpeg.probeStreams(r.output);
        const best = ffmpeg.bestStreams(probe);
        ok(best.video, 'deveria ter vídeo');
        ok(best.audio, 'deveria ter áudio');
        ok(Math.abs(best.duration - 12) < 1.5, `duração ${best.duration} fora do esperado (~12s)`);
        return `${best.duration.toFixed(1)}s, ${(r.bytes / 1048576).toFixed(1)} MB`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('HLS nativo: AES-128 + servidor instável', async () => {
      const srv = await servidor(8781, { modo: 'instavel-503' });
      const saida = path.join(TMP, 'hls-nativo.mp4');
      try {
        const r = await streamDl.nativeHlsDownload('http://127.0.0.1:8781/index.m3u8', headers, saida, {});
        eq(r.failures, 0, 'nenhum segmento perdido apesar dos 503');
        const probe = await ffmpeg.probeStreams(r.output);
        const best = ffmpeg.bestStreams(probe);
        ok(Math.abs(best.duration - 12) < 1.5, `duração ${best.duration}`);
        return `${r.segments} segmentos decriptados`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('HLS nativo com áudio separado e tudo por byterange', async () => {
      const srv = await servidor(8785, { modo: 'normal' });
      const saida = path.join(TMP, 'hls-separado.mp4');
      try {
        const r = await streamDl.nativeHlsDownload('http://127.0.0.1:8785/separado.m3u8', headers, saida, {});
        const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(r.output));
        ok(best.video && best.audio, 'sem a faixa de áudio o vídeo sai mudo');
        ok(Math.abs(best.duration - 12) < 1.5, `duração ${best.duration}`);
        return `${best.video.codec_name} + ${best.audio.codec_name}`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('DASH em vários períodos sai inteiro, não só o primeiro', async () => {
      const partes = [['pa', 6], ['pb', 4]];
      const cwd = process.cwd();
      for (const [nome, seg] of partes) {
        fs.mkdirSync(path.join(TMP, nome));
        process.chdir(path.join(TMP, nome));
        try {
          ff(['-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=25:duration=${seg}`, '-f', 'lavfi', '-i', `sine=duration=${seg}`,
              '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-pix_fmt', 'yuv420p', '-g', '50', '-c:a', 'aac',
              '-adaptation_sets', 'id=0,streams=v id=1,streams=a', '-f', 'dash', '-seg_duration', '2', '-use_template', '1', '-use_timeline', '1', 'm.mpd']);
        } finally { process.chdir(cwd); }
      }
      const periodo = ([nome, seg]) => fs.readFileSync(path.join(TMP, nome, 'm.mpd'), 'utf-8').match(/<Period[\s\S]*<\/Period>/)[0]
        .replace(/<Period[^>]*>/, `<Period duration="PT${seg}S"><BaseURL>${nome}/</BaseURL>`);
      fs.writeFileSync(path.join(TMP, 'periodos.mpd'),
        `<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT10S">${partes.map(periodo).join('')}</MPD>`);

      const srv = await servidor(8787, { modo: 'normal' });
      const saida = path.join(TMP, 'dash-periodos.mp4');
      try {
        const r = await streamDl.downloadStream({ source: 'http://127.0.0.1:8787/periodos.mpd', headers, outputPath: saida, type: 'DASH' });
        const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(r.output));
        ok(best.audio, 'saiu mudo');
        eq(contarQuadros(r.output), { quadros: 250, limpo: true }, 'os 10 s, sem defeito na emenda');
        return `${best.duration.toFixed(1)}s, 250 quadros`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('MediaSource: pulos, repetições e troca de qualidade', async () => {
      // Duas qualidades do mesmo vídeo de 8 s, em pedaços de 1 s, como num player adaptativo
      const fmp4 = require('../lib/fmp4');
      const abrir = tam => {
        const alvo = path.join(TMP, `abr-${tam}.mp4`);
        ff(['-f', 'lavfi', '-i', `testsrc2=size=${tam}:rate=25:duration=8`, '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-pix_fmt', 'yuv420p',
            '-g', '25', '-keyint_min', '25', '-sc_threshold', '0', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', alvo]);
        const buf = fs.readFileSync(alvo);
        const cx = [...fmp4.caixas(buf)].map(c => ({ tipo: c.tipo, dados: buf.subarray(buf.indexOf(c.tipo, c.corpo - 12, 'latin1') - 4, c.fim) }));
        const init = Buffer.concat(cx.filter(c => ['ftyp', 'moov'].includes(c.tipo)).map(c => c.dados));
        const pedacos = [];
        for (let i = 0; i < cx.length; i++) if (cx[i].tipo === 'moof') pedacos.push(Buffer.concat([cx[i].dados, cx[i + 1].dados]));
        eq(pedacos.length, 8, 'fixture com 8 pedaços');
        return { init, p: pedacos };
      };
      const b = abrir('320x180'), a = abrir('640x360');
      const dir = path.join(TMP, 'mse-partes');
      fs.mkdirSync(dir);

      const montar = async (nome, bufs, marcas = []) => {
        const bruto = path.join(TMP, nome + '.bin');
        fs.writeFileSync(bruto, Buffer.concat(bufs));
        const r = await fmp4.organizar(bruto, dir, nome, marcas);
        let entrada = r.partes[0];
        if (r.partes.length > 1) entrada = await streamDl.emendar(r.partes.map(x => ({ arquivos: [x], inicio: null })), dir, nome + '-e', { ts: r.h26x });
        const f = await streamDl.runFfmpegLadder([entrada], path.join(TMP, nome + '.mp4'), { headers: {}, tempoReal: true });
        return { partes: r.partes.length, ...contarQuadros(f.output) };
      };
      const certo = partes => ({ partes, quadros: 200, limpo: true });

      eq(await montar('normal', [b.init, ...b.p]), certo(1), 'gravação comum');
      eq(await montar('troca', [b.init, ...b.p.slice(0, 4), a.init, ...a.p.slice(4)]), certo(2), 'troca de qualidade');
      eq(await montar('melhorou', [b.init, ...b.p, a.init, ...a.p]), certo(1), 'rebaixado em qualidade melhor: só ela fica');
      eq(await montar('voltou', [b.init, ...b.p.slice(4), b.init, ...b.p]), certo(1), 'pulou para o meio e voltou ao começo');

      // Segunda metade com tempos a partir do zero, somados pelo player via timestampOffset
      const zero = Buffer.concat([b.init, ...b.p.slice(0, 4)]);
      const r = await montar('deslocado', [zero, ...b.p.slice(0, 4)], [{ pos: zero.length, desl: 4 }]);
      eq(r, certo(1), 'timestampOffset respeitado');

      // Com o áudio numa trilha à parte, a emenda do vídeo não pode dessincronizar
      const som = path.join(TMP, 'abr-som.mp4');
      ff(['-f', 'lavfi', '-i', 'sine=duration=8', '-c:a', 'aac', som]);
      const bruto = path.join(TMP, 'sincronia.bin');
      fs.writeFileSync(bruto, Buffer.concat([b.init, ...b.p.slice(0, 4), a.init, ...a.p.slice(4)]));
      const v = await fmp4.organizar(bruto, dir, 'sincronia');
      const emendado = await streamDl.emendar(v.partes.map(x => ({ arquivos: [x], inicio: null })), dir, 'sincronia-e', { ts: true });
      const f = await streamDl.runFfmpegLadder([emendado, som], path.join(TMP, 'sincronia.mp4'),
        { headers: {}, tempoReal: true, atrasos: [0, streamDl.FOLGA_EMENDA] });
      const inicio = {};
      for (const s of (await ffmpeg.probeStreams(f.output)).streams) inicio[s.codec_type] = parseFloat(s.start_time);
      ok(Math.abs(inicio.video - inicio.audio) < 0.12, `vídeo começa em ${inicio.video}s e áudio em ${inicio.audio}s`);
      return '5 situações, 200 quadros em todas, áudio em sincronia';
    });

    await teste('Playlist embutida na página (data:) baixa os segmentos', async () => {
      const srv = await servidor(8786, { modo: 'normal' });
      const saida = path.join(TMP, 'hls-data.mp4');
      try {
        const texto = fs.readFileSync(path.join(TMP, 'sep-v.m3u8'), 'utf-8');
        const r = await streamDl.downloadStream({
          source: 'data:application/vnd.apple.mpegurl;base64,' + Buffer.from(texto).toString('base64'),
          baseUrl: 'http://127.0.0.1:8786/pagina.html', headers, outputPath: saida, type: 'HLS',
        });
        const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(r.output));
        ok(best.video && Math.abs(best.duration - 12) < 1.5, 'vídeo incompleto');
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('DASH: escolhe a melhor qualidade e mescla o áudio', async () => {
      const srv = await servidor(8782, { modo: 'normal' });
      const saida = path.join(TMP, 'dash-alta.mp4');
      try {
        const r = await streamDl.downloadStream({
          source: 'http://127.0.0.1:8782/saida.mpd', headers, outputPath: saida, type: 'DASH', quality: 'highest',
        });
        const probe = await ffmpeg.probeStreams(r.output);
        const best = ffmpeg.bestStreams(probe);
        eq(best.video.height, 360, 'deveria pegar a representação de 360p (a maior)');
        ok(best.audio, 'áudio deveria ter sido mesclado');
        return `${best.video.width}x${best.video.height} + ${best.audio.codec_name}`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('DASH: respeita a escolha da pior qualidade', async () => {
      const srv = await servidor(8783, { modo: 'normal' });
      const saida = path.join(TMP, 'dash-baixa.mp4');
      try {
        const r = await streamDl.downloadStream({
          source: 'http://127.0.0.1:8783/saida.mpd', headers, outputPath: saida, type: 'DASH', quality: 'lowest',
        });
        const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(r.output));
        eq(best.video.height, 180, 'deveria pegar a representação de 180p');
        return `${best.video.width}x${best.video.height}`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('Cancelar pelo ffmpeg deixa um arquivo parcial reproduzível', async () => {
      // Com emenda de tempo (vai pelo ffmpeg) e lento, para o cancelamento cair no meio
      const { srv, url } = await cdnLento(() => 400, t => t.replace(/(#EXTINF[^\n]*\n)(claro05)/, '#EXT-X-DISCONTINUITY\n$1$2'));
      const saida = path.join(TMP, 'cancelado.mp4');
      try { fs.unlinkSync(saida); } catch (e) {}
      try {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 1500);
        const r = await streamDl.downloadStream({
          source: url, headers, outputPath: saida, type: 'HLS', signal: ac.signal,
        }).catch(e => ({ erro: e }));

        if (r.erro) {
          // Aceitável: cancelou antes de produzir algo aproveitável
          ok(!fs.existsSync(saida), 'não deveria deixar arquivo quebrado');
          return 'cancelado antes de gerar arquivo';
        }
        ok(r.partial, 'deveria estar marcado como parcial');
        const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(r.output));
        ok(best && best.duration > 0, 'o arquivo parcial deveria ser reproduzível');
        return `${best.duration.toFixed(1)}s aproveitados`;
      } finally { srv.close(); nameLib.release(saida); }
    });

    await teste('URIs relativas de manifest em data: são resolvidas', () => {
      const texto = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="k.bin"', '#EXTINF:4,', 'seg0.ts', '/abs/seg1.ts', '//cdn.x/seg2.ts', 'https://y/seg3.ts'].join('\n');
      const saida = streamDl.rewriteRelativeUris(texto, 'https://site.com/pasta/player.html');
      ok(saida.includes('https://site.com/pasta/seg0.ts'), 'relativa');
      ok(saida.includes('https://site.com/abs/seg1.ts'), 'absoluta na raiz');
      ok(saida.includes('https://cdn.x/seg2.ts'), 'protocol-relative');
      ok(saida.includes('https://y/seg3.ts'), 'já absoluta preservada');
      ok(saida.includes('URI="https://site.com/pasta/k.bin"'), 'URI de chave AES');
    });
  } finally {
    CONFIG.retryDelay = antes;
  }
}

async function testesPainel() {
  grupo('Painel injetado');

  const ui = require('../lib/ui');

  await teste('Sem emoji: ícones são SVG', () => {
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;
    ok(!emoji.test(ui.STYLE), 'CSS não pode ter emoji');
    ok(!emoji.test(ui.buildUI.toString()), 'markup não pode ter emoji');
    ok(!emoji.test(ui.renderList.toString()), 'lista não pode ter emoji');
    ok(Object.keys(ui.ICONS).length >= 14, 'conjunto de ícones incompleto');
    for (const [nome, partes] of Object.entries(ui.ICONS)) {
      ok(Array.isArray(partes) && partes.length, `ícone ${nome} está vazio`);
    }
    return `${Object.keys(ui.ICONS).length} ícones`;
  });

  await teste('Nada de innerHTML — sobrevive a Trusted Types', () => {
    // Sites com `require-trusted-types-for 'script'` na CSP recusam qualquer
    // atribuição a innerHTML. Com ela, o painel inteiro deixava de existir.
    const injetado = [ui.buildUI, ui.renderList, ui.renderSettings, ui.renderSessions, ui.renderImages,
      ui.patchProgress, ui.showToastFn].map(f => f.toString());
    // Tira os comentários linha a linha: a menção a innerHTML na explicação
    // não pode fazer o teste falhar
    const semComentarios = injetado
      .flatMap(f => f.split(/\r?\n/))
      .map(l => l.replace(/\/\/.*$/, ''))
      .join(' ')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(semComentarios),
      'markup por string não sobrevive a Trusted Types');
    ok(semComentarios.includes('createElementNS'), 'os ícones precisam ser montados por DOM');

    // Os ícones são dados, não HTML
    for (const [nome, partes] of Object.entries(ui.ICONS)) {
      ok(Array.isArray(partes), `ícone ${nome} deveria ser uma lista de elementos`);
      for (const [tag, attrs] of partes) {
        ok(typeof tag === 'string' && /^(path|circle|rect|line|polyline|polygon|ellipse)$/.test(tag),
          `tag inesperada no ícone ${nome}: ${tag}`);
        ok(attrs && typeof attrs === 'object', `atributos inválidos no ícone ${nome}`);
      }
    }
    return `${Object.keys(ui.ICONS).length} ícones como dados`;
  });

  await teste('Isolamento: Shadow DOM e corte de herança', () => {
    ok(/attachShadow\(\{ mode: 'closed' \}\)/.test(ui.buildUI.toString()), 'precisa de Shadow DOM fechado: aberto, o site lê as sessões');
    ok(ui.STYLE.includes(':host { all: initial'), 'precisa de all:initial no host');
    ok(ui.STYLE.includes(':where(#fab-wrap, #toasts'), 'precisa cortar a herança vinda do site');
    ok(ui.STYLE.includes('font-family'), 'precisa redeclarar a fonte');
  });

  await teste('Acessibilidade: foco, ARIA e movimento reduzido', () => {
    ok(ui.STYLE.includes('focus-visible'), 'sem anel de foco');
    ok(ui.STYLE.includes('prefers-reduced-motion'), 'sem prefers-reduced-motion');
    const markup = ui.buildUI.toString();
    ok(markup.includes('aria-label'), 'botões só-ícone sem rótulo');
    ok(markup.includes('aria-live'), 'toasts sem aria-live');
    ok(markup.includes("e.key === 'Escape'"), 'sem rota de saída pelo teclado');
    ok(ui.renderList.toString().includes('progressbar'), 'progresso sem role');
  });

  await teste('Sessões usam mestre-detalhe com prévia das abas', () => {
    const fonte = ui.renderSessions.toString();
    ok(fonte.includes("getElementById('sess-lista')"), 'falta a coluna da lista');
    ok(fonte.includes("getElementById('sess-detalhe')"), 'falta a coluna da prévia');
    ok(fonte.includes("aria-selected"), 'o item selecionado precisa ser anunciado');
    ok(fonte.includes("'open-tab'"), 'clicar numa aba deve abrir só ela');
    ok(fonte.includes('escolhidas'), 'falta a seleção por aba');
    ok(fonte.includes('urls'), 'restaurar precisa poder levar um subconjunto');

    ok(ui.STYLE.includes('grid-template-areas: "barra barra" "lista detalhe"'), 'falta o grid de duas colunas');
    ok(ui.STYLE.includes(':host([data-view="sessions"]) #panel { width: 780px; }'), 'o painel precisa alargar nesta tela');
    ok(/@media \(max-width: 860px\)/.test(ui.STYLE), 'falta o fallback para tela estreita');
    ok(ui.STYLE.includes('[data-sess-sel="1"]) #sess-lista { display: none; }'), 'o drill-in estreito precisa esconder a lista');
    return 'duas colunas + drill-in';
  });

  await teste('Ações da sessão cobrem o que a extensão oferece', () => {
    const fonte = ui.renderSessions.toString();
    for (const [acao, oque] of [
      ["'nova-janela'", 'abrir em janela separada'],
      ["'substituir'", 'substituir as abas abertas'],
      ["'update-session'", 'atualizar a sessão com as abas atuais'],
      ["'remove-tab'", 'tirar uma aba da sessão'],
      ['clipboard', 'copiar os links'],
      ['marcarTudo', 'marcar/desmarcar todas'],
    ]) {
      ok(fonte.includes(acao), `falta: ${oque}`);
    }
    // As duas destrutivas precisam de confirmação em dois tempos
    const confirmacoes = (fonte.match(/dataset\.confirmar/g) || []).length;
    ok(confirmacoes >= 6, `poucas confirmações em dois cliques (${confirmacoes})`);
    ok(fonte.includes("e.stopPropagation()"), 'tirar a aba não pode disparar o clique da linha');
    return '6 ações';
  });

  await teste('Prévia das abas não busca favicon externo', () => {
    const fonte = ui.renderSessions.toString();
    ok(!/favIconUrl|<img|new Image\(|google\.com\/s2\/favicons/.test(fonte),
      'buscar favicon dispararia dezenas de requisições externas a partir da página do usuário');
    ok(fonte.includes('corDoHost'), 'a marca por domínio substitui o favicon');
  });

  await teste('Contraste do tema atende WCAG AA', () => {
    const lum = hex => {
      const [r, g, b] = [1, 3, 5]
        .map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map(c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const razao = (a, b) => {
      const la = lum(a), lb = lum(b);
      const [hi, lo] = la > lb ? [la, lb] : [lb, la];
      return (hi + 0.05) / (lo + 0.05);
    };
    const tok = nome => {
      const m = ui.STYLE.match(new RegExp('--' + nome + ':\\s*(#[0-9a-fA-F]{6})'));
      if (!m) throw new Error(`token --${nome} não encontrado`);
      return m[1];
    };
    const bg = tok('bg'), surface = tok('surface');
    const pares = [
      ['texto principal', tok('fg'), bg],
      ['texto secundário', tok('fg-muted'), bg],
      ['texto secundário sobre card', tok('fg-muted'), surface],
      ['branco no botão', '#ffffff', tok('accent')],
      ['branco no botão (hover)', '#ffffff', tok('accent-hover')],
      ['branco no perigo', '#ffffff', tok('danger')],
    ];
    for (const [nome, fg, fundo] of pares) {
      const r = razao(fg, fundo);
      ok(r >= 4.5, `${nome}: ${r.toFixed(2)}:1 (mínimo 4.5:1)`);
    }
    return `${pares.length} pares verificados`;
  });
}

async function testesTemplate() {
  grupo('Modelo de nome de arquivo');

  await teste('Substitui os campos disponíveis', () => {
    const e = { title: 'Meu Vídeo', source: 'exemplo', quality: '1080P', kind: 'HLS' };
    eq(nameLib.applyTemplate('[title] - [site] - [quality]', e), 'Meu Vídeo - exemplo - 1080P');
    eq(nameLib.applyTemplate('[type]_[quality]_[title]', e), 'HLS_1080P_Meu Vídeo');
    ok(/^\d{4}-\d{2}-\d{2} /.test(nameLib.applyTemplate('[date] [title]', e)), 'data no formato ISO');
  });

  await teste('Campo vazio não deixa separador órfão', () => {
    const e = { title: 'Só Título', source: '', quality: '', kind: 'VIDEO' };
    eq(nameLib.applyTemplate('[title] - [site] - [quality]', e), 'Só Título');
    eq(nameLib.applyTemplate('[site] - [title]', e), 'Só Título');
  });

  await teste('Campo desconhecido fica literal', () => {
    const e = { title: 'X', source: 's', quality: '', kind: 'VIDEO' };
    ok(nameLib.applyTemplate('[naoexiste] [title]', e).includes('[naoexiste]'), 'não pode sumir em silêncio');
  });

  await teste('Resultado passa pela sanitização', () => {
    const e = { title: 'a/b:c*d', source: '', quality: '', kind: 'VIDEO' };
    const r = nameLib.applyTemplate('[title]', e);
    ok(!/[/:*]/.test(r), `sobrou caractere proibido: ${r}`);
  });
}

async function testesConfig() {
  grupo('Configurações');

  const cfgPath = SETTINGS_FILE;
  const tinha = fs.existsSync(cfgPath);
  const backup = tinha ? fs.readFileSync(cfgPath, 'utf-8') : null;
  const recarrega = () => {
    delete require.cache[require.resolve('../lib/config')];
    const c = require('../lib/config');
    c.load();
    return c;
  };

  try {
    await teste('Grava só o que difere do padrão', () => {
      try { fs.unlinkSync(cfgPath); } catch (e) {}
      const c = recarrega();
      c.save({ threads: 9 });
      const arq = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      eq(arq.threads, 9);
      ok(!('debugPort' in arq), 'valor igual ao padrão não deve ir para o arquivo');
    });

    await teste('Override de ambiente NÃO vira permanente', () => {
      process.env.ASTALA_DEBUG_PORT = '9911';
      process.env.ASTALA_OUTPUT_DIR = os.tmpdir();
      try {
        const c = recarrega();
        eq(c.CONFIG.debugPort, 9911, 'env deve valer em memória');
        c.save({ quality: 'lowest' });
        const arq = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
        eq(arq.quality, 'lowest', 'a mudança do painel deve ser gravada');
        ok(!('debugPort' in arq), 'debugPort do ambiente não pode ser gravado');
        ok(!('outputDir' in arq), 'outputDir do ambiente não pode ser gravado');
        eq(arq.threads, 9, 'o que o usuário já tinha deve sobreviver');
      } finally {
        delete process.env.ASTALA_DEBUG_PORT;
        delete process.env.ASTALA_OUTPUT_DIR;
      }
    });

    await teste('Valor inválido é ignorado com aviso, não quebra o download', () => {
      const antes = fs.readFileSync(cfgPath, 'utf-8');
      fs.writeFileSync(cfgPath, '\uFEFF' + JSON.stringify({ threads: 0, chunkSize: 'grande', quality: 'ask', mseCapture: 'nao' }));
      const c = recarrega();
      eq(c.CONFIG.threads, 1, 'fora da faixa vai para o limite');
      eq(c.CONFIG.chunkSize, c.DEFAULTS.chunkSize, 'texto num número volta ao padrão');
      eq(c.CONFIG.quality, 'highest');
      eq(c.CONFIG.mseCapture, false);
      eq(c.avisos.length, 2, 'cada valor recusado gera um aviso');
      fs.writeFileSync(cfgPath, antes);
    });

    await teste('settings.json ilegível é guardado antes de ser regravado', () => {
      const antes = fs.readFileSync(cfgPath, 'utf-8');
      fs.writeFileSync(cfgPath, '{ "threads": 7, }');
      const c = recarrega();
      eq(c.CONFIG.threads, c.DEFAULTS.threads);
      ok(/ilegível/.test(c.avisos[0] || ''), 'o usuário precisa ser avisado');
      ok(fs.readFileSync(cfgPath + '.corrompido', 'utf-8').includes('"threads": 7'), 'falta a cópia do original');
      fs.writeFileSync(cfgPath, antes);
    });

    await teste('Voltar ao padrão remove o arquivo', () => {
      const c = recarrega();
      c.save({ threads: c.DEFAULTS.threads, quality: c.DEFAULTS.quality });
      ok(!fs.existsSync(cfgPath), 'arquivo sem conteúdo útil deve ser apagado');
    });
  } finally {
    try { fs.unlinkSync(cfgPath); } catch (e) {}
    if (tinha) fs.writeFileSync(cfgPath, backup, 'utf-8');
    delete require.cache[require.resolve('../lib/config')];
    require('../lib/config').load();
  }
}

async function testesPasta() {
  grupo('Pasta de destino');

  const folderLib = require('../lib/folder');
  const alvo = path.join(os.tmpdir(), 'astala-pasta-' + process.pid);

  await teste('Cria e valida uma pasta nova', () => {
    const r = folderLib.validateFolder(alvo);
    ok(r.ok, r.erro);
    ok(fs.existsSync(alvo), 'a pasta deveria ter sido criada');
  });

  await teste('Rejeita caminho vazio ou nulo', () => {
    ok(!folderLib.validateFolder('').ok, 'vazio deveria falhar');
    ok(!folderLib.validateFolder(null).ok, 'null deveria falhar');
  });

  await teste('Rejeita caminho impossível com erro explicativo', () => {
    const r = folderLib.validateFolder(process.platform === 'win32' ? 'Z:/nao/existe/mesmo' : '/proc/x/y/z');
    ok(!r.ok, 'deveria falhar');
    ok(typeof r.erro === 'string' && r.erro.length > 5, 'erro precisa explicar o motivo');
  });

  try { fs.rmSync(alvo, { recursive: true, force: true }); } catch (e) {}
}

async function testesSessoes() {
  grupo('Sessões de abas');

  const sessionsLib = require('../lib/sessions');
  const arquivo = sessionsLib.FILE;
  const tinha = fs.existsSync(arquivo);
  const backup = tinha ? fs.readFileSync(arquivo, 'utf-8') : null;
  const restos = path.join(os.tmpdir(), 'astala-sess-' + process.pid);

  const escrever = (nome, obj) => {
    fs.mkdirSync(restos, { recursive: true });
    const alvo = path.join(restos, nome);
    fs.writeFileSync(alvo, typeof obj === 'string' ? obj : JSON.stringify(obj));
    return alvo;
  };
  const limpar = () => { try { fs.unlinkSync(arquivo); } catch (e) {} };

  try {
    limpar();

    await teste('Salva, renomeia e remove', () => {
      const r = sessionsLib.save([{ tabs: [
        { url: 'https://a.com/1', title: 'A', mediaCount: 2 },
        { url: 'https://a.com/2', title: 'B' },
        { url: 'chrome://newtab', title: 'interna' },
      ] }]);
      ok(r.ok, r.erro);
      eq(r.sessao.tabCount, 2, 'aba chrome:// não deve ser salva');
      eq(r.sessao.mediaCount, 2, 'contagem de mídias preservada');

      const ren = sessionsLib.rename(r.sessao.id, '  Nome   Novo  ');
      eq(ren.sessao.name, 'Nome Novo', 'espaços normalizados');
      ok(!sessionsLib.rename(r.sessao.id, '   ').ok, 'nome vazio deve ser recusado');

      ok(sessionsLib.remove(r.sessao.id).ok);
      eq(sessionsLib.list().length, 0);
    });

    // Estrutura real do backup do Session Buddy 4, conferida num arquivo de
    // verdade: a sessão é `collections[]`, a janela é `folders[]` e a aba é
    // `links[]` — não `windows`/`tabs` como o nome sugere.
    const backupSB4 = {
      format: 'nxs.json.v2',
      backupId: 'xyz',
      created: '2026-08-25T18:45:36.402Z',
      source: { type: 'client', version: '4.1.2' },
      collections: [
        {
          id: 'c1', title: 'Trabalho', created: 1740000000000, updated: 1740000900000,
          pinned: false, touched: 1740000900000, sourceType: 'saved',
          folders: [
            { id: 1, state: 'normal', top: 0, left: 0, width: 1920, height: 1080,
              links: [
                { id: 11, url: 'https://a.com/1', title: 'A1', favIconUrl: 'https://a.com/f.ico' },
                { id: 12, url: 'https://a.com/2', title: 'A2' },
              ] },
            { id: 2, links: [{ id: 21, url: 'https://b.com/1', title: 'B1' }] },
          ],
        },
        {
          id: 'c2', title: 'Vídeos', created: 1740100000000,
          folders: [{ id: 3, links: [{ id: 31, url: 'https://v.com/x', title: 'X' }] }],
        },
      ],
      history: [
        { id: 'h1', type: 'snapshot-scheduled', created: 1740200000000,
          windows: [{ id: 9, tabs: [{ url: 'https://hist.com/1', title: 'H1' }] }] },
        { id: 'h2', type: 'browser-closed', created: 1740300000000,
          windows: [{ id: 10, tabs: [{ url: 'https://hist.com/2', title: 'H2' }] }] },
      ],
    };

    await teste('Lê a estrutura real do Session Buddy 4 (folders/links)', () => {
      const arq = escrever('sb4.json', backupSB4);
      const r = sessionsLib.parseBackup(fs.readFileSync(arq, 'utf-8'));

      eq(r.sessoes.length, 2, 'uma sessão por collection, não por folder');
      eq(r.sessoes[0].name, 'Trabalho', 'nome vem de `title`');
      eq(r.sessoes[0].windows.length, 2, 'cada folder vira uma janela');
      eq(r.sessoes[0].windows.flatMap(w => w.tabs).length, 3, 'links viram abas');
      eq(r.sessoes[0].windows[0].tabs[0].title, 'A1');
      eq(r.sessoes[0].createdAt, 1740000900000, 'usa a data de atualização');
      return '2 sessões, 4 abas';
    });

    await teste('Instantâneos automáticos ficam de fora por padrão', () => {
      const arq = escrever('sb4b.json', backupSB4);
      const texto = fs.readFileSync(arq, 'utf-8');

      const sem = sessionsLib.parseBackup(texto);
      eq(sem.sessoes.length, 2, 'só as collections');
      eq(sem.historicoDisponivel, 2, 'mas avisa quantos existem');
      ok(!sem.sessoes.some(x => JSON.stringify(x).includes('hist.com')), 'nada do history vazou');

      const com = sessionsLib.parseBackup(texto, { incluirHistorico: true });
      eq(com.sessoes.length, 4, 'com a opção ligada, entram também');
      ok(com.sessoes.some(x => /Ao fechar o navegador/.test(x.name)), 'snapshot de fechamento é rotulado');
    });

    await teste('Contagem de histórico ignorado chega ao resultado', () => {
      limpar();
      const arq = escrever('sb4c.json', backupSB4);
      const r = sessionsLib.importFiles([arq]);
      eq(r.importadas, 2);
      eq(r.historicoIgnorado, 2, 'o painel precisa saber para avisar');
    });

    await teste('Lê backup do Session Buddy 3 (sessions)', () => {
      const arq = escrever('sb3.json', {
        sessions: [{ name: 'Antiga', windows: [{ tabs: [{ url: 'https://x.com/1' }] }] }],
      });
      const r = sessionsLib.parseBackup(fs.readFileSync(arq, 'utf-8'));
      eq(r.sessoes.length, 1);
      eq(r.sessoes[0].name, 'Antiga');
    });

    await teste('Lê export em HTML (e favoritos do Chrome)', () => {
      const arq = escrever('export.html', '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n' +
        '<DL><p>\n' +
        '  <DT><H3>Pesquisa</H3>\n' +
        '  <DL><p>\n' +
        '    <DT><A HREF="https://h1.com/a" ADD_DATE="1740000000">Primeiro &amp; Melhor</A>\n' +
        '    <DT><A HREF="https://h1.com/b">Segundo</A>\n' +
        '  </DL><p>\n' +
        '  <DT><H3>Outro grupo</H3>\n' +
        '  <DL><p>\n' +
        '    <DT><A HREF="https://h2.com/c">Terceiro</A>\n' +
        '</DL><p>');
      const r = sessionsLib.parseBackup(fs.readFileSync(arq, 'utf-8'));
      eq(r.sessoes.length, 2, 'cada cabeçalho vira um grupo');
      eq(r.sessoes[0].name, 'Pesquisa');
      eq(r.sessoes[0].windows[0].tabs.length, 2);
      eq(r.sessoes[0].windows[0].tabs[0].title, 'Primeiro & Melhor', 'entidades HTML decodificadas');
    });

    await teste('Lê export em texto puro com grupos', () => {
      const arq = escrever('export.txt',
        'Minha coleção\n' +
        'Título A\thttps://t1.com/a\n' +
        'Título B\thttps://t1.com/b\n' +
        '\n' +
        'Outra coleção\n' +
        'https://t2.com/c\n');
      const r = sessionsLib.parseBackup(fs.readFileSync(arq, 'utf-8'));
      eq(r.sessoes.length, 2, 'linha em branco separa os grupos');
      eq(r.sessoes[0].name, 'Minha coleção');
      eq(r.sessoes[0].windows[0].tabs.length, 2);
      eq(r.sessoes[0].windows[0].tabs[0].title, 'Título A');
      eq(r.sessoes[1].windows[0].tabs[0].url, 'https://t2.com/c');
    });

    await teste('Lê export em Markdown', () => {
      const arq = escrever('export.md',
        '# Lista de vídeos\n\n' +
        '- [Vídeo 1](https://m.com/1)\n' +
        '- [Vídeo 2](https://m.com/2)\n');
      const r = sessionsLib.parseBackup(fs.readFileSync(arq, 'utf-8'));
      eq(r.sessoes.length, 1);
      eq(r.sessoes[0].windows[0].tabs.length, 2);
      ok(/Lista de vídeos/.test(r.sessoes[0].name), `nome inesperado: ${r.sessoes[0].name}`);
    });

    await teste('Lê export em CSV', () => {
      const arq = escrever('export.csv',
        'title,url,folder\n' +
        '"Um, com vírgula",https://c.com/1,pasta\n' +
        'Dois,https://c.com/2,pasta\n');
      const r = sessionsLib.parseBackup(fs.readFileSync(arq, 'utf-8'));
      eq(r.sessoes.length, 1);
      eq(r.sessoes[0].windows[0].tabs.length, 2);
      eq(r.sessoes[0].windows[0].tabs[1].url, 'https://c.com/2');
    });

    await teste('Lê formato desconhecido pela estrutura', () => {
      const arq = escrever('estranho.json', {
        qualquer: { coisa: [{ label: 'Salvo', items: [{ href: 'https://z.com/1', text: 'Z' }] }] },
      });
      const r = sessionsLib.parseBackup(fs.readFileSync(arq, 'utf-8'));
      eq(r.sessoes.length, 1, 'deve achar a sessão sem conhecer o formato');
      eq(r.sessoes[0].windows[0].tabs[0].url, 'https://z.com/1');
    });

    await teste('Importação é aditiva e ignora duplicadas', () => {
      limpar();
      const a = escrever('a.json', { sessions: [
        { name: 'S1', windows: [{ tabs: [{ url: 'https://a.com/1' }, { url: 'https://a.com/2' }] }] },
        { name: 'S2', windows: [{ tabs: [{ url: 'https://b.com/1' }] }] },
      ] });
      const b = escrever('b.json', { sessions: [
        { name: 'S3', windows: [{ tabs: [{ url: 'https://c.com/1' }] }] },
      ] });

      const r1 = sessionsLib.importFiles([a]);
      eq(r1.importadas, 2, 'primeira importação');
      eq(r1.duplicadas, 0);

      const r2 = sessionsLib.importFiles([a]);
      eq(r2.importadas, 0, 'o mesmo arquivo não entra de novo');
      eq(r2.duplicadas, 2);

      const r3 = sessionsLib.importFiles([b]);
      eq(r3.importadas, 1, 'backup novo soma ao que já existe');
      eq(sessionsLib.list().length, 3, 'biblioteca consolidada');
      return '3 sessões de 2 backups';
    });

    await teste('Duplicata independe de ordem e de fragmento', () => {
      const antes = sessionsLib.list().length;
      const c = escrever('c.json', { sessions: [{
        name: 'Mesmas abas, outra ordem',
        windows: [{ tabs: [{ url: 'https://a.com/2#topo' }, { url: 'https://a.com/1' }] }],
      }] });
      const r = sessionsLib.importFiles([c]);
      eq(r.duplicadas, 1, 'deveria reconhecer como já conhecida');
      eq(sessionsLib.list().length, antes, 'nada foi adicionado');
    });

    await teste('Arquivo inválido não derruba os outros', () => {
      const ruim = escrever('ruim.json', 'nao e json {{{');
      const bom = escrever('bom.json', { sessions: [
        { name: 'Novo', windows: [{ tabs: [{ url: 'https://novo.com/1' }] }] },
      ] });
      const r = sessionsLib.importFiles([ruim, bom]);
      eq(r.importadas, 1, 'o arquivo bom deve ser processado');
      eq(r.erros.length, 1, 'o ruim deve ser reportado');
      ok(/json/i.test(r.erros[0]), `erro pouco claro: ${r.erros[0]}`);
    });

    await teste('Consolidar absorve sessões contidas em outras', () => {
      const sub = escrever('sub.json', { sessions: [
        { name: 'Só um pedaço', windows: [{ tabs: [{ url: 'https://a.com/1' }] }] },
      ] });
      eq(sessionsLib.importFiles([sub]).importadas, 1, 'subconjunto entra como sessão própria');

      const antes = sessionsLib.list().length;
      const r = sessionsLib.consolidate();
      eq(r.removidas, 1, 'o subconjunto deve ser absorvido');
      eq(sessionsLib.list().length, antes - 1);

      eq(sessionsLib.consolidate().removidas, 0, 'consolidar de novo não muda nada');
      return 'idempotente';
    });

    await teste('Atualizar troca as abas da sessão', () => {
      limpar();
      const a = sessionsLib.save([{ tabs: [
        { url: 'https://a.com/1' }, { url: 'https://a.com/2' }, { url: 'https://a.com/3' },
      ] }], { name: 'Original', auto: true });

      const r = sessionsLib.replaceTabs(a.sessao.id, [{ tabs: [{ url: 'https://b.com/1' }] }]);
      ok(r.ok, r.erro);
      eq(r.antes, 3, 'reporta quantas eram');
      eq(r.sessao.tabCount, 1);
      eq(r.sessao.windows[0].tabs[0].url, 'https://b.com/1');
      eq(r.sessao.auto, false, 'atualizar à mão promove a sessão');

      ok(!sessionsLib.replaceTabs(a.sessao.id, [{ tabs: [{ url: 'chrome://x' }] }]).ok,
        'sem aba válida não pode apagar o que estava lá');
      eq(sessionsLib.get(a.sessao.id).tabCount, 1, 'a sessão sobreviveu à tentativa inválida');
    });

    await teste('Tirar aba respeita fragmento e apaga sessão vazia', () => {
      limpar();
      const a = sessionsLib.save([{ tabs: [{ url: 'https://c.com/1' }, { url: 'https://c.com/2' }] }], { name: 'Duas' });

      const r1 = sessionsLib.removeTab(a.sessao.id, 'https://c.com/1#ancora');
      ok(r1.ok, 'o #fragmento não pode impedir o casamento');
      eq(r1.sessao.tabCount, 1);

      ok(!sessionsLib.removeTab(a.sessao.id, 'https://nao.existe/').ok, 'aba inexistente deve falhar');

      const r2 = sessionsLib.removeTab(a.sessao.id, 'https://c.com/2');
      ok(r2.ok);
      ok(r2.esvaziou, 'precisa avisar que a sessão ficou vazia');
      eq(sessionsLib.list().length, 0, 'sessão sem aba nenhuma não fica na lista');
    });

    await teste('Consolidação resiste a reimportar o mesmo backup', () => {
      limpar();
      sessionsLib.clearAbsorvidas();

      const cheio = escrever('cheio.json', { sessions: [
        { name: 'Tudo', windows: [{ tabs: [{ url: 'https://r.com/1' }, { url: 'https://r.com/2' }] }] },
        { name: 'Parte', windows: [{ tabs: [{ url: 'https://r.com/1' }] }] },
      ] });

      eq(sessionsLib.importFiles([cheio]).importadas, 2);
      eq(sessionsLib.consolidate().removidas, 1, 'a parte cabe no todo');
      eq(sessionsLib.list().length, 1);

      const r = sessionsLib.importFiles([cheio]);
      eq(r.importadas, 0, 'reimportar não pode desfazer a consolidação');
      eq(r.absorvidas, 1, 'e precisa dizer por quê');
      eq(sessionsLib.list().length, 1, 'a biblioteca continua limpa');

      sessionsLib.clearAbsorvidas();
      eq(sessionsLib.importFiles([cheio]).importadas, 1, 'esquecendo as absorções, ela volta');

      sessionsLib.clearAbsorvidas();
      return 'com saída de emergência';
    });

    await teste('Consolidar preserva o nome escolhido à mão', () => {
      limpar();
      const grande = sessionsLib.save([{ tabs: [{ url: 'https://g.com/1' }, { url: 'https://g.com/2' }] }],
        { auto: true, name: 'Automática — descartável' });
      const pequena = sessionsLib.save([{ tabs: [{ url: 'https://g.com/1' }] }], { name: 'Nome que importa' });
      ok(grande.ok && pequena.ok);

      sessionsLib.consolidate();
      const restante = sessionsLib.list();
      eq(restante.length, 1);
      eq(restante[0].name, 'Nome que importa', 'o nome manual deve sobreviver ao automático');
      eq(restante[0].tabCount, 2, 'a sessão que fica é a maior');
    });

    await teste('Automáticas iguais não gastam as vagas', () => {
      limpar();
      const abas = n => [{ tabs: [{ url: `https://auto.com/${n}`, title: 'x' }] }];
      sessionsLib.save(abas(1), { auto: true, name: 'primeira' });
      const r = sessionsLib.save(abas(1), { auto: true, name: 'segunda' });
      ok(r.ok && r.repetida, 'a repetida deve atualizar a anterior');
      eq(sessionsLib.list().map(s => s.name), ['segunda']);
      sessionsLib.save(abas(2), { auto: true, name: 'outra' });
      eq(sessionsLib.list().length, 2, 'abas diferentes viram outra sessão');
    });

    await teste('sessions.json corrompido não derruba o app', () => {
      fs.mkdirSync(path.dirname(arquivo), { recursive: true });
      fs.writeFileSync(arquivo, '{ isso nao e json');
      eq(sessionsLib.list(), [], 'deve devolver lista vazia');
      const r = sessionsLib.save([{ tabs: [{ url: 'https://depois.com/1' }] }]);
      ok(r.ok, 'deve conseguir gravar de novo depois');
    });
  } finally {
    try { fs.unlinkSync(arquivo); } catch (e) {}
    try { fs.unlinkSync(sessionsLib.ABSORVIDAS_FILE); } catch (e) {}
    if (tinha) fs.writeFileSync(arquivo, backup, 'utf-8');
    else { try { fs.rmdirSync(path.dirname(arquivo)); } catch (e) {} }
    try { fs.rmSync(restos, { recursive: true, force: true }); } catch (e) {}
  }
}

async function testesBandeja() {
  grupo('Bandeja do sistema');

  const casca = require('../lib/casca');

  await teste('O ícone aparece e some quando o programa sai, mesmo sem avisar', async () => {
    if (process.platform !== 'win32' || !casca.exe()) return 'skip';
    const disse = [];
    const b = casca.abrir('bandeja', [], l => disse.push(l));
    const saiu = new Promise(r => b.once('exit', r));
    b.mandar('item 0 1 Abrir'); b.mandar('sep 1'); b.mandar('item 2 0 Cinza'); b.mandar('dica teste\ncom quebra');
    b.mandar('mostrar');
    for (let i = 0; i < 50 && !disse.length; i++) await new Promise(r => setTimeout(r, 100));
    eq(disse, ['pronto'], 'resposta da bandeja');
    // Igual a o programa cair: a entrada fecha sem ordem nenhuma
    b.stdin.destroy();
    eq(await Promise.race([saiu, new Promise(r => setTimeout(() => r('não saiu'), 3000))]), 0, 'saída do auxiliar');
  });

  await teste('Todo caminho de saída passa pelo encerramento', () => {
    const fonte = fs.readFileSync(path.resolve(__dirname, '..', 'download.js'), 'utf-8');
    for (const sinal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
      ok(fonte.includes(sinal), `sinal ${sinal} sem tratamento`);
    }
    ok(fonte.includes('await tray.destroy()'), 'o shutdown precisa aguardar a bandeja');
  });
}

async function testesFfmpeg() {
  grupo('FFmpeg');

  await teste('Primeira vez: baixa o ffmpeg, confere o SHA-256 e recusa arquivo adulterado', async () => {
    if (process.platform !== 'win32') return 'skip';
    const crypto = require('crypto');
    const { spawnSync } = require('child_process');
    const pasta = path.join(TMP, 'ffmpeg-falso');
    const dentro = path.join(pasta, 'ffmpeg-7.1-essentials_build', 'bin');
    fs.mkdirSync(dentro, { recursive: true });
    fs.writeFileSync(path.join(dentro, 'ffmpeg.exe'), 'ffmpeg falso');
    fs.writeFileSync(path.join(dentro, 'ffprobe.exe'), 'ffprobe falso');
    const zip = path.join(TMP, 'ffmpeg-falso.zip');
    eq(spawnSync(ffmpeg.TAR, ['-a', '-cf', zip, '-C', pasta, 'ffmpeg-7.1-essentials_build'], { windowsHide: true }).status, 0, 'montar o zip');
    const bytes = fs.readFileSync(zip);
    let hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const srv = require('http').createServer((req, res) => {
      if (req.url.endsWith('.sha256')) return res.end(hash);
      res.writeHead(200, { 'content-length': bytes.length });
      res.end(bytes);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const fonte = `http://127.0.0.1:${srv.address().port}/ffmpeg.zip`;
    try {
      const destino = path.join(TMP, 'ffmpeg-baixado');
      fs.mkdirSync(destino, { recursive: true });
      const andou = [];
      const p = await ffmpeg.baixar({ fonte, destino, aoAndar: f => andou.push(f) });
      eq(fs.readFileSync(p, 'utf-8'), 'ffmpeg falso', 'ffmpeg extraído');
      ok(fs.existsSync(path.join(destino, 'ffprobe.exe')), 'falta o ffprobe');
      ok(!fs.existsSync(path.join(destino, '.baixando')), 'sobrou a pasta temporária');
      ok(andou.length > 0, 'sem progresso');
      hash = '0'.repeat(64);
      const outro = path.join(TMP, 'ffmpeg-adulterado');
      fs.mkdirSync(outro, { recursive: true });
      const erro = await ffmpeg.baixar({ fonte, destino: outro }).then(() => null, e => e.message);
      ok(/não confere/.test(erro || ''), 'aceitou arquivo com SHA-256 errado: ' + erro);
      ok(!fs.existsSync(path.join(outro, 'ffmpeg.exe')), 'instalou o adulterado');
    } finally { srv.close(); }
  });

  await teste('Argumentos de entrada incluem protocol_whitelist', () => {
    const args = ffmpeg.inputArgs({ headers: { 'user-agent': 'X', referer: 'https://s/' }, isHls: true });
    const i = args.indexOf('-protocol_whitelist');
    ok(i !== -1, 'protocol_whitelist é obrigatório para manifest local com segmentos https');
    ok(args[i + 1].includes('https') && args[i + 1].includes('file'), 'whitelist deve conter file e https');
    ok(args.includes('-reconnect'), 'reconexão automática');
    ok(args.includes('-allowed_extensions'), 'HLS com extensões incomuns');
    eq(args[args.indexOf('-user_agent') + 1], 'X');
    eq(args[args.indexOf('-referer') + 1], 'https://s/');
  });

  await teste('Progresso vem do stderr, não de -progress', () => {
    // Num pipe o ffmpeg segura a saída de `-progress` e despeja tudo ao terminar:
    // 34s de trabalho renderam 2 callbacks, ambos no último instante. O stderr
    // é escrito sem buffer.
    const fonte = ffmpeg.run.toString();
    ok(!fonte.includes("'-progress'"), 'o -progress bufferiza num pipe');
    ok(!fonte.includes("'-nostats'"), '-nostats cala justamente o que precisamos ler');
    ok(fonte.includes("'-stats'"), 'faltou -stats para forçar as estatísticas');
    ok(/time=/.test(fonte), 'o parser precisa ler o time= do stderr');
    ok(fonte.includes('child.stderr'), 'o progresso tem que sair do stderr');
  });

  await teste('Erros do ffmpeg viram mensagens acionáveis', () => {
    const casos = [
      ['HTTP error 403 Forbidden', /403/],
      ['Server returned 404 Not Found', /404/],
      ['Invalid data found when processing input', /inválidos/i],
      ['Protocol not on whitelist', /whitelist/i],
    ];
    for (const [stderr, re] of casos) {
      const msg = ffmpeg.explainFfmpegError(stderr, 1);
      ok(re.test(msg), `"${stderr}" -> "${msg}"`);
    }
  });

  await teste('Binários localizados', () => {
    if (!temFfmpeg) return 'skip';
    ok(ffmpeg.resolveBinary('ffmpeg'), 'ffmpeg não encontrado');
    ok(ffmpeg.ffmpegMajor() >= 4, `versão ${ffmpeg.ffmpegMajor()} é antiga demais`);
    return `v${ffmpeg.ffmpegMajor()}`;
  });
}

// =============================================
// EXECUÇÃO
// =============================================

(async () => {
  console.log(`${C.cyan}Testes do GrabAnything${C.reset}`);
  if (!temFfmpeg) console.log(`${C.yellow}FFmpeg não encontrado — testes de mídia serão pulados.${C.reset}`);
  else if (rapido) console.log(`${C.gray}Modo rápido: testes de mídia pulados.${C.reset}`);

  if (comMidia) {
    process.stdout.write(`${C.gray}Gerando fixtures com ffmpeg...${C.reset}`);
    try {
      await criarFixtures();
      console.log(`${C.gray} pronto.${C.reset}`);
    } catch (e) {
      console.log(`\n${C.red}Falha ao gerar fixtures: ${e.message}${C.reset}`);
      process.exit(1);
    }
  }

  if (roda('logica')) {
    await testesParser();
    await testesHttp();
    await testesDeteccao();
    await testesProxy();
    await testesRastro();
    await testesPanico();
    await testesNomes();
    await testesFila();
    await testesInjecao();
    await testesPainel();
    await testesTemplate();
    await testesConfig();
    await testesPasta();
    await testesSessoes();
    await testesBandeja();
    await testesFfmpeg();
  }
  if (roda('arquivo')) await testesDownloadArquivo();
  if (roda('stream')) await testesStream();
  if ((roda('navegador') || roda('proxy') || roda('conexao') || roda('guias')) && !rapido) {
    if (comMidia && require('../lib/chrome').findBrowser()) {
      const { testesNavegador, testesProxyNavegador, testesConexao, testesGuias } = require('./navegador');
      if (roda('navegador')) await testesNavegador({ grupo, teste, ok, eq, TMP, ff, ffmpeg });
      if (roda('proxy')) await testesProxyNavegador({ grupo, teste, ok, eq, TMP, ff, ffmpeg });
      if (roda('conexao')) await testesConexao({ grupo, teste, ok, eq, TMP });
      if (roda('guias')) await testesGuias({ grupo, teste, ok, eq, TMP, ff, ffmpeg });
    } else {
      grupo('Navegador (ponta a ponta)');
      await teste('(precisa de ffmpeg e de um navegador)', () => 'skip');
    }
  }

  try { await fsp.rm(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { /* ok */ }

  console.log('');
  const cor = falhou ? C.red : C.green;
  console.log(`${cor}${passou} passaram, ${falhou} falharam, ${pulou} pulados${C.reset}`);
  if (falhas.length) {
    console.log(`\n${C.red}Falhas:${C.reset}`);
    for (const [nome, err] of falhas) console.log(`  ${nome}\n    ${err.stack || err.message}`);
  }
  process.exit(falhou ? 1 : 0);
})();
