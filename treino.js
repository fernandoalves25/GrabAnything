'use strict';

/**
 * Página para treinar e ajustar os atalhos de pânico. Não esconde nada, e funciona com o
 * GrabAnything aberto (que recebe os ajustes na hora) ou fechado.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const config = require('./lib/config');
const gestos = require('./lib/gestos');
const { vigiarTeclas } = require('./lib/panico');

/** O que está no arquivo agora: o que saiu dele voltou ao padrão. */
function reler() {
  Object.assign(config.CONFIG, config.DEFAULTS);
  config.load();
}

function pagina() {
  reler();
  const curto = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k[6].toLowerCase() + k.slice(7), v]));
  const niveis = Object.fromEntries(Object.entries(gestos.NIVEIS).map(([k, v]) => [k, curto(v)]));
  const c = JSON.stringify(gestos.ajustes(config.CONFIG));
  // O reconhecedor é o do programa: o que vale no treino vale no uso
  return fs.readFileSync(path.join(__dirname, 'lib', 'treino.html'), 'utf-8')
    .replace('/*CONFIG*/{}', () => c)
    .replace('/*LIMITES*/{}', () => JSON.stringify(curto(gestos.LIMITES)))
    .replace('/*NIVEIS*/{}', () => JSON.stringify(niveis))
    .replace('/*RECONHECEDOR*/', () => `var RECONHECER=c=>(${vigiarTeclas.toString()})('ACUSOU',c);RECONHECER(${c})`);
}

function salvar(recebido) {
  const novo = {};
  for (const key of Object.keys(gestos.PADRAO)) {
    const v = config.normalizar(key, recebido[key[6].toLowerCase() + key.slice(7)]);
    if (v !== undefined) novo[key] = v;
  }
  reler();                             // o que o GrabAnything tenha mudado enquanto isso continua valendo
  config.save(novo);
}

/** Só este computador, e só quem tem o endereço sorteado: outro site aberto não o adivinha. */
function servir() {
  const chave = '/' + crypto.randomBytes(12).toString('hex') + '/';
  let vivo = Date.now();
  const srv = http.createServer((req, res) => {
    vivo = Date.now();
    const fim = (n, t = '', tipo = 'text/plain') => { res.writeHead(n, { 'content-type': tipo + '; charset=utf-8', 'cache-control': 'no-store' }); res.end(t); };
    if (req.url === chave) return fim(200, pagina(), 'text/html');
    if (req.url === chave + 'vivo') return fim(204);
    if (req.url !== chave + 'salvar' || req.method !== 'POST') return fim(404);
    let t = '';
    req.on('data', c => { t += c; if (t.length > 5000) req.destroy(); });
    req.on('end', () => { try { salvar(JSON.parse(t)); fim(204); } catch (e) { fim(400); } });
  });
  // A página fechou: não há por que continuar no ar. (Em segundo plano ela só avisa a cada minuto)
  setInterval(() => { if (Date.now() - vivo > 180000) process.exit(0); }, 15000);
  srv.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${srv.address().port}${chave}`;
    if (process.argv.includes('--so-endereco')) { console.log(url); return; }
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(cmd, [url], { detached: true, stdio: 'ignore' }).unref();
  });
}

if (process.argv.includes('--servir')) servir();
else spawn(process.execPath, [__filename, '--servir'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
