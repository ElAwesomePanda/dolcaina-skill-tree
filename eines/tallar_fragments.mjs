#!/usr/bin/env node
// =============================================================================
// tallar_fragments.mjs — Talla els fragments del joc d'endevinar pobles.
//
// Llig musica/<col·lecció>/<peça>/<mescla>.mp3 i en trau un fragment de 20 s
// per peça, evitant silencis, i l'escriu a joc/fragments/ amb un manifest.
//
// Ús:
//   node eines/tallar_fragments.mjs                 talla el que falte
//   node eines/tallar_fragments.mjs --refer         torna a tallar-ho tot
//   node eines/tallar_fragments.mjs --dry-run       només diu què faria
//
// Fa falta ffmpeg i ffprobe al PATH.
// =============================================================================

import { readdirSync, statSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { execFileSync, spawnSync } from 'child_process';
import { join, basename } from 'path';

// ─── Constants ───────────────────────────────────────────────────────────────

const MUSICA   = './musica';
const SORTIDA  = './joc/fragments';
const MANIFEST = './joc/fragments.json';

const DURADA = 20;          // segons de cada fragment

// Marge que es lleva de cada banda, on viuen entrades, comptatges, aplaudiments
// i caigudes finals. Proporcional i no fix: la mediana d'aquestes col·leccions
// és d'un minut escàs i un marge fix de 15 s deixava fora 16 peces de 62.
// Amb el 10 % acotat entre 2 i 10 s en queden fora 2, i són de 8 i 10 segons.
const MARGE_PCT = 0.10;
const MARGE_MIN = 2;
const MARGE_MAX = 10;

// Per davall d'això la peça no dona ni per a un fragment i es descarta.
const MINIM_UTIL = DURADA;

const SILENCI_DB  = -35;    // llindar de silencedetect
const SILENCI_DUR = 0.4;    // segons mínims per a considerar-ho silenci
const PAS         = 0.5;    // resolució de la busca de finestra

const FADE = 0.3;           // entrada i eixida, per a evitar el clic sec
const BITRATE = '64k';      // mono; el que distingeix els pobles és el fraseig

// Igualar el volum NO és cosmètic: si una col·lecció està gravada més forta,
// els alumnes aprendrien a endevinar pel volum en lloc de per la música.
// -19 i no -16 perquè és el nivell que les dues col·leccions assoleixen sense
// tocar el sostre de pics; vegeu tallar().
const LUFS = -19;
const TOPALL_PIC = -1.5;   // dBFS, sostre del limitador
const LIMIT_AVIS = 3;      // dB de limitació a partir dels quals es reporta

// Nom de la col·lecció al disc → clau del joc. Si canvia el nom de la carpeta,
// canvia ací; si no, la peça es descarta amb un avís.
const POBLES = {
  'La Todolella  Música Tradicional': 'todolella',
  'Morella. Tocs tradicionals de dolçaina': 'morella',
};

// ─── Ajudants ────────────────────────────────────────────────────────────────

const args    = process.argv.slice(2);
const REFER   = args.includes('--refer');
const DRY_RUN = args.includes('--dry-run');

const fmt = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

function ffprobeDurada(fitxer) {
  const s = execFileSync('ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', fitxer],
    { encoding: 'utf8' });
  const d = parseFloat(s.trim());
  if (!(d > 0)) throw new Error('durada no vàlida');
  return d;
}

// Els intervals de silenci, com a parells [inici, fi].
//
// silencedetect escriu a stderr, i ffmpeg ix amb codi 0: amb execFileSync el
// stderr només arriba per l'excepció, que ací no es produïx mai, i el procés
// acabava abocant tot el soroll de ffmpeg per pantalla. spawnSync el torna
// sempre, passe el que passe.
function silencis(fitxer) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', fitxer,
    '-af', `silencedetect=noise=${SILENCI_DB}dB:d=${SILENCI_DUR}`,
    '-f', 'null', '-'], { encoding: 'utf8' });
  if (r.error) throw r.error;
  return r.stderr || '';
}

function parsejarSilencis(text, durada) {
  const intervals = [];
  let obert = null;
  for (const linia of String(text).split('\n')) {
    const ini = linia.match(/silence_start:\s*(-?[\d.]+)/);
    const fi  = linia.match(/silence_end:\s*(-?[\d.]+)/);
    if (ini) obert = Math.max(0, parseFloat(ini[1]));
    else if (fi && obert !== null) { intervals.push([obert, parseFloat(fi[1])]); obert = null; }
  }
  // Un silenci obert al final del fitxer no porta silence_end.
  if (obert !== null) intervals.push([obert, durada]);
  return intervals;
}

// Quants segons d'una finestra cauen dins d'algun silenci.
function silenciDins(inici, intervals) {
  const fi = inici + DURADA;
  let total = 0;
  for (const [a, b] of intervals) {
    const sup = Math.min(fi, b) - Math.max(inici, a);
    if (sup > 0) total += sup;
  }
  return total;
}

// ─── El tall ─────────────────────────────────────────────────────────────────

// Igualar el volum: mesurar i aplicar un guany pla. NO es gasta loudnorm.
//
// Es va provar, d'una passada i de dos, i les dues es queden curtes: mesurat
// el 2026-12-03 damunt d'aquestes col·leccions, Todolella acabava a -18,1
// LUFS i Morella a -16,4 encara que totes dues demanaven -16. Amb dos passades
// la dispersió dins de cada poble baixava (de 0,85 a 0,51 i de 0,67 a 0,21)
// però la diferència ENTRE pobles es quedava en 1,7 LU. I no era el limitador:
// els pics estaven a -2,9 i -2,3 dBFS, amb marge de sobra fins al sostre.
//
// 1,7 LU és audible, i en un joc d'endevinar el poble això vol dir que els
// alumnes poden aprendre'n el volum en lloc de la música. Amb ebur128 + volume
// el resultat és exacte i comprovable.
//
// L'objectiu ha de ser un que les DUES col·leccions puguen assolir sense tocar
// el sostre de pics: per això -19 i no -16.
function tallar(origen, inici, desti) {
  const retall = ['-ss', String(inici), '-t', String(DURADA), '-i', origen];
  const fades  = `afade=t=in:st=0:d=${FADE},afade=t=out:st=${DURADA - FADE}:d=${FADE}`;

  // Passada 1: mesurar el fragment ja retallat, amb els fades posats i JA EN
  // MONO.
  //
  // El pas a mono va DINS de la cadena de filtres i abans d'ebur128, no com a
  // `-ac 1` d'eixida. És la diferència entre mesurar bé i mesurar malament:
  // `-ac` és una opció d'eixida i s'aplica DESPRÉS del `-af`, així que
  // ebur128 continuaria veient l'estèreo. I la norma EBU suma els dos canals,
  // de manera que el pas a mono baixa el nivell mesurat de forma distinta
  // segons com de correlacionats estiguen els canals de cada gravació.
  //
  // Amb el `-ac 1` mal col·locat: Todolella mesurava -19,2 i el fitxer final
  // eixia a -21,2 amb un guany aplicat de +0,2 dB. Morella, amb els canals
  // molt correlacionats, només perdia 0,4 dB i semblava correcta. D'ací venia
  // la diferència d'1,8 LU entre pobles que no hi havia manera de llevar.
  const m = spawnSync('ffmpeg', ['-hide_banner', '-nostats', ...retall,
    '-af', `${fades},aformat=channel_layouts=mono,ebur128=peak=true:framelog=quiet`,
    '-f', 'null', '-'], { encoding: 'utf8' });
  const err = m.stderr || '';
  const I = (err.match(/I:\s*(-?[\d.]+)\s*LUFS/g) || []).pop();
  const P = (err.match(/Peak:\s*(-?[\d.]+)\s*dBFS/g) || []).pop();

  let guany = 0, limitat = 0;
  if (I && P) {
    const lufs = parseFloat(I.match(/-?[\d.]+/)[0]);
    const pic  = parseFloat(P.match(/-?[\d.]+/)[0]);
    guany = LUFS - lufs;
    // Quant de guany passa del sostre de pics i, per tant, se'n durà el
    // limitador. Abans ací es RETALLAVA el guany, i el resultat era que 6
    // fragments es quedaven curts i un a -24,3 LUFS, cinc decibels per davall
    // de la resta: no delatava el poble, però sonava fluix de mala manera.
    limitat = Math.max(0, guany - (TOPALL_PIC - pic));
    if (limitat > LIMIT_AVIS) {
      avisos.push(`${basename(desti)}: el limitador li lleva ${limitat.toFixed(1)} dB de pics`);
    }
  } else {
    avisos.push(`${basename(desti)}: no he pogut mesurar la sonoritat, va sense igualar`);
  }

  // El limitador va sempre i no fa res quan no cal: amb els pics per davall
  // del sostre, deixa passar el senyal tal qual. Quan cal, només toca els
  // transitoris, i la sonoritat integrada es queda pràcticament a l'objectiu.
  const sostre = Math.pow(10, TOPALL_PIC / 20).toFixed(4);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...retall,
    '-af', `${fades},volume=${guany.toFixed(2)}dB,alimiter=limit=${sostre}:level=disabled`,
    '-ac', '1', '-b:a', BITRATE, desti]);
}

// ─── Tria de la finestra ─────────────────────────────────────────────────────

// Torna { inici, silenci, netes } o null si la peça no dona.
//
// Entre les finestres netes se'n tria una A L'ATZAR i no la millor, perquè així
// una execució posterior dona talls diferents i el joc es renova sense tocar
// res. Si cap és neta, s'agafa la que en porta menys.
function triarFinestra(durada, intervals) {
  const marge = Math.min(MARGE_MAX, Math.max(MARGE_MIN, durada * MARGE_PCT));
  const desde = marge;
  const fins  = durada - marge - DURADA;
  if (fins < desde) return null;

  const candidates = [];
  for (let t = desde; t <= fins + 1e-9; t += PAS) {
    candidates.push({ inici: +t.toFixed(2), silenci: silenciDins(t, intervals) });
  }
  if (!candidates.length) return null;

  const netes = candidates.filter(c => c.silenci === 0);
  const pot = netes.length ? netes
            : [Math.min(...candidates.map(c => c.silenci))]
                .flatMap(min => candidates.filter(c => c.silenci <= min + 0.01));
  const triada = pot[Math.floor(Math.random() * pot.length)];
  return { ...triada, netes: netes.length, candidates: candidates.length };
}

// ─── Programa ────────────────────────────────────────────────────────────────

if (!existsSync(MUSICA)) {
  console.error(`  No trobe ${MUSICA}. Executa'm des de l'arrel del projecte.`);
  process.exit(1);
}

if (REFER && existsSync(SORTIDA) && !DRY_RUN) rmSync(SORTIDA, { recursive: true, force: true });
if (!DRY_RUN) mkdirSync(SORTIDA, { recursive: true });

const manifest = [];
const avisos = [];
let n = 0, fets = 0, saltats = 0;

for (const col of readdirSync(MUSICA)) {
  const dirCol = join(MUSICA, col);
  if (!statSync(dirCol).isDirectory()) continue;

  const poble = POBLES[col];
  if (!poble) { avisos.push(`Carpeta sense poble assignat, descartada: ${col}`); continue; }

  console.log(`\n  ${col}  →  ${poble}`);

  for (const sub of readdirSync(dirCol).sort()) {
    const dirPeca = join(dirCol, sub);
    if (!statSync(dirPeca).isDirectory()) continue;

    // La mescla és l'mp3 que no és cap de les dues pistes separades.
    const mescla = readdirSync(dirPeca)
      .find(f => f.toLowerCase().endsWith('.mp3') && f !== 'dolcaines.mp3' && f !== 'tabalets.mp3');
    if (!mescla) { avisos.push(`${sub}: no té mescla`); continue; }

    n++;
    const nom = 'f' + String(n).padStart(2, '0') + '.mp3';
    const desti = join(SORTIDA, nom);
    const origen = join(dirPeca, mescla);

    if (!REFER && existsSync(desti)) {
      console.log(`    - ${nom}  ${sub}  ja hi era`);
      saltats++;
      continue;
    }

    let durada, intervals, finestra;
    try {
      durada = ffprobeDurada(origen);
      intervals = parsejarSilencis(silencis(origen), durada);
      finestra = triarFinestra(durada, intervals);
    } catch (e) {
      avisos.push(`${sub}: ${e.message}`);
      continue;
    }

    if (!finestra) {
      console.log(`    x ${sub}  (${fmt(durada)})  massa curta, fora`);
      avisos.push(`${sub}: ${fmt(durada)}, no dona per a ${DURADA} s`);
      n--;
      continue;
    }

    const marca = finestra.netes ? ' ' : '!';
    console.log(`    ${marca} ${nom}  ${sub.padEnd(42).slice(0, 42)}  ${fmt(durada)}  ` +
                `tall a ${finestra.inici}s  (${finestra.netes}/${finestra.candidates} netes)`);

    if (!DRY_RUN) {
      tallar(origen, finestra.inici, desti);
      fets++;
    }

    manifest.push({
      f: nom,
      poble,
      peca: basename(mescla, '.mp3'),
      origen: finestra.inici,
      durada_peca: +durada.toFixed(1),
      silenci: +finestra.silenci.toFixed(2),
    });
  }
}

if (!DRY_RUN) {
  mkdirSync('./joc', { recursive: true });
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

// ─── Resum ───────────────────────────────────────────────────────────────────

const perPoble = {};
manifest.forEach(m => perPoble[m.poble] = (perPoble[m.poble] || 0) + 1);

console.log('');
console.log('  ' + '─'.repeat(60));
console.log(`  Fragments: ${manifest.length}   ${Object.entries(perPoble).map(([k, v]) => k + ' ' + v).join(' · ')}`);
console.log(`  Tallats ara: ${fets}   ja hi eren: ${saltats}`);
const bruts = manifest.filter(m => m.silenci > 0);
if (bruts.length) {
  console.log(`  Amb gens de silenci dins (marcats amb !): ${bruts.length}`);
  bruts.forEach(m => console.log(`      ${m.f}  ${m.peca}  ${m.silenci}s`));
}
if (avisos.length) {
  console.log('');
  console.log('  Descartades i avisos:');
  avisos.forEach(a => console.log('      ' + a));
}
if (DRY_RUN) console.log('\n  (--dry-run: no s\'ha escrit res)');
