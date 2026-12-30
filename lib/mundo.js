'use strict';

/**
 * Mundo JavaScript isolado para o painel.
 *
 * O painel mostra dados seus (sessões salvas, pasta de destino) e aceita ordens
 * (baixar, apagar sessão, mudar ajustes). No mundo da página, qualquer site
 * poderia ler esses dados e empurrar ordens na fila. Num mundo isolado, como o
 * das extensões, a página divide só o DOM: não enxerga as variáveis, nem o
 * Shadow DOM fechado, nem consegue trocar o `attachShadow` por um próprio.
 */

const NOME = 'astala';

// O documento foi trocado entre pegar o contexto e usá-lo
const CONTEXTO_PERDIDO = /cannot find context|context.*(destroyed|not found|with specified id)|uniqueContextId/i;

class MundoIsolado {
  /** @param cdp sessão CDP da página, com `Runtime.enable` já chamado depois disto */
  constructor(cdp) {
    this.cdp = cdp;
    this.contexto = null;      // uniqueId: o id numérico pode ser reaproveitado por outro contexto
    this.criando = null;
    this.porId = new Map();

    cdp.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.name === NOME) this.porId.set(context.id, context.uniqueId);
    });
    cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
      if (this.porId.get(executionContextId) === this.contexto) this.contexto = null;
      this.porId.delete(executionContextId);
    });
    cdp.on('Runtime.executionContextsCleared', () => {
      this.contexto = null;
      this.porId.clear();
    });
  }

  async _criar() {
    const { frameTree } = await this.cdp.send('Page.getFrameTree');
    const { executionContextId } = await this.cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: NOME,
    });
    const unico = this.porId.get(executionContextId);
    // Navegou no meio da criação: o contexto que acabou de nascer já morreu
    if (!unico) throw new Error('Cannot find context: documento trocado');
    this.contexto = unico;
    return unico;
  }

  async _obter() {
    if (this.contexto) return this.contexto;
    if (!this.criando) this.criando = this._criar().finally(() => { this.criando = null; });
    return this.criando;
  }

  /** Executa uma função no mundo isolado, com um argumento serializável. */
  async executar(fn, arg) {
    const expression = `(${fn.toString()})(${JSON.stringify(arg === undefined ? null : arg)})`;
    for (let tentativa = 1; ; tentativa++) {
      try {
        const uniqueContextId = await this._obter();
        const r = await this.cdp.send('Runtime.evaluate', {
          expression, uniqueContextId, returnByValue: true, awaitPromise: true,
        });
        if (r.exceptionDetails) {
          const ex = r.exceptionDetails.exception;
          throw new Error((ex && ex.description) || r.exceptionDetails.text);
        }
        return r.result.value;
      } catch (e) {
        if (tentativa >= 2 || !CONTEXTO_PERDIDO.test(e.message || '')) throw e;
        this.contexto = null;
      }
    }
  }
}

module.exports = { MundoIsolado, NOME };
