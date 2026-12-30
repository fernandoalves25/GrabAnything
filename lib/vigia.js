'use strict';

/**
 * Ligação direta com o Chrome, que não espera aba nenhuma.
 *
 * O Playwright só termina de se conectar quando todas as abas respondem, e uma aba que
 * o Chrome ainda não carregou não responde. Com dezenas delas são muitos segundos. Aqui
 * cada ordem é mandada e esquecida, então duas coisas funcionam desde o início:
 *  - pôr em espera as abas de fundo, o que também destrava a conexão do Playwright;
 *  - ouvir os toques de pânico, inclusive nos quadros de outros sites.
 */

const { folha, intocavel } = require('./guardadas');
const { scriptTeclas, MUNDO, AVISO } = require('./panico');
const { debug } = require('./logger');

class Vigia {
  constructor({ aoPanico, aoCair = () => {} }) {
    this.aoPanico = aoPanico;
    this.aoCair = aoCair;
    this.ws = null;
    this.viva = false;
    this.n = 0;
    this.esperando = new Map();
    this.sessoes = new Map();         // sessionId -> { tipo, guarda, filha }
    this.abrindoAte = 0;              // até quando uma aba que surge é o Chrome restaurando
  }

  async conectar(endereco) {
    this.fechar();
    if (typeof WebSocket === 'undefined' || !endereco) return false;      // Node antigo
    const ws = new WebSocket(endereco);
    this.ws = ws;
    ws.onmessage = m => { if (this.ws === ws) this._chegou(JSON.parse(m.data)); };
    ws.onclose = () => { if (this.ws === ws) { this.fechar(); this.aoCair(); } };
    this.viva = await new Promise(r => { ws.onopen = () => r(true); ws.onerror = () => r(false); setTimeout(r, 5000, false); });
    if (!this.viva) return false;
    await this._pedir('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, '', 5000);
    return true;
  }

  fechar() {
    const ws = this.ws;
    this.ws = null;
    this.viva = false;
    this.abrindoAte = 0;
    for (const { guarda } of this.sessoes.values()) if (guarda) guarda.pronta(false);
    this.sessoes.clear();
    for (const r of this.esperando.values()) r(null);
    this.esperando.clear();
    if (ws) try { ws.close(); } catch (e) { /* já fechada */ }
  }

  /** Resposta, ou null se não vier no prazo. Sem prazo, manda e não espera. */
  _pedir(method, params, sessionId, prazo = 0) {
    if (!this.ws) return Promise.resolve(null);
    const id = ++this.n;
    const promessa = prazo ? new Promise(r => {
      const t = setTimeout(() => { this.esperando.delete(id); r(null); }, prazo);
      this.esperando.set(id, v => { clearTimeout(t); this.esperando.delete(id); r(v); });
    }) : null;
    try { this.ws.send(JSON.stringify({ id, method, params: params || {}, ...(sessionId && { sessionId }) })); } catch (e) { /* fechou */ }
    return promessa;
  }

  _chegou({ id, result, error, method, params, sessionId }) {
    if (id) { const r = this.esperando.get(id); if (r) r(error ? null : result); return; }
    if (method === 'Target.attachedToTarget') {
      const { type } = params.targetInfo;
      if (type !== 'page' && type !== 'iframe') return;
      const s = params.sessionId;
      const aba = { tipo: type, guarda: null, filha: !!params.targetInfo.openerId, vista: false };
      this.sessoes.set(s, aba);
      this._pedir('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s);
      this._pedir('Runtime.enable', {}, s);
      this._pedir('Page.enable', {}, s);
      this._pedir('Runtime.addBinding', { name: AVISO, executionContextName: MUNDO }, s);
      this._pedir('Page.addScriptToEvaluateOnNewDocument', { source: scriptTeclas(), worldName: MUNDO, runImmediately: true }, s);
      if (type === 'page' && Date.now() < this.abrindoAte) {
        aba.vista = true;
        this._guardar(s, aba, 1).then(ok => { if (ok) this.atrasadas += 1; });
      }
    } else if (method === 'Target.detachedFromTarget') {
      this.sessoes.delete(params.sessionId);
    } else if (method === 'Runtime.bindingCalled' && params.name === AVISO) {
      this.aoPanico();
    } else if (method === 'Fetch.requestPaused') {
      this._pedida(params.requestId, sessionId, params.request && params.request.url);
    }
  }

  /** Primeiro pedido da aba em espera: a folha. O segundo é ela sendo ativada: segue. */
  _pedida(requestId, s, url) {
    const g = (this.sessoes.get(s) || {}).guarda;
    if (g && !g.servida && intocavel(url)) { g.servida = true; g.pronta(false); }
    if (g && !g.servida) {
      g.servida = true;
      this._pedir('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }, { name: 'cache-control', value: 'no-store' }],
        body: Buffer.from(folha(g.titulo)).toString('base64'),
      }, s);
      g.pronta(true);
      return;
    }
    this._pedir('Fetch.continueRequest', { requestId }, s);
    this._pedir('Fetch.disable', {}, s);
  }

  /** Os ajustes mudaram: vale já nas páginas abertas e nas próximas. */
  atualizarGestos() {
    for (const s of this.sessoes.keys()) this._pedir('Page.addScriptToEvaluateOnNewDocument', { source: scriptTeclas(), worldName: MUNDO, runImmediately: true }, s);
  }

  async _acordar(s) {
    const v = await this._pedir('Runtime.evaluate', { expression: '1' }, s, 1200);
    if (!v) this._pedir('Page.reload', {}, s);
    return false;
  }

  /** Põe em espera uma aba que não esteja à vista. */
  async _guardar(s, aba, tentativas = 10, prazo = 8000) {
    if (aba.filha) return false;                 // aberta por outra página, não restaurada
    let atual = null;
    // Restaurada, a aba já surge com histórico. Na abertura vale insistir; depois, sem
    // histórico é aba nova, que a pessoa acabou de abrir
    for (let i = 0; i < tentativas && !atual; i++) {
      const h = await this._pedir('Page.getNavigationHistory', {}, s, 3000);
      if (!h || !this.sessoes.has(s)) return false;
      const e = h.entries[h.currentIndex];
      if (e && /^https?:/i.test(e.url)) atual = e;
      else if (e && !/^(about:blank)?$/.test(e.url)) return false;
      else await new Promise(r => setTimeout(r, 200));
    }
    if (!atual) return false;
    // Só acorda: sem carregar ela não responde, e a conexão completa espera por todas
    if (intocavel(atual.url)) { this._pedir('Page.reload', {}, s); return false; }
    const v = await this._pedir('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, s, 1200);
    // Sem resposta é aba não carregada, ou ocupada. Se for a que está à vista, a folha
    // percebe e carrega a página na mesma hora
    if (v && v.result && v.result.value === 'visible') return false;
    if (!this.viva) return false;                // o navegador fechou no meio
    const pronta = new Promise(r => { aba.guarda = { servida: false, titulo: atual.title || atual.url, pronta: r }; setTimeout(r, prazo, false); });
    this._pedir('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, s);
    this._pedir('Page.reload', { ignoreCache: true }, s);
    return pronta;
  }

  /**
   * Põe em espera as abas que não estão à vista. Devolve quantas.
   *
   * O Chrome responde antes de restaurar as abas. Com o disco ocupado elas chegam bem
   * depois, e quem olhasse uma vez só não acharia nenhuma: todas carregariam de uma vez.
   */
  async guardarFundo({ esperar = 20000, atrasadas = 30000, soAcordar = false } = {}) {
    const inicio = Date.now(), feitas = [];
    let mudou = inicio;
    while (Date.now() - inicio < esperar) {
      let novas = 0;
      for (const [s, aba] of this.sessoes) {
        if (aba.tipo !== 'page' || aba.vista) continue;
        aba.vista = true;
        novas += 1;
        // Só acordar: carregam todas, o que pesa mais, mas passam a responder
        feitas.push(soAcordar ? this._acordar(s) : this._guardar(s, aba));
      }
      if (novas) mudou = Date.now();
      if (!this.viva || (feitas.length && Date.now() - mudou > 400)) break;
      await new Promise(r => setTimeout(r, 40));
    }
    this.atrasadas = 0;
    this.abrindoAte = soAcordar ? 0 : Date.now() + atrasadas;
    const n = (await Promise.all(feitas)).filter(Boolean).length;
    debug(`abas em espera: ${n} de ${feitas.length}, em ${Date.now() - inicio} ms`);
    setTimeout(() => { if (this.atrasadas) debug(`abas em espera: mais ${this.atrasadas} que chegaram depois`); }, atrasadas).unref();
    return n;
  }
}

module.exports = { Vigia };
