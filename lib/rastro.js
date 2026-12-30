'use strict';

/**
 * O endereço que a pessoa queria, quando o site a levou para outro.
 *
 * Dois casos, com o mesmo remédio (um botão para voltar):
 *  - 'verificacao': pediu /video/123 e o site mandou para uma página genérica, de
 *    idade ou a capa. Muitas vezes a original nem chega a abrir, e confirmar a idade
 *    termina na capa, e não no vídeo. O endereço fica guardado durante todo o processo.
 *  - 'anuncio': a página estava aberta e foi trocada por outra. Isso costuma apagar a
 *    original do histórico, e o botão Voltar do Chrome não a alcança.
 *
 * Ele é esquecido quando a pessoa volta, digita outro endereço ou segue para outro conteúdo.
 */

const { dominioBase } = require('./url');
const { ehConferente, ehDesvio, soSePedir } = require('./verificacao');

// Tempo mínimo na página para um anúncio tê-la tirado de alguém: encurtador passa em menos
const VISTA = 800;
// Até aqui, uma troca por script é do site, e não resposta a um clique
const LOGO = 2500;
const SOZINHO = /^(scriptInitiated|metaTagRefresh|httpHeaderRefresh|other)$/;

const siteDe = url => {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? dominioBase(u.hostname) : ''; } catch (e) { return ''; }
};

/** O que identifica o conteúdo: os trechos do caminho e os valores da busca. */
function marcas(url) {
  try {
    const u = new URL(url);
    const caminho = u.pathname.toLowerCase().split('/').filter(Boolean);
    const busca = [...u.searchParams.values()].map(v => v.toLowerCase()).filter(v => v.length >= 3);
    return { caminho, busca };
  } catch (e) {
    return { caminho: [], busca: [] };
  }
}

/** O endereço final não tem mais nada do conteúdo pedido? */
function perdeu(pedido, final) {
  const a = marcas(pedido);
  // O valor da busca (?viewkey=abc) diz mais do que o nome do arquivo (view_video.php), e
  // um número ou o fim do caminho dizem mais do que "video" ou "watch"
  const lista = a.busca.length ? a.busca : a.caminho;
  const peso = (s, i) => (/\d/.test(s) ? 20 : 0) + Math.min(s.length, 30) + (i === lista.length - 1 ? 5 : 0);
  const p = lista.map((s, i) => ({ s, n: peso(s, i) })).sort((x, y) => y.n - x.n).map(x => x.s)[0];
  if (!p) return false;
  const f = marcas(final);
  return ![...f.caminho, ...f.busca].some(s => s === p || (p.length >= 2 && s.startsWith(p)) || (p.length >= 5 && s.includes(p)));
}

/** Página de passagem: a de verificação, ou uma mais rasa que a pedida (a capa, /entrar). */
function generica(pedido, final) {
  const fundo = m => m.caminho.length + (m.busca.length ? 1 : 0);
  return ehDesvio(final) || fundo(marcas(final)) < fundo(marcas(pedido));
}

/** O mesmo site, o mesmo nome em outro país (site.com e site.com.br), ou quem confere a idade. */
function daMesmaCasa(pedido, final) {
  const a = siteDe(pedido), b = siteDe(final);
  return Boolean(a && b) && (a === b || ehConferente(final) || (/[a-z]/.test(a) && a.split('.')[0] === b.split('.')[0]));
}

class Rastro {
  constructor() {
    this.atual = null;          // { url, desde }
    this.pedido = null;         // { motivo, url } de uma saída que a própria página pediu
    this.original = '';
    this.modo = '';             // 'verificacao' | 'anuncio'
    this.talvez = '';           // seria a original, se esta tela for mesmo de verificação
    this.jaFoi = '';            // original para a qual a pessoa acabou de voltar
  }

  _guardar(url, modo) { this.original = url; this.modo = modo; }

  esquecer() { this.original = ''; this.modo = ''; this.talvez = ''; }

  /** A página pediu para ir a outro endereço. Digitar ou usar favorito não passa por aqui. */
  pediu(motivo, url) {
    this.pedido = { motivo, url };
  }

  /** O endereço mudou sem trocar de página (sites que carregam tudo por JavaScript). */
  dentro(url, agora = Date.now()) {
    if (!this.atual) return;
    const antes = this.atual.url;
    if (!this.original && agora - this.atual.desde < LOGO && !soSePedir(siteDe(antes))
        && daMesmaCasa(antes, url) && (ehDesvio(url) || (perdeu(antes, url) && generica(antes, url)))) this._guardar(antes, 'verificacao');
    this.atual.url = url;
  }

  /**
   * A guia mostra outro documento.
   * @param raiz  o primeiro endereço pedido, antes dos redirecionamentos do servidor
   */
  mudou(url, { voltou = false, agora = Date.now(), raiz = '' } = {}) {
    const antes = this.atual, pedido = this.pedido;
    this.pedido = null;
    if (antes && antes.url === url) return;                     // atualizou
    this.atual = { url, desde: agora };
    this.talvez = '';
    if (voltou) { this.esquecer(); return; }

    const sozinho = Boolean(pedido) && SOZINHO.test(pedido.motivo);
    if (this.modo === 'verificacao') {
      if (!ehDesvio(url) && !perdeu(this.original, url)) { this.esquecer(); return; }         // chegou
      // Ainda no caminho: respondeu à verificação, caiu na capa. Só outro conteúdo encerra
      if (pedido && (sozinho || !daMesmaCasa(this.original, url) || generica(this.original, url))) return;
      this.esquecer();
      if (pedido) return;
    }

    // Pediu uma página e recebeu outra, que não é ela
    const candidatas = [raiz !== url ? raiz : '', sozinho && antes ? antes.url : ''];
    for (const c of candidatas) {
      if (!c || !daMesmaCasa(c, url) || soSePedir(siteDe(c)) || !(ehDesvio(url) || perdeu(c, url)) || ehDesvio(c)) continue;
      const doSite = c === candidatas[0] || agora - antes.desde < LOGO;
      if (ehDesvio(url) || (doSite && generica(c, url))) { this._guardar(c, 'verificacao'); return; }
      this.talvez = this.talvez || c;
    }

    const de = antes ? siteDe(antes.url) : '', para = siteDe(url);
    if (!de || !pedido) { this.original = ''; this.modo = ''; return; }
    if (this.original) {
      // Anúncio que leva a outro anúncio: a original continua sendo a primeira
      if (siteDe(this.original) === para || (de === para && !sozinho)) this.esquecer();
      return;
    }
    if (de === para) return;
    // Link comum para fora é escolha da pessoa. Link do próprio site que acaba em outro não é
    if ((sozinho || siteDe(pedido.url) === de) && (agora - antes.desde >= VISTA || antes.url === this.jaFoi)) this._guardar(antes.url, 'anuncio');
  }

  /** A tela foi reconhecida como verificação ('idade', 'regiao' ou 'clique'). Mudou algo? */
  confirmar(tipo) {
    if (this.original || !this.talvez) return false;
    if (tipo !== 'idade' && tipo !== 'regiao' && !(tipo === 'clique' && generica(this.talvez, this.atual.url))) return false;
    this._guardar(this.talvez, 'verificacao');
    return true;
  }

  /** A original sumiu do histórico por uma troca dentro do mesmo site. */
  substituida(url) {
    if (!this.original) this._guardar(url, 'anuncio');
  }

  /** A pessoa quer voltar. Devolve o endereço. */
  voltar() {
    const url = this.original;
    this.esquecer();
    this.jaFoi = url;
    return url;
  }
}

module.exports = { Rastro, perdeu, generica };
