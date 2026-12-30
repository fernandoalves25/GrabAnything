'use strict';

/**
 * Os ajustes dos gatilhos de pânico, num lugar só: valem para o programa, o painel e o
 * treino. Cada gesto tem o seu tempo, como o "tapping term" dos teclados programáveis.
 */

const PADRAO = {
  panicoUma: true, panicoUmaToques: 3, panicoUmaPausa: 500,         // a mesma tecla
  panicoDuas: true, panicoDuasToques: 4, panicoDuasPausa: 500,      // duas alternadas
  panicoRoda: true, panicoRodaGiros: 5, panicoRodaPausa: 500,       // roda do mouse
  panicoMao: true, panicoMaoTeclas: 3, panicoMaoJanela: 40,         // mão batida no teclado
  panicoCampo: true,                                                // também escrevendo num campo
};

const LIMITES = {
  panicoUmaToques: [2, 8], panicoUmaPausa: [100, 1200],
  panicoDuasToques: [4, 10], panicoDuasPausa: [100, 1200],
  panicoRodaGiros: [3, 12], panicoRodaPausa: [100, 1200],
  panicoMaoTeclas: [3, 8], panicoMaoJanela: [15, 150],
};

const nivel = (uma, umaP, duas, duasP, roda, rodaP, mao, maoJ) => ({
  panicoUmaToques: uma, panicoUmaPausa: umaP, panicoDuasToques: duas, panicoDuasPausa: duasP,
  panicoRodaGiros: roda, panicoRodaPausa: rodaP, panicoMaoTeclas: mao, panicoMaoJanela: maoJ,
});
const NIVEIS = {
  facil: nivel(3, 750, 4, 750, 4, 700, 3, 60),
  normal: nivel(3, 500, 4, 500, 5, 500, 3, 40),
  exigente: nivel(4, 300, 6, 300, 7, 300, 4, 30),
};

/** { panicoUmaToques: 3, ... } -> { umaToques: 3, ... }, como o reconhecedor recebe. */
function ajustes(config) {
  return Object.fromEntries(Object.keys(PADRAO).map(k => [k[6].toLowerCase() + k.slice(7), config[k] === undefined ? PADRAO[k] : config[k]]));
}

module.exports = { PADRAO, LIMITES, NIVEIS, ajustes };
