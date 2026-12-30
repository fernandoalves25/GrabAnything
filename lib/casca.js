'use strict';

/**
 * Conversa com o grabanything.exe (pasta casca/), a parte em Rust que cuida do Windows: ícone da
 * bandeja e troca de janelas do pânico. Cada um roda num processo próprio, recebendo ordens
 * pela entrada e respondendo pela saída, uma linha por vez.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { debug } = require('./logger');

const RAIZ = path.resolve(__dirname, '..');

/** Quem abriu pelo grabanything.exe recebe o caminho dele; no pacote ele fica ao lado da pasta app. */
function exe() {
  if (process.platform !== 'win32') return null;
  const candidatos = [
    process.env.ASTALA_EXE,
    path.join(RAIZ, '..', 'grabanything.exe'),
    path.join(RAIZ, 'grabanything.exe'),
    path.join(RAIZ, 'casca', 'target', 'release', 'grabanything.exe'),
    path.join(RAIZ, 'casca', 'target', 'debug', 'grabanything.exe'),
  ];
  return candidatos.find(c => c && fs.existsSync(c)) || null;
}

/**
 * Abre um modo da casca. Solto do programa: se ele for encerrado à força, o pânico ainda traz
 * as janelas de volta, e a bandeja tira o ícone.
 * @param aoDizer (linha) => {}
 */
function abrir(modo, extras, aoDizer) {
  const caminho = exe();
  if (!caminho) { debug(`casca: grabanything.exe não encontrado (rode "npm run casca"); sem ${modo}`); return null; }
  const filho = spawn(caminho, [`--${modo}`, ...extras], { windowsHide: true, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  filho.stdin.on('error', () => {});
  filho.on('error', e => debug(`casca ${modo}: ${e.message}`));
  let resto = '';
  filho.stdout.on('data', d => {
    const linhas = (resto + d).split(/\r?\n/);
    resto = linhas.pop();
    for (const l of linhas) if (l) aoDizer(l);
  });
  filho.mandar = texto => { if (filho.stdin.writable) filho.stdin.write(texto + '\n'); };
  return filho;
}

module.exports = { exe, abrir };
