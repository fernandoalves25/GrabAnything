'use strict';

/**
 * Abas que não respondem na hora de conectar.
 *
 * O Playwright só termina de se conectar quando todas as abas abertas respondem.
 * Uma única com um `alert()` na tela, ou presa num laço de anúncio, segura tudo até o
 * tempo acabar, e aí nenhuma aba recebe o painel.
 *
 * Nada que se mande para dentro de uma aba assim é processado: nem fechar o aviso, nem
 * interromper o script. O que funciona de fora é fechá-la. Quem chama reabre o mesmo
 * endereço depois de conectar.
 */

const http = require('http');
const { debug } = require('./logger');

function pedir(porta, caminho) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: porta, path: caminho, timeout: 4000 }, res => {
      let t = '';
      res.on('data', c => { t += c; });
      res.on('end', () => resolve(res.statusCode === 200 ? t : null));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function listarAbas(porta) {
  try {
    return JSON.parse(await pedir(porta, '/json/list')).filter(a => a.type === 'page' && a.webSocketDebuggerUrl);
  } catch (e) {
    return [];
  }
}

/** A aba executa um script trivial dentro do prazo? Na dúvida, diz que sim. */
function responde(aba, prazo) {
  return new Promise(resolve => {
    let ws;
    const fim = valor => { clearTimeout(limite); try { ws.close(); } catch (e) { /* já fechada */ } resolve(valor); };
    const limite = setTimeout(() => fim(false), prazo);
    try {
      ws = new WebSocket(aba.webSocketDebuggerUrl);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' } }));
      ws.onmessage = m => { if (JSON.parse(m.data).id === 1) fim(true); };
      ws.onerror = () => fim(true);
      ws.onclose = () => fim(true);
    } catch (e) {
      fim(true);
    }
  });
}

/** Abre um endereço pela porta de depuração, quando não há conexão do Playwright. */
function abrir(porta, url) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: porta, path: '/json/new?' + encodeURI(url), method: 'PUT', timeout: 4000 }, res => { res.resume(); res.on('end', resolve); });
    req.on('error', () => resolve());
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end();
  });
}

/** Fecha as abas que passaram o prazo inteiro sem responder. Devolve os endereços. */
async function fecharTravadas(porta, prazo = 8000, aindaVale = () => true) {
  if (typeof WebSocket === 'undefined') return [];        // Node antigo
  const abas = await listarAbas(porta);
  const vivas = await Promise.all(abas.map(a => responde(a, prazo)));
  const travadas = abas.filter((a, i) => !vivas[i]);
  // Muitas sem responder: o computador está sobrecarregado, ou o Chrome ainda não as
  // carregou. Fechar e reabrir custaria a ordem e o histórico delas à toa
  if (!travadas.length || travadas.length > Math.max(3, abas.length * 0.2)) return [];
  if (abas.length > 1 && travadas.length === abas.length) return [];
  if (!aindaVale()) return [];                            // conectou enquanto isso
  await Promise.all(travadas.map(a => pedir(porta, '/json/close/' + a.id)));
  debug(`abas sem resposta fechadas: ${travadas.length} de ${abas.length}`);
  return travadas.map(a => a.url);
}

module.exports = { fecharTravadas, listarAbas, abrir };
