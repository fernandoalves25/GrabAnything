'use strict';

/**
 * Identidade de URLs: o que é a mesma mídia, e o que é o mesmo site.
 */

// Parâmetros que mudam a cada carregamento e não identificam a mídia
const PARAM_VOLATIL = /^(token|expires?|signature|sig|hash|md5|st|e|ttl|_|rnd|random|nocache|cb|session|sid|ip|client|range|start|begin|time|ts|now)$/i;

// Um segmento de caminho que é só um token opaco ou um timestamp
const SEGMENTO_VOLATIL = /^([A-Za-z0-9_-]{22,}={0,2}|[0-9a-f]{24,}|\d{10,})$/;

// Sufixos de duas partes: em `loja.com.br` o domínio é `loja.com.br`, não `com.br`
const SUFIXOS_DUPLOS = new Set(['co.uk', 'com.br', 'net.br', 'org.br', 'com.au', 'co.jp', 'co.kr', 'com.mx', 'com.ar', 'com.pt', 'co.in', 'com.tr']);

/** URL sem os tokens de expiração que mudam a cada carregamento. */
function urlEstavel(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (PARAM_VOLATIL.test(k)) u.searchParams.delete(k);

    // O token também aparece no caminho (`/<TOKEN>==,1787698800/media=hls4/...`).
    // Sem normalizar isso, cada recarga vira um item novo no painel.
    const caminho = u.pathname.split('/').map(seg => {
      const semExpiry = seg.replace(/,\d{9,}$/, '');
      return SEGMENTO_VOLATIL.test(semExpiry) ? '*' : semExpiry;
    }).join('/');

    return u.origin + caminho + (u.search || '');
  } catch (e) {
    return String(url).slice(0, 300);
  }
}

/** `cdn.loja.com.br` -> `loja.com.br`. IPs e nomes sem ponto voltam inteiros. */
function dominioBase(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h;
  const partes = h.split('.');
  const duplo = SUFIXOS_DUPLOS.has(partes.slice(-2).join('.'));
  return partes.slice(duplo ? -3 : -2).join('.');
}

/** As duas URLs são do mesmo site (e sem rebaixar de https para http)? */
function mesmoSite(a, b) {
  try {
    const ua = new URL(a), ub = new URL(b);
    if (ua.protocol === 'https:' && ub.protocol === 'http:') return false;
    return dominioBase(ua.hostname) === dominioBase(ub.hostname);
  } catch (e) {
    return false;
  }
}

module.exports = { urlEstavel, dominioBase, mesmoSite, SUFIXOS_DUPLOS };
