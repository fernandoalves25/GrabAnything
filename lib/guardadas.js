'use strict';

/**
 * Abas que só carregam quando a pessoa as ativa.
 *
 * O pedido da página é respondido aqui mesmo, com uma folha de poucos bytes, no
 * endereço de verdade: o histórico, a barra de endereço e as sessões continuam certos.
 * Ao ficar visível a folha se recarrega, e esse segundo pedido segue para o site.
 */

const path = require('path');
const { debug } = require('./logger');

/**
 * O Playwright faz toda aba se achar visível e em foco. Além de gastar processador com
 * abas de fundo, isso esconde qual delas está ativa. Vale só para este processo.
 */
function semFocoFalso() {
  try {
    const { CRSession } = require(path.join(path.dirname(require.resolve('playwright-core/package.json')), 'lib/server/chromium/crConnection.js'));
    if (CRSession.prototype.__semFoco) return true;
    const enviar = CRSession.prototype.send;
    CRSession.prototype.send = function (metodo, params) {
      return enviar.call(this, metodo, metodo === 'Emulation.setFocusEmulationEnabled' ? { enabled: false } : params);
    };
    CRSession.prototype.__semFoco = true;
    return true;
  } catch (e) {
    debug(`foco das abas: ${e.message}`);
    return false;
  }
}

const seguro = t => String(t || '').replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

/** A loja do Chrome tem privilégios: uma resposta que não veio dela derruba o navegador inteiro. */
const intocavel = url => /^https:\/\/(chromewebstore|chrome)\.google\.com(\/|$)/i.test(url || '');

function folha(titulo) {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>${seguro(titulo)}</title>
<style>html{background:#0f172a;color:#94a3b8;font:15px system-ui}body{display:grid;place-items:center;height:90vh}button{font:inherit;padding:10px 18px;cursor:pointer}</style>
<body><button onclick="location.reload()">Carregar esta aba</button>
<script>(function(){var foi=false;function ver(){if(!foi&&document.visibilityState==='visible'){foi=true;location.reload()}}
document.addEventListener('visibilitychange',ver);ver()})()</script></body></html>`;
}

/**
 * Deixa a aba guardada.
 * @param url  endereço a abrir; vazio = o que a aba já tem
 */
async function guardar(page, { url = '', titulo = '' } = {}) {
  if (intocavel(url || page.url())) { if (url) await page.goto(url).catch(() => {}); return; }
  const cdp = await page.context().newCDPSession(page);
  let servida = false;
  cdp.on('Fetch.requestPaused', async ({ requestId }) => {
    try {
      if (!servida) {
        servida = true;
        await cdp.send('Fetch.fulfillRequest', {
          requestId, responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }, { name: 'cache-control', value: 'no-store' }],
          body: Buffer.from(folha(titulo || url)).toString('base64'),
        });
        return;
      }
      await cdp.send('Fetch.continueRequest', { requestId });
      await cdp.send('Fetch.disable');
      await cdp.detach();
    } catch (e) { /* a aba fechou */ }
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] });
  if (url) await cdp.send('Page.navigate', { url });
  else await cdp.send('Page.reload', { ignoreCache: true });
}

/** Endereço e título atuais, mesmo de uma aba que ainda não começou a carregar. */
async function atual(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const h = await cdp.send('Page.getNavigationHistory');
    return h.entries[h.currentIndex] || { url: '', title: '' };
  } finally {
    await cdp.detach().catch(() => {});
  }
}

module.exports = { semFocoFalso, guardar, atual, intocavel, folha };
