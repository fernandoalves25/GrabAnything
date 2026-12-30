'use strict';

const fs = require('fs');
const path = require('path');

// Nomes reservados no Windows — um arquivo "CON.mp4" simplesmente não pode existir
const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

// Construído a partir de string para não deixar bytes de controle literais no fonte
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f]', 'g');
const WIN_FORBIDDEN = /[<>:"/\\|?*]/g;

/** Remove caracteres proibidos preservando acentuação. */
function sanitize(name, maxLength = 120) {
  if (!name) return 'video';
  let safe = String(name)
    .replace(CONTROL_CHARS, '')
    .replace(WIN_FORBIDDEN, '_')
    .replace(/\s+/g, ' ')
    .trim();

  if (safe.length > maxLength) safe = safe.slice(0, maxLength).trim();
  // Windows não aceita nome terminando em ponto ou espaço
  safe = safe.replace(/[. ]+$/, '');
  if (RESERVED.test(safe)) safe = '_' + safe;
  return safe || 'video';
}

/** Extensão a partir do tipo de mídia e do container detectado. */
function extensionFor(entry) {
  if (entry.kind === 'SUBTITLE') return '.' + (entry.container || 'vtt');
  if (entry.kind === 'HLS' || entry.kind === 'DASH' || entry.kind === 'MSE') return '.mp4';
  if (entry.kind === 'REC') return '.webm';
  if (entry.kind === 'AUDIO') return '.' + (entry.container || 'm4a');
  if (entry.container && /^[a-z0-9]{2,5}$/i.test(entry.container)) return '.' + entry.container.toLowerCase();
  const m = String(entry.url || '').match(/\.(mp4|webm|mkv|m4v|mov|avi|flv|f4v|wmv|mpg|3gp|mp3|m4a|aac|ogg|opus|wav|flac)(\?|#|\/|$)/i);
  return m ? '.' + m[1].toLowerCase() : '.mp4';
}

// Nomes já entregues nesta sessão mas ainda sem arquivo em disco.
// Sem isso, dois downloads iniciados no mesmo instante escolhem o mesmo nome
// e o que terminar por último sobrescreve o outro.
const reserved = new Set();

// Campos aceitos no template de nome de arquivo
const TOKENS = ['title', 'site', 'quality', 'type', 'date', 'time'];

function two(n) { return String(n).padStart(2, '0'); }

/**
 * Resolve um template como "[title] - [site] - [quality]".
 * Campos vazios somem junto com os separadores órfãos ao redor, para não
 * sobrar coisa do tipo "Vídeo -  - .mp4".
 */
function applyTemplate(template, entry) {
  const now = new Date();
  const valores = {
    title: sanitize(entry.title || entry.source, 110),
    site: entry.source ? sanitize(entry.source, 30) : '',
    quality: entry.quality ? sanitize(entry.quality, 16) : '',
    type: entry.kind || '',
    date: `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`,
    time: `${two(now.getHours())}-${two(now.getMinutes())}`,
  };

  let out = String(template).replace(/\[(\w+)\]/g, (full, nome) => {
    const chave = nome.toLowerCase();
    return TOKENS.includes(chave) ? valores[chave] : full;
  });

  out = out
    .replace(/\s*[-–—_]\s*(?=\s*[-–—_])/g, '')
    .replace(/^\s*[-–—_]+\s*|\s*[-–—_]+\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return sanitize(out || valores.title || 'video', 200);
}

/**
 * Monta um caminho de saída livre de colisões, respeitando o limite de
 * caminho do Windows (260 chars por padrão). O nome fica reservado até
 * `release()` — chame no fim do download, com sucesso ou erro.
 *
 * @param {(caminho: string) => boolean} [podeRetomar]  diz se o `.part` que já
 *   existe para aquele nome é deste mesmo download. Sem isso o `.part` contaria
 *   como nome ocupado, e "tentar de novo" recomeçaria do zero em "nome (1)".
 */
function buildOutputPath(dir, entry, template, podeRetomar = null) {
  const ext = extensionFor(entry);

  let base;
  if (template) {
    base = applyTemplate(template, entry);
  } else {
    base = [
      sanitize(entry.title || entry.source, 110),
      entry.source ? sanitize(entry.source, 30) : null,
      entry.quality ? sanitize(entry.quality, 16) : null,
    ].filter(Boolean).join(' - ');
  }

  // Garante que dir + base + sufixo + ext caibam no limite de caminho
  const budget = 255 - dir.length - ext.length - 8;
  if (budget > 20 && base.length > budget) base = base.slice(0, budget).replace(/[. ]+$/, '');

  const taken = candidate =>
    reserved.has(candidate.toLowerCase()) ||
    fs.existsSync(candidate) ||
    (fs.existsSync(candidate + '.part') && !(podeRetomar && podeRetomar(candidate)));

  let candidate = path.join(dir, base + ext);
  let n = 1;
  while (taken(candidate)) {
    candidate = path.join(dir, `${base} (${n})${ext}`);
    n += 1;
    if (n > 999) { candidate = path.join(dir, `${base} (${Date.now()})${ext}`); break; }
  }

  reserved.add(candidate.toLowerCase());
  return candidate;
}

/** O mesmo caminho com outra extensão, sem cair em cima de um arquivo que já existe. */
function trocarExtensao(outputPath, ext) {
  const base = outputPath.replace(/\.[^.\\/]+$/, '');
  let candidato = base + ext;
  for (let n = 1; fs.existsSync(candidato) && n <= 999; n++) candidato = `${base} (${n})${ext}`;
  return candidato;
}

/** Libera um nome reservado (o arquivo em disco, se houver, passa a mandar). */
function release(outputPath) {
  if (outputPath) reserved.delete(String(outputPath).toLowerCase());
}

module.exports = { sanitize, extensionFor, buildOutputPath, trocarExtensao, release, applyTemplate, TOKENS };
