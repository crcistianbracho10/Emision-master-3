const { spawn } = require('child_process');
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');

// Registro en memoria (se muestra en el panel)
const logBuffer = [];
const _consoleLog = console.log.bind(console);
console.log = (...args) => {
    _consoleLog(...args);
    const hora = new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Caracas', hour12: false });
    logBuffer.push(hora + ' ' + args.map(a => String(a)).join(' '));
    if (logBuffer.length > 200) logBuffer.shift();
};

const app = express();
const port = process.env.PORT || 8080; // blitz.cloud lee el puerto declarado en el Dockerfile (EXPOSE 8080)

const DATASET_REPO_ID = process.env.DATASET_REPO_ID || "cristianbracho904/programacion-tv";
const DATASET_BRANCH = process.env.DATASET_BRANCH || "main";
const HF_TOKEN = process.env.HF_TOKEN || "";
// Salida RTMP/RTMPS (opcional): URL completa de ingesta, con clave y tokens.
// Configura RTMP_URL en Environment y elige RTMP_PROTOCOL=rtmp o RTMP_PROTOCOL=rtmps.
// El proveedor debe admitir el protocolo elegido; cambiar el esquema no habilita RTMPS en un servidor que no lo ofrece.
const RTMP_URL_BASE = (process.env.RTMP_URL || "").trim();
const RTMP_PROTOCOL = String(process.env.RTMP_PROTOCOL || 'rtmp').trim().toLowerCase();
function construirRtmpUrl() {
    if (!RTMP_URL_BASE) return '';
    if (RTMP_PROTOCOL !== 'rtmp' && RTMP_PROTOCOL !== 'rtmps') {
        console.log('⚠️ [RTMP] RTMP_PROTOCOL inválido. Usa rtmp o rtmps.');
        return '';
    }
    try {
        const u = new URL(RTMP_URL_BASE);
        if (u.protocol !== 'rtmp:' && u.protocol !== 'rtmps:') {
            console.log('⚠️ [RTMP] RTMP_URL debe comenzar con rtmp:// o rtmps://.');
            return '';
        }
        u.protocol = RTMP_PROTOCOL + ':';
        return u.toString();
    } catch (e) {
        console.log('⚠️ [RTMP] RTMP_URL no es válida. Usa una URL completa, por ejemplo rtmp://servidor:1935/app/clave.');
        return '';
    }
}
const RTMP_URL = construirRtmpUrl();
// El canal sale SOLO por RTMP (ya no se crean archivos HLS). El codificador manda la señal al puerto local 9999 y de ahí la toma el proceso RTMP.
const RTMP_PUENTE_PUERTO = 9999;

const GIST_FALLBACK_URL = "https://gist.githubusercontent.com/crcistianbracho10/6e4a07d268460ea807abf28f77c3880e/raw";
const FALLBACK_IMAGE = "https://www.dropbox.com/scl/fi/x9xpsosc6mlmn5rw8e2at/Copilot_20260224_002036.png?rlkey=340kgc42pa64ytajhzv0vl53b&st=qr7ly3ru&dl=1";
const BANNER_EVENTO_DEFECTO = "https://ibb.co/KpGf6Zxp";
const BANNER_RESPALDO_DEFECTO = "https://i.postimg.cc/v8vXL9BV/images-(1)-(1).png";
const ARCHIVO_ESTADO_PERSISTENTE = '/tmp/estado_episodios.json';
const ARCHIVO_CUENTA = '/tmp/cuenta_regresiva.txt';
const ARCHIVO_CINTILLO = '/tmp/cintillo.txt';
const ARCHIVO_AVISO_ACTUAL = '/tmp/aviso_programa_actual.txt';
const ARCHIVO_AVISO_SIGUIENTE = '/tmp/aviso_programa_siguiente.txt';
// Hilos de ffmpeg: por defecto, tantos como núcleos REALES tiene el contenedor (ffmpeg ve los de la máquina entera y
// crea hilos de más, que se estorban entre sí cuando el límite es de 1 núcleo). Se puede forzar con FFMPEG_THREADS.
const HILOS = process.env.FFMPEG_THREADS || String(Math.max(1, Math.round(nucleosDisponibles())));

// ---------------------------------------------------------------
// Calidad de salida: SIEMPRE 648p (1152x648). No hay selector ni modo automático.
// ---------------------------------------------------------------
const PERFIL = { nombre: '648p', w: 1152, h: 648, kbps: 2000, preset: 'ultrafast' };
const BITRATE_VIDEO = Math.max(0, parseInt(process.env.BITRATE_VIDEO, 10) || 0); // kbps; 0 = el del perfil (2000)
const BITRATE_AUDIO = Math.max(32, parseInt(process.env.BITRATE_AUDIO, 10) || 96); // kbps
const FPS_SALIDA = Math.min(30, Math.max(10, parseInt(process.env.FPS_SALIDA, 10) || 24));
// Cada cuántos segundos hay un cuadro clave. Menos segundos = el reproductor arranca más rápido (sin irse tanto del vivo).
const SEGUNDOS_CUADRO_CLAVE = 1.5;
// Logo del canal: el tamaño se cambia con la variable de entorno LOGO_TAMANO (en píxeles).
// La posición es FIJA (medida sobre el lienzo de 1080p; luego todo se reduce a 648p).
const LOGO_TAMANO = Math.max(40, parseInt(process.env.LOGO_TAMANO, 10) || 245);
const LOGO_X = 170; // fijo: distancia al borde
const LOGO_Y = 75;  // fijo: distancia al borde de arriba
// Minutos que tiene el himno para arrancar desde su hora de inicio (si no se le pone "fin" en el himno)
const HIMNO_VENTANA_MIN = 10;
const UA_NAVEGADOR = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const DIR_OVERRIDES = '/tmp/overrides';
const HIMNO_OFICIAL_URL = "https://files.catbox.moe/zvee4n.mp4";

if (!fs.existsSync(DIR_OVERRIDES)) {
    fs.mkdirSync(DIR_OVERRIDES, { recursive: true });
}

app.use(express.json({ limit: '5mb' }));

const AJUSTES_DEFECTO = {
    bannerUrl: BANNER_EVENTO_DEFECTO,
    bannerRespaldoUrl: BANNER_RESPALDO_DEFECTO,
    personajeUrl: "",
    segundosAparecer: 10,
    segundosVisible: 30,
    horasAntes: 12,
    cintilloActivo: false,
    cintilloTexto: "",
    cintilloVelocidad: 140,
    cintilloColor: "0a50c8",
    modoCodificacion: "ligero",
    ajusteHorario: true,
    toleranciaMinutos: 3
};

let playlistDataset = [];
let ultimaFirmaPlaylistDataset = '';
let datasetConfig = {
    vivo: [],
    programacion: [],
    himno: [
        { url: HIMNO_OFICIAL_URL, inicio: "06:00:00" },
        { url: HIMNO_OFICIAL_URL, inicio: "00:00:00" },
        { url: HIMNO_OFICIAL_URL, inicio: "18:00:00" }
    ],
    intros: [],
    publicidad: [],
    clasificacion: [],
    evento: [],
    inicioProg: [],
    magazine: [],
    secretosProsperidad: [],
    cartasTaron: [],
    playlistGist: [],
    ajustes: Object.assign({}, AJUSTES_DEFECTO)
};

// Secciones que se pueden editar desde el panel y su archivo en el dataset
const CLAVES_PANEL = {
    evento:              { archivo: 'evento.txt', tipo: 'lista' },
    ajustes:             { archivo: 'ajustes.txt', tipo: 'objeto' },
    programacion:        { archivo: 'programacion.txt', tipo: 'lista' },
    vivo:                { archivo: 'vivo.txt', tipo: 'lista' },
    publicidad:          { archivo: 'publicidad.txt', tipo: 'lista' },
    intros:              { archivo: 'intros.txt', tipo: 'lista' },
    clasificacion:       { archivo: 'clasificacion.txt', tipo: 'lista' },
    inicioProg:          { archivo: 'next.txt', tipo: 'lista' }, // "A continuación": [{ "programa": "Nombre exacto", "video": "https://..." }]
    magazine:            { archivo: 'programas/magazine.txt', tipo: 'lista' },
    secretosProsperidad: { archivo: 'programas/secretos-de-prosperidad.txt', tipo: 'lista' },
    cartasTaron:         { archivo: 'programas/cartas-taron.txt', tipo: 'lista' }
};

let estadoActualTransmision = {
    tituloActual: "Iniciando señal...",
    programaActual: "Canal C",
    aContinuacion: "Cargando programación...",
    eventoActivo: null,
    tiempoRestanteEvento: "",
    horaVenezuela: "--:--:--"
};

let indicesProgramas = {};
let ultimoHimnoReproducido = ""; // Control para evitar bucle infinito del himno
let ultimoInicioProg = "";       // Evita repetir "A continuación" dentro del mismo programa
let ultimoEventoPublicidad = ""; // Publicidad completa solo una vez antes de cada evento

// Estado del control manual (panel)
let procesoActual = null;          // proceso ffmpeg en emisión
let itemEnAire = null;             // video en emisión
let bloqueEnAire = { tipo: '', cola: [], indice: 0 };
let interrumpirBloque = false;     // el panel pidió recalcular qué va al aire
let reinicioSolicitado = false;    // el panel pidió repetir el video actual
let colaManual = [];               // videos insertados a mano
let eventoForzado = null;          // evento iniciado a mano
const eventosFinalizados = new Set(); // eventos finalizados a mano
let pruebaBanner = { inicio: 0, hasta: 0, segundos: 3600 }; // prueba del banner
let programaForzado = null;        // índice (en programacion) del programa iniciado a mano
const lentos = new Map();          // videos que fueron demasiado lentos: url -> momento (se saltan 1 hora)
let revision = { estado: 'ninguna', clave: '', total: 0, hechos: 0, filas: [] }; // revisión de formato de videos
let salud = { speed: null, fps: null, t: 0, ultimoAviso: 0 }; // velocidad de codificación del servidor
let slotCompletado = "";          // programa cuyo horario ya no admite más episodios (se rellena hasta que termine
let estadoAvisosPrograma = { clave: '', segundosAcumulados: 0 }; // tiempo de contenido acumulado del programa, no por video)

function cargarEstadoPersistente() {
    try {
        if (fs.existsSync(ARCHIVO_ESTADO_PERSISTENTE)) {
            const data = fs.readFileSync(ARCHIVO_ESTADO_PERSISTENTE, 'utf8');
            indicesProgramas = JSON.parse(data);
        }
    } catch (e) {
        indicesProgramas = {};
    }
}

function guardarEstadoPersistente() {
    try {
        fs.writeFileSync(ARCHIVO_ESTADO_PERSISTENTE, JSON.stringify(indicesProgramas, null, 2));
    } catch (e) {}
}

cargarEstadoPersistente();

function escribirArchivoAtomico(ruta, texto) {
    try {
        fs.writeFileSync(ruta + '.tmp', texto);
        fs.renameSync(ruta + '.tmp', ruta);
    } catch (e) {}
}
function escribirCuenta(texto) { escribirArchivoAtomico(ARCHIVO_CUENTA, texto); }
escribirCuenta(' ');

function obtenerTiempoVenezuela() {
    const options = {
        timeZone: 'America/Caracas',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    };
    const formatter = new Intl.DateTimeFormat('en-GB', options);
    const parts = formatter.formatToParts(new Date());
    const getPart = (type) => parts.find(p => p.type === type).value;
    const h = getPart('hour');
    const m = getPart('minute');
    const s = getPart('second');
    const year = getPart('year');
    const month = getPart('month');
    const day = getPart('day');
    const horaStr = `${h}:${m}`;
    const horaCompletaStr = `${h}:${m}:${s}`;
    const fechaVE = new Date(`${year}-${month}-${day}T${h}:${m}:${s}`);
    return { horaStr, horaCompletaStr, fechaVE, h: parseInt(h), m: parseInt(m) };
}

function diaSemanaVenezuela() {
    const d = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Caracas', weekday: 'short' }).format(new Date());
    return { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[d];
}
function fechaVenezuelaStr() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); // YYYY-MM-DD
}

function convertirSegundos(horaStr) {
    if (!horaStr) return 0;
    const partes = horaStr.split(':').map(Number);
    const h = partes[0] || 0;
    const m = partes[1] || 0;
    const s = partes[2] || 0;
    return h * 3600 + m * 60 + s;
}

function sumarSegundosHora(horaStr, seg) {
    const t = (convertirSegundos(horaStr) + seg) % 86400;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`;
}

function estaEnHorario(inicio, fin, horaActualStr) {
    const secInicio = convertirSegundos(inicio);
    const secFin = convertirSegundos(fin);
    const secActual = convertirSegundos(horaActualStr);
    if (secInicio <= secFin) {
        return secActual >= secInicio && secActual < secFin;
    } else {
        return secActual >= secInicio || secActual < secFin;
    }
}

app.get('/', (req, res) => {
    res.send('Canal C transmitiendo por RTMP.');
});

app.get('/api/estado', (req, res) => {
    res.json(estadoActualTransmision);
});

// Diagnóstico público sin revelar credenciales: permite comprobar qué recibió Hugging Face.
app.get('/api/diagnostico-dataset', (req, res) => {
    res.json({
        repositorio: DATASET_REPO_ID,
        rama: DATASET_BRANCH,
        tokenConfigurado: Boolean(HF_TOKEN),
        ultimaSincronizacion: diagnosticoDataset.ultimaSincronizacion,
        sincronizacionEnCurso: sincronizacionDatasetEnCurso,
        archivos: diagnosticoDataset.archivos,
        programasEnHorario: Array.isArray(datasetConfig.programacion) ? datasetConfig.programacion.length : 0,
        videosPlaylistDataset: playlistDataset.length,
        imagenesNumeradas: 'numeros/10.png a numeros/1.png',
        listasDinamicas: Object.keys(listasProgramasPorArchivo),
        programaEnAire: estadoActualTransmision.programaActual,
        tituloEnAire: estadoActualTransmision.tituloActual
    });
});
app.get('/api/logs', (req, res) => res.json({ logs: logBuffer.slice(-100) }));

// ---------------------------------------------------------------
// Dataset (Hugging Face) + cambios hechos desde el panel
// ---------------------------------------------------------------
const listasProgramasPorArchivo = Object.create(null);
const diagnosticoDataset = { ultimaSincronizacion: null, archivos: {} };
let ultimaFirmaProgramacion = '';
let ultimoProgramaInformado = '';

async function descargarArchivoDataset(nombreArchivo) {
    const inicio = Date.now();
    try {
        const ruta = String(nombreArchivo || '').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
        const url = `https://huggingface.co/datasets/${DATASET_REPO_ID}/raw/${DATASET_BRANCH}/${ruta}?nocache=${Date.now()}`;
        const headers = {
            ...(HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {}),
            'Cache-Control': 'no-cache, no-store, max-age=0',
            'Pragma': 'no-cache'
        };
        const response = await axios.get(url, { headers, timeout: 12000, maxRedirects: 5, validateStatus: () => true });
        if (response.status < 200 || response.status >= 300) {
            diagnosticoDataset.archivos[nombreArchivo] = { ok: false, status: response.status, ms: Date.now() - inicio, error: response.status === 401 || response.status === 403 ? 'Token sin permiso, inválido o dataset privado sin acceso' : `HTTP ${response.status}` };
            console.log(`⚠️ [HF] ${nombreArchivo}: HTTP ${response.status}${response.status === 401 || response.status === 403 ? ' — revisa HF_TOKEN y permisos de lectura' : ''}`);
            return null;
        }
        const datos = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
        diagnosticoDataset.archivos[nombreArchivo] = { ok: true, status: response.status, ms: Date.now() - inicio, elementos: Array.isArray(datos) ? datos.length : (datos && typeof datos === 'object' ? Object.keys(datos).length : 1) };
        return datos;
    } catch (e) {
        const status = e.response ? e.response.status : 0;
        diagnosticoDataset.archivos[nombreArchivo] = { ok: false, status, ms: Date.now() - inicio, error: e.message };
        console.log(`❌ [HF] Falló ${nombreArchivo}: ${status ? `HTTP ${status}` : e.code || e.message}${status === 401 || status === 403 ? ' — HF_TOKEN inválido o sin permiso de lectura' : ''}`);
        return null;
    }
}

// Lee archivos de texto del Dataset sin intentar convertirlos obligatoriamente a JSON.
async function descargarTextoDataset(nombreArchivo) {
    try {
        const ruta = String(nombreArchivo || '').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
        const url = `https://huggingface.co/datasets/${DATASET_REPO_ID}/raw/${DATASET_BRANCH}/${ruta}?nocache=${Date.now()}`;
        const r = await axios.get(url, { headers: { ...(HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {}), 'Cache-Control': 'no-cache' }, timeout: 15000, responseType: 'text', transformResponse: [v => v], validateStatus: () => true });
        if (r.status < 200 || r.status >= 300) {
            diagnosticoDataset.archivos[nombreArchivo] = { ok: false, status: r.status, error: `HTTP ${r.status}` };
            console.log(`⚠️ [HF] ${nombreArchivo}: HTTP ${r.status}`);
            return null;
        }
        diagnosticoDataset.archivos[nombreArchivo] = { ok: true, status: r.status, ms: 0, tipo: 'texto' };
        return String(r.data || '');
    } catch (e) {
        console.log(`⚠️ [HF] No se pudo leer ${nombreArchivo}: ${e.message}`);
        return null;
    }
}

function interpretarPlaylistDataset(texto) {
    if (typeof texto !== 'string' || !texto.trim()) return [];
    let filas;
    try {
        const json = JSON.parse(texto);
        filas = Array.isArray(json) ? json : (Array.isArray(json.playlist) ? json.playlist : (Array.isArray(json.videos) ? json.videos : null));
    } catch (e) { filas = null; }
    if (!filas) filas = texto.split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#'));
    return filas.map((item, i) => {
        if (typeof item === 'string') return { url: item.trim(), title: `Playlist ${i + 1}`, numero: null };
        if (!item || typeof item !== 'object') return null;
        const titulo = String(item.titulo || item.title || item.nombre || `Playlist ${i + 1}`).trim();
        const artista = String(item.artista || '').trim();
        return {
            ...item,
            numero: item.numero !== undefined && item.numero !== null && String(item.numero).trim() !== '' && Number.isFinite(Number(item.numero)) ? Number(item.numero) : null,
            url: item.video || item.url || item.src || '',
            title: artista ? `${titulo} — ${artista}` : titulo
        };
    }).filter(x => x && typeof x.url === 'string' && x.url.trim())
      // Elimina URLs duplicadas: una misma canción no debe aparecer dos veces en la lista.
      .filter((x, i, arr) => arr.findIndex(y => y.url.trim() === x.url.trim()) === i)
      // Orden numérico descendente real: 10, 9, 8 ... 1. Si falta número, conserva el orden original al final.
      .sort((a, b) => {
          if (a.numero !== null && b.numero !== null) return b.numero - a.numero;
          if (a.numero !== null) return -1;
          if (b.numero !== null) return 1;
          return 0;
      });
}

function normalizarArchivoListaPrograma(valor) {
    if (typeof valor !== 'string' || !valor.trim()) return null;
    let ruta = valor.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (ruta.includes('..') || /^https?:\/\//i.test(ruta)) return null;
    // playlist.txt es una lista principal ubicada en la raíz del Dataset.
    // Los nombres simples de otros programas conservan la carpeta programas/.
    if (!ruta.includes('/') && ruta.toLowerCase() !== 'playlist.txt') ruta = `programas/${ruta}`;
    if (!/\.[a-z0-9]+$/i.test(ruta)) ruta += '.txt';
    return ruta;
}

function aplicarConfig(clave, valor) {
    const info = CLAVES_PANEL[clave];
    if (!info || valor === null || valor === undefined) return;
    if (info.tipo === 'lista') {
        if (Array.isArray(valor)) datasetConfig[clave] = valor;
    } else if (typeof valor === 'object' && !Array.isArray(valor)) {
        datasetConfig[clave] = Object.assign({}, AJUSTES_DEFECTO, valor);
    }
}

function leerOverride(clave) {
    try {
        const f = `${DIR_OVERRIDES}/${clave}.json`;
        if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) {}
    return null;
}
function guardarOverride(clave, datos, hfOk) {
    try { fs.writeFileSync(`${DIR_OVERRIDES}/${clave}.json`, JSON.stringify({ t: Date.now(), hfOk, datos })); } catch (e) {}
}
function borrarOverride(clave) {
    try { fs.unlinkSync(`${DIR_OVERRIDES}/${clave}.json`); } catch (e) {}
}

// Guarda el archivo en el dataset de Hugging Face (requiere HF_TOKEN con permiso de escritura)
async function guardarEnHuggingFace(archivo, datos) {
    if (!HF_TOKEN) return false;
    try {
        const contenido = JSON.stringify(datos, null, 2);
        const cuerpo = [
            JSON.stringify({ key: 'header', value: { summary: `Panel: actualiza ${archivo}` } }),
            JSON.stringify({ key: 'file', value: { content: Buffer.from(contenido, 'utf8').toString('base64'), path: archivo, encoding: 'base64' } })
        ].join('\n');
        await axios.post(
            `https://huggingface.co/api/datasets/${DATASET_REPO_ID}/commit/${DATASET_BRANCH}`,
            cuerpo,
            { headers: { Authorization: `Bearer ${HF_TOKEN}`, 'Content-Type': 'application/x-ndjson' }, timeout: 30000 }
        );
        return true;
    } catch (e) {
        console.log(`⚠️ [PANEL] No se pudo guardar ${archivo} en Hugging Face: ${e.response ? e.response.status : e.message}`);
        return false;
    }
}

let sincronizacionDatasetEnCurso = false;

async function sincronizarDataset() {
    if (sincronizacionDatasetEnCurso) {
        console.log('ℹ️ [DATASET] Se omitió una consulta: la sincronización anterior todavía está trabajando.');
        return;
    }
    sincronizacionDatasetEnCurso = true;
    const inicioSync = Date.now();
    if (!HF_TOKEN) console.log('⚠️ [HF] HF_TOKEN no está configurado. Si el dataset es privado, Hugging Face rechazará las descargas. Usa un Access Token, no la contraseña de tu cuenta.');
    try {
        const entradas = Object.entries(CLAVES_PANEL);
        const [remotos, playlistTextoRemoto] = await Promise.all([
            Promise.all(entradas.map(async ([clave, info]) => [clave, await descargarArchivoDataset(info.archivo)])),
            descargarTextoDataset('playlist.txt')
        ]);

        for (const [clave, remoto] of remotos) {
            const ov = leerOverride(clave);
            if (ov) {
                const igual = remoto && JSON.stringify(remoto) === JSON.stringify(ov.datos);
                if (igual || (ov.hfOk && Date.now() - ov.t > 120000)) {
                    borrarOverride(clave);
                    if (remoto) aplicarConfig(clave, remoto);
                } else aplicarConfig(clave, ov.datos);
            } else if (remoto) aplicarConfig(clave, remoto);
        }

        // Descarga también cualquier lista de programa indicada en programacion.txt,
        // aunque sea un programa nuevo que no existía cuando se escribió este servidor.
        const archivosProgramas = [...new Set((datasetConfig.programacion || [])
            .map(p => normalizarArchivoListaPrograma(p && p.archivo)).filter(Boolean))];
        const dinamicos = await Promise.all(archivosProgramas.map(async ruta => [ruta, await descargarArchivoDataset(ruta)]));
        for (const [ruta, datos] of dinamicos) {
            if (Array.isArray(datos)) {
                listasProgramasPorArchivo[ruta] = datos;
            } else {
                console.log(`⚠️ [PROGRAMAS] No se pudo cargar la lista indicada por programacion.txt: ${ruta}`);
            }
        }

        if (playlistTextoRemoto !== null) {
            const nuevaPlaylist = interpretarPlaylistDataset(playlistTextoRemoto);
            const nuevaFirma = JSON.stringify(nuevaPlaylist.map(x => ({ numero: x.numero, url: x.url })));
            // Una sincronización idéntica NO reinicia el índice: evita volver al video 10 cada 40 segundos.
            if (nuevaFirma !== ultimaFirmaPlaylistDataset) {
                playlistDataset = nuevaPlaylist;
                ultimaFirmaPlaylistDataset = nuevaFirma;
                indiceGistActual = 0;
                musicasDesdeUltimaPublicidad = 0;
                playlistDatasetAgotadaInformada = false;
                console.log(`📃 [PLAYLIST] Lista nueva: ${playlistDataset.length} videos únicos; orden 10 → 1. Índice reiniciado una sola vez.`);
            } else {
                playlistDataset = nuevaPlaylist;
                console.log(`📃 [PLAYLIST] Lista verificada: ${playlistDataset.length} videos únicos; se conserva el avance (${indiceGistActual}/${playlistDataset.length}).`);
            }
        }
        // Las imágenes numeradas se leen directamente del Dataset mediante el proxy privado /_hf/numeros/.

        const disponibles = remotos.filter(([, datos]) => datos !== null).length;
        const firma = JSON.stringify(datasetConfig.programacion || []);
        if (firma !== ultimaFirmaProgramacion) {
            ultimaFirmaProgramacion = firma;
            console.log(`🗓️ [PROGRAMACIÓN] Dataset actualizado: ${(datasetConfig.programacion || []).length} espacios. Listas vinculadas: ${archivosProgramas.join(', ') || 'ninguna'}.`);
        }
        diagnosticoDataset.ultimaSincronizacion = new Date().toISOString();
        console.log(`🔄 [DATASET] Sincronización: ${disponibles}/${entradas.length} archivos base; ${dinamicos.filter(([, d]) => Array.isArray(d)).length}/${dinamicos.length} listas de programas; ${((Date.now() - inicioSync) / 1000).toFixed(1)}s.`);
    } catch (e) {
        console.log(`❌ [DATASET] Error general de sincronización: ${e.stack || e.message}`);
    } finally {
        sincronizacionDatasetEnCurso = false;
    }
}

// Primera lectura inmediata y luego actualización cada 40 segundos.
setTimeout(() => sincronizarDataset(), 1000);
setInterval(() => sincronizarDataset(), 40000);

// ---------------------------------------------------------------
// Salida RTMP: manda la misma señal del canal a un servidor externo (sin recodificar)
// ---------------------------------------------------------------
let procesoRtmp = null;
let reintentoRtmp = null;

function ocultarClaveRtmp(texto) {
    // Nunca se escribe la clave en el registro (el panel y los logs pueden verse)
    return RTMP_URL ? String(texto).split(RTMP_URL).join('rtmp://***') : String(texto);
}

function iniciarRTMP() {
    if (!RTMP_URL) return;
    if (reintentoRtmp) { clearTimeout(reintentoRtmp); reintentoRtmp = null; }
    if (procesoRtmp) {
        try { procesoRtmp.removeAllListeners('close'); procesoRtmp.kill('SIGKILL'); } catch (e) {}
    }
    let hostRtmp = '';
    try { hostRtmp = new URL(RTMP_URL).host; } catch (e) { hostRtmp = '(RTMP_URL no es una URL válida)'; }
    console.log(`📡 [RTMP] Conectando salida ${RTMP_PROTOCOL.toUpperCase()} a ${hostRtmp} ...`);
    const proc = spawn('ffmpeg', [
        '-fflags', '+nobuffer+genpts',
        '-probesize', '500000',
        '-analyzeduration', '500000',
        '-i', `udp://127.0.0.1:${RTMP_PUENTE_PUERTO}?buffer_size=8000000&fifo_size=500000&overrun_nonfatal=1`,
        '-c:v', 'copy',
        '-c:a', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        '-flush_packets', '1',
        '-f', 'flv',
        RTMP_URL
    ]);
    procesoRtmp = proc;
    let conectado = false;
    let yaPublicando = false;
    let lineasMostradas = 0;
    let ultimoEstado = 0;
    const avisoSinSenal = setTimeout(() => {
        if (!conectado) console.log('⏳ [RTMP] Pasaron 40s y no llegan datos de video al RTMP: o el codificador aún no arranca (revisa los logs de arriba) o el servidor RTMP no respondió.');
    }, 40000);
    proc.stderr.on('data', (data) => {
        const msg = data.toString().trim();
        if (!msg) return;
        if (/Already publishing/i.test(msg)) yaPublicando = true;
        if (msg.includes('frame=')) {
            if (!conectado) {
                conectado = true;
                console.log('✅ [RTMP] Transmitiendo al servidor RTMP.');
            }
            if (Date.now() - ultimoEstado > 60000) {
                ultimoEstado = Date.now();
                console.log(`📊 [RTMP] ${msg.split('\n').pop().replace(/\s+/g, ' ').slice(0, 160)}`);
            }
            return;
        }
        if (/decode_slice_header|non-existing PPS|Last message repeated|co located POCs|mmco|reference picture missing|Packet corrupt|no frame/i.test(msg)) return;
        // Muestra lo primero que dice ffmpeg (entrada, salida, errores) para poder diagnosticar; la clave se oculta.
        if (lineasMostradas < 40 || /error|failed|refused|timed out|denied|unauthorized|Input\/output|invalid|not found|Connection/i.test(msg)) {
            lineasMostradas++;
            console.log(`[RTMP] ${ocultarClaveRtmp(msg).slice(0, 300)}`);
        }
    });
    proc.on('close', (code, signal) => {
        clearTimeout(avisoSinSenal);
        if (yaPublicando) {
            console.log('⛔ [RTMP] Opencaster dice "Already publishing": ya hay OTRA transmisión usando esta misma clave (otra copia de esta app, un despliegue anterior que sigue encendido, u otro programa/OBS). Apaga la otra o espera a que su sesión expire. Reintento en 20s.');
            reintentoRtmp = setTimeout(iniciarRTMP, 20000);
        } else {
            console.log(`⚠️ [RTMP] La salida RTMP se cerró (código ${code}, señal ${signal}). Reintentando en 5s...`);
            reintentoRtmp = setTimeout(iniciarRTMP, 5000);
        }
    });
}


// ---------------------------------------------------------------
// Logo del canal: se busca en varias carpetas (sin importar mayúsculas) y, si no está, se puede bajar de LOGO_URL
// ---------------------------------------------------------------
const LOGO_URL = (process.env.LOGO_URL || '').trim();   // cualquier enlace a una imagen (GitHub, Drive, Dropbox, Imgur, etc.)
let LOGO_PATH = null;

function buscarLogoLocal() {
    const carpetas = [...new Set([process.cwd(), __dirname, '/app', '/tmp'])];
    for (const dir of carpetas) {
        try {
            const nombre = fs.readdirSync(dir).find(f => f.toLowerCase() === 'canal_c.png');
            if (nombre) return path.join(dir, nombre);
        } catch (e) {}
    }
    return null;
}

// Convierte enlaces "de página" (GitHub, Google Drive, Dropbox, Imgur...) en enlaces directos a la imagen
function enlaceDirectoLogo(u) {
    u = String(u || '').trim();
    if (!u) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = 'https://' + u.replace(/^\/+/, '');
    let m;
    // GitHub: .../blob/rama/archivo.png  ->  raw.githubusercontent.com/...
    if ((m = u.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+?)(?:\?.*)?$/i))) {
        return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
    }
    // Google Drive: /file/d/ID/view  o  open?id=ID
    if ((m = u.match(/drive\.google\.com\/file\/d\/([^/?#]+)/i)) || (m = u.match(/drive\.google\.com\/(?:open|uc)\?(?:[^#]*&)?id=([^&#]+)/i))) {
        return `https://drive.google.com/uc?export=download&id=${m[1]}`;
    }
    // Dropbox: fuerza la descarga directa
    if (/dropbox\.com/i.test(u)) {
        return u.replace(/www\.dropbox\.com/i, 'dl.dropboxusercontent.com').replace(/[?&]dl=[01]/i, '');
    }
    // Imgur: página de la imagen -> imagen directa
    if ((m = u.match(/^https?:\/\/(?:www\.)?imgur\.com\/(?!a\/|gallery\/)([A-Za-z0-9]+)\/?$/i))) {
        return `https://i.imgur.com/${m[1]}.png`;
    }
    return corregirUrl(u); // enlaces de tu dataset privado de Hugging Face (pasan por el servidor con el token)
}

// Detecta el tipo de imagen por sus primeros bytes (no por la extensión del enlace)
function tipoImagen(buf) {
    if (buf.length > 12) {
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
        if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
        if (buf.slice(0, 4).toString() === 'GIF8') return 'gif';
        if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
    }
    return null;
}

async function prepararLogo() {
    LOGO_PATH = null;
    // 1) Si hay LOGO_URL, manda ese enlace (así puedes cambiar el logo solo cambiando el enlace)
    if (LOGO_URL) {
        const directo = enlaceDirectoLogo(LOGO_URL);
        try {
            const r = await axios.get(directo, {
                responseType: 'arraybuffer', timeout: 25000, maxContentLength: 15 * 1024 * 1024,
                headers: { 'User-Agent': UA_NAVEGADOR }, maxRedirects: 5
            });
            const buf = Buffer.from(r.data);
            const tipo = tipoImagen(buf);
            if (!tipo) throw new Error('el enlace no devuelve una imagen (png, jpg, gif o webp). Usa un enlace directo a la imagen, no a una página.');
            LOGO_PATH = `/tmp/logo_descargado.${tipo}`;
            fs.writeFileSync(LOGO_PATH, buf);
            console.log(`🖼️ [LOGO] Logo descargado desde LOGO_URL (${tipo}, ${buf.length} bytes).`);
        } catch (e) {
            console.log(`❌ [LOGO] No se pudo usar LOGO_URL: ${e.response ? 'HTTP ' + e.response.status : e.message}`);
        }
    }
    // 2) Si no hay enlace (o falló), se busca Canal_C.png en el servidor
    if (!LOGO_PATH) LOGO_PATH = buscarLogoLocal();
    if (LOGO_PATH) {
        console.log(`🖼️ [LOGO] Logo en uso: ${LOGO_PATH} (${fs.statSync(LOGO_PATH).size} bytes)`);
    } else {
        let lista = '';
        try { lista = fs.readdirSync(__dirname).slice(0, 40).join(', '); } catch (e) {}
        console.log(`❌ [LOGO] No hay logo: el canal sale sin logo. Carpeta de trabajo: ${process.cwd()} | Carpeta del código: ${__dirname}\n   Archivos en la carpeta del código: ${lista}\n   Solución: define LOGO_URL con el enlace a tu logo.`);
    }
}

// ---------------------------------------------------------------
// Monitor de CPU y RAM (en vivo, en el registro). Lee el uso REAL del contenedor (cgroup), no el de la máquina completa.
// ---------------------------------------------------------------
function leerNumero(ruta) {
    try { return fs.readFileSync(ruta, 'utf8').trim(); } catch (e) { return null; }
}

// Segundos de CPU consumidos por el contenedor desde que arrancó
function cpuUsadaSegundos() {
    const v2 = leerNumero('/sys/fs/cgroup/cpu.stat');
    if (v2) {
        const m = v2.match(/usage_usec\s+(\d+)/);
        if (m) return Number(m[1]) / 1e6;
    }
    const v1 = leerNumero('/sys/fs/cgroup/cpuacct/cpuacct.usage');
    if (v1 && !isNaN(Number(v1))) return Number(v1) / 1e9;
    return null;
}

// Núcleos que puede usar el contenedor (su límite), o los de la máquina si no hay límite
function nucleosDisponibles() {
    const v2 = leerNumero('/sys/fs/cgroup/cpu.max');
    if (v2) {
        const [cuota, periodo] = v2.split(/\s+/);
        if (cuota && cuota !== 'max' && Number(periodo) > 0) return Number(cuota) / Number(periodo);
    }
    const q = leerNumero('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'), pe = leerNumero('/sys/fs/cgroup/cpu/cpu.cfs_period_us');
    if (q && pe && Number(q) > 0 && Number(pe) > 0) return Number(q) / Number(pe);
    return os.cpus().length;
}

function memoriaContenedorMB() {
    const uso = leerNumero('/sys/fs/cgroup/memory.current') || leerNumero('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    let lim = leerNumero('/sys/fs/cgroup/memory.max') || leerNumero('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    const usoMB = uso && !isNaN(Number(uso)) ? Number(uso) / 1048576 : (os.totalmem() - os.freemem()) / 1048576;
    let limMB = lim && !isNaN(Number(lim)) ? Number(lim) / 1048576 : null;
    if (limMB && limMB > os.totalmem() / 1048576 * 1.5) limMB = null; // "sin límite" aparece como un número enorme
    return { usoMB, limMB };
}

const SEGUNDOS_LOG_CPU = Math.max(5, Number(process.env.CPU_LOG_SEGUNDOS) || 30);
let cpuAnterior = { t: Date.now(), seg: cpuUsadaSegundos() };
setInterval(() => {
    const ahora = Date.now();
    const seg = cpuUsadaSegundos();
    const nuc = nucleosDisponibles();
    let txtCpu = 'CPU: no disponible';
    if (seg !== null && cpuAnterior.seg !== null) {
        const nucleosUsados = (seg - cpuAnterior.seg) / ((ahora - cpuAnterior.t) / 1000);
        const pct = Math.round((nucleosUsados / nuc) * 100);
        txtCpu = `CPU: ${pct}% (${nucleosUsados.toFixed(2)} de ${Math.round(nuc * 100) / 100} núcleos)`;
    } else {
        txtCpu = `CPU (carga 1 min): ${os.loadavg()[0].toFixed(2)} de ${os.cpus().length} núcleos`;
    }
    cpuAnterior = { t: ahora, seg };
    const { usoMB, limMB } = memoriaContenedorMB();
    const txtRam = `RAM: ${Math.round(usoMB)} MB${limMB ? ' de ' + Math.round(limMB) + ' MB' : ''}`;
    const txtVel = salud.speed ? ` | velocidad de codificación: ${salud.speed}x` : '';
    console.log(`🖥️ [CPU] ${txtCpu} | ${txtRam}${txtVel}`);
}, SEGUNDOS_LOG_CPU * 1000);

// Para la playlist musical: si el origen es un master HLS, elegir la variante
// de 648p (o la más cercana inferior). Si no existe, usar la variante más pequeña
// disponible y el filtro de FFmpeg la ajustará a 648p.
async function resolverVarianteHls648(url) {
    if (!url || !/\.m3u8(?:[?#]|$)/i.test(url)) return { url, audioUrl: null };
    try {
        const r = await axios.get(url, {
            responseType: 'text',
            timeout: 12000,
            headers: { 'User-Agent': UA_NAVEGADOR }
        });
        const manifiesto = String(r.data || '');
        if (!manifiesto.includes('#EXTM3U')) return { url, audioUrl: null };

        const lineas = manifiesto.split(/\r?\n/);
        const audios = new Map();
        for (const lineaRaw of lineas) {
            const linea = lineaRaw.trim();
            if (!linea.startsWith('#EXT-X-MEDIA:') || !/TYPE=AUDIO/i.test(linea)) continue;
            const grupo = linea.match(/GROUP-ID="([^"]+)"/i);
            const uri = linea.match(/URI="([^"]+)"/i);
            if (grupo && uri) audios.set(grupo[1], new URL(uri[1], url).toString());
        }

        const variantes = [];
        for (let i = 0; i < lineas.length; i++) {
            const linea = lineas[i].trim();
            if (!linea.startsWith('#EXT-X-STREAM-INF:')) continue;
            const attrs = linea.slice(linea.indexOf(':') + 1);
            const res = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
            const bw = attrs.match(/(?:AVERAGE-BANDWIDTH|BANDWIDTH)=(\d+)/i);
            const audioGrupo = attrs.match(/AUDIO="([^"]+)"/i);
            let uri = '';
            for (let j = i + 1; j < lineas.length; j++) {
                const candidate = lineas[j].trim();
                if (candidate && !candidate.startsWith('#')) { uri = candidate; break; }
            }
            if (!uri) continue;
            const height = res ? Number(res[2]) : 0;
            variantes.push({
                url: new URL(uri, url).toString(),
                height,
                bandwidth: bw ? Number(bw[1]) : 0,
                audioUrl: audioGrupo ? (audios.get(audioGrupo[1]) || null) : null
            });
        }
        if (!variantes.length) return { url, audioUrl: null };
        const inferiores = variantes.filter(v => v.height > 0 && v.height <= 648);
        const elegidas = inferiores.length
            ? inferiores.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)
            : variantes.sort((a, b) => (a.height || Infinity) - (b.height || Infinity) || a.bandwidth - b.bandwidth);
        const elegida = elegidas[0];
        console.log(`🎚️ [MÚSICA] Variante HLS elegida: ${elegida.height || 'resolución no indicada'}p (objetivo 648p).`);
        if (elegida.audioUrl) console.log('🔊 [MÚSICA] Se detectó pista de audio HLS independiente; se conectará junto al video.');
        return { url: elegida.url, audioUrl: elegida.audioUrl };
    } catch (e) {
        console.log(`⚠️ [MÚSICA] No se pudo leer el master HLS; se usará la URL original: ${e.message}`);
        return { url, audioUrl: null };
    }
}

function corregirUrl(url) {
    if (!url) return FALLBACK_IMAGE;
    if (url.includes("dropbox.com")) {
        return url.replace(/www\.dropbox\.com/, "dl.dropboxusercontent.com")
                  .replace(/\?dl=0/, "").replace(/\?dl=1/, "");
    }
    // Una ruta relativa de playlist.txt también apunta al Dataset, nunca al disco local.
    if (!/^https?:\/\//i.test(url) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        const rutaDataset = url.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
        return `http://127.0.0.1:${port}/_hf/${rutaDataset}`;
    }
    // Videos de tu dataset (repositorio privado): ffmpeg los lee por el servidor, que usa el token
    const prefijoHF = `https://huggingface.co/datasets/${DATASET_REPO_ID}/`;
    if (url.startsWith(prefijoHF)) {
        const m = url.slice(prefijoHF.length).match(/^(?:resolve|blob|raw)\/[^/]+\/([^?#]+)/);
        if (m) return `http://127.0.0.1:${port}/_hf/${m[1]}`;
    }
    return url;
}

// ---------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------
const eventosAdvertidos = new Set();

function verificarEstadoEvento() {
    const ahoraVE = obtenerTiempoVenezuela().fechaVE;
    const aj = datasetConfig.ajustes || AJUSTES_DEFECTO;
    const horasAntes = Number(aj.horasAntes) > 0 ? Number(aj.horasAntes) : 12;
    const hhmm = (h) => String(h).split(':').slice(0, 2).join(':');
    const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    // Evento iniciado a mano desde el panel: se mantiene hasta que se finalice
    if (eventoForzado) return { tipo: 'en_curso', evento: eventoForzado.ev, forzado: true };

    let enCurso = null;
    let proximo = null;

    for (let ev of datasetConfig.evento) {
        if (!ev || !ev.fechaInicio || !ev.horaInicio || !ev.horaFin) continue;
        let inicioEv = new Date(`${ev.fechaInicio}T${hhmm(ev.horaInicio)}:00`);
        let finEv = new Date(`${ev.fechaFin || ev.fechaInicio}T${hhmm(ev.horaFin)}:00`);

        if (isNaN(inicioEv) || isNaN(finEv) || finEv <= inicioEv) {
            if (!eventosAdvertidos.has(ev.nombre)) {
                eventosAdvertidos.add(ev.nombre);
                console.log(`⚠️ [EVENTO] "${ev.nombre}" tiene fechas inválidas (el fin debe ser posterior al inicio). Se ignora.`);
            }
            continue;
        }

        // repetir = true -> el evento se repite todos los días con el mismo horario
        if (ev.repetir) {
            const duracion = finEv - inicioEv;
            const base = new Date(`${fmt(ahoraVE)}T${hhmm(ev.horaInicio)}:00`);
            const cand = [-1, 0, 1].map(d => {
                const i = new Date(base.getTime() + d * 86400000);
                return { i, f: new Date(i.getTime() + duracion) };
            }).find(c => ahoraVE <= c.f);
            if (cand) { inicioEv = cand.i; finEv = cand.f; }
        }

        const idInst = `${ev.nombre}|${fmt(inicioEv)}|${hhmm(ev.horaInicio)}`;
        if (eventosFinalizados.has(idInst)) continue; // finalizado a mano desde el panel
        const diffMs = inicioEv - ahoraVE;
        if (ahoraVE >= inicioEv && ahoraVE <= finEv) {
            enCurso = { tipo: 'en_curso', evento: ev, idInst };
            break;
        }
        if (diffMs > 0 && diffMs <= horasAntes * 3600000) {
            if (!proximo || diffMs < proximo.diffMs) {
                const horas = Math.floor(diffMs / (1000 * 60 * 60));
                const minutos = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
                const segundos = Math.floor((diffMs % (1000 * 60)) / 1000);
                const tiempoRestanteStr = `Faltan ${String(horas).padStart(2, '0')}:${String(minutos).padStart(2, '0')}:${String(segundos).padStart(2, '0')}`;
                proximo = { tipo: 'proximo', evento: ev, tiempoRestante: tiempoRestanteStr, diffMs };
            }
        }
    }
    if (enCurso || proximo) return enCurso || proximo;

    // Prueba de banner pedida desde el panel (cuenta regresiva simulada)
    if (pruebaBanner.hasta > Date.now()) {
        const rest = Math.max(0, pruebaBanner.segundos * 1000 - (Date.now() - pruebaBanner.inicio));
        const pad = (n) => String(n).padStart(2, '0');
        const nombre = (datasetConfig.evento[0] && datasetConfig.evento[0].nombre) || 'Evento Especial';
        return {
            tipo: 'proximo',
            evento: { nombre },
            tiempoRestante: `Faltan ${pad(Math.floor(rest / 3600000))}:${pad(Math.floor((rest % 3600000) / 60000))}:${pad(Math.floor((rest % 60000) / 1000))}`,
            prueba: true
        };
    }
    return null;
}

// Actualiza el estado de eventos para el panel de control
setInterval(() => {
    const est = verificarEstadoEvento();
    if (est && est.tipo === 'proximo') {
        escribirCuenta(`${est.evento.nombre}\n${est.tiempoRestante}`);
        estadoActualTransmision.eventoActivo = est.evento.nombre;
        estadoActualTransmision.tiempoRestanteEvento = est.tiempoRestante;
    } else {
        estadoActualTransmision.eventoActivo = (est && est.tipo === 'en_curso') ? est.evento.nombre : null;
        estadoActualTransmision.tiempoRestanteEvento = "";
    }
}, 1000);

// ---------------------------------------------------------------
// Helpers de publicidad, "a continuación" y cierre seguro
// ---------------------------------------------------------------

// Devuelve TODAS las URLs de publicidad.txt (no solo la primera)
function getTodaPublicidad() {
    const vistos = new Set();
    return (datasetConfig.publicidad || [])
        .filter(p => p && (p.video || p.url))
        .map(p => corregirUrl(p.video || p.url))
        .filter(url => url && !vistos.has(url) && vistos.add(url));
}

// Busca en next.txt el video "A continuación" del programa
// Formato: [{ "programa": "Nombre exacto del programa", "video": "https://..." }]
function getVideoInicioProg(nombrePrograma) {
    const lista = datasetConfig.inicioProg;
    if (!Array.isArray(lista)) return "";
    const buscado = (nombrePrograma || "").toLowerCase().trim();
    const item = lista.find(x => ((x.programa || x.nombre || "").toLowerCase().trim()) === buscado);
    return item ? corregirUrl(item.video || item.url) : "";
}

// Programas de hoy (según el día de Venezuela) con su estado, para el panel
function programacionDeHoy() {
    const { horaStr, horaCompletaStr } = obtenerTiempoVenezuela();
    const dia = diaSemanaVenezuela();
    const nombresDia = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const todos = datasetConfig.programacion || [];
    const lista = todos
        .map((p, i) => ({ i, nombre: p.nombre, inicio: p.inicio, fin: p.fin, dias: p.dias || [] }))
        .filter(p => p.dias.includes(dia))
        .sort((a, b) => convertirSegundos(a.inicio) - convertirSegundos(b.inicio));
    const ahoraSeg = convertirSegundos(horaCompletaStr);
    lista.forEach(p => {
        const ini = convertirSegundos(p.inicio);
        p.estado = estaEnHorario(p.inicio, p.fin, horaStr) ? 'ahora' : (ini > ahoraSeg ? 'proximo' : 'terminado');
        p.faltanMin = ini > ahoraSeg ? Math.ceil((ini - ahoraSeg) / 60) : null;
        delete p.dias;
    });
    return { dia: nombresDia[dia], total: todos.length, lista };
}

// Obtiene la lista de episodios vinculada al campo "archivo" de programacion.txt.
// Admite archivos nuevos sin tener que agregarlos manualmente al código.
function obtenerListaDePrograma(prog) {
    const ruta = normalizarArchivoListaPrograma(prog && prog.archivo);
    if (ruta && Array.isArray(listasProgramasPorArchivo[ruta])) return listasProgramasPorArchivo[ruta];
    const n = String(prog && prog.archivo || '').toLowerCase();
    if (n.includes('magazine')) return datasetConfig.magazine;
    if (n.includes('secretos') || n.includes('prosperidad')) return datasetConfig.secretosProsperidad;
    if (n.includes('cartas') || n.includes('taron')) return datasetConfig.cartasTaron;
    // No sustituir una lista desconocida o no cargada por Magazine Zuliano.
    return [];
}

// Decide si hay que saltar el resto de la secuencia (solo ENTRE videos, nunca a mitad de uno)
function bloqueVencido(item) {
    if (!item.corteSuave) return false;
    if (item.forzado) return false; // programa iniciado a mano desde el panel: corre completo
    const { horaCompletaStr } = obtenerTiempoVenezuela();
    if (!estaEnHorario(item.horaInicioBloque, item.horaFinBloque, horaCompletaStr)) return true;
    const ev = verificarEstadoEvento();
    return !!(ev && ev.tipo === 'en_curso');
}

let indiceGistActual = 0;
let musicasDesdeUltimaPublicidad = 0;
let playlistDatasetAgotadaInformada = false;

function obtenerElementoActualEnEmision() {
    const { horaStr, horaCompletaStr } = obtenerTiempoVenezuela();
    estadoActualTransmision.horaVenezuela = horaCompletaStr;
    const diaSemana = diaSemanaVenezuela();
    const fechaHoyStr = fechaVenezuelaStr();

    // 1. Verificación del Himno Nacional (con control de reproducción única por bloque diario)
    if (datasetConfig.himno && datasetConfig.himno.length > 0) {
        for (let hItem of datasetConfig.himno) {
            let idHimnoUnico = `${fechaHoyStr}-${hItem.inicio}`;
            const finVentana = hItem.fin || sumarSegundosHora(hItem.inicio, HIMNO_VENTANA_MIN * 60);
            if (estaEnHorario(hItem.inicio, finVentana, horaCompletaStr)) {
                if (ultimoHimnoReproducido !== idHimnoUnico) {
                    estadoActualTransmision.tituloActual = "Himno Nacional";
                    estadoActualTransmision.programaActual = "Transmisión Oficial";
                    estadoActualTransmision.aContinuacion = "Programación Regular";
                    return {
                        tipo: 'himno',
                        idUnico: idHimnoUnico,
                        // Sin corte por horario: el himno siempre se reproduce completo
                        secuencia: [{ url: corregirUrl(hItem.url), logo: true, logoDer: false, desc: "Himno Nacional" }]
                    };
                }
            }
        }
    }

    // 2. Verificación de transmisiones en vivo (vivo.txt)
    if (programaForzado === null && datasetConfig.vivo && datasetConfig.vivo.length > 0) {
        for (let vivoItem of datasetConfig.vivo) {
            if (vivoItem.dias.includes(diaSemana) && estaEnHorario(vivoItem.inicio, vivoItem.fin, horaCompletaStr)) {
                estadoActualTransmision.tituloActual = `Retransmisión: ${vivoItem.nombre}`;
                estadoActualTransmision.programaActual = vivoItem.nombre;
                estadoActualTransmision.aContinuacion = "Programación Regular";
                // Cada retransmisión en vivo lleva su propia apertura:
                // intro(s) + bloque publicitario completo + clasificación + señal retransmitida.
                const secuenciaVivo = [];
                const introVivo1 = datasetConfig.intros.length > 0 ? corregirUrl(datasetConfig.intros[0].video || datasetConfig.intros[0].url) : '';
                const introVivo2 = datasetConfig.intros.length > 1 ? corregirUrl(datasetConfig.intros[1].video || datasetConfig.intros[1].url) : introVivo1;
                const anunciosVivo = getTodaPublicidad();
                const clasificacionVivo = getVideoClasificacionPorHora(horaStr);
                if (introVivo1) secuenciaVivo.push({ url: introVivo1, logo: false, desc: `Intro: ${vivoItem.nombre}` });
                anunciosVivo.forEach((u, n) => secuenciaVivo.push({
                    url: u, logo: false, desc: `Espacio Publicitario - ${vivoItem.nombre} (${n + 1}/${anunciosVivo.length})`
                }));
                if (introVivo2) secuenciaVivo.push({ url: introVivo2, logo: false, desc: `Intro de salida: ${vivoItem.nombre}` });
                if (clasificacionVivo) secuenciaVivo.push({ url: clasificacionVivo, logo: false, desc: `Clasificación: ${vivoItem.nombre}` });
                secuenciaVivo.push({
                    url: corregirUrl(vivoItem.url),
                    logo: !vivoItem.sinLogo,
                    logoDer: vivoItem.logoPosicion === 'derecha',
                    permiteBanner: true,
                    desc: `Retransmisión en Vivo: ${vivoItem.nombre}`
                });
                return {
                    tipo: 'vivo',
                    horaFinBloque: vivoItem.fin,
                    corteEstricto: true,
                    secuencia: secuenciaVivo
                };
            }
        }
    }

    const estadoEv = verificarEstadoEvento();
    if (programaForzado === null && estadoEv && estadoEv.tipo === 'en_curso') {
        let ev = estadoEv.evento;
        estadoActualTransmision.tituloActual = ev.nombre;
        estadoActualTransmision.programaActual = "Evento en Vivo";
        estadoActualTransmision.aContinuacion = "Programación Regular";

        let secuenciaEvento = [];

        // Antes del evento se reproduce TODA la publicidad (una sola vez por evento)
        const idEvento = `${ev.fechaInicio}-${ev.horaInicio}-${ev.nombre}`;
        if (ultimoEventoPublicidad !== idEvento) {
            const anuncios = getTodaPublicidad();
            anuncios.forEach((u, n) => {
                secuenciaEvento.push({ url: u, logo: false, desc: `Publicidad antes del evento (${n + 1}/${anuncios.length})` });
            });
            ultimoEventoPublicidad = idEvento;
        }

        secuenciaEvento.push({ url: corregirUrl(ev.fuente), logo: true, logoDer: ev.logoPosicion === 'derecha', desc: `Evento: ${ev.nombre}` });

        return {
            tipo: 'evento',
            secuencia: secuenciaEvento
        };
    }

    // Si ya no hay programa en horario (o es otro distinto), se libera la marca de "programa completado"
    if (slotCompletado) {
        const aun = datasetConfig.programacion.some(p => Array.isArray(p.dias) && p.dias.includes(diaSemana) && estaEnHorario(p.inicio, p.fin, horaStr) && `${p.nombre}|${p.inicio}` === slotCompletado);
        if (!aun) slotCompletado = "";
    }

    for (let i = 0; i < datasetConfig.programacion.length; i++) {
        let prog = datasetConfig.programacion[i];
        const esForzado = (programaForzado !== null && i === programaForzado);
        if (programaForzado !== null ? esForzado : (Array.isArray(prog.dias) && prog.dias.includes(diaSemana) && estaEnHorario(prog.inicio, prog.fin, horaStr) && slotCompletado !== `${prog.nombre}|${prog.inicio}`)) {
            if (esForzado) { programaForzado = null; slotCompletado = ""; }
            let siguienteProg = datasetConfig.programacion[i + 1] ? datasetConfig.programacion[i + 1].nombre : "Transmisión Estelar / Gist";
            estadoActualTransmision.tituloActual = prog.nombre;
            estadoActualTransmision.programaActual = prog.nombre;
            estadoActualTransmision.aContinuacion = siguienteProg;

            let intro1 = datasetConfig.intros.length > 0 ? corregirUrl(datasetConfig.intros[0].video) : "";
            let intro2 = datasetConfig.intros.length > 1 ? corregirUrl(datasetConfig.intros[1].video) : intro1;
            let videoClasificacion = getVideoClasificacionPorHora(horaStr);
            const anuncios = getTodaPublicidad();

            let listaPrograma = obtenerListaDePrograma(prog);
            const idProgramaLog = `${prog.nombre}|${prog.archivo || '(sin archivo)'}|${Array.isArray(listaPrograma) ? listaPrograma.length : 0}`;
            if (ultimoProgramaInformado !== idProgramaLog) {
                ultimoProgramaInformado = idProgramaLog;
                console.log(`📺 [PROGRAMACIÓN] Seleccionado: "${prog.nombre}" | archivo: ${prog.archivo || 'NO DEFINIDO'} | episodios cargados: ${Array.isArray(listaPrograma) ? listaPrograma.length : 0}.`);
            }
            if (!Array.isArray(listaPrograma) || listaPrograma.length === 0) {
                console.log(`⚠️ [PROGRAMACIÓN] "${prog.nombre}" está en horario, pero su lista de videos está vacía. Revisa el campo archivo en programacion.txt y que ese archivo exista en el dataset.`);
            }

            let claveProg = `${prog.nombre}-${prog.inicio}`;
            if (indicesProgramas[claveProg] === undefined) {
                indicesProgramas[claveProg] = 0;
            }
            let indiceVideoActual = indicesProgramas[claveProg];

            // Agrega TODOS los anuncios a la secuencia
            const agregarPublicidad = (arr, etiqueta) => {
                anuncios.forEach((u, n) => {
                    arr.push({ url: u, logo: false, desc: `${etiqueta} (${n + 1}/${anuncios.length})` });
                });
            };

            let secuenciaBloque = [];

            // 1) "A continuación: [programa]" (next.txt) — solo al comenzar el programa
            const claveInicio = `${fechaHoyStr}-${claveProg}`;
            if (ultimoInicioProg !== claveInicio) {
                const videoInicioProg = getVideoInicioProg(prog.nombre);
                if (videoInicioProg) {
                    secuenciaBloque.push({ url: videoInicioProg, logo: false, desc: `A continuación: ${prog.nombre}` });
                } else {
                    console.log(`ℹ️ [A CONTINUACIÓN] "${prog.nombre}" no tiene video asignado en next.txt (formato: [{ "programa": "${prog.nombre}", "video": "https://..." }]).`);
                }
                ultimoInicioProg = claveInicio;
            }

            // 2) Intro 1 > toda la publicidad > Intro 2 > clasificación
            if (intro1) secuenciaBloque.push({ url: intro1, logo: false, desc: "Intro Canal (1)" });
            agregarPublicidad(secuenciaBloque, "Espacio Publicitario");
            if (intro2) secuenciaBloque.push({ url: intro2, logo: false, desc: "Intro Canal (2)" });
            if (videoClasificacion) secuenciaBloque.push({ url: videoClasificacion, logo: false, desc: "Clasificación Horaria" });

            if (listaPrograma && listaPrograma.length > 0) {
                if (indiceVideoActual >= listaPrograma.length) {
                    indiceVideoActual = 0;
                }
                const total = listaPrograma.length;
                const indice1 = indiceVideoActual;
                const indice2 = (indiceVideoActual + 1) % total;

                let videoObj1 = listaPrograma[indice1];
                secuenciaBloque.push({
                    url: corregirUrl(videoObj1.video || videoObj1.url),
                    logo: prog.logo !== false,
                    recodificar: prog.recodificar === true,
                    logoDer: false,
                    permiteBanner: true, // aquí sí se muestra la cuenta regresiva del evento
                    desc: `${prog.nombre} (Parte 1 - ${indice1 + 1}/${total})`,
                    alTerminar: () => { indicesProgramas[claveProg] = (indice1 + 1) % total; guardarEstadoPersistente(); }
                });

                const inicioGrupo = secuenciaBloque.length; // desde aquí: intro + publicidad + Parte 2 (se evalúa si cabe en el horario)
                if (intro1) secuenciaBloque.push({ url: intro1, logo: false, desc: "Intro Intermedia (1)" });
                agregarPublicidad(secuenciaBloque, "Espacio Publicitario Intermedio");
                if (intro2) secuenciaBloque.push({ url: intro2, logo: false, desc: "Intro Intermedia (2)" });

                let videoObj2 = listaPrograma[indice2];
                secuenciaBloque.push({
                    url: corregirUrl(videoObj2.video || videoObj2.url),
                    logo: prog.logo !== false,
                    recodificar: prog.recodificar === true,
                    logoDer: false,
                    permiteBanner: true,
                    desc: `${prog.nombre} (Parte 2 - ${indice2 + 1}/${total})`,
                    alTerminar: () => { indicesProgramas[claveProg] = (indice2 + 1) % total; guardarEstadoPersistente(); }
                });
                secuenciaBloque.slice(inicioGrupo).forEach(x => { x.grupo = 'parte2'; });
                secuenciaBloque[inicioGrupo].inicioGrupo = true;
            }

            return {
                tipo: 'programa_secuencia',
                forzado: esForzado,
                horaInicioBloque: prog.inicio,
                horaFinBloque: prog.fin,
                corteSuave: true, // NO corta videos a la fuerza: termina el video actual y cambia
                claveSlot: `${prog.nombre}|${prog.inicio}`,
                secuencia: secuenciaBloque
            };
        }
    }

    if (playlistDataset.length > 0 && indiceGistActual < playlistDataset.length) {
        const indiceActual = indiceGistActual;
        const itemPlaylist = playlistDataset[indiceActual];
        // La lista ya se ordena por número descendente (10 → 1) al leer playlist.txt.
        // Si algún registro no trae número, se asigna según su posición de emisión.
        const numeroDeclarado = Number(itemPlaylist.numero);
        const numeroImagen = Number.isFinite(numeroDeclarado) && itemPlaylist.numero !== null && itemPlaylist.numero !== ''
            ? Math.max(1, Math.min(10, numeroDeclarado))
            : Math.max(1, Math.min(10, 10 - (indiceActual % 10)));
        indiceGistActual++;
        musicasDesdeUltimaPublicidad++;

        estadoActualTransmision.tituloActual = itemPlaylist.title || `Playlist ${numeroImagen}`;
        estadoActualTransmision.programaActual = 'Playlist del Dataset';
        estadoActualTransmision.aContinuacion = musicasDesdeUltimaPublicidad >= 2 ? 'Pausa comercial' : 'Siguiente música';

        const secuenciaPlaylist = [{
            url: corregirUrl(itemPlaylist.url),
            logo: false,
            logoDer: false,
            numeroImagen,
            calidadAuto648: true,
            recodificar: true,
            permiteBanner: false,
            desc: `Playlist Dataset ${numeroImagen}: ${itemPlaylist.title || itemPlaylist.url}`
        }];

        // Después de cada pareja de músicas se reproduce el bloque publicitario completo.
        if (musicasDesdeUltimaPublicidad >= 2) {
            const anunciosPlaylist = getTodaPublicidad();
            anunciosPlaylist.forEach((urlAnuncio, n) => {
                secuenciaPlaylist.push({
                    url: urlAnuncio,
                    logo: false,
                    logoDer: false,
                    permiteBanner: false,
                    desc: `Pausa Comercial (${n + 1}/${anunciosPlaylist.length})`
                });
            });
            if (anunciosPlaylist.length > 0) {
                console.log(`📢 [PLAYLIST] Pausa comercial después de 2 músicas: ${anunciosPlaylist.length} anuncio(s).`);
            } else {
                console.log('⚠️ [PLAYLIST] Tocaban anuncios después de 2 músicas, pero publicidad.txt no contiene videos.');
            }
            musicasDesdeUltimaPublicidad = 0;
        }

        return {
            tipo: 'dataset_playlist',
            claveSlot: slotCompletado || null,
            // Solo la música usa la variante de origen de hasta 648p y conserva su número.
            // La salida general del canal y los demás programas no se modifican.
            secuencia: secuenciaPlaylist
        };
    }

    if (playlistDataset.length > 0 && indiceGistActual >= playlistDataset.length) {
        if (!playlistDatasetAgotadaInformada) {
            console.log(`🏁 [PLAYLIST] Lista terminada: se emitieron ${playlistDataset.length} videos únicos del 10 al 1. No se repetirá automáticamente.`);
            playlistDatasetAgotadaInformada = true;
        }
    }
    estadoActualTransmision.tituloActual = "Señal de Ajuste";
    estadoActualTransmision.programaActual = "Mantenimiento";
    estadoActualTransmision.aContinuacion = "Ninguna";
    return {
        tipo: 'fallback',
        secuencia: [{ url: FALLBACK_IMAGE, logo: true, logoDer: false, desc: "Imagen de Salvación" }]
    };
}

function getVideoClasificacionPorHora(horaStr) {
    const clasifs = datasetConfig.clasificacion;
    if (!clasifs || clasifs.length === 0) return "";
    for (let c of clasifs) {
        if (estaEnHorario(c.inicio, c.fin, horaStr)) return corregirUrl(c.video);
    }
    return corregirUrl(clasifs[0].video);
}

// Convierte un valor del panel a número, con valor por defecto
function numAjuste(v, defecto) {
    if (v === '' || v === null || v === undefined || isNaN(Number(v))) return defecto;
    return Number(v);
}

function ajusteHorarioActivo() {
    return (datasetConfig.ajustes || AJUSTES_DEFECTO).ajusteHorario !== false;
}

// Programa que debería estar al aire ahora según programacion.txt (sin efectos secundarios)
function programaProgramadoAhora() {
    const { horaStr } = obtenerTiempoVenezuela();
    const diaSemana = diaSemanaVenezuela();
    for (const prog of datasetConfig.programacion) {
        if (Array.isArray(prog.dias) && prog.dias.includes(diaSemana) && estaEnHorario(prog.inicio, prog.fin, horaStr)) {
            return { prog, clave: `${prog.nombre}|${prog.inicio}` };
        }
    }
    return null;
}

// Duración de un video en segundos (con ffprobe). Devuelve null si no se puede medir (ej. en vivo).
const cacheDuraciones = new Map();
function obtenerDuracion(url) {
    const u = corregirUrl(url);
    if (cacheDuraciones.has(u)) return Promise.resolve(cacheDuraciones.get(u));
    return new Promise((resolve) => {
        let out = '';
        let p;
        try {
            p = spawn('nice', ['-n', '19', 'ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', '-timeout', '15000000', u]);
        } catch (e) { return resolve(null); }
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, 20000);
        p.stdout.on('data', d => { out += d; });
        p.on('error', () => { clearTimeout(t); resolve(null); });
        p.on('close', () => {
            clearTimeout(t);
            const d = parseFloat(out);
            if (isFinite(d) && d > 0) { cacheDuraciones.set(u, d); resolve(d); } else resolve(null);
        });
    });
}

// ¿Cabe este grupo de videos (intro + publicidad + Parte 2) antes de que termine el horario del programa?
async function grupoCabeEnHorario(grupo, bloque) {
    if (!ajusteHorarioActivo()) return true;
    const tolerancia = numAjuste((datasetConfig.ajustes || AJUSTES_DEFECTO).toleranciaMinutos, 3) * 60;
    const duraciones = await Promise.all(grupo.map(v => obtenerDuracion(v.url)));
    if (duraciones.some(d => !d)) return true; // si algún video no se puede medir, no se bloquea
    const total = duraciones.reduce((a, b) => a + b, 0);
    const { horaCompletaStr } = obtenerTiempoVenezuela();
    let restante = convertirSegundos(bloque.horaFinBloque) - convertirSegundos(horaCompletaStr);
    if (restante < 0) restante += 86400; // el programa cruza la medianoche
    return total <= restante + tolerancia;
}

function matarProcesoActual() {
    if (!procesoActual) return false;
    try { procesoActual.kill('SIGKILL'); } catch (e) {}
    return true;
}

// Interrumpe el bloque actual y obliga a recalcular qué va al aire
function forzarRecalculo() {
    interrumpirBloque = true;
    matarProcesoActual();
}

async function motorCanalC() {
    await prepararLogo();
    if (RTMP_URL) iniciarRTMP();
    else console.log('⚠️ [RTMP] Falta la variable de entorno RTMP_URL: el canal no tiene ninguna salida. Defínela y reinicia.');
    await sincronizarDataset();
    while (true) {
        interrumpirBloque = false;

        let itemActual;
        if (colaManual.length > 0) {
            // Video insertado a mano desde el panel
            const m = colaManual.shift();
            estadoActualTransmision.tituloActual = m.desc;
            estadoActualTransmision.programaActual = "Inserto manual";
            estadoActualTransmision.aContinuacion = "Programación Regular";
            itemActual = { tipo: 'manual', secuencia: [m] };
        } else {
            itemActual = obtenerElementoActualEnEmision();
        }

        // Si es himno, registramos que ya se reprodujo para este bloque exacto
        if (itemActual.tipo === 'himno' && itemActual.idUnico) {
            ultimoHimnoReproducido = itemActual.idUnico;
        }

        let listaElementos = itemActual.secuencia || [];
        let horaFinBloqueStr = itemActual.horaFinBloque || null;

        for (let i = 0; i < listaElementos.length; i++) {
            let video = listaElementos[i];

            // El panel pidió cambiar de bloque (evento manual, inserto, etc.)
            if (interrumpirBloque) {
                interrumpirBloque = false;
                console.log(`⏭️ [CONTROL] Bloque interrumpido desde el panel.`);
                break;
            }
            if (!video.url) continue;

            // Si el horario del programa terminó (o llega un evento) se omite el resto de la secuencia.
            // Solo se evalúa ENTRE videos: el video actual siempre termina.
            if (i > 0 && bloqueVencido(itemActual)) {
                console.log(`⏭️ [HORARIO] El bloque terminó. Se omite el resto de la secuencia.`);
                break;
            }

            if (itemActual.tipo === 'programa_secuencia') {
                // Mientras suena la Parte 1 se miden los videos de la Parte 2 (así no hay pausa después)
                // (de a una y solo cuando ya suena la Parte 1, para no competir con la codificación)
                if (video.alTerminar && !video.grupo && !video.sondeado) {
                    video.sondeado = true;
                    (async () => { for (const x of listaElementos.filter(y => y.grupo)) { await obtenerDuracion(x.url); } })();
                }
                // Si intro + publicidad + Parte 2 no caben antes de que termine el horario, no se empiezan:
                // el siguiente programa arranca a su hora y no se corta nada a la mitad.
                if (video.inicioGrupo && !itemActual.forzado) {
                    const grupo = listaElementos.filter(x => x.grupo === video.grupo);
                    if (!(await grupoCabeEnHorario(grupo, itemActual))) {
                        console.log(`⏱️ [HORARIO] La Parte 2 no cabe antes de las ${itemActual.horaFinBloque}. Se omite para que el siguiente programa empiece a su hora.`);
                        slotCompletado = itemActual.claveSlot;
                        break;
                    }
                }
            }

            // Videos que fueron demasiado lentos para emitirse en tiempo real: se saltan durante 1 hora
            if (!video.alTerminar && (itemActual.tipo === 'programa_secuencia' || itemActual.tipo === 'gist')) {
                const tLento = lentos.get(corregirUrl(video.url));
                if (tLento && Date.now() - tLento < 3600000) {
                    console.log(`⏭️ [SEÑAL] Se omite "${video.desc}" (iba demasiado lento; revísalo en el panel).`);
                    continue;
                }
            }

            itemEnAire = video;
            bloqueEnAire = { tipo: itemActual.tipo || '', cola: listaElementos.map(v => v.desc), indice: i };

            // Avisos de continuidad: el reloj empieza en el primer video del programa,
            // se conserva al cambiar de episodio/video y se reinicia al entrar otro programa.
            // Posición horizontal del logo (LOGO_X fijo)
            let xPos = video.logoDer ? `main_w-overlay_w-${LOGO_X}` : String(LOGO_X);
            let urlFinal = corregirUrl(video.url);
            let audioHlsUrl = null;
            if (video.calidadAuto648) {
                const varianteHls = await resolverVarianteHls648(urlFinal);
                urlFinal = varianteHls.url || urlFinal;
                audioHlsUrl = varianteHls.audioUrl || null;
            }

            // Modo de codificación (Ajustes → modoCodificacion): calidad = más CPU, ligero = menos CPU
            const modoC = (datasetConfig.ajustes || AJUSTES_DEFECTO).modoCodificacion || 'equilibrado';
            const scaleFlags = modoC === 'calidad' ? 'lanczos' : (modoC === 'ligero' ? 'fast_bilinear' : 'bilinear');
            // La composición se realiza directamente a 648p para reducir consumo de CPU.
            const sel = PERFIL;
            const kbpsV = BITRATE_VIDEO || sel.kbps;
            const bitrateV = `${kbpsV}k`;
            const maxrateV = `${Math.round(kbpsV * 1.5)}k`; // permite ráfagas: sale más rápido cuando hace falta
            const bufsizeV = `${Math.round(kbpsV * 3)}k`; // búfer más grande: evita que el reproductor se quede cargando
            const presetX264 = sel.preset;
            console.log(`\n📺 AIRE: ${video.desc}`);
            console.log(`⚙️ [CALIDAD] ${sel.nombre} fija | ${sel.w}x${sel.h} | video ${kbpsV}k + audio ${BITRATE_AUDIO}k | ${FPS_SALIDA} fps | cuadro clave cada ${SEGUNDOS_CUADRO_CLAVE}s | x264 ${presetX264} | hilos ${HILOS}`);
            console.log(`🖼️ [LOGO] ${video.logo ? (LOGO_PATH ? 'activo en este video' : 'este video lleva logo pero FALTA Canal_C.png en el servidor') : 'este video va sin logo (así está en la programación)'}`);

            // Por defecto los videos sin logo (intro, publicidad, clasificación y
            // 'a continuación') pasan en COPY: no se decodifican ni recodifican.
            // Si el video lleva logo, FFmpeg debe codificarlo para poder superponerlo.
            // Un programa puede forzar recodificación con recodificar: true en programacion.txt.
            const recodificar = Boolean(video.logo || video.recodificar === true || video.numeroImagen);
            console.log(`🎞️ [CODIFICACIÓN] ${recodificar ? 'Recodificando' : 'COPY (sin recodificar)'} | ${video.desc}`);

            let ffmpegArgs = [
                '-reconnect', '1',
                '-reconnect_streamed', '1',
                '-reconnect_delay_max', '5',
                '-timeout', '20000000',
                '-fflags', '+genpts+ignidx+discardcorrupt',
                '-err_detect', 'ignore_err',
                '-user_agent', UA_NAVEGADOR,
                '-probesize', '2M',
                '-analyzeduration', '2000000',
                ...(HILOS ? ['-threads', HILOS] : []),
                '-thread_queue_size', '512',
                '-re',
                '-i', urlFinal
            ];

            if (!recodificar) {
                // Copia directa de audio/video. No se altera resolución, FPS ni códec.
                // Esto reduce mucho el uso de CPU, pero el origen debe ser compatible con MPEG-TS.
                ffmpegArgs.push(
                    '-map', '0:v:0', '-map', '0:a?',
                    '-c', 'copy',
                    '-mpegts_flags', '+resend_headers',
                    '-muxdelay', '0', '-flush_packets', '1',
                    '-f', 'mpegts', `udp://127.0.0.1:${RTMP_PUENTE_PUERTO}?pkt_size=1316`
                );
            } else {
                // Solo los videos con logo o marcados explícitamente se recodifican.
                ffmpegArgs.push(
                    ...(LOGO_PATH
                        ? ['-i', LOGO_PATH]
                        : ['-f', 'lavfi', '-i', 'color=c=black@0.0:s=16x16:d=1,format=rgba'])
                );
                if (video.numeroImagen) {
                    const imagenDataset = `http://127.0.0.1:${port}/_hf/numeros/${video.numeroImagen}.png`;
                    ffmpegArgs.push('-loop', '1', '-framerate', String(FPS_SALIDA), '-i', imagenDataset);
                }
                // Algunos masters HLS separan video y audio en pistas distintas.
                // La imagen del número ocupa el índice 2; la pista de audio externa, el 3.
                if (audioHlsUrl) {
                    ffmpegArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
                        '-thread_queue_size', '512', '-re', '-i', audioHlsUrl);
                }
                const logoAncho = Math.max(30, Math.round(LOGO_TAMANO * sel.w / 1920));
                const logoX720 = Math.round(LOGO_X * sel.w / 1920);
                const logoY720 = Math.round(LOGO_Y * sel.h / 1080);

                // Construir el grafo por etapas evita filtros vacíos ("No such filter: ''").
                // Cada segmento se agrega completo y se une con un solo punto y coma.
                const filtrosVideo = [];
                if (video.logo) {
                    filtrosVideo.push(`[0:v]fps=${FPS_SALIDA},scale=${sel.w}:${sel.h}:flags=${scaleFlags},setsar=1[bg]`);
                    filtrosVideo.push(`[1:v]scale=${logoAncho}:-1:force_original_aspect_ratio=decrease[logo]`);
                    filtrosVideo.push(`[bg][logo]overlay=${video.logoDer ? `main_w-overlay_w-${logoX720}` : logoX720}:${logoY720}[v1]`);
                } else {
                    filtrosVideo.push(`[0:v]fps=${FPS_SALIDA},scale=${sel.w}:${sel.h}:flags=${scaleFlags},setsar=1[v1]`);
                }

                if (video.numeroImagen) {
                    filtrosVideo.push('[2:v]scale=130:130:force_original_aspect_ratio=decrease,pad=130:130:(ow-iw)/2:(oh-ih)/2:color=black@0,format=rgba[numero]');
                    filtrosVideo.push('[v1][numero]overlay=main_w-overlay_w-36:main_h-overlay_h-36:shortest=1[v2]');
                    filtrosVideo.push('[v2]format=yuv420p[v]');
                } else {
                    filtrosVideo.push('[v1]format=yuv420p[v]');
                }
                const filterComplex = filtrosVideo.filter(f => typeof f === 'string' && f.trim().length > 0).join(';');
                if (!filterComplex || filterComplex.includes(';;') || filterComplex.startsWith(';') || filterComplex.endsWith(';')) {
                    throw new Error(`Grafo de filtros de video inválido: ${filterComplex}`);
                }

                // El audio puede venir integrado en el video o en una URL HLS independiente.
                // Índices: 0=video, 1=logo/entrada auxiliar, 2=número (si existe), 3=audio externo (si hay número).
                const indiceAudioExterno = 2 + (video.numeroImagen ? 1 : 0);
                ffmpegArgs.push('-filter_complex', filterComplex, '-map', '[v]');
                ffmpegArgs.push('-map', audioHlsUrl ? `${indiceAudioExterno}:a:0?` : '0:a:0?');
                ffmpegArgs.push(
                    '-c:v', 'libx264', '-preset', presetX264, '-tune', 'zerolatency',
                    ...(HILOS ? ['-threads', HILOS] : []),
                    '-b:v', bitrateV, '-maxrate', maxrateV, '-bufsize', bufsizeV,
                    '-g', String(Math.round(FPS_SALIDA * SEGUNDOS_CUADRO_CLAVE)), '-keyint_min', String(Math.round(FPS_SALIDA * SEGUNDOS_CUADRO_CLAVE)), '-sc_threshold', '0',
                    '-c:a', 'aac', '-b:a', `${BITRATE_AUDIO}k`, '-ac', '2', '-ar', '44100',
                    '-max_muxing_queue_size', '1024',
                    '-muxdelay', '0', '-flush_packets', '1',
                    '-f', 'mpegts', `udp://127.0.0.1:${RTMP_PUENTE_PUERTO}?pkt_size=1316`
                );
            }

            await new Promise((resolve) => {
                const ffmpegProc = spawn('ffmpeg', ffmpegArgs);
                procesoActual = ffmpegProc;
                let ultimoFrame = Date.now();
                const inicioProcTs = Date.now();
                let lentoDesde = 0, omitidoPorLento = false;
                const puedeOmitirPorLento = !video.alTerminar && (itemActual.tipo === 'programa_secuencia' || itemActual.tipo === 'gist');
                let duracionActual = 0, tiempoActual = 0, cortePorHorario = false;

                const verificadorHoraFin = setInterval(() => {
                    if (itemActual.tipo === 'evento') {
                        // El evento termina cuando su horario acaba o cuando se finaliza desde el panel
                        const e = verificarEstadoEvento();
                        if (!(e && e.tipo === 'en_curso')) {
                            console.log(`⏰ [EVENTO] El evento terminó. Cortando transmisión.`);
                            ffmpegProc.kill('SIGKILL');
                        }
                    } else if (horaFinBloqueStr && itemActual.corteEstricto) {
                        // Corte a la fuerza SOLO para himno y vivo (horario estricto).
                        // Los programas NO se cortan a mitad de video.
                        const { horaStr, horaCompletaStr } = obtenerTiempoVenezuela();
                        if (horaCompletaStr >= horaFinBloqueStr || horaStr >= horaFinBloqueStr) {
                            console.log(`⏰ [LOG HORARIO] Límite alcanzado (${horaFinBloqueStr}). Cortando transmisión actual.`);
                            ffmpegProc.kill('SIGKILL');
                        }
                    } else if ((itemActual.tipo === 'programa_secuencia' || itemActual.tipo === 'gist') && ajusteHorarioActivo() && !itemActual.forzado) {
                        // Si ya le toca a otro programa y a este video le falta más que la tolerancia, se corta
                        const ahoraProg = programaProgramadoAhora();
                        if (ahoraProg && ahoraProg.clave !== itemActual.claveSlot) {
                            const tol = numAjuste((datasetConfig.ajustes || AJUSTES_DEFECTO).toleranciaMinutos, 3) * 60;
                            const restante = duracionActual > 0 ? (duracionActual - tiempoActual) : Infinity;
                            if (restante > tol) {
                                console.log(`⏰ [HORARIO] Ya toca "${ahoraProg.prog.nombre}" y a este video le falta ${isFinite(restante) ? Math.round(restante / 60) + ' min' : 'un tiempo desconocido'}. Se corta para empezar a la hora.`);
                                cortePorHorario = true;
                                ffmpegProc.kill('SIGKILL');
                            }
                        }
                    }
                }, 5000);

                const ultimasLineasFfmpeg = []; // últimas líneas de ffmpeg (sin progreso), para mostrar si falla
                ffmpegProc.stderr.on('data', (data) => {
                    const msg = data.toString().trim();
                    if (!msg.includes("frame=")) {
                        for (const ln of msg.split('\n')) {
                            if (ln.trim()) { ultimasLineasFfmpeg.push(ln.trim().slice(0, 220)); if (ultimasLineasFfmpeg.length > 8) ultimasLineasFfmpeg.shift(); }
                        }
                    }
                    if (msg.includes("frame=")) {
                        ultimoFrame = Date.now();
                        // Salud de la señal: velocidad de codificación (menos de 1x = el servidor no da abasto)
                        const sp = msg.match(/speed=\s*([\d.]+)x/g);
                        const fp = msg.match(/fps=\s*([\d.]+)/g);
                        if (sp) {
                            const v = parseFloat(sp[sp.length - 1].replace(/[^\d.]/g, ''));
                            if (!isNaN(v)) {
                                salud.speed = v; salud.t = Date.now();
                                if (v < 0.9 && Date.now() - inicioProcTs > 15000 && Date.now() - salud.ultimoAviso > 30000) {
                                    salud.ultimoAviso = Date.now();
                                    const carga = os.loadavg()[0].toFixed(1), nuc = os.cpus().length;
                                    console.log(`⚠️ [SEÑAL] "${video.desc}" va a ${v}x (menos de 1x = se congela). Carga del servidor: ${carga} de ${nuc} núcleos. ` +
                                        (os.loadavg()[0] < nuc * 0.7 ? 'El servidor no está saturado: el problema es ese video o su hosting (revísalo en el panel).' : 'El servidor está saturado: baja BITRATE_VIDEO (ej. 800) o FPS_SALIDA (ej. 20).'));
                                }
                                // Lentitud sostenida en un video que no es episodio: se corta y se salta por 1 hora
                                if (v < 0.5 && Date.now() - inicioProcTs > 10000) {
                                    if (!lentoDesde) lentoDesde = Date.now();
                                    else if (Date.now() - lentoDesde > 15000 && puedeOmitirPorLento && !omitidoPorLento) {
                                        omitidoPorLento = true;
                                        lentos.set(urlFinal, Date.now());
                                        console.log(`⛔ [SEÑAL] "${video.desc}" va a ${v}x desde hace más de 15 s: se omite y no se usará por 1 hora. Revisa ese video (resolución, fps, códec o hosting lento).`);
                                        try { ffmpegProc.kill('SIGKILL'); } catch (e) {}
                                    }
                                } else if (v >= 0.5) { lentoDesde = 0; }
                            }
                        }
                        if (fp) salud.fps = parseFloat(fp[fp.length - 1].replace(/[^\d.]/g, ''));
                    }
                    // Duración total y avance del video (para el ajuste de horario)
                    if (!duracionActual) {
                        const d = msg.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
                        if (d) duracionActual = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
                    }
                    const tm = msg.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g);
                    if (tm) {
                        const u = tm[tm.length - 1].match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
                        tiempoActual = Number(u[1]) * 3600 + Number(u[2]) * 60 + Number(u[3]);
                    }
                });

                const watchdogCongelamiento = setInterval(() => {
                    if (Date.now() - ultimoFrame > 15000) {
                        console.log(`⚠️ [WATCHDOG] El video "${video.desc}" se congeló. Forzando reinicio del proceso.`);
                        ffmpegProc.kill('SIGKILL');
                    }
                }, 5000);

                ffmpegProc.on('close', (code) => {
                    console.log(`ℹ️ [CIERRE] Finalizó el archivo: ${video.desc} (Código: ${code})`);
                    if (code !== 0 && code !== null) {
                        console.log(`❌ [FFMPEG] Error al emitir "${video.desc}". Últimas líneas de ffmpeg:\n   ` + ultimasLineasFfmpeg.join('\n   '));
                    }
                    clearInterval(verificadorHoraFin);
                    clearInterval(watchdogCongelamiento);
                    if (procesoActual === ffmpegProc) procesoActual = null;
                    // Si se reinicia el video a mano, no cuenta como terminado (no avanza el episodio)
                    // Si se reinició a mano o se cortó por horario, el episodio no cuenta como emitido
                    if (!reinicioSolicitado && !cortePorHorario && typeof video.alTerminar === 'function') video.alTerminar();
                    resolve();
                });
            });

            // Si Hugging Face cambió la parrilla mientras se emitía un video,
            // recalcula el bloque al terminar este archivo; no espera a consumir toda la secuencia antigua.
            if (!reinicioSolicitado && itemActual.tipo === 'programa_secuencia' && !itemActual.forzado) {
                const programadoAhora = programaProgramadoAhora();
                if (programadoAhora && programadoAhora.clave !== itemActual.claveSlot) {
                    console.log(`🔁 [PROGRAMACIÓN] Cambio detectado al terminar el video. Sale "${itemActual.claveSlot}" y entra "${programadoAhora.prog.nombre}".`);
                    break;
                }
            }

            if (reinicioSolicitado) {
                reinicioSolicitado = false;
                i--; // repite el mismo video desde el inicio
            }
        }
        await new Promise(r => setTimeout(r, 500));
    }
}

// Proxy interno: permite que ffmpeg lea videos de tu dataset privado usando el token.
// Solo acepta conexiones locales (del propio servidor), nadie de afuera puede usarlo.
app.use('/_hf', async (req, res) => {
    const ip = (req.socket && req.socket.remoteAddress) || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) return res.status(403).end();
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
    let ruta = '';
    try { ruta = decodeURIComponent((req.path || '').replace(/^\/+/, '')); } catch (e) { return res.status(400).end(); }
    if (!ruta || ruta.split('/').includes('..')) return res.status(400).end();
    const url = `https://huggingface.co/datasets/${DATASET_REPO_ID}/resolve/${DATASET_BRANCH}/${ruta.split('/').map(encodeURIComponent).join('/')}`;
    try {
        const headers = {};
        if (HF_TOKEN) headers.Authorization = `Bearer ${HF_TOKEN}`;
        if (req.headers.range) headers.Range = req.headers.range;
        const r = await axios.get(url, { headers, responseType: 'stream', validateStatus: () => true, maxRedirects: 5 });
        res.status(r.status);
        ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'].forEach(h => {
            if (r.headers[h]) res.set(h, r.headers[h]);
        });
        if (req.method === 'HEAD') { r.data.destroy(); return res.end(); }
        res.on('close', () => { try { r.data.destroy(); } catch (e) {} });
        r.data.pipe(res);
    } catch (e) {
        if (!res.headersSent) res.status(502).end();
    }
});

// Acepta un enlace completo (http...) o una ruta dentro de tu dataset (ej. videos/capitulo1.mp4)
function normalizarEnlace(u) {
    if (typeof u !== 'string') return '';
    u = u.trim();
    if (!u) return '';
    if (/^https?:\/\//i.test(u)) return u;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return ''; // otro protocolo (ftp, etc.)
    return `https://huggingface.co/datasets/${DATASET_REPO_ID}/resolve/${DATASET_BRANCH}/${u.replace(/^\/+/, '').replace(/ /g, '%20')}`;
}

// Guarda en Hugging Face (si hay token) y deja copia local temporal
async function persistirClave(clave) {
    const info = CLAVES_PANEL[clave];
    const datos = datasetConfig[clave];
    const hfOk = await guardarEnHuggingFace(info.archivo, datos);
    guardarOverride(clave, datos, hfOk);
    return hfOk;
}

const probarEnlaceVelocidad = async (enlace) => {
    const destino = corregirUrl(enlace);
    const inicio = Date.now();
    try {
        const r = await axios.get(destino, {
            headers: { Range: 'bytes=0-1048575', 'User-Agent': UA_NAVEGADOR },
            responseType: 'stream', validateStatus: () => true, timeout: 15000, maxRedirects: 5
        });
        const tipo = r.headers['content-type'] || '';
        const cr = r.headers['content-range'] || '';
        const total = cr.includes('/') ? Number(cr.split('/')[1]) : Number(r.headers['content-length'] || 0);
        const bueno = r.status === 200 || r.status === 206;
        let bytes = 0;
        if (bueno) {
            await new Promise((resolve) => {
                const corte = setTimeout(() => { try { r.data.destroy(); } catch (e) {} resolve(); }, 8000);
                const fin = () => { clearTimeout(corte); resolve(); };
                r.data.on('data', (c) => { bytes += c.length; if (bytes >= 1048576) { try { r.data.destroy(); } catch (e) {} fin(); } });
                r.data.on('end', fin); r.data.on('error', fin); r.data.on('close', fin);
            });
        } else {
            try { r.data.destroy(); } catch (e) {}
        }
        const seg = Math.max(0.05, (Date.now() - inicio) / 1000);
        const mbps = bytes >= 524288 ? Math.round((bytes * 8 / seg / 1e6) * 10) / 10 : null; // solo si hay muestra suficiente
        return { ok: bueno, status: r.status, tipo, tamanoMB: total ? Math.round(total / 1048576) : null, mbps, deTuDataset: destino !== enlace && destino.indexOf('/_hf/') > -1 };
    } catch (e) {
        return { ok: false, status: 0, error: e.message };
    }
};

// ---- Revisión de formato de videos (para encontrar el que se pone lento) ----
function ffprobeInfo(u) {
    return new Promise((resolve) => {
        const http = /^https?:/i.test(u);
        const args = ['-n', '19', 'ffprobe', '-v', 'error', ...(http ? ['-user_agent', UA_NAVEGADOR, '-timeout', '15000000'] : []),
            '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,avg_frame_rate,bit_rate,pix_fmt:format=duration,size,bit_rate',
            '-of', 'json', u];
        let out = '', p;
        try { p = spawn('nice', args); } catch (e) { return resolve(null); }
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, 25000);
        p.stdout.on('data', d => { out += d; });
        p.on('error', () => { clearTimeout(t); resolve(null); });
        p.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(out)); } catch (e) { resolve(null); } });
    });
}

// ¿El índice (moov) del MP4 está al principio? (true = “fast start”, false = al final, null = no se pudo saber)
async function detectarFaststart(destino) {
    try {
        const r = await axios.get(destino, { headers: { Range: 'bytes=0-4095', 'User-Agent': UA_NAVEGADOR }, responseType: 'arraybuffer', timeout: 15000, validateStatus: () => true });
        const buf = Buffer.from(r.data);
        if (buf.length < 16 || buf.toString('latin1', 4, 8) !== 'ftyp') return null;
        let off = 0;
        while (off + 8 <= buf.length) {
            let size = buf.readUInt32BE(off);
            const tipo = buf.toString('latin1', off + 4, off + 8);
            if (tipo === 'moov') return true;
            if (tipo === 'mdat') return false;
            if (size === 1 && off + 16 <= buf.length) size = Number(buf.readBigUInt64BE(off + 8));
            if (size < 8) break;
            off += size;
        }
    } catch (e) {}
    return null;
}

async function analizarVideo(enlace) {
    const destino = corregirUrl(enlace);
    const info = await ffprobeInfo(destino);
    if (!info || !info.streams || !info.streams[0]) return { ok: false, resumen: 'No se pudo leer el video (enlace caído o formato raro)', avisos: [] };
    const v = info.streams[0], f = info.format || {};
    const [a, b] = String(v.avg_frame_rate || '0/1').split('/').map(Number);
    const fps = b ? Math.round((a / b) * 10) / 10 : 0;
    const mbps = Math.round((Number(v.bit_rate || f.bit_rate || 0) / 1e6) * 10) / 10;
    const dur = Number(f.duration || 0);
    const avisos = [];
    if ((v.width || 0) * (v.height || 0) > 1920 * 1088) avisos.push('Resolución mayor a 1080p: pesa demasiado para codificar. Exporta a 1920x1080.');
    if (fps > 30.5) avisos.push(`${fps} fps: exporta a 24 o 30 fps.`);
    if (v.codec_name && v.codec_name !== 'h264') avisos.push(`Códec ${v.codec_name}: se decodifica mucho más lento que H.264. Exporta en H.264.`);
    if (mbps > 12) avisos.push(`Bitrate muy alto (${mbps} Mbps): bájalo a 4–8 Mbps.`);
    const fast = await detectarFaststart(destino);
    if (fast === false) avisos.push('El índice del MP4 está al final (sin “fast start”): tarda en arrancar y se traba por red. Exporta con “Optimizar para web / Fast Start”.');
    return { ok: true, resumen: `${v.codec_name} ${v.width}x${v.height} · ${fps} fps${mbps ? ' · ' + mbps + ' Mbps' : ''}${dur ? ' · ' + Math.round(dur) + ' s' : ''}`, avisos };
}

const DESTINOS_VIDEO = {
    magazine: 'episodio', secretosProsperidad: 'episodio', cartasTaron: 'episodio',
    publicidad: 'simple', clasificacion: 'clasif', inicioProg: 'inicio'
};

app.listen(port, () => {
    console.log(`🚀 Servidor de Canal C corriendo en el puerto ${port}`);
    motorCanalC();
}); 
