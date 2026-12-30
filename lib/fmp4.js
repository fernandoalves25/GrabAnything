'use strict';

/**
 * Reorganização de MP4 fragmentado gravado do MediaSource.
 *
 * O gravador guarda os pedaços na ordem em que o player os mandou, e essa ordem
 * não é a do vídeo: quem volta ou pula trechos repete e embaralha pedaços, e uma
 * troca de qualidade traz outro cabeçalho no meio do arquivo. Aqui os pedaços
 * são remontados pela linha do tempo, como o próprio navegador faz: onde dois
 * cobrem o mesmo instante, vale o que chegou por último.
 */

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

// Caixas que podem aparecer no nível de cima. Qualquer outra coisa indica que a
// gravação foi cortada no meio de um pedaço.
const CONHECIDAS = new Set(['ftyp', 'styp', 'moov', 'moof', 'mdat', 'sidx', 'ssix', 'emsg', 'prft', 'free', 'skip', 'mfra', 'uuid', 'pssh', 'meta']);

/** Percorre as caixas dentro de um trecho de buffer. */
function* caixas(buf, inicio = 0, fim = buf.length) {
  let p = inicio;
  while (p + 8 <= fim) {
    let tamanho = buf.readUInt32BE(p);
    const tipo = buf.toString('latin1', p + 4, p + 8);
    let cabecalho = 8;
    if (tamanho === 1 && p + 16 <= fim) { tamanho = Number(buf.readBigUInt64BE(p + 8)); cabecalho = 16; }
    else if (tamanho === 0) tamanho = fim - p;
    if (tamanho < cabecalho || p + tamanho > fim) return;
    yield { tipo, corpo: p + cabecalho, fim: p + tamanho };
    p += tamanho;
  }
}

function achar(buf, caminho, inicio = 0, fim = buf.length) {
  for (const c of caixas(buf, inicio, fim)) {
    if (c.tipo !== caminho[0]) continue;
    if (caminho.length === 1) return c;
    const r = achar(buf, caminho.slice(1), c.corpo, c.fim);
    if (r) return r;
  }
  return null;
}

/** Lê do cabeçalho o que é preciso para posicionar os pedaços no tempo. */
function lerInit(buf) {
  const mdhd = achar(buf, ['moov', 'trak', 'mdia', 'mdhd']);
  if (!mdhd) return null;
  const trex = achar(buf, ['moov', 'mvex', 'trex']);
  return {
    escala: buf.readUInt32BE(mdhd.corpo + (buf[mdhd.corpo] === 1 ? 20 : 12)),
    duracaoPadrao: trex ? buf.readUInt32BE(trex.corpo + 12) : 0,
    h26x: ['avc1', 'avc3', 'hvc1', 'hev1'].some(c => buf.includes(c, 0, 'latin1')),
    cifrado: buf.includes('encv', 0, 'latin1') || buf.includes('enca', 0, 'latin1'),
  };
}

/** Início e fim de um \`moof\`, em segundos. */
function tempoDoMoof(buf, init) {
  const traf = achar(buf, ['moof', 'traf']);
  if (!traf) return null;
  let inicio = null, duracaoPadrao = init.duracaoPadrao, soma = 0;

  for (const c of caixas(buf, traf.corpo, traf.fim)) {
    const p = c.corpo;
    if (c.tipo === 'tfdt') {
      inicio = buf[p] === 1 ? Number(buf.readBigUInt64BE(p + 4)) : buf.readUInt32BE(p + 4);
    } else if (c.tipo === 'tfhd') {
      const flags = buf.readUIntBE(p + 1, 3);
      let q = p + 8;
      if (flags & 0x1) q += 8;
      if (flags & 0x2) q += 4;
      if (flags & 0x8) duracaoPadrao = buf.readUInt32BE(q);
    } else if (c.tipo === 'trun') {
      const flags = buf.readUIntBE(p + 1, 3);
      const n = buf.readUInt32BE(p + 4);
      if (!(flags & 0x100)) { soma += n * duracaoPadrao; continue; }
      let q = p + 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
      const passo = 4 + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
      for (let i = 0; i < n && q + 4 <= c.fim; i++, q += passo) soma += buf.readUInt32BE(q);
    }
  }
  if (inicio === null) return null;
  return { inicio: inicio / init.escala, fim: (inicio + soma) / init.escala };
}

/** Soma um deslocamento (em unidades da trilha) ao tempo de cada `tfdt`. */
function deslocar(buf, delta) {
  const moof = achar(buf, ['moof']);
  if (!moof || !delta) return buf;
  for (const traf of caixas(buf, moof.corpo, moof.fim)) {
    if (traf.tipo !== 'traf') continue;
    const t = achar(buf, ['tfdt'], traf.corpo, traf.fim);
    if (!t) continue;
    if (buf[t.corpo] === 1) {
      buf.writeBigUInt64BE(BigInt(Math.max(0, Number(buf.readBigUInt64BE(t.corpo + 4)) + delta)), t.corpo + 4);
    } else {
      buf.writeUInt32BE(Math.max(0, Math.min(0xffffffff, buf.readUInt32BE(t.corpo + 4) + delta)), t.corpo + 4);
    }
  }
  return buf;
}

/** Põe os pedaços em ordem de tempo; o que chegou depois substitui o que cobria o mesmo trecho. */
function montarLinha(pedacos) {
  const FOLGA = 0.02;
  let linha = [];
  for (const novo of pedacos) {
    const ultimo = linha[linha.length - 1];
    if (ultimo && novo.inicio >= ultimo.inicio + FOLGA && novo.inicio >= ultimo.fim - FOLGA) { linha.push(novo); continue; }   // caso comum
    linha = linha.filter(p => p.inicio < novo.inicio - FOLGA || p.inicio >= novo.fim - FOLGA);
    linha.push(novo);
    linha.sort((a, b) => a.inicio - b.inicio);
  }
  return linha;
}

/**
 * Remonta uma trilha gravada.
 *
 * @param {{pos: number, desl: number}[]} marcas  a partir de cada posição do
 *   arquivo, quantos segundos o player somou aos tempos (timestampOffset)
 * @returns {Promise<{partes: string[], h26x: boolean, reordenado: boolean}|null>}
 *   Uma parte por cabeçalho diferente, em ordem. null quando o arquivo não é MP4
 *   fragmentado ou está cortado: aí vale o original.
 */
async function organizar(arquivo, dir, nome, marcas = []) {
  const h = await fsp.open(arquivo, 'r');
  try {
    const total = (await h.stat()).size;
    const inits = new Map();        // digital -> { buf, ...lerInit }
    const pedacos = [];
    let init = null, ftyp = null, aberto = null;
    let p = 0;

    const ler = async (pos, n) => {
      const b = Buffer.alloc(n);
      const { bytesRead } = await h.read(b, 0, n, pos);
      return b.subarray(0, bytesRead);
    };

    while (p < total) {
      const cab = await ler(p, 16);
      if (cab.length < 8) break;
      let tamanho = cab.readUInt32BE(0);
      const tipo = cab.toString('latin1', 4, 8);
      if (!CONHECIDAS.has(tipo)) return null;
      if (tamanho === 1 && cab.length === 16) tamanho = Number(cab.readBigUInt64BE(8));
      if (tamanho < 8) return null;
      if (p + tamanho > total) break;          // o último pedaço ainda estava chegando

      if (tipo === 'ftyp') ftyp = await ler(p, tamanho);
      else if (tipo === 'moov') {
        const buf = await ler(p, tamanho);
        const lido = lerInit(buf);
        if (!lido || !lido.escala) return null;
        if (lido.cifrado) throw new Error('Vídeo protegido por DRM (Widevine/PlayReady) — não é possível baixar');
        const digital = crypto.createHash('sha1').update(buf).digest('hex');
        if (!inits.has(digital)) inits.set(digital, { ...lido, digital, buf: ftyp ? Buffer.concat([ftyp, buf]) : buf });
        init = inits.get(digital);
      } else if (tipo === 'moof') {
        if (!init) return null;
        const t = tempoDoMoof(await ler(p, tamanho), init);
        if (!t) return null;
        let desl = 0;
        for (const m of marcas) if (m.pos <= p) desl = m.desl;
        aberto = { inicio: t.inicio + desl, fim: t.fim + desl, desl, init, de: p, moof: tamanho, ate: 0 };
      } else if (tipo === 'mdat' && aberto) {
        aberto.ate = p + tamanho;
        pedacos.push(aberto);
        aberto = null;
      }
      p += tamanho;
    }
    if (!pedacos.length) return null;

    const linha = montarLinha(pedacos);
    const h26x = linha.some(x => x.init.h26x);
    const escalas = new Set(linha.map(x => x.init.escala));
    // Fora do H.264/H.265 os parâmetros do codec vão dentro dos próprios quadros:
    // um cabeçalho só serve para todos, desde que contem o tempo do mesmo jeito.
    const separar = h26x || escalas.size > 1;

    const grupos = [];
    for (const x of linha) {
      const atual = grupos[grupos.length - 1];
      if (atual && (!separar || atual.init === x.init)) atual.pedacos.push(x);
      else grupos.push({ init: x.init, pedacos: [x] });
    }

    const partes = [];
    for (const [i, g] of grupos.entries()) {
      const alvo = path.join(dir, `${nome}-${String(i).padStart(4, '0')}.mp4`);
      const saida = await fsp.open(alvo, 'w');
      try {
        await saida.writeFile(g.init.buf);
        for (const x of g.pedacos) {
          await saida.writeFile(deslocar(await ler(x.de, x.moof), Math.round(x.desl * x.init.escala)));
          await saida.writeFile(await ler(x.de + x.moof, x.ate - x.de - x.moof));
        }
      } finally {
        await saida.close();
      }
      partes.push(alvo);
    }
    const reordenado = linha.length !== pedacos.length || linha.some((x, i) => x !== pedacos[i]);
    return { partes, h26x, reordenado };
  } finally {
    await h.close();
  }
}

module.exports = { organizar, montarLinha, caixas };
