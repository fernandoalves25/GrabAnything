'use strict';

const { CONFIG } = require('./config');
const { debug } = require('./logger');

/** Registra quem pediu um cancelamento — some no meio de um download é bug. */
function rastro(oque) {
  try {
    debug(`${oque} — origem:${(new Error().stack || '').replace(/^Error/, '')}`);
  } catch (e) { /* logger indisponível */ }
}

/**
 * Fila de downloads com limite de concorrência e cancelamento por item.
 * Sem isso, clicar em 10 vídeos abre 10 ffmpegs ao mesmo tempo e nenhum termina.
 */
class DownloadQueue {
  constructor(limit = CONFIG.maxConcurrentDownloads) {
    this.limit = limit;
    this.running = new Map();   // id -> { controller, promise, startedAt }
    this.waiting = [];          // { id, task, resolve, reject, controller }
  }

  get activeCount() { return this.running.size; }
  get pendingCount() { return this.waiting.length; }
  get total() { return this.activeCount + this.pendingCount; }

  has(id) {
    return this.running.has(id) || this.waiting.some(w => w.id === id);
  }

  positionOf(id) {
    const index = this.waiting.findIndex(w => w.id === id);
    return index === -1 ? 0 : index + 1;
  }

  /**
   * @param {string} id     identificador único (chave do vídeo)
   * @param {(signal: AbortSignal) => Promise<any>} task
   */
  add(id, task) {
    if (this.has(id)) return Promise.reject(new Error('Este download já está na fila'));

    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      this.waiting.push({ id, task, resolve, reject, controller });
      this._drain();
    });
  }

  cancel(id) {
    // Cancelamento é sempre uma ação deliberada. Se aparecer sem ninguém pedir,
    // o rastro aqui diz de onde veio.
    rastro(`queue.cancel(${id})`);

    const active = this.running.get(id);
    if (active) {
      active.controller.abort();
      return true;
    }
    const index = this.waiting.findIndex(w => w.id === id);
    if (index !== -1) {
      const [item] = this.waiting.splice(index, 1);
      item.reject(new Error('Cancelado antes de iniciar'));
      return true;
    }
    return false;
  }

  cancelAll() {
    rastro('queue.cancelAll()');

    for (const id of [...this.running.keys()]) this.cancel(id);
    while (this.waiting.length) {
      const item = this.waiting.pop();
      item.reject(new Error('Cancelado'));
    }
  }

  /** Espera os downloads em execução terminarem de fechar seus arquivos. */
  async ocioso(tetoMs = 10000) {
    const fim = Date.now() + tetoMs;
    while (this.total > 0 && Date.now() < fim) await new Promise(r => setTimeout(r, 50));
    return this.total === 0;
  }

  setLimit(n) {
    this.limit = Math.max(1, n | 0);
    this._drain();
  }

  _drain() {
    while (this.running.size < this.limit && this.waiting.length) {
      const item = this.waiting.shift();
      const entry = { controller: item.controller, startedAt: Date.now() };
      this.running.set(item.id, entry);

      Promise.resolve()
        .then(() => item.task(item.controller.signal))
        .then(
          value => { this.running.delete(item.id); item.resolve(value); this._drain(); },
          error => { this.running.delete(item.id); item.reject(error); this._drain(); }
        );
    }
  }
}

/**
 * Limita quantas tarefas leves rodam ao mesmo tempo. As demais esperam a vez,
 * em vez de serem descartadas.
 */
function criarLimitador(limite) {
  const espera = [];
  let ativas = 0;
  const proxima = () => {
    if (ativas >= limite || !espera.length) return;
    ativas += 1;
    const { tarefa, resolve, reject } = espera.shift();
    Promise.resolve().then(tarefa).then(resolve, reject).finally(() => { ativas -= 1; proxima(); });
  };
  return tarefa => new Promise((resolve, reject) => { espera.push({ tarefa, resolve, reject }); proxima(); });
}

module.exports = { DownloadQueue, criarLimitador };
