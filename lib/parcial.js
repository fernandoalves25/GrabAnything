'use strict';

/**
 * Fecha um download interrompido num arquivo que abre.
 *
 * Um .part não toca: por pedaços ele já nasce com o tamanho final, cheio de buracos.
 * O que presta são os bytes seguidos desde o começo, e o ffmpeg os copia, sem
 * recodificar, até o último quadro inteiro. Só não há o que fazer quando o índice do
 * MP4 está no fim do arquivo, que não chegou.
 */

const fs = require('fs');
const path = require('path');
const ffmpeg = require('./ffmpeg');

const AUDIO = /\.(mp3|m4a|aac|ogg|opus|flac|wav)$/i;

/** @returns {{ output, duracao, total } | null} */
async function fecharParcial({ partPath, bytes, outputPath }) {
  if (!ffmpeg.isAvailable() || !(bytes > 256 * 1024)) return null;
  const { dir, name, ext } = path.parse(outputPath);
  // Só o trecho bom, sem copiar centenas de MB para outro arquivo
  const trecho = `subfile,,start,0,end,${bytes},,:${path.resolve(partPath).replace(/\\/g, '/')}`;
  const extensoes = AUDIO.test(ext) ? [ext] : ['.mp4', '.mkv'];

  for (const e of extensoes) {
    const output = path.join(dir, `${name} (parcial)${e}`);
    const provisorio = path.join(dir, `${name} (parcial).tmp${e}`);
    try {
      // O último quadro chega cortado: melhor sem ele do que com a imagem quebrada
      await ffmpeg.run(['-y', '-fflags', '+discardcorrupt', '-protocol_whitelist', 'file,subfile', '-i', trecho,
        '-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy', ...(e === '.mp4' ? ['-movflags', '+faststart'] : []), provisorio], { label: 'parcial' });
      const m = ffmpeg.bestStreams(await ffmpeg.probeStreams(provisorio, { isLocal: true }));
      if (!m || !(m.duration > 0.5)) throw new Error('trecho sem conteúdo');
      const inteiro = ffmpeg.bestStreams(await ffmpeg.probeStreams(partPath, { isLocal: true }));
      fs.renameSync(provisorio, output);
      return { output, duracao: m.duration, total: inteiro && inteiro.duration > m.duration ? inteiro.duration : 0 };
    } catch (err) {
      try { fs.unlinkSync(provisorio); } catch (e2) { /* nem chegou a existir */ }
    }
  }
  return null;
}

module.exports = { fecharParcial };
