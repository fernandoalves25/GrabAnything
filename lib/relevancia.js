'use strict';

/**
 * O que é o vídeo da página e o que é resto: prévias que tocam ao passar o mouse,
 * anúncios em caixinhas e a gravação de um vídeo que já tem link melhor.
 *
 * Nada é descartado aqui. O resto só vai para um grupo recolhido no fim da lista,
 * então um palpite errado custa um clique, e não a mídia.
 */

const { dominioBase } = require('./url');

const MB = 1024 * 1024;
const VIDEO = new Set(['VIDEO', 'HLS', 'DASH', 'MSE']);
const PREVIA_RE = /(^|[/_.-])(previews?|thumbs?|teasers?|hover|sprites?)([/_.-]|$)/i;

const LONGO = 60;               // segundos
const GRANDE = 10 * MB;
const PREVIA_MAX = 1 * MB;
const ANUNCIO_MAX = 8 * MB;

function partes(url) {
  try {
    const u = new URL(url);
    return { site: dominioBase(u.hostname), caminho: u.hostname + u.pathname };
  } catch (e) {
    return { site: '', caminho: '' };
  }
}

/** Tamanho de caixa de anúncio (300x250, 728x90, 300x600...), não de player. */
function caixaDeAnuncio(largura, altura) {
  if (!largura || !altura) return false;        // escondido: ainda não dá para saber
  return largura <= 336 || altura <= 110 || largura * altura < 130000;
}

/** Os itens que devem ir para o grupo recolhido. `pagina` é o endereço da aba. */
function secundarios(itens, pagina) {
  const fora = new Set();
  // O que a pessoa pediu (colou, mandou baixar) nunca sai da frente
  const candidatos = itens.filter(e => VIDEO.has(e.kind) && e.state === 'idle' && e.origin !== 'manual');

  for (const e of candidatos) {
    if (e.recusado || e.moldura === 'pequena' || (e.kind === 'VIDEO' && PREVIA_RE.test(partes(e.url).caminho))) fora.add(e);
  }

  const restantes = itens.filter(e => VIDEO.has(e.kind) && !fora.has(e));
  const longo = restantes.filter(e => (e.kind === 'HLS' || e.kind === 'DASH') && e.duration >= LONGO).sort((a, b) => b.duration - a.duration)[0];
  const maior = restantes.filter(e => e.kind === 'VIDEO' && e.totalSize >= GRANDE).sort((a, b) => b.totalSize - a.totalSize)[0];
  // Vídeo curto também é vídeo: na falta de um grande, vale o que a própria página
  // (e não um iframe) carregou do próprio site
  const daCasa = pagina ? partes(pagina).site : '';
  const pequeno = maior || longo || !daCasa ? null : restantes
    .filter(e => e.kind === 'VIDEO' && e.moldura === '' && e.totalSize >= PREVIA_MAX && partes(e.url).site === daCasa)
    .sort((a, b) => b.totalSize - a.totalSize)[0];
  const principal = maior || longo || pequeno;

  if (principal) {
    const site = partes(principal.url).site;
    for (const e of candidatos) {
      if (fora.has(e) || e === principal) continue;
      if (e.kind === 'VIDEO' && e.totalSize > 0) {
        const deFora = partes(e.url).site !== site;
        const bemMenor = principal === longo || e.totalSize * 4 < principal.totalSize;
        if (e.totalSize < PREVIA_MAX || (deFora && bemMenor && e.totalSize < ANUNCIO_MAX)) fora.add(e);
      }
      // Vinheta de 15 s antes do vídeo de 10 minutos, ou a câmera ao vivo de um anúncio
      // (a playlist dela só guarda os últimos segundos)
      if ((e.kind === 'HLS' || e.kind === 'DASH') && e.duration > 0 && e.duration < LONGO
          && (partes(e.url).site !== site || (longo && e.duration * 4 < longo.duration))) fora.add(e);
      // O player usa MediaSource para tocar o mesmo vídeo, e o link vem completo
      if (e.kind === 'MSE' && principal !== pequeno) fora.add(e);
    }
  }

  // O mesmo arquivo por dois endereços (o botão de download e o player)
  const vistos = new Set();
  for (const e of itens) {
    if (e.kind !== 'VIDEO' || fora.has(e) || !(e.totalSize >= PREVIA_MAX)) continue;
    const id = `${e.totalSize}|${e.quality || ''}`;
    if (vistos.has(id) && candidatos.includes(e)) fora.add(e);
    vistos.add(id);
  }

  // Sem nenhum vídeo sobrando, o "resto" é tudo o que há: fica à vista
  return itens.some(e => VIDEO.has(e.kind) && !fora.has(e)) ? fora : new Set();
}

module.exports = { secundarios, caixaDeAnuncio };
