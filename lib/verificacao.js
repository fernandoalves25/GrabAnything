'use strict';

/**
 * Reconhece a tela que impede de entrar num site por idade ou por região.
 *
 * Três telas parecidas pedem respostas diferentes:
 *  - verificação de verdade (documento, selfie, bloqueio por país): 'idade' ou 'regiao';
 *  - o botão "tenho 18 anos, entrar": 'clique'. Trocar de rota não ajuda, porque a
 *    escolha fica num cookie e limpar os cookies faz a mesma tela voltar;
 *  - conferência de robô (Cloudflare e afins): 'robo'. Quem responde é a pessoa.
 */

const { dominioBase } = require('./url');

const ROBO = /just a moment|um momento|verify(ing)? (that )?you are (not a robot|(a )?human)|verificando se você é humano|n[aã]o (é|sou) um rob[oô]|verificação de segurança|checking your browser|captcha/i;

const IDADE = /verif(y|ying|ication of) (your |the )?age|\bage[- ](verification|check|assurance|estimation)|verifi(que|car|cação d[ea]|camos) (a |sua |a sua )?idade|comprov(e|ar|ação d[ea]) (a |sua |a sua |que )?(idade|tem 18|é maior)|(confirm|prove) (your age|(that )?you are (over|at least) 18)|confirm(e|ar) (a |sua |a sua )?idade/i;

// O que separa "clique para entrar" de "prove quem você é"
const PROVA = /selfie|documento|passaporte|passport|driver'?s licen[cs]e|government|\bid\b.{0,20}(card|scan|upload|document)|photo id|biom[eé]tri|facial|face scan|webcam|c[aâ]mera|cart[aã]o de cr[eé]dito|credit card|digital id|\bcpf\b|gov\.br|third[- ]party (age )?provider/i;

const REGIAO = /(not|isn'?t|no longer|currently un)\s?(currently )?available (in|from|to) (your|this) (country|region|state|location|area|jurisdiction)|(blocked|restricted|unavailable) in your (country|region|state|location|area|jurisdiction)|(access|content|site|website) (is |has been )?(blocked|restricted|disabled) (in|for|from) (your|users in)|n[aã]o (est[aá] |é )?dispon[ií]vel (em|no|na|para) (o )?(seu|sua) (pa[ií]s|regi[aã]o|estado|localidade|localiza[cç][aã]o)|(bloquead|restrit|indispon[ií]ve)\w* (em|no|na|para) (o )?(seu|sua) (pa[ií]s|regi[aã]o|estado|localidade|localiza[cç][aã]o)/i;

const ENTRAR = /\b(enter|entrar|continue|continuar|sim|yes)\b|\b18\b|\bi am over\b|sou maior/i;

// Empresas que conferem idade. O site manda para elas ou as põe num quadro na tela
const CONFERENTES = new Set(['yoti.com', 'agego.com', 'go.cam', 'verifymy.io', 'verifymyage.com', 'ageverif.com', 'agechecked.com', 'veriff.com', 'veriff.me',
  'incodesmile.com', 'allpasstrust.com', 'k-id.com', 'luciditi.co.uk', '1account.net', 'avsecure.com', 'privately.eu', 'ondato.com', 'persona.com', 'withpersona.com']);

// Contas do dia a dia: a troca automática, que apaga os cookies do site, não toca nelas
const CONTAS = /^(google|youtube|gmail|bing|live|microsoft|microsoftonline|office|outlook|msn|yahoo|duckduckgo|apple|icloud|facebook|instagram|threads|whatsapp|messenger|twitter|x|t|tiktok|linkedin|github|gitlab|discord|telegram|amazon|paypal|mercadolivre|mercadopago|netflix|spotify|twitch|steampowered|gov|jus)\./i;
const soSePedir = site => CONTAS.test(site);

const hostDe = u => { try { return new URL(u).hostname; } catch (e) { return ''; } };
const ehConferente = u => CONFERENTES.has(dominioBase(hostDe(u)));

const CAMINHO_IDADE = /\/(age[-_]?(verif\w*|check|gate)|verify[-_]?age|verificacao[-_]idade)(\/|\?|$)/i;

/** Endereço que só existe para verificar, e não o que a pessoa quis abrir. */
const ehDesvio = u => ehConferente(u) || CAMINHO_IDADE.test(u || '');

/**
 * Roda dentro da página: o que está na frente de tudo.
 * Só interessa a tela que cobre a página ou uma página quase vazia. O rodapé de
 * qualquer site adulto tem um link "verificação de idade", e ele não bloqueia nada.
 */
function lerTela() {
  const w = window.innerWidth, h = window.innerHeight;
  let tela = null;
  for (let e = document.elementFromPoint(w / 2, h / 2); e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
    if (e.id === 'vdl-host') break;
    const c = e.getBoundingClientRect();
    if (/fixed|absolute/.test(getComputedStyle(e).position) && Math.min(c.width, w) * Math.min(c.height, h) >= w * h * 0.35) tela = e;
  }
  const todo = ((document.body && document.body.innerText) || '').trim();
  const vazia = todo.length < 2500 && !document.querySelector('video');
  const origem = tela || (vazia ? document.body : null);
  const quadros = [...document.querySelectorAll('iframe[src]')].filter(f => {
    const c = f.getBoundingClientRect();
    return c.width >= 250 && c.height >= 200 && c.bottom > 0 && c.top < h;
  }).map(f => f.src).slice(0, 10);
  return {
    titulo: document.title.slice(0, 200),
    texto: origem ? origem.innerText.replace(/\s+/g, ' ').slice(0, 4000) : '',
    cobre: Boolean(tela),
    vazia,
    botoes: origem ? [...origem.querySelectorAll('button, a, input[type=submit], input[type=button], [role=button]')].map(b => (b.innerText || b.value || '').trim().slice(0, 80)).filter(Boolean).slice(0, 30) : [],
    quadros,
  };
}

/**
 * @param doc   { status, robo } da resposta do documento
 * @param tela  o que `lerTela` devolveu
 * @returns '' | 'idade' | 'regiao' | 'clique' | 'robo'
 */
function classificar({ url, doc, tela }) {
  const status = (doc && doc.status) || 0;
  const t = tela || { titulo: '', texto: '', botoes: [], quadros: [] };
  if (doc && doc.robo) return 'robo';
  if (ehConferente(url)) return 'idade';
  if (status === 451) return 'regiao';
  if (t.vazia && ROBO.test(t.titulo + ' ' + t.texto.slice(0, 600))) return 'robo';
  if (t.quadros.some(ehConferente)) return 'idade';
  // Num site normal, um vídeo avulso "não disponível no seu país" não é o site bloqueado
  if (t.vazia && REGIAO.test(t.titulo + ' ' + t.texto)) return 'regiao';

  const entra = t.botoes.some(b => ENTRAR.test(b));
  if (IDADE.test(t.titulo + ' ' + t.texto) || (CAMINHO_IDADE.test(url || '') && t.texto)) return PROVA.test(t.texto) || !entra ? 'idade' : 'clique';
  if (t.cobre && entra && /\b18\b/.test(t.texto)) return 'clique';
  return '';
}

// Popups comuns, que se pode esconder: aviso de cookies, newsletter, bloqueador, "tenho 18 anos"
const AVISO = /cookies?\b|newsletter|notifica[cç]|assine|inscreva|cadastre|subscribe|sign up|ad-?block|bloqueador|\b18\b|promo[cç]|oferta|discount|bem-vindo|welcome/i;

/** As mesmas regras, em texto, para o script que roda dentro da página (lib/limpeza.js). */
function regrasParaPagina() {
  return {
    textos: { robo: ROBO.source, idade: IDADE.source, prova: PROVA.source, regiao: REGIAO.source, entrar: ENTRAR.source, aviso: AVISO.source },
    conferentes: [...CONFERENTES],
  };
}

module.exports = { lerTela, classificar, ehConferente, ehDesvio, soSePedir, regrasParaPagina };
