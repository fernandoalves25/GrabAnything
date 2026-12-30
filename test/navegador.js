'use strict';

/**
 * Testes de ponta a ponta: sobe o programa de verdade com um Chrome sem janela,
 * abre páginas de um servidor local e usa o painel como uma pessoa usaria.
 *
 * O painel é um Shadow DOM fechado, então nem o Playwright enxerga dentro dele.
 * Os cliques vão por coordenada, a partir da árvore que só o CDP mostra.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const RAIZ = path.resolve(__dirname, '..');
const dormir = ms => new Promise(r => setTimeout(r, ms));

async function ate(cond, ms, oque) {
  const fim = Date.now() + ms;
  for (;;) {
    const r = await cond();
    if (r) return r;
    if (Date.now() > fim) throw new Error(`tempo esgotado esperando ${oque}`);
    await dormir(100);
  }
}

function portaLivre() {
  return new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Player que manda vídeo e áudio em SourceBuffers separados e começa ANTES do
// 'load' — a imagem lenta segura o evento.
const PLAYER_MSE = titulo => `<!doctype html><title>${titulo}</title><video id="v" muted></video><img src="/lenta.png"><script>
  const ms = new MediaSource(); v.src = URL.createObjectURL(ms);
  ms.onsourceopen = async () => {
    const V = ms.addSourceBuffer('video/mp4; codecs="avc1.42C01E"'), A = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
    const le = async u => new Uint8Array(await (await fetch(u)).arrayBuffer());
    const dv = await le('/video.bin'), da = await le('/audio.bin');
    const poe = (b, d) => new Promise(r => { b.onupdateend = r; b.appendBuffer(d); });
    for (let i = 0; i < 8; i++) {
      const fatia = d => d.slice(Math.floor(d.length * i / 8), Math.floor(d.length * (i + 1) / 8));
      await poe(V, fatia(dv)); await poe(A, fatia(da));
    }
    window.pronto = true;
  };
</script>`;

const CSP_DURA = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; require-trusted-types-for 'script'";

// Imagens de todos os jeitos que aparecem na web
const PAGINA_IMAGENS = `<!doctype html><title>Galeria</title><meta property="og:image" content="/img/destaque.png">
  <style>.fundo{width:300px;height:200px;background-image:url("/img/fundo.png")}</style>
  <img src="/img/simples.png" alt="Simples"><img src="/img/animada.gif" alt="Animada">
  <img src="/img/pequena.png?w=200" srcset="/img/pequena.png?w=200 200w, /img/grande.png?a=1,2 1600w" alt="Responsiva">
  <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/img/preguicosa.png" alt="Preguicosa">
  <a href="/img/ampliada.png"><img src="/img/miniatura.png"></a>
  <img src="/unica.png" alt="Link de uso unico"><img src="/img/pixel.gif" width="1" height="1">
  <div class="fundo"></div><svg width="120" height="120"><circle cx="60" cy="60" r="50" fill="red"/></svg>
  <canvas id="c" width="300" height="200"></canvas><img id="b" alt="Do blob"><iframe src="/quadro"></iframe>
  <script>const x = c.getContext('2d'); x.fillStyle = 'green'; x.fillRect(0, 0, 300, 200);
    fetch('/img/embrulhada.png').then(r => r.blob()).then(v => { b.src = URL.createObjectURL(v); });</script>`;

// Um arquivo que o site baixa como dado cru e só depois vira mídia
const PAGINA_BLOB = `<!doctype html><title>Montado em JS</title><video id="v" muted></video><script>(async () => {
  const cru = async u => (await fetch(u)).arrayBuffer();
  const u = URL.createObjectURL(new Blob([await cru('/filme.dat')])); v.src = u; v.onloadeddata = () => URL.revokeObjectURL(u);
  await new AudioContext().decodeAudioData(await cru('/musica.dat')); window.pronto = true;
})()</script>`;

const PAGINA_AOVIVO = `<!doctype html><title>Ao vivo</title><canvas id="c" width="320" height="240"></canvas><video id="v" muted autoplay></video><script>
  const x = c.getContext('2d'); let n = 0; setInterval(() => { x.fillStyle = 'hsl(' + (n += 7) + ' 80% 50%)'; x.fillRect(0, 0, 320, 240); }, 40);
  const a = new AudioContext(), o = a.createOscillator(), d = a.createMediaStreamDestination(); o.connect(d); o.start();
  v.srcObject = new MediaStream([...c.captureStream(25).getTracks(), ...d.stream.getTracks()]);
</script>`;

// Um site de vídeo típico: o endereço só aparece num JSON com barras escapadas, o
// player toca pedaços chamados .mp4 e há um anúncio num iframe de 300x250
const PAGINA_TUBO = porta => `<!doctype html><title>Site de video</title>
  <iframe src="http://localhost:${porta}/anuncio" width="300" height="250"></iframe><script>
  var config = {"mediaDefinitions":[{"format":"hls","videoUrl":"http:\\/\\/127.0.0.1:${porta}\\/_TPL_.mp4.m3u8"}]};
  (async () => {
    // Como o hls.js de verdade: pede os pedaços sem esperar a playlist fechar
    const corpo = (await fetch('/tubo-v.m3u8')).body.getReader();
    const lista = new TextDecoder().decode((await corpo.read()).value);
    corpo.read();
    for (const l of lista.split('\\n').filter(l => l && l[0] !== '#')) await (await fetch('/' + l)).arrayBuffer();
    window.pronto = true;
  })()</script>`;

// Borrados de todos os jeitos, popups de vários tipos, e o que não pode sumir
const PAGINA_SUJA = `<!doctype html><title>Pagina suja</title><style>
    html, body { height: 100%; overflow: hidden; } body { margin: 0; } .b { filter: brightness(1.2) blur(18px); } #moldura { filter: blur(9px); }
    .caixa { position: relative; width: 320px; height: 180px; } .placa { position: absolute; inset: 0; backdrop-filter: blur(12px); }
    #pseudo::after { content: ''; position: absolute; inset: 0; backdrop-filter: blur(12px); }
  </style>
  <header id="topo" style="position:fixed;top:0;left:0;right:0;height:50px;z-index:5;background:#eee"><nav><a href="/a">Inicio</a> <a href="/b">Videos</a> <a href="/c">Conta</a></nav></header>
  <main id="conteudo" inert style="padding-top:60px">
    <img id="foto" class="b" src="/img/a.png" width="320" height="180">
    <div id="moldura"><img src="/img/b.png" width="320" height="180"></div>
    <div class="caixa"><video id="video" src="/filme.mp4" width="320" height="180" muted></video><div class="placa" id="placa"></div></div>
    <div class="caixa" id="pseudo"><img src="/img/c.png" width="320" height="180"></div>
    <svg width="0" height="0"><filter id="fosco"><feGaussianBlur stdDeviation="9"/></filter></svg>
    <img id="svg" src="/img/d.png" width="320" height="180" style="filter:url(#fosco)">
    <div class="caixa"><img id="fundo" src="/img/e.png" width="320" height="180" style="filter:blur(20px)"><video width="320" height="180" style="position:absolute;left:0;top:0"></video></div>
    <button id="abrir" style="position:relative">Abrir menu</button><p>${'texto da pagina '.repeat(400)}</p>
  </main>
  <div id="noticias" style="position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.8)"><form>Assine nossa newsletter <input type="email"><button type="button">Quero</button></form></div>
  <div id="biscoito" style="position:fixed;left:0;right:0;bottom:0;height:90px;z-index:60;background:#fff">Usamos cookies <button>Aceitar</button></div>
  <a id="armadilha" href="http://anuncio.example/" target="_blank" style="position:fixed;inset:0;z-index:70"></a>
  <script>
    setTimeout(() => { const d = document.createElement('div'); d.id = 'tardio'; d.className = 'popup-promo'; d.style.cssText = 'position:fixed;left:25%;top:25%;width:50%;height:50%;z-index:80;background:#fff'; d.textContent = 'Oferta so hoje'; document.body.append(d); }, 900);
    document.getElementById('abrir').onclick = () => { const d = document.createElement('div'); d.id = 'menu'; d.className = 'modal'; d.style.cssText = 'position:fixed;left:25%;top:25%;width:50%;height:50%;z-index:90;background:#fff'; d.textContent = 'Menu que eu abri'; document.body.append(d); };
  </script>`;

function servidor(dir) {
  const usadas = new Set();
  const paginas = {
    '/anuncio': '<!doctype html><video src="/filme.mp4?anuncio=1" muted autoplay></video>',
    '/galeria': PAGINA_IMAGENS, '/blob': PAGINA_BLOB, '/aovivo': PAGINA_AOVIVO,
    '/quadro': '<!doctype html><img src="/img/no-iframe.png">',
    '/pergunta': '<!doctype html><title>Pergunta</title><p>oi</p><script>if (!sessionStorage.x) { sessionStorage.x = 1; } alert("oi")</script>',
    '/fachada': '<!doctype html><title>Fachada</title><a href="/gif.mp4">HQ</a> <a href="/quase-nada.mp4">SD</a> <a href="/filme.mp4">real</a>',
    '/devagar': '<!doctype html><title>Devagar</title><a href="/devagar.mp4">video</a>',
    '/bem-vindo': `<!doctype html><title>Idade</title><h1>idade</h1><button id="ok" onclick="document.cookie='idade=ok; path=/'; location.href='/capa'">Tenho 18 anos</button>`,
    '/capa': '<!doctype html><title>Capa</title><h1>capa</h1>',
    '/so-link': '<!doctype html><title>So link</title><a href="/exigente-nunca-tocado.mp4">video</a>',
    '/anuncio-cheio': '<!doctype html><title>Anuncio</title><h1>anuncio</h1>',
    '/simples': '<!doctype html><title>Simples</title><p>oi</p>',
    '/esconde': '<!doctype html><title>Esconde</title><style>html > :not(head):not(body), #vdl-host, html > div { display: none !important; opacity: 0 !important; transform: scale(0) !important; }</style><p>oi</p>',
    '/hostil': `<!doctype html><title>Site hostil</title><script>
      // Tenta capturar o Shadow DOM na criação
      const nativo = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (o) { const r = nativo.call(this, o); window.roubado = r; return r; };
      // E ocupar o lugar do painel
      const falso = document.createElement('div'); falso.id = 'vdl-host'; document.documentElement.appendChild(falso);
    </script><p>oi</p>`,
    '/csp': '<!doctype html><title>CSP dura</title><p>oi</p>',
    '/sujo': PAGINA_SUJA,
    '/exigida': `<!doctype html><title>Verificação</title><style>img { filter: blur(20px); }</style><img id="foto" src="/img/a.png" width="300"><p>${'conteudo '.repeat(100)}</p>
      <div id="tela" class="modal" style="position:fixed;inset:0;z-index:99;background:#fff">Verifique sua idade: envie um documento ou uma selfie <button>Continuar</button></div>`,
    '/robo': `<!doctype html><title>Loja</title><p>${'conteudo '.repeat(100)}</p><div id="tela" class="overlay" style="position:fixed;inset:0;z-index:99;background:#fff"><div class="cf-turnstile">Confirme</div></div>`,
    '/mse': PLAYER_MSE('Video por MSE'),
    '/arquivo': '<!doctype html><title>Arquivo solto</title><video src="/filme.mp4" muted></video>',
  };
  const srv = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/laco') {                          // trava só na primeira vez, como um anúncio ruim
      const primeira = !usadas.has(url); usadas.add(url);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><title>Laço</title><p>oi</p>' + (primeira ? '<script>setTimeout(() => { for (;;); }, 50)</script>' : '')); return;
    }
    if (url === '/conta') {                         // cada janela com a sua conta
      const quem = req.url.includes('anonima') ? 'anonima' : 'normal';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'quem=' + quem + '; Path=/' });
      res.end('<!doctype html><title>Conta</title><a href="/restrito.mp4">video</a>'); return;
    }
    if (url === '/devagar.mp4') {
      const dados = fs.readFileSync(path.join(dir, 'filme.mp4')), m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      const ini = m ? +m[1] : 0, fim = m && m[2] ? +m[2] : dados.length - 1;
      res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': fim - ini + 1, ...(m && { 'content-range': `bytes ${ini}-${fim}/${dados.length}` }) });
      const passo = Math.ceil((fim - ini + 1) / 15);
      const mandar = pos => { if (res.destroyed) return; if (pos > fim) { res.end(); return; } res.write(dados.subarray(pos, Math.min(pos + passo, fim + 1))); setTimeout(mandar, 200, pos + passo); };
      mandar(ini); return;
    }
    if (url === '/restrito.mp4' && !/quem=anonima/.test(req.headers.cookie || '')) { res.writeHead(403); res.end(); return; }
    // Pede idade a quem não confirmou, numa página que esquece o que a pessoa queria
    if (/^\/video\/\d+$/.test(url)) {
      if (!/idade=ok/.test(req.headers.cookie || '')) { res.writeHead(302, { location: '/bem-vindo', 'cache-control': 'no-store' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>Video</title><h1>' + url + '</h1>'); return;
    }
    if (url === '/foge') {                          // redireciona a guia uma vez só, como um anúncio
      const p = srv.address().port, para = { fora: `http://localhost:${p}/anuncio-cheio`, morto: 'http://nao-existe.invalid/' }[req.url.split('?')[1]];
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>Original</title><h1>original</h1><a id="link" href="http://localhost:${p}/simples?link">fora</a><script>
        if (!sessionStorage.foi && '${para || ''}') { sessionStorage.foi = 1; setTimeout(() => location.replace('${para}'), 1100); }</script>`); return;
    }
    // Como alguns servidores de arquivo: sem o que o Chrome diz do pedido, é recusado
    if ((url === '/exigente.mp4' || url === '/exigente-nunca-tocado.mp4') && req.headers['sec-fetch-dest'] !== 'video') { res.writeHead(403, { 'content-type': 'text/html' }); res.end('<h1>403</h1>'); return; }
    if (url === '/pagina-do-arquivo.mp4') { res.writeHead(403, { 'content-type': 'text/html' }); res.end('<h1>403</h1>'); return; }
    if (url === '/embed') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><video src="/exigente.mp4" muted autoplay width="600"></video>'); return; }
    if (url === '/hospedado') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Hospedado</title><a href="/pagina-do-arquivo.mp4">baixar no site</a><iframe src="http://localhost:${srv.address().port}/embed" width="640" height="380"></iframe>`); return;
    }
    if (url === '/gif.mp4') { res.writeHead(200, { 'content-type': 'image/gif' }); res.end('GIF89a'); return; }
    if (url === '/quase-nada.mp4') { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 337 }); res.end(Buffer.alloc(337)); return; }
    if (url === '/lenta.png') { setTimeout(() => { res.writeHead(404); res.end(); }, 2500); return; }
    if (url === '/moldura') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Player em iframe</title><iframe src="http://localhost:${srv.address().port}/mse" width="600" height="400"></iframe>`);
      return;
    }
    if (url === '/tubo') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGINA_TUBO(srv.address().port)); return; }
    if (url === '/_TPL_.mp4.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\ntubo-v.m3u8\n'); return;
    }
    if (url === '/tubo-v.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.write(fs.readFileSync(path.join(dir, 'tubo-v.m3u8')));
      setTimeout(() => res.end(), 150); return;
    }
    if (/^\/tubo-/.test(url)) {
      res.writeHead(200, { 'content-type': url.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
      res.end(fs.readFileSync(path.join(dir, path.basename(url)))); return;
    }
    if (paginas[url]) {
      const cab = { 'content-type': 'text/html; charset=utf-8' };
      if (url === '/csp') cab['content-security-policy'] = CSP_DURA;
      res.writeHead(200, cab); res.end(paginas[url]); return;
    }
    if (url.startsWith('/img/') || url === '/unica.png') {
      // Link de uso único: a segunda visita (a do download) é recusada
      if (url === '/unica.png') { if (usadas.has(url)) { res.writeHead(403); res.end('nao'); return; } usadas.add(url); }
      const nome = path.basename(url);
      const dados = nome === 'pixel.gif' ? Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
        : Buffer.concat([fs.readFileSync(path.join(dir, nome.endsWith('.gif') ? 'base.gif' : 'base.png')), Buffer.from(nome)]);   // cada uma com bytes próprios
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': dados.length });
      res.end(dados); return;
    }
    const arq = { '/filme.dat': 'filme.mp4', '/musica.dat': 'musica.mp3', '/video.bin': 'video.mp4', '/audio.bin': 'audio.mp4', '/filme.mp4': 'filme.mp4', '/restrito.mp4': 'filme.mp4', '/exigente.mp4': 'filme.mp4', '/exigente-nunca-tocado.mp4': 'filme.mp4' }[url];
    if (!arq) { res.writeHead(404); res.end(); return; }
    const dados = fs.readFileSync(path.join(dir, arq));
    const tipo = url.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';
    const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
    if (!m) { res.writeHead(200, { 'content-type': tipo, 'content-length': dados.length, 'accept-ranges': 'bytes' }); res.end(dados); return; }
    const ini = +m[1], fim = m[2] ? Math.min(+m[2], dados.length - 1) : dados.length - 1;
    res.writeHead(206, { 'content-type': tipo, 'content-range': `bytes ${ini}-${fim}/${dados.length}`, 'content-length': fim - ini + 1 });
    res.end(dados.subarray(ini, fim + 1));
  });
  return new Promise(r => srv.listen(0, () => r(srv)));
}

// O navegador do teste também se conecta, e desfaria o que o programa ajusta
require('../lib/guardadas').semFocoFalso();

/** Sobe o programa numa pasta de dados própria e conecta no navegador dele. */
async function iniciar(dados, ambiente = {}) {
  const porta = +ambiente.ASTALA_DEBUG_PORT || await portaLivre();
  const app = spawn(process.execPath, ['download.js'], {
    cwd: RAIZ,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      ASTALA_ABRIDOR: '1',          // como se aberto pelo grabanything.exe: recebe "mostrar" pela entrada
      ASTALA_DATA_DIR: dados,
      ASTALA_DEBUG_PORT: String(porta),
      ASTALA_ATALHO_PANICO: 'nao',
      ASTALA_TRAY: 'nao',          // o ícone de quem estiver usando o programa fica em paz
      ASTALA_FFMPEG_AUTO: 'nao',
      ASTALA_EXTRA_CHROME_ARGS: '--headless=new,--mute-audio,--autoplay-policy=no-user-gesture-required',
      ...ambiente,
    },
  });
  const prog = { app, saida: '', dados, porta };
  const juntar = d => { prog.saida += d; };
  app.stdout.on('data', juntar);
  app.stderr.on('data', juntar);
  prog.saiu = new Promise(r => app.once('exit', r));
  await ate(() => prog.saida.includes('Navegador pronto') || app.exitCode !== null, 40000, 'o navegador abrir');
  if (app.exitCode !== null) throw new Error('o programa saiu: ' + prog.saida.slice(-500));
  prog.browser = await chromium.connectOverCDP(`http://127.0.0.1:${porta}`);
  prog.ctx = prog.browser.contexts()[0];
  return prog;
}

async function encerrar(prog) {
  if (prog.app.exitCode === null) {
    try { prog.app.send('shutdown'); } catch (e) { /* já saiu */ }
    await Promise.race([prog.saiu, dormir(20000)]);
    if (prog.app.exitCode === null) prog.app.kill();
  }
  await prog.browser.close().catch(() => {});
}

/** Acha um nó dentro do painel fechado. */
async function noPainel(page, cond) {
  const cdp = page.__cdpTeste || (page.__cdpTeste = await page.context().newCDPSession(page));
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  let achado = null;
  const andar = (no, dentro) => {
    if (achado) return;
    const attrs = {};
    for (let i = 0; i < (no.attributes || []).length; i += 2) attrs[no.attributes[i]] = no.attributes[i + 1];
    if (dentro && no.nodeType === 1 && cond(attrs, no)) { achado = no; return; }
    for (const s of no.shadowRoots || []) andar(s, attrs.id === 'vdl-host' || dentro);
    for (const f of no.children || []) andar(f, dentro);
  };
  andar(root, false);
  return achado && { cdp, no: achado };
}

async function caixa(page, cond) {
  const a = await noPainel(page, cond);
  if (!a) return null;
  try {
    // Lá embaixo na lista de ajustes: o clique cairia fora da área visível
    await a.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: a.no.backendNodeId }).catch(() => {});
    const { model } = await a.cdp.send('DOM.getBoxModel', { backendNodeId: a.no.backendNodeId });
    return { x: (model.border[0] + model.border[4]) / 2, y: (model.border[1] + model.border[5]) / 2, w: model.width, h: model.height };
  } catch (e) { return null; }
}

async function clicar(page, cond, oque) {
  const c = await ate(() => caixa(page, cond), 10000, oque);
  await page.mouse.click(c.x, c.y);
}

const porId = id => a => a.id === id;
const classe = nome => a => (a.class || '').split(' ').includes(nome);

async function baixarPeloPainel(prog, page, tipo) {
  await ate(() => noPainel(page, a => (a.class || '') === 'item' && (a['data-key'] || '').includes(`|${tipo}|`)), 15000, `o item ${tipo} no painel`);
  await clicar(page, porId('fab'), 'o botão do painel');
  const antes = prog.saida.length;
  await clicar(page, a => classe('action')(a) && (a['data-key'] || '').includes(`|${tipo}|`), 'o botão Baixar');
  await ate(() => /Salvo: |\[ERRO/.test(prog.saida.slice(antes)), 20000, 'o download terminar').catch(async e => {
    const item = await noPainel(page, a => a.class === 'item' && (a['data-key'] || '').includes(`|${tipo}|`));
    const estado = item ? item.no.attributes[item.no.attributes.indexOf('data-state') + 1] : 'item sumiu';
    throw new Error(`${e.message}. Item: ${estado}. Programa disse: ${prog.saida.slice(antes).trim() || '(nada)'}`);
  });
  const m = prog.saida.slice(antes).match(/Salvo: (.+?)(\x1b|\r|\n)/);
  if (!m) throw new Error('download falhou: ' + prog.saida.slice(antes).slice(0, 400));
  return m[1].trim();
}

/**
 * Um site que exige verificação de quem não vem pelo proxy, e um proxy que marca
 * tudo o que passa por ele: é a marca que prova por onde cada pedido saiu.
 */
async function testesProxyNavegador({ grupo, teste, ok, eq, TMP, ff, ffmpeg }) {
  grupo('Proxy por site (ponta a ponta)');
  const ouvir = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=duration=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '1500k', '-minrate', '1500k',
      '-maxrate', '1500k', '-bufsize', '1500k', '-x264-params', 'nal-hrd=cbr', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', path.join(TMP, 'proxy-filme.mp4')]);
  const video = fs.readFileSync(path.join(TMP, 'proxy-filme.mp4'));

  const vistos = [];                 // { host, url, proxy, node }
  const site = http.createServer((req, res) => {
    const host = (req.headers.host || '').split(':')[0], url = req.url.split('?')[0], proxy = req.headers['x-pelo-proxy'] || '';
    vistos.push({ host, url, proxy, cookie: req.headers.cookie || '' });
    const html = (corpo, cab) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...cab }); res.end('<!doctype html><title>Site</title><body style="margin:0">' + corpo); };
    const camada = corpo => `<p>${'texto da pagina '.repeat(300)}</p><div style="position:fixed;inset:0;background:#fff">${corpo}</div>`;
    if (url.endsWith('.mp4')) {
      if (url === '/preso.mp4' && !proxy) { res.writeHead(403); res.end(); return; }
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      const ini = m ? +m[1] : 0, fim = m && m[2] ? Math.min(+m[2], video.length - 1) : video.length - 1;
      res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': fim - ini + 1, ...(m && { 'content-range': `bytes ${ini}-${fim}/${video.length}` }) });
      res.end(video.subarray(ini, fim + 1)); return;
    }
    if (url === '/clique') { html(camada('<h1>Conteúdo adulto</h1><p>Ao entrar, confirmo que tenho 18 anos ou mais</p><button>Tenho 18 anos - Entrar</button><button>Sair</button>'), { 'set-cookie': 'login=ana; Path=/' }); return; }
    if (host === 'outro.teste') { html('oi', { 'set-cookie': 'login=ana; Path=/' }); return; }
    // Site que manda todo mundo para uma página genérica e não diz mais o que era
    if (host.endsWith('perdido.teste')) {
      const liberado = proxy || /idade=ok/.test(req.headers.cookie || '');
      if (url === '/bem-vindo') { html(camada('<h1>Verifique sua idade</h1><p>Envie um documento ou uma selfie</p><button id="ok" onclick="document.cookie=\'idade=ok; path=/\'; location.href=\'/\'">Continuar</button>')); return; }
      if (url === '/') { html('<h1>capa</h1>'); return; }
      if (!liberado) { res.writeHead(302, { location: '/bem-vindo', 'cache-control': 'no-store' }); res.end(); return; }
      html(`<h1>video certo ${url}</h1>`); return;
    }
    if (url === '/age-verification') { html(camada('<h1>Verifique sua idade</h1><p>A lei exige um documento ou uma selfie.</p><button>Continuar</button>')); return; }
    if (url === '/favicon.ico') { res.writeHead(404); res.end(); return; }
    // O bloqueio fica no cookie: quem só trocasse de IP continuaria barrado
    // (teimoso.teste só libera quem vem pelo segundo proxy)
    if (!proxy || (host.endsWith('teimoso.teste') && proxy !== '2') || /barrado=1/.test(req.headers.cookie || '')) { res.writeHead(302, { location: '/age-verification', 'cache-control': 'no-store', 'set-cookie': 'barrado=1; Path=/; Domain=' + host.split('.').slice(-2).join('.') }); res.end(); return; }
    if (url === '/video') { html(`<h1>liberado</h1><video src="http://cdn.site.teste:${porta}/filme.mp4" muted autoplay></video>`); return; }
    if (url === '/da-casa') { html('<h1>liberado</h1><a href="/direto.mp4">baixar</a>'); return; }
    if (url === '/preso') { html('<h1>liberado</h1><a href="/preso.mp4">baixar</a>'); return; }
    res.writeHead(404); res.end();
  });
  const porta = await ouvir(site);

  const senha = 'segredo-do-proxy';
  const criarProxy = (marca, conta) => http.createServer((req, res) => {
    if (req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from(conta).toString('base64')) { res.writeHead(407); res.end(); return; }
    const u = new URL(req.url);
    req.pipe(http.request({ host: '127.0.0.1', port: u.port, method: req.method, path: u.pathname + u.search, headers: { ...req.headers, 'x-pelo-proxy': marca } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }).on('error', () => res.destroy()));
  });
  const [marcar, segundo] = [criarProxy('1', 'ana:' + senha), criarProxy('2', 'bia:' + senha)];
  for (const p of [marcar, segundo]) p.on('connect', (req, s) => { s.on('error', () => {}); s.write('HTTP/1.1 200 OK\r\n\r\n'); });
  const portaProxy = await ouvir(marcar), portaSegundo = await ouvir(segundo);

  // Domínios .teste não existem: o programa os acha por aqui
  const nomes = path.join(TMP, 'nomes.js');
  fs.writeFileSync(nomes, `const dns = require('dns'), real = dns.lookup;
    dns.lookup = (h, o, cb) => { if (typeof o === 'function') { cb = o; o = {}; } if (!/\\.teste$/.test(h)) return real(h, o, cb); process.nextTick(() => (o && o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4))); };`);
  const dados = path.join(TMP, 'dados-proxy');
  fs.mkdirSync(dados, { recursive: true });
  fs.writeFileSync(path.join(dados, 'settings.json'), JSON.stringify({ proxy: `http://ana:${senha}@127.0.0.1:${portaProxy}`, proxies: [`http://bia:${senha}@127.0.0.1:${portaSegundo}`] }));

  let prog;
  try {
    prog = await iniciar(dados, { NODE_OPTIONS: `--require "${nomes.replace(/\\/g, '/')}"` });
    const page = await prog.ctx.newPage();
    const cookies = async () => (await prog.ctx.cookies()).map(c => `${c.domain.replace(/^\./, '')} ${c.name}`).sort();
    const ajustes = () => JSON.parse(fs.readFileSync(path.join(dados, 'settings.json'), 'utf-8'));

    await teste('Popup de 18 anos: não troca nada, é só clicar', async () => {
      await page.goto(`http://popup.teste:${porta}/clique`);
      await page.goto(`http://outro.teste:${porta}/`);
      await page.goto(`http://popup.teste:${porta}/clique`);
      await dormir(5600);                                   // passa das três olhadas
      eq(vistos.filter(v => v.proxy), [], 'pedidos pelo proxy');
      eq(await cookies(), ['outro.teste login', 'popup.teste login'], 'cookies intactos');
      eq(ajustes().proxySites, undefined, 'nenhum site marcado');
    });

    await teste('Verificação exigida: limpa os cookies do site e abre pelo proxy', async () => {
      await page.goto(`http://www.site.teste:${porta}/video`);
      ok(page.url().endsWith('/age-verification'), 'pelo IP normal o site deveria barrar');
      await page.waitForFunction(() => document.querySelector('h1') && document.querySelector('h1').textContent === 'liberado', null, { timeout: 15000 });
      ok(page.url().endsWith('/video'), 'voltou à página pedida, e não à da verificação');
      eq(await cookies(), ['outro.teste login', 'popup.teste login'], 'só os cookies daquele site saíram');
      eq(ajustes().proxySites, ['site.teste'], 'o site fica marcado para as próximas vezes');
    });

    await teste('O IP real não vaza por WebRTC no site com proxy, e nada muda nos outros', async () => {
      const caminhos = p => p.evaluate(async () => {
        const quadro = document.createElement('iframe');
        document.body.append(quadro);
        const contar = async Classe => {
          const c = new Classe({ iceServers: [] }); let n = 0;
          c.onicecandidate = e => { if (e.candidate && e.candidate.candidate) n += 1; };
          c.createDataChannel('x');
          await c.setLocalDescription(await c.createOffer());
          await new Promise(r => setTimeout(r, 1500));
          const c2 = new Classe(); c2.setConfiguration({ iceServers: [], iceTransportPolicy: 'all' });
          return [n, c2.getConfiguration().iceTransportPolicy];
        };
        return [await contar(RTCPeerConnection), await contar(quadro.contentWindow.RTCPeerConnection)];
      });
      eq(await caminhos(page), [[0, 'relay'], [0, 'relay']], 'página e quadro interno do site com proxy');
      const livre = await prog.ctx.newPage();
      await livre.goto(`http://outro.teste:${porta}/`);
      const [[n, politica]] = await caminhos(livre);
      ok(n > 0 && politica === 'all', `WebRTC normal nos outros sites: ${n} ${politica}`);
      await livre.close();
    });

    await teste('Duas abas bloqueadas do mesmo site: as duas abrem', async () => {
      const abas = await Promise.all([1, 2].map(() => prog.ctx.newPage()));
      await Promise.all(abas.map((p, i) => p.goto(`http://www.irmao.teste:${porta}/video?${i}`)));
      for (const p of abas) await p.waitForFunction(() => document.querySelector('h1') && document.querySelector('h1').textContent === 'liberado', null, { timeout: 15000 });
      eq(ajustes().proxySites, ['site.teste', 'irmao.teste'], 'sites marcados');
      for (const p of abas) await p.close();
    });

    await teste('O vídeo baixa pelo IP normal, até quando está no próprio site', async () => {
      const m = ffmpeg.bestStreams(await ffmpeg.probeStreams(await baixarPeloPainel(prog, page, 'VIDEO')));
      ok(m.video && m.audio && Math.abs(m.duration - 6) < 0.5, 'arquivo inteiro');
      const outra = await prog.ctx.newPage();
      await outra.goto(`http://www.site.teste:${porta}/da-casa`);
      ok(await outra.textContent('h1') === 'liberado', 'a próxima página já abre direto pelo proxy');
      await baixarPeloPainel(prog, outra, 'VIDEO');
      await outra.close();
      const deVideo = vistos.filter(v => v.url.endsWith('.mp4'));
      ok(deVideo.some(v => v.host === 'cdn.site.teste') && deVideo.some(v => v.url === '/direto.mp4'), 'os dois foram baixados');
      eq(deVideo.filter(v => v.proxy), [], 'pedidos de vídeo pelo proxy');
      return `${deVideo.length} pedidos de vídeo, nenhum pelo proxy`;
    });

    await teste('Link preso ao IP do proxy: a recusa é explicada', async () => {
      const outra = await prog.ctx.newPage();
      await outra.goto(`http://www.site.teste:${porta}/preso`);
      await ate(() => noPainel(outra, a => a.class === 'item'), 10000, 'o item');
      await clicar(outra, porId('fab'), 'o botão do painel');
      await clicar(outra, classe('action'), 'o botão Baixar');
      await ate(async () => JSON.stringify((await noPainel(outra, a => a.class === 'item')).no).includes('recusou o download pelo seu IP normal'), 30000, 'a explicação');
      eq(vistos.filter(v => v.url === '/preso.mp4' && v.proxy), [], 'não tentou pelo proxy escondido');
      await outra.close();
    });

    await teste('Tirar o site da lista volta ao IP normal; a senha não aparece', async () => {
      const outra = await prog.ctx.newPage();
      await outra.goto(`http://www.site.teste:${porta}/da-casa`);
      await clicar(outra, porId('fab'), 'o botão do painel');
      await clicar(outra, porId('gear'), 'a engrenagem');
      await ate(() => noPainel(outra, porId('cfg-proxy')), 8000, 'o campo do proxy');
      const painel = JSON.stringify((await noPainel(outra, porId('settings'))).no);
      ok(painel.includes('site.teste ×'), 'o site marcado aparece nas configurações');
      ok(!painel.includes(senha) && !prog.saida.includes(senha), 'senha à mostra');
      ok(!fs.readFileSync(path.join(dados, 'logs', 'app.log'), 'utf-8').includes(senha), 'senha no registro');
      const chip = a => (a['aria-label'] || '').includes('Voltar a abrir site.teste');
      const { cdp, no } = await ate(() => noPainel(outra, chip), 5000, 'o site na lista');
      await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: no.backendNodeId });
      await clicar(outra, chip, 'o site na lista');
      await ate(() => String(ajustes().proxySites) === 'irmao.teste', 5000, 'o site sair da lista');
      const antes = vistos.length;
      await outra.goto(`http://www.site.teste:${porta}/da-casa`);
      ok(vistos.slice(antes).some(v => v.url === '/da-casa' && !v.proxy), 'deveria ter ido pelo IP normal');
      await outra.close();
    });

    await teste('Bloqueado no primeiro proxy: tenta o segundo sozinho', async () => {
      const outra = await prog.ctx.newPage();
      await outra.goto(`http://www.teimoso.teste:${porta}/video`);
      await outra.waitForFunction(() => document.querySelector('h1') && document.querySelector('h1').textContent === 'liberado', null, { timeout: 25000 });
      const s = ajustes();
      ok(s.proxySites.includes('teimoso.teste') && s.proxyPorSite['teimoso.teste'], 'lembra qual proxy serviu: ' + JSON.stringify(s.proxyPorSite));
      eq(vistos.filter(v => v.host === 'www.teimoso.teste' && v.url === '/video').map(v => v.proxy), ['', '1', '2'], 'direto, primeiro, segundo');
      eq(vistos.filter(v => v.url.endsWith('.mp4') && v.proxy), [], 'vídeo nenhum pelo proxy');
      await outra.close();
    });

    await teste('Verificação numa página genérica: a troca pelo proxy abre o vídeo pedido', async () => {
      const outra = await prog.ctx.newPage();
      await outra.goto(`http://www.perdido.teste:${porta}/video/8123`);
      ok(outra.url().endsWith('/bem-vindo'), 'caiu na página genérica');
      await outra.waitForFunction(() => /video certo/.test(document.querySelector('h1').textContent), null, { timeout: 15000 });
      ok(outra.url().endsWith('/video/8123'), 'no vídeo, e não na capa: ' + outra.url());
      await outra.close();
    });

    await teste('Remover o primeiro proxy no painel: o segundo assume', async () => {
      const outra = await prog.ctx.newPage();
      await outra.goto(`http://outro.teste:${porta}/`);
      await clicar(outra, porId('fab'), 'o botão do painel');
      await clicar(outra, porId('gear'), 'a engrenagem');
      const remover = a => (a['aria-label'] || '').startsWith('Remover http://an');
      const { cdp, no } = await ate(() => noPainel(outra, remover), 8000, 'o botão de remover');
      await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: no.backendNodeId });
      await clicar(outra, remover, 'o botão de remover');
      await ate(() => { const s = ajustes(); return !s.proxy && (s.proxies || []).length === 1 && s.proxies[0].includes(String(portaSegundo)); }, 5000, 'sobrar só o segundo');
      const antes = vistos.length;
      await outra.goto(`http://www.irmao.teste:${porta}/video`);
      eq(vistos.slice(antes).find(v => v.url === '/video').proxy, '2', 'a página sai pelo que ficou');
      await outra.close();
    });
  } finally {
    if (prog) await encerrar(prog);
    for (const s of [site, marcar, segundo]) { s.close(); s.closeAllConnections(); }
  }
}

/** Abas travadas antes de o programa se conectar: o painel tem de aparecer nas outras. */
async function testesConexao({ grupo, teste, ok, eq, TMP }) {
  grupo('Conexão com o navegador');
  const { ensureBrowser, killProcess } = require('../lib/chrome');
  const { listarAbas, abrir } = require('../lib/abas');
  const srv = await servidor(TMP);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dados = path.join(TMP, 'dados-conexao');
  const porta = await portaLivre();
  let prog, chrome;
  try {
    await teste('Uma aba travada não deixa as outras sem painel', async () => {
      const args = ['--headless=new', '--mute-audio'];
      chrome = await ensureBrowser({ port: porta, userDataDir: path.join(dados, 'chrome-profile'), args });
      for (const p of ['/simples?1', '/pergunta', '/laco', '/simples?2']) await abrir(porta, base + p);
      await dormir(1500);
      const t = Date.now();
      prog = await iniciar(dados, { ASTALA_DEBUG_PORT: String(porta) });
      const paginas = prog.ctx.pages().filter(p => p.url().includes('/simples'));
      eq(paginas.length, 2, 'abas saudáveis continuam abertas');
      for (const p of paginas) await ate(() => noPainel(p, porId('fab')), 8000, 'o painel em ' + p.url());
      const urls = (await listarAbas(porta)).map(a => new URL(a.url).pathname).sort();
      ok(urls.includes('/pergunta') && urls.includes('/laco'), 'as travadas voltam no mesmo endereço: ' + urls.join(' '));
      return `conectou em ${Math.round((Date.now() - t) / 1000)}s`;
    });

    await teste('O site não consegue esconder o painel por CSS', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/esconde');
      await clicar(page, porId('fab'), 'o botão do painel');
      await clicar(page, porId('gear'), 'a engrenagem');
      await ate(() => noPainel(page, porId('cfg-proxy')), 8000, 'as configurações');
      await page.goto(base + '/simples?3');
      await page.goBack({ waitUntil: 'commit' });          // vem da cópia guardada: não há outro "load"
      await ate(() => caixa(page, porId('fab')), 8000, 'o painel depois de voltar a página');
    });

    await teste('Na engrenagem, escolher as telas de trabalho e qual fica na frente', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/simples?telas');
      await clicar(page, porId('fab'), 'o botão do painel');
      await clicar(page, porId('gear'), 'a engrenagem');
      const telas = () => { try { return JSON.parse(fs.readFileSync(path.join(prog.dados, 'settings.json'), 'utf-8')).panicoTelas; } catch (e) { return null; } };
      await clicar(page, a => a['aria-label'] === 'Pôr Planilha de custos na frente', 'a estrela da planilha');
      await ate(() => String(telas()) === 'planilha,editor,painel', 8000, 'a planilha na frente').catch(e => { throw new Error(`${e.message}: ${telas()} | ${prog.saida.slice(-700)}`); });
      await ate(() => noPainel(page, a => a['aria-label'] === 'Planilha de custos: na frente'), 8000, 'a estrela acesa');
      await clicar(page, a => a['aria-label'] === 'Pôr E-mail na frente', 'a estrela do e-mail');
      await ate(() => String(telas()) === 'email,planilha,editor,painel', 8000, 'o e-mail na frente').catch(e => { throw new Error(`${e.message}: ${telas()}`); });
    });
  } finally {
    if (prog) await encerrar(prog);
    if (chrome) killProcess(chrome.process);
    srv.close(); srv.closeAllConnections();
  }
}

/** Guias: cada uma com a sua lista, e as anônimas voltando depois de tudo fechar. */
async function testesGuias({ grupo, teste, ok, eq, TMP, ff, ffmpeg }) {
  grupo('Guias');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=5', '-f', 'lavfi', '-i', 'sine=duration=5', '-c:v', 'libx264', '-b:v', '1500k', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', '-movflags', '+faststart', path.join(TMP, 'filme.mp4')]);
  const srv = await servidor(TMP);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dados = path.join(TMP, 'dados-guias'), arquivo = path.join(dados, 'sessions', 'sessions.json');
  let prog;

  const itens = async page => {
    await noPainel(page, porId('fab'));
    const { root } = await page.__cdpTeste.send('DOM.getDocument', { depth: -1, pierce: true });
    return [...JSON.stringify(root).matchAll(/"class","item","data-key","([^"]+)"/g)].map(m => m[1].split('/').pop());
  };
  const lista = async (page, esperada, oque) => ate(async () => String(await itens(page)) === String(esperada), 12000, oque)
    .catch(async e => { throw new Error(`${e.message}. Lista: ${await itens(page)}`); });
  const contexto = async page => {
    const s = await prog.ctx.newCDPSession(page);
    const { targetInfo } = await s.send('Target.getTargetInfo');
    await s.detach();
    return targetInfo.browserContextId;
  };
  const guia = pedaco => prog.ctx.pages().find(p => p.url().includes(pedaco));
  const abrirAnonima = async (...enderecos) => {
    const s = await prog.browser.newBrowserCDPSession();
    const { browserContextId } = await s.send('Target.createBrowserContext', { disposeOnDetach: false });
    for (const [i, url] of enderecos.entries()) await s.send('Target.createTarget', { url, browserContextId, newWindow: i === 0 });
    await s.detach();
  };

  try {
    prog = await iniciar(dados);

    await teste('O painel mostra só as mídias da página aberta naquela guia', async () => {
      const [a, b] = [await prog.ctx.newPage(), await prog.ctx.newPage()];
      await a.goto(base + '/arquivo');
      await b.goto(base + '/simples?b');
      await lista(a, ['filme.mp4'], 'o vídeo na guia dele');
      eq(await itens(b), [], 'a outra guia não mostra o vídeo da primeira');

      await a.goto(base + '/simples?a');
      await lista(a, [], 'a lista esvaziar ao trocar de página');
      await dormir(6500);                                     // passa de uma varredura periódica
      eq(await itens(a), [], 'e continua vazia');

      await a.goBack({ waitUntil: 'commit' });
      await lista(a, ['filme.mp4'], 'o vídeo voltar com o botão Voltar');
      await a.reload();
      await lista(a, ['filme.mp4'], 'o vídeo ser pego de novo ao atualizar');
      await a.close(); await b.close();
    });

    await teste('Trocar de página não derruba o download, que some ao terminar', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/devagar');
      await ate(() => noPainel(page, a => a.class === 'item'), 12000, 'o vídeo');
      await clicar(page, porId('fab'), 'o botão do painel');
      const antes = prog.saida.length;
      await clicar(page, classe('action'), 'o botão Baixar');
      await ate(() => /conexão única/.test(prog.saida.slice(antes)), 8000, 'o download começar');
      await page.goto(base + '/simples?d');
      await lista(page, ['devagar.mp4'], 'o que está baixando continuar à vista');
      ok(!/Salvo: /.test(prog.saida.slice(antes)), 'ainda deveria estar baixando');
      await ate(() => /Salvo: /.test(prog.saida.slice(antes)), 15000, 'o download terminar');
      await lista(page, [], 'a lista ficar só com a página nova');
      await page.close();
    });

    await teste('Guia redirecionada: o botão volta à original, até de página que não abre', async () => {
      const aviso = a => a.id === 'original' && a['data-show'] === '1';
      const voltar = async (page, titulo) => {
        await ate(() => noPainel(page, aviso), 10000, 'o aviso de guia redirecionada');
        ok(JSON.stringify((await noPainel(page, aviso)).no).includes('Voltar para 127.0.0.1'), 'diz para onde volta');
        const antes = (await page.context().newCDPSession(page).then(s => s.send('Page.getNavigationHistory'))).entries;
        ok(!antes.some(e => e.url.includes('/foge')), 'o anúncio tirou a original do histórico');
        await clicar(page, classe('voltar'), 'o botão de voltar');
        await page.waitForFunction(() => document.querySelector('h1') && document.querySelector('h1').textContent === 'original', null, { timeout: 10000 });
        await ate(() => noPainel(page, porId('fab')), 8000, 'o painel na original');
        await dormir(1500);
        ok(!await noPainel(page, aviso), `o aviso some depois de voltar (${titulo})`);
      };
      const page = await prog.ctx.newPage();
      await page.goto(base + '/foge?fora');
      await page.waitForFunction(() => document.title === 'Anuncio', null, { timeout: 8000 });
      await voltar(page, 'anúncio');

      // Link comum clicado pela pessoa não é redirecionamento
      await page.click('#link');
      await page.waitForFunction(() => document.title === 'Simples', null, { timeout: 8000 });
      await dormir(1500);
      ok(!await noPainel(page, aviso), 'sem aviso para link comum');
      await page.close();

      const outra = await prog.ctx.newPage();
      await outra.goto(base + '/foge?morto');
      await ate(() => outra.url().startsWith('chrome-error:') || outra.url().includes('nao-existe'), 10000, 'a página de erro');
      await voltar(outra, 'página que não abre');
      await outra.close();
    });

    await teste('Confirmou a idade e caiu na capa: o botão leva ao vídeo pedido', async () => {
      const aviso = a => a.id === 'original' && a['data-show'] === '1';
      const page = await prog.ctx.newPage();
      await page.goto(base + '/video/8123');
      eq(new URL(page.url()).pathname, '/bem-vindo', 'página genérica');
      await ate(() => noPainel(page, aviso), 10000, 'o aviso já na verificação');
      ok(JSON.stringify((await noPainel(page, aviso)).no).includes('/video/8123'), 'diz qual era a página');
      await page.click('#ok');
      await page.waitForFunction(() => document.title === 'Capa', null, { timeout: 8000 });
      await ate(() => noPainel(page, aviso), 10000, 'o aviso continuar na capa');
      await clicar(page, classe('voltar'), 'o botão de voltar');
      await page.waitForFunction(() => document.title === 'Video', null, { timeout: 8000 });
      eq(new URL(page.url()).pathname, '/video/8123', 'o vídeo que a pessoa abriu');
      await dormir(1500);
      ok(!await noPainel(page, aviso), 'o aviso some');
      await page.close();

      // Link aberto em outra aba: ela redireciona antes de o programa conhecê-la
      await prog.ctx.clearCookies();
      const lista = await prog.ctx.newPage();
      await lista.goto(base + '/simples?lista');
      await lista.evaluate(u => { window.open(u); }, base + '/video/555');
      const nova = await ate(() => guia('/bem-vindo'), 8000, 'a aba nova');
      await ate(() => noPainel(nova, aviso), 10000, 'o aviso na aba nova');
      ok(JSON.stringify((await noPainel(nova, aviso)).no).includes('/video/555'), 'com o vídeo certo');
      await nova.close(); await lista.close();
    });

    await teste('Guia anônima baixa com os cookies dela, e não com os da janela normal', async () => {
      const normal = await prog.ctx.newPage();
      await normal.goto(base + '/conta?normal');
      await abrirAnonima(base + '/conta?anonima', base + '/simples?segunda');
      const page = await ate(() => guia('conta?anonima'), 8000, 'a guia anônima');
      ok(await contexto(page) !== await contexto(normal), 'deveria ser outro perfil');
      const m = ffmpeg.bestStreams(await ffmpeg.probeStreams(await baixarPeloPainel(prog, page, 'VIDEO')));
      ok(m.video && m.audio, 'arquivo inteiro');
      await normal.close();
    });

    await teste('Pânico: reconhece os toques rápidos, também dentro de um quadro, e não o que se escreve', async () => {
      const { AVISO } = require('../lib/panico');
      const page = await prog.ctx.newPage();
      const quantos = () => fs.readFileSync(path.join(dados, 'logs', 'app.log'), 'utf-8').split('toques de pânico').length - 1;
      await page.goto(base + '/simples?panico');
      await ate(() => noPainel(page, porId('fab')), 8000, 'a guia ficar pronta');
      eq(await page.evaluate(a => typeof window[a], AVISO), 'undefined', 'o site não enxerga o gatilho');
      const bater = async (teclas, pausa = 60) => { const antes = quantos(); for (const k of teclas) { await page.keyboard.press(k); await dormir(pausa); } await dormir(250); const deu = quantos() - antes; await dormir(1700); return deu; };
      eq(await bater(['a', 'a', 'a']), 1, 'três vezes a mesma');
      eq(await bater([' ', ' ', ' ']), 1, 'espaço');
      eq(await bater(['j', 'k', 'j', 'k']), 1, 'duas alternadas');
      eq(await bater(['j', 'k', 'j', 'k', 'j'], 350), 1, 'duas alternadas, sem tanta pressa');
      eq(await bater(['ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight']), 1, 'setas alternadas');
      eq(await bater(['j', 'k', 'j']), 0, 'três toques em duas teclas');
      await page.evaluate(() => { document.body.style.height = '9000px'; });
      await page.mouse.move(300, 300);
      const rolar = async (lances, pausa = 90) => { const antes = quantos(); for (const d of lances) { await page.mouse.wheel(0, d); await dormir(pausa); } await dormir(300); const deu = quantos() - antes; await dormir(900); return deu; };
      eq(await rolar([-120, 120, -120, 120, -120, 120]), 1, 'roda: cima e baixo 3 vezes');
      eq(await rolar([120, 120, -120, -120, 120, 120, -120, -120, 120, 120, -120]), 1, 'roda: começando por baixo, com vários dentes');
      eq(await rolar([120, 120, 120, 120, 120, 120, 120, 120]), 0, 'roda: numa direção só');
      eq(await rolar([120, 120, -120, 120]), 0, 'roda: ajustando a posição');
      eq(await rolar([120, -120, 120, -120, 120, -120], 650), 0, 'roda: devagar');
      const mao = async (teclas, pausa = 0) => { const antes = quantos(); for (const k of teclas) { await page.keyboard.down(k); if (pausa) await dormir(pausa); } for (const k of teclas) await page.keyboard.up(k); await dormir(300); const deu = quantos() - antes; await dormir(900); return deu; };
      eq(await mao(['d', 'h', 'Shift', 'r', 'z']), 1, 'mão batida no teclado');
      eq(await mao(['d', 'h', 'r']), 1, 'três teclas já bastam');
      eq(await mao(['d', 'h']), 0, 'duas não');
      eq(await mao(['q', 'w', 'e', 'a', 's', 'd', 'z', 'x']), 1, 'mão cheia: dispara uma vez só');
      eq(await mao(['c', 'a', 's', 'o', 'n'], 70), 0, 'digitação rápida, com teclas emendadas');
      eq(await mao(['Control', 'Shift', 'y']), 0, 'atalho com três teclas');
      const sobrepostas = quantos();                           // a segunda desce antes de a primeira subir
      await page.keyboard.down('f');
      for (const [desce, sobe] of [['j', 'f'], ['f', 'j'], ['j', 'f']]) { await page.keyboard.down(desce); await dormir(25); await page.keyboard.up(sobe); await dormir(25); }
      await page.keyboard.up('j'); await dormir(1700);
      eq(quantos() - sobrepostas, 1, 'teclas sobrepostas');
      eq(await bater(['a', 'a']), 0, 'duas vezes só');
      eq(await bater(['a', 'a', 'a'], 400), 1, 'sem tanta pressa');
      eq(await bater(['a', 'a', 'a'], 700), 0, 'devagar');
      eq(await bater(['a', 'a', 's', 'a']), 1, 'esbarrando em outra');
      eq(await bater(['j', 'k', 'k', 'j', 'k']), 1, 'o par fora de ordem');
      eq(await bater(['Control', 'Control', 'Control']), 1, 'Ctrl sozinho');
      eq(await bater(['Control+c', 'Control+c', 'Control+c']), 0, 'copiar três vezes');
      await clicar(page, porId('fab'), 'o botão do painel');
      eq(await bater(['a', 'a', 'a']), 1, 'depois de clicar no painel do programa');
      eq(await bater(['ArrowRight', 'ArrowRight', 'ArrowRight']), 0, 'pular o vídeo');
      eq(await bater(['a', 'b', 'c', 'a', 'b', 'c']), 0, 'teclas variadas');
      await page.keyboard.down('a'); for (let i = 0; i < 5; i++) await page.keyboard.down('a'); await page.keyboard.up('a'); await dormir(300);
      const contados = quantos();
      await page.evaluate(u => { document.body.innerHTML = '<input id="i"><iframe id="q" width="300" height="200" src="' + u + '"></iframe>'; }, base.replace('127.0.0.1', 'localhost') + '/simples?q');
      await page.click('#i');
      eq(await bater(['k', 'k', 'k']), 0, 'escrevendo kkk');
      eq(await bater(['Escape', 'Escape', 'Escape']), 1, 'Esc dentro de um campo');
      eq(await mao(['d', 'h', 'r']), 1, 'mão no teclado dentro de um campo');
      eq(await mao(['c', 'a', 's', 'o', 'n'], 45), 0, 'digitação muito rápida num campo');
      eq(contados, 16, 'segurar a tecla não conta');
      await dormir(800); await page.mouse.click(...await page.evaluate(() => { const c = document.getElementById('q').getBoundingClientRect(); return [c.x + 100, c.y + 100]; }));
      eq(await bater(['x', 'x', 'x']), 1, 'com o foco num quadro de outro site');
      await page.close();
    });

    await teste('Ajustes do pânico: gravados no treino, valem na hora com o programa aberto', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/simples?ajustes');
      await ate(() => noPainel(page, porId('fab')), 8000, 'a guia ficar pronta');
      const quantos = () => fs.readFileSync(path.join(dados, 'logs', 'app.log'), 'utf-8').split('toques de pânico').length - 1;
      const bater = async (teclas, pausa = 60) => { const antes = quantos(); for (const k of teclas) { await page.keyboard.press(k); await dormir(pausa); } await dormir(300); const deu = quantos() - antes; await dormir(1300); return deu; };
      const { spawn: abrir } = require('child_process');
      const t = abrir(process.execPath, ['treino.js', '--servir', '--so-endereco'], { cwd: RAIZ, env: { ...process.env, ASTALA_DATA_DIR: dados }, stdio: ['ignore', 'pipe', 'ignore'] });
      const treino = await prog.ctx.newPage();
      try {
        const url = await new Promise(r => t.stdout.once('data', d => r(String(d).trim())));
        await treino.goto(url);
        eq((await fetch(new URL('/salvar', url), { method: 'POST', body: '{}' })).status, 404, 'sem o endereço sorteado ninguém grava');
        const mexer = async (k, v) => { await treino.evaluate(([k, v]) => { const i = document.querySelector(`[data-k="${k}"]`); if (i.type === 'checkbox') i.checked = v; else i.value = v; i.oninput(); }, [k, v]); };
        await mexer('duas', false); await mexer('umaToques', 5); await mexer('umaPausa', 200);
        await ate(() => prog.saida.includes('ajustados no treino'), 8000, 'o programa perceber');
        await dormir(300); await page.bringToFront();
        eq(await bater(['j', 'k', 'j', 'k', 'j', 'k']), 0, 'duas alternadas, desligado');
        eq(await bater(['f', 'f', 'f']), 0, 'três toques não bastam mais');
        eq(await bater(['f', 'f', 'f', 'f', 'f']), 1, 'cinco bastam');
        eq(await bater(['f', 'f', 'f', 'f', 'f'], 260), 0, 'devagar para o novo limite');
        // Página engasgada entre um toque e outro: vale o horário do toque
      const engasgo = quantos();
      const cru = await prog.ctx.newCDPSession(page), indo = [];
      await page.evaluate(() => { setTimeout(() => { const t = Date.now(); while (Date.now() - t < 900); }, 50); });
      await dormir(120);
      for (let i = 0; i < 5; i++) {
        for (const type of ['keyDown', 'keyUp']) indo.push(cru.send('Input.dispatchKeyEvent', { type, key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 }));
        await dormir(80);
      }
      await Promise.all(indo); await dormir(1500);
      eq(quantos() - engasgo, 1, 'com a página engasgada');
      await page.reload(); await dormir(800);
        eq(await bater(['f', 'f', 'f']), 0, 'continua valendo depois de atualizar');
        await treino.bringToFront(); await treino.click('[data-n="normal"]'); await mexer('duas', true);
        await ate(() => prog.saida.split('ajustados no treino').length > 2, 8000, 'o programa perceber de novo');
        await dormir(300); await page.bringToFront();
        eq(await bater(['f', 'f', 'f']), 1, 'de volta ao normal');
      } finally { t.kill(); await treino.close(); await page.close(); }
    });

    await teste('Sessão reaberta: cada aba só carrega quando é ativada', async () => {
      const outros = path.join(TMP, 'dados-espera'), pedidos = [];
      fs.mkdirSync(path.join(outros, 'sessions'), { recursive: true });
      const ouvir = req => { if (/espera\d/.test(req.url)) pedidos.push(req.url.slice(-7)); };
      srv.on('request', ouvir);
      fs.writeFileSync(path.join(outros, 'sessions', 'sessions.json'), JSON.stringify([{ id: 'esp', name: 'Espera', createdAt: 1, updatedAt: 1, tabCount: 4, mediaCount: 0,
        windows: [{ tabs: [1, 2].map(n => ({ url: base + '/simples?espera' + n, title: 'Aba ' + n })) }, { anonima: true, tabs: [3, 4].map(n => ({ url: base + '/simples?espera' + n, title: 'Aba ' + n })) }] }]));
      const p2 = await iniciar(outros);
      try {
        const page = await p2.ctx.newPage();
        await page.setViewportSize({ width: 1300, height: 850 });
        await page.goto(base + '/csp');
        await clicar(page, porId('fab'), 'o botão do painel');
        await clicar(page, porId('tabs'), 'o botão de sessões');
        await clicar(page, a => a['data-id'] === 'esp', 'a sessão');
        await clicar(page, classe('restaurar'), 'o botão de reabrir');
        const aba = n => p2.ctx.pages().find(p => p.url().endsWith('espera' + n));
        for (const n of [1, 2, 3, 4]) await ate(() => aba(n), 12000, 'a aba ' + n);
        await dormir(2500);
        eq([...new Set(pedidos)], ['espera3'], 'só a que ficou à vista, na janela anônima, foi pedida ao site');
        eq(await aba(1).title(), 'Aba 1', 'com o título de antes');
        const s = await p2.browser.newBrowserCDPSession();
        const { targetInfos } = await s.send('Target.getTargets');
        await s.send('Target.activateTarget', { targetId: targetInfos.find(t => t.url.endsWith('espera2')).targetId });
        await ate(async () => await aba(2).title().catch(() => '') === 'Simples', 8000, 'a aba ativada carregar');
        await ate(() => noPainel(aba(2), porId('fab')), 8000, 'o painel nela');
        eq([...new Set(pedidos)], ['espera3', 'espera2'], 'as outras seguem em espera');
      } finally { srv.off('request', ouvir); await encerrar(p2); }
    });

    await teste('Queda sem aviso: as guias viram uma sessão "Recuperada", com as anônimas marcadas', async () => {
      const retrato = path.join(dados, 'sessions', 'abertas.json');
      await ate(() => fs.existsSync(retrato) && fs.readFileSync(retrato, 'utf-8').includes('conta?anonima'), 12000, 'as guias abertas irem para o disco');
      prog.app.kill('SIGKILL');                               // morre sem salvar nada, como numa queda de luz
      await prog.saiu;
      const s = await prog.browser.newBrowserCDPSession();
      s.send('Browser.close').catch(() => {});
      await dormir(2500);
      ok(fs.existsSync(retrato), 'o retrato sobrevive');

      prog = await iniciar(dados);
      const lista = JSON.parse(fs.readFileSync(arquivo, 'utf-8')).filter(x => x.name.startsWith('Recuperada'));
      eq(lista.length, 1, 'sessões recuperadas');
      ok(lista[0].windows.some(j => j.anonima && j.tabs.some(t => t.url.includes('conta?anonima'))), 'a janela anônima continua marcada');
      await encerrar(prog);
      prog = await iniciar(dados);
      eq(JSON.parse(fs.readFileSync(arquivo, 'utf-8')).filter(x => x.name.startsWith('Recuperada')).length, 1, 'fechamento normal não cria outra');
    });

    await teste('Guias carregando sem parar não impedem o retrato', async () => {
      const page = await prog.ctx.newPage();
      const fim = Date.now() + 5000;
      for (let i = 0; Date.now() < fim; i++) { await page.goto(base + '/simples?giro' + i); await dormir(300); }
      const s = await prog.browser.newBrowserCDPSession();
      s.send('Browser.close').catch(() => {});
      await ate(() => prog.saida.includes('Sessão salva: "Automática'), 10000, 'a sessão ser salva sozinha');
      ok(fs.readFileSync(arquivo, 'utf-8').includes('?giro'), 'a guia que não parava de carregar está na sessão');
      await encerrar(prog);
      prog = await iniciar(dados);
      await abrirAnonima(base + '/conta?anonima', base + '/simples?segunda');
      await ate(() => guia('simples?segunda'), 8000, 'as guias anônimas de novo');
    });

    await teste('Fechou tudo: a sessão salva traz as anônimas de volta como anônimas', async () => {
      // Uma guia acabou de fechar: o programa espera 5 s para saber se é o navegador
      // inteiro saindo, e só então tira o retrato novo
      await dormir(7500);
      const s = await prog.browser.newBrowserCDPSession();
      s.send('Browser.close').catch(() => {});                // a pessoa fecha o navegador
      await ate(() => prog.saida.includes('Sessão salva: "Automática'), 10000, 'a sessão ser salva sozinha');
      await encerrar(prog);
      const salva = JSON.parse(fs.readFileSync(arquivo, 'utf-8')).find(x => x.name.startsWith('Automática') && x.windows.some(j => j.anonima)) || { windows: [] };
      const anonimas = salva.windows.filter(j => j.anonima);
      // Abertas quase juntas, a ordem entre as duas pode variar
      eq(anonimas.map(j => j.tabs.map(t => t.url).sort()), [[base + '/conta?anonima', base + '/simples?segunda']], 'janela anônima marcada na sessão');

      prog = await iniciar(dados);
      const comum = await prog.ctx.newPage();
      await comum.setViewportSize({ width: 1300, height: 850 });     // estreita, a tela mostra lista ou prévia, não as duas
      await comum.goto(base + '/simples?comum');
      eq(prog.ctx.pages().filter(p => /anonima|segunda/.test(p.url())).length, 0, 'nada volta sem pedir');
      await clicar(comum, porId('fab'), 'o botão do painel');
      await clicar(comum, porId('tabs'), 'o botão de sessões');
      const daSessao = a => a['data-id'] === salva.id;
      await ate(() => noPainel(comum, daSessao), 8000, 'a sessão na lista');
      await clicar(comum, daSessao, 'a sessão');
      await ate(async () => { const d = await noPainel(comum, porId('sess-detalhe')); return d && JSON.stringify(d.no).includes('anônima · 2'); }, 8000, 'a prévia dizer que a janela é anônima');
      await clicar(comum, classe('restaurar'), 'o botão de reabrir');
      const [um, dois] = [await ate(() => guia('conta?anonima'), 10000, 'a primeira voltar'), await ate(() => guia('simples?segunda'), 10000, 'a segunda voltar')];
      const [c1, c2, c0] = [await contexto(um), await contexto(dois), await contexto(comum)];
      ok(c1 === c2 && c1 !== c0, 'as duas na mesma janela anônima');
      await ate(() => noPainel(um, porId('fab')), 8000, 'o painel na guia anônima');
      eq(prog.ctx.pages().filter(p => p.url().includes('conta?anonima')).length, 1, 'sem repetir');

      // Fechar a janela anônima joga fora os cookies dela, como no Chrome
      await um.close(); await dois.close();
      const s2 = await prog.browser.newBrowserCDPSession();
      await ate(async () => !(await s2.send('Target.getBrowserContexts')).browserContextIds.length, 8000, 'o perfil anônimo ser descartado');
    });
  } finally {
    if (prog) await encerrar(prog);
    srv.close(); srv.closeAllConnections();
  }
}

async function testesNavegador({ grupo, teste, ok, eq, TMP, ff, ffmpeg }) {
  grupo('Navegador (ponta a ponta)');

  const frag = ['-movflags', 'frag_keyframe+empty_moov+default_base_moof'];
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=8', '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.0',
      '-pix_fmt', 'yuv420p', '-g', '25', '-b:v', '1500k', ...frag, path.join(TMP, 'video.mp4')]);
  ff(['-f', 'lavfi', '-i', 'sine=duration=8', '-c:a', 'aac', ...frag, '-frag_duration', '1000000', path.join(TMP, 'audio.mp4')]);
  ff(['-i', path.join(TMP, 'video.mp4'), '-i', path.join(TMP, 'audio.mp4'), '-c', 'copy', '-movflags', '+faststart', path.join(TMP, 'filme.mp4')]);

  // O ffmpeg grava o arquivo de inicialização ao lado da playlist só se ela for relativa
  const daqui = process.cwd();
  process.chdir(TMP);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=5:duration=64', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '12', '-g', '40', '-pix_fmt', 'yuv420p',
      '-f', 'hls', '-hls_time', '8', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'tubo-init.mp4',
      '-hls_segment_filename', 'tubo-%d.mp4', 'tubo-v.m3u8']);
  process.chdir(daqui);
  ff(['-f', 'lavfi', '-i', 'sine=duration=20', '-b:a', '128k', path.join(TMP, 'musica.mp3')]);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=300x200:rate=1:duration=1', '-frames:v', '1', path.join(TMP, 'base.png')]);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5:duration=1', path.join(TMP, 'base.gif')]);

  const dados = path.join(TMP, 'dados-navegador');
  const arqSessoes = path.join(dados, 'sessions', 'sessions.json');
  fs.mkdirSync(path.dirname(arqSessoes), { recursive: true });
  fs.writeFileSync(arqSessoes, JSON.stringify([{
    id: 'abc', name: 'Sessao secreta', createdAt: 1, updatedAt: 1, tabCount: 1, mediaCount: 0,
    windows: [{ tabs: [{ url: 'https://segredo.com/', title: 'Segredo' }] }],
  }]));
  const sessoes = () => JSON.parse(fs.readFileSync(arqSessoes, 'utf-8'));

  const srv = await servidor(TMP);
  const base = `http://127.0.0.1:${srv.address().port}`;
  let prog;

  const conferirMidia = async (arquivo, s) => {
    const m = ffmpeg.bestStreams(await ffmpeg.probeStreams(arquivo));
    ok(m && m.video, 'sem vídeo');
    ok(m.audio, 'saiu mudo');
    ok(Math.abs(m.duration - s) < 0.7, `duração ${m.duration}, esperado ~${s}s`);
    return `${m.duration.toFixed(1)}s com áudio`;
  };

  try {
    prog = await iniciar(dados);

    await teste('Um site não lê o painel nem manda ordens', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/hostil');
      await clicar(page, porId('fab'), 'o botão do painel');
      await clicar(page, porId('tabs'), 'o botão de sessões');
      await ate(async () => {
        const a = await noPainel(page, porId('sess-lista'));
        return a && JSON.stringify(a.no).includes('Sessao secreta');
      }, 8000, 'a lista de sessões aparecer para o usuário');

      const visto = await page.evaluate(() => {
        const h = document.getElementById('vdl-host');
        return {
          raiz: Boolean(h && h.shadowRoot), roubado: Boolean(window.roubado), fila: typeof window._pdl,
          extras: h ? Object.keys(h).length : 0, texto: document.documentElement.innerText.includes('Sessao secreta'),
        };
      });
      eq(visto, { raiz: false, roubado: false, fila: 'undefined', extras: 0, texto: false });
      await page.close();
    });

    await teste('Painel com estilo mesmo sob CSP e Trusted Types', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/csp');
      const c = await ate(() => caixa(page, porId('fab')), 8000, 'o botão do painel');
      ok(c.w >= 40 && c.w <= 70 && c.h >= 40, `botão com ${c.w}x${c.h}: o CSS não entrou`);
      await page.close();
      return `botão ${c.w}x${c.h}`;
    });

    await teste('MP4 da página: detecta, baixa e confere', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/arquivo');
      const arquivo = await baixarPeloPainel(prog, page, 'VIDEO');
      ok(fs.readFileSync(arquivo).equals(fs.readFileSync(path.join(TMP, 'filme.mp4'))), 'conteúdo diferente do original');
      await page.close();
    });

    await teste('Site de vídeo: acha o link no JSON e tira anúncio e pedaços da frente', async () => {
      const page = await prog.ctx.newPage();
      const antes = prog.saida.length;
      await page.goto(base + '/tubo');
      await page.waitForFunction(() => window.pronto);
      ok(fs.statSync(path.join(TMP, 'tubo-1.mp4')).size > 110 * 1024, 'o pedaço precisa passar do tamanho mínimo para o teste valer');
      const chaves = async () => {
        const grupo = await noPainel(page, porId('grupo-outros'));
        const dentro = grupo ? JSON.stringify(grupo.no) : '';
        const cdp = page.__cdpTeste;
        const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
        const todas = [...JSON.stringify(root).matchAll(/"class","item","data-key","([^"]+)"/g)].map(m => m[1]);
        return { principais: todas.filter(k => !dentro.includes(k)), outros: todas.filter(k => dentro.includes(k)) };
      };
      const c = await ate(async () => { const x = await chaves(); return x.outros.length ? x : null; }, 10000, 'o anúncio ir para o grupo recolhido');
      await dormir(1500);
      const { principais, outros } = await chaves();
      ok(c && principais.length === 1 && principais[0].includes('_TPL_'), `lista principal: ${principais.join(' , ')}`);
      ok(outros.length === 1 && outros[0].includes('anuncio=1'), `grupo recolhido: ${outros.join(' , ')}`);
      // Nem por um instante: cada entrada na lista também mostra um aviso na tela
      const vistos = (prog.saida.slice(antes).match(/🎬 VIDEO/g) || []).length;
      eq(vistos, 1, 'vídeos anunciados (só o do iframe de anúncio; pedaço não conta)');
      const arquivo = await baixarPeloPainel(prog, page, 'HLS');
      const m = ffmpeg.bestStreams(await ffmpeg.probeStreams(arquivo));
      ok(Math.abs(m.duration - 64) < 1, `duração ${m.duration}`);
      await page.close();
      return `${m.duration.toFixed(0)}s`;
    });

    await teste('MediaSource: vídeo e áudio separados, iniciado antes do load', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/mse');
      await page.waitForFunction(() => window.pronto);
      const arquivo = await baixarPeloPainel(prog, page, 'MSE');
      await page.close();
      return conferirMidia(arquivo, 8);
    });

    await teste('Atualizar a lista no meio de um clique não perde o clique', async () => {
      // Num navegador à parte, sem o programa: aqui o teste precisa controlar a hora
      // exata do redesenho
      const avulso = await chromium.launch({ executablePath: require('../lib/chrome').findBrowser().path, headless: true });
      const quadro = await avulso.newPage();
      const ui = require('../lib/ui');
      const lista = n => ({ busy: false, videos: [{ key: 'k', title: 't', kind: 'MSE', state: 'idle', size: `${n} MB` }] });
      await quadro.evaluate(ui.installQueue, ui.QUEUE);
      await quadro.evaluate(ui.buildUI, { style: ui.STYLE, queue: ui.QUEUE, icons: ui.ICONS, kindIcons: ui.KIND_ICONS });
      await quadro.evaluate(ui.renderList, lista(1));
      const centro = sel => quadro.evaluate(s => {
        const r = document.getElementById('vdl-host').__raiz.querySelector(s).getBoundingClientRect();
        return [r.x + r.width / 2, r.y + r.height / 2];
      }, sel);
      await quadro.mouse.click(...await centro('#fab'));
      await dormir(300);
      await quadro.mouse.move(...await centro('.action'));
      await quadro.mouse.down();
      eq(await quadro.evaluate(ui.renderList, lista(2)), 'ocupado', 'não pode recriar o botão apertado');
      await quadro.mouse.up();
      await dormir(50);
      eq((await quadro.evaluate(ui.drainQueue, ui.QUEUE)).map(a => a.action), ['download'], 'o clique se perdeu');
      eq(await quadro.evaluate(ui.renderList, lista(3)), true, 'depois do clique volta a atualizar');
      await avulso.close();
    });

    await teste('Tira borrados e popups, e deixa o que é da página', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/sujo');
      const ver = () => page.evaluate(() => {
        const e = id => document.getElementById(id), filtro = id => getComputedStyle(e(id)).filter, some = id => !e(id) || getComputedStyle(e(id)).display === 'none';
        return {
          borrados: ['foto', 'moldura', 'svg'].filter(id => /blur|url/.test(filtro(id))).concat(getComputedStyle(e('placa')).backdropFilter === 'none' ? [] : ['placa'])
            .concat(/none/.test(getComputedStyle(e('pseudo'), '::after').backdropFilter) ? [] : ['pseudo']),
          brilho: filtro('foto'), fundo: filtro('fundo'),
          naFrente: ['noticias', 'biscoito', 'armadilha', 'tardio'].filter(id => !some(id)), tardio: Boolean(e('tardio')),
          topo: !some('topo'), rola: (() => { scrollTo(0, 300); const y = scrollY; scrollTo(0, 0); return y > 100; })(), inerte: e('conteudo').hasAttribute('inert'),
        };
      });
      await ate(async () => { const v = await ver(); return v.tardio && !v.naFrente.length && !v.borrados.length; }, 8000, 'a página ficar limpa').catch(async e => { throw new Error(e.message + ' ' + JSON.stringify(await ver())); });
      const v = await ver();
      eq(v.brilho, 'brightness(1.2)', 'só o borrado sai do filtro');
      ok(/blur/.test(v.fundo), 'a capa borrada atrás do vídeo é enfeite, fica');
      ok(v.topo && v.rola && !v.inerte, 'menu do topo no lugar, página rolando e respondendo: ' + JSON.stringify(v));

      // O que a própria pessoa abre não é popup
      await page.evaluate(() => document.getElementById('abrir').scrollIntoView({ block: 'center' }));
      const c = await page.locator('#abrir').boundingBox();
      await page.mouse.click(c.x + c.width / 2, c.y + c.height / 2);
      await dormir(2200);
      ok(await page.evaluate(() => { const m = document.getElementById('menu'); return m && getComputedStyle(m).display !== 'none'; }), 'o menu aberto por clique sumiu');
      await page.close();
    });

    await teste('Link de fachada no código da página não ocupa lugar na lista', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/fachada');
      const itens = async () => {
        await noPainel(page, porId('fab'));
        const { root } = await page.__cdpTeste.send('DOM.getDocument', { depth: -1, pierce: true });
        return [...JSON.stringify(root).matchAll(/"class","item","data-key","([^"]+)"/g)].map(m => m[1].split('/').pop());
      };
      await ate(async () => String(await itens()) === 'filme.mp4', 10000, 'só o vídeo de verdade').catch(async e => { throw new Error(e.message + ': ' + await itens()); });
      await page.close();
    });

    await teste('Servidor que confere os cabeçalhos do Chrome: baixa, tocado ou não', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/hospedado');
      await ate(async () => { const g = await noPainel(page, porId('grupo-outros')); return g && JSON.stringify(g.no).includes('pagina-do-arquivo.mp4'); }, 12000, 'o link que não é vídeo ir para o grupo recolhido');
      await ate(() => noPainel(page, a => a.class === 'item' && (a['data-key'] || '').includes('/exigente.mp4')), 12000, 'o vídeo do quadro');
      await conferirMidia(await baixarPeloPainel(prog, page, 'VIDEO'), 8);
      await page.goto(base + '/so-link');
      const antes = prog.saida.length;
      await ate(() => noPainel(page, a => a.class === 'item' && (a['data-key'] || '').includes('nunca-tocado')), 12000, 'o link nunca tocado');
      await clicar(page, porId('fab'), 'o botão do painel');
      await clicar(page, a => classe('action')(a) && (a['data-key'] || '').includes('nunca-tocado'), 'o botão Baixar');
      await ate(() => /Salvo: |\[ERRO/.test(prog.saida.slice(antes)), 20000, 'o download terminar');
      ok(/Salvo: /.test(prog.saida.slice(antes)), 'deveria ter baixado: ' + prog.saida.slice(antes).slice(-300));
      await page.close();
    });

    await teste('Verificação exigida e conferência de robô ficam na tela', async () => {
      const [a, b] = [await prog.ctx.newPage(), await prog.ctx.newPage()];
      await Promise.all([a.goto(base + '/exigida'), b.goto(base + '/robo')]);
      await dormir(2500);
      for (const p of [a, b]) ok(await p.evaluate(() => getComputedStyle(document.getElementById('tela')).display !== 'none'), 'a tela sumiu em ' + p.url());
      ok(/blur/.test(await a.evaluate(() => getComputedStyle(document.getElementById('foto')).filter)), 'enquanto o site espera a verificação, nada muda');
      await a.close(); await b.close();
    });

    await teste('Navegar tira da lista o que era do documento anterior', async () => {
      const page = await prog.ctx.newPage();
      const item = () => noPainel(page, a => (a['data-key'] || '').includes('|MSE|'));
      await page.goto(base + '/mse');
      await ate(item, 15000, 'o item MSE no painel');
      await page.goto(base + '/csp');
      await ate(() => noPainel(page, porId('empty')), 8000, 'a lista ficar vazia');
      ok(!await item(), 'o item do documento anterior continua lá');
      await page.close();
    });

    await teste('MediaSource dentro de um iframe de outra origem', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/moldura');
      await ate(() => page.frames().length > 1 && page.frames()[1].evaluate(() => window.pronto).catch(() => false), 10000, 'o player do iframe');
      const arquivo = await baixarPeloPainel(prog, page, 'MSE');
      await page.close();
      return conferirMidia(arquivo, 8);
    });

    await teste('Vídeo e áudio montados em JavaScript (blob: e WebAudio)', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/blob');
      await page.waitForFunction(() => window.pronto);
      const video = await baixarPeloPainel(prog, page, 'VIDEO');
      ok(fs.readFileSync(video).equals(fs.readFileSync(path.join(TMP, 'filme.mp4'))), 'vídeo diferente do original');
      await clicar(page, porId('close'), 'fechar o painel');
      const audio = await baixarPeloPainel(prog, page, 'AUDIO');
      ok(audio.endsWith('.mp3'), `extensão errada: ${path.basename(audio)}`);
      ok(fs.readFileSync(audio).equals(fs.readFileSync(path.join(TMP, 'musica.mp3'))), 'áudio diferente do original');
      await page.close();
    });

    await teste('Transmissão ao vivo: grava enquanto toca e salva ao encerrar', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/aovivo');
      await ate(() => noPainel(page, a => a.class === 'item' && (a['data-key'] || '').includes('|REC|')), 10000, 'o item ao vivo');
      await clicar(page, porId('fab'), 'o botão do painel');
      const antes = prog.saida.length;
      await clicar(page, a => classe('action')(a) && (a['data-key'] || '').includes('|REC|'), 'o botão Gravar');
      await ate(() => /Gravando/.test(prog.saida.slice(antes)), 8000, 'a gravação começar');
      await dormir(4000);
      await clicar(page, a => classe('cancel')(a) && (a['data-key'] || '').includes('|REC|'), 'o botão de encerrar');
      await ate(() => /Salvo: |\[ERRO/.test(prog.saida.slice(antes)), 20000, 'a gravação ser salva');
      const m = prog.saida.slice(antes).match(/Salvo: (.+?)(\x1b|\r|\n)/);
      ok(m, 'gravação falhou: ' + prog.saida.slice(antes));
      const best = ffmpeg.bestStreams(await ffmpeg.probeStreams(m[1].trim()));
      ok(best && best.video && best.audio, 'faltou vídeo ou áudio');
      ok(best.duration > 2.5 && best.duration < 8, `duração ${best.duration}`);
      await page.close();
      return `${best.duration.toFixed(1)}s com áudio`;
    });

    await teste('Imagens: acha de todos os jeitos e baixa em lote', async () => {
      const page = await prog.ctx.newPage();
      await page.goto(base + '/galeria');
      await page.waitForFunction(() => document.getElementById('b').naturalWidth > 0);
      await clicar(page, porId('fab'), 'o botão do painel');
      await clicar(page, porId('imgs'), 'o botão de imagens');
      await ate(() => noPainel(page, a => a.class === 'img'), 10000, 'as miniaturas');
      const antes = prog.saida.length;
      await clicar(page, porId('img-baixar'), 'o botão Baixar todas');
      await ate(() => /imagem\(ns\) salva\(s\)|\[ERRO/.test(prog.saida.slice(antes)), 20000, 'as imagens baixarem');

      const pasta = path.join(dados, 'downloads', 'Imagens - Galeria');
      const nomes = fs.readdirSync(pasta).sort();
      const esperadas = ['simples.png', 'animada.gif', 'grande.png', 'preguicosa.png', 'ampliada.png', 'miniatura.png', 'unica.png',
        'fundo.png', 'destaque.png', 'no-iframe.png', 'embrulhada.png', 'desenho.png', 'vetor.svg'];
      const faltam = esperadas.filter(n => !nomes.includes(n));
      ok(!faltam.length, `faltaram ${faltam.join(', ')}. Vieram: ${nomes.join(', ')}. ${prog.saida.slice(antes)}`);
      ok(!nomes.includes('pixel.gif'), 'pixel de rastreamento não é imagem');
      ok(!nomes.includes('pequena.png'), 'da responsiva só interessa a versão maior');
      ok(fs.readFileSync(path.join(pasta, 'unica.png')).toString('latin1').endsWith('unica.png'), 'link de uso único deveria sair do cache do navegador');
      await page.close();
      return `${nomes.length} imagens`;
    });

    await teste('Fechar o navegador salva as abas sozinho', async () => {
      for (const u of ['/csp?aba=1', '/csp?aba=2']) await (await prog.ctx.newPage()).goto(base + u);
      await dormir(2500);                       // tempo do retrato periódico
      const cdp = await prog.browser.newBrowserCDPSession();
      cdp.send('Browser.close').catch(() => {});
      const auto = await ate(() => sessoes().find(s => s.auto), 10000, 'a sessão automática');
      const urls = auto.windows.flatMap(j => j.tabs.map(t => t.url));
      ok(urls.includes(base + '/csp?aba=1') && urls.includes(base + '/csp?aba=2'), `abas salvas: ${urls.join(', ')}`);
      return `${auto.tabCount} abas`;
    });
    await encerrar(prog);

    // Faz o que o computador faz ao dormir: derruba as ligações, com o navegador ainda aberto
    const corte = path.join(dados, 'corte.js');
    fs.writeFileSync(corte, `process.on('message', m => { if (m !== 'cortar') return;
      for (const h of process._getActiveHandles()) if (h.remotePort === +process.env.ASTALA_DEBUG_PORT) h.destroy(); });`);
    const comCorte = { NODE_OPTIONS: `--require "${corte.replace(/\\/g, '/')}"` };

    await teste('A ligação cai e o navegador não: religa sozinho, e continua detectando', async () => {
      prog = await iniciar(dados, comCorte);
      const antes = sessoes().length;
      const velha = await prog.ctx.newPage();
      await velha.goto(base + '/csp?aba=9');
      prog.app.send('cortar');
      await ate(() => /foi refeita/.test(prog.saida), 15000, 'religar');
      await ate(() => (prog.saida.match(/Navegador pronto/g) || []).length === 2, 15000, 'ficar pronto de novo');
      ok(!/Navegador fechado/.test(prog.saida), 'disse que o navegador fechou');
      ok(!velha.isClosed(), 'a aba deveria continuar aberta');
      eq(sessoes().length, antes, 'não é um fechamento: nenhuma sessão salva');
      const nova = await prog.ctx.newPage();
      await nova.goto(base + '/csp?aba=10');
    });

    await teste('Abrir o programa de novo, com ele já aberto e sem navegador, abre o navegador', async () => {
      const cdp = await prog.browser.newBrowserCDPSession();
      cdp.send('Browser.close').catch(() => {});
      await ate(() => /Navegador fechado/.test(prog.saida), 15000, 'o navegador fechar');
      prog.app.stdin.write('mostrar\n');          // o que o grabanything.exe manda ao ser aberto de novo
      await ate(() => (prog.saida.match(/Navegador pronto/g) || []).length === 3, 25000, 'o navegador abrir');
      prog.browser = await require('playwright').chromium.connectOverCDP(`http://127.0.0.1:${prog.porta}`);
      prog.ctx = prog.browser.contexts()[0];
    });

    await teste('Sair logo depois da queda fecha o navegador do mesmo jeito', async () => {
      prog.app.send('cortar');
      await dormir(100);
      prog.app.send('shutdown');
      eq(await Promise.race([prog.saiu, dormir(20000).then(() => 'não saiu')]), 0, 'código de saída');
      ok(!prog.browser.isConnected(), 'o navegador ficou aberto');
    });

    await teste('Encerrar o programa salva as abas e fecha o Chrome direito', async () => {
      prog = await iniciar(dados);
      await (await prog.ctx.newPage()).goto(base + '/csp?aba=3');
      prog.app.send('shutdown');
      eq(await Promise.race([prog.saiu, dormir(20000).then(() => 'não saiu')]), 0, 'código de saída');
      ok(sessoes().some(s => s.auto && s.windows.some(j => j.tabs.some(t => t.url.endsWith('aba=3')))), 'aba não foi salva');
      const pref = JSON.parse(fs.readFileSync(path.join(dados, 'chrome-profile', 'Default', 'Preferences'), 'utf-8'));
      eq(pref.profile.exit_type, 'Normal', 'o Chrome registrou uma queda');
      ok(!/\[ERRO/.test(prog.saida), 'houve erro no log: ' + prog.saida);
    });
  } finally {
    if (prog) await encerrar(prog).catch(() => {});
    srv.closeAllConnections();
    srv.close();
  }
}

module.exports = { testesNavegador, testesProxyNavegador, testesConexao, testesGuias };
