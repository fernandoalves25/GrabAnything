'use strict';

/**
 * Tira o que atrapalha ver a página: borrado aplicado em vídeo e imagem, e popups
 * na frente do conteúdo.
 *
 * Nada é apagado: os popups são escondidos, e desligar a opção os traz de volta.
 *
 * Ficam sempre de fora a conferência de robô e a verificação exigida de idade ou
 * região. São telas que a pessoa precisa responder (ou que acionam o proxy), e
 * escondê-las só deixaria a página travada sem explicação.
 */

const verificacao = require('./verificacao');

/**
 * Roda dentro da página e continua de olho no que aparecer depois.
 * Autocontida: vai para o navegador pelo `toString()`.
 */
function limpar({ regras, borrado, popups }) {
  const CHAVE = '__astalaLimpeza';
  if (window[CHAVE]) { window[CHAVE].ajustar({ borrado, popups }); return window[CHAVE].contagem(); }

  const re = {};
  for (const k of Object.keys(regras.textos)) re[k] = new RegExp(regras.textos[k], 'i');
  const conferentes = regras.conferentes;
  const NOME_DE_POPUP = /pop-?(up|under|over)|modal|overlay|interstitial|newsletter|subscribe|ad-?block|cookie|consent|gdpr|lgpd|disclaimer|age-?(gate|warning|modal)|backdrop|splash/i;
  const CONVERSA = /chat|intercom|zendesk|tawk|crisp|helpdesk|whats/i;
  const CAPTCHA = /captcha|turnstile|challenges\.cloudflare|arkoselabs|funcaptcha|datadome/i;
  const VOLTAS = 6;              // popup que insiste em voltar mais que isto fica em paz

  const opcoes = { borrado, popups };
  const escondidos = new Map();  // elemento -> { antes, prioridade, vezes }
  const daPessoa = new WeakSet();
  let nitidos = 0, rolagem = null, ultimoGesto = 0;

  const estilo = (e, pseudo) => getComputedStyle(e, pseudo);
  const nosso = e => e.id === 'vdl-host';
  const hostDe = u => { try { return new URL(u, location.href).hostname; } catch (e) { return ''; } };
  const base = h => { const p = h.split('.'); return p.slice(p.length > 2 && p[p.length - 1].length === 2 && p[p.length - 2].length <= 3 ? -3 : -2).join('.'); };
  const deFora = u => { const h = hostDe(u); return Boolean(h) && base(h) !== base(location.hostname); };

  // ---------- borrado ----------
  const BLUR = /blur\((?!0(px)?\))[^)]*\)/gi;

  const filtroSemBlur = f => {
    if (!f || f === 'none') return null;
    let novo = f.replace(BLUR, '');
    // filter: url(#x) apontando para um borrado em SVG
    novo = novo.replace(/url\("?[^")]*#([^")]+)"?\)/g, (tudo, id) => {
      const alvo = document.getElementById(id);
      return alvo && alvo.querySelector('feGaussianBlur') ? '' : tudo;
    });
    return novo === f ? null : (novo.trim() || 'none');
  };

  /** Cópia borrada da capa que muitos players põem atrás do vídeo: é fundo, não censura. */
  const ehFundo = e => {
    const c = e.getBoundingClientRect();
    if (c.width < 40 || c.height < 40) return false;
    let perto = e.parentElement;
    for (let n = 0; n < 2 && perto && perto.parentElement && perto.parentElement !== document.body; n++) perto = perto.parentElement;
    const x = c.left + c.width / 2, y = c.top + c.height / 2;
    // Pela posição, e não por quem está sob o ponto: fora da área visível isso não responde
    return Boolean(perto) && [...perto.querySelectorAll('video, img, canvas, iframe')].slice(0, 200).some(m => {
      if (m === e || !(e.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      const r = m.getBoundingClientRect();
      return r.width >= c.width * 0.25 && r.left < x && r.right > x && r.top < y && r.bottom > y;
    });
  };

  const desborrar = () => {
    const visto = new Set();
    const limparUm = (e, midia) => {
      const s = estilo(e);
      const novo = filtroSemBlur(s.filter);
      if (novo !== null && !(midia && ehFundo(e))) { e.style.setProperty('filter', novo, 'important'); nitidos += 1; }
    };
    const vidro = e => {                       // placa de vidro fosco por cima da mídia
      if (/blur\(/.test(estilo(e).backdropFilter || '')) { e.style.setProperty('backdrop-filter', 'none', 'important'); nitidos += 1; }
      for (const p of ['::before', '::after']) {
        const s = estilo(e, p);
        if (s.content !== 'none' && (/blur\(/.test(s.backdropFilter || '') || /blur\(/.test(s.filter)) && !e.hasAttribute('data-astala-nitido')) {
          e.setAttribute('data-astala-nitido', '');
          nitidos += 1;
        }
      }
    };
    const midias = document.querySelectorAll('video, img, canvas, picture, iframe, [style*="background-image"], [style*="background:"]');
    for (let i = 0; i < midias.length && i < 4000; i++) {
      const m = midias[i];
      if (nosso(m)) continue;
      limparUm(m, true);
      for (let e = m.parentElement; e && !visto.has(e); e = e.parentElement) { visto.add(e); limparUm(e, false); }
      // A placa costuma ser irmã da mídia ou da moldura dela
      for (let e = m, n = 0; e && e.parentElement && n < 3; e = e.parentElement, n++) {
        const irmaos = e.parentElement.children;
        if (visto.has(irmaos)) break;
        visto.add(irmaos);
        if (irmaos.length > 60) break;
        vidro(e.parentElement);
        for (const x of irmaos) if (!nosso(x)) vidro(x);
      }
    }
  };

  // ---------- popups ----------
  const texto = e => (e.innerText || '').replace(/\s+/g, ' ').slice(0, 4000);

  /** Conferência de robô, ou verificação de idade ou região que o site exige. */
  const exigida = e => {
    const quadros = [...(e.tagName === 'IFRAME' ? [e] : []), ...e.querySelectorAll('iframe')];
    if (quadros.some(q => { const h = hostDe(q.src || ''); return CAPTCHA.test(q.src || '') || conferentes.some(c => h === c || h.endsWith('.' + c)); })) return true;
    if (e.querySelector('[class*="captcha" i], [id*="captcha" i], .cf-turnstile')) return true;
    const t = texto(e);
    if (re.robo.test(t) || re.regiao.test(t)) return true;
    if (!re.idade.test(t)) return false;
    const entra = [...e.querySelectorAll('button, a, input[type=submit], input[type=button], [role=button]')].some(b => re.entrar.test(b.innerText || b.value || ''));
    return re.prova.test(t) || !entra;
  };

  const protegido = e => exigida(e) || Boolean(e.querySelector('input[type="password"]'));

  /** A camada mais de fora que está solta por cima da página. */
  const camadaDe = e => {
    let achada = null;
    for (; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      if (nosso(e)) return null;
      const s = estilo(e);
      if (s.position === 'fixed' || (s.position === 'absolute' && parseInt(s.zIndex, 10) >= 10)) achada = e;
    }
    return achada;
  };

  const visivel = e => {
    const c = e.getBoundingClientRect();
    return Math.max(0, Math.min(c.right, innerWidth) - Math.max(c.left, 0)) * Math.max(0, Math.min(c.bottom, innerHeight) - Math.max(c.top, 0)) / (innerWidth * innerHeight);
  };

  /** Um aplicativo inteiro pode morar numa camada fixa: sem ela, sobraria uma página vazia. */
  const sobraPagina = e => {
    if ((document.body.innerText || '').length - (e.innerText || '').length >= 200) return true;
    return [...document.querySelectorAll('video, img, iframe')].some(m => !e.contains(m) && !m.closest('[data-astala-fora]') && m.getBoundingClientRect().width >= 120);
  };

  const ehPopup = e => {
    const parte = visivel(e), s = estilo(e);
    if (parte < 0.015 || s.visibility === 'hidden') return false;
    if (document.fullscreenElement && e.contains(document.fullscreenElement)) return false;
    // O player que acompanha a rolagem, ou o vídeo aberto por cima
    const video = [...document.querySelectorAll('video')].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    if (video && e.contains(video) && !deFora(video.currentSrc || location.href)) return false;

    const quadros = [...(e.tagName === 'IFRAME' ? [e] : []), ...e.querySelectorAll('iframe')];
    const nome = `${e.id} ${typeof e.className === 'string' ? e.className : ''} ${e.getAttribute('role') === 'dialog' || e.getAttribute('aria-modal') === 'true' || e.tagName === 'DIALOG' ? 'modal' : ''}`;
    const escrito = (e.innerText || '').trim();
    // Folha invisível que transforma qualquer clique em anúncio
    const armadilha = parte >= 0.5 && !escrito && !e.querySelector('video, img, input, button, canvas, svg');
    const anuncio = quadros.length > 0 && quadros.every(q => !q.src || deFora(q.src)) && !CONVERSA.test(nome + quadros.map(q => q.src).join(' ')) && escrito.length < 200;

    // Apareceu logo depois de um clique: é o menu, a foto ou o login que a pessoa abriu
    if (!escondidos.has(e) && Date.now() - ultimoGesto < 1200) daPessoa.add(e);
    if (daPessoa.has(e)) return (armadilha || (anuncio && parte >= 0.5)) && !protegido(e);

    const cobre = parte >= 0.5 && s.position !== 'sticky' && sobraPagina(e);
    // `absolute` só conta quando cobre a tela: numa página normal ele posiciona de tudo
    const solto = s.position === 'fixed' && (NOME_DE_POPUP.test(nome) || re.aviso.test(escrito.slice(0, 600))) && !e.matches('header, nav') && !e.querySelector('nav');
    if (!cobre && !solto && !(anuncio && s.position === 'fixed')) return false;
    return !protegido(e);
  };

  const esconder = e => {
    const r = escondidos.get(e) || { antes: e.style.getPropertyValue('display'), prioridade: e.style.getPropertyPriority('display'), vezes: 0 };
    if (r.vezes >= VOLTAS) return;
    r.vezes += 1;
    escondidos.set(e, r);
    // Um <dialog> modal desliga o resto da página enquanto estiver aberto, mesmo invisível
    if (e.tagName === 'DIALOG' && e.open) { try { e.close(); } catch (x) { /* já fechado */ } }
    e.setAttribute('data-astala-fora', '');
    e.style.setProperty('display', 'none', 'important');
  };

  /** Com o popup vem a trava: rolagem desligada e conteúdo sem responder a clique. */
  const destravar = () => {
    const raiz = document.documentElement, corpo = document.body;
    if (!rolagem) rolagem = [raiz, corpo].map(e => ({ e, css: e.style.cssText }));
    for (const e of [raiz, corpo]) {
      const s = estilo(e);
      if (/hidden|clip/.test(s.overflowY)) e.style.setProperty('overflow', 'auto', 'important');
      if (s.pointerEvents === 'none') e.style.setProperty('pointer-events', 'auto', 'important');
      if (s.position === 'fixed') e.style.setProperty('position', 'static', 'important');
    }
    // Presos na altura da janela, o conteúdo rolaria num quadro por dentro: a rolagem
    // da página, o teclado e o que carrega ao descer não funcionariam
    if (raiz.scrollHeight <= innerHeight + 2 && corpo.scrollHeight > innerHeight + 2) {
      raiz.style.setProperty('overflow', 'auto', 'important');
      corpo.style.setProperty('overflow', 'visible', 'important');
      for (const e of [raiz, corpo]) e.style.setProperty('height', 'auto', 'important');
    }
    for (const e of corpo.children) if (e.hasAttribute('inert')) e.removeAttribute('inert');
  };

  /** O que está solto na frente da página agora. */
  const camadas = () => {
    const candidatos = new Set();
    for (let x = 1; x <= 9; x += 2) {
      for (let y = 1; y <= 9; y += 2) {
        for (const e of document.elementsFromPoint(innerWidth * x / 10, innerHeight * y / 10)) {
          const c = camadaDe(e);
          if (c) candidatos.add(c);
        }
      }
    }
    for (const e of document.querySelectorAll('dialog[open]')) if (!nosso(e)) candidatos.add(e);
    return [...candidatos];
  };

  const tirarPopups = lista => {
    if (lista.some(protegido)) return;            // o fundo escuro atrás dela também fica
    const fora = lista.filter(ehPopup);
    for (const e of fora) esconder(e);
    if (fora.length || (escondidos.size && !lista.some(e => daPessoa.has(e)))) destravar();
  };

  const devolver = () => {
    for (const [e, r] of escondidos) {
      e.removeAttribute('data-astala-fora');
      if (r.antes) e.style.setProperty('display', r.antes, r.prioridade); else e.style.removeProperty('display');
    }
    escondidos.clear();
    if (rolagem) for (const { e, css } of rolagem) e.style.cssText = css;
    rolagem = null;
  };

  // ---------- de olho ----------
  let marcado = null, ultima = 0;
  const varrer = () => {
    marcado = null;
    ultima = Date.now();
    if (!document.body) return;
    if (!opcoes.popups && !opcoes.borrado) return;
    try {
      const lista = camadas();
      if (lista.some(exigida)) return;            // a página espera uma resposta da pessoa
      if (opcoes.popups) tirarPopups(lista);
      if (opcoes.borrado) desborrar();
    } catch (e) { /* página trocando */ }
  };
  // Uma barra de progresso muda o estilo dezenas de vezes por segundo
  const agendar = () => { if (!marcado) marcado = setTimeout(varrer, Math.max(120, 700 - (Date.now() - ultima))); };

  for (const tipo of ['pointerdown', 'keydown']) window.addEventListener(tipo, e => { if (e.isTrusted) ultimoGesto = Date.now(); }, { capture: true, passive: true });
  new MutationObserver(agendar).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'open', 'hidden'] });
  window.addEventListener('scroll', agendar, { passive: true });
  try {
    const folha = new CSSStyleSheet();
    folha.replaceSync('[data-astala-nitido]::before, [data-astala-nitido]::after { filter: none !important; backdrop-filter: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, folha];
  } catch (e) { /* navegador sem suporte */ }

  const contagem = () => ({ popups: escondidos.size, nitidos });
  Object.defineProperty(window, CHAVE, { value: {
    contagem,
    ajustar(novas) {
      Object.assign(opcoes, novas);
      if (!opcoes.popups) devolver();
      varrer();
    },
  } });
  varrer();
  return contagem();
}

/** Argumento de `limpar`, com as mesmas regras que reconhecem as telas de verificação. */
function argumento({ borrado, popups }) {
  return { borrado, popups, regras: verificacao.regrasParaPagina() };
}

module.exports = { limpar, argumento };
