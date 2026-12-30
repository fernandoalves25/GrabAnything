'use strict';

/**
 * Pânico (Windows): toques rápidos no teclado trocam o navegador por uma tela de
 * trabalho que já estava pronta. Quem traz de volta é o menu da bandeja.
 *
 * A tela roda num Chrome à parte, com perfil próprio e fora do monitor desde o começo: uma
 * aba no mesmo navegador deixaria os títulos das outras à vista.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { debug } = require('./logger');
const casca = require('./casca');
const { CONFIG, TELAS } = require('./config');
const { ajustes } = require('./gestos');

const MUNDO = 'astala-panico';       // mundo isolado: o site não vê nem aciona o gatilho
const AVISO = 'astalaPanico';

/**
 * Roda em toda página e quadro, no mundo isolado. Chamar de novo só troca os ajustes.
 * @param c  ver GESTOS em lib/gestos.js
 */
function vigiarTeclas(aviso, c) {
  const jaTinha = Boolean(window.astalaGestos);
  window.astalaGestos = c;
  if (jaTinha) return;
  const cfg = () => window.astalaGestos;
  // Repetidas no uso normal: pular o vídeo, apagar, rolar, volume
  const SETAS = /^Arrow/;               // a mesma repetida pula o vídeo; alternadas, ninguém usa
  const COMUNS = /^(Page|Audio|Media|Volume|Caps|Backspace|Delete|Tab|Home|End)/;
  // Ninguém escreve com elas: valem até dentro de um campo
  const SEMPRE = /^(Escape|Control)/;
  const MODIFICADORAS = /^(Shift|Control|Alt|Meta)/;
  let toques = [];
  let batida = [], bateu = -1e9;
  const escrevendo = a => a.isContentEditable || (a.id === 'vdl-host' && a.hasAttribute('data-escrevendo')) || /^(TEXTAREA|SELECT)$/.test(a.tagName)
    || (a.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|range)$/.test(a.type));
  const vezes = lista => lista.reduce((m, x) => m.set(x.t, (m.get(x.t) || 0) + 1), new Map());
  /** Só os toques desta tentativa: os do fim da lista, sem pausa longa no meio. */
  const desta = (lista, pausa) => {
    let i = lista.length - 1;
    while (i > 0 && lista[i].q - lista[i - 1].q <= pausa) i--;
    return lista.slice(Math.max(0, i));
  };

  // Roda do mouse para cima e para baixo, depressa. Rolar numa direção só é um lance;
  // conta quantas vezes o sentido vira
  let lances = 0, sentido = 0, virou = 0;
  addEventListener('wheel', e => {
    const { roda, rodaGiros, rodaPausa } = cfg();
    if (!roda || !e.isTrusted || e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;      // zoom, ou de lado
    const s = Math.sign(e.deltaY), q = e.timeStamp;
    if (s === sentido) return;
    lances = q - virou <= rodaPausa ? lances + 1 : 1;
    sentido = s; virou = q;
    if (lances >= rodaGiros) { lances = 0; window[aviso]('ja'); }
  }, { capture: true, passive: true });

  addEventListener('keydown', e => {
    if (!e.isTrusted || e.repeat) return;                       // segurar a tecla não conta
    const { uma, umaToques, umaPausa, duas, duasToques, duasPausa, mao, maoTeclas, maoJanela, campo } = cfg();
    const t = e.code || e.key, a = e.composedPath()[0] || e.target;
    const q = e.timeStamp;              // quando a tecla desceu, e não quando a página, ocupada, foi vê-la
    const noCampo = escrevendo(a);
    if (noCampo && !campo) { toques = []; batida = []; return; }

    // Mão batida no teclado: teclas diferentes quase no mesmo instante. Digitando depressa,
    // a distância entre duas fica por volta de 60 ms. Vem antes dos filtros: numa batida
    // entram Shift, Tab e o que mais estiver embaixo
    if (mao) {
      batida = batida.filter(x => q - x.q <= maoJanela * 3 && x.t !== t);
      batida.push({ t, q, solta: !MODIFICADORAS.test(t) });
      const juntas = ms => batida.filter(x => x.solta && q - x.q <= ms).length;
      if (noCampo ? juntas(maoJanela * 0.6) >= maoTeclas || juntas(maoJanela * 1.5) > maoTeclas : juntas(maoJanela) >= maoTeclas || batida.length > maoTeclas) {
        if (q - bateu > 400) window[aviso]('ja');              // as que sobram são da mesma mão
        bateu = q; batida = []; toques = [];
        return;
      }
      if (q - bateu <= 400) return;
    }

    // Ctrl+C três vezes é copiar, e não três toques em Ctrl
    const combinada = (e.ctrlKey || e.altKey || e.metaKey) && !MODIFICADORAS.test(t);
    if (combinada || COMUNS.test(t) || (!SEMPRE.test(t) && noCampo)) { toques = []; return; }
    toques.push({ t, q });
    toques = toques.slice(-12);
    // Na pressa a mão esbarra em outra: de 3 toques em diante, uma errada no meio não estraga
    const iguais = desta(toques, umaPausa).slice(-(umaToques + (umaToques > 2 ? 1 : 0)));
    const umaSo = uma && !SETAS.test(t) && vezes(iguais).get(t) >= umaToques;
    // Duas alternadas: certinhas e bem rápidas, ou com um toque a mais em qualquer ordem
    const pares = desta(toques, duasPausa);
    const u = pares.slice(-duasToques), mais = pares.slice(-duasToques - 1), par = [...vezes(mais).values()];
    const certinho = u.length === duasToques && u[0].t !== u[1].t && u.every((x, i) => x.t === u[i % 2].t) && q - u[0].q <= duasPausa * (duasToques - 1) * 0.54;
    const embolado = mais.length === duasToques + 1 && par.length === 2 && Math.min(...par) >= Math.floor(mais.length / 2);
    if (umaSo || (duas && (certinho || embolado))) { toques = []; window[aviso]('ja'); }
  }, true);
}

const scriptTeclas = config => `(${vigiarTeclas.toString()})(${JSON.stringify(AVISO)}, ${JSON.stringify(ajustes(config || CONFIG))})`;

/**
 * Serve as telas de lib/telas/ só para este computador, cada uma em /<nome>/. Endereço de
 * projeto em desenvolvimento, e não de arquivo.
 */
function servirTela() {
  const pasta = path.join(__dirname, 'telas');
  const srv = http.createServer((req, res) => {
    const nome = (/^\/([a-z]+)\/?$/.exec(req.url.split('?')[0]) || [])[1] || 'painel';
    let html;
    try { html = TELAS.includes(nome) && fs.readFileSync(path.join(pasta, nome + '.html')); } catch (e) { html = null; }
    if (!html) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(html);
  });
  srv.unref();
  const ouvir = porta => new Promise((ok, falha) => {
    srv.once('error', falha);
    srv.listen(porta, '127.0.0.1', () => { srv.off('error', falha); ok({ srv, porta: srv.address().port }); });
  });
  // Longe da 3000, que é a dos projetos de verdade
  return ouvir(3010).catch(() => ouvir(3011)).catch(() => ouvir(0));
}

const responde = url => fetch(url, { signal: AbortSignal.timeout(4000) }).then(r => r.status < 500, () => false);

class Panico {
  /** @param aoMudar (escondido) => {} */
  constructor({ aoMudar, discreto = false }) {
    this.aoMudar = aoMudar;
    this.discreto = discreto;
    this.filho = null;
    this.pid = 0;
    this.isca = 0;
    this.srv = null;
    this.escondido = false;
  }

  iniciar() {
    if (process.platform !== 'win32' || this.filho) return;
    // Solto do programa (ver lib/casca.js): numa queda, ainda há quem traga as janelas de volta
    const filho = casca.abrir('panico', this.discreto ? ['--discreto'] : [], l => {
      if (l === 'escondido' || l === 'visivel') { this.escondido = l === 'escondido'; this.aoMudar(this.escondido); }
    });
    if (!filho) return;
    this.filho = filho;
    filho.on('exit', () => { if (this.filho === filho) { this.filho = null; this.escondido = false; } });
    if (this.pid) this._mandar(`pid ${this.pid}`);
    if (this.isca) this._mandar(`isca ${this.isca}`);
  }

  _mandar(texto) { if (this.filho) this.filho.mandar(texto); }

  navegador(pid) { this.pid = pid || 0; this._mandar(`pid ${this.pid}`); }

  /**
   * Deixa as telas abertas e já desenhadas, fora do monitor, para aparecer sem esperar nada.
   * @param telas  nomes de lib/telas/, um por aba; a primeira fica na frente
   * @param propria  página da pessoa, numa aba depois das telas
   */
  async prepararTela(executavel, perfil, extras = [], propria = '', telas = ['editor', 'painel'], tentativa = 0) {
    if (!this.filho || this.isca || this.saindo) return;
    clearTimeout(this.denovo);
    // Página escolhida pela pessoa. Fora do ar, a imitação ainda é melhor que um erro
    let endereco = propria && await responde(propria) ? propria : '';
    if (propria && !endereco) debug('tela de pânico: a página escolhida não respondeu');
    let srv = null;
    // Nada escolhido nem página própria: o painel, para nunca aparecer uma aba vazia
    const nomes = telas.length || endereco ? telas : ['painel'];
    const enderecos = [];
    if (nomes.length) {
      const s = await servirTela();
      srv = s.srv;
      for (const n of nomes) enderecos.push(`http://localhost:${s.porta}/${n}/`);   // o Chrome mostra a primeira
    }
    if (endereco) enderecos.push(endereco);
    this.srv = srv;
    // Nasce fora do monitor: o auxiliar a tira da barra de tarefas logo em seguida, e só a põe
    // de volta quando ela aparece
    const c = spawn(executavel, [`--user-data-dir=${perfil}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
      '--window-position=-32000,-32000', '--window-size=1400,900',
      // Sem isto ele percebe que ninguém a vê e para de desenhar
      '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
      ...extras, ...enderecos], { stdio: 'ignore', detached: true });
    c.on('error', e => debug(`tela de pânico: ${e.message}`));
    const nasceu = Date.now();
    c.on('exit', () => {
      if (this.isca !== c.pid) return;
      this.isca = 0; this._mandar('isca 0'); if (srv) srv.close(); this.srv = null;
      // Fechou logo ao abrir: o perfil dela estava com outro Chrome (outra cópia do programa
      // aberta, ou a anterior ainda saindo), que ficou com a janela. Tenta de novo depois
      if (Date.now() - nasceu < 20000 && tentativa < 5 && this.filho && !this.saindo) {
        debug('tela de pânico: fechou ao abrir; tentando de novo');
        this.denovo = setTimeout(() => this.prepararTela(executavel, perfil, extras, propria, telas, tentativa + 1).catch(e => debug(`tela de pânico: ${e.message}`)), 3000);
        this.denovo.unref();
      }
    });
    c.unref();
    this.isca = c.pid || 0;
    this._mandar(`isca ${this.isca}`);
  }

  esconder() { this._mandar('esconder'); }

  alternar() { this.iniciar(); this._mandar('alternar'); }

  mostrar() { if (this.escondido) this._mandar('mostrar'); }

  /** Janelas do navegador para a frente, sem trocar de aba. Devolve se havia quem fizesse. */
  frente() { this._mandar('frente'); return !!(this.filho && this.pid); }

  /** O programa vai sair: some tudo agora, e nada volta a aparecer. */
  encerrar() { this.saindo = true; clearTimeout(this.denovo); this._mandar('sair'); }

  /** Fechar a entrada faz o auxiliar desfazer tudo, fechar a tela e sair. */
  parar() {
    clearTimeout(this.denovo);
    if (this.filho) this.filho.stdin.end();
    if (this.srv) { this.srv.close(); this.srv.closeAllConnections(); }
    this.filho = null; this.srv = null; this.isca = 0; this.escondido = false;
  }
}

module.exports = { Panico, vigiarTeclas, scriptTeclas, servirTela, MUNDO, AVISO };
