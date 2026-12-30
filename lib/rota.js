'use strict';

/**
 * Proxy só para os sites que precisam dele.
 *
 * O Chrome escolhe o proxy ao abrir e não troca depois. Por isso ele fala sempre
 * com este repassador local, que decide a cada conexão: páginas dos sites marcados
 * saem pelo proxy da pessoa, e todo o resto sai direto.
 *
 * Só o navegador passa por aqui. Os downloads são feitos pelo próprio programa
 * (lib/http.js e ffmpeg), que não conhece o proxy: saem sempre pelo IP normal.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { dominioBase } = require('./url');
const { lerProxy, idDe } = require('./proxy');
const { debug } = require('./logger');

const LIMITE_CONEXAO = 20000;
const LIMITE_COM_RESERVA = 8000;      // havendo outro proxy para tentar, não vale esperar tanto
const DE_CASTIGO = 5 * 60 * 1000;     // proxy que falhou vai para o fim da fila por este tempo

// Subdomínio que serve vídeo e imagem, e não página: vai direto, sem gastar o proxy
const SUB_DE_MIDIA = /(^|[.-])([a-z]*cdn|videos?|vid|v|hls|dash|media|stream|img|images?|thumbs?|static|pics?|edge|cache|dl|downloads?|files?|storage|content|assets?)\d*([.-]|$)/i;

// Cabeçalhos que valem só entre duas pontas da conexão
const SO_DO_SALTO = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'transfer-encoding', 'te', 'trailer', 'upgrade']);

/** Junta o que chega até `pronto(buffer)` devolver quantos bytes consumir. */
function lerAte(socket, pronto) {
  return new Promise((resolve, reject) => {
    let guardado = Buffer.alloc(0);
    const limpar = () => { socket.off('data', dados); socket.off('error', erro); socket.off('close', fechou); };
    const erro = e => { limpar(); reject(e); };
    const fechou = () => { limpar(); reject(new Error('o proxy fechou a conexão')); };
    const dados = c => {
      guardado = Buffer.concat([guardado, c]);
      const n = pronto(guardado);
      if (!n) { if (guardado.length > 65536) erro(new Error('resposta estranha do proxy')); return; }
      limpar();
      socket.pause();
      if (guardado.length > n) socket.unshift(guardado.subarray(n));
      resolve(guardado.subarray(0, n));
    };
    socket.on('data', dados);
    socket.on('error', erro);
    socket.on('close', fechou);
    socket.resume();
  });
}

/** O proxy está de pé, mas não chegou ao site: outro proxy pode chegar. */
function erroDoSite(mensagem) {
  const e = new Error(mensagem);
  e.doSite = true;
  return e;
}

function conectar(host, porta, seguro, prazo = LIMITE_CONEXAO) {
  return new Promise((resolve, reject) => {
    const socket = seguro ? tls.connect({ host, port: porta, servername: net.isIP(host) ? undefined : host }) : net.connect({ host, port: porta });
    const limite = setTimeout(() => socket.destroy(new Error(`${host} não respondeu`)), prazo);
    socket.once(seguro ? 'secureConnect' : 'connect', () => { clearTimeout(limite); socket.off('error', reject); socket.setNoDelay(true); resolve(socket); });
    socket.once('error', reject);
    socket.once('close', () => clearTimeout(limite));
  });
}

const credencial = p => 'Basic ' + Buffer.from(`${p.usuario}:${p.senha}`).toString('base64');

async function tunelHttp(socket, p, host, porta) {
  const alvo = `${host.includes(':') ? `[${host}]` : host}:${porta}`;
  socket.write(`CONNECT ${alvo} HTTP/1.1\r\nHost: ${alvo}\r\n${p.usuario ? `Proxy-Authorization: ${credencial(p)}\r\n` : ''}\r\n`);
  const cab = await lerAte(socket, b => { const i = b.indexOf('\r\n\r\n'); return i < 0 ? 0 : i + 4; });
  const status = +(cab.toString('latin1').match(/^HTTP\/1\.\d (\d{3})/) || [])[1];
  if (status === 407) throw new Error('o proxy recusou o usuário ou a senha');
  if (status > 400 && status < 600) throw erroDoSite(`o proxy não alcançou o site (HTTP ${status})`);
  if (!(status >= 200 && status < 300)) throw new Error(`o proxy respondeu ${status || 'algo que não é HTTP'}`);
}

async function tunelSocks(socket, p, host, porta) {
  socket.write(Buffer.from(p.usuario ? [5, 2, 0, 2] : [5, 1, 0]));
  const metodo = (await lerAte(socket, b => (b.length >= 2 ? 2 : 0)))[1];
  if (metodo === 2) {
    const u = Buffer.from(p.usuario), s = Buffer.from(p.senha);
    socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([s.length]), s]));
    if ((await lerAte(socket, b => (b.length >= 2 ? 2 : 0)))[1] !== 0) throw new Error('o proxy recusou o usuário ou a senha');
  } else if (metodo !== 0) {
    throw new Error('o proxy exige um tipo de login que não conheço');
  }
  // O nome vai inteiro: quem resolve o endereço é o proxy, do lado de lá
  const nome = Buffer.from(host);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, nome.length]), nome, Buffer.from([porta >> 8, porta & 255])]));
  const r = await lerAte(socket, b => {
    if (b.length < 5) return 0;
    const n = b[3] === 1 ? 10 : b[3] === 4 ? 22 : 7 + b[4];
    return b.length >= n ? n : 0;
  });
  if (r[1] !== 0) throw erroDoSite(`o proxy não alcançou o site (código ${r[1]})`);
}

class Rota {
  constructor() {
    this.proxies = [];             // em ordem de preferência: { id, tipo, host, ..., ruimAte, motivo, saida }
    this.porSite = {};             // site -> id do proxy que ele prefere
    this.ativo = '';               // id do último que assumiu o lugar de um que caiu
    this.aoTrocar = null;          // (caiu, assumiu) => {}
    this.sites = new Set();
    this.servidor = null;
    this.porta = 0;
    this.atendidos = 0;            // zero: este navegador não passa por aqui
    this.abertos = new Set();      // { host, cliente, remoto }
  }

  definir({ proxies, sites, porSite }) {
    const antes = new Map(this.proxies.map(p => [p.id, p]));
    const novos = new Map();
    for (const texto of proxies || []) {
      const p = lerProxy(texto);
      if (!p || novos.has(idDe(p))) continue;
      const id = idDe(p), velho = antes.get(id);
      const igual = velho && velho.senha === p.senha && velho.tipo === p.tipo;
      novos.set(id, igual ? velho : { ...p, id, ruimAte: 0, motivo: '', saida: null });
    }
    // Mudou quem vem primeiro: a escolha da pessoa vale mais que a troca automática
    if (!this.proxies.length || this.proxies[0].id !== ([...novos.keys()][0] || '')) this.ativo = '';
    this.proxies = [...novos.values()];
    this.sites = new Set((sites || []).map(s => dominioBase(s)));
    this.porSite = porSite || {};
  }

  /** Os proxies a tentar para um site, do preferido ao último recurso. */
  candidatos(host) {
    const agora = Date.now(), preferido = this.porSite[dominioBase(host)];
    const peso = p => (p.ruimAte > agora ? 10 : 0) + (p.id === preferido ? 0 : p.id === this.ativo ? 1 : 2);
    return this.proxies.map((p, i) => ({ p, i })).sort((a, b) => peso(a.p) - peso(b.p) || a.i - b.i).map(x => x.p);
  }

  /** O proxy por onde este endereço sai agora, ou null se sai direto. */
  proxyDe(host) {
    return this.usaProxy(host) ? this.candidatos(host)[0] : null;
  }

  falhou(p, erro) {
    p.motivo = erro.message;
    p.ruimAte = Date.now() + DE_CASTIGO;
  }

  _funcionou(p, caiu) {
    p.motivo = '';
    p.ruimAte = 0;
    if (!caiu || this.ativo === p.id) return;
    this.ativo = p.id;
    if (this.aoTrocar) this.aoTrocar(caiu, p);
  }

  /** Esta conexão do navegador sai pelo proxy? */
  usaProxy(host) {
    if (!this.proxies.length) return false;
    const base = dominioBase(host);
    if (!this.sites.has(base)) return false;
    return !SUB_DE_MIDIA.test(String(host).toLowerCase().slice(0, -base.length - 1));
  }

  /**
   * Conexão até o site: direta, por um proxy certo (`so`), ou pelo primeiro da fila
   * que funcionar. Quando nenhum funciona, falha: nunca cai para a conexão direta.
   */
  async abrir(host, porta, peloProxy, so = null) {
    if (!peloProxy) return conectar(host, porta, false);
    const fila = so ? [so] : this.candidatos(host);
    let ultimo = new Error('nenhum proxy configurado'), caiu = null;
    for (let i = 0; i < fila.length; i++) {
      try {
        const socket = await this._tunelPor(fila[i], host, porta, i < fila.length - 1 ? LIMITE_COM_RESERVA : LIMITE_CONEXAO);
        if (!so) this._funcionou(fila[i], caiu);
        return socket;
      } catch (e) {
        ultimo = e;
        if (!e.doSite && !so) { this.falhou(fila[i], e); caiu = caiu || fila[i]; }
      }
    }
    throw ultimo;
  }

  async _falarCom(p, prazo) {
    return conectar(p.host, p.porta, p.tipo === 'https', prazo).catch(e => {
      throw new Error(`não consegui falar com o proxy (${e.code || e.message})`);
    });
  }

  async _tunelPor(p, host, porta, prazo) {
    const socket = await this._falarCom(p, prazo);
    const limite = setTimeout(() => socket.destroy(new Error('o proxy demorou demais')), prazo);
    try {
      await (p.tipo === 'socks5' ? tunelSocks : tunelHttp)(socket, p, host, porta);
      return socket;
    } catch (e) {
      socket.destroy();
      throw e;
    } finally {
      clearTimeout(limite);
    }
  }

  /** Dá para alcançar o site (por qualquer proxy, ou só por `so`)? '' ou o motivo da falha. */
  async testar(host, porta, so = null) {
    try {
      (await this.abrir(host, porta, true, so)).destroy();
      return '';
    } catch (e) {
      return e.message;
    }
  }

  /**
   * Por onde o proxy sai para a internet: { pais, cidade, fuso }, ou null.
   * O serviço consultado só vê o IP do proxy.
   */
  async saida(p) {
    const servicos = [
      ['ipwho.is', '/', j => j.success === true && { sigla: j.country_code, cidade: j.city, fuso: j.timezone && j.timezone.id }],
      ['ipinfo.io', '/json', j => j.country && { sigla: j.country, cidade: j.city, fuso: j.timezone }],
    ];
    for (const [host, path, ler] of servicos) {
      try {
        const socket = await this.abrir(host, 443, true, p);
        const texto = await new Promise((resolve, reject) => {
          // Sem `agent`: com ele (até com `false`) o Node ignora esta conexão e abre outra, direta
          const req = https.get({ host, path, timeout: 8000, headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' }, createConnection: () => tls.connect({ socket, servername: host }) }, res => {
            let t = '';
            res.on('data', c => { t += c; if (t.length > 65536) req.destroy(new Error('resposta grande demais')); });
            res.on('end', () => resolve(t));
          });
          req.on('error', reject);
          req.on('timeout', () => req.destroy(new Error('demorou')));
        });
        const r = ler(JSON.parse(texto));
        if (!r || !/^[A-Z]{2}$/.test(r.sigla || '')) continue;
        let fuso = '';
        try { new Intl.DateTimeFormat('pt-BR', { timeZone: r.fuso }); fuso = r.fuso || ''; } catch (e) { /* fuso desconhecido */ }
        return { pais: new Intl.DisplayNames(['pt-BR'], { type: 'region' }).of(r.sigla), cidade: String(r.cidade || '').slice(0, 60), fuso };
      } catch (e) {
        debug(`rota: país do proxy por ${host}: ${e.message}`);
      }
    }
    return null;
  }

  _vigiar(host, cliente, remoto) {
    const par = { host, cliente, remoto };
    this.abertos.add(par);
    const fim = () => { this.abertos.delete(par); cliente.destroy(); remoto.destroy(); };
    for (const s of [cliente, remoto]) { s.on('error', fim); s.on('close', fim); }
  }

  /**
   * Derruba as conexões abertas de um site. O navegador reaproveita as que tem:
   * sem isto, a página recarregada continuaria saindo pelo caminho antigo.
   */
  derrubar(site) {
    for (const par of [...this.abertos]) {
      if (dominioBase(par.host) === site) { par.cliente.destroy(); par.remoto.destroy(); }
    }
  }

  async iniciar(portaPreferida) {
    if (this.servidor) return this.porta;
    const srv = http.createServer((req, res) => this._simples(req, res));
    srv.on('connect', (req, cliente, inicio) => { this._tunel(req, cliente, inicio); });
    srv.on('clientError', (e, s) => s.destroy());
    const ouvir = porta => new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(porta, '127.0.0.1', () => { srv.off('error', reject); resolve(srv.address().port); });
    });
    // A mesma porta de sempre: um navegador que ficou aberto continua achando o caminho
    this.porta = await ouvir(portaPreferida).catch(() => ouvir(0));
    srv.on('error', e => debug(`rota: ${e.message}`));
    srv.unref();
    this.servidor = srv;
    return this.porta;
  }

  parar() {
    if (!this.servidor) return;
    this.servidor.close();
    this.servidor.closeAllConnections();
    for (const par of [...this.abertos]) { par.cliente.destroy(); par.remoto.destroy(); }
    this.servidor = null;
  }

  /** https e WebSocket: um túnel, o conteúdo passa cifrado. */
  async _tunel(req, cliente, inicio) {
    cliente.on('error', () => cliente.destroy());
    const m = req.url.match(/^\[?([^\]]+?)\]?:(\d+)$/);
    if (!m) { cliente.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    this.atendidos += 1;
    try {
      const remoto = await this.abrir(m[1], +m[2], this.usaProxy(m[1]));
      if (cliente.destroyed) { remoto.destroy(); return; }
      this._vigiar(m[1], cliente, remoto);
      cliente.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (inicio && inicio.length) remoto.write(inicio);
      remoto.pipe(cliente);
      cliente.pipe(remoto);
    } catch (e) {
      debug(`rota: ${m[1]}: ${e.message}`);
      cliente.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
  }

  /** O primeiro proxy da fila que atender, para um pedido http sem cifra. */
  async _paraHttp(host, porta) {
    const fila = this.candidatos(host);
    let ultimo = new Error('nenhum proxy configurado'), caiu = null;
    for (let i = 0; i < fila.length; i++) {
      const p = fila[i], prazo = i < fila.length - 1 ? LIMITE_COM_RESERVA : LIMITE_CONEXAO;
      try {
        const socket = p.tipo === 'socks5' ? await this._tunelPor(p, host, porta, prazo) : await this._falarCom(p, prazo);
        const primeiro = this.proxies[0];           // pode ter caído num pedido anterior (senha recusada)
        this._funcionou(p, caiu || (primeiro !== p && primeiro.ruimAte > Date.now() ? primeiro : null));
        return { socket, p };
      } catch (e) {
        ultimo = e;
        if (!e.doSite) { this.falhou(p, e); caiu = caiu || p; }
      }
    }
    throw ultimo;
  }

  /** http sem cifra: o navegador manda o pedido inteiro, com o endereço completo. */
  async _simples(req, res) {
    let u;
    // Endereço pela metade é alguém batendo na porta como se fosse um site
    try { u = new URL(req.url); } catch (e) { res.writeHead(400); res.end(); return; }
    if (u.protocol !== 'http:') { res.writeHead(400); res.end(); return; }
    this.atendidos += 1;
    const host = u.hostname.replace(/^\[|\]$/g, ''), porta = +u.port || 80;
    const peloProxy = this.usaProxy(host);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!SO_DO_SALTO.has(k)) headers[k] = v;
    try {
      const { socket, p } = peloProxy ? await this._paraHttp(host, porta) : { socket: await this.abrir(host, porta, false), p: null };
      if (res.destroyed) { socket.destroy(); return; }
      // Num proxy HTTP o pedido vai inteiro: muitos só aceitam CONNECT para a 443
      const inteiro = Boolean(p) && p.tipo !== 'socks5';
      if (inteiro && p.usuario) headers['proxy-authorization'] = credencial(p);
      const par = { host, cliente: res, remoto: socket };
      this.abertos.add(par);
      res.on('close', () => { this.abertos.delete(par); socket.destroy(); });
      const ida = http.request({ createConnection: () => socket, method: req.method, path: inteiro ? u.href : u.pathname + u.search, headers }, volta => {
        if (inteiro && volta.statusCode === 407) {
          // Senha recusada só aparece aqui. O próximo pedido já vai pelo reserva
          this.falhou(p, new Error('o proxy recusou o usuário ou a senha'));
          volta.resume();
          res.writeHead(this.candidatos(host)[0] !== p && /^(GET|HEAD)$/.test(req.method) ? 307 : 502, { location: u.href, 'cache-control': 'no-store' });
          res.end();
          return;
        }
        const cab = [];
        for (let i = 0; i < volta.rawHeaders.length; i += 2) if (!SO_DO_SALTO.has(volta.rawHeaders[i].toLowerCase())) cab.push(volta.rawHeaders[i], volta.rawHeaders[i + 1]);
        res.writeHead(volta.statusCode, volta.statusMessage, cab);
        volta.on('error', () => res.destroy());
        volta.pipe(res);
      });
      ida.on('error', () => { if (res.headersSent) res.destroy(); else { res.writeHead(502); res.end(); } });
      req.pipe(ida);
    } catch (e) {
      debug(`rota: ${host}: ${e.message}`);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  }

  /**
   * Argumento do Chrome. O `DIRECT` no fim só entra em cena se este programa cair:
   * o navegador que ficou aberto continua com internet.
   */
  argumento() {
    const pac = `function FindProxyForURL(url, host) {
      if (isPlainHostName(host) || /^(127\\.|10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.|169\\.254\\.|\\[)|:|\\.(local|localhost)$/.test(host)) return "DIRECT";
      return "PROXY 127.0.0.1:${this.porta}; DIRECT";
    }`;
    return '--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(pac).toString('base64');
  }
}

module.exports = { Rota };
