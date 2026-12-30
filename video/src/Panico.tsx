import { ThreeCanvas } from "@remotion/three";
import { useThree } from "@react-three/fiber";
import React, { useLayoutEffect, useMemo } from "react";
import * as THREE from "three";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";

// Cena cômica do botão de pânico: o rapaz assiste a um vídeo, a porta abre, ele vira a cabeça
// para quem chegou e, sem olhar, bate a mão no teclado. A tela vira um editor de código.
// Toda animação vem de useCurrentFrame (nada anima sozinho, senão a renderização pisca).

export type Lingua = "pt" | "en";
export type PanicoProps = { lingua: Lingua };

const TEXTOS = {
  pt: { rangido: "NHEEEC", tapa: "PLAFT!", sub: "Um tapa no teclado e você está trabalhando." },
  en: { rangido: "CREEEAK", tapa: "SLAP!", sub: "One slap on the keyboard and you're back to work." },
};

// Marcos da história (30 fps)
const T = {
  maçaneta: 62, abre: [74, 92], cabeca: [80, 86], braco: [84, 88], tapa: 90,
  desconfia: [112, 190], vira: [190, 205], sai: [205, 228], fecha: [222, 240], alivio: [236, 262], cartao: 262,
};

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
const suave = Easing.bezier(0.45, 0, 0.2, 1);
const estalo = Easing.bezier(0.2, 1.6, 0.4, 1);   // passa do ponto e volta: o tranco de desenho animado
const entre = (f: number, de: number[], para: number[], e = suave) => interpolate(f, de, para, { ...clamp, easing: e });

// ---------- texturas desenhadas em canvas (sem carregar arquivo) ----------

function telaVideo(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 640; c.height = 380;
  const x = c.getContext("2d")!;
  x.fillStyle = "#0f0f12"; x.fillRect(0, 0, 640, 380);
  x.fillStyle = "#17171c"; x.fillRect(0, 0, 640, 34);
  x.fillStyle = "#f472b6"; x.font = "bold 18px sans-serif"; x.fillText("▶ TubeSite", 14, 23);
  const g = x.createLinearGradient(20, 50, 440, 300);
  g.addColorStop(0, "#4c1d95"); g.addColorStop(0.6, "#be185d"); g.addColorStop(1, "#f97316");
  x.fillStyle = g; x.fillRect(20, 50, 420, 240);
  x.fillStyle = "rgba(0,0,0,.45)"; x.beginPath(); x.arc(230, 170, 34, 0, Math.PI * 2); x.fill();
  x.fillStyle = "#fff"; x.beginPath(); x.moveTo(220, 152); x.lineTo(220, 188); x.lineTo(250, 170); x.fill();
  x.fillStyle = "#e5e7eb"; x.font = "bold 16px sans-serif"; x.fillText("Late night stream", 20, 318);
  x.fillStyle = "#f472b6"; x.font = "bold 14px sans-serif"; x.fillText("18+", 20, 340);
  for (let i = 0; i < 4; i++) {
    const gg = x.createLinearGradient(456, 50 + i * 72, 556, 110 + i * 72);
    gg.addColorStop(0, "#831843"); gg.addColorStop(1, "#c2410c");
    x.fillStyle = gg; x.fillRect(456, 50 + i * 72, 100, 58);
    x.fillStyle = "#9ca3af"; x.fillRect(564, 56 + i * 72, 60, 8); x.fillRect(564, 72 + i * 72, 40, 8);
  }
  return c;
}

function telaCodigo(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 640; c.height = 380;
  const x = c.getContext("2d")!;
  x.fillStyle = "#1e1e1e"; x.fillRect(0, 0, 640, 380);
  x.fillStyle = "#323233"; x.fillRect(0, 0, 640, 26);
  x.fillStyle = "#252526"; x.fillRect(0, 26, 130, 334);
  x.fillStyle = "#007acc"; x.fillRect(0, 362, 640, 18);
  const cores = ["#569cd6", "#dcdcaa", "#9cdcfe", "#ce9178", "#c586c0", "#6a9955", "#4ec9b0", "#b5cea8"];
  let s = 7;
  const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  for (let l = 0; l < 17; l++) {
    const y = 40 + l * 19;
    x.fillStyle = "#858585"; x.font = "12px monospace"; x.fillText(String(l + 1), 140, y + 10);
    let px = 170 + (l % 5 === 0 ? 0 : 20 + Math.floor(r() * 3) * 20);
    const n = 1 + Math.floor(r() * 4);
    for (let i = 0; i < n && px < 620; i++) {
      const w = 30 + r() * 90;
      x.fillStyle = cores[Math.floor(r() * cores.length)]; x.fillRect(px, y, w, 9); px += w + 10;
    }
  }
  for (let i = 0; i < 9; i++) { x.fillStyle = "#c5c5c5"; x.fillRect(14, 40 + i * 22, 60 + (i * 23) % 40, 8); }
  return c;
}

function textoNoCanvas(texto: string, cor: string): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 512; c.height = 256;
  const x = c.getContext("2d")!;
  let tamanho = 150;
  x.font = `900 ${tamanho}px 'Arial Black', Impact, sans-serif`;
  // Palavra comprida encolhe até caber, em vez de sair cortada
  while (x.measureText(texto).width > 460 && tamanho > 40) { tamanho -= 8; x.font = `900 ${tamanho}px 'Arial Black', Impact, sans-serif`; }
  x.textAlign = "center"; x.textBaseline = "middle";
  x.lineJoin = "round"; x.lineWidth = 22; x.strokeStyle = "#111"; x.strokeText(texto, 256, 132);
  x.fillStyle = cor; x.fillText(texto, 256, 132);
  return c;
}

const useCanvas = (fazer: () => HTMLCanvasElement) => useMemo(() => {
  const t = new THREE.CanvasTexture(fazer());
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, []);

/** Palavra de desenho animado, sempre de frente para a câmera. */
const Balão: React.FC<{ texto: string; cor: string; pos: [number, number, number]; escala: number; opacidade: number; giro?: number }> = ({ texto, cor, pos, escala, opacidade, giro = 0 }) => {
  const mapa = useMemo(() => { const t = new THREE.CanvasTexture(textoNoCanvas(texto, cor)); t.colorSpace = THREE.SRGBColorSpace; return t; }, [texto, cor]);
  if (opacidade <= 0.001 || escala <= 0.001) return null;
  return (
    <sprite position={pos} scale={[escala * 2, escala, 1]}>
      <spriteMaterial map={mapa} transparent opacity={opacidade} depthTest={false} rotation={giro} />
    </sprite>
  );
};

// ---------- câmera ----------

const Camera: React.FC<{ f: number }> = ({ f }) => {
  const { camera } = useThree();
  useLayoutEffect(() => {
    // Aproxima devagar e dá um tranco quando a porta abre
    const z = entre(f, [0, T.abre[0]], [7.4, 6.6]) - entre(f, [T.abre[0], T.tapa + 4], [0, 0.6], estalo) + entre(f, [T.alivio[0], T.cartao], [0, 0.6]);
    const tremor = f > T.tapa && f < T.tapa + 8 ? Math.sin(f * 3.1) * 0.03 : 0;
    camera.position.set(1.2 + tremor, 2.5, z);
    camera.lookAt(-0.7 + tremor, 1.15, -0.6);
    camera.updateProjectionMatrix();
  }, [f, camera]);
  return null;
};

// ---------- cenário ----------

const Quarto: React.FC<{ f: number; telaTrocada: boolean; flash: number }> = ({ f, telaTrocada, flash }) => {
  const video = useCanvas(telaVideo);
  const codigo = useCanvas(telaCodigo);
  const abertura = entre(f, T.abre, [0, 1.45], estalo) * (1 - entre(f, T.fecha, [0, 1]));
  const maçaneta = f >= T.maçaneta && f < T.abre[0] + 4 ? Math.sin((f - T.maçaneta) * 1.4) * 0.5 : 0;
  const parede = "#cbd5e1";
  return (
    <>
      {/* Chão e paredes */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[14, 12]} />
        <meshStandardMaterial color="#8b5e3c" />
      </mesh>
      <mesh position={[0.5, 1.6, -3]}>
        <boxGeometry args={[9, 3.2, 0.1]} />
        <meshStandardMaterial color={parede} />
      </mesh>
      {/* Pôster e janela na parede do fundo */}
      <mesh position={[0.6, 1.9, -2.94]}>
        <boxGeometry args={[0.9, 1.2, 0.02]} />
        <meshStandardMaterial color="#1e293b" />
      </mesh>
      <mesh position={[0.6, 2.05, -2.92]}>
        <circleGeometry args={[0.25, 32]} />
        <meshStandardMaterial color="#f59e0b" emissive="#f59e0b" emissiveIntensity={0.3} />
      </mesh>
      <mesh position={[2.4, 1.9, -2.94]}>
        <boxGeometry args={[1.3, 1.0, 0.02]} />
        <meshStandardMaterial color="#0b1229" emissive="#1e3a8a" emissiveIntensity={0.35} />
      </mesh>
      <mesh position={[2.4, 1.6, -2.92]}>
        <circleGeometry args={[0.08, 16]} />
        <meshStandardMaterial color="#fef3c7" emissive="#fef3c7" emissiveIntensity={1} />
      </mesh>
      {/* Parede da esquerda, com o vão da porta entre z -0.25 e 0.85 */}
      <mesh position={[-3.55, 1.6, -1.625]}>
        <boxGeometry args={[0.1, 3.2, 2.75]} />
        <meshStandardMaterial color={parede} />
      </mesh>
      <mesh position={[-3.55, 1.6, 2.4]}>
        <boxGeometry args={[0.1, 3.2, 3.1]} />
        <meshStandardMaterial color={parede} />
      </mesh>
      <mesh position={[-3.55, 2.7, 0.3]}>
        <boxGeometry args={[0.1, 1.0, 1.1]} />
        <meshStandardMaterial color={parede} />
      </mesh>
      {/* Batente */}
      {[[-0.28, 1.1, 0.06, 2.2], [0.88, 1.1, 0.06, 2.2]].map(([z, y, w, h]) => (
        <mesh key={z} position={[-3.5, y, z]}>
          <boxGeometry args={[0.14, h, w]} />
          <meshStandardMaterial color="#f8fafc" />
        </mesh>
      ))}
      <mesh position={[-3.5, 2.22, 0.3]}>
        <boxGeometry args={[0.14, 0.06, 1.22]} />
        <meshStandardMaterial color="#f8fafc" />
      </mesh>
      {/* Corredor iluminado atrás da porta */}
      <mesh position={[-4.4, 1.3, 0.3]} rotation={[0, Math.PI / 2, 0]}>
        <planeGeometry args={[3, 3]} />
        <meshStandardMaterial color="#fde68a" emissive="#fbbf24" emissiveIntensity={0.55} />
      </mesh>
      {/* Porta: dobradiça no fundo, abre para dentro do quarto */}
      <group position={[-3.5, 0, -0.25]} rotation={[0, abertura, 0]}>
        <mesh position={[0, 1.1, 0.55]} castShadow>
          <boxGeometry args={[0.06, 2.2, 1.1]} />
          <meshStandardMaterial color="#a16207" />
        </mesh>
        <group position={[0.06, 1.05, 0.95]} rotation={[maçaneta, 0, 0]}>
          <mesh position={[0, 0, 0]}>
            <boxGeometry args={[0.05, 0.05, 0.18]} />
            <meshStandardMaterial color="#fcd34d" metalness={0.6} roughness={0.3} />
          </mesh>
        </group>
      </group>
      {/* Mesa, teclado e monitor */}
      <mesh position={[1.55, 0.78, -0.6]} castShadow>
        <boxGeometry args={[1.0, 0.06, 2.2]} />
        <meshStandardMaterial color="#e2e8f0" />
      </mesh>
      {[[-0.4, -1.0], [-0.4, 1.0], [0.4, -1.0], [0.4, 1.0]].map(([dx, dz]) => (
        <mesh key={`${dx}${dz}`} position={[1.55 + dx, 0.38, -0.6 + dz]}>
          <boxGeometry args={[0.06, 0.76, 0.06]} />
          <meshStandardMaterial color="#475569" />
        </mesh>
      ))}
      <mesh position={[1.22, 0.83, -0.55]}>
        <boxGeometry args={[0.26, 0.04, 0.72]} />
        <meshStandardMaterial color="#1f2937" />
      </mesh>
      <group position={[1.85, 1.28, -0.65]} rotation={[0, -1.1, 0]}>
        <mesh>
          <boxGeometry args={[1.25, 0.74, 0.06]} />
          <meshStandardMaterial color="#111827" />
        </mesh>
        <mesh position={[0, 0, 0.032]}>
          <planeGeometry args={[1.15, 0.66]} />
          <meshBasicMaterial map={telaTrocada ? codigo : video} toneMapped={false} />
        </mesh>
        <mesh position={[0, 0, 0.034]}>
          <planeGeometry args={[1.15, 0.66]} />
          <meshBasicMaterial color="#ffffff" transparent opacity={flash} toneMapped={false} />
        </mesh>
        <mesh position={[0, -0.47, -0.05]}>
          <boxGeometry args={[0.08, 0.22, 0.08]} />
          <meshStandardMaterial color="#374151" />
        </mesh>
      </group>
      {/* Luz da tela: rosa no vídeo, azul no código */}
      <pointLight position={[1.4, 1.3, -0.3]} intensity={telaTrocada ? 2.2 : 3} distance={4} color={telaTrocada ? "#60a5fa" : "#f472b6"} />
      {/* Luz do corredor entra quando a porta abre */}
      <pointLight position={[-3.9, 2.0, 0.3]} intensity={abertura * 2.2} distance={4} color="#fbbf24" />
    </>
  );
};

// ---------- personagens ----------

const pele = "#f2c6a0";

const Olho: React.FC<{ x: number; arregalado: number; aperto: number; olharX?: number }> = ({ x, arregalado, aperto, olharX = 0 }) => (
  <group position={[x, 0.06, 0.27]} scale={[arregalado, arregalado * aperto, arregalado]}>
    <mesh>
      <sphereGeometry args={[0.075, 20, 20]} />
      <meshStandardMaterial color="#ffffff" />
    </mesh>
    <mesh position={[olharX, 0, 0.06]}>
      <sphereGeometry args={[0.037, 16, 16]} />
      <meshStandardMaterial color="#111111" />
    </mesh>
  </group>
);

/** O rapaz, sentado, virado para o monitor (+x). */
const Rapaz: React.FC<{ f: number }> = ({ f }) => {
  // Cabeça: assiste (balança no ritmo), vira de uma vez para a porta, volta aliviada no fim
  const viraCabeca = entre(f, T.cabeca, [0, 1], estalo) * (1 - entre(f, T.alivio, [0, 1]));
  const cabecaY = -viraCabeca * 1.75;   // de olho nela, quase de frente para a câmera
  const balanco = f < T.cabeca[0] ? Math.sin(f * 0.25) * 0.04 : 0;
  const inclina = entre(f, [0, 40], [0, 0.18]) * (1 - entre(f, T.cabeca, [0, 1]));
  // Tranco do susto e o desabar do alívio
  const susto = f >= T.cabeca[0] && f < T.cabeca[0] + 10 ? Math.sin(((f - T.cabeca[0]) / 10) * Math.PI) * 0.18 : 0;
  const desaba = entre(f, [T.alivio[0] + 4, T.alivio[0] + 14], [0, 0.12]);
  const arregalado = 1 + entre(f, [T.cabeca[0], T.cabeca[0] + 4], [0, 0.6], estalo) * (1 - entre(f, [T.desconfia[0] + 4, T.desconfia[0] + 14], [0, 0.7]));
  // Braço direito: sobe e bate no teclado sem ele olhar
  const sobe = entre(f, T.braco, [0, 1]);
  const bate = entre(f, [T.tapa - 2, T.tapa], [0, 1], Easing.in(Easing.quad));
  const braco = -0.9 - sobe * 1.0 + bate * 1.25;
  const tremeMao = f >= T.tapa && f < T.tapa + 6 ? Math.sin(f * 4) * 0.06 : 0;
  // Depois do tapa: "trabalhando", com a mão esquerda batucando de leve
  const digita = f > T.tapa + 20 && f < T.alivio[0] ? Math.abs(Math.sin(f * 0.9)) * 0.12 : 0;
  // Sorriso inocente enquanto ela desconfia
  const sorriso = entre(f, [T.tapa + 6, T.tapa + 14], [0, 1]) * (1 - entre(f, T.alivio, [0, 1]));
  return (
    <group position={[0.15, 0, -0.55]} rotation={[0, Math.PI / 2, 0]}>
      {/* Cadeira */}
      <mesh position={[0, 0.5, -0.05]}>
        <boxGeometry args={[0.7, 0.08, 0.65]} />
        <meshStandardMaterial color="#334155" />
      </mesh>
      <mesh position={[0, 1.05, -0.38]}>
        <boxGeometry args={[0.7, 1.0, 0.08]} />
        <meshStandardMaterial color="#334155" />
      </mesh>
      <mesh position={[0, 0.25, -0.05]}>
        <cylinderGeometry args={[0.05, 0.05, 0.5]} />
        <meshStandardMaterial color="#64748b" />
      </mesh>
      {/* Pernas */}
      {[-0.15, 0.15].map(x => (
        <group key={x}>
          <mesh position={[x, 0.6, 0.18]} rotation={[Math.PI / 2, 0, 0]}>
            <capsuleGeometry args={[0.11, 0.4, 8, 16]} />
            <meshStandardMaterial color="#1e3a5f" />
          </mesh>
          <mesh position={[x, 0.3, 0.45]}>
            <capsuleGeometry args={[0.1, 0.4, 8, 16]} />
            <meshStandardMaterial color="#1e3a5f" />
          </mesh>
          <mesh position={[x, 0.06, 0.52]}>
            <boxGeometry args={[0.16, 0.1, 0.28]} />
            <meshStandardMaterial color="#f8fafc" />
          </mesh>
        </group>
      ))}
      {/* Tronco com moletom */}
      <group position={[0, 0.62, 0]} rotation={[inclina - desaba * 0.5, -viraCabeca * 0.5, 0]} scale={[1, 1 + susto - desaba, 1]}>
        <mesh position={[0, 0.42, 0]}>
          <capsuleGeometry args={[0.3, 0.45, 8, 20]} />
          <meshStandardMaterial color="#14b8a6" />
        </mesh>
        {/* Braço esquerdo: no teclado o tempo todo */}
        <group position={[-0.36, 0.62, 0]} rotation={[-1.05 + digita, 0, 0.15]}>
          <mesh position={[0, -0.28, 0]}>
            <capsuleGeometry args={[0.085, 0.42, 8, 16]} />
            <meshStandardMaterial color="#14b8a6" />
          </mesh>
          <mesh position={[0, -0.58, 0.02]}>
            <sphereGeometry args={[0.1, 16, 16]} />
            <meshStandardMaterial color={pele} />
          </mesh>
        </group>
        {/* Braço direito: o do tapa */}
        <group position={[0.36, 0.62, 0]} rotation={[braco, tremeMao, -0.15]}>
          <mesh position={[0, -0.28, 0]}>
            <capsuleGeometry args={[0.085, 0.42, 8, 16]} />
            <meshStandardMaterial color="#14b8a6" />
          </mesh>
          <mesh position={[0, -0.58, 0.02]} scale={[1.25, 0.8, 1.25]}>
            <sphereGeometry args={[0.11, 16, 16]} />
            <meshStandardMaterial color={pele} />
          </mesh>
        </group>
        {/* Cabeça */}
        <group position={[0, 1.08, 0.05]} rotation={[balanco, cabecaY, 0]}>
          <mesh>
            <sphereGeometry args={[0.32, 32, 32]} />
            <meshStandardMaterial color={pele} />
          </mesh>
          {/* Cabelo */}
          <mesh position={[0, 0.12, -0.04]} scale={[1.05, 0.75, 1.05]}>
            <sphereGeometry args={[0.32, 32, 32, 0, Math.PI * 2, 0, Math.PI / 2]} />
            <meshStandardMaterial color="#3f2a1d" />
          </mesh>
          <mesh position={[0, 0.2, 0.2]} rotation={[0.6, 0, 0]}>
            <boxGeometry args={[0.36, 0.06, 0.16]} />
            <meshStandardMaterial color="#3f2a1d" />
          </mesh>
          <Olho x={-0.11} arregalado={arregalado} aperto={1} olharX={viraCabeca * 0.03} />
          <Olho x={0.11} arregalado={arregalado} aperto={1} olharX={viraCabeca * 0.03} />
          {/* Sobrancelhas: sobem no susto */}
          {[-0.11, 0.11].map(x => (
            <mesh key={x} position={[x, 0.17 + (arregalado - 1) * 0.12, 0.27]} rotation={[0, 0, x > 0 ? -0.15 : 0.15]}>
              <boxGeometry args={[0.12, 0.025, 0.02]} />
              <meshStandardMaterial color="#3f2a1d" />
            </mesh>
          ))}
          {/* Boca: sorriso de bobo vendo o vídeo, "o" no susto, sorriso inocente depois */}
          <mesh position={[0, -0.13, 0.29]} rotation={[0, 0, Math.PI]} scale={[1, 0.6 + sorriso * 0.4, 1]}>
            <torusGeometry args={[0.07, 0.016, 8, 24, Math.PI * (f >= T.cabeca[0] && f < T.tapa + 6 ? 2 : 1)]} />
            <meshStandardMaterial color="#7f1d1d" />
          </mesh>
          {/* Nariz e orelhas */}
          <mesh position={[0, -0.03, 0.32]}>
            <sphereGeometry args={[0.045, 12, 12]} />
            <meshStandardMaterial color="#e9b48d" />
          </mesh>
          {[-0.32, 0.32].map(x => (
            <mesh key={x} position={[x, 0, 0]}>
              <sphereGeometry args={[0.07, 12, 12]} />
              <meshStandardMaterial color="#e9b48d" />
            </mesh>
          ))}
        </group>
      </group>
    </group>
  );
};

/** A mulher que abre a porta: entra, desconfia, dá de ombros e vai embora. */
const Mulher: React.FC<{ f: number }> = ({ f }) => {
  const entra = entre(f, [T.abre[0] + 6, T.abre[1] + 4], [0, 1]);
  const sai = entre(f, T.sai, [0, 1]);
  const x = -4.3 + entra * 1.05 - sai * 1.2;
  const virar = entre(f, T.vira, [0, Math.PI]);
  const espia = entre(f, [T.desconfia[0], T.desconfia[0] + 20], [0, 0.22]) * (1 - entre(f, [T.vira[0] - 10, T.vira[0]], [0, 1]));
  const aperto = 1 - entre(f, [T.desconfia[0], T.desconfia[0] + 12], [0, 0.65]) * (1 - entre(f, [T.vira[0] - 12, T.vira[0]], [0, 1]));
  const ombros = f > T.vira[0] - 12 && f < T.vira[0] + 4 ? Math.sin(((f - (T.vira[0] - 12)) / 16) * Math.PI) * 0.12 : 0;
  const passo = (entra > 0 && entra < 1) || (sai > 0 && sai < 1) ? Math.sin(f * 0.9) * 0.04 : 0;
  if (x < -4.25) return null;
  return (
    <group position={[x, passo, 0.3]} rotation={[0, Math.PI / 2 + virar, 0]}>
      {/* Pernas e vestido */}
      {[-0.1, 0.1].map(px => (
        <mesh key={px} position={[px, 0.32, 0]}>
          <cylinderGeometry args={[0.06, 0.06, 0.64]} />
          <meshStandardMaterial color={pele} />
        </mesh>
      ))}
      <mesh position={[0, 0.95, 0]}>
        <coneGeometry args={[0.45, 0.85, 24]} />
        <meshStandardMaterial color="#7c3aed" />
      </mesh>
      <group position={[0, 1.38, 0]} rotation={[espia, 0, 0]}>
        <mesh position={[0, 0, 0]}>
          <capsuleGeometry args={[0.2, 0.25, 8, 16]} />
          <meshStandardMaterial color="#7c3aed" />
        </mesh>
        {/* Mãos na cintura */}
        {[-1, 1].map(lado => (
          <group key={lado} position={[lado * 0.24, 0.15 + ombros, 0]} rotation={[0, 0, lado * 0.9]}>
            <mesh position={[0, -0.2, 0]}>
              <capsuleGeometry args={[0.06, 0.28, 8, 12]} />
              <meshStandardMaterial color={pele} />
            </mesh>
            <group position={[0, -0.4, 0]} rotation={[0, 0, -lado * 1.9]}>
              <mesh position={[0, -0.14, 0]}>
                <capsuleGeometry args={[0.055, 0.22, 8, 12]} />
                <meshStandardMaterial color={pele} />
              </mesh>
            </group>
          </group>
        ))}
        {/* Cabeça e cabelo comprido */}
        <group position={[0, 0.55 + ombros * 0.5, 0]}>
          <mesh>
            <sphereGeometry args={[0.28, 32, 32]} />
            <meshStandardMaterial color={pele} />
          </mesh>
          <mesh position={[0, 0.04, -0.06]} scale={[1.12, 1.1, 1.1]}>
            <sphereGeometry args={[0.28, 32, 32, 0, Math.PI * 2, 0, Math.PI / 1.7]} />
            <meshStandardMaterial color="#92400e" />
          </mesh>
          <mesh position={[0, -0.28, -0.16]}>
            <boxGeometry args={[0.5, 0.6, 0.12]} />
            <meshStandardMaterial color="#92400e" />
          </mesh>
          <Olho x={-0.1} arregalado={0.85} aperto={aperto} />
          <Olho x={0.1} arregalado={0.85} aperto={aperto} />
          {/* Sobrancelha desconfiada: uma desce */}
          <mesh position={[-0.1, 0.13 - (1 - aperto) * 0.05, 0.25]} rotation={[0, 0, -0.35 * (1 - aperto)]}>
            <boxGeometry args={[0.11, 0.022, 0.02]} />
            <meshStandardMaterial color="#78350f" />
          </mesh>
          <mesh position={[0.1, 0.15, 0.25]} rotation={[0, 0, 0.2 * (1 - aperto)]}>
            <boxGeometry args={[0.11, 0.022, 0.02]} />
            <meshStandardMaterial color="#78350f" />
          </mesh>
          <mesh position={[0, -0.12, 0.26]}>
            <boxGeometry args={[0.09, 0.018, 0.02]} />
            <meshStandardMaterial color="#9f1239" />
          </mesh>
        </group>
      </group>
    </group>
  );
};

/** Efeitos de desenho animado: auréola, teclas voando, gota de suor. */
const Efeitos: React.FC<{ f: number }> = ({ f }) => {
  const aureola = entre(f, [T.tapa + 14, T.tapa + 24], [0, 1], estalo) * (1 - entre(f, T.alivio, [0, 1]));
  const gota = entre(f, [T.alivio[0] + 2, T.alivio[1]], [0, 1]);
  const teclas = Array.from({ length: 7 }, (_, i) => i);
  return (
    <>
      {aureola > 0.01 && (
        <mesh position={[0.15, 2.32 + Math.sin(f * 0.15) * 0.03, -0.55]} rotation={[Math.PI / 2 - 0.2, 0, 0]} scale={aureola}>
          <torusGeometry args={[0.22, 0.035, 12, 40]} />
          <meshStandardMaterial color="#fde047" emissive="#facc15" emissiveIntensity={1.4} />
        </mesh>
      )}
      {/* Teclas pulando do teclado no tapa */}
      {f >= T.tapa && f < T.tapa + 22 && teclas.map(i => {
        const t = (f - T.tapa) / 22;
        const ang = (i / teclas.length) * Math.PI * 2;
        return (
          <mesh key={i} position={[1.22 + Math.cos(ang) * t * 0.5, 0.88 + Math.sin(t * Math.PI) * 0.55 - t * 0.1, -0.55 + Math.sin(ang) * t * 0.6]} rotation={[t * 8 + i, t * 6, 0]}>
            <boxGeometry args={[0.07, 0.04, 0.07]} />
            <meshStandardMaterial color="#e5e7eb" />
          </mesh>
        );
      })}
      {gota > 0 && gota < 1 && (
        <mesh position={[-0.05, 2.05 - gota * 0.45, -0.25]} scale={[1, 1.4, 1]}>
          <sphereGeometry args={[0.05, 16, 16]} />
          <meshStandardMaterial color="#7dd3fc" emissive="#38bdf8" emissiveIntensity={0.4} />
        </mesh>
      )}
    </>
  );
};

export const Panico: React.FC<PanicoProps> = ({ lingua }) => {
  const f = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const tx = TEXTOS[lingua];
  const telaTrocada = f >= T.tapa;
  const flash = f >= T.tapa ? interpolate(f, [T.tapa, T.tapa + 6], [1, 0], clamp) : 0;
  const pop = (ini: number, fim: number) => entre(f, [ini, ini + 5], [0, 1], estalo) * (1 - entre(f, [fim - 5, fim], [0, 1]));
  const cartao = entre(f, [T.cartao, T.cartao + 14], [0, 1]);
  return (
    <AbsoluteFill style={{ backgroundColor: "#0b1020" }}>
      <ThreeCanvas width={width} height={height} camera={{ fov: 38, position: [1.2, 2.5, 7.4] }} shadows>
        <Camera f={f} />
        <ambientLight intensity={0.55} />
        <directionalLight position={[3, 6, 5]} intensity={1.1} castShadow />
        <hemisphereLight args={["#dbeafe", "#7c2d12", 0.35]} />
        <Quarto f={f} telaTrocada={telaTrocada} flash={flash} />
        <Rapaz f={f} />
        <Mulher f={f} />
        <Efeitos f={f} />
        <Balão texto={tx.rangido} cor="#fde68a" pos={[-2.9, 2.55, 0.5]} escala={0.55 * pop(T.maçaneta, T.abre[1])} opacidade={pop(T.maçaneta, T.abre[1])} giro={0.12} />
        <Balão texto="!" cor="#ef4444" pos={[0.1, 2.45, -0.4]} escala={0.6 * pop(T.cabeca[0], T.tapa + 14)} opacidade={pop(T.cabeca[0], T.tapa + 14)} />
        <Balão texto={tx.tapa} cor="#38bdf8" pos={[1.25, 1.35, 0.1]} escala={0.55 * pop(T.tapa, T.tapa + 18)} opacidade={pop(T.tapa, T.tapa + 18)} giro={-0.15} />
        <Balão texto="?" cor="#fbbf24" pos={[-3.05, 2.45, 0.3]} escala={0.55 * pop(T.desconfia[0] + 10, T.vira[0])} opacidade={pop(T.desconfia[0] + 10, T.vira[0])} />
        <Balão texto="UFA" cor="#a7f3d0" pos={[0.3, 2.45, -0.4]} escala={0.45 * pop(T.alivio[0] + 6, T.cartao + 4)} opacidade={pop(T.alivio[0] + 6, T.cartao + 4)} />
      </ThreeCanvas>
      {/* Cartão final */}
      <AbsoluteFill style={{ backgroundColor: `rgba(11,16,32,${cartao * 0.82})`, justifyContent: "center", alignItems: "center", flexDirection: "column", gap: 18, opacity: cartao }}>
        <div style={{ display: "flex", alignItems: "center", gap: 22, scale: interpolate(cartao, [0, 1], [0.9, 1]) }}>
          <div style={{ width: 84, height: 84, borderRadius: 42, background: "linear-gradient(135deg,#4f46e5,#7c3aed)", display: "grid", placeItems: "center" }}>
            <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></svg>
          </div>
          <div style={{ fontFamily: "Segoe UI, Arial, sans-serif", fontWeight: 800, fontSize: 92, color: "#f8fafc", letterSpacing: -1 }}>GrabAnything</div>
        </div>
        <div style={{ fontFamily: "Segoe UI, Arial, sans-serif", fontSize: 40, color: "#c7d2fe", maxWidth: 1000, textAlign: "center" }}>{tx.sub}</div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
