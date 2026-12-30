'use strict';

const crypto = require('crypto');

const decodificar = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };

/**
 * Aceita as formas em que os serviços de proxy entregam o endereço:
 * `http://usuario:senha@host:porta`, `socks5://...`, `host:porta` e `host:porta:usuario:senha`.
 */
function lerProxy(texto) {
  const t = String(texto || '').trim();
  if (!t || /\s/.test(t)) return null;

  const solto = t.match(/^([\w.-]+):(\d{1,5}):([^:@]+):(.+)$/);
  let p;
  if (solto && !t.includes('://')) {
    p = { tipo: 'http', host: solto[1], porta: +solto[2], usuario: solto[3], senha: solto[4] };
  } else {
    const m = t.match(/^(?:(https?|socks5h?):\/\/)?(?:([^:@/]*)(?::(.*))?@)?([\w.-]+):(\d{1,5})\/?$/i);
    if (!m) return null;
    p = {
      tipo: (m[1] || 'http').toLowerCase().replace('socks5h', 'socks5'),
      host: m[4], porta: +m[5], usuario: decodificar(m[2] || ''), senha: decodificar(m[3] || ''),
    };
  }
  return p.porta > 0 && p.porta < 65536 ? p : null;
}

/** Para mostrar na tela e no registro: nunca com a senha. */
function mascarar(texto) {
  const p = lerProxy(texto);
  if (!p) return '';
  return `${p.tipo}://${p.usuario ? p.usuario.slice(0, 2) + '•••@' : ''}${p.host}:${p.porta}`;
}

/** O contrário de `lerProxy`: um endereço só, com o tipo explícito. */
function montar(p) {
  const conta = p.usuario ? `${encodeURIComponent(p.usuario)}:${encodeURIComponent(p.senha)}@` : '';
  return `${p.tipo}://${conta}${p.host}:${p.porta}`;
}

/** Identifica o proxy sem a senha: trocá-la não o transforma em outro. */
function idDe(p) {
  return crypto.createHash('sha1').update(`${p.host}:${p.porta}:${p.usuario}`).digest('hex').slice(0, 8);
}

module.exports = { lerProxy, mascarar, montar, idDe };
