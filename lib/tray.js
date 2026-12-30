'use strict';

/**
 * Ícone na bandeja do sistema. Quem o desenha é o grabanything.exe --bandeja (casca/src/bandeja.rs):
 * aqui só se monta o menu e se recebe o clique.
 *
 * Quando este processo sai, de qualquer jeito, a entrada do auxiliar fecha e ele tira o ícone
 * na hora. Por isso não há órfãos para caçar nem processo para matar.
 */

const fs = require('fs');
const path = require('path');
const casca = require('./casca');
const { logError, debug } = require('./logger');

const ICONE_PROPRIO = path.resolve(__dirname, '..', 'tray-icon.ico');

const ITEMS = [
  { id: 'browser', title: '🌐  Abrir Navegador' },
  { id: 'folder', title: '📂  Abrir Pasta de Downloads' },
  { id: 'sep1', sep: true },
  { id: 'clear', title: '🧹  Limpar Dados de Sites' },
  { id: 'panico', title: '🙈  Esconder / Mostrar Tudo' },
  { id: 'cancel', title: '⛔  Cancelar Downloads' },
  { id: 'log', title: '📝  Abrir Log' },
  { id: 'sep2', sep: true },
  { id: 'exit', title: '❌  Sair' },
];

let auxiliar = null;
let saiu = Promise.resolve();

const linhaDoItem = (item, i) => (item.sep ? `sep ${i}` : `item ${i} ${item.enabled === false ? 0 : 1} ${item.title}`);

/** Uma linha por ordem: quebra de linha no texto viraria outra ordem. */
const umaLinha = t => String(t).replace(/[\r\n]+/g, ' ');

function create(handlers = {}) {
  if (auxiliar) return auxiliar;
  const filho = casca.abrir('bandeja', [], l => {
    if (l === 'erro') { debug('bandeja: o Windows recusou o ícone'); return; }
    const m = /^clique (\d+)$/.exec(l);
    const item = m && ITEMS[+m[1]];
    const handler = item && handlers[item.id];
    if (!handler) return;
    try {
      Promise.resolve(handler()).catch(err => logError(`tray:${item.id}`, err));
    } catch (err) {
      logError(`tray:${item.id}`, err);
    }
  });
  if (!filho) return null;
  auxiliar = filho;
  saiu = new Promise(r => filho.once('exit', r));
  filho.once('exit', () => { if (auxiliar === filho) auxiliar = null; });
  ITEMS.forEach((item, i) => filho.mandar(linhaDoItem(item, i)));
  filho.mandar('dica GrabAnything');
  try { if (fs.existsSync(ICONE_PROPRIO)) filho.mandar(`icone ${ICONE_PROPRIO}`); } catch (e) { /* fica o desenhado */ }
  filho.mandar('mostrar');
  return filho;
}

function updateItem(id, { title, enabled } = {}) {
  const i = ITEMS.findIndex(x => x.id === id);
  if (i === -1) return;
  const item = ITEMS[i];
  if (title !== undefined) item.title = umaLinha(title);
  if (enabled !== undefined) item.enabled = enabled;
  if (auxiliar) auxiliar.mandar(linhaDoItem(item, i));
}

function setTooltip(text) {
  if (auxiliar) auxiliar.mandar(`dica ${umaLinha(text)}`);
}

/** Fecha a entrada (o auxiliar tira o ícone e sai) e espera, com teto. */
async function destroy() {
  const atual = auxiliar;
  auxiliar = null;
  if (!atual) return;
  atual.stdin.end();
  await Promise.race([saiu, new Promise(r => setTimeout(r, 2000))]);
  if (atual.exitCode === null) { try { atual.kill(); } catch (e) { /* já saiu */ } }
}

module.exports = { create, updateItem, setTooltip, destroy, ITEMS };
