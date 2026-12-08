/* =========================================================================
   STOCKFERRE — Consulta rápida de productos (100% frontend)
   Escaneas un código con la cámara (OCR) o lo escribes, y ves al instante:
   código, descripción, marca, categoría, precio de compra y de venta.
   Todo editable. Persistencia: Firebase Firestore (si está configurado en
   firebase-config.js) + LocalStorage como caché/respaldo local. Sin Google Sheets.
   ========================================================================= */

// Claves "viejas" (de cuando la app tenía una sola base de datos, antes de
// dividirse en Herramientas Manuales / Herramientas Eléctricas). Se usan solo
// para migrar automáticamente esos datos hacia Herramientas Manuales una vez.
const LEGACY_STORAGE_KEY = 'stockferre_catalogo_v1';
const LEGACY_INV_UPDATES_KEY = 'stockferre_inv_actualizaciones_v1';

// currentModo: 'manual' (Herramientas Manuales) o 'electrico' (Herramientas
// Eléctricas). Cada modo tiene su PROPIA base de datos (LocalStorage y
// Firebase separados) para que sean como "dos apps iguales" independientes.
let currentModo = 'manual';
// currentRole: 'admin' (dueño, entra con o sin contraseña) o 'guest'
// (invitado: no ve precios de compra/marca ni puede entrar a Inventario o
// Configuración).
let currentRole = 'admin';
// Historial del botón "atrás" del celular/navegador: los DUEÑOS cierran los
// modales ventana por ventana (una entrada de historia por modal abierto);
// los invitados no usan esto y conservan el comportamiento de siempre.
let sfModalHistDepth = 0;
let sfHistSkip = 0;
let sfScanHist = false; // true = la vista Escáner dejó una entrada en el historial (para que "atrás" vuelva a Productos)
let sfClosingFromPop = false;
// Vista activa actual (para saber si el usuario está en una pestaña exclusiva
// del modo pro cuando este se desactiva).
let currentView = 'inicio';
// Temporizador de la pantalla de bienvenida: la deja 1 segundo y salta sola a
// la pestaña Productos. Se cancela si el usuario navega antes de que termine.
let welcomeTimer = null;
// Edición de ventas: mientras el modal de venta está en modo "editar" se
// guardan aquí el id de la venta y a qué modo pertenece (para el invitado).
let editingVentaId = null;
let editingVentaModo = null;
// Instalación PWA: guarda el evento "beforeinstallprompt" (Chrome/Edge) para
// mostrarlo desde el botón de la pestaña Configuración. Estos eventos se
// registran al cargar (no dentro de setupEventListeners) para no perder el
// evento aunque el navegador lo dispare temprano.
let deferredInstallPrompt = null;

window.addEventListener('beforeinstallprompt', (e)=>{
  e.preventDefault();
  deferredInstallPrompt = e;
  updatePWAInstallUI();
});
window.addEventListener('appinstalled', ()=>{
  updatePWAInstallUI();
});

// Prepara el texto/botón de "Instalar la app" según cómo se abrió el archivo:
//  - Desde el disco (file://): no se puede instalar → avisa cómo hacerlo.
//  - Desde localhost/https con service worker: muestra el botón si el
//    navegador ofreció instalarla (beforeinstallprompt), si no, avisa del
//    icono de instalación en la barra de direcciones.
//  - Dentro de la app instalada: lo confirma.
function updatePWAInstallUI(){
  const btn = document.getElementById('btnInstallPWA');
  const hint = document.getElementById('installPwaHint');
  if(!btn) return;
  let standalone = false;
  try{ standalone = window.matchMedia && matchMedia('(display-mode: standalone)').matches; }catch(e){}
  if(standalone){
    btn.style.display = 'none';
    if(hint) hint.textContent = '✅ La app ya está instalada y corriendo como app en este equipo.';
    return;
  }
  const secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if(!secure || !('serviceWorker' in navigator)){
    btn.style.display = 'none';
    if(hint) hint.textContent = 'Estás abriendo el archivo directo de la carpeta (file://), y ahí el navegador no permite instalar apps. Para instalarla: cierra esto, haz doble clic en "Iniciar StockFerre.bat" (abre http://localhost:8765) y desde esa página pulsa el botón Instalar.';
    return;
  }
  if(!deferredInstallPrompt){
    btn.style.display = 'none';
    if(hint) hint.textContent = 'Pulsa el icono de instalación (⬇️) que aparece en la barra de direcciones del navegador para guardarla como app en tu equipo. También puedes usar el archivo "TIENDA 1 (App).bat" que abre la app en su propia ventana sin navegador.';
    return;
  }
  btn.style.display = '';
  if(hint) hint.textContent = '';
}

async function handleInstallClick(){
  if(!deferredInstallPrompt){
    toast('El navegador no permite instalarla ahora. Prueba con Edge o usa "TIENDA 1 (App).bat".', 'warning');
    return;
  }
  deferredInstallPrompt.prompt();
  const choice = await deferredInstallPrompt.userChoice.catch(()=> ({ outcome: 'dismissed' }));
  if(choice.outcome === 'accepted'){
    toast('App instalada 🎉', 'success');
  }
  deferredInstallPrompt = null;
  updatePWAInstallUI();
}

function storageKey(){ return 'stockferre_catalogo_v1_' + currentModo; }
function invUpdatesKey(){ return 'stockferre_inv_actualizaciones_v1_' + currentModo; }

let db = null;
let invUpdates = {};

function loadInvUpdates(){
  try{
    let raw = localStorage.getItem(invUpdatesKey());
    if(!raw && currentModo === 'manual'){
      raw = localStorage.getItem(LEGACY_INV_UPDATES_KEY); // migración única
    }
    invUpdates = raw ? JSON.parse(raw) : {};
  }catch(e){
    console.error('Error leyendo actualizaciones de inventario', e);
    invUpdates = {};
  }
}

function saveInvUpdates(){
  persistBlob(invUpdatesKey(), invUpdates);
}

/* =========================================================================
   GUARDADO AMPLIADO (IndexedDB)
   -------------------------------------------------------------------------
   El localStorage del navegador solo admite unos 5-10 MB por dominio. Con el
   tiempo, entre productos (2000+), ventas, gastos, préstamos y historiales, la
   base supera ese límite y el guardado local fallaba ("No se pudo guardar en
   el almacenamiento local") y se perdía la copia en este equipo.

   Ahora cada dato grande se guarda SIEMPRE en dos sitios:
     - localStorage  -> arranque instantáneo (lectura síncrona).
     - IndexedDB     -> respaldo con capacidad de cientos de MB (asíncrono).
   Al abrir la app se carga la copia rápida y, en cuanto IndexedDB responde,
   se usa la copia más reciente si el localStorage estaba lleno.
   ========================================================================= */
const KV_DB = 'stockferre_kv_v1';
const KV_STORE = 'kv';
let kvDbPromise = null;

function openKV(){
  if(kvDbPromise) return kvDbPromise;
  kvDbPromise = new Promise((resolve, reject) => {
    try{
      const req = indexedDB.open(KV_DB, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if(!d.objectStoreNames.contains(KV_STORE)) d.createObjectStore(KV_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }catch(e){ reject(e); }
  });
  return kvDbPromise;
}

function kvSet(key, json){
  return openKV().then(d => new Promise((resolve, reject) => {
    try{
      const tx = d.transaction(KV_STORE, 'readwrite');
      tx.objectStore(KV_STORE).put(json, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }catch(e){ reject(e); }
  })).catch(err => { console.warn('No se pudo guardar en IndexedDB', err); });
}

function kvGet(key){
  return openKV().then(d => new Promise((resolve, reject) => {
    try{
      const tx = d.transaction(KV_STORE, 'readonly');
      const req = tx.objectStore(KV_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    }catch(e){ reject(e); }
  })).catch(() => null);
}

const blobCache = {}; // espejo en memoria de las bases guardadas (útil cuando el LocalStorage está lleno)

// Al arrancar, precarga en memoria (blobCache) todo lo de IndexedDB. Así
// loadModoDB/loadBaseDB pueden volver a leer las bases de los otros modos aunque
// el LocalStorage chico esté lleno (donde solo quedó el almacén ampliado).
function primeKVCache(){
  try{
    openKV().then(d => new Promise((resolve) => {
      try{
        const tx = d.transaction(KV_STORE, 'readonly');
        const req = tx.objectStore(KV_STORE).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if(cur){
            try{ if(typeof cur.value === 'string') blobCache[cur.key] = JSON.parse(cur.value); }catch(e){}
            cur.continue();
          }else{ resolve(); }
        };
        req.onerror = () => resolve();
      }catch(e){ resolve(); }
    })).catch(()=>{});
  }catch(e){}
}

function persistBlob(key, obj, quiet){
  let json;
  // INGRESOS: viven SOLO en Firebase. Nunca se guardan copias en este dispositivo
  // (ni LocalStorage ni IndexedDB): se quitan antes de escribir.
  try{
    json = JSON.stringify((obj && typeof obj === 'object' && Array.isArray(obj.compras))
      ? Object.assign({}, obj, { compras: [] })
      : obj);
  }catch(e){ return false; }
  blobCache[key] = obj;
  let lsOk = true;
  try{ localStorage.setItem(key, json); }
  catch(e){ lsOk = false; }
  kvSet(key, json);
  return lsOk;
}

function markInventarioActualizado(productoId){
  // Timestamp completo (fecha + hora) para poder ordenar la pestaña por los
  // últimos productos registrados en este dispositivo, no solo por fecha.
  invUpdates[productoId] = new Date().toISOString();
  saveInvUpdates();
}

/* -------------------------------------------------------------------------
   1. MODELO DE DATOS + PERSISTENCIA (Firebase + LocalStorage)
   ------------------------------------------------------------------------- */

function defaultDB(){
  return {
    productos: [],
    categorias: [],
    contador: { producto: 1, venta: 1 },
    historialEscaneos: [],
    historialBusquedas: [],
    historialInventario: [],
    ventas: [],
    compras: [],
    gastos: [],
    gastosPrestamos: [],
    finanzas: { caja: 0, retiros: [], deudas: [] },
    ajustes: {},
    tombstones: {}
  };
}

function normalizeDB(obj){
  obj = obj || {};
  obj.productos = obj.productos || [];
  obj.categorias = obj.categorias || [];
  obj.contador = obj.contador || { producto: 1, venta: 1 };
  obj.contador.venta = obj.contador.venta || 1;
  obj.contador.producto = obj.contador.producto || 1;
  obj.historialEscaneos = obj.historialEscaneos || [];
  obj.historialBusquedas = obj.historialBusquedas || [];
  obj.historialInventario = obj.historialInventario || [];
  obj.ventas = obj.ventas || [];
  obj.compras = obj.compras || [];
  obj.gastos = obj.gastos || [];
  obj.gastosPrestamos = obj.gastosPrestamos || [];
  obj.finanzas = obj.finanzas || {};
  obj.finanzas.caja = typeof obj.finanzas.caja === 'number' ? obj.finanzas.caja : 0;
  obj.finanzas.retiros = obj.finanzas.retiros || [];
  obj.finanzas.deudas = obj.finanzas.deudas || [];
  obj.ajustes = obj.ajustes || {};
  obj.tombstones = obj.tombstones || {};
  // Marca de la última "Eliminar características" de este catálogo (solo existe
  // si el dueño la usó). Se sincroniza junto con el catálogo.
  if(obj.sinCaracteristicasAt) obj.sinCaracteristicasAt = Number(obj.sinCaracteristicasAt) || 0;
  obj.productos.forEach(p=>{
    p.codigoBarras = p.codigoBarras || '';
    p.stock = typeof p.stock === 'number' ? p.stock : 0;
    p.stockMin = typeof p.stockMin === 'number' ? p.stockMin : 0;
    // Marca de tiempo del último cambio de ESTE producto (stock, precio, etc.).
    // Se usa para resolver conflictos cuando dos dispositivos editan al mismo
    // tiempo: gana el cambio con la marca más reciente, en vez de que "el que
    // termine de guardar último" borre silenciosamente al otro.
    p._updatedAt = typeof p._updatedAt === 'number' ? p._updatedAt : 0;
  });
  // Deduplicación por CÓDIGO: si la nube quedó con dos documentos del mismo
  // producto (por reimportar el mismo Excel en otro dispositivo, que genera
  // ids nuevos), aquí se conserva SOLO el ejemplar más útil (con stock, con
  // características o el más reciente) y se descartan las copias extra. Sin
  // esto, cada dispositivo terminaría mostrando el producto duplicado.
  // Si el dueño eliminó las características, ninguna copia vieja (de este u otro
  // dispositivo) puede devolverlas: se descartan ANTES de elegir cuál duplicado gana.
  aplicarLimpiezaCaracteristicas(obj);
  dedupeProductosByCode(obj.productos, obj.sinCaracteristicasAt);
  return obj;
}

// ¿Esas características (con su marca _carAt de última edición) son ANTERIORES
// a la última eliminación masiva del catálogo? Si sí, están obsoletas.
function caracteristicasObsoletas(store, carAt){
  const m = Number(store && store.sinCaracteristicasAt) || 0;
  return m > 0 && (Number(carAt) || 0) < m;
}

// Vacía las características obsoletas de un catálogo (idempotente). Solo toca
// el campo `caracteristicas`: nada más del producto cambia.
function aplicarLimpiezaCaracteristicas(obj){
  const m = Number(obj && obj.sinCaracteristicasAt) || 0;
  if(!m || !Array.isArray(obj.productos)) return 0;
  let n = 0;
  obj.productos.forEach(p => {
    if(p && String(p.caracteristicas || '').length > 0 && (Number(p._carAt) || 0) < m){
      p.caracteristicas = '';
      n++;
    }
  });
  return n;
}

// Elimina del arreglo los productos que comparten el MISMO código. Modifica el
// arreglo en el lugar; los que no tienen código no se tocan (no hay forma de
// saber si son duplicados). Si el producto descartado tenía FOTO en este
// dispositivo, la foto se pasa al producto que se queda (las fotos están ligadas
// al id y, sin esto, quedaban "huérfanas": el producto parecía haber perdido la foto).
function dedupeProductosByCode(list, marker){
  if(!Array.isArray(list)) return list;
  const seen = Object.create(null); // código normalizado -> índice en `keep`
  const keep = [];
  const fotos = []; // pares [id descartado, id que se queda]
  for(let i = 0; i < list.length; i++){
    const p = list[i];
    if(!p || p.id == null){ keep.push(p); continue; }
    const code = normalize(p.codigo);
    if(!code){ keep.push(p); continue; }
    if(!(code in seen)){
      seen[code] = keep.length;
      keep.push(p);
      continue;
    }
    const idx = seen[code];
    const actual = keep[idx];
    const ganador = mejorProducto(actual, p, marker);
    const perdedor = (ganador === actual) ? p : actual;
    if(perdedor && ganador && perdedor.id != null && ganador.id != null && perdedor.id !== ganador.id){
      fotos.push([perdedor.id, ganador.id]);
    }
    keep[idx] = ganador;
  }
  list.length = 0;
  Array.prototype.push.apply(list, keep);
  if(fotos.length) migrarFotosDeDuplicados(fotos);
  return list;
}

// De dos productos con el mismo código, elige cuál se queda: primero el que
// tenga stock (no 0), después el que tenga características VIGENTES, después el más
// reciente y, si todo es igual, el primero. Es DETERMINISTA: todos los
// dispositivos eligen al mismo ganador y el catálogo converge a uno por código.
function mejorProducto(a, b, marker){
  const vigente = p => String(p.caracteristicas || '').length > 0 &&
    !(Number(marker) > 0 && (Number(p._carAt) || 0) < Number(marker));
  const aCar = vigente(a) ? 1 : 0;
  const bCar = vigente(b) ? 1 : 0;
  if(aCar !== bCar) return aCar ? a : b;
  const aStock = (typeof a.stock === 'number' && a.stock > 0) ? 1 : 0;
  const bStock = (typeof b.stock === 'number' && b.stock > 0) ? 1 : 0;
  if(aStock !== bStock) return aStock ? a : b;
  const at = typeof a._updatedAt === 'number' ? a._updatedAt : 0;
  const bt = typeof b._updatedAt === 'number' ? b._updatedAt : 0;
  if(at !== bt) return at > bt ? a : b;
  return a;
}

// Trae de la nube el mapa código -> id de los documentos de producto de un
// modo. Se usa justo antes de crear productos (imports, backfill) para
// REUTILIZAR el documento que ya existe con ese código y no crear duplicados.
async function buildCloudCodeMap(modo){
  try{
    const col = fbProductsCol(modo);
    if(!col) return null;
    const snap = await col.get();
    const map = new Map(); // codigo normalizado -> id del documento canónico
    snap.docs.forEach(d => {
      const data = d.data() || {};
      if(!data || !data.id) return;
      const code = normalize(data.codigo);
      if(code) map.set(code, String(data.id));
    });
    return map;
  }catch(e){
    if(e && e.code !== 'permission-denied') console.error('Error leyendo códigos de la nube', e);
    return null;
  }
}

// Se llama SIEMPRE que se modifica un producto (stock, precio, datos) para
// poder resolver conflictos de sincronización a nivel de producto.
function touchProducto(p){
  if(p) p._updatedAt = Date.now();
  return p;
}

// Carga inicial: siempre desde LocalStorage (instantáneo, funciona sin internet).
// Si Firebase está configurado, connectFirebase() la reemplaza/sincroniza después.
function loadDB(){
  try{
    let raw = localStorage.getItem(storageKey());
    if(!raw && currentModo === 'manual'){
      raw = localStorage.getItem(LEGACY_STORAGE_KEY); // migración única
    }
    if(raw){ db = normalizeDB(JSON.parse(raw)); db.compras = []; persistLocalCache(); }
    else { db = defaultDB(); persistLocalCache(); }
  }catch(e){ console.error('Error leyendo LocalStorage', e); db = defaultDB(); persistLocalCache(); }

  // Si el localStorage estaba lleno, la copia real quedó en IndexedDB; cuando
  // esta esté disponible se aplica la más reciente de las dos.
  try{
    kvGet(storageKey()).then(big => {
      if(!big) return;
      try{
        const parsed = JSON.parse(big);
        const a = typeof parsed._savedAt === 'number' ? parsed._savedAt : 0;
        const b = db && typeof db._savedAt === 'number' ? db._savedAt : 0;
        if(a > b){
          const comprasNube = (db && db.compras) || []; // los ingresos solo vienen de Firebase
          db = normalizeDB(parsed);
          db.compras = comprasNube;
          persistLocalCache();
          if(typeof rerenderCurrentView === 'function') rerenderCurrentView();
        }
      }catch(e){ /* se conserva la copia de arranque */ }
    });
  }catch(e){}
}

function persistLocalCache(){
  try{ if(db) db._savedAt = Date.now(); }catch(e){}
  const lsOk = persistBlob(storageKey(), db ? db : {});
  if(!lsOk && !window.__stockferreLsFullWarned){
    window.__stockferreLsFullWarned = true;
    toast('⚠️ El espacio local del navegador se llenó. La copia se guarda en el almacén ampliado automáticamente; no se pierden datos.', 'warning');
  }
}

// Guarda siempre en LocalStorage (instantáneo) y, si Firebase está conectado,
// también sube los datos a Firestore para que se vean en todos los dispositivos.
// El historial de escaneos/búsquedas se queda solo en este dispositivo (no se
// sube) para no gastar la cuota gratuita de Firebase con cada escaneo.
/* -------------------------------------------------------------------------
   COLA DE ESCRITURAS A FIREBASE
   -------------------------------------------------------------------------
   PROBLEMA que esto arregla: antes, cada saveDB()/persistModoDB() disparaba
   un fbDocRef.set(...) inmediato. Si el usuario registraba productos muy
   rápido (ej. escaneando un inventario de 1000+ artículos), se disparaban
   varias escrituras a la vez sin esperar a que terminara la anterior. Por la
   red, esas escrituras podían llegar al servidor en un orden distinto al que
   se enviaron: una escritura más "vieja" (con menos productos actualizados)
   podía llegar DESPUÉS que una más nueva y sobrescribirla, borrando así el
   último cambio aunque ya se hubiera aplicado localmente (por eso aparecía
   en el Historial pero el producto no quedaba actualizado).

   La solución: por cada documento de Firestore solo dejamos UNA escritura en
   curso a la vez. Si llegan más cambios mientras esa escritura está en
   camino, no se disparan escrituras nuevas de inmediato: se espera a que
   termine la actual y entonces se manda UNA sola escritura más, con el
   estado más reciente de la base de datos en ese momento. Así nunca se puede
   sobrescribir un cambio nuevo con uno viejo, sin importar la velocidad a la
   que se registren productos ni la latencia de la red.
   ------------------------------------------------------------------------- */
const fbWriteQueues = {}; // docId -> { inFlight: bool, latestData: object, attempt: int }

// Si una escritura a Firestore falla (cortón de red, o el servidor rechaza por
// un momento), NO se pierde: se reintenta sola con espera creciente (2s, 4s,
// 8s, ... hasta 60s). Así una venta registrada con internet inestable llega
// igual al otro dispositivo apenas la conexión se recupera, sin que el dueño
// tenga que hacer nada.
const FB_WRITE_MAX_ATTEMPTS = 7; // 2+4+8+16+32+64+60 ≈ 3 minutos de reintentos
const fbWriteRetryTimers = {};   // docId -> timeout id

function scheduleFirestoreWrite(docId, ref, data){
  let q = fbWriteQueues[docId];
  if(!q){ q = fbWriteQueues[docId] = { inFlight: false, latestData: null, attempt: 0 }; }
  q.latestData = data; // siempre nos quedamos con la versión más reciente conocida
  if(q.inFlight) return; // ya hay una escritura en camino; cuando termine, tomará latestData
  runQueuedWrite(docId, ref);
}

// Limpia un objeto antes de mandarlo a Firestore: quita los undefined y
// convierte NaN/Infinity en null (si no, Firestore responde "invalid-argument").
function fbSanitize(v, depth){
  depth = depth || 0;
  if(depth > 40) return null;
  if(v === undefined) return undefined;
  if(typeof v === 'number') return isFinite(v) ? v : null;
  if(typeof v === 'function' || typeof v === 'symbol') return undefined;
  if(Array.isArray(v)){
    return v.map(x => { const c = fbSanitize(x, depth + 1); return c === undefined ? null : c; });
  }
  if(v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype){
    const out = {};
    Object.keys(v).forEach(k => {
      const c = fbSanitize(v[k], depth + 1);
      if(c !== undefined) out[k] = c;
    });
    return out;
  }
  return v;
}

function runQueuedWrite(docId, ref){
  const q = fbWriteQueues[docId];
  if(!q || q.inFlight) return;
  q.inFlight = true;
  q.attempt = (q.attempt || 0) + 1;
  const toSend = q.latestData;
  let aEnviar = toSend;
  try{ aEnviar = fbSanitize(toSend); }catch(e){ aEnviar = toSend; }
  setSyncStatus('connecting');
  ref.set(aEnviar).then(()=>{
    q.attempt = 0;
    setSyncStatus('synced');
    finishQueuedWrite(docId, ref, toSend);
  }).catch(err=>{
    console.error('Error guardando en Firebase', err);
    // Durante los reintentos NO marcamos "error de sincronización": seguimos
    // "conectando" para que no salte el aviso de error por un cortón tonto.
    if(q.attempt < FB_WRITE_MAX_ATTEMPTS){
      const delay = Math.min(60000, 2000 * Math.pow(2, q.attempt - 1));
      if(fbWriteRetryTimers[docId]) clearTimeout(fbWriteRetryTimers[docId]);
      fbWriteRetryTimers[docId] = setTimeout(()=>{
        fbWriteRetryTimers[docId] = null;
        q.inFlight = false;
        runQueuedWrite(docId, ref);
      }, delay);
      return;
    }
    q.attempt = 0;
    fbLastErrorCode = (err && err.code) || 'write-failed';
    let tamano = '';
    try{ tamano = ' · tamaño ≈ ' + Math.round(JSON.stringify(aEnviar).length / 1024) + ' KB (límite 1024 KB)'; }catch(e){}
    fbLastErrorMessage = ((err && err.message) || String(err)) + ' (proyecto: ' + fbProjectLabel(ref) + ' · documento: ' + docId + tamano + ')';
    setSyncStatus('error');
    console.warn('Escritura a Firebase no pudo subir tras varios reintentos. Se reintentará al volver la conexión.');
    finishQueuedWrite(docId, ref, toSend);
  });
}

function finishQueuedWrite(docId, ref, toSend){
  const q = fbWriteQueues[docId];
  if(!q) return;
  q.inFlight = false;
  // Si mientras escribíamos llegó un cambio más nuevo, lo mandamos ahora.
  if(q.latestData !== toSend){ runQueuedWrite(docId, ref); }
}

/* -------------------------------------------------------------------------
   PC MAESTRA: una sola PC (la principal) crea y borra productos y define
   CÓDIGO y MARCA. Los demás dispositivos pueden editar descripción, categoría,
   código de barras, precios, características y stock, y registrar ventas/
   ingresos. Los productos de otros dispositivos entran por la pestaña
   "📥 Productos nuevos" (borradores locales → Excel → importar en la PC
   principal).
   ------------------------------------------------------------------------- */
const MASTER_KEY = 'stockferre_master_v1';            // '1' = esta PC es la maestra
const ALIGN_KEY = 'stockferre_catalog_align_v1';      // '1' = catálogo local ya alineado con la nube

/* ---------- Distintivo "NUEVO" ----------
   Un producto es NUEVO durante 1 mes contado desde su PRIMER registro en la
   base de datos (campo fechaRegistro, que se escribe una sola vez al crearlo).
   Un ingreso o un aumento de stock de un producto que ya existía NO lo toca.
   Los productos sin fechaRegistro (catálogo anterior o importado en bloque) no
   se marcan. Se calcula al dibujar, así desaparece solo al cumplirse el mes. */
function productoEsNuevo(p){
  if(!p || !p.fechaRegistro) return false;
  const d = new Date(p.fechaRegistro);
  if(isNaN(d.getTime())) return false;
  const fin = new Date(d.getTime());
  fin.setMonth(fin.getMonth() + 1);
  return Date.now() < fin.getTime();
}
function nuevoTag(p){
  return productoEsNuevo(p) ? '<span class="tag-nuevo">NUEVO</span>' : '';
}

// El estado vive SOLO en memoria: cada vez que se abre (o recarga) la app el suich
// arranca APAGADO y al cerrarla se pierde. Hay que encenderlo a propósito.
try{ localStorage.removeItem(MASTER_KEY); }catch(e){} // clave vieja (ya no se guarda)
const MASTER_SESSION_KEY = 'stockferre_maestro_sesion_v1';
let maestroSesion = false; // SIEMPRE arranca apagado: al recargar la página el suich se desactiva
try{ sessionStorage.removeItem(MASTER_SESSION_KEY); }catch(e){} // clave de la versión anterior (ya no se guarda)
function esMaestro(){
  if(currentRole === 'guest') return false;
  return maestroSesion === true;
}
function setEsMaestro(on){
  maestroSesion = !!on;
  if(on) suichMarcarActividad(); // empieza a contar los 10 minutos sin uso
  if(on){ try{ aplicarPreciosDeUltimosIngresos(); }catch(e){} }
  // Al apagar el modo maestro, la próxima conexión vuelve a alinear el catálogo.
  if(!on){ try{ localStorage.removeItem(ALIGN_KEY); }catch(e){} }
  applyMasterUI();
}
// APAGADO AUTOMÁTICO: si pasan 10 minutos sin tocar, escribir ni registrar nada,
// el suich se apaga solo. Se compara con la hora real (no con un temporizador
// largo) para que funcione aunque el navegador "duerma" la pestaña.
const SUICH_INACTIVIDAD_MS = 10 * 60 * 1000;
let suichUltimaActividad = Date.now();
function suichMarcarActividad(){ suichUltimaActividad = Date.now(); }
function suichRevisarInactividad(){
  if(!maestroSesion) return;
  if(Date.now() - suichUltimaActividad < SUICH_INACTIVIDAD_MS) return;
  setEsMaestro(false);
  try{ toast('El suich se apagó solo por 10 minutos sin uso. Vuelve a encenderlo para registrar ingresos.', 'warning'); }catch(e){}
}
['pointerdown','keydown','touchstart','wheel','input','change'].forEach(ev =>
  document.addEventListener(ev, ()=>{ if(maestroSesion) suichMarcarActividad(); }, { passive: true, capture: true }));
setInterval(suichRevisarInactividad, 15000);
document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) suichRevisarInactividad(); });

function catalogoAlineado(){
  try{ return localStorage.getItem(ALIGN_KEY) === '1'; }catch(e){ return false; }
}
// Solo la PC maestra sube el catálogo completo a la nube ANTES de alinearse
// (evita que productos locales viejos contaminen la nube de la maestra).
// Después de la primera alineación, todos los dispositivos suben con normalidad.
// El invitado conserva su comportamiento de siempre.
function subidaCatalogoPermitida(){
  if(currentRole === 'guest') return true;
  if(esMaestro()) return true;
  return catalogoAlineado();
}
// Alineación ÚNICA del catálogo en un dispositivo que no es la PC maestra:
// al recibir la primera copia de la nube CON productos se adopta su lista
// (los productos "fantasma" locales desaparecen y la nube manda). Si la nube
// todavía está vacía (la PC maestra aún no guarda nada o fue reiniciada),
// este dispositivo sigue esperando sin subir su catálogo: así nunca
// "resucita" productos viejos en una nube recién puesta a cero.
function alinearCatalogoUnaVez(dbObj, remote){
  if(currentRole === 'guest' || esMaestro()) return false;
  try{
    if(localStorage.getItem(ALIGN_KEY) === '1') return false;
    if(!remote || !Array.isArray(remote.productos) || !remote.productos.length) return false;
    localStorage.setItem(ALIGN_KEY, '1');
    // Los productos NUEVOS que este dispositivo registró desde Ingresos antes de
    // alinearse no se pierden: se conservan junto al catálogo de la nube.
    const propios = (dbObj.productos || []).filter(p => p && p.fechaRegistro &&
      !remote.productos.some(r => r && (r.id === p.id || (normalize(r.codigo) && normalize(r.codigo) === normalize(p.codigo)))));
    dbObj.productos = remote.productos.slice().concat(propios);
    return true;
  }catch(e){}
  return false;
}
function applyMasterUI(){
  try{ syncIngresosSwitchUI(); }catch(e){}
  document.body.classList.toggle('role-noMaster', !esMaestro());
  syncMasterSwitchUI();
  // Sin PC madre no existe el filtro "Productos sin foto": se quita y se muestra todo.
  if(!esMaestro() && typeof prodSoloSinFoto !== 'undefined' && prodSoloSinFoto){
    prodSoloSinFoto = false;
    try{ renderProductos(); }catch(e){ /* la vista aún no está lista */ }
  }
}
function syncMasterSwitchUI(){
  const sw = document.getElementById('masterSwitchConfig');
  if(sw) sw.checked = esMaestro();
}

function saveDB(){
  persistLocalCache();
  // Datos locales recién borrados en este dispositivo: no se sube un catálogo
  // vacío encima del compartido; se espera a recibir la copia de la nube.
  try{ if(localStorage.getItem('fs_esperar_nube_' + currentModo) === '1') return; }catch(e){}
  // Sube SIEMPRE que Firebase esté configurado (no hace falta esperar a que
  // "fbReady" termine de arrancar): si la conexión todavía no está lista, la
  // cola espera el momento correcto y reenvía sola. Así UNA VENTA REGISTRADA
  // EN EL CELULAR sube igual y llega a la compu aunque el arranque de la
  // sincronización haya sido lento (era el motivo por el que el celular
  // guardaba la venta solo ahí y la compu nunca se enteraba).
  if(firebaseToggleOn() && fbConfigOk(currentModo)){
    try{
      const fsMain = fsFor(currentModo);
      if(!fsMain) return;
      const ref = fbDocRef || fsMain.collection('stockferre').doc(firebaseDocId());
      const { historialEscaneos, historialBusquedas, historialInventario, ventas, ajustes, gastosPrestamos, compras, ...syncData } = db;
      // PC que no es la maestra y aún sin alinearse: no sube el catálogo
      // (evita que productos locales viejos contaminen la nube).
      if(!subidaCatalogoPermitida()) delete syncData.productos;
      // MODO INVITADO: su documento (inventario_invitado) NO debe llevar el
      // catálogo. buildGuestDB() lo reconstruye siempre desde los proyectos de
      // Manuales y Eléctricas; subirlo aquí duplicaba ambos catálogos y hacía
      // que el documento superara el límite de 1 MiB de Firestore
      // (error invalid-argument). Las ventas, gastos y ajustes ya viajan en
      // sus propias colecciones.
      if(currentModo === 'invitado'){
        delete syncData.productos;
        delete syncData.categorias;
      }
      scheduleFirestoreWrite(firebaseDocId(), ref, syncData);
    }catch(err){
      console.error('Error guardando en Firebase', err);
    }
  }
}

/* -------------------------------------------------------------------------
   1a. MODO INVITADO: catálogo combinado de ambos modos + base propia
   El invitado tiene su propia base de datos para ventas, gastos y
   finanzas. Lee los productos de Herramientas Manuales y Herramientas
   Eléctricas para armar el catálogo, pero sus ventas/gastos se guardan
   únicamente en su propia base (localStorage key: invitado).
   El stock se descuenta del modo al que pertenece el producto.
   ------------------------------------------------------------------------- */

// Historiales de la sesión del invitado (solo en memoria: se borran al salir)
let guestSessionScans = [];
let guestSessionSearches = [];
let guestSessionInventory = [];

// Lee la base completa de UN modo concreto desde LocalStorage.
// Devuelve una copia de la base SIN ingresos (los ingresos solo vienen de Firebase).
function sinComprasLocales(obj){
  return Object.assign({}, obj, { compras: [] });
}

function loadModoDB(modo){
  let raw = null;
  try{ raw = localStorage.getItem('stockferre_catalogo_v1_' + modo); }catch(e){}
  if(!raw && modo === 'manual'){ try{ raw = localStorage.getItem(LEGACY_STORAGE_KEY); }catch(e){} }
  if(raw){ try{ return sinComprasLocales(normalizeDB(JSON.parse(raw))); }catch(e){ return defaultDB(); } }
  // LocalStorage lleno o vacío: la copia real puede estar en el almacén ampliado
  // (IndexedDB), precargada en memoria por primeKVCache() al arrancar.
  const cached = blobCache['stockferre_catalogo_v1_' + modo];
  if(cached){ try{ return sinComprasLocales(normalizeDB(cached)); }catch(e){} }
  if(modo === 'manual' && blobCache[LEGACY_STORAGE_KEY]){
    try{ return sinComprasLocales(normalizeDB(blobCache[LEGACY_STORAGE_KEY])); }catch(e){}
  }
  return defaultDB();
}

// Lee la base PROPIA del invitado (ventas/gastos/finanzas). Prioriza el estado
// ACTUAL en memoria: cuando el LocalStorage está lleno, ahí queda una copia
// ANTERIOR y reconstruir desde ella borra las ventas de hoy ("aparecen, luego
// desaparecen"). Si no hay estado en memoria, cae a LocalStorage y al almacén
// ampliado (IndexedDB), que siempre tiene la copia más reciente.
function loadOwnGuestBase(){
  if(currentModo === 'invitado' && db && Array.isArray(db.ventas)){
    return db;
  }
  let raw = null;
  try{ raw = localStorage.getItem(storageKey()); }catch(e){}
  if(raw){
    try{ return JSON.parse(raw); }catch(e){}
  }
  return blobCache[storageKey()] || null;
}

// Arma la vista del invitado: productos de ambos modos (para el catálogo)
// + ventas/gastos/finanzas de la base PROPIA del invitado (aislados de los
// modos del dueño). Las ventas/gastos del invitado NUNCA se mezclan con
// los de Manuales o Eléctricas.
function buildGuestDB(){
  const m = loadModoDB('manual');
  const e = loadModoDB('electrico');
  // La base propia se toma del estado EN MEMORIA (no de una copia vieja del
  // LocalStorage): así una venta de hoy que apenas cupo en memoria no se
  // pierde cuando llega un snapshot de Firebase y se reconstruye la vista.
  const own = normalizeDB(Object.assign({}, loadOwnGuestBase() || defaultDB()));
  own.productos = [
    ...m.productos.map(p => Object.assign({}, p, { modoOrigin: 'manual' })),
    ...e.productos.map(p => Object.assign({}, p, { modoOrigin: 'electrico' }))
  ];
  own.categorias = Array.from(new Set(m.categorias.concat(e.categorias).map(c => String(c||'').trim()).filter(Boolean)));
  own.historialEscaneos = guestSessionScans;
  own.historialBusquedas = guestSessionSearches;
  own.historialInventario = guestSessionInventory;
  return own;
}

// Busca por código/código de barras DENTRO de una base específica.
function findProductoInDB(dbObj, codigo){
  const c = normalize(codigo);
  if(!c) return null;
  return dbObj.productos.find(p => normalize(p.codigo) === c || (p.codigoBarras && normalize(p.codigoBarras) === c)) || null;
}

// Guarda la base de UN modo concreto (LocalStorage + Firebase), sin depender
// del modo actual. Lo usa el invitado para que sus ventas queden en la base
// correcta (Manuales o Eléctricas).
function persistModoDB(modo, dbObj){
  persistBlob('stockferre_catalogo_v1_' + modo, dbObj);
  if(firebaseToggleOn() && fbConfigOk(modo)){
    try{
      const fsModo = fsFor(modo);
      if(!fsModo) return;
      const ref = fsModo.collection('stockferre').doc('inventario_' + modo);
      const { historialEscaneos, historialBusquedas, historialInventario, ventas, ajustes, gastosPrestamos, compras, ...syncData } = dbObj;
      scheduleFirestoreWrite('inventario_' + modo, ref, syncData);
    }catch(err){
      console.error('Error guardando en Firebase', err);
    }
  }
}

/* -------------------------------------------------------------------------
   FUSIÓN DE DATOS REMOTOS (evita perder cambios cuando DOS dispositivos
   distintos escriben casi al mismo tiempo)
   -------------------------------------------------------------------------
   Antes, cuando llegaba una copia nueva desde Firebase (otro dispositivo
   guardó algo), la app hacía "db = remote" y reemplazaba TODO lo que había
   en memoria, incluso si ese remoto todavía no incluía un cambio que este
   mismo dispositivo acababa de hacer un instante antes. Eso también podía
   borrar en pantalla (y en el siguiente guardado) un producto recién
   registrado.

   Ahora, en vez de reemplazar, se FUSIONA: se compara registro por registro
   usando su "id" único.
   ------------------------------------------------------------------------- */

// Combina un arreglo LOCAL con uno REMOTO por id, sin perder ningún registro:
// - Si un id solo existe en un lado, se conserva.
// - Si existe en ambos y se pasa un campo de marca de tiempo, gana el más
//   reciente (ej. productos, que se editan en el mismo registro varias veces).
// - Si existe en ambos y no hay marca de tiempo (ventas, compras, etc., que
//   normalmente solo se agregan una vez), se conserva la versión local para
//   no perder una edición reciente que el remoto aún no vio.
function mergeById(localArr, remoteArr, timestampField){
  localArr = Array.isArray(localArr) ? localArr : [];
  remoteArr = Array.isArray(remoteArr) ? remoteArr : [];
  const map = new Map();
  remoteArr.forEach(item => { if(item && item.id != null) map.set(item.id, item); });
  localArr.forEach(item => {
    if(!item || item.id == null) return;
    const remoteItem = map.get(item.id);
    if(!remoteItem){ map.set(item.id, item); return; }
    if(timestampField){
      const lt = item[timestampField] || 0;
      const rt = remoteItem[timestampField] || 0;
      map.set(item.id, lt >= rt ? item : remoteItem);
    }else{
      map.set(item.id, item);
    }
  });
  return Array.from(map.values());
}

/* -------------------------------------------------------------------------
   BORRADOS SINCRONIZADOS ("tumbas")
   Cuando un dispositivo borra algo (una venta, un producto, etc.) ESE borrado
   tiene que llegar a los demás. Con la sincronización por documento completo,
   si la PC todavía tenía la venta, su próxima escritura la volvía a subir, y
   el celular que la había borrado la volvía a ver aparecer. Para evitarlo,
   cada borrado se anota en db.tombstones y, al fusionar, las tumbas de AMBOS
   lados eliminan esos registros donde sea que estén (mientras exista la tumba
   no vuelven más). Las tumbas se limpian solas después de 90 días.
   ------------------------------------------------------------------------- */
function marcarBorrado(tipo, id){
  if(!id || id === null || id === undefined) return;
  try{
    db.tombstones = db.tombstones || {};
    db.tombstones[tipo] = db.tombstones[tipo] || {};
    db.tombstones[tipo][String(id)] = Date.now();
    podarTombstones();
  }catch(e){ /* ignorar */ }
}

function podarTombstones(){
  try{
    const tope = Date.now() - 90 * 24 * 3600 * 1000;
    const ts = db.tombstones || {};
    Object.keys(ts).forEach(tipo => {
      const m = ts[tipo] || {};
      Object.keys(m).forEach(id => {
        if(m[id] < tope) delete m[id];
      });
    });
  }catch(e){ /* ignorar */ }
}

// Une las tumbas de DOS copias. La estructura es { tipo: { id: marcaDeTiempo } }
// (p. ej. { compras: { c1: 1731..., c2: ... }, ventas: {...} }). ANTES se unía como
// si fuera un mapa plano: cuando los dos lados tenían tumbas del mismo tipo hacía
// Math.max(objeto, objeto) = NaN y TODAS las tumbas de ese tipo se perdían. Por eso
// lo borrado (ingresos, ventas, productos...) "resucitaba" y el historial se volvía
// a llenar. Ahora se unen id por id y gana la marca más reciente.
function unionTombstones(a, b){
  const out = {};
  a = a || {};
  b = b || {};
  const tipos = {};
  Object.keys(a).forEach(t => { tipos[t] = 1; });
  Object.keys(b).forEach(t => { tipos[t] = 1; });
  Object.keys(tipos).forEach(t => {
    const ma = (a[t] && typeof a[t] === 'object') ? a[t] : {};
    const mb = (b[t] && typeof b[t] === 'object') ? b[t] : {};
    const m = {};
    Object.keys(ma).forEach(id => { m[id] = Number(ma[id]) || 0; });
    Object.keys(mb).forEach(id => { m[id] = Math.max(m[id] || 0, Number(mb[id]) || 0); });
    out[t] = m;
  });
  return out;
}

function applyTombstones(list, map){
  if(!map) return list;
  return (list || []).filter(item => item && !map[item.id]);
}

// Fusiona la base LOCAL (lo que tenemos en memoria/LocalStorage, que puede
// incluir cambios recién hechos aquí) con una copia REMOTA que acaba de
// llegar de Firebase. Devuelve una base combinada que no pierde datos de
// ningún lado.
function mergeRemoteIntoLocal(local, remote){
  local = normalizeDB(Object.assign({}, local || defaultDB()));
  remote = normalizeDB(Object.assign({}, remote || defaultDB()));
  const merged = Object.assign({}, remote);
  merged.productos = mergeById(local.productos, remote.productos, '_updatedAt');
  // La fecha de primer registro (distintivo NUEVO) no se pierde ni se reinicia:
  // gana siempre la más antigua de las dos copias.
  (()=>{
    const fr = new Map();
    (local.productos || []).concat(remote.productos || []).forEach(p => {
      if(p && p.id != null && p.fechaRegistro && (!fr.has(p.id) || String(p.fechaRegistro) < String(fr.get(p.id)))) fr.set(p.id, p.fechaRegistro);
    });
    merged.productos.forEach(p => { if(p && fr.has(p.id)) p.fechaRegistro = fr.get(p.id); });
  })();
  merged.categorias = Array.from(new Set(
    (local.categorias||[]).concat(remote.categorias||[])
      .map(c => String(c||'').trim()).filter(Boolean)
  ));
  // Las ventas ya NO viajan en el documento grande: cada venta es su PROPIO
  // documento en la colección compartida "ventas v1" (mismo modelo que el
  // stock, un documento por producto). Aquí se conserva la copia local y la
  // colección la actualiza por separado; así un dispositivo viejo no puede
  // "resucitar" una venta borrada ni dos celulares pisan ventas a la vez.
  merged.ventas = (local.ventas || []);
  merged.compras = local.compras || []; // los ingresos solo los trae su colección de Firebase
  merged.gastos = mergeById(local.gastos, remote.gastos);
  merged.gastosPrestamos = (local.gastosPrestamos || []); // la colección los actualiza por separado
  merged.finanzas = Object.assign({}, remote.finanzas);
  merged.finanzas.retiros = mergeById((local.finanzas||{}).retiros, (remote.finanzas||{}).retiros);
  merged.finanzas.deudas = mergeById((local.finanzas||{}).deudas, (remote.finanzas||{}).deudas);
  // Los contadores usados para generar ids nuevos: se toma el mayor de los
  // dos para que dos dispositivos creando productos/ventas nuevas al mismo
  // tiempo nunca terminen usando el mismo id.
  merged.contador = {
    producto: Math.max((local.contador||{}).producto || 1, (remote.contador||{}).producto || 1),
    venta: Math.max((local.contador||{}).venta || 1, (remote.contador||{}).venta || 1)
  };
  // Ajustes de cuenta: ahora cada día es su propio documento en una colección
  // compartida, así que aquí se conserva la copia local (la colección la
  // actualiza por separado y no la "resucita" un dispositivo viejo).
  merged.ajustes = Object.assign({}, (local.ajustes || {}));
  // Los borrados viajan y se aplican en AMBOS lados: si alguien borró una
  // venta/producto/etc. en cualquier dispositivo, desaparece también aquí y
  // no vuelve a "resucitar" en la próxima escritura del otro dispositivo.
  merged.tombstones = unionTombstones(local.tombstones, remote.tombstones);
  // La marca de "Eliminar características" siempre gana la más reciente.
  (()=>{
    const mk = Math.max(Number(local.sinCaracteristicasAt) || 0, Number(remote.sinCaracteristicasAt) || 0);
    if(mk) merged.sinCaracteristicasAt = mk;
  })();
  merged.productos = applyTombstones(merged.productos, merged.tombstones.productos);
  merged.ventas = applyTombstones(merged.ventas, merged.tombstones.ventas);
  // (los ingresos no pasan por tumbas: Firebase manda)
  merged.gastos = applyTombstones(merged.gastos, merged.tombstones.gastos);
  merged.gastosPrestamos = applyTombstones(merged.gastosPrestamos, merged.tombstones.gastosPrestamos);
  merged.finanzas.retiros = applyTombstones(merged.finanzas.retiros, merged.tombstones.retiros);
  merged.finanzas.deudas = applyTombstones(merged.finanzas.deudas, merged.tombstones.deudas);
  return normalizeDB(merged);
}

let guestUnsubs = [];
function disconnectGuestFirebase(){
  guestUnsubs.forEach(u => { try{ u(); }catch(e){ /* ignorar */ } });
  guestUnsubs = [];
  stopVentasListeners();
  stopComprasListeners();
  stopAjustesListeners();
  stopGastosPrestamosListeners();
  Object.keys(fbWriteQueues).forEach(k => delete fbWriteQueues[k]);
  fbReady = false;
  fbDocRef = null;
}

// En modo invitado conecta a Firestore: escucha los documentos de Manuales y
// Eléctricas (solo para catálogo/productos) y también el documento propio del
// invitado (ventas/gastos/finanzas). Cada uno se mantiene aislado.
async function connectGuestFirebase(){
  if(!firebaseToggleOn()){
    setSyncStatus('local'); // el usuario apagó la sincronización en este dispositivo
    return;
  }
  if(!fbConfigOk('manual') && !fbConfigOk('electrico')) return;
  if(typeof firebase === 'undefined') return;
  // ¿La nube se reinició desde otro dispositivo? Este navegador se limpia SOLO
  // antes de fusionar o subir nada (evita resucitar datos ya borrados).
  if(await checkRemoteResetGen()) return;
  const token = modeToken;
  // Limpia los listeners del invitado de una conexión previa (para poder
  // reconectar desde el watchdog sin duplicar), SIN tocar la cola de
  // escrituras pendientes para que ninguna venta se pierda.
  guestUnsubs.forEach(u => { try{ u(); }catch(e){ /* ignorar */ } });
  guestUnsubs = [];
  try{
    // Base propia del invitado (ventas/gastos/finanzas): vive en el proyecto
    // 'electrico' (app-ferreteria-bd73f). El catálogo se lee de AMBOS abajo.
    const fsOwn = fsFor('invitado');
    if(!fsOwn) return;
    setSyncStatus('connecting');
    // La persistencia de AMBOS proyectos debe estar lista antes de abrir
    // cualquier lectura o listener (si no, Firestore puede quedar en un estado
    // inconsistente: "INTERNAL ASSERTION FAILED").
    await withTimeout(Promise.all(['invitado', 'manual', 'electrico'].map(m => {
      const f = fsFor(m);
      return f ? enableOfflinePersistence(f, fbProjectKeyFor(m)) : null;
    })), 5000);
    if(token !== modeToken) return; // cambió de modo durante la espera
    // 1) Escucha documentos de Manuales y Eléctricas (solo para catálogo/productos).
    //    Cada catálogo viene de SU PROPIO proyecto: Manuales de app-perez-2 y
    //    Eléctricas de app-ferreteria-bd73f; aquí se juntan en pantalla.
    ['manual','electrico'].forEach(modo => {
      if(token !== modeToken) return;
      const fsM = fsFor(modo);
      if(!fsM) return;
      enableOfflinePersistence(fsM, fbProjectKeyFor(modo));
      const ref = fsM.collection('stockferre').doc('inventario_' + modo);
      withTimeout(ref.get(), 12000).then(snap=>{
        if(token !== modeToken) return; // cambió de modo: esta lectura ya no aplica
        if(snap && snap.exists){
          const prev = loadModoDB(modo);
          const remote = normalizeDB(snap.data());
          const merged = mergeRemoteIntoLocal(prev, remote);
          merged.historialEscaneos = prev.historialEscaneos;
          merged.historialBusquedas = prev.historialBusquedas;
          merged.historialInventario = prev.historialInventario;
          persistBlob('stockferre_catalogo_v1_' + modo, merged);
          if(currentModo === 'invitado'){ db = buildGuestDB(); rerenderCurrentView(); }
        }
      }).catch(()=>{ /* local sigue funcionando */ });
      const unsub = ref.onSnapshot(snap=>{
        if(token !== modeToken) return;
        if(snap.metadata.hasPendingWrites) return;
        if(!snap.exists) return;
        const prev = loadModoDB(modo);
        const remote = normalizeDB(snap.data());
        const merged = mergeRemoteIntoLocal(prev, remote);
        merged.historialEscaneos = prev.historialEscaneos;
        merged.historialBusquedas = prev.historialBusquedas;
        merged.historialInventario = prev.historialInventario;
        persistBlob('stockferre_catalogo_v1_' + modo, merged);
        if(currentModo === 'invitado'){ db = buildGuestDB(); rerenderCurrentView(); }
      }, ()=>{ /* ignorar */ });
      guestUnsubs.push(unsub);
      backfillProductos(modo);
      syncCaracteristicasCloud(modo);
      startStockListener(modo);
      assimilateCatalogFromCloud(modo);
    });
    // 2) Escucha el documento PROPIO del invitado (ventas/gastos/finanzas)
    //    y habilita escritura para que saveDB() suba ventas/gastos a Firebase.
    const ownRef = fsOwn.collection('stockferre').doc('inventario_invitado');
    fbDocRef = ownRef;
    fbReady = true;
    // Con límite de tiempo: si la red está lenta, el estado no se queda para
    // siempre en "Conectando a Firebase..." (era lo que pasaba en el celular);
    // entre tanto, el listener de ventas y los de catálogo ya están activos.
    withTimeout(ownRef.get(), 12000).then(snap=>{
      // OJO: storageKey() depende del modo ACTUAL. Si el usuario salió del
      // invitado mientras esta lectura estaba en vuelo, se descarta: si no,
      // la base combinada del invitado caería dentro de la clave del modo nuevo.
      if(token !== modeToken) return;
      if(snap && snap.exists){
        const prev = loadOwnGuestBase() || defaultDB();
        const remote = normalizeDB(snap.data());
        const merged = mergeRemoteIntoLocal(prev, remote);
        merged.historialEscaneos = guestSessionScans;
        merged.historialBusquedas = guestSessionSearches;
        merged.historialInventario = guestSessionInventory;
        persistBlob(storageKey(), merged);
        if(currentModo === 'invitado'){ db = buildGuestDB(); rerenderCurrentView(); }
      }
      setSyncStatus('synced');
    }).catch(()=>{ setSyncStatus('synced'); });
    const ownUnsub = ownRef.onSnapshot(snap=>{
      if(token !== modeToken) return;
      if(snap.metadata.hasPendingWrites) return;
      if(!snap.exists) return;
      const prev = loadOwnGuestBase() || defaultDB();
      const remote = normalizeDB(snap.data());
      const merged = mergeRemoteIntoLocal(prev, remote);
      merged.historialEscaneos = guestSessionScans;
      merged.historialBusquedas = guestSessionSearches;
      merged.historialInventario = guestSessionInventory;
      persistBlob(storageKey(), merged);
      if(currentModo === 'invitado'){ db = buildGuestDB(); rerenderCurrentView(); }
    }, ()=>{ /* ignorar */ });
    guestUnsubs.push(ownUnsub);

    // VENTAS COMPARTIDAS del INVITADO: los dispositivos invitados comparten su
    // PROPIA colección (stockferre_ventas_invitado), separada de la de manuales
    // y eléctricas. Así el invitado no se mezcla con el dueño, pero dos
    // invitados se ven al instante. Primero sube las ventas locales que no
    // tengan documento y luego escucha la colección.
    if(token !== modeToken) return; // si cambió de modo, NO abrir los listeners del invitado
    try{ backfillVentas('invitado'); }catch(e){ /* no bloquea */ }
    startVentasListener('invitado');
    // AJUSTE DE CUENTAS y GASTOS/PRÉSTAMOS del invitado (mismo modelo): lo
    // ajustado o registrado aquí se comparte solo entre dispositivos invitados.
    try{ backfillAjustes('invitado'); }catch(e){ /* no bloquea */ }
    try{ backfillGastosPrestamos('invitado'); }catch(e){ /* no bloquea */ }
    startAjustesListener('invitado');
    startGastosPrestamosListener('invitado');
  }catch(err){
    console.error('No se pudo conectar a Firebase en modo invitado', err);
    fbLastErrorCode = (err && err.code) || 'error';
    fbLastErrorMessage = ((err && err.message) || String(err)) +
      ' (proyecto: ' + fbProjectLabelForModo('invitado') + ' / catálogos: ambos)';
    setSyncStatus('error');
  }
}

/* -------------------------------------------------------------------------
   1b. FIREBASE (sincronización entre dispositivos — opcional)
   ------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------
   PROYECTOS DE FIREBASE SEPARADOS POR MODO (dos bases de datos distintas)
   -------------------------------------------------------------------------
   Cada modo vive en su PROPIO proyecto de Firebase, de modo que una mezcla
   accidental de datos es estructuralmente imposible (no existe la ruta que
   conecte un proyecto con otro):
     • 'manual'    -> app-perez-2    (solo Manuales)
     • 'electrico' -> app-ferreteria-bd73f (Eléctricas + TODA la base del invitado)
   El invitado LEE el catálogo de los dos proyectos y los junta en pantalla,
   pero sus ventas/gastos/finanzas se escriben en el proyecto 'electrico'.
   ------------------------------------------------------------------------- */
const FB_PROJECTS = {
  manual: {
    name: 'stockferre_manual',
    cfg: (typeof firebaseConfigManual !== 'undefined' && firebaseConfigManual) ? firebaseConfigManual : null
  },
  electrico: {
    name: 'stockferre_electrico',
    cfg: (typeof firebaseConfigElectrico !== 'undefined' && firebaseConfigElectrico) ? firebaseConfigElectrico : null
  }
};

// Proyecto al que pertenece cada modo/entidad.
function fbProjectKeyFor(modo){ return (modo === 'electrico' || modo === 'invitado') ? 'electrico' : 'manual'; }

// Configuración del proyecto de un modo (null si no está configurado).
function fbCfgFor(modo){
  const p = FB_PROJECTS[fbProjectKeyFor(modo)];
  return p ? p.cfg : null;
}

// Instancia de Firestore (app con nombre) del proyecto de UN modo concreto.
// 'invitado' apunta al proyecto donde vive su base propia (Eléctricas).
// Cada proyecto es una "app" aparte dentro del mismo SDK de Firebase.
function fsFor(modo){
  if(typeof firebase === 'undefined' || !firebase.apps) return null;
  const key = fbProjectKeyFor(modo);
  const p = FB_PROJECTS[key];
  if(!p || !p.cfg || !p.cfg.apiKey || !p.cfg.projectId) return null;
  let app = null;
  try{ app = firebase.apps.filter(a => a.name === p.name)[0]; }catch(e){ app = null; }
  try{
    let esNueva = false;
    if(!app){ app = firebase.initializeApp(p.cfg, p.name); esNueva = true; }
    const fsInst = app.firestore();
    // Debe llamarse ANTES de cualquier otra operación de esa instancia: ignora
    // los campos con valor undefined en vez de lanzar "invalid-argument".
    if(esNueva){ try{ fsInst.settings({ ignoreUndefinedProperties: true, merge: true, experimentalAutoDetectLongPolling: true }); }catch(e){ /* ya configurada */ } }
    return fsInst;
  }catch(e){
    console.error('Error preparando Firestore del proyecto ' + p.cfg.projectId, e);
    return null;
  }
}

// Marca de generación del último "Poner todo desde cero". Se guarda también
// en la nube: si un dueño reinicia TODO, cada dispositivo que abra la app ve
// una generación más nueva que la suya y se auto-limpia (así ningún navegador
// con datos viejos vuelve a subirlos y "resucita" lo borrado).
const RESET_GEN_KEY = 'stockferre_reset_gen_v1';

// Contador de generación de modo: se incrementa en CADA cambio de modo. Toda
// lectura async de Firebase captura el token al nacer y se anula sola si el
// usuario cambió de modo mientras esperaba (así un snapshot viejo de Manuales
// nunca puede fundirse dentro de la base de Eléctricas, ni al revés).
let modeToken = 0;

let fbReady = false;
let fbDocRef = null;
let fbUnsub = null;
let fbOtherUnsub = null; // suscripción al OTRO modo (mantiene su contraseña/datos en caché)
// Último código de error de Firebase (p.ej. 'resource-exhausted' cuando se
// agota la cuota gratis, o 'permission-denied'). El vigía lo usa para NO
// reintentar en bucle cuando el problema no se arregla reintentando.
let fbLastErrorCode = null;
// Último MENSAJE de error de Firebase (para mostrarlo en pantalla sin consola).
let fbLastErrorMessage = null;
// Instante del último intento de reconexión del vigía (para espaciarlos).
let fbLastAttempt = 0;

// --- RECUPERACIÓN AUTOMÁTICA DEL ERROR INTERNO DE FIRESTORE -------------------
// "FIRESTORE (x.y.z) INTERNAL ASSERTION FAILED: Unexpected state" significa que
// el SDK de Firestore quedó con su estado interno desordenado en ESTE navegador
// (conexión en tiempo real muerta: ventas que no llegan ni salen). Reintentar
// sobre la misma instancia no lo arregla, así que: 1) se cierra Firestore y se
// recarga la app (sin borrar nada: las escrituras pendientes quedan guardadas);
// 2) si vuelve a fallar enseguida, se entra en "modo seguro" 24 h (sin caché
// IndexedDB de Firestore; la app sigue guardando todo en su almacén local y
// re-subiendo lo que falte). Máximo 2 recargas por minuto: nunca hay bucle.
const FS_SEGURO_KEY = 'sf_modo_seguro_fs';
function fsEsAssertion(m){ return /INTERNAL ASSERTION FAILED/i.test(String(m || '')); }
function fsRecuperarAssertion(m){
  try{
    const ahora = Date.now();
    let reg = [];
    try{ reg = JSON.parse(sessionStorage.getItem('sf_assert_reg') || '[]').filter(t => ahora - t < 60000); }catch(e){ reg = []; }
    if(window.__fsRecuperando) return;
    if(reg.length >= 2){
      // Ya se recargó 2 veces en el último minuto: no se insiste.
      showDiagnostic('Firestore sigue fallando tras reiniciar la conexión.\n' +
        'Mensaje: ' + String(m || '').slice(0, 300) +
        '\nCierra las demás ventanas/pestañas de la app y vuelve a abrirla.');
      return;
    }
    window.__fsRecuperando = true;
    reg.push(ahora);
    try{ sessionStorage.setItem('sf_assert_reg', JSON.stringify(reg)); }catch(e){}
    if(reg.length >= 2){ try{ localStorage.setItem(FS_SEGURO_KEY, String(ahora)); }catch(e){} }
    showDiagnostic('Firestore se desordenó en este navegador (' + String(m || '').slice(0, 120) + ').\n' +
      (reg.length >= 2 ? 'Entrando en MODO SEGURO (sin caché offline de Firestore) y reiniciando…'
                       : 'Reiniciando la conexión automáticamente…') +
      '\nTus ventas locales no se pierden: se vuelven a subir solas.');
    const cerrar = [];
    try{
      (typeof firebase !== 'undefined' && firebase.apps ? firebase.apps : []).forEach(a => {
        try{ cerrar.push(Promise.resolve(a.firestore().terminate()).catch(()=>{})); }catch(e){}
      });
    }catch(e){}
    Promise.race([Promise.all(cerrar), new Promise(r => setTimeout(r, 1500))])
      .then(() => setTimeout(() => { try{ location.reload(); }catch(e){} }, 300));
  }catch(e){ /* la recuperación nunca debe romper la app */ }
}

// --- DIAGNÓSTICO EN PANTALLA -------------------------------------------------
// Muestra el error real (código y mensaje) en un recuadro fijo abajo, para poder
// leerlo desde el celular sin abrir la consola. Se toca para cerrarlo.
function showDiagnostic(msg){
  try{
    if(!document.body) return;
    let el = document.getElementById('fbDiagBox');
    if(!el){
      el = document.createElement('div');
      el.id = 'fbDiagBox';
      el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;' +
        'background:#7f1d1d;color:#fff;font:12px/1.4 monospace;padding:8px 10px;' +
        'white-space:pre-wrap;word-break:break-word;max-height:45vh;overflow:auto;' +
        'box-shadow:0 -2px 8px rgba(0,0,0,.4);cursor:pointer';
      el.addEventListener('click', function(){ el.remove(); });
      document.body.appendChild(el);
    }
    el.textContent = 'DIAGNÓSTICO (toca para cerrar)\n' + msg;
  }catch(e){ /* el diagnóstico nunca debe romper la app */ }
}
window.addEventListener('error', function(ev){
  try{
    // Errores al CARGAR una imagen/script/CSS llegan aquí (fase de captura del
    // recurso) sin mensaje: no son errores de JavaScript de la app.
    if(ev && !ev.message && ev.target && ev.target !== window) return;
    const m = ev && (ev.message || (ev.error && ev.error.message));
    if(!m) return;
    // "Script error." sin archivo ni línea = el navegador OCULTA el detalle de un
    // script de OTRO dominio cargado sin CORS. Los scripts de Firebase/OCR ahora
    // se cargan con crossorigin="anonymous", así que el mensaje real ya llega.
    if(/^Script error\.?$/i.test(String(m).trim()) && !ev.filename && !ev.lineno){
      console.warn('Script error (detalle oculto por el navegador: script de otro dominio)');
      return; // no se muestra: no dice nada útil y asusta
    }
    if(fsEsAssertion(m)){ fsRecuperarAssertion(m); return; }
    showDiagnostic('ERROR JS: ' + m + (ev.filename ? '\n' + ev.filename + ':' + ev.lineno : ''));
  }catch(e){}
});
window.addEventListener('unhandledrejection', function(ev){
  try{
    const r = ev && ev.reason;
    const m = r ? ((r.code ? r.code + ': ' : '') + (r.message || String(r))) : 'promesa rechazada';
    if(fsEsAssertion(m)){ fsRecuperarAssertion(m); return; }
    showDiagnostic('PROMESA RECHAZADA: ' + m);
  }catch(e){}
});

// Cada modo se guarda en un documento de Firestore distinto para que sean
// bases de datos completamente separadas dentro del mismo proyecto.
function firebaseDocId(){ return 'inventario_' + currentModo; }

function disconnectFirebase(){
  if(fbUnsub){ try{ fbUnsub(); }catch(e){ /* ignorar */ } fbUnsub = null; }
  if(fbOtherUnsub){ try{ fbOtherUnsub(); }catch(e){ /* ignorar */ } fbOtherUnsub = null; }
  stopStockListeners();
  stopVentasListeners();
  stopComprasListeners();
  stopAjustesListeners();
  stopGastosPrestamosListeners();
  Object.keys(fbWriteQueues).forEach(k => delete fbWriteQueues[k]);
  fbReady = false;
  fbDocRef = null;
}

// Traduce el código de error de Firebase a la causa real y qué hacer. Así el
// aviso rojo dice POR QUÉ falló en vez de un "falló al conectar" genérico.
function fbExplicarError(code){
  switch(code){
    case 'permission-denied':
      return 'las REGLAS de Firestore rechazan leer/escribir (el "modo de prueba" vence a los 30 días). Console de Firebase → Firestore → Reglas, en CADA proyecto.';
    case 'resource-exhausted':
      return 'se agotó la cuota diaria GRATIS de Firebase (se reinicia solo en unas horas).';
    case 'invalid-argument':
      return 'Firestore rechazó un dato: (a) documento de más de 1 MiB, (b) un campo undefined/NaN o un arreglo dentro de otro arreglo. El mensaje de abajo dice el documento y su tamaño.';
    case 'unavailable': case 'deadline-exceeded':
      return 'sin internet o red inestable; se reintenta solo.';
    case 'sdk-no-cargado':
      return 'el programa de Firebase no se descargó (sin internet al abrir o CDN bloqueado). Se reintenta solo.';
    case 'unauthenticated':
      return 'las reglas piden usuario autenticado y la app no inicia sesión.';
    case 'failed-precondition':
      return 'falta un índice o la persistencia offline choca con otra pestaña.';
    default:
      return 'ver el mensaje de abajo.';
  }
}

function setSyncStatus(status){
  if(status === 'synced'){ fbLastErrorCode = null; fbLastErrorMessage = null; } // conexión sana: se limpia el último error
  const el = document.getElementById('sidebarSyncStatus');
  if(!el) return;
  const labels = {
    local: '💾 Solo en este dispositivo',
    connecting: '🔄 Conectando a Firebase...',
    synced: '🔥 Sincronizado con Firebase',
    error: fbLastErrorCode === 'resource-exhausted'
      ? '⚠️ Cuota gratis de Firebase agotada (se reinicia en unas horas)'
      : '⚠️ Error de sincronización' + (fbLastErrorCode ? ' (' + fbLastErrorCode + ')' : '')
  };
  el.textContent = labels[status] || '';
  // En caso de error, deja en pantalla los datos exactos para poder diagnosticar
  // desde el celular (código, mensaje, proyecto y si el SDK llegó a cargar).
  if(status === 'error'){
    if(fsEsAssertion(fbLastErrorMessage)){ fsRecuperarAssertion(fbLastErrorMessage); return; }
    showDiagnostic('Firebase falló al conectar.\nCódigo: ' + (fbLastErrorCode || 'desconocido') +
      '\nCausa probable: ' + fbExplicarError(fbLastErrorCode) +
      (fbLastErrorMessage ? '\nMensaje: ' + fbLastErrorMessage : '') +
      '\nNavegador: ' + (navigator.onLine ? 'con internet' : 'SIN internet') +
      '\nProyectos: ' + [fbCfgFor('manual') && fbCfgFor('manual').projectId, fbCfgFor('electrico') && fbCfgFor('electrico').projectId].filter(Boolean).join(' + ') + (fbCfgFor('manual') || fbCfgFor('electrico') ? '' : '(sin config)') +
      '\nSDK cargado: ' + (typeof firebase !== 'undefined' ? 'sí' : 'NO') +
      '\nURL: ' + location.href);
  }
}

// Botón "Recibir y mandar actualizaciones": fuerza una sincronización con
// Firebase en este momento (baja los cambios de otros dispositivos y sube los
// de este). Si la sincronización estaba apagada, la enciende al presionarlo.
function manualSync(){
  setFirebaseToggle(true);
  setFirebaseToggleUI(true);
  // Este botón también fuerza el respaldo de INGRESOS que falten en la nube:
  // ignora la marca semanal del backfill para subir YA los que este
  // dispositivo tenga locales y todavía no estén en la colección.
  if(currentModo !== 'invitado') sfForceComprasBackfill = true;
  rearmarRespaldosPendientes(); // también ventas/gastos/productos que falten en la nube
  const btn = document.getElementById('btnManualSync');
  if(btn){ btn.disabled = true; btn.textContent = '🔄 Sincronizando…'; }
  const finish = ()=>{ if(btn){ btn.disabled = false; btn.textContent = '🔄 Recibir y mandar actualizaciones'; } };
  if(!fbConfigOk()){
    setFirebaseToggle(false);
    setFirebaseToggleUI(false);
    finish();
    toast('No hay sincronización configurada en este equipo', 'error');
    return;
  }
  if(typeof firebase === 'undefined'){
    finish();
    toast('No se pudo cargar Firebase (revisa tu conexión a internet)', 'error');
    return;
  }
  if(currentModo === 'invitado'){
    // El modo invitado avisa con setSyncStatus() al terminar de leer
    // el documento propio; se confirma cuando aparece "synced" o "error".
    connectGuestFirebase();
    const statusEl = document.getElementById('sidebarSyncStatus');
    const started = Date.now();
    const poll = setInterval(()=>{
      const txt = statusEl ? (statusEl.textContent || '') : '';
      if(txt.indexOf('Sincronizado') !== -1){
        clearInterval(poll);
        finish();
        toast('🔥 Actualizaciones recibidas y enviadas', 'success');
      }else if(txt.indexOf('Error') !== -1){
        clearInterval(poll);
        finish();
        toast('No se pudo sincronizar (revisa tu conexión a internet)', 'error');
      }else if(Date.now() - started > 8000){
        clearInterval(poll);
        finish();
      }
    }, 300);
    return;
  }
  connectFirebase().catch(()=>{ /* conecta vs no conecta; el estado se ve en setSyncStatus */ }).then(()=>{
    finish();
    if(fbReady) toast('🔥 Actualizaciones recibidas y enviadas', 'success');
    else toast('No se pudo sincronizar (revisa tu conexión a internet)', 'error');
  });
}

function rerenderCurrentView(){
  limpiarCaracteristicasManuales();
  const activeView = document.querySelector('.view.active');
  if(!activeView) return;
  const name = activeView.id.replace('view-', '');
  if(name === 'productos') renderProductos();
  if(name === 'categorias') renderCategorias();
  if(name === 'ventas') renderVentas();
  if(name === 'topventas') renderTopVentas();
  if(name === 'pedidos') renderPedidos();
  if(name === 'compras') renderCompras();
  if(name === 'finanzas') renderFinanzas();
  if(name === 'retiros') renderRetiros();
  if(name === 'deudas') renderDeudas();
  if(name === 'gastos') renderGastos();
  if(name === 'historial') renderHistorial();
  if(name === 'inventario') renderInventario();
  updateSidebarProductCount();
}

// Límite de tiempo para las esperas de Firebase dentro de connectFirebase:
// si la red está rara, ninguna lectura puede quedar colgada para siempre (eso
// era lo que dejaba la app pegada en "Conectando a Firebase..." sin recibir
// los cambios de los otros dispositivos).
function withTimeout(promise, ms){
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise(resolve => { timer = setTimeout(resolve, ms); })
  ]).finally(() => { if(timer) clearTimeout(timer); });
}

async function connectFirebase(){
  if(!firebaseToggleOn()){
    setSyncStatus('local'); // el usuario apagó la sincronización en este dispositivo
    return;
  }
  if(!fbConfigOk(currentModo)){
    setSyncStatus('local');
    return; // no configurado: la app sigue funcionando 100% local
  }
  if(typeof firebase === 'undefined'){
    console.warn('El SDK de Firebase no cargó (revisa tu conexión a internet)');
    fbLastErrorCode = 'sdk-no-cargado';
    fbLastErrorMessage = 'No se descargó el SDK de Firebase desde gstatic.com (CDN bloqueado o sin internet).';
    setSyncStatus('error');
    return;
  }
  // ¿La nube se reinició desde otro dispositivo? Este navegador se limpia SOLO
  // antes de fusionar o subir nada (evita resucitar datos ya borrados).
  if(await checkRemoteResetGen()) return;
  const token = modeToken; // si el usuario cambia de modo, todo lo de abajo se anula

  try{
    // Limpia cualquier conexión previa (para poder llamar connectFirebase()
    // de nuevo cuando el watchdog detecta un error): evita listeners duplicados
    // que aplicarían los cambios varias veces.
    if(fbUnsub){ try{ fbUnsub(); }catch(e){ /* ignorar */ } fbUnsub = null; }
    if(fbOtherUnsub){ try{ fbOtherUnsub(); }catch(e){ /* ignorar */ } fbOtherUnsub = null; }
    stopStockListeners();
    setSyncStatus('connecting');
    // PROYECTO PROPIO DEL MODO ACTUAL (Manuales y Eléctricas viven en bases
    // de datos distintas: cada uno habla solo con el suyo).
    const fbFirestore = fsFor(currentModo);
    if(!fbFirestore){ setSyncStatus('local'); return; }
    await withTimeout(enableOfflinePersistence(fbFirestore, fbProjectKeyFor(currentModo)), 5000);
    if(token !== modeToken) return; // cambió de modo durante la espera
    fbDocRef = fbFirestore.collection('stockferre').doc(firebaseDocId());
    fbReady = true;

    // IMPORTANTE: el listener del documento se activa AHORA MISMO, antes de
    // cualquier lectura. Así este dispositivo empieza a recibir los cambios
    // de los otros al instante, aunque la red esté lenta o una lectura tarde.
    const applySnapshot = (snap) => {
      if(token !== modeToken) return; // snapshot de un modo que ya no está activo
      if(!snap.exists) return;
      const prevVentas = (db.ventas || []).map(v => v.id);
      const remote = normalizeDB(snap.data());
      const merged = mergeRemoteIntoLocal(db, remote);
      merged.historialEscaneos = db.historialEscaneos;
      merged.historialBusquedas = db.historialBusquedas;
      merged.historialInventario = db.historialInventario;
      db = merged;
      try{ localStorage.removeItem('fs_esperar_nube_' + currentModo); }catch(e){}
      // Primera copia de la nube en un dispositivo que no es la PC maestra:
      // adopta el catálogo de la nube y habilita sus propias subidas.
      alinearCatalogoUnaVez(db, remote);
      persistLocalCache();
      rerenderCurrentView();
      notifyNewRemoteSales(prevVentas, merged.ventas); // avisa ventas hechas en otro dispositivo
      setSyncStatus('synced');
    };
    fbUnsub = fbDocRef.onSnapshot(snap=>{
      // Si este snapshot incluye una escritura propia todavía sin confirmar,
      // esperamos: el snapshot confirmado que llega después ya lo aplica.
      if(snap.metadata.hasPendingWrites) return;
      applySnapshot(snap);
    }, err=>{
      console.error('Error de sincronización Firebase', err);
      fbLastErrorCode = (err && err.code) || 'error';
      fbLastErrorMessage = ((err && err.message) || String(err)) +
        ' (proyecto: ' + fbProjectLabelForModo(currentModo) + ')';
      setSyncStatus('error');
    });

    // La conexión quedó activa: el estado ya no debe quedarse en "conectando".
    setSyncStatus('synced');

    // VELOCIDAD: ventas, ingresos, ajustes y gastos NO dependen del catálogo, así
    // que sus listeners se abren AHORA MISMO (antes esperaban a la lectura inicial
    // y a una cadena de respaldos de hasta 1-2 minutos: por eso Manuales tardaba
    // en recibir lo de otros dispositivos). Los respaldos pasan a segundo plano.
    startVentasListener(currentModo);
    startComprasListener(currentModo);
    startVaciadoIngresosListener(currentModo);
    startAjustesListener(currentModo);
    startGastosPrestamosListener(currentModo);

    // Lectura inicial: fusiona lo que haya en la nube con lo local (o sube la
    // semilla la primera vez). Con límite de tiempo: si la red tarda, el
    // listener de arriba sigue activo recibiendo los cambios igual.
    const snap = await withTimeout(fbDocRef.get(), 12000);
    if(token !== modeToken) return; // cambió de modo durante la lectura
    if(snap && snap.exists){
      applySnapshot(snap);
    }else if(snap && !snap.exists){
      // Primera vez: sube los datos locales como semilla inicial de la nube
      try{ localStorage.removeItem('fs_esperar_nube_' + currentModo); }catch(e){}
      const { historialEscaneos, historialBusquedas, historialInventario, ventas, ajustes, gastosPrestamos, compras, ...syncData } = db;
      try{ await withTimeout(fbDocRef.set(syncData), 12000); }catch(e){ /* el SDK reintenta */ }
    }

    // Mantiene también en caché el OTRO modo (Manuales ↔ Eléctricas). Así la
    // contraseña y los datos de ambos quedan listos en este dispositivo aunque
    // todavía no hayas entrado en ese modo. El listener entrega el estado
    // inicial por sí solo: ya no se espera una lectura aparte (8 s de espera).
    const otherModo = currentModo === 'manual' ? 'electrico' : 'manual';
    try{
      const otherFs = fsFor(otherModo);
      const otherRef = otherFs ? otherFs.collection('stockferre').doc('inventario_' + otherModo) : null;
      if(otherRef){
        fbOtherUnsub = otherRef.onSnapshot(snap=>{
          if(token !== modeToken) return;
          if(snap.metadata.hasPendingWrites) return;
          if(snap.exists) cacheRemoteModo(snap.data(), otherModo);
        }, ()=>{ /* ignorar */ });
      }
    }catch(err){ /* la caché del otro modo es opcional */ }

    // Stock atómico: se escucha YA (sin esperar a ningún respaldo) para recibir
    // el valor EXACTO de la nube apenas otro dispositivo registra algo.
    startStockListener(currentModo);
    startStockListener(otherModo);

    // RESPALDOS EN SEGUNDO PLANO (uno tras otro, sin bloquear nada): crean los
    // documentos que falten en la nube. Antes se esperaban ANTES de abrir los
    // listeners; ahora los listeners ya están activos y esto corre aparte.
    (async () => {
      const pasos = [
        () => ingresosActivos() ? reintentarProductosPendientes(currentModo) : null, // sin suich no sube nada
        () => ingresosActivos() ? reintentarProductosPendientes(currentModo === 'manual' ? 'electrico' : 'manual') : null,
        () => backfillProductos(currentModo),
        () => backfillProductos(otherModo),
        () => syncCaracteristicasCloud(currentModo),
        () => syncCaracteristicasCloud(otherModo),
        () => { assimilateCatalogFromCloud(currentModo); assimilateCatalogFromCloud(otherModo); },
        () => backfillVentas(currentModo),
        () => backfillCompras(currentModo),
        () => backfillAjustes(currentModo),
        () => backfillGastosPrestamos(currentModo)
      ];
      for(const paso of pasos){
        if(token !== modeToken) return; // cambió de modo: se abandona la cadena
        try{ await withTimeout(paso(), 15000); }catch(e){ /* no bloquea */ }
      }
    })().catch(()=>{ /* los respaldos nunca rompen la conexión */ });
  }catch(err){
    console.error('No se pudo conectar a Firebase', err);
    fbLastErrorCode = (err && err.code) || 'error';
    fbLastErrorMessage = ((err && err.message) || String(err)) +
      ' (proyecto: ' + fbProjectLabelForModo(currentModo) + ')';
    setSyncStatus('error');
  }
}

/* -------------------------------------------------------------------------
   VIGÍA DE SINCRONIZACIÓN: si se pierde la conexión o una escritura quedó
   fallando, la app se reconecta SOLA cada 12 segundos. Así los datos llegan
   a los otros dispositivos apenas vuelve la red, sin que el usuario tenga
   que apretar nada ni recargar la página.
   ------------------------------------------------------------------------- */
let fbWatchdogTimer = null;
let fbReconnecting = false;

function startSyncWatchdog(){
  stopSyncWatchdog();
  fbWatchdogTimer = setInterval(()=>{
    if(typeof firebase === 'undefined'){
      // El SDK no llegó a cargar (sin internet al abrir). Antes la app quedaba así
      // hasta recargar la página: ahora lo vuelve a pedir cuando hay conexión.
      if(navigator.onLine !== false) reintentarCargarFirebaseSDK();
      return;
    }
    if(!fbConfigOk() || !firebaseToggleOn()) return;
    if(fbReconnecting) return;
    const stEl = document.getElementById('sidebarSyncStatus');
    const statusTxt = stEl ? (stEl.textContent || '') : '';
    const looksError = statusTxt.indexOf('Error') !== -1 || statusTxt.indexOf('Cuota') !== -1;
    if(!fbReady || looksError){
      // Si el problema NO se arregla reintentando (cuota gratis agotada o
      // permiso denegado), no tiene sentido reconectar cada 12 s: cada intento
      // dispara lecturas y empeora el agotamiento. Se espera 10 minutos.
      const noSeArreglaReintentando = fbLastErrorCode === 'resource-exhausted' ||
                                      fbLastErrorCode === 'permission-denied';
      if(noSeArreglaReintentando && (Date.now() - fbLastAttempt) < 600000) return;
      if(fsEsAssertion(fbLastErrorMessage)) return; // Firestore roto: lo maneja fsRecuperarAssertion
      fbLastAttempt = Date.now();
      fbReconnecting = true;
      setTimeout(()=>{ fbReconnecting = false; }, 8000);
      if(currentModo === 'invitado'){
        try{ connectGuestFirebase(); }catch(err){ /* ya avisa con setSyncStatus */ }
      }else{
        connectFirebase().catch(()=>{ /* ya avisa con setSyncStatus */ });
      }
    }
  }, 12000);
}

// Los respaldos de ventas / gastos / productos hacia la nube corren UNA vez por
// dominio (para no gastar lecturas). Si una venta se hizo mientras Firebase no
// estaba disponible (SDK sin cargar por abrir sin internet), esa venta quedaba
// solo en el dispositivo para siempre. Esto vuelve a habilitar el respaldo: solo
// SUBE lo que falta (no borra nada) y respeta los borrados.
async function rearmarRespaldosPendientes(){
  try{
    const m = currentModo;
    await kvSet('fs_backfill_ventas_' + m, '');
    await kvSet('fs_backfill_gastos_' + m, '');
    if(m !== 'invitado') await kvSet('fs_backfill_prod_' + m, '');
  }catch(e){ /* no bloquea */ }
}

let fbSdkRetryAt = 0;
function reintentarCargarFirebaseSDK(){
  if(typeof firebase !== 'undefined') return;
  if(Date.now() - fbSdkRetryAt < 30000) return;
  fbSdkRetryAt = Date.now();
  const cargar = src => new Promise((ok, no) => {
    const el = document.createElement('script');
    el.crossOrigin = 'anonymous';
    el.src = src;
    el.onload = ok;
    el.onerror = () => no(new Error('no se pudo cargar ' + src));
    document.head.appendChild(el);
  });
  cargar('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js')
    .then(() => cargar('https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-compat.js'))
    .then(() => {
      const el = document.getElementById('fbDiagBox'); if(el) el.remove();
      // El SDK acaba de llegar tras un arranque sin conexión: lo hecho mientras tanto
      // se respalda en la nube (antes quedaba solo en este dispositivo).
      rearmarRespaldosPendientes().then(() => {
        if(currentModo === 'invitado') connectGuestFirebase(); else connectFirebase();
      });
    })
    .catch(() => { /* sigue sin internet: se reintenta en 30 s */ });
}

function stopSyncWatchdog(){
  if(fbWatchdogTimer){ clearInterval(fbWatchdogTimer); fbWatchdogTimer = null; }
}

// Guarda en LocalStorage los datos de UN modo recibidos de Firebase,
// conservando los historiales locales de ese modo.
function cacheRemoteModo(data, modo){
  try{
    const prev = loadModoDB(modo);
    const remote = normalizeDB(data);
    const merged = mergeRemoteIntoLocal(prev, remote);
    merged.historialEscaneos = prev.historialEscaneos;
    merged.historialBusquedas = prev.historialBusquedas;
    merged.historialInventario = prev.historialInventario;
    persistBlob('stockferre_catalogo_v1_' + modo, merged);
  }catch(e){ /* ignorar */ }
}



/* -------------------------------------------------------------------------
   1c. STOCK EN LA NUBE: UN DOCUMENTO POR PRODUCTO + INCREMENTOS ATÓMICOS
   -------------------------------------------------------------------------
   EL PROBLEMA que arregla esto:
   Antes, TODO (incluido el stock de cada producto) se guardaba en UN solo
   documento de Firestore (stockferre/inventario_<modo>). Eso producía los
   fallos que viste al registrar el inventario:
     • Si DOS celulares registraban cantidades casi al mismo tiempo, el que
       escribía al final PISABA al otro (se perdía un registro). Por eso a
       veces "aparecía en el historial" pero el stock no quedaba.
     • Si la red fallaba un instante, la escritura completa se perdía en la
       nube (pero quedaba en el historial local de ese celular).
     • Al recargar, cada celular mezclaba su copia vieja con la nube con
       marcas de tiempo, y quedaban valores distintos (3 vs 4).

   LA SOLUCIÓN:
   • Cada producto tiene SU PROPIO documento en la colección
     "stockferre_productos_<modo>". Esos documentos son pequeños y nunca
     chocan entre sí.
   • Los cambios de stock se aplican con FieldValue.increment() DENTRO de
     Firestore: si dos celulares suman +1 a la vez, Firestore suma +1 y +1
     (nunca se pierde un registro).
   • La persistencia offline guarda las escrituras pendientes y las reenvía
     cuando vuelve la conexión (ya no se pierde un registro por un cortón).
   • Este celular ESCUCHA la colección (onSnapshot) y corrige su stock local
     con el valor exacto que tiene la nube, así todos los dispositivos
     terminan mostrando lo mismo.
   ------------------------------------------------------------------------- */

// ¿Firebase está configurado y listo para escribir? (por proyecto: cada modo
// consulta la configuración de SU proyecto; sin argumento = el modo actual).
function fbConfigOk(modo){
  const cfg = fbCfgFor(modo === undefined ? currentModo : modo);
  return !!(cfg && cfg.apiKey && cfg.projectId &&
    typeof firebase !== 'undefined' && firebase.firestore);
}

function fbFirestoreOrNull(modo){
  const m = modo || currentModo;
  if(!fbConfigOk(m) || !firebaseToggleOn()) return null;
  try{
    const fs = fsFor(m);
    if(!fs) return null;
    // Red de seguridad: activa la persistencia offline también por esta vía
    // (por si se escribe stock antes de que termine connectFirebase). La
    // función es idempotente, así que no duplica nada.
    enableOfflinePersistence(fs, fbProjectKeyFor(m));
    return fs;
  }catch(e){ console.error('Error preparando Firestore', e); return null; }
}

// Nombre del proyecto de Firebase para los mensajes de error: así el
// diagnóstico dice CUÁL de los dos proyectos falló (las reglas de seguridad
// se publican por proyecto y es fácil dejar una sin publicar).
function fbProjectLabel(ref){
  try{ return ref.firestore.app.options.projectId || ref.firestore.app.name; }
  catch(e){ return '?'; }
}
function fbProjectLabelForModo(modo){
  try{
    const fs = fsFor(modo === undefined ? currentModo : modo);
    if(fs) return fs.app.options.projectId || fs.app.name;
  }catch(e){}
  return modo === undefined ? currentModo : modo;
}

// Colección de documentos por producto del modo dado (o del modo actual).
// Usa SIEMPRE el proyecto del modo indicado (Manuales y Eléctricas son bases
// de datos distintas).
function fbProductsCol(modo){
  const fs = fbFirestoreOrNull(modo);
  return fs ? fs.collection('stockferre_productos_' + (modo || currentModo)) : null;
}

// Datos que se guardan en el documento del producto.
function productoDocData(p){
  const d = {
    id: p.id,
    codigo: p.codigo || '',
    nombre: p.nombre || '',
    marca: p.marca || '',
    categoria: p.categoria || '',
    codigoBarras: p.codigoBarras || '',
    precioCompra: Number(p.precioCompra) || 0,
    precioMarca: Number(p.precioMarca) || 0,
    precioVenta: Number(p.precioVenta) || 0,
    stock: Number(p.stock) || 0,
    stockMin: Number(p.stockMin) || 0,
    _updatedAt: typeof p._updatedAt === 'number' ? p._updatedAt : Date.now()
  };
  // Características: SOLO Eléctricas. Manuales ya no las usa ni las sube.
  if(esProductoElectrico(p)) d.caracteristicas = String(p.caracteristicas || '');
  // Fecha del primer registro (para el distintivo NUEVO): solo si el producto la tiene.
  if(p.fechaRegistro) d.fechaRegistro = p.fechaRegistro;
  // Marca de la última edición MANUAL de las características (si existe).
  if(esProductoElectrico(p) && typeof p._carAt === 'number' && p._carAt > 0) d._carAt = p._carAt;
  // Precio distribuidor y descuento (Manuales): solo si el producto los tiene.
  if(p.precioDistribuidor !== undefined && p.precioDistribuidor !== null && !isNaN(Number(p.precioDistribuidor))) d.precioDistribuidor = Number(p.precioDistribuidor);
  if(p.descuento !== undefined && p.descuento !== null && !isNaN(Number(p.descuento))) d.descuento = Number(p.descuento);
  return d;
}

// Crea (si no existe) el documento del producto SIN tocar su stock: el stock
// solo se modifica con incrementos atómicos para no pisar a otro dispositivo.
async function ensureProductoDoc(p, modo, opts){
  const crear = !!(opts && opts.crear); // producto nuevo creado desde Ingresos
  if(!subidaCatalogoPermitida() && !crear) return false;
  const col = fbProductsCol(modo);
  if(!col || !p || !p.id) return false;
  try{
    const data = productoDocData(p);
    delete data.stock; // el stock se maneja con incrementos, no con reemplazo
    await col.doc(p.id).set(data, { merge: true });
    return true;
  }catch(e){ console.error('Error creando documento del producto en la nube', e); return false; }
}

// Aplica un cambio ATÓMICO de stock en la nube (suma o resta). Esto es lo que
// evita que dos celulares se pisen: Firestore suma la cantidad sobre el valor
// actual que tenga en ese momento, así que ningún registro se pierde.
async function applyStockDelta(p, delta, modo, opts){
  const col = fbProductsCol(modo);
  if(!col || !p || !p.id) return;
  delta = Number(delta) || 0;
  if(delta === 0) return;
  // _stockAt == _updatedAt marca este cambio como "SOLO stock": los demás
  // dispositivos suben la cantidad pero no copian datos del producto.
  const ahora = Date.now();
  try{
    await col.doc(p.id).update({
      stock: firebase.firestore.FieldValue.increment(delta),
      _updatedAt: ahora,
      _stockAt: ahora
    });
  }catch(err){
    if(err && err.code === 'not-found'){
      // Producto creado antes de esta actualización: se crea su documento
      // primero y luego se aplica el incremento sobre el stock de la nube.
      await ensureProductoDoc(p, modo, opts);
      try{
        await col.doc(p.id).update({
          stock: firebase.firestore.FieldValue.increment(delta),
          _updatedAt: ahora,
          _stockAt: ahora
        });
      }catch(e2){ console.error('Error incrementando stock tras crear documento', e2); }
    }else{
      // Con la persistencia offline, un fallo transitorio de red se reenvía
      // solo; si falla por otra razón, este celular conserva su valor local.
      console.error('Error aplicando cambio de stock en la nube', err);
    }
  }
}

// Guarda el stock EXACTO de un producto (para correcciones manuales o CSV).
// Se usa solo cuando el usuario dice explícitamente "este es el stock real".
async function applyStockAbsolute(p, value, modo){
  const col = fbProductsCol(modo);
  if(!col || !p || !p.id) return;
  const data = productoDocData(p);
  data.stock = Number(value) || 0;
  data._updatedAt = Date.now();
  try{
    await col.doc(p.id).set(data, { merge: true });
  }catch(e){ console.error('Error guardando stock exacto en la nube', e); }
}

// PRODUCTOS NUEVOS PENDIENTES DE SUBIR: si un producto nuevo (creado desde Ingresos)
// no pudo subirse a la nube (sincronización apagada, SDK sin cargar, error o falta
// de internet), su id queda anotado aquí y se reintenta solo en la próxima conexión.
// Antes el fallo solo salía en la consola y el producto quedaba únicamente en el
// dispositivo que lo registró.
const PEND_PROD_KEY = 'fs_pend_prod_';
function pendProdLeer(modo){
  try{ return JSON.parse(localStorage.getItem(PEND_PROD_KEY + modo) || '[]') || []; }catch(e){ return []; }
}
function pendProdGuardar(modo, arr){
  try{
    if(arr.length) localStorage.setItem(PEND_PROD_KEY + modo, JSON.stringify(arr));
    else localStorage.removeItem(PEND_PROD_KEY + modo);
  }catch(e){ /* ignorar */ }
}
function pendProdAgregar(modo, id){
  const arr = pendProdLeer(modo);
  if(arr.indexOf(id) === -1){ arr.push(id); pendProdGuardar(modo, arr); }
}
function pendProdQuitar(modo, id){
  const arr = pendProdLeer(modo);
  const i = arr.indexOf(id);
  if(i > -1){ arr.splice(i, 1); pendProdGuardar(modo, arr); }
}

// Reintenta subir los productos nuevos que quedaron pendientes. Si el documento ya
// existe en la nube NO se toca (así no pisa el stock que otros dispositivos hayan
// sumado); si no existe, se crea con los datos y el stock locales.
async function reintentarProductosPendientes(modo){
  const arr = pendProdLeer(modo);
  if(!arr.length) return;
  const col = fbProductsCol(modo);
  if(!col) return;
  const local = modo === currentModo ? db : loadModoDB(modo);
  for(const id of arr.slice()){
    const p = (local.productos || []).find(x => x && x.id === id);
    if(!p){ pendProdQuitar(modo, id); continue; } // ya no existe en este dispositivo
    try{
      const ref = col.doc(id);
      const snap = await ref.get();
      if(!snap.exists) await ref.set(productoDocData(p), { merge: true });
      pendProdQuitar(modo, id);
    }catch(e){ /* se reintenta en la próxima conexión */ }
  }
}

// Guarda (crea o actualiza) el documento completo de un producto.
// Devuelve true si se envió bien. Los productos NUEVOS (crear) que no se puedan
// subir quedan anotados como pendientes y se reintentan solos.
async function syncProductoDoc(p, modo, opts){
  // opts.crear = producto NUEVO registrado desde Ingresos: cualquier dueño (PC madre
  // o no) puede crearlo en la nube (con su código y marca). Editar productos que ya
  // existen sigue siendo solo de la PC madre.
  const crear = !!(opts && opts.crear);
  if(!subidaCatalogoPermitida() && !crear) return false;
  const m = modo || currentModo;
  const col = fbProductsCol(modo);
  if(!col || !p || !p.id){
    if(crear && p && p.id) pendProdAgregar(m, p.id); // sin sincronización por ahora: se reintenta luego
    return false;
  }
  const data = productoDocData(p);
  // Un dispositivo que no es la maestra nunca pisa código/marca en la nube
  // (merge: true deja esos campos intactos si no se mandan).
  if(!esMaestro() && !crear){ delete data.codigo; delete data.marca; }
  if(crear) pendProdAgregar(m, p.id); // se quita al confirmarse la subida
  try{
    await col.doc(p.id).set(data, { merge: true });
    if(crear) pendProdQuitar(m, p.id);
    return true;
  }catch(e){
    console.error('Error sincronizando producto en la nube', e);
    if(crear) toast('El producto nuevo se guardó aquí pero aún no subió a la nube; se reintentará solo.', 'warning');
    return false;
  }
}

async function deleteProductoDoc(p, modo){
  if(!esMaestro()) return;
  const col = fbProductsCol(modo);
  if(!col || !p || !p.id) return;
  try{
    await col.doc(p.id).delete();
  }catch(e){ console.error('Error borrando producto de la nube', e); }
}

/* -------------------------------------------------------------------------
   VENTAS COMPARTIDAS: UNA VENTA = UN DOCUMENTO (MODELO IDÉNTICO AL DEL STOCK)
   -------------------------------------------------------------------------
   El problema que arregla esto:
   Antes, TODAS las ventas vivían dentro del documento grande de cada modo.
   Eso hacía que:
     • Una venta hecha en el CELULAR como "Invitado" se guardara en la base
       AISLADA del invitado y nunca llegara a la compu del dueño.
     • El celular se quedara en "Conectando a Firebase..." porque el documento
       del invitado tardaba/hangueaba y el estado no avanzaba.
   La solución (igual que el stock):
   • Cada venta es SU PROPIO documento en una colección SEPARADA por dominio:
       "stockferre_ventas_invitado", "stockferre_ventas_manual" y
       "stockferre_ventas_electrico".
   • Los TRES dominios están separados: las ventas de INVITADOS no se mezclan
     con las de MANUALES ni con las de ELÉCTRICAS. Pero dentro de cada dominio
     TODOS los dispositivos comparten y se actualizan al instante: un invitado
     en el celular ve las ventas de otros invitados, y manuales/eléctricas
     hacen lo mismo entre sus propios dispositivos.
   • Al registrar una venta se sube su documento a la colección de SU dominio;
     al borrarla se borra su documento. Ningún dispositivo puede "resucitar"
     una venta borrada.
   • Todos escuchan la colección de su dominio (onSnapshot) y corrigen su
     lista local al instante, igual que con el stock.
   ------------------------------------------------------------------------- */

function fbVentasCol(modo){
  const fs = fbFirestoreOrNull(modo);
  return fs ? fs.collection('stockferre_ventas_' + (modo || currentModo)) : null;
}

function ventaDocData(v){
  return {
    id: v.id,
    codigo: v.codigo || '',
    nombre: v.nombre || '',
    cantidad: Number(v.cantidad) || 0,
    precioUnitario: Number(v.precioUnitario) || 0,
    total: Number(v.total) || 0,
    metodoPago: v.metodoPago || '',
    qrPersona: v.qrPersona || '',
    efectivoMonto: Number(v.efectivoMonto) || 0,
    qrMonto: Number(v.qrMonto) || 0,
    fecha: v.fecha || todayISO(),
    modoOrigin: v.modoOrigin || '',
    _ts: Date.now()
  };
}

// Sube (crea o actualiza) el documento de UNA venta. Si no hay conexión, la
// persistencia offline lo reenvía solo cuando vuelva la red (como el stock).
async function syncVentaDoc(v, modo){
  const col = fbVentasCol(modo);
  if(!col || !v || !v.id) return;
  try{
    await col.doc(String(v.id)).set(ventaDocData(v));
  }catch(e){ console.error('Error subiendo venta a la nube', e); }
}

async function syncVentaDocs(list, modo){
  const col = fbVentasCol(modo);
  if(!col || !list || !list.length) return;
  try{
    const fs = col.firestore;
    for(let i = 0; i < list.length; i += 450){
      const batch = fs.batch();
      list.slice(i, i + 450).forEach(v => {
        if(v && v.id) batch.set(col.doc(String(v.id)), ventaDocData(v));
      });
      await batch.commit();
    }
  }catch(e){ console.error('Error subiendo ventas a la nube', e); }
}

async function deleteVentaDocs(ids, modo){
  const col = fbVentasCol(modo);
  if(!col || !ids || !ids.length) return;
  try{
    const fs = col.firestore;
    for(let i = 0; i < ids.length; i += 450){
      const batch = fs.batch();
      ids.slice(i, i + 450).forEach(id => {
        if(id) batch.delete(col.doc(String(id)));
      });
      await batch.commit();
    }
  }catch(e){ console.error('Error borrando ventas de la nube', e); }
}

// Sube a la colección del dominio las ventas locales que todavía no tienen
// documento en la nube (por ejemplo, todo el historial que ya existía antes
// de este arreglo). Es idempotente: solo crea las que faltan.
async function backfillVentas(modo){
  const col = fbVentasCol(modo);
  if(!col) return;
  // Una sola vez por dominio: releer TODA la colección de ventas en cada
  // apertura también quema el cupo de lecturas (una lectura por venta).
  const markKey = 'fs_backfill_ventas_' + (modo || currentModo);
  let done = false;
  try{ done = await kvGet(markKey) === '1'; }catch(e){}
  if(done) return;
  const arr = (db.ventas || []);
  if(!arr.length){
    try{ await kvSet(markKey, '1'); }catch(e){}
    return;
  }
  try{
    const snap = await col.get();
    const existing = new Set(snap.docs.map(d => d.id));
    // Una venta borrada (tumba) NO se vuelve a subir: así un respaldo forzado no resucita borrados.
    const tbsV = (db.tombstones || {}).ventas || {};
    const missing = arr.filter(v => v && v.id && !existing.has(String(v.id)) && !tbsV[String(v.id)]);
    if(missing.length){
      await syncVentaDocs(missing, modo);
    }
    try{ await kvSet(markKey, '1'); }catch(e){}
  }catch(e){ if(e && e.code !== 'permission-denied') console.error('Error respaldando ventas en la nube', e); }
}

// Escucha la colección del dominio (invitado/manual/electrico) y corrige la
// lista local de ventas con lo que hay en la nube: las ventas de OTROS
// dispositivos del MISMO dominio aparecen al instante, y las que se borraron
// en otro lado desaparecen. Los dominios no se mezclan entre sí.
const ventasStoreCache = {}; // copia de la lista mientras se actualiza
let fbVentasUnsub = null;

function startVentasListener(modo){
  if(modo && modo !== currentModo) return; // listener de OTRO dominio: jamás mezclar ventas
  const col = fbVentasCol(modo);
  if(!col) return;
  if(fbVentasUnsub){ try{ fbVentasUnsub(); }catch(e){ /* ignorar */ } }
  ventasStoreCache.list = null;
  let timer = null, changed = false;
  const tokenListener = modeToken;
  const modoListener = modo || currentModo;
  const vigente = () => tokenListener === modeToken && currentModo === modoListener;

  const flush = () => {
    if(!vigente()){ changed = false; ventasStoreCache.list = null; return; }
    if(!changed) return;
    changed = false;
    const store = ventasStoreCache.list;
    ventasStoreCache.list = null;
    if(!store) return;
    try{
      // Ordena de la más nueva a la más vieja para que la lista se vea igual
      // tras recibir ventas de otros dispositivos (las nuevas van arriba).
      db.ventas = store.sort((a,b)=> String(b.fecha || '').localeCompare(String(a.fecha || '')));
      persistLocalCache();
    }catch(e){ console.error('Error guardando ventas local', e); }
    rerenderCurrentView();
  };

  fbVentasUnsub = col.onSnapshot(snap => {
    if(!vigente()) return; // snapshot de un dominio que ya no está activo
    snap.docChanges().forEach(ch => {
      if(ch.doc.metadata.hasPendingWrites) return; // espera a que la nube confirme lo propio
      if(ch.type === 'removed'){
        // Alguien borró la venta: desaparece también aquí (y no vuelve más).
        if(ventasStoreCache.list === null){
          try{ ventasStoreCache.list = (db.ventas || []).slice(); }catch(e){ return; }
        }
        const i = ventasStoreCache.list.findIndex(v => v && String(v.id) === String(ch.doc.id));
        if(i !== -1){ ventasStoreCache.list.splice(i, 1); changed = true; }
        return;
      }
      const data = ch.doc.data();
      if(!data || !data.id) return;
      if(ventasStoreCache.list === null){
        try{ ventasStoreCache.list = (db.ventas || []).slice(); }catch(e){ return; }
      }
      const i = ventasStoreCache.list.findIndex(v => v && String(v.id) === String(data.id));
      if(i !== -1){
        ventasStoreCache.list[i] = Object.assign({}, ventasStoreCache.list[i], data);
      }else{
        ventasStoreCache.list.push(data);
      }
      changed = true;
    });
    if(changed){
      if(timer) clearTimeout(timer);
      timer = setTimeout(()=>{ timer = null; flush(); }, 60);
    }
  }, err => {
    console.error('Error escuchando las ventas compartidas', err);
  });
}

function stopVentasListeners(){
  if(fbVentasUnsub){ try{ fbVentasUnsub(); }catch(e){ /* ignorar */ } fbVentasUnsub = null; }
  ventasStoreCache.list = null;
}

/* -------------------------------------------------------------------------
   INGRESOS (COMPRAS) DEL DUEÑO: UN INGRESO = UN DOCUMENTO POR MODO
   Mismo modelo que productos y ventas. Los ingresos ANTES viajaban DENTRO del
   documento grande inventario_<modo>, que se reescribe COMPLETO en cada
   guardado: cualquier dispositivo que escribía con la lista de ingresos vacía
   (antes de recibir la copia de los demás) los borraba de la nube para todos
   — por eso los ingresos de Eléctricas se veían solo en la PC donde se
   registraron. Ahora:
   • Cada ingreso es SU PROPIO documento chico en "stockferre_compras_<modo>":
     nada lo pisa, no hay carreras de escritura completa.
   • Al registrar un ingreso se sube al instante (syncCompraDoc).
   • Todos los dispositivos escuchan SU colección por modo (onSnapshot) y los
     ingresos de otros aparecen al momento; los borrados desaparecen.
   • backfillCompras sube a la nube los ingresos locales que falten (el
     historial viejo y los registrados con la sincronización apagada).
   ------------------------------------------------------------------------- */

function fbComprasCol(modo){
  const fs = fbFirestoreOrNull(modo);
  return fs ? fs.collection('stockferre_compras_' + (modo || currentModo)) : null;
}

function compraDocData(c){
  const d = {
    id: c.id,
    codigo: c.codigo || '',
    nombre: c.nombre || '',
    cantidad: Number(c.cantidad) || 0,
    precioUnitario: Number(c.precioUnitario) || 0, // = PRECIO DE COMPRA (ya con descuento)
    total: Number(c.total) || 0,
    metodoPago: c.metodoPago || '',
    fecha: c.fecha || todayISO(),
    proveedor: c.proveedor || '',
    observaciones: c.observaciones || '',
    productoId: c.productoId || null,
    _ts: Date.now()
  };
  if(c.marca) d.marca = String(c.marca); // marca del producto en ese ingreso
  // Precio del distribuidor y descuento (%): solo si el ingreso los tiene
  // (los ingresos viejos no los tenían y no se inventan).
  if(c.precioDistribuidor !== undefined && c.precioDistribuidor !== null && !isNaN(Number(c.precioDistribuidor))){
    d.precioDistribuidor = Number(c.precioDistribuidor);
  }
  if(c.descuento !== undefined && c.descuento !== null && !isNaN(Number(c.descuento))){
    d.descuento = Number(c.descuento);
  }
  // Precio de venta vigente al registrar el ingreso (solo Manuales; los ingresos
  // anteriores no lo tienen y NO se inventa: el historial muestra "—").
  if(c.precioVenta !== undefined && c.precioVenta !== null && c.precioVenta !== '' && !isNaN(Number(c.precioVenta))){
    d.precioVenta = Number(c.precioVenta);
  }
  return d;
}

// COLA DE INGRESOS PENDIENTES: todo ingreso se anota aquí ANTES de subirlo y solo
// se quita cuando Firebase CONFIRMA que lo recibió. Si recargas la página (o se
// cae el internet) antes de la confirmación, al volver a abrir la app el ingreso
// sigue visible y se reenvía solo. Así nunca se pierde un ingreso.
const COMPRAS_PEND_KEY = 'fs_compras_pend_';
// Ingresos confirmados y registrados en ESTA sesión de la página (desde que se abrió/recargó).
// Solo esos se reintentan solos (corte de internet con el suich encendido). Los que
// sobrevivieron a una recarga NUNCA suben solos: se pregunta (Subir / Descartar).
const comprasSesionIds = new Set();
function comprasPendLeer(modo){
  try{ const a = JSON.parse(localStorage.getItem(COMPRAS_PEND_KEY + (modo || currentModo)) || '[]'); return Array.isArray(a) ? a : []; }
  catch(e){ return []; }
}
function comprasPendGuardar(modo, arr){
  try{
    const k = COMPRAS_PEND_KEY + (modo || currentModo);
    if(arr && arr.length) localStorage.setItem(k, JSON.stringify(arr)); else localStorage.removeItem(k);
  }catch(e){}
}
function comprasPendAgregar(lista, modo){
  const m = modo || currentModo;
  const ids = new Set(lista.map(c => String(c.id)));
  const a = comprasPendLeer(m).filter(x => x && !ids.has(String(x.id)));
  comprasPendGuardar(m, a.concat(lista));
}
function comprasPendQuitar(ids, modo){
  const m = modo || currentModo;
  const set = new Set((Array.isArray(ids) ? ids : [ids]).map(String));
  comprasPendGuardar(m, comprasPendLeer(m).filter(x => x && !set.has(String(x.id))));
}

// Sube (crea o actualiza) el documento de UN ingreso. Devuelve true solo cuando
// Firebase confirmó que lo guardó.
async function syncCompraDoc(c, modo){
  const m = modo || currentModo;
  if(!c || !c.id) return false;
  comprasSesionIds.add(String(c.id));
  comprasPendAgregar([c], m); // primero se anota en este dispositivo (se borra al confirmar Firebase)
  const col = fbComprasCol(m);
  if(!col) return false; // sin conexión por ahora: queda pendiente y se reintenta
  try{
    await col.doc(String(c.id)).set(compraDocData(c));
    comprasPendQuitar(c.id, m);
    return true;
  }catch(e){
    console.error('Error subiendo ingreso a la nube', e);
    try{ toast('El ingreso NO subió a Firebase (' + ((e && e.code) || 'error') + '). Quedó guardado aquí y se reintenta solo. Si dice permission-denied, revisa las reglas de Firestore.', 'error'); }catch(_){}
    return false;
  }
}

// Reenvía a Firebase los ingresos que quedaron pendientes (recarga, sin internet, error).
async function reintentarComprasPendientes(modo){
  const m = modo || currentModo;
  // Sin suich encendido no sube nada; y solo reintenta lo registrado en esta sesión.
  if(!ingresosActivos()) return;
  const pend = comprasPendLeer(m).filter(c => c && c.id && comprasSesionIds.has(String(c.id)));
  if(!pend.length) return;
  const ok = await syncCompraDocs(pend, m);
  if(ok){ try{ toast(pend.length + ' ingreso(s) pendiente(s) se subieron a Firebase', 'success'); }catch(_){} }
}

async function syncCompraDocs(list, modo){
  const m = modo || currentModo;
  list = (list || []).filter(c => c && c.id);
  if(!list.length) return false;
  list.forEach(c => comprasSesionIds.add(String(c.id)));
  comprasPendAgregar(list, m);
  const col = fbComprasCol(m);
  if(!col) return false;
  try{
    const fs = col.firestore;
    for(let i = 0; i < list.length; i += 450){
      const trozo = list.slice(i, i + 450);
      const batch = fs.batch();
      trozo.forEach(c => batch.set(col.doc(String(c.id)), compraDocData(c)));
      await batch.commit();
      comprasPendQuitar(trozo.map(c => c.id), m);
    }
    return true;
  }catch(e){
    console.error('Error subiendo ingresos a la nube', e);
    try{ toast('Los ingresos NO subieron a Firebase (' + ((e && e.code) || 'error') + '). Quedaron guardados aquí y se reintentan solos.', 'error'); }catch(_){}
    return false;
  }
}

async function deleteCompraDocs(ids, modo){
  const col = fbComprasCol(modo);
  if(!col || !ids || !ids.length) return;
  try{
    const fs = col.firestore;
    for(let i = 0; i < ids.length; i += 450){
      const batch = fs.batch();
      ids.slice(i, i + 450).forEach(id => {
        if(id) batch.delete(col.doc(String(id)));
      });
      await batch.commit();
    }
  }catch(e){ console.error('Error borrando ingresos de la nube', e); }
}

/* -------------------------------------------------------------------------
   SUICH DE INGRESOS (por dispositivo) + VACIADO COMPARTIDO
   -------------------------------------------------------------------------
   Encendido: este dispositivo puede registrar ingresos (uno por uno, Excel, PDF),
   borrarlos/vaciar el historial y respaldar los suyos en la nube.
   Apagado: NO registra ni borra ingresos y NUNCA sube sus copias locales a la nube
   (así un dispositivo con datos viejos no puede "resucitar" ingresos ya eliminados).
   (Es el mismo suich que "PC principal".)
   Al VACIAR el historial se deja una marca en la nube; cada dispositivo que la ve
   quita de su copia local todo ingreso que ya no exista en la nube.
   ------------------------------------------------------------------------- */
// SUICH ÚNICO: "INGRESOS / PC principal". Un solo interruptor (en la ventana de
// Ingresos) que reúne las dos funciones de antes:
//   • Ingresos: registrar/borrar ingresos y respaldar los suyos en la nube.
//   • PC principal: crear/borrar productos, definir código y marca, importar/vaciar catálogo.
// Siempre arranca APAGADO al abrir la app y se apaga al cerrarla.
const INGRESOS_SW_KEY = 'stockferre_ingresos_activo_v1'; // clave vieja (ya no se usa)
try{ localStorage.removeItem(INGRESOS_SW_KEY); }catch(e){}
function ingresosActivos(){
  if(currentRole === 'guest') return false;
  return esMaestro();
}
function setIngresosActivos(on){
  setEsMaestro(!!on); // setEsMaestro ya refresca el suich y los botones de la PC principal
}
function syncIngresosSwitchUI(){
  const sw = document.getElementById('ingresosSwitch');
  const on = ingresosActivos();
  if(sw) sw.checked = on;
  const est = document.getElementById('ingresosSwitchEstado');
  if(est) est.textContent = on ? 'ACTIVADO' : 'APAGADO';
  const row = document.getElementById('ingresosSwitchRow');
  if(row) row.classList.toggle('on', on);
}
// true = se puede continuar; false = avisa y bloquea.
function exigirIngresosActivos(accion){
  if(ingresosActivos()){
    // Los ingresos viven SOLO en Firebase: sin conexión a la nube no se registran.
    if(!fbComprasCol()){
      toast('No se puede ' + (accion || 'realizar ingresos') + ': no hay conexión con Firebase (los ingresos se guardan solo en la nube)', 'error');
      return false;
    }
    return true;
  }
  toast('No se puede ' + (accion || 'realizar ingresos') + ': el suich "Ingresos activos" está apagado en este dispositivo', 'error');
  return false;
}

// Al ENCENDER el suich: si quedaron ingresos sin confirmar de antes de recargar, nada
// sube solo; se pregunta. Aceptar = subir · Cancelar → se puede descartar o dejar pendientes.
async function revisarPendientesAlEncender(){
  const modos = ['manual', 'electrico'];
  for(const m of modos){
    const pend = comprasPendLeer(m).filter(c => c && c.id && !comprasSesionIds.has(String(c.id)));
    const prods = pendProdLeer(m);
    if(!pend.length && !prods.length) continue;
    const nombreModo = m === 'manual' ? 'Manuales' : 'Eléctricas';
    const resumen = pend.slice(0, 5).map(c => '• ' + (c.nombre || c.codigo) + ' × ' + c.cantidad).join('\n') +
      (pend.length > 5 ? '\n• … y ' + (pend.length - 5) + ' más' : '');
    const subir = confirm('INGRESOS SIN CONFIRMAR (' + nombreModo + ')\n\n' +
      'Quedaron en este dispositivo ' + pend.length + ' ingreso(s)' + (prods.length ? ' y ' + prods.length + ' producto(s) nuevo(s)' : '') +
      ' que no llegaron a Firebase:\n' + resumen + '\n\n' +
      'Aceptar → SUBIRLOS a Firebase ahora.\nCancelar → decidir si descartarlos.');
    if(subir){
      if(pend.length) await syncCompraDocs(pend, m);
      if(prods.length) await reintentarProductosPendientes(m);
      continue;
    }
    const descartar = confirm('¿DESCARTAR esos ' + pend.length + ' ingreso(s) pendiente(s) de ' + nombreModo + '?\n\n' +
      'Aceptar → se borran de este dispositivo y NO se suben.\nCancelar → siguen guardados (no se sube nada).');
    if(descartar){
      comprasPendGuardar(m, []);
      pendProdGuardar(m, []);
      db.compras = (db.compras || []).filter(c => !pend.some(p => String(p.id) === String(c.id)));
      try{ persistLocalCache(); rerenderCurrentView(); }catch(e){}
      toast('Ingresos pendientes descartados', 'info');
    }
  }
}

const ING_VACIADO_SEEN_KEY = 'fs_ing_vaciado_';
function fbIngresosVaciadoRef(modo){
  const fs = fbFirestoreOrNull(modo);
  return fs ? fs.collection('stockferre').doc('ingresos_vaciado_' + (modo || currentModo)) : null;
}
// Deja en la nube la marca "se vació el historial de ingresos" (con la hora).
async function marcarVaciadoIngresosNube(){
  return; // sin copias locales de ingresos ya no hace falta
  const at = Date.now();
  try{ localStorage.setItem(ING_VACIADO_SEEN_KEY + currentModo, String(at)); }catch(e){}
  const ref = fbIngresosVaciadoRef(currentModo);
  if(!ref) return;
  try{ await ref.set({ at: at }); }catch(e){ console.error('No se pudo marcar el vaciado de ingresos en la nube', e); }
}
// Si la nube dice que el historial se vació DESPUÉS de lo que este dispositivo
// ya conocía, quita de la copia local los ingresos que ya no existen en la nube.
async function aplicarVaciadoIngresos(at){
  return; // sin copias locales de ingresos ya no hace falta
  at = Number(at) || 0;
  let visto = 0;
  try{ visto = Number(localStorage.getItem(ING_VACIADO_SEEN_KEY + currentModo) || 0); }catch(e){}
  if(!at || at <= visto) return;
  const modo = currentModo;
  const col = fbComprasCol(modo);
  if(!col) return;
  try{
    const snap = await col.get();
    if(modo !== currentModo) return;
    const enNube = new Set(snap.docs.map(d => String(d.id)));
    const sobran = (db.compras || []).filter(c => c && !enNube.has(String(c.id)));
    if(sobran.length){
      sobran.forEach(c => marcarBorrado('compras', c.id));
      const set = new Set(sobran.map(c => String(c.id)));
      db.compras = db.compras.filter(c => !set.has(String(c.id)));
      persistLocalCache();
      rerenderCurrentView();
    }
    try{ localStorage.setItem(ING_VACIADO_SEEN_KEY + modo, String(at)); }catch(e){}
  }catch(e){ /* se reintenta en la próxima conexión */ }
}
async function revisarVaciadoIngresos(){
  const ref = fbIngresosVaciadoRef(currentModo);
  if(!ref) return;
  try{
    const snap = await withTimeout(ref.get(), 10000);
    if(snap && snap.exists) await aplicarVaciadoIngresos((snap.data() || {}).at);
  }catch(e){ /* sin internet: se revisa luego */ }
}
let fbIngVaciadoUnsub = null;
function startVaciadoIngresosListener(modo){
  return; // sin copias locales de ingresos ya no hace falta
  const ref = fbIngresosVaciadoRef(modo);
  if(!ref) return;
  if(fbIngVaciadoUnsub){ try{ fbIngVaciadoUnsub(); }catch(e){} }
  const tokenL = modeToken;
  fbIngVaciadoUnsub = ref.onSnapshot(snap => {
    if(tokenL !== modeToken || snap.metadata.hasPendingWrites) return;
    if(snap.exists) aplicarVaciadoIngresos((snap.data() || {}).at);
  }, ()=>{ /* ignorar */ });
}

// Sube a la colección los ingresos locales que todavía no tienen documento en
// la nube (historial de antes de este arreglo, y los registrados con la
// sincronización apagada). Se revisa como máximo una vez por semana para no
// quemar lecturas; lo nuevo viaja DIRECTO con syncCompraDoc().
async function backfillCompras(modo){
  return; // ya NO se suben copias locales de ingresos: Firebase es la única fuente
  const col = fbComprasCol(modo);
  if(!col) return;
  // Con el suich de Ingresos apagado este dispositivo NO sube sus copias locales.
  if(!ingresosActivos()) return;
  // Antes de subir nada, se aplica cualquier vaciado hecho en otro dispositivo.
  await revisarVaciadoIngresos();
  const markKey = 'fs_backfill_compras_' + (modo || currentModo);
  if(sfForceComprasBackfill){
    sfForceComprasBackfill = false; // "Recibir y mandar actualizaciones" pidió forzar
  }else{
    try{
      const done = await kvGet(markKey);
      if(done){
        const parts = String(done).split('@');
        if(parts[0] === '1' && Number(parts[1] || 0) && (Date.now() - Number(parts[1])) < 7 * 24 * 3600 * 1000) return;
      }
    }catch(e){}
  }
  const arr = (db.compras || []);
  if(!arr.length){
    try{ await kvSet(markKey, '1@' + Date.now()); }catch(e){}
    return;
  }
  try{
    const snap = await col.get();
    const existing = new Set(snap.docs.map(d => d.id));
    const tbs = (db.tombstones || {}).compras || {};
    const missing = arr.filter(c => c && c.id && !existing.has(String(c.id)) && !tbs[String(c.id)]);
    if(missing.length) await syncCompraDocs(missing, modo);
    try{ await kvSet(markKey, '1@' + Date.now()); }catch(e){}
  }catch(e){ if(e && e.code !== 'permission-denied') console.error('Error respaldando ingresos en la nube', e); }
}

// Escucha la colección de ingresos del modo activo: los ingresos hechos en
// OTROS dispositivos aparecen al instante y los borrados desaparecen aquí.
const comprasStoreCache = {}; // copia de la lista mientras se actualiza
let fbComprasUnsub = null;
let sfForceComprasBackfill = false; // true = "Recibir y mandar" pidió respaldar YA

// Ingresos que existen SOLO en este dispositivo (anotados como pendientes pero
// que Firebase todavía no confirmó). Los demás dispositivos NO los ven hasta que suban.
let comprasSinSubirSet = new Set();

// Convierte un snapshot de la colección de ingresos en la lista de la pantalla.
function aplicarSnapshotCompras(snap, modo){
  const lista = [];
  const idsNube = new Set();
  snap.docs.forEach(d => {
    const data = d.data();
    if(data && data.id){ lista.push(data); idsNube.add(String(data.id)); }
  });
  // Ingresos aún sin confirmar por Firebase: se siguen mostrando en ESTE dispositivo
  // (nunca desaparecen), marcados como "sin subir".
  const pend = comprasPendLeer(modo);
  const sinSubir = new Set();
  if(pend.length){
    if(!snap.metadata.fromCache){
      const yaEstan = pend.filter(c => c && idsNube.has(String(c.id))).map(c => c.id);
      if(yaEstan.length) comprasPendQuitar(yaEstan, modo);
    }
    pend.forEach(c => {
      if(c && c.id && !idsNube.has(String(c.id))){ lista.push(c); sinSubir.add(String(c.id)); }
    });
  }
  comprasSinSubirSet = sinSubir;
  lista.sort((a,b)=> new Date(b.fecha) - new Date(a.fecha)); // la fecha más nueva arriba
  db.compras = lista;
  aplicarPreciosDeUltimosIngresos(); // los precios del producto = los del último ingreso
  rerenderCurrentView();
}

// Botón "Actualizar ingresos": lee la colección DIRECTO del servidor (sin usar la
// copia guardada en el dispositivo) y dice cuántos ingresos hay en Firebase y si
// alguno quedó solo en este dispositivo.
async function refrescarIngresosDesdeNube(){
  const modo = currentModo;
  const col = fbComprasCol(modo);
  if(!col){
    toast('Este dispositivo no está conectado a Firebase. Revisa el interruptor "Conectar a Firebase" y el internet.', 'error');
    return;
  }
  const btn = document.getElementById('btnActualizarIngresos');
  if(btn) btn.disabled = true;
  try{
    const snap = await withTimeout(col.get({ source: 'server' }), 20000);
    if(!snap){ toast('Firebase no respondió a tiempo. Revisa el internet y vuelve a intentar.', 'error'); return; }
    if(modo !== currentModo) return;
    aplicarSnapshotCompras(snap, modo);
    const sin = comprasSinSubirSet.size;
    if(!sin){
      toast('Ingresos al día: ' + snap.size + ' en Firebase.', 'success');
    }else{
      toast('Firebase tiene ' + snap.size + ' ingresos, pero ' + sin + ' están SOLO en este dispositivo (sin subir).', 'warning');
      if(ingresosActivos() && confirm('Hay ' + sin + ' ingreso(s) que solo existen en este dispositivo y los demás NO ven.\n\n¿Subirlos a Firebase ahora?')){
        const pend = comprasPendLeer(modo).filter(c => c && c.id && comprasSinSubirSet.has(String(c.id)));
        const ok = await syncCompraDocs(pend, modo);
        if(ok) toast(pend.length + ' ingreso(s) subidos a Firebase', 'success');
      }
    }
  }catch(e){
    toast('No se pudo leer Firebase (' + ((e && e.code) || 'error') + ')', 'error');
  }finally{
    if(btn) btn.disabled = false;
  }
}
document.addEventListener('click', ev => {
  if(ev.target && ev.target.closest && ev.target.closest('#btnActualizarIngresos')) refrescarIngresosDesdeNube();
});
// Al volver a la app después de un rato (o cuando regresa el internet) se vuelve a
// abrir la escucha de ingresos: así un celular que estuvo dormido no se queda con
// la lista vieja.
let comprasOcultoDesde = 0;
document.addEventListener('visibilitychange', ()=>{
  if(document.hidden){ comprasOcultoDesde = Date.now(); return; }
  if(comprasOcultoDesde && Date.now() - comprasOcultoDesde > 120000 && currentRole !== 'guest' && fbReady){
    try{ startComprasListener(currentModo); }catch(e){ /* ignorar */ }
  }
});
window.addEventListener('online', ()=>{
  if(currentRole !== 'guest' && fbReady){ try{ startComprasListener(currentModo); }catch(e){ /* ignorar */ } }
});

function startComprasListener(modo){
  const col = fbComprasCol(modo);
  if(!col) return;
  if(fbComprasUnsub){ try{ fbComprasUnsub(); }catch(e){ /* ignorar */ } }
  comprasStoreCache.list = null;
  const tokenListener = modeToken; // si se cambia de modo, este listener ya no aplica nada
  const modoListener = modo || currentModo;

  // FIREBASE ES LA ÚNICA FUENTE: cada vez que la colección cambia, la lista de
  // ingresos de esta pantalla se reemplaza COMPLETA por lo que hay en la nube.
  // No se mezcla con nada local. Se ignoran las lecturas que vienen de la caché
  // del dispositivo (fromCache): solo cuenta lo confirmado por el servidor.
  // La última modificación manda (cada ingreso es un documento; gana la última
  // escritura en Firebase).
  fbComprasUnsub = col.onSnapshot(snap => {
    if(tokenListener !== modeToken || currentModo !== modoListener) return; // snapshot de otro modo: se ignora
    aplicarSnapshotCompras(snap, modoListener);
  }, err => {
    console.error('Error escuchando los ingresos compartidos', err);
    // Si el listener se cae (red, cuota, etc.) se reintenta solo en unos segundos.
    setTimeout(()=>{
      if(tokenListener === modeToken && currentModo === modoListener && currentRole !== 'guest'){
        try{ startComprasListener(modoListener); }catch(e){ /* ignorar */ }
      }
    }, 8000);
  });
  reintentarComprasPendientes(modoListener); // reenvía lo que quedó pendiente antes de recargar
}

function stopComprasListeners(){
  if(fbIngVaciadoUnsub){ try{ fbIngVaciadoUnsub(); }catch(e){ /* ignorar */ } fbIngVaciadoUnsub = null; }
  if(fbComprasUnsub){ try{ fbComprasUnsub(); }catch(e){ /* ignorar */ } fbComprasUnsub = null; }
  comprasStoreCache.list = null;
}

/* -------------------------------------------------------------------------
   AJUSTE DE CUENTAS COMPARTIDO POR DOMINIO: UNA FECHA = UN DOCUMENTO
   Igual que ventas y stock: cada día de "Ajuste de cuentas" (cambio, dinero
   real) es SU PROPIO documento en una colección SEPARADA por dominio:
   "stockferre_ajustes_invitado", "stockferre_ajustes_manual" y
   "stockferre_ajustes_electrico". Los tres dominios no se mezclan, pero
   dentro de cada uno todos los dispositivos se actualizan al instante.
   ------------------------------------------------------------------------- */
let fbAjustesUnsub = null;
let fbGpUnsub = null;

function fbAjustesCol(modo){
  const fs = fbFirestoreOrNull(modo);
  return fs ? fs.collection('stockferre_ajustes_' + (modo || currentModo)) : null;
}

function ajusteDocData(dia, record){
  const data = Object.assign({}, record || {});
  data.dia = dia;
  data._ts = Date.now();
  return data;
}

function syncAjusteDay(dia, modo){
  const col = fbAjustesCol(modo);
  if(!col || !dia) return;
  const rec = (db.ajustes && db.ajustes[dia]) || {};
  try{
    if(Object.keys(rec).length){
      col.doc(String(dia)).set(ajusteDocData(dia, rec));
    }else{
      col.doc(String(dia)).delete();
    }
  }catch(e){ console.error('Error subiendo ajuste de cuentas a la nube', e); }
}

// Sube las fechas locales que no tengan documento (historias viejas).
async function backfillAjustes(modo){
  const col = fbAjustesCol(modo);
  if(!col) return;
  const local = db.ajustes || {};
  const dias = Object.keys(local).filter(d => local[d] && Object.keys(local[d]).length);
  if(!dias.length) return;
  try{
    const snap = await col.get();
    const existing = new Set(snap.docs.map(d => d.id));
    const fs = col.firestore;
    for(let i = 0; i < dias.length; i += 450){
      const batch = fs.batch();
      dias.slice(i, i + 450).forEach(d => {
        if(existing.has(String(d))) return;
        batch.set(col.doc(String(d)), ajusteDocData(d, local[d]));
      });
      if(dias.slice(i, i + 450).some(d => !existing.has(String(d)))) await batch.commit();
    }
  }catch(e){ console.error('Error respaldando ajustes de cuentas en la nube', e); }
}

function startAjustesListener(modo){
  if(modo && modo !== currentModo) return; // listener de OTRO dominio: jamás mezclar
  const col = fbAjustesCol(modo);
  if(!col) return;
  if(fbAjustesUnsub){ try{ fbAjustesUnsub(); }catch(e){ /* ignorar */ } }
  let timer = null;
  const dirty = {};
  const tokenListener = modeToken;
  const modoListener = modo || currentModo;
  const vigente = () => tokenListener === modeToken && currentModo === modoListener;
  const flush = () => {
    if(!vigente()){ Object.keys(dirty).forEach(k => { delete dirty[k]; }); return; }
    const keys = Object.keys(dirty);
    if(!keys.length) return;
    keys.forEach(k => { delete dirty[k]; });
    try{ persistLocalCache(); }catch(e){ /* ignorar */ }
    rerenderCurrentView();
    if(typeof refreshModoDetalleIfOpen === 'function') refreshModoDetalleIfOpen();
  };
  fbAjustesUnsub = col.onSnapshot(snap => {
    if(!vigente()) return;
    let changed = false;
    snap.docChanges().forEach(ch => {
      if(ch.doc.metadata.hasPendingWrites) return;
      const dia = ch.doc.id;
      db.ajustes = db.ajustes || {};
      if(ch.type === 'removed'){
        if(db.ajustes[dia]){ delete db.ajustes[dia]; dirty[dia] = true; changed = true; }
        return;
      }
      const data = ch.doc.data();
      if(!data) return;
      // Se aplica la copia remota como fuente de verdad de ese día.
      const rec = Object.assign({}, data);
      delete rec.dia;
      delete rec._ts;
      db.ajustes[dia] = Object.keys(rec).length ? rec : {};
      dirty[dia] = true;
      changed = true;
    });
    if(changed){
      if(timer) clearTimeout(timer);
      timer = setTimeout(()=>{ timer = null; flush(); }, 60);
    }
  }, err => {
    console.error('Error escuchando el ajuste de cuentas', err);
  });
}

function stopAjustesListeners(){
  if(fbAjustesUnsub){ try{ fbAjustesUnsub(); }catch(e){ /* ignorar */ } fbAjustesUnsub = null; }
}

/* -------------------------------------------------------------------------
   GASTOS/PRÉSTAMOS COMPARTIDOS POR DOMINIO: UN GASTO = UN DOCUMENTO
   Igual que ventas: cada gasto/préstamo es SU PROPIO documento en una
   colección SEPARADA por dominio: "stockferre_gastosprestamos_invitado",
   "stockferre_gastosprestamos_manual" y "stockferre_gastosprestamos_electrico".
   Los tres dominios no se mezclan, pero dentro de cada uno todos los
   dispositivos se actualizan al instante. En el DUEÑO el dominio del gasto es
   su color (manual/eléctricas); en el INVITADO todo vive en su propio dominio.
   Los gastos "sin color" del dueño (modo ninguno) no se envían a ningún modo.
   ------------------------------------------------------------------------- */

function fbGpCol(modo){
  const fs = fbFirestoreOrNull(modo);
  return fs ? fs.collection('stockferre_gastosprestamos_' + (modo || currentModo)) : null;
}

function gpDocData(g){
  return {
    id: g.id,
    bs: Number(g.bs) || 0,
    observacion: g.observacion || '',
    ajustar: !!g.ajustar,
    tipoPago: g.tipoPago || 'efectivo',
    modo: (g.modo === 'ninguno' || g.modo === undefined || g.modo === null) ? 'ninguno' : g.modo,
    fecha: g.fecha || todayISO(),
    _ts: Date.now()
  };
}

// Dominio (colección) al que pertenece un gasto:
//   • Invitado → siempre "invitado" (el color es solo una etiqueta ahí).
//   • Dueño → el color del gasto ("manual"/"electrico"); si es "sin color"
//     (ninguno) no vive en la nube (devuelve null).
function gpHome(g){
  if(currentModo === 'invitado') return 'invitado';
  if(g && (g.modo === 'manual' || g.modo === 'electrico')) return g.modo;
  return null;
}

// Sube el documento del gasto a SU dominio. En el dueño, si cambió de color
// se borra la copia vieja de los otros dominios para que no aparezca duplicada
// en otro dispositivo del mismo color.
function syncGastoPrestamoDoc(g){
  if(!g || !g.id) return;
  const home = gpHome(g);
  const cols = fbFirestoreOrNull();
  if(!cols) return;
  try{
    if(currentModo !== 'invitado'){
      ['manual','electrico'].forEach(cl => {
        if(cl !== home){
          const c = fbGpCol(cl);
          if(c) c.doc(String(g.id)).delete();
        }
      });
    }
    if(home){
      const col = fbGpCol(home);
      if(col) col.doc(String(g.id)).set(gpDocData(g));
    }
  }catch(e){ console.error('Error subiendo gasto/préstamo a la nube', e); }
}

async function deleteGastoPrestamoDocs(ids, modo){
  const col = fbGpCol(modo);
  if(!col || !ids || !ids.length) return;
  try{
    const fs = col.firestore;
    for(let i = 0; i < ids.length; i += 450){
      const batch = fs.batch();
      ids.slice(i, i + 450).forEach(id => { if(id) batch.delete(col.doc(String(id))); });
      await batch.commit();
    }
  }catch(e){ console.error('Error borrando gastos/préstamos de la nube', e); }
}

// Sube los gastos/préstamos locales que no tengan documento (historia vieja).
async function backfillGastosPrestamos(modo){
  const col = fbGpCol(modo);
  if(!col) return;
  // Una sola vez por dominio (igual que ventas/productos) para no releer la
  // colección entera en cada apertura y agotar el cupo gratuito de lecturas.
  const markKey = 'fs_backfill_gastos_' + (modo || currentModo);
  let done = false;
  try{ done = await kvGet(markKey) === '1'; }catch(e){}
  if(done) return;
  // En el invitado se sube todo (incluidos los "sin color", para que los
  // dispositivos invitados compartan); en el dueño solo los de su dominio.
  const arr = (db.gastosPrestamos || []).filter(g => g && g.id && (modo === 'invitado' || g.modo === 'manual' || g.modo === 'electrico'));
  if(!arr.length){
    try{ await kvSet(markKey, '1'); }catch(e){}
    return;
  }
  try{
    const snap = await col.get();
    const existing = new Set(snap.docs.map(d => d.id));
    const tbsG = (db.tombstones || {}).gastosPrestamos || {};
    const missing = arr.filter(g => !existing.has(String(g.id)) && !tbsG[String(g.id)]);
    const fs = col.firestore;
    for(let i = 0; i < missing.length; i += 450){
      const batch = fs.batch();
      missing.slice(i, i + 450).forEach(g => batch.set(col.doc(String(g.id)), gpDocData(g)));
      await batch.commit();
    }
    try{ await kvSet(markKey, '1'); }catch(e){}
  }catch(e){ if(e && e.code !== 'permission-denied') console.error('Error respaldando gastos/préstamos en la nube', e); }
}

function startGastosPrestamosListener(modo){
  if(modo && modo !== currentModo) return; // listener de OTRO dominio: jamás mezclar
  const col = fbGpCol(modo);
  if(!col) return;
  // En el dominio del invitado también se aceptan los "sin color" (los
  // dispositivos invitados los comparten); en el dueño no deberían existir.
  const acceptNeutral = (modo === 'invitado');
  if(fbGpUnsub){ try{ fbGpUnsub(); }catch(e){ /* ignorar */ } }
  let timer = null, changed = false;
  const tokenListener = modeToken;
  const modoListener = modo || currentModo;
  const vigente = () => tokenListener === modeToken && currentModo === modoListener;
  const flush = () => {
    if(!vigente()){ changed = false; return; }
    if(!changed) return;
    changed = false;
    try{ persistLocalCache(); }catch(e){ /* ignorar */ }
    rerenderCurrentView();
    if(typeof refreshModoDetalleIfOpen === 'function') refreshModoDetalleIfOpen();
  };
  fbGpUnsub = col.onSnapshot(snap => {
    if(!vigente()) return;
    snap.docChanges().forEach(ch => {
      if(ch.doc.metadata.hasPendingWrites) return;
      const id = String(ch.doc.id);
      if(ch.type === 'removed'){
        const i = (db.gastosPrestamos || []).findIndex(x => x && String(x.id) === id);
        if(i !== -1){ db.gastosPrestamos.splice(i, 1); changed = true; }
        return;
      }
      const data = ch.doc.data();
      if(!data || !data.id) return;
      const g = (db.gastosPrestamos || []).find(x => x && String(x.id) === String(data.id));
      if(g){
        Object.assign(g, data);
        changed = true;
      }else if(data.modo && (acceptNeutral || data.modo !== 'ninguno')){
        db.gastosPrestamos = db.gastosPrestamos || [];
        db.gastosPrestamos.push(data);
        changed = true;
      }
    });
    if(changed){
      if(timer) clearTimeout(timer);
      timer = setTimeout(()=>{ timer = null; flush(); }, 60);
    }
  }, err => {
    console.error('Error escuchando los gastos/préstamos compartidos', err);
  });
}

function stopGastosPrestamosListeners(){
  if(fbGpUnsub){ try{ fbGpUnsub(); }catch(e){ /* ignorar */ } fbGpUnsub = null; }
}

// Crea los documentos de los productos locales que todavía no tienen uno en
// la nube (por ejemplo, los 1000+ productos que ya existían antes de este
// arreglo). Es idempotente: solo crea los que faltan, sin tocar los stocks.
async function backfillProductos(modo){
  const col = fbProductsCol(modo);
  if(!col) return;
  // Solo la PC maestra crea documentos de producto en la nube.
  if(!subidaCatalogoPermitida()) return;
  // Una sola vez por modo: releer la colección entera en cada apertura quema
  // miles de lecturas del cupo gratis de Firestore (eso dejaba el celular sin
  // poder ver los productos nuevos). Una vez migrado, los productos nuevos y
  // editados se suben solos con syncProductoDoc/startStockListener.
  const markKey = 'fs_backfill_prod_' + modo;
  // La marca va en IndexedDB: el LocalStorage puede estar lleno y, si fallara,
  // no se marcaría y se releería toda la colección en cada apertura (agota las
  // lecturas gratis de Firestore y deja a otros dispositivos sin productos).
  let done = false;
  try{ done = await kvGet(markKey) === '1'; }catch(e){}
  if(done) return;
  const local = modo === currentModo ? db : loadModoDB(modo);
  const arr = (local && local.productos) || [];
  if(arr.length === 0){
    // Nada local que respaldar: se marca igual para no releer la colección
    // en cada apertura (los productos nuevos se suben solos al crearse).
    try{ await kvSet(markKey, '1'); }catch(e){}
    return;
  }
  try{
    const snap = await col.get();
    const existing = new Set(snap.docs.map(d => d.id));
    const existingByCode = new Map(); // código -> id del documento canónico
    snap.docs.forEach(d => {
      const data = d.data() || {};
      if(data && data.id){
        const c = normalize(data.codigo);
        if(c) existingByCode.set(c, String(data.id));
      }
    });
    const missing = arr.filter(p => p && p.id && !existing.has(p.id));
    // Nada que respaldar: todo el catálogo local ya tiene documento. Se marca
    // como hecho para no volver a releer la colección entera.
    if(missing.length === 0){
      try{ await kvSet(markKey, '1'); }catch(e){}
      return;
    }
    // Los productos LOCALES que ya tienen su código en la nube (bajo OTRO id,
    // por reimportar el mismo Excel en otro dispositivo) NO crean un documento
    // duplicado: se fusionan en el documento canónico que ya existe.
    const fs = col.firestore;
    for(let i = 0; i < missing.length; i += 450){
      const batch = fs.batch();
      missing.slice(i, i + 450).forEach(p => {
        const data = productoDocData(p);
        delete data.stock; // el stock se sincroniza después con incrementos
        const canonicalId = existingByCode.get(normalize(p.codigo));
        batch.set(col.doc(canonicalId ? canonicalId : p.id), data, { merge: true });
      });
      await batch.commit();
    }
    try{ await kvSet(markKey, '1'); }catch(e){}
  }catch(e){ if(e && e.code !== 'permission-denied') console.error('Error respaldando productos en la nube', e); }
}

// UNA vez por modo: reenvía a la nube las CARACTERÍSTICAS de los productos
// locales que la documentación individual todavía no tiene (los documentos de
// producto se crearon antes de que existiera ese campo). Así el celular que
// las recibe por listener vuelve a ver "Características" sin reimportar nada.
// Manuales: borra "caracteristicas" (y su marca _carAt) de TODOS los documentos de
// producto de la nube. Se hace una vez por dispositivo; no cambia nada más del producto.
async function purgarCaracteristicasNube(modo){
  const col = fbProductsCol(modo);
  if(!col) return;
  const markKey = 'fs_caract_purge_v1_' + modo;
  try{ if(await kvGet(markKey) === '1') return; }catch(e){}
  try{
    const snap = await col.get();
    const docs = snap.docs.filter(d => {
      const x = d.data() || {};
      return x.caracteristicas !== undefined || x._carAt !== undefined;
    });
    if(docs.length){
      const fs = col.firestore;
      const borrar = firebase.firestore.FieldValue.delete();
      for(let i = 0; i < docs.length; i += 450){
        const batch = fs.batch();
        docs.slice(i, i + 450).forEach(d => batch.update(d.ref, { caracteristicas: borrar, _carAt: borrar }));
        await batch.commit();
      }
    }
    try{ await kvSet(markKey, '1'); }catch(e){}
  }catch(e){ if(e && e.code !== 'permission-denied') console.error('Error borrando características de la nube', e); }
}

// Quita las características de los productos de Manuales que haya en memoria
// (también en el modo invitado, solo los productos de origen Manuales).
function limpiarCaracteristicasManuales(){
  let conTexto = 0, cambios = 0;
  try{
    if(!db || !Array.isArray(db.productos)) return 0;
    db.productos.forEach(p => {
      if(!p || esProductoElectrico(p)) return;
      if('caracteristicas' in p || '_carAt' in p){
        if(String(p.caracteristicas || '').length > 0) conTexto++;
        delete p.caracteristicas;
        delete p._carAt;
        cambios++;
      }
    });
    if(cambios && currentRole !== 'guest') persistLocalCache();
    if(conTexto && currentRole !== 'guest' && currentModo === 'manual') saveDB(); // limpia también el documento grande de la nube
  }catch(e){ console.error('Error limpiando características de Manuales', e); }
  return cambios;
}

async function syncCaracteristicasCloud(modo){
  if((modo || currentModo) !== 'electrico'){ return purgarCaracteristicasNube(modo || currentModo); }
  const col = fbProductsCol(modo);
  if(!col) return;
  const markKey = 'fs_caract_sync_' + modo;
  // La marca va en IndexedDB (no LocalStorage): puede que el LocalStorage esté
  // lleno, y si fallara no se marcaría y nos quemaríamos lecturas cada apertura.
  try{ if(await kvGet(markKey) === '1') return; }catch(e){}
  const local = modo === currentModo ? db : loadModoDB(modo);
  const arr = (local && local.productos) || [];
  if(arr.length === 0){
    try{ await kvSet(markKey, '1'); }catch(e){}
    return;
  }
  try{
    const snap = await col.get();
    const batched = [];
    const docsById = {};
    snap.docs.forEach(d => { docsById[d.id] = d.data() || {}; });
    arr.forEach(p => {
      if(!p || !p.id) return;
      const localCar = String(p.caracteristicas || '');
      const cloudCar = String(docsById[p.id] ? docsById[p.id].caracteristicas || '' : '');
      if(localCar && localCar !== cloudCar) batched.push(p);
    });
    if(batched.length){
      const fs = col.firestore;
      for(let i = 0; i < batched.length; i += 450){
        const batch = fs.batch();
        batched.slice(i, i + 450).forEach(p => {
          batch.set(col.doc(p.id), {
            caracteristicas: String(p.caracteristicas || ''),
            _updatedAt: Date.now()
          }, { merge: true });
        });
        await batch.commit();
      }
    }
    try{ await kvSet(markKey, '1'); }catch(e){}
  }catch(e){ if(e && e.code !== 'permission-denied') console.error('Error sincronizando características a la nube', e); }
}

// Escribe los documentos de una lista de productos (para importaciones CSV).
async function syncProductoDocs(list, modo){
  if(!subidaCatalogoPermitida()) return;
  const col = fbProductsCol(modo);
  if(!col || !list || !list.length) return;
  try{
    const fs = col.firestore;
    for(let i = 0; i < list.length; i += 450){
      const batch = fs.batch();
      list.slice(i, i + 450).forEach(p => {
        if(!p || !p.id) return;
        const data = productoDocData(p);
        if(!esMaestro()){ delete data.codigo; delete data.marca; }
        batch.set(col.doc(p.id), data, { merge: true });
      });
      await batch.commit();
    }
  }catch(e){ console.error('Error sincronizando lista de productos en la nube', e); }
}

// Escucha los documentos de productos de un modo y corrige el stock local con
// el valor EXACTO que tiene la nube. Así dos celulares que registraron a la
// vez terminan mostrando la misma cantidad (la que Firestore sumó de verdad).
const fbProductosUnsubs = {};   // modo -> función para dejar de escuchar
const stockStoreCache = {};     // modo -> copia de la base mientras se actualiza

function startStockListener(modo){
  const col = fbProductsCol(modo);
  if(!col) return;
  if(fbProductosUnsubs[modo]){ try{ fbProductosUnsubs[modo](); }catch(e){ /* ignorar */ } }
  stockStoreCache[modo] = null;
  let timer = null, changed = false;
  let sinceKey = 'fs_laststock_' + modo;

  // IMPORTANTE (quema de lecturas): antes se escuchaba la colección COMPLETA
  // de productos en cada apertura (miles de documentos = miles de lecturas del
  // cupo gratis, que se agotaba y le quitaba al celular la vista de los
  // productos nuevos). Luego se pasó a escuchar solo lo de las últimas 24 h
  // (_updatedAt > ahora - 24h). AHORA es INCREMENTAL: se lee solo lo que cambió
  // desde el lastSync guardado en este dispositivo (con 24 h de tope y 5 min de
  // margen). Tras la primera carga, cada apertura son unas pocas lecturas. Nunca
  // se pierde un cambio porque el catálogo base vive en la copia local de este
  // dispositivo y el vigía/asimilación semanal cubren cualquier hueco.

  const flush = () => {
    if(!changed) return;
    changed = false;
    const store = stockStoreCache[modo];
    if(store){
      try{
        // Si en la nube hay DOS documentos del mismo código (duplicados de un
        // re-import), el listener pudo haberlos recibido: se deja solo uno.
        dedupeProductosByCode(store.productos, store.sinCaracteristicasAt);
        if(modo === currentModo){
          persistLocalCache();
        }else{
          persistBlob('stockferre_catalogo_v1_' + modo, store);
        }
      }catch(e){ console.error('Error guardando stock local', e); }
    }
    stockStoreCache[modo] = null;
    if(modo === currentModo){
      rerenderCurrentView();
    }else if(currentModo === 'invitado'){
      db = buildGuestDB();
      rerenderCurrentView();
    }
  };

  // LECTURA INCREMENTAL (quema de lecturas): se lee SOLO lo que cambió desde la
  // última vez que ESTE dispositivo escuchó, usando la marca lastSync ya guardada
  // (sinceKey). La primera vez (o si el guardado se perdió) se usa una ventana
  // máxima de 24 h. Además se retrocede 5 min de margen para no perder nada por
  // relojes desincronizados entre dispositivos. Así, tras la primera carga, cada
  // apertura lee solo unos pocos documentos recientes en vez de todo lo tocado en
  // las últimas 24 h (antes: miles de lecturas por apertura).
  const MAX_WINDOW = 24 * 3600 * 1000;
  const MARGIN = 5 * 60 * 1000;
  let sinceTs = 0;
  try{ sinceTs = Number(localStorage.getItem(sinceKey) || 0) || 0; }catch(e){}
  const fromTs = sinceTs > 0 ? Math.max(sinceTs - MARGIN, Date.now() - MAX_WINDOW) : (Date.now() - MAX_WINDOW);
  let checkpointSet = false;
  const query = col.where('_updatedAt', '>', fromTs);
  const onSnap = snap => {
    // La marca avanza SOLO cuando el snapshot llegó bien (no si falló por cuota):
    // así, si esta sesión no pudo sincronizar, la próxima vuelve a leer el tramo.
    if(!checkpointSet){ checkpointSet = true; try{ localStorage.setItem(sinceKey, String(Date.now())); }catch(e){} }
    snap.docChanges().forEach(ch => {
      if(ch.type === 'removed' || ch.doc.metadata.hasPendingWrites) return;
      const data = ch.doc.data();
      if(!data || !data.id) return;
      if(!stockStoreCache[modo]){
        try{
          stockStoreCache[modo] = modo === currentModo ? db : loadModoDB(modo);
        }catch(e){ return; }
      }
      const store = stockStoreCache[modo];
      if(!store) return;
      const p = store.productos.find(x => x && x.id === data.id);
      let touched = false;
      if(p){
        // Producto ya conocido: actualiza stock y código de barras y, si el doc
        // que llegó es igual o más reciente, también los datos editables (nombre,
        // precios, categoría, etc.): un cambio hecho en otro dispositivo (la
        // compu) se refleja solo en este.
        if(typeof data.stock === 'number' && data.stock !== p.stock){
          p.stock = data.stock;
          touched = true;
        }
        if(typeof data.codigoBarras === 'string' && data.codigoBarras && data.codigoBarras !== p.codigoBarras){
          p.codigoBarras = data.codigoBarras;
          touched = true;
        }
        // Primer registro: se conserva siempre la fecha MÁS ANTIGUA (nunca se reinicia).
        if(data.fechaRegistro && (!p.fechaRegistro || String(data.fechaRegistro) < String(p.fechaRegistro))){
          p.fechaRegistro = data.fechaRegistro;
          touched = true;
        }
        const remoteTs = typeof data._updatedAt === 'number' ? data._updatedAt : 0;
        // Un cambio que fue SOLO de stock (una venta, un ingreso) lleva _stockAt igual
        // a _updatedAt. En ese caso el documento de la nube NO trae datos nuevos del
        // producto: copiarlos pisaba el producto local con una copia vieja (devolvía
        // las características borradas y cambiaba el producto por otro duplicado).
        const soloStock = typeof data._stockAt === 'number' && data._stockAt === data._updatedAt;
        if(!soloStock && remoteTs >= (p._updatedAt || 0)){
          ['codigo','nombre','marca','categoria','precioCompra','precioMarca','precioVenta','precioDistribuidor','descuento','stockMin','caracteristicas'].forEach(f => {
            if(data[f] === undefined) return;
            if(f === 'caracteristicas' && modo !== 'electrico') return; // Manuales: sin características
            let val = data[f];
            // Características anteriores a la última eliminación: no vuelven.
            if(f === 'caracteristicas' && caracteristicasObsoletas(store, data._carAt)) val = '';
            if(String(val) !== String(p[f])){
              p[f] = typeof val === 'number' ? Number(val) : val;
              if(f === 'caracteristicas' && typeof data._carAt === 'number') p._carAt = data._carAt;
              touched = true;
            }
          });
        }
      }else{
        // Producto NUEVO (lo registró otro dispositivo): se agrega al catálogo
        // local salvo que esté borrado (tumba). Así un producto registrado en la
        // compu aparece solo en el celular aunque el documento grande pese mucho
        // o tarde en llegar.
        const tbs = (store.tombstones && store.tombstones.productos) || (db.tombstones || {}).productos;
        if(tbs && tbs[String(data.id)]) return;
        const nuevo = {
          id: data.id,
          codigo: data.codigo || '',
          nombre: data.nombre || '',
          marca: data.marca || '',
          categoria: data.categoria || '',
          codigoBarras: data.codigoBarras || '',
          precioCompra: Number(data.precioCompra) || 0,
          precioMarca: Number(data.precioMarca) || 0,
          precioVenta: Number(data.precioVenta) || 0,
          precioDistribuidor: data.precioDistribuidor,
          descuento: data.descuento,
          stock: Number(data.stock) || 0,
          stockMin: Number(data.stockMin) || 0,
          caracteristicas: caracteristicasObsoletas(store, data._carAt) ? '' : (data.caracteristicas || ''),
          fechaCreacion: todayISO(),
          _updatedAt: typeof data._updatedAt === 'number' ? data._updatedAt : Date.now()
        };
        if(data.fechaRegistro) nuevo.fechaRegistro = data.fechaRegistro;
        if(typeof data._carAt === 'number') nuevo._carAt = data._carAt;
        store.productos.push(nuevo);
        touched = true;
      }
      if(touched) changed = true;
    });
    if(changed){
      if(timer) clearTimeout(timer);
      timer = setTimeout(()=>{ timer = null; flush(); }, 60);
    }
  };
  const onErr = err => {
    console.error('Error escuchando stock de productos (' + modo + ')', err);
    // Degrada con seguridad: si la consulta incremental fallara (p.ej. sin
    // índice automático), se reintenta completo en la próxima reconexión.
    try{ localStorage.removeItem(sinceKey); }catch(e){}
  };
  const unsubA = query.onSnapshot(onSnap, onErr);
  // SEGUNDA consulta, a prueba de relojes: los productos registrados en los
  // últimos 30 días (por su fecha de primer registro) llegan SIEMPRE, aunque el
  // reloj del dispositivo que los creó esté atrasado/adelantado y su
  // _updatedAt haya quedado fuera de la ventana de arriba. Son pocos documentos.
  let unsubB = null;
  try{
    const desde = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    unsubB = col.where('fechaRegistro', '>=', desde).onSnapshot(onSnap, ()=>{ /* la principal ya cubre */ });
  }catch(e){ /* ignorar */ }
  fbProductosUnsubs[modo] = () => {
    try{ unsubA(); }catch(e){ /* ignorar */ }
    if(unsubB){ try{ unsubB(); }catch(e){ /* ignorar */ } }
  };
}

function stopStockListeners(){
  Object.keys(fbProductosUnsubs).forEach(modo => {
    try{ fbProductosUnsubs[modo](); }catch(e){ /* ignorar */ }
  });
  Object.keys(stockStoreCache).forEach(k => { stockStoreCache[k] = null; });
}

// Convierte el documento de producto de la nube (delgado) a un producto local
// completo, para agregarlo al catálogo cuando llega desde otro dispositivo.
function cloudProductoToDB(data, marker){
  const carObsoleta = Number(marker) > 0 && (Number(data._carAt) || 0) < Number(marker);
  const r = {
    id: data.id,
    codigo: data.codigo || '',
    nombre: data.nombre || '',
    marca: data.marca || '',
    categoria: data.categoria || '',
    codigoBarras: data.codigoBarras || '',
    precioCompra: Number(data.precioCompra) || 0,
    precioMarca: Number(data.precioMarca) || 0,
    precioVenta: Number(data.precioVenta) || 0,
    precioDistribuidor: data.precioDistribuidor,
    descuento: data.descuento,
    stock: Number(data.stock) || 0,
    stockMin: Number(data.stockMin) || 0,
    caracteristicas: carObsoleta ? '' : (data.caracteristicas || ''),
    fechaCreacion: todayISO(),
    _updatedAt: typeof data._updatedAt === 'number' ? data._updatedAt : Date.now()
  };
  if(data.fechaRegistro) r.fechaRegistro = data.fechaRegistro;
  if(typeof data._carAt === 'number') r._carAt = data._carAt;
  return r;
}

// UNA vez por dispositivo, relee la colección completa de productos de un modo y
// agrega los que a este dispositivo le faltan (p. ej. los registrados en la compu
// con una base que quedó grande). El marcador se guarda en IndexedDB para que
// funcione aunque el LocalStorage esté lleno.
async function assimilateCatalogFromCloud(modo, force){
  const col = fbProductsCol(modo);
  if(!col) return 0;
  let agregados = 0;
  const markKey = 'fs_catalog_pull_' + modo;
  // Marca con tiempo: se re-asimila una vez por semana para que los productos
  // registrados mientras este dispositivo estuvo apagado (más de 24 h) también
  // lleguen aunque ya hayan salido de la ventana del listener.
  try{
    const done = force ? null : await kvGet(markKey);
    if(done){
      const parts = String(done).split('@');
      if(parts[0] === '1'){
        const doneAt = Number(parts[1] || 0);
        if(!doneAt || (Date.now() - doneAt) < 7 * 24 * 3600 * 1000) return 0;
      }
    }
  }catch(e){}
  try{
    const snap = await col.get();
    const store = modo === currentModo ? db : loadModoDB(modo);
    if(!store || !Array.isArray(store.productos)) return 0;
    const byId = new Map(store.productos.filter(p => p && p.id).map(p => [p.id, p]));
    const tbs = (store.tombstones && store.tombstones.productos) || (db.tombstones || {}).productos;
    const add = [];
    let refilled = false;
    snap.docs.forEach(doc => {
      const data = doc.data();
      if(!data || !data.id) return;
      if(tbs && tbs[String(data.id)]) return;
      const existing = byId.get(data.id);
      if(existing){
        // Producto ya presente: si este dispositivo quedó sin características
        // (por ej. las trajo antes de que existiera el campo), se rellenan con
        // las de la nube sin pisar las que ya estén.
        const localCar = String(existing.caracteristicas || '');
        const cloudCar = String(data.caracteristicas || '');
        if(modo === 'electrico' && cloudCar && !localCar && !caracteristicasObsoletas(store, data._carAt)){
          existing.caracteristicas = cloudCar;
          if(typeof data._carAt === 'number') existing._carAt = data._carAt;
          refilled = true;
        }
        return;
      }
      add.push(cloudProductoToDB(data, store.sinCaracteristicasAt));
    });
    agregados = add.length;
    if(add.length || refilled){
      if(add.length) store.productos = store.productos.concat(add);
      // Si la nube tenía DOS documentos del mismo código, se deja solo uno.
      dedupeProductosByCode(store.productos, store.sinCaracteristicasAt);
      if(modo === currentModo){
        persistLocalCache();
        rerenderCurrentView();
      }else{
        persistBlob('stockferre_catalogo_v1_' + modo, store);
        if(currentModo === 'invitado'){ db = buildGuestDB(); rerenderCurrentView(); }
      }
    }
    try{ await kvSet(markKey, '1@' + Date.now()); }catch(e){}
  }catch(e){ if(e && e.code !== 'permission-denied') console.error('Error asimilando catálogo de la nube (' + modo + ')', e); if(force) throw e; }
  return agregados;
}

// Reenvía a la nube los productos NUEVOS (con fecha de primer registro) de este
// dispositivo que NO tengan documento en Firebase. No toca los que ya están.
async function reenviarProductosNuevosANube(modo){
  const col = fbProductsCol(modo);
  if(!col) throw new Error('Firebase no está configurado para este modo');
  const lista = (db.productos || []).filter(p => p && p.id && p.fechaRegistro);
  let subidos = 0;
  for(const p of lista){
    const snap = await col.doc(p.id).get({ source: 'server' });
    if(snap.exists) continue;
    const data = productoDocData(p);
    data._updatedAt = Date.now();
    await col.doc(p.id).set(data, { merge: true });
    subidos++;
  }
  return { revisados: lista.length, subidos };
}

// Activa la persistencia offline UNA sola vez por PROYECTO y sesión: las
// escrituras que no puedan llegar a Firestore se guardan localmente y se
// reenvían solas cuando vuelva la conexión (evita perder un registro por un
// cortón de red). Como ahora hay DOS proyectos, la marca es por proyecto.
const persistenceByProject = {}; // clave de proyecto -> Promise (la MISMA para todos los que la pidan)
function persistenciaModoSeguro(){
  try{
    const t = Number(localStorage.getItem(FS_SEGURO_KEY) || 0);
    if(t && (Date.now() - t) < 86400000) return true;
    if(t) localStorage.removeItem(FS_SEGURO_KEY); // el modo seguro caduca a las 24 h
  }catch(e){}
  return false;
}
// IMPORTANTE: enablePersistence() se invoca de forma SÍNCRONA al primer pedido
// (antes de cualquier otra operación sobre esa instancia) y todos los demás
// reciben la misma promesa, de modo que pueden ESPERARLA antes de abrir
// listeners. Ya NO se usa synchronizeTabs: la elección de "pestaña líder" entre
// varias ventanas era la causa típica de "INTERNAL ASSERTION FAILED". Una
// segunda ventana simplemente trabaja sin caché offline de Firestore.
function enableOfflinePersistence(fs, projectKey){
  if(!fs) return Promise.resolve();
  const key = projectKey || 'default';
  if(persistenceByProject[key]) return persistenceByProject[key];
  if(persistenciaModoSeguro()){ persistenceByProject[key] = Promise.resolve(); return persistenceByProject[key]; }
  persistenceByProject[key] = (async () => {
    try{
      await fs.enablePersistence();
    }catch(err){
      if(err && err.code !== 'failed-precondition' && err.code !== 'unimplemented'){
        console.warn('Persistencia offline no disponible', err);
      }
    }
  })();
  return persistenceByProject[key];
}



/* -------------------------------------------------------------------------
   2. UTILIDADES
   ------------------------------------------------------------------------- */

function uid(kind){
  kind = kind || 'producto';
  db.contador[kind] = db.contador[kind] || 1;
  const n = db.contador[kind]++;
  return kind[0] + n + '_' + Date.now().toString(36);
}

function escapeHtml(str){
  if(str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function fmtMoney(n){
  n = Number(n) || 0;
  return 'Bs ' + n.toFixed(2);
}

function normalize(str){
  return String(str||'').toUpperCase().trim();
}

// Busca un producto por NOMBRE (descripción), MARCA, CÓDIGO o CÓDIGO DE
// BARRAS. La búsqueda se divide en palabras y cada palabra debe aparecer en
// (nombre O marca O código O código de barras). Así:
//   • "alicate truper" muestra los alicates CUYA MARCA ES Truper.
//   • "pretul" muestra TODOS los productos de la marca Pretul.
//   • "alicate" muestra todos los alicates de cualquier marca.
function productMatchesSearch(p, search){
  const tokens = normalize(search).split(/\s+/).filter(Boolean);
  if(tokens.length === 0) return true;
  const haystack = [
    normalize(p.nombre),
    normalize(p.marca),
    normalize(p.codigo),
    normalize(p.codigoBarras)
  ].join(' ');
  return tokens.every(tok => haystack.includes(tok));
}

function todayISO(){
  return new Date().toISOString();
}

/* ---------- PRECIOS DE PRODUCTO EN MANUALES ----------
   Estructura nueva: precioDistribuidor → descuento (%) → precioCompra → precioVenta.
   (Ya no se usa "precio de marca" en Manuales; Eléctricas conserva su estructura.)
   Los productos viejos que todavía no tienen estos campos se leen así: el antiguo
   "precio de marca" pasa a ser el precio distribuidor y el descuento se deduce. */
const r2n = n => Math.round(n * 100) / 100;
function numONaN(v){
  if(v === undefined || v === null || String(v).trim() === '') return NaN;
  return parseFloat(String(v).replace(',', '.'));
}
function celdaVacia(v){ return v === undefined || v === null || String(v).trim() === ''; }
function precioDistribuidorDe(p){
  if(!p) return 0;
  if(p.precioDistribuidor !== undefined && p.precioDistribuidor !== null && p.precioDistribuidor !== '' && !isNaN(Number(p.precioDistribuidor))) return Number(p.precioDistribuidor);
  return Number(p.precioMarca) > 0 ? Number(p.precioMarca) : (Number(p.precioCompra) || 0);
}
function descuentoDe(p){
  if(!p) return 0;
  if(p.descuento !== undefined && p.descuento !== null && p.descuento !== '' && !isNaN(Number(p.descuento))) return Number(p.descuento);
  const dist = precioDistribuidorDe(p), comp = Number(p.precioCompra) || 0;
  if(dist > 0 && comp >= 0 && comp <= dist) return r2n((1 - comp / dist) * 100);
  return 0;
}
// A partir de lo que haya (NaN = vacío) completa el tercero:
//   distribuidor + descuento → compra;  distribuidor + compra → descuento.
function resolverPrecios(dist, desc, compra){
  if(!isNaN(compra)){
    if(isNaN(dist)) dist = compra;
    desc = dist > 0 ? Math.min(100, Math.max(0, r2n((1 - compra / dist) * 100))) : 0;
  }else if(!isNaN(dist)){
    desc = isNaN(desc) ? 0 : Math.min(100, Math.max(0, desc));
    compra = r2n(dist * (1 - desc / 100));
  }else{
    dist = 0; desc = 0; compra = 0;
  }
  return { dist, desc, compra };
}
// Descuento de una celda de Excel: acepta 40, "40%" y 0,4 (Excel guarda 40% como 0,4).
function parseDescuentoCelda(cel, dist, compra){
  if(celdaVacia(cel)) return NaN;
  const txt = String(cel).trim();
  const d = parsePrecio(txt.replace('%', ''));
  if(isNaN(d)) return NaN;
  if(!txt.includes('%') && d > 0 && d <= 1){
    if(dist > 0 && compra >= 0){
      const der = (1 - compra / dist) * 100;
      if(Math.abs(der - d * 100) < 0.5) return d * 100;
    }else if(isNaN(compra) && d < 1){
      return d * 100;
    }
  }
  return d;
}
// Aplica los precios de un formulario (Productos / borradores) al producto, según el dueño.
function aplicarPreciosProductoForm(p, data){
  if(esProductoElectrico(p)){
    p.precioCompra = parseFloat(data.precioCompra) || 0;
    p.precioMarca = parseFloat(data.precioMarca) || 0;
    p.precioVenta = parseFloat(data.precioVenta) || 0;
    return;
  }
  const r = resolverPrecios(numONaN(data.precioDistribuidor), numONaN(data.descuento), numONaN(data.precioCompra));
  p.precioDistribuidor = r.dist;
  p.descuento = r.desc;
  p.precioCompra = r.compra;
  p.precioMarca = 0;
  p.precioVenta = parseFloat(data.precioVenta) || 0;
}

/* ---------- PRECIOS = ÚLTIMO INGRESO ----------
   Los precios del producto (distribuidor, descuento, compra y venta) son SIEMPRE
   los del ÚLTIMO ingreso registrado (el de fecha más reciente). Se recalculan
   cada vez que cambia la lista de ingresos (llegan de la nube, se registra,
   se borra o se importa uno). Si un producto no tiene ingresos, conserva los
   precios que ya tenía. Eléctricas: precio de compra y de venta. */
const PRECIOS_PEND_KEY = 'fs_precios_por_subir_';
function preciosPendLeer(modo){
  try{ const a = JSON.parse(localStorage.getItem(PRECIOS_PEND_KEY + (modo || currentModo)) || '[]'); return Array.isArray(a) ? a : []; }
  catch(e){ return []; }
}
function preciosPendGuardar(modo, arr){
  try{
    if(arr.length) localStorage.setItem(PRECIOS_PEND_KEY + (modo || currentModo), JSON.stringify(arr));
    else localStorage.removeItem(PRECIOS_PEND_KEY + (modo || currentModo));
  }catch(e){ /* ignorar */ }
}
// Sube a la nube los productos cuyo precio cambió por un ingreso (solo con el suich encendido),
// para que los demás dispositivos y los invitados vean los precios más recientes.
function subirPreciosPendientes(){
  try{
    if(!db || currentRole === 'guest' || !esMaestro()) return;
    if(!(firebaseToggleOn() && fbConfigOk(currentModo))) return;
    const ids = preciosPendLeer(currentModo);
    if(!ids.length) return;
    const set = new Set(ids);
    const lista = (db.productos || []).filter(p => p && set.has(String(p.id)));
    preciosPendGuardar(currentModo, []);
    if(lista.length) syncProductoDocs(lista, currentModo);
  }catch(e){ console.error('Error subiendo precios de ingresos', e); }
}
function compraTiempo(c){
  const t = new Date(c && c.fecha).getTime();
  return isNaN(t) ? 0 : t;
}
function compraEsMasNueva(a, b){
  if(!b) return true;
  const ta = compraTiempo(a), tb = compraTiempo(b);
  if(ta !== tb) return ta > tb;
  const sa = Number(a._ts) || 0, sb = Number(b._ts) || 0;
  if(sa !== sb) return sa > sb;
  return String(a.id || '') > String(b.id || '');
}
function numValido(v){
  return v !== undefined && v !== null && String(v).trim() !== '' && !isNaN(Number(v));
}
// Copia al producto los precios de ese ingreso. Devuelve true si algo cambió.
function aplicarPreciosDeIngresoAProducto(p, c){
  let cambio = false;
  const poner = (campo, val) => {
    if(p[campo] === undefined || Number(p[campo]) !== val){ p[campo] = val; cambio = true; }
  };
  if(!numValido(c.precioUnitario)) return false;
  const compra = Number(c.precioUnitario);
  if(esProductoElectrico(p)){
    poner('precioCompra', compra);
  }else{
    let dist = numValido(c.precioDistribuidor) ? Number(c.precioDistribuidor) : precioDistribuidorDe(p);
    if(compra > dist) dist = compra;
    let desc = numValido(c.descuento) ? Number(c.descuento) : (dist > 0 ? r2n((1 - compra / dist) * 100) : 0);
    poner('precioDistribuidor', dist);
    poner('descuento', desc);
    poner('precioCompra', compra);
    if(Number(p.precioMarca) !== 0){ p.precioMarca = 0; cambio = true; }
  }
  if(numValido(c.precioVenta)) poner('precioVenta', Number(c.precioVenta));
  if(cambio) touchProducto(p);
  return cambio;
}
// Recorre los ingresos y deja a cada producto con los precios de su último ingreso.
function aplicarPreciosDeUltimosIngresos(){
  try{
    if(!db || !Array.isArray(db.productos) || !Array.isArray(db.compras) || !db.compras.length) return [];
    const porId = new Map(), porCod = new Map();
    db.productos.forEach(p => {
      if(!p) return;
      if(p.id) porId.set(String(p.id), p);
      const k = normalize(p.codigo);
      if(k && !porCod.has(k)) porCod.set(k, p);
    });
    const ultimo = new Map();
    db.compras.forEach(c => {
      if(!c) return;
      const p = (c.productoId && porId.get(String(c.productoId))) || porCod.get(normalize(c.codigo));
      if(!p) return;
      const prev = ultimo.get(p);
      if(!prev || compraEsMasNueva(c, prev)) ultimo.set(p, c);
    });
    const cambiados = [];
    ultimo.forEach((c, p) => { if(aplicarPreciosDeIngresoAProducto(p, c)) cambiados.push(p); });
    if(cambiados.length){
      persistLocalCache();
      if(currentRole !== 'guest'){
        const ids = new Set(preciosPendLeer(currentModo));
        cambiados.forEach(p => { if(p.id) ids.add(String(p.id)); });
        preciosPendGuardar(currentModo, Array.from(ids));
      }
    }
    subirPreciosPendientes();
    return cambiados;
  }catch(e){ console.error('Error aplicando precios del último ingreso', e); return []; }
}

/* ---------- FECHA Y HORA DE BOLIVIA (UTC-4, sin horario de verano) ----------
   Todas las fechas de la app se calculan con la hora de Bolivia, sin importar la
   zona horaria que tenga configurada la computadora o el celular. Así lo que se
   registra el 5 de octubre aparece siempre como 5 de octubre. */
const BOLIVIA_OFFSET_H = 4; // Bolivia = UTC-4
function boliviaParts(date){
  const t = new Date((date ? new Date(date) : new Date()).getTime() - BOLIVIA_OFFSET_H * 3600000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(),
           h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds() };
}
// "YYYY-MM-DD" del día de Bolivia al que pertenece ese instante (por defecto, ahora).
function boliviaDateKey(date){
  const p = boliviaParts(date);
  return p.y + '-' + String(p.m).padStart(2,'0') + '-' + String(p.d).padStart(2,'0');
}
// Instante (ISO) de un día de Bolivia. Si no se da hora, usa la hora actual de Bolivia.
// boliviaStamp('2026-10-05') → ese día con la hora de ahora; boliviaStamp('2026-10-05','14:30').
function boliviaStamp(dayKey, horaStr){
  const n = boliviaParts();
  let y = n.y, m = n.m, d = n.d, hh = n.h, mi = n.mi, s = n.s;
  if(/^\d{4}-\d{2}-\d{2}$/.test(dayKey || '')){
    const p = dayKey.split('-').map(Number); y = p[0]; m = p[1]; d = p[2];
  }
  if(/^\d{2}:\d{2}$/.test(horaStr || '')){
    const hm = horaStr.split(':').map(Number); hh = hm[0]; mi = hm[1]; s = 0;
  }
  return new Date(Date.UTC(y, m - 1, d, hh + BOLIVIA_OFFSET_H, mi, s)).toISOString();
}

// Construye un timestamp ISO del DÍA indicado (YYYY-MM-DD) usando la HORA local
// ACTUAL. La fecha se guarda con hora para que, al mostrarla, coincida con el día
// seleccionado en Ventas (los timestamps "solo fecha" tipo new Date('2026-09-07')
// retroceden un día en zonas detrás de UTC, como Bolivia).
function stampForDay(dayKey){
  return boliviaStamp(dayKey);
}

/* -------------------------------------------------------------------------
   2b. IMÁGENES DE PRODUCTOS (LOCALES — IndexedDB, NO van a Firebase)
   -------------------------------------------------------------------------
   Cada imagen se guarda SOLO en este dispositivo (IndexedDB), separada de la
   base de datos que se sincroniza a Firebase. Así los ~1300 productos pueden
   tener foto sin ocupar espacio en la nube. La imagen queda ligada al id del
   producto y solo la ve este dispositivo.
   ------------------------------------------------------------------------- */
const IMG_DB_NAME = 'stockferre_imagenes_v1';
let imgDB = null;
let imgCache = {}; // productId -> arreglo de dataURLs, del modo actual
let imgUrlCache = {}; // productId -> arreglo con la URL original de cada foto (si vino de un link)

function imgStoreName(modo){
  return 'imgs_' + (modo || currentModo);
}

function openImgDB(){
  return new Promise((resolve, reject)=>{
    if(imgDB){ resolve(imgDB); return; }
    if(typeof indexedDB === 'undefined'){ reject(new Error('IndexedDB no disponible')); return; }
    const req = indexedDB.open(IMG_DB_NAME, 1);
    req.onupgradeneeded = (e)=>{
      const db = e.target.result;
      if(!db.objectStoreNames.contains('imgs_manual')) db.createObjectStore('imgs_manual');
      if(!db.objectStoreNames.contains('imgs_electrico')) db.createObjectStore('imgs_electrico');
    };
    req.onsuccess = ()=>{ imgDB = req.result; resolve(imgDB); };
    req.onerror = ()=> reject(req.error || new Error('IndexedDB error'));
  });
}

// Devuelve la PRIMERA foto del producto (la que se ve en la tabla y detalles).
function getImage(productId){
  const arr = productId ? (imgCache[productId] || []) : [];
  return Array.isArray(arr) && arr.length ? arr[0] : '';
}

const MAX_IMGS = 3;

// Devuelve TODAS las fotos del producto (para el carrusel).
function getImages(productId){
  const arr = productId ? (imgCache[productId] || []) : [];
  return Array.isArray(arr) ? arr.slice() : [];
}

function getImageCount(productId){
  return productId ? getImages(productId).length : 0;
}

// Devuelve el LINK original con que se cargó la primera foto (si vino de una URL).
// Se usa para exportarlo en la columna IMAGEN y tener un respaldo del origen.
function getImageUrl(productId){
  const arr = productId ? (imgUrlCache[productId] || []) : [];
  return Array.isArray(arr) && arr.length ? (arr[0] || '') : '';
}

/* -------------------------------------------------------------------------
   MINIATURAS PEREZOSAS: las filas que están fuera de pantalla NO decodifican
   su foto de golpe; se pintan con un marcador y la foto se muestra recién
   cuando el usuario se acerca (IntersectionObserver). Así una lista larga de
   productos con foto carga mucho más rápido.
   ------------------------------------------------------------------------- */
const IMG_LAZY_FIRST = 10; // filas iniciales que sí se pintan de inmediato (menos = más rápido en móvil)
let imgLazyObserver = null;
let imgLazyObserved = new Set();

function isMobile(){ return window.innerWidth < 768; }

function getImgLazyObserver(){
  if(imgLazyObserver) return imgLazyObserver;
  if(typeof IntersectionObserver === 'undefined') return null;
  imgLazyObserver = new IntersectionObserver(entries=>{
    for(const entry of entries){
      if(entry.isIntersecting) hydrateLazyThumb(entry.target);
    }
  }, { rootMargin: isMobile() ? '100px' : '250px' });
  return imgLazyObserver;
}

function hydrateLazyThumb(el){
  if(!el || el.dataset.loaded) return;
  el.dataset.loaded = '1';
  const pid = el.dataset.lazyImg;
  const obs = getImgLazyObserver();
  if(obs) obs.unobserve(el);
  imgLazyObserved.delete(el);
  const img = pid ? getImage(pid) : '';
  if(img){
    el.innerHTML = `<img src="${img}" class="prod-thumb" alt="" data-img-product="${pid}" decoding="async" loading="lazy">`;
  }
}

function armImgLazyLoader(scope){
  const obs = getImgLazyObserver();
  if(!obs || !scope) return;
  scope.querySelectorAll('.prod-thumb-lazy').forEach(el=>{
    if(imgLazyObserved.has(el)) return;
    imgLazyObserved.add(el);
    obs.observe(el);
  });
}

function resetImgLazy(){
  if(imgLazyObserver){
    imgLazyObserved.forEach(el=> imgLazyObserver.unobserve(el));
    imgLazyObserved = new Set();
  }
}

/* -------------------------------------------------------------------------
   LIGHTBOX: muestra una imagen en pantalla completa al hacer clic
   ------------------------------------------------------------------------- */
function openImageLightbox(src){
  if(!src) return;
  const lb = document.getElementById('imgLightbox');
  const img = document.getElementById('imgLightboxImg');
  if(!lb || !img) return;
  img.src = src;
  lb.classList.add('open');
}
function closeImageLightbox(){
  const lb = document.getElementById('imgLightbox');
  if(lb) lb.classList.remove('open');
}

function loadImagesFromStore(modo){
  return openImgDB().then(db => new Promise(resolve=>{
    const storeName = imgStoreName(modo);
    if(!db.objectStoreNames.contains(storeName)){ resolve(imgCache); return; }
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = ()=>{
      (req.result || []).forEach(item => {
        if(item && item.id){
          // Normaliza a arreglos. Las imágenes guardadas con la versión vieja
          // de la app eran UNA sola cadena: se convierten a un arreglo de 1.
          const dataArr = Array.isArray(item.data) ? item.data : (item.data ? [item.data] : []);
          let urlArr = Array.isArray(item.url) ? item.url : (item.url ? [item.url] : []);
          // Imágenes viejas guardadas como URL directa (sin dataURL): recupera el link.
          if(dataArr.length === 1 && !urlArr[0] && /^https?:\/\//i.test(String(dataArr[0]))) urlArr = [dataArr[0]];
          imgCache[item.id] = dataArr;
          imgUrlCache[item.id] = urlArr;
        }
      });
      resolve(imgCache);
    };
    req.onerror = ()=> resolve(imgCache);
  })).catch(err=>{ console.error('Error leyendo imágenes', err); imgCache = {}; imgUrlCache = {}; return imgCache; });
}

// Carga las imágenes del modo indicado. En modo invitado mezcla ambos modos
// (Manuales + Eléctricas) porque el invitado ve productos de los dos.
function loadImagesForModo(modo){
  const m = modo || currentModo;
  imgCache = {};
  imgUrlCache = {};
  if(m === 'invitado'){
    return Promise.all([loadImagesFromStore('manual'), loadImagesFromStore('electrico')])
      .then(()=> imgCache);
  }
  return loadImagesFromStore(m);
}

// AÑADE una foto más al producto (un producto puede tener varias). Lee primero
// las fotos que YA estaban guardadas en IndexedDB (no confía en la caché), así
// nunca se pierden ni se pisan las fotos existentes al añadir una nueva.
function saveImageLocal(productId, data, url){
  if(!productId || !data) return Promise.resolve(false);
  return openImgDB().then(db => new Promise(resolve=>{
    const store = imgStoreName();
    if(!db.objectStoreNames.contains(store)){
      console.error('Tienda de imágenes no existe: ' + store);
      resolve(false);
      return;
    }
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    const getReq = os.get(productId);
    getReq.onsuccess = ()=>{
      const prev = getReq.result || null;
      const dataArr = prev && Array.isArray(prev.data) ? prev.data.slice()
                     : (prev && prev.data ? [prev.data] : []);
      const urlArr = prev && Array.isArray(prev.url) ? prev.url.slice()
                     : (prev && prev.url ? [prev.url] : []);
      if(dataArr.length >= MAX_IMGS){ resolve(false); return; }
      dataArr.push(data);
      urlArr.push(url || '');
      os.put({ id: productId, data: dataArr, url: urlArr }, productId);
      tx.oncomplete = ()=>{ imgCache[productId] = dataArr; imgUrlCache[productId] = urlArr; resolve(true); };
      tx.onerror = ()=>{ console.error('Error guardando imagen', tx.error); resolve(false); };
    };
    getReq.onerror = ()=>{ console.error('Error leyendo imagen', getReq.error); resolve(false); };
  })).catch(err=>{ console.error('Error guardando imagen', err); return false; });
}

// REEMPLAZA todas las fotos del producto por un arreglo (se usa al restaurar
// un backup, que trae todas las fotos juntas). Si el arreglo está vacío borra.
function saveImagesLocal(productId, dataArr, urlArr){
  if(!productId) return Promise.resolve(false);
  dataArr = (Array.isArray(dataArr) ? dataArr : (dataArr ? [dataArr] : [])).filter(Boolean).slice(0, MAX_IMGS);
  urlArr = Array.isArray(urlArr) ? urlArr : (urlArr ? [urlArr] : []);
  urlArr = urlArr.slice(0, dataArr.length);
  return openImgDB().then(db => new Promise(resolve=>{
    const store = imgStoreName();
    const tx = db.transaction(store, 'readwrite');
    if(dataArr.length === 0) tx.objectStore(store).delete(productId);
    else tx.objectStore(store).put({ id: productId, data: dataArr, url: urlArr }, productId);
    tx.oncomplete = ()=>{
      if(dataArr.length === 0){ delete imgCache[productId]; delete imgUrlCache[productId]; }
      else{ imgCache[productId] = dataArr.slice(); imgUrlCache[productId] = urlArr.slice(); }
      resolve(true);
    };
    tx.onerror = ()=>{ console.error('Error guardando imágenes', tx.error); resolve(false); };
  })).catch(err=>{ console.error('Error guardando imágenes', err); return false; });
}

// Quita UNA foto del producto (por su posición dentro del arreglo).
function removeImageAtLocal(productId, index){
  return openImgDB().then(db => new Promise(resolve=>{
    const store = imgStoreName();
    if(!db.objectStoreNames.contains(store)){
      console.error('Tienda de imágenes no existe: ' + store);
      resolve(false);
      return;
    }
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    const getReq = os.get(productId);
    getReq.onsuccess = ()=>{
      const prev = getReq.result || null;
      const dataArr = prev && Array.isArray(prev.data) ? prev.data.slice()
                     : (prev && prev.data ? [prev.data] : []);
      const urlArr = prev && Array.isArray(prev.url) ? prev.url.slice()
                     : (prev && prev.url ? [prev.url] : []);
      dataArr.splice(index, 1);
      urlArr.splice(index, 1);
      if(dataArr.length === 0) os.delete(productId);
      else os.put({ id: productId, data: dataArr, url: urlArr }, productId);
      tx.oncomplete = ()=>{
        if(dataArr.length === 0){ delete imgCache[productId]; delete imgUrlCache[productId]; }
        else{ imgCache[productId] = dataArr; imgUrlCache[productId] = urlArr; }
        resolve(true);
      };
      tx.onerror = ()=>{ console.error('Error borrando imagen', tx.error); resolve(false); };
    };
    getReq.onerror = ()=>{ console.error('Error leyendo imagen', getReq.error); resolve(false); };
  })).catch(err=>{ console.error('Error borrando imagen', err); return false; });
}

// Quita TODAS las fotos del producto (se usa al borrar el producto).
function removeImageLocal(productId){
  if(!productId) return Promise.resolve(false);
  return openImgDB().then(db => new Promise(resolve=>{
    const store = imgStoreName();
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(productId);
    tx.oncomplete = ()=>{ delete imgCache[productId]; delete imgUrlCache[productId]; resolve(true); };
    tx.onerror = ()=>{ console.error('Error borrando imagen', tx.error); resolve(false); };
  })).catch(err=>{ console.error('Error borrando imagen', err); return false; });
}

// Pasa las fotos de un producto descartado por DUPLICADO (mismo código) al producto
// que se queda. Solo COPIA (nunca borra la foto original) y nunca pisa una foto
// que el producto ganador ya tenga. Los ids son únicos, así que se busca en las
// dos tiendas de fotos (Manuales y Eléctricas) sin mezclar nada.
function migrarFotosDeDuplicados(pares){
  Promise.resolve().then(async ()=>{
    let movido = false;
    const idb = await openImgDB();
    for(const par of pares){
      const from = par[0], to = par[1];
      for(const store of ['imgs_manual', 'imgs_electrico']){
        if(!idb.objectStoreNames.contains(store)) continue;
        const r = await new Promise(resolve => {
          try{
            const tx = idb.transaction(store, 'readwrite');
            const os = tx.objectStore(store);
            const gSrc = os.get(from);
            gSrc.onsuccess = ()=>{
              const src = gSrc.result;
              const sd = src && Array.isArray(src.data) ? src.data.slice() : (src && src.data ? [src.data] : []);
              if(!sd.length){ resolve(null); return; }
              const gDst = os.get(to);
              gDst.onsuccess = ()=>{
                const dst = gDst.result;
                const dd = dst && Array.isArray(dst.data) ? dst.data : (dst && dst.data ? [dst.data] : []);
                if(dd.length){ resolve(null); return; } // el que se queda ya tiene foto
                const su = src && Array.isArray(src.url) ? src.url.slice(0, sd.length) : (src && src.url ? [src.url] : []);
                os.put({ id: to, data: sd, url: su }, to);
                tx.oncomplete = ()=> resolve({ data: sd, url: su, store });
              };
              gDst.onerror = ()=> resolve(null);
            };
            gSrc.onerror = ()=> resolve(null);
            tx.onerror = ()=> resolve(null);
          }catch(e){ resolve(null); }
        });
        if(r && (r.store === 'imgs_' + currentModo || currentModo === 'invitado')){
          imgCache[to] = r.data; imgUrlCache[to] = r.url; movido = true;
        }
      }
    }
    if(movido){ try{ rerenderCurrentView(); }catch(e){} }
  }).catch(err => console.warn('No se pudieron migrar fotos de duplicados', err));
}

// Borra las fotos locales de UN solo modo (Manuales o Eléctricas).
function clearImagesForModo(modo){
  if(modo !== 'manual' && modo !== 'electrico') return Promise.resolve(true);
  return openImgDB().then(idb => new Promise(resolve => {
    const store = 'imgs_' + modo;
    if(!idb.objectStoreNames.contains(store)){ resolve(true); return; }
    const tx = idb.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    tx.oncomplete = ()=> resolve(true);
    tx.onerror = ()=> resolve(false);
  })).catch(err => { console.error('Error limpiando imágenes del modo ' + modo, err); return false; });
}

// Borra TODAS las imágenes de ambos modos (ya no lo usa ningún botón; se conserva por compatibilidad).
function clearAllImages(){
  return openImgDB().then(db => new Promise(resolve=>{
    const tx = db.transaction(['imgs_manual','imgs_electrico'], 'readwrite');
    tx.objectStore('imgs_manual').clear();
    tx.objectStore('imgs_electrico').clear();
    tx.oncomplete = ()=>{ imgCache = {}; imgUrlCache = {}; resolve(true); };
    tx.onerror = ()=> resolve(false);
  })).catch(err=>{ console.error('Error limpiando imágenes', err); return false; });
}

// Reduce UNA imagen ya cargada (dataURL) a un tamaño razonable (máx. 400px)
// y la convierte a JPEG de buena calidad: ocupa poco en el dispositivo y es
// lo que sale en el CSV. Las imágenes pegadas por URL también pasan por aquí
// (si no, se guardarían en tamaño original y podrían pesar varios MB cada una).
function compressDataURL(dataUrl){
  return new Promise((resolve, reject)=>{
    const img = new Image();
    img.onload = ()=>{
      const MAX = 400;
      let w = img.width || MAX;
      let h = img.height || MAX;
      if(w > MAX || h > MAX){
        const ratio = Math.min(MAX / w, MAX / h);
        w = Math.round(w * ratio);
        h = Math.round(h * ratio);
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      try{
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      }catch(err){
        console.warn('No se pudo comprimir, se usará la imagen original', err);
        resolve(dataUrl); // fallback: la imagen original
      }
    };
    img.onerror = ()=> reject(new Error('No se pudo leer la imagen'));
    img.src = dataUrl;
  });
}

function compressImage(file){
  return new Promise((resolve, reject)=>{
    const reader = new FileReader();
    reader.onload = ()=>{
      compressDataURL(reader.result).then(resolve, reject);
    };
    reader.onerror = ()=> reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// Descarga una imagen desde una URL y la convierte a dataURL local.
// POR QUÉ ALGUNAS URLS FUNCIONAN Y OTRAS NO: fetch() necesita que el sitio de
// la imagen envíe la cabecera CORS ("Access-Control-Allow-Origin"). Google,
// Facebook, Pinterest y muchos otros la bloquean, así que el fetch directo
// falla con error de CORS. Para esos casos se reintenta a través de servidores
// proxy con CORS abierto (allorigins, weserv y corsproxy). También se valida
// que la respuesta sea realmente una imagen, no una página HTML de error.
function fetchImageAsDataURL(url){
  url = String(url||'').trim();
  if(!url) return Promise.reject(new Error('La URL está vacía'));
  // Ya es una imagen local (dataURL): se usa tal cual, sin descargarla.
  if(url.startsWith('data:image/')) return Promise.resolve(url);
  if(!/^https?:\/\//i.test(url)){
    return Promise.reject(new Error('La URL debe empezar con http:// o https://'));
  }

  const blobToDataURL = (blob) => new Promise((resolve, reject)=>{
    const reader = new FileReader();
    reader.onload = ()=> resolve(reader.result);
    reader.onerror = ()=> reject(reader.error);
    reader.readAsDataURL(blob);
  });

  // Confirma que el contenido sea una imagen de verdad cargándola en un <img>.
  // Algunos servidores mandan la foto con tipo "application/octet-stream"
  // (por eso revisar solo el tipo MIME descartaba imágenes válidas), y una
  // página HTML de error jamás cargará como imagen.
  const validarImagen = (dataUrl) => new Promise((resolve, reject)=>{
    const img = new Image();
    img.onload = ()=> resolve(dataUrl);
    img.onerror = ()=> reject(new Error('El link no apunta directamente a una imagen'));
    img.src = dataUrl;
  });

  // Límite de 20s por intento: si un servidor se cuelga o tarda mucho, se
  // descarta ese intento en vez de esperar indefinidamente.
  const conTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((_, reject)=> setTimeout(()=> reject(new Error('Tiempo de espera agotado')), ms))
  ]);

  const descargar = (fullUrl) =>
    conTimeout(
      fetch(fullUrl, { mode: 'cors', redirect: 'follow' })
        .then(r => { if(!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); })
        .then(blobToDataURL)
        .then(validarImagen),
      20000
    );

  // Se prueban TODAS las vías a la vez (la URL original + 3 proxies) y se usa
  // la primera que funcione. Antes se probaban una detrás de otra, así que
  // cada intento lento sumaba su espera al siguiente; en paralelo la demora
  // es la de una sola descarga.
  const proxied = [
    LOCAL_PROXY + '/api/proxy?url=' + encodeURIComponent(url),
    'https://api.allorigins.win/raw?url=' + encodeURIComponent(url),
    'https://images.weserv.nl/?url=' + encodeURIComponent(url.replace(/^https?:\/\//i, '')),
    'https://corsproxy.io/?url=' + encodeURIComponent(url)
  ];
  return primeraExito([url, ...proxied].map(descargar)).catch(()=>{
    throw new Error('El sitio no permite compartir la imagen. Descárgala y súbela con "📁 Del dispositivo".');
  });
}

// Resuelve con el primer resultado exitoso de la lista de promesas y solo
// falla cuando TODAS fallaron (equivale a Promise.any, sin depender de que el
// navegador lo soporte).
function primeraExito(promises){
  return new Promise((resolve, reject)=>{
    let pendientes = promises.length;
    let ultimoError = null;
    promises.forEach(p=>{
      Promise.resolve(p).then(resolve, err=>{
        ultimoError = err;
        pendientes--;
        if(pendientes === 0) reject(ultimoError || new Error('fallo'));
      });
    });
  });
}

/* -------------------------------------------------------------------------
   3. PRODUCTOS — CRUD
   ------------------------------------------------------------------------- */

// Busca por código interno O por código de barras (para que escanear un
// código de barras real también encuentre el producto)
function getProductoByCodigo(codigo){
  const c = normalize(codigo);
  if(!c) return null;
  return db.productos.find(p => normalize(p.codigo) === c || (p.codigoBarras && normalize(p.codigoBarras) === c)) || null;
}

// Busca un producto SOLO por su código (no por código de barras ni por nombre).
// Los ingresos usan esta búsqueda para saber a qué producto sumar el stock.
function getProductoPorCodigo(codigo){
  const c = normalize(codigo);
  if(!c) return null;
  return db.productos.find(p => normalize(p.codigo) === c) || null;
}

function getProductoById(id){
  return db.productos.find(p => p.id === id) || null;
}

function upsertCategoria(nombre){
  const n = String(nombre||'').trim();
  if(!n) return;
  const exists = db.categorias.some(c => normalize(c) === normalize(n));
  if(!exists) db.categorias.push(n);
}

function saveProducto(data){
  const maestro = esMaestro();
  upsertCategoria(data.categoria);

  if(data.id){
    const p = getProductoById(data.id);
    if(!p) return null;
    // Código y marca solo los cambia la PC maestra; lo demás (descripción,
    // categoría, código de barras, precios) es editable desde cualquier dispositivo.
    if(maestro){
      p.codigo = data.codigo.trim();
      p.marca = data.marca.trim();
    }
    p.nombre = data.nombre.trim();
    p.categoria = data.categoria.trim();
    p.codigoBarras = (data.codigoBarras||'').trim();
    aplicarPreciosProductoForm(p, data);
    touchProducto(p);
    saveDB();
    syncProductoDoc(p); // mantiene el documento del producto en la nube al día
    return p;
  }else{
    // Si ya existe un producto con ese código, actualízalo en vez de duplicar
    const existing = getProductoByCodigo(data.codigo);
    if(existing){
      existing.nombre = data.nombre.trim();
      if(maestro) existing.marca = data.marca.trim();
      existing.categoria = data.categoria.trim();
      existing.codigoBarras = (data.codigoBarras||'').trim() || existing.codigoBarras;
      aplicarPreciosProductoForm(existing, data);
      touchProducto(existing);
      saveDB();
      syncProductoDoc(existing);
      return existing;
    }
    // Los productos NUEVOS solo se crean desde la ventana de INGRESOS (uno por
    // uno, Excel de ingresos o PDF). Desde Productos ya no se pueden crear.
    toast('Los productos nuevos solo se crean desde Ingresos', 'error');
    return null;
  }
}

function deleteProducto(id){
  if(!esMaestro()){ toast('Solo la PC principal puede borrar productos', 'error'); return; }
  confirmDialog('Eliminar producto', '¿Seguro que quieres eliminar este producto? Esta acción no se puede deshacer.', ()=>{
    const p = getProductoById(id);
    db.productos = db.productos.filter(x => x.id !== id);
    marcarBorrado('productos', id); // el borrado viaja a los otros dispositivos
    saveDB();
    removeImageLocal(id); // también quita su imagen local
    if(p) deleteProductoDoc(p); // también lo quita de la nube
    renderProductos();
    renderCategorias();
    toast('Producto eliminado', 'success');
  });
}

/* -------------------------------------------------------------------------
   4b. VENTAS
   ------------------------------------------------------------------------- */

function saveVenta(data){
  const cantidad = parseFloat(data.cantidad) || 0;
  const total = parseFloat(data.total) || 0;
  const precioUnitario = cantidad > 0 ? total / cantidad : 0;
  const venta = {
    id: uid('venta'),
    codigo: data.codigo,
    nombre: data.nombre,
    cantidad,
    precioUnitario,
    total,
    metodoPago: data.metodoPago,
    qrPersona: data.qrPersona || '',
    efectivoMonto: parseFloat(data.efectivoMonto) || 0,
    qrMonto: parseFloat(data.qrMonto) || 0,
    // Se guarda en el día que se está viendo en Ventas (si es "Todas", hoy)
    // y con la HORA actual al momento de registrar. Así la fecha y hora que
    // se muestran coinciden con el día seleccionado en Ventas.
    fecha: data.fecha || stampForDay(ventaFilterDateKey())
  };

  // En modo invitado la venta se guarda en su propia base (aislada).
  if(currentModo === 'invitado'){
    // Etiqueta la venta con el modo de origen (manual/electrico) para
    // poder mostrar el punto de color y devolver stock al modo correcto.
    const prod = db.productos.find(p => normalize(p.codigo) === normalize(data.codigo));
    venta.modoOrigin = (data.modoDestino) || (prod && prod.modoOrigin) || 'manual';
    guestCommitVenta(venta, data, cantidad);
    return venta;
  }

  db.ventas.unshift(venta);

  // El dinero recibido por la venta (efectivo o QR) se suma al efectivo actual
  db.finanzas = db.finanzas || {};
  db.finanzas.caja = (Number(db.finanzas.caja) || 0) + total;

  // Descuenta del stock del producto (si es un producto real, no "OTRO").
  // Se permite que el stock quede en 0 o negativo: la venta nunca se bloquea.
  const p = getProductoByCodigo(data.codigo);
  if(p){
    p.stock = (p.stock || 0) - cantidad;
    touchProducto(p);
    applyStockDelta(p, -cantidad); // descuenta también en la nube, de forma atómica
  }

  saveDB();
  syncVentaDoc(venta, currentModo); // sube a la colección del dominio actual
  return venta;
}

// El invitado vende productos de ambos modos: la venta se guarda en su
// propia base (aislada), pero el stock se descuenta del modo al que
// pertenece el producto.
function guestCommitVenta(venta, data, cantidad){
  const modo = data.modoDestino || 'manual';
  const modoDB = loadModoDB(modo);
  const p = findProductoInDB(modoDB, data.codigo);
  if(p){
    p.stock = (p.stock || 0) - cantidad;
    touchProducto(p);
    applyStockDelta(p, -cantidad, modo); // descuenta stock en la nube del modo
    persistModoDB(modo, modoDB);
  }
  // El catálogo combinado del invitado (lo que muestra la pestaña Productos)
  // debe reflejar el stock al instante, o se vería desactualizado al vender.
  const mainProd = db.productos.find(x => normalize(x.codigo) === normalize(data.codigo));
  if(mainProd){
    mainProd.stock = (parseFloat(mainProd.stock) || 0) - cantidad;
  }
  // La venta se escribe en la base PROPIA del invitado (no en la del modo)
  db.ventas.unshift(venta);
  db.finanzas = db.finanzas || {};
  db.finanzas.caja = (Number(db.finanzas.caja) || 0) + (venta.total || 0);
  saveDB();
  syncVentaDoc(venta, 'invitado'); // la venta del invitado vive en su propio dominio
  renderVentas();
  renderProductos();
}

// Borra UNA venta. Antes de borrar se pregunta si se mantiene el inventario:
//   mantenerInventario = true  → el stock NO se toca (solo sale la venta).
//   mantenerInventario = false → la cantidad se devuelve al stock del producto.
function deleteVenta(id, mantenerInventario){
  const venta = db.ventas.find(v => v.id === id);
  if(!venta) return;
  if(!mantenerInventario){
    // Devuelve stock al modo al que pertenece el producto
    let modo = currentModo;
    if(currentModo === 'invitado'){
      const prod = db.productos.find(p => normalize(p.codigo) === normalize(venta.codigo));
      modo = prod && prod.modoOrigin ? prod.modoOrigin : 'manual';
    }
    if(modo !== 'invitado'){
      const modoDB = loadModoDB(modo);
      const p = findProductoInDB(modoDB, venta.codigo);
      if(p){
        p.stock = (p.stock || 0) + venta.cantidad;
        touchProducto(p);
        applyStockDelta(p, venta.cantidad, modo);
        persistModoDB(modo, modoDB);
      }
    }
    // Devuelve el stock también al catálogo en memoria que muestra la pestaña
    // Productos, para que se vea al instante al eliminar la venta (tanto en
    // modo dueño como invitado).
    const live = db.productos.find(x => normalize(x.codigo) === normalize(venta.codigo));
    if(live){
      live.stock = (parseFloat(live.stock) || 0) + venta.cantidad;
    }
  }
  db.ventas = db.ventas.filter(v => v.id !== id);
  marcarBorrado('ventas', id); // el borrado viaja a los otros dispositivos
  deleteVentaDocs([id], currentModo); // borra también el documento de la venta en la nube
  db.finanzas = db.finanzas || {};
  db.finanzas.caja = (Number(db.finanzas.caja) || 0) - (venta.total || 0);
  saveDB();
  renderVentas();
  renderInventario();
  renderProductos();
  renderFinanzas();
  toast('Venta eliminada', 'success');
}

// Vacía TODO el historial de ventas (solo dueño en Manuales y Eléctricas).
// Pregunta lo mismo que al borrar una: si mantener inventario.
function vaciarHistorialVentas(){
  ventaBorrarDialog('Vaciar historial de ventas', '¿Vaciar todo el historial de ventas?\n\n¿Mantener el inventario?\n• Sí = el inventario NO se modifica.\n• No = las cantidades vuelven al stock.',
    ()=> vaciarVentasConStock(false),
    ()=> vaciarVentasConStock(true));
}
function vaciarVentasConStock(restaurarStock){
  if(restaurarStock){
    db.ventas.forEach(v => {
      const modo = v.modoOrigin || currentModo;
      // Devuelve el stock también al catálogo en memoria que muestra Productos.
      const live = db.productos.find(x => normalize(x.codigo) === normalize(v.codigo));
      if(currentModo === 'invitado' && modo !== 'invitado'){
        const modoDB = loadModoDB(modo);
        const p = findProductoInDB(modoDB, v.codigo);
        if(p){
          p.stock = (p.stock || 0) + v.cantidad;
          touchProducto(p);
          applyStockDelta(p, v.cantidad, modo);
          persistModoDB(modo, modoDB);
        }
        if(live){ live.stock = (parseFloat(live.stock) || 0) + v.cantidad; }
      }else{
        const p = getProductoByCodigo(v.codigo);
        if(p){
          p.stock = (p.stock || 0) + v.cantidad;
          touchProducto(p);
          applyStockDelta(p, v.cantidad);
        }
      }
    });
  }
  const ventasIds = (db.ventas || []).map(v => v.id);
  ventasIds.forEach(id => marcarBorrado('ventas', id));
  db.ventas = [];
  deleteVentaDocs(ventasIds, currentModo);
  saveDB();
  renderVentas();
  renderInventario();
  renderProductos();
  toast('Historial de ventas vaciado', 'success');
}

// Recalcula y muestra el Precio Unitario = Precio Total / Cantidad
// cada vez que el usuario cambia alguno de esos dos campos.
function recalcVentaPrecioUnitario(){
  const cantidad = parseFloat(document.getElementById('vCantidad').value);
  const total = parseFloat(document.getElementById('vPrecioTotal').value);
  const unitarioEl = document.getElementById('vPrecioUnitario');
  if(cantidad > 0 && !isNaN(total)){
    unitarioEl.value = fmtMoney(total / cantidad);
  }else{
    unitarioEl.value = '';
  }
}

// En modo invitado muestra de dónde sale el producto y hacia qué base va la
// venta. Para productos reales queda fijo (según el modo del producto); para
// "OTRO" el vendedor elige. Para el dueño no se muestra nada.
function updateVentaDestinoUI(modo, locked){
  const label = document.getElementById('vModoDestinoLabel');
  const sel = document.getElementById('vModoDestino');
  if(!label || !sel) return;
  if(currentModo !== 'invitado'){ label.style.display = 'none'; return; }
  label.style.display = '';
  sel.value = modo;
  sel.disabled = !!locked;
}

// Vuelve el modal de venta a su modo normal ("Registrar venta") y olvida la
// venta que se estaba editando.
function resetVentaEditUI(){
  editingVentaId = null;
  editingVentaModo = null;
  const title = document.querySelector('#modalVenta .modal-header h3');
  if(title) title.textContent = '💰 Registrar venta';
  const btn = document.querySelector('#formVenta button[type="submit"]');
  if(btn) btn.textContent = 'Registrar venta';
}

// Edición de ventas: el invitado (y el dueño) pueden corregir una venta ya
// registrada. Se llena el mismo formulario con los datos y al guardar se
// actualiza la venta, el stock y el efectivo del modo al que pertenece.
function openVentaEditModal(id){
  const v = db.ventas.find(x => x.id === id);
  if(!v){
    toast('No se encontró la venta', 'error');
    return;
  }
  editingVentaId = v.id;
  editingVentaModo = currentModo;
  const title = document.querySelector('#modalVenta .modal-header h3');
  if(title) title.textContent = '✏️ Editar venta';
  const btn = document.querySelector('#formVenta button[type="submit"]');
  if(btn) btn.textContent = 'Guardar cambios';

  const esOtro = v.codigo === 'OTRO';
  document.getElementById('vEsOtro').value = esOtro ? '1' : '0';
  document.getElementById('vNombreDisplayBox').style.display = esOtro ? 'none' : '';
  document.getElementById('vNombreOtroLabel').style.display = esOtro ? '' : 'none';
  document.getElementById('vCodigo').value = v.codigo || '';
  document.getElementById('vNombre').value = v.nombre || '';
  document.getElementById('vNombreDisplay').textContent = v.nombre || v.codigo || '';
  document.getElementById('vNombreOtroInput').value = v.nombre || '';
  document.getElementById('vCantidad').value = v.cantidad;
  document.getElementById('vPrecioTotal').value = v.total;

  // Método de pago y pago mixto.
  const metodo = v.metodoPago || 'efectivo';
  document.getElementById('vMetodoPago').value = metodo;
  document.querySelectorAll('[data-payment-method]').forEach(b=>{
    b.classList.toggle('active', b.dataset.paymentMethod === metodo);
  });
  const splitBox = document.getElementById('vSplitPago');
  if(splitBox){
    splitBox.style.display = metodo === 'mixto' ? '' : 'none';
    document.getElementById('vEfectivoMonto').value = v.efectivoMonto || 0;
    document.getElementById('vQrMonto').value = v.qrMonto || 0;
  }
  // Quién cobró por QR.
  document.getElementById('vQrPersona').value = v.qrPersona || '';
  updateQrTabLabel(document.querySelector('[data-payment-method="qr"]'));
  // Modo destino: editable al editar para permitir cambiar Manuales ↔ Eléctricas.
  const modoVenta = v.modoOrigin || currentModo;
  updateVentaDestinoUI(modoVenta, false);
  recalcVentaPrecioUnitario();
  openModal('modalVenta');
}

// Actualiza una venta existente (cantidad, total, pago) y ajusta el stock y el
// efectivo del modo al que pertenece. Funciona igual para el dueño y para el
// invitado (que guarda en la base del modo de la venta).
function updateVenta(id, oldModo, data){
  const cantidad = parseFloat(data.cantidad) || 0;
  const total = parseFloat(data.total) || 0;
  const precioUnitario = cantidad > 0 ? total / cantidad : 0;
  const v = db.ventas.find(x => x.id === id);
  if(!v) return false;

  const oldCantidad = v.cantidad || 0;
  const oldTotal = v.total || 0;
  const newModo = (currentModo === 'invitado' && data.modoDestino) ? data.modoDestino : oldModo;

  if(v.codigo !== 'OTRO'){
    // Devuelve stock al modo VIEJO
    if(oldModo !== 'invitado'){
      const modoDB = loadModoDB(oldModo);
      const p = findProductoInDB(modoDB, v.codigo);
      if(p){
        p.stock = (p.stock || 0) + oldCantidad;
        touchProducto(p);
        applyStockDelta(p, oldCantidad, oldModo);
        persistModoDB(oldModo, modoDB);
      }
    }
    // Descuenta stock al modo NUEVO
    if(newModo !== 'invitado'){
      const modoDB = loadModoDB(newModo);
      const p = findProductoInDB(modoDB, v.codigo);
      if(p){
        p.stock = (p.stock || 0) - cantidad;
        touchProducto(p);
        applyStockDelta(p, -cantidad, newModo);
        persistModoDB(newModo, modoDB);
      }
    }
  }

  db.finanzas = db.finanzas || {};
  db.finanzas.caja = (Number(db.finanzas.caja) || 0) + (total - oldTotal);

  v.cantidad = cantidad;
  v.precioUnitario = precioUnitario;
  v.total = total;
  v.nombre = data.nombre || v.nombre;
  v.metodoPago = data.metodoPago;
  v.qrPersona = data.qrPersona || '';
  v.efectivoMonto = data.efectivoMonto || 0;
  v.qrMonto = data.qrMonto || 0;
  if(currentModo === 'invitado') v.modoOrigin = newModo;

  saveDB();
  // La venta editada también debe actualizarse en su colección de Firestore
  // para que los demás dispositivos del mismo dominio vean los cambios.
  syncVentaDoc(v, oldModo === 'invitado' || currentModo === 'invitado' ? 'invitado' : (currentModo || oldModo));
  renderVentas();
  renderInventario();
  renderProductos();
  renderFinanzas();
  return true;
}

function openVentaModal(producto){
  resetVentaEditUI();
  document.getElementById('vEsOtro').value = '0';
  document.getElementById('vNombreDisplayBox').style.display = '';
  document.getElementById('vNombreOtroLabel').style.display = 'none';
  // Historial de ingresos del producto que se va a vender: solo para dueños
  // (los invitados no tienen acceso a Ingresos).
  const btnVentaIngresos = document.getElementById('btnVentaVerIngresos');
  if(btnVentaIngresos) btnVentaIngresos.style.display = currentRole === 'guest' ? 'none' : '';
  document.getElementById('vCodigo').value = producto.codigo;
  document.getElementById('vNombreDisplay').textContent = producto.nombre;
  document.getElementById('vNombre').value = producto.nombre;
  document.getElementById('vCantidad').value = 1;
  document.getElementById('vPrecioTotal').value = producto.precioVenta || 0;
  document.querySelectorAll('[data-payment-method]').forEach(btn=>{
    btn.classList.toggle('active', btn.dataset.paymentMethod === 'efectivo');
  });
  document.getElementById('vMetodoPago').value = 'efectivo';
  const qrTabOpen = document.querySelector('[data-payment-method="qr"]');
  if(qrTabOpen) qrTabOpen.textContent = '📱 QR';
  resetSplitPagoUI();
  updateVentaDestinoUI(producto.modoOrigin || 'manual', true);
  recalcVentaPrecioUnitario();
  openModal('modalVenta');
}

// Venta de un producto que NO está en el inventario: se pide una descripción
// libre y un precio. Se registra en el historial de ventas, pero nunca se
// crea como producto ni afecta ningún stock.
function openVentaModalOtro(){
  resetVentaEditUI();
  document.getElementById('vEsOtro').value = '1';
  document.getElementById('vNombreDisplayBox').style.display = 'none';
  document.getElementById('vNombreOtroLabel').style.display = '';
  const btnVentaIngresos = document.getElementById('btnVentaVerIngresos');
  if(btnVentaIngresos) btnVentaIngresos.style.display = 'none';
  document.getElementById('vCodigo').value = '';
  document.getElementById('vNombre').value = '';
  document.getElementById('vNombreOtroInput').value = '';
  document.getElementById('vCantidad').value = 1;
  document.getElementById('vPrecioTotal').value = '';
  document.querySelectorAll('[data-payment-method]').forEach(btn=>{
    btn.classList.toggle('active', btn.dataset.paymentMethod === 'efectivo');
  });
  document.getElementById('vMetodoPago').value = 'efectivo';
  const qrTabOpen = document.querySelector('[data-payment-method="qr"]');
  if(qrTabOpen) qrTabOpen.textContent = '📱 QR';
  resetSplitPagoUI();
  updateVentaDestinoUI('manual', false);
  recalcVentaPrecioUnitario();
  openModal('modalVenta');
  setTimeout(()=> document.getElementById('vNombreOtroInput').focus(), 50);
}

// ---------- REGISTRO RÁPIDO DE VENTAS ----------
// Panel numérico para anotar solo precios. Cada "Siguiente" guarda una venta
// como si fuera "OTRO" (descripción "producto N", cantidad 1, código OTRO,
// pago en efectivo) usando saveVenta, así que sube a Firebase igual que
// cualquier venta y después se puede editar normalmente.
let rapidoNum = 1;
let rapidoPrecio = '';
function rapidoRender(){
  const d = document.getElementById('rrDisplay');
  const n = document.getElementById('rrNombre');
  if(d) d.textContent = 'Bs ' + (rapidoPrecio === '' ? '0' : rapidoPrecio);
  if(n) n.textContent = 'producto';
}
function rapidoResetModo(){
  const rm = document.querySelector('#rrModoBox input[value="manual"]');
  if(rm) rm.checked = true;
}
// Quién cobra el QR en el registro rápido, según desde dónde se registra:
// ventas Manuales -> Abner · ventas Eléctricas -> José · ventas de Invitados -> Richard.
function rapidoQrPersona(){
  if(currentModo === 'invitado') return 'Richard';
  if(currentModo === 'electrico') return 'José';
  return 'Abner';
}
function rapidoQrRefrescar(){
  const q = document.getElementById('rrQrQuien');
  if(q) q.textContent = '(' + rapidoQrPersona() + ')';
}
function openRegistroRapido(){
  rapidoNum = 1;
  rapidoPrecio = '';
  const st = document.getElementById('rrStatus');
  if(st) st.textContent = 'Escribe el precio y presiona Siguiente';
  rapidoRender();
  const cbQr0 = document.getElementById('rrQr');
  if(cbQr0) cbQr0.checked = false;
  rapidoQrRefrescar();
  // Manuales / Eléctricas: solo lo usa el modo invitado (igual que "Nueva venta");
  // siempre arranca marcado en Manuales.
  const box = document.getElementById('rrModoBox');
  if(box){
    box.style.display = currentModo === 'invitado' ? '' : 'none';
    rapidoResetModo();
  }
  openModal('modalRegistroRapido');
}
function rapidoKey(k){
  if(k === 'del'){
    rapidoPrecio = rapidoPrecio.slice(0, -1);
  }else{
    if(rapidoPrecio.length >= 7) return;
    rapidoPrecio = (rapidoPrecio === '0') ? k : rapidoPrecio + k;
  }
  rapidoRender();
}
function rapidoSiguiente(){
  const precio = parseFloat(rapidoPrecio);
  const st = document.getElementById('rrStatus');
  if(!precio || precio <= 0){
    if(st) st.textContent = '⚠️ Escribe un precio mayor a 0';
    return;
  }
  const nombre = 'producto';
  const rSel = document.querySelector('input[name="rrModo"]:checked');
  const modoDestino = (currentModo === 'invitado' && rSel) ? rSel.value : 'manual';
  const cbQr = document.getElementById('rrQr');
  const esQr = !!(cbQr && cbQr.checked);
  const qrPersona = esQr ? rapidoQrPersona() : '';
  const venta = saveVenta({
    codigo: 'OTRO', nombre, cantidad: 1, total: precio,
    metodoPago: esQr ? 'qr' : 'efectivo', modoDestino,
    qrPersona, efectivoMonto: 0, qrMonto: 0
  });
  try{ notifySale(venta); }catch(e){}
  try{ playCashRegisterSound(); }catch(e){}
  renderVentas();
  if(typeof renderFinanzas === 'function') renderFinanzas();
  if(st) st.textContent = '✔ Guardado: ' + nombre + ' — Bs ' + precio + (esQr ? ' · QR de ' + qrPersona : '');
  if(cbQr) cbQr.checked = false; // cada venta vuelve a efectivo por defecto
  rapidoPrecio = '';
  rapidoRender();
  rapidoResetModo();
}


/* =========================================================================
   REGISTRO POR VOZ (lote de ventas)
   Anota muchas ventas "solo precio" por dictado en vivo o texto:
     50 · 100 qr · 20 jose · 40 qr jose · borra
   Se abre una ventana de revisión igual a la de la factura
   Truper (Modificar / Guardar / Quitar) y NADA se registra hasta presionar
   "Registrar ventas".
   ========================================================================= */
// VL-PURE-START
const VL_NUM = {
  cero:0, un:1, uno:1, una:1, dos:2, tres:3, cuatro:4, cinco:5, seis:6, siete:7, ocho:8, nueve:9,
  diez:10, once:11, doce:12, trece:13, catorce:14, quince:15, dieciseis:16, diecisiete:17, dieciocho:18, diecinueve:19,
  veinte:20, veintiun:21, veintiuno:21, veintiuna:21, veintidos:22, veintitres:23, veinticuatro:24, veinticinco:25,
  veintiseis:26, veintisiete:27, veintiocho:28, veintinueve:29,
  treinta:30, cuarenta:40, cincuenta:50, sesenta:60, setenta:70, ochenta:80, noventa:90,
  cien:100, ciento:100, doscientos:200, doscientas:200, trescientos:300, trescientas:300,
  cuatrocientos:400, cuatrocientas:400, quinientos:500, quinientas:500, seiscientos:600, seiscientas:600,
  setecientos:700, setecientas:700, ochocientos:800, ochocientas:800, novecientos:900, novecientas:900, mil:1000
};

function vlSinAcentos(s){
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// Convierte "mil cuatrocientos cincuenta" -> "1450" dentro de una lista de palabras.
// Si el reconocedor ya escribió dígitos (lo normal en Chrome), no hace nada.
function vlPalabrasANumeros(toks){
  const out = [];
  let run = null;
  const nuevo = () => ({ total:0, cur:0, mil:false, pendY:false, g:{ h:false, t:false, u:false } });
  const cerrar = () => { if(run){ out.push(String(run.total + run.cur)); run = null; } };
  const clase = v => v === 1000 ? 'mil' : v >= 100 ? 'hund' : (v >= 20 && v % 10 === 0) ? 'tens' : v >= 10 ? 'teen' : 'unit';
  const puede = (cls) => {
    if(!run) return true;
    const g = run.g;
    if(cls === 'mil') return !run.mil && run.cur > 0;
    if(cls === 'hund') return !g.h && !g.t && !g.u;
    if(cls === 'tens' || cls === 'teen') return !g.t && !g.u;
    return !g.u && (!g.t || (g.t === 'tens' && run.pendY)); // unit
  };
  for(let i = 0; i < toks.length; i++){
    const w = toks[i];
    const v = VL_NUM[w];
    if(v === undefined){
      const sig = VL_NUM[toks[i + 1]];
      if(w === 'y' && run && run.g.t === 'tens' && sig !== undefined && sig >= 1 && sig <= 9){ run.pendY = true; continue; }
      cerrar(); out.push(w); continue;
    }
    const cls = clase(v);
    if(!puede(cls)) cerrar();
    if(!run) run = nuevo();
    if(cls === 'mil'){ run.total += (run.cur || 1) * 1000; run.cur = 0; run.mil = true; run.g = { h:false, t:false, u:false }; run.pendY = false; }
    else if(cls === 'hund'){ run.cur += v; run.g.h = true; }
    else if(cls === 'tens' || cls === 'teen'){ run.cur += v; run.g.t = cls; }
    else { run.cur += v; run.g.u = true; run.pendY = false; }
  }
  cerrar();
  return out;
}

const VL_RUIDO = new Set(['y','con','por','en','de','la','el','bs','bolivianos','boliviano','pago','pagos','precio','siguiente','otro','otra','ok','okey','okay','listo','ya','dale','next','mas','coma','a','al','es','son','venta','ventas','producto']);

// Texto dictado/escrito -> ventas. Cada número empieza una venta nueva; las
// palabras que le siguen (qr, jose...) se aplican a ESE número.
//   "50"            -> manuales, efectivo
//   "100 qr"        -> manuales, QR
//   "20 jose"       -> eléctricas, efectivo
//   "40 qr jose"    -> eléctricas, QR
//   "borra"         -> quita la última · "borra todo" -> vacía la lista
function vlParse(texto){
  let t = vlSinAcentos(texto);
  t = t.replace(/\bq\s*\.?\s*r\b\.?/g, ' qr ')
       .replace(/\b(que\s+erre|cu\s*erre|cuerre|curre|kerre|keerre)\b/g, ' qr ')
       .replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, '$1 $2')
       .replace(/\b\d{1,3}(?:[.,]\d{3})+\b/g, m => m.replace(/[.,]/g, ''))
       .replace(/[^a-z0-9.,\s]/g, ' ');
  let toks = t.split(/\s+/).map(w => w.replace(/^[.,]+|[.,]+$/g, '')).filter(Boolean);
  toks = vlPalabrasANumeros(toks);
  const items = [];
  const ignorados = [];
  let cur = null;
  for(let i = 0; i < toks.length; i++){
    const w = toks[i];
    if(/^\d+(?:[.,]\d+)?$/.test(w)){
      const n = parseFloat(w.replace(',', '.'));
      if(n > 0 && n < 10000000){ cur = { precio: n, qr: false, electrica: false }; items.push(cur); }
      else { cur = null; ignorados.push(w); }
    }else if(w === 'qr'){
      if(cur) cur.qr = true; else ignorados.push(w);
    }else if(/^(jose|joce|jose?s|hose|hoce|elec|electrica|electricas|electrico|electricos|electric)$/.test(w)){
      if(cur) cur.electrica = true; else ignorados.push(w);
    }else if(/^(manual|manuales)$/.test(w)){
      if(cur) cur.electrica = false;
    }else if(/^(efectivo|cash)$/.test(w)){
      if(cur) cur.qr = false;
    }else if(/^(borra|borrar|borre|borro|borrado|elimina|eliminar|quita|quitar|deshacer|anula|anular|atras)$/.test(w)){
      if(/^(todo|todos|todas)$/.test(toks[i + 1] || '')){ items.length = 0; i++; }
      else items.pop();
      cur = null;
    }else if(!VL_RUIDO.has(w)){
      ignorados.push(w);
    }
  }
  return { items, ignorados };
}

function vlItemsATexto(items){
  return items.map(it => String(it.precio) + (it.qr ? ' qr' : '') + (it.electrica ? ' jose' : '')).join(', ');
}
// VL-PURE-END


let vlItems = [];            // [{id, precio, qr, electrica, dudoso, activo, editando, nuevo}]
let vlSeq = 0;
// Modo único del dictado: CONFIRMACIÓN (cartel grande + pitido + vibración por cada monto).
function vlHintModo(){
  return '<br><small>💡 Cada monto entendido se confirma con un cartel y un pitido (los de 1000 o más se marcan como sospechosos). Si se junta un monto, di “borra” y repítelo.</small>';
}
function vlPintarHint(){
  const inv = currentModo === 'invitado';
  vlEl('vlHint').innerHTML = (inv
    ? 'Di o escribe cada precio: <b>50</b> · <b>100 qr</b> · <b>20 jose</b> · <b>40 qr jose</b> · <b>borra</b><br><small>Solo el número = Manuales en efectivo · <b>qr</b> = pago QR · <b>jose</b> = Eléctricas</small>'
    : 'Di o escribe cada precio: <b>50</b> · <b>100 qr</b> · <b>borra</b><br><small>Solo el número = efectivo · <b>qr</b> = pago QR · todo se registra en ' + (currentModo === 'electrico' ? 'Eléctricas' : 'Manuales') + '</small>') + vlHintModo();
}
function vlAplicarModoUso(){ vlPintarHint(); }
let vlRec = null;            // SpeechRecognition activo
let vlQuiereEscuchar = false;
let vlLang = 'es-BO';
let vlRegistrando = false;

function vlEl(id){ return document.getElementById(id); }

function vlAbrir(modo){
  vlDetenerVoz();
  vlItems = [];
  vlRegistrando = false;
  vlEl('vlTexto').value = '';
  vlEl('vlInterim').textContent = '';
  vlEl('vlTotalAnotado').value = '';
  vlEl('vlFecha').value = ventaFilterDateKey() || dateKeyOffset(0);
  const inv = currentModo === 'invitado';
  vlAplicarModoUso(); // muestra el modo elegido (hint, botón Siguiente, confirmación)
  vlEl('vlStep1').style.display = '';
  vlEl('vlStep2').style.display = 'none';
  vlActualizarEntendi();
  vlRefrescarBtnMic();
  openModal('modalVentasLote');
  if(modo === 'voz') vlIniciarVoz();
  else setTimeout(()=>{ try{ vlEl('vlTexto').focus(); }catch(e){} }, 60);
}

// ---------- Texto en vivo ("Entendí: ...") ----------
function vlActualizarEntendi(){
  const r = vlParse(vlEl('vlTexto').value);
  const box = vlEl('vlEntendi');
  if(!r.items.length && !r.ignorados.length){
    box.innerHTML = '<span class="hint">Aquí verás lo que se entendió.</span>';
    return;
  }
  const inv = currentModo === 'invitado';
  const total = r.items.reduce((s, it) => s + it.precio, 0);
  let html = r.items.map(it =>
    '<span class="vl-chip' + (it.qr ? ' vl-chip-qr' : '') + (it.electrica && inv ? ' vl-chip-luz' : '') + '">' +
      escapeHtml(String(it.precio)) + (it.qr ? ' 📱' : '') + (it.electrica && inv ? ' ⚡' : '') + '</span>').join('');
  html += '<div class="hint" style="width:100%; margin-top:4px;">' + r.items.length + ' venta(s) · Total ' + fmtMoney(total) +
    (r.ignorados.length ? ' · <span style="color:var(--warning,#d97706);">no entendí: ' + escapeHtml(r.ignorados.slice(0, 8).join(' ')) + '</span>' : '') + '</div>';
  box.innerHTML = html;
}

// ---------- Dictado en vivo (Web Speech API) ----------
function vlRefrescarBtnMic(){
  const b = vlEl('vlMic');
  if(!b) return;
  const on = !!vlQuiereEscuchar;
  b.classList.toggle('vl-mic-on', on);
  b.textContent = on ? '⏹️ Detener dictado' : '🎙️ Dictar';
}
function vlAgregarTexto(txt){
  const ta = vlEl('vlTexto');
  const t = String(txt || '').trim();
  if(!t) return;
  const antes = vlParse(ta.value).items.length;
  ta.value = (ta.value.trim() ? ta.value.trim() + ' ' : '') + t;
  ta.scrollTop = ta.scrollHeight;
  vlActualizarEntendi();
  vlConfirmarDictado(antes); // aviso grande + sonido/vibración de lo que se acaba de entender
}

// Confirmación de cada monto dictado: cartel grande, pitido y vibración.
// Un monto de 1000 o más se marca como sospechoso (puede ser dos montos juntos).
let vlAudioCtx = null;
let vlFlashTimer = null;
function vlBip(alerta){
  try{
    const AC = window.AudioContext || window.webkitAudioContext;
    if(!AC) return;
    vlAudioCtx = vlAudioCtx || new AC();
    if(vlAudioCtx.state === 'suspended') vlAudioCtx.resume();
    const o = vlAudioCtx.createOscillator(), g = vlAudioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = alerta ? 300 : 880;
    g.gain.value = 0.07;
    o.connect(g); g.connect(vlAudioCtx.destination);
    o.start();
    o.stop(vlAudioCtx.currentTime + (alerta ? 0.28 : 0.08));
  }catch(e){ /* sin sonido */ }
}
function vlConfirmarDictado(cantAntes){
  const box = vlEl('vlFlash');
  const items = vlParse(vlEl('vlTexto').value).items;
  let html = '', alerta = false;
  if(items.length < cantAntes){
    html = '↩️ Se quitó la última venta';
  }else{
    const nuevos = items.slice(cantAntes);
    if(!nuevos.length) return;
    alerta = nuevos.some(it => it.precio >= 1000);
    html = nuevos.map(it => '✅ <b>' + escapeHtml(String(it.precio)) + '</b> Bs' + (it.qr ? ' 📱 QR' : '') + (it.electrica && currentModo === 'invitado' ? ' ⚡' : '')).join(' &nbsp; ');
    if(alerta) html = '⚠️ ' + html.replace(/✅ /g, '') + ' — ¿se juntaron dos montos? Di “borra” y repítelos uno por uno.';
  }
  vlBip(alerta);
  try{ if(navigator.vibrate) navigator.vibrate(alerta ? [90, 60, 90] : 35); }catch(e){}
  if(box){
    box.className = 'vl-flash' + (alerta ? ' vl-flash-alerta' : '');
    box.innerHTML = html;
    box.style.display = '';
    if(vlFlashTimer) clearTimeout(vlFlashTimer);
    vlFlashTimer = setTimeout(()=>{ box.style.display = 'none'; }, alerta ? 6000 : 2500);
  }
}
function vlIniciarVoz(){
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if(!SR){
    toast('Este navegador no tiene dictado en vivo. Usa el micrófono del teclado en el cuadro de texto.', 'error');
    return;
  }
  vlQuiereEscuchar = true;
  vlRefrescarBtnMic();
  if(vlRec) return;
  const rec = new SR();
  rec.lang = vlLang;
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  rec.onresult = (ev)=>{
    let interim = '';
    for(let i = ev.resultIndex; i < ev.results.length; i++){
      const r = ev.results[i];
      if(r.isFinal) vlAgregarTexto(r[0].transcript);
      else interim += r[0].transcript;
    }
    vlEl('vlInterim').textContent = interim ? '… ' + interim : '';
  };
  rec.onerror = (e)=>{
    if(e.error === 'not-allowed' || e.error === 'service-not-allowed'){
      vlQuiereEscuchar = false;
      toast('Sin permiso de micrófono. Actívalo en el navegador y vuelve a intentar.', 'error');
    }else if(e.error === 'language-not-supported' && vlLang !== 'es-419'){
      vlLang = 'es-419';
    }else if(e.error === 'network'){
      vlQuiereEscuchar = false;
      toast('El dictado necesita internet.', 'error');
    }
  };
  rec.onend = ()=>{
    vlRec = null;
    vlEl('vlInterim').textContent = '';
    // Chrome corta el dictado tras unos segundos de silencio: se reanuda solo.
    if(vlQuiereEscuchar && vlEl('modalVentasLote').classList.contains('open')){
      setTimeout(()=>{ if(vlQuiereEscuchar && !vlRec) vlIniciarVoz(); }, 250);
    }else{
      vlQuiereEscuchar = false;
    }
    vlRefrescarBtnMic();
  };
  vlRec = rec;
  try{ rec.start(); }catch(e){ vlRec = null; vlQuiereEscuchar = false; vlRefrescarBtnMic(); }
}
function vlDetenerVoz(){
  vlQuiereEscuchar = false;
  if(vlRec){ try{ vlRec.stop(); }catch(e){} }
  const i = vlEl('vlInterim'); if(i) i.textContent = '';
  vlRefrescarBtnMic();
}

// ---------- Paso 2: ventana de revisión (igual a la de la factura Truper) ----------
function vlIrARevisar(){
  const r = vlParse(vlEl('vlTexto').value);
  if(!r.items.length){ toast('No hay precios para revisar. Di o escribe al menos uno.', 'error'); return; }
  const inv = currentModo === 'invitado';
  vlItems = r.items.map(it => ({
    id: 'vl' + (++vlSeq), precio: it.precio, qr: it.qr, electrica: inv ? it.electrica : false,
    dudoso: false, activo: true, editando: false, nuevo: false
  }));
  vlMostrarPaso2();
}
function vlMostrarPaso2(){
  vlDetenerVoz();
  vlEl('vlStep1').style.display = 'none';
  vlEl('vlStep2').style.display = '';
  vlRender();
}
function vlVolver(){
  vlEl('vlStep2').style.display = 'none';
  vlEl('vlStep1').style.display = '';
  vlActualizarEntendi();
}
function vlRenderResumen(){
  const act = vlItems.filter(it => it.activo);
  const suma = a => a.reduce((s, it) => s + (Number(it.precio) || 0), 0);
  const total = suma(act), qr = suma(act.filter(it => it.qr)), ef = total - qr;
  let txt = act.length + ' venta(s) · Total ' + fmtMoney(total) + ' · 💵 ' + fmtMoney(ef) + ' · 📱 QR ' + fmtMoney(qr);
  vlEl('vlResumen').textContent = txt;
  const anot = parseFloat(vlEl('vlTotalAnotado').value);
  const cmp = vlEl('vlComparacion');
  if(anot > 0){
    const d1 = Math.round((total - anot) * 100) / 100, d2 = Math.round((qr - anot) * 100) / 100;
    const f = d => d === 0 ? '✔ coincide' : ('dif. ' + (d > 0 ? '+' : '') + d);
    const ok = d1 === 0 || d2 === 0;
    cmp.innerHTML = 'Comparado con tu total anotado (' + fmtMoney(anot) + '): total general ' + f(d1) + ' · solo QR ' + f(d2);
    cmp.className = 'hint vl-cmp ' + (ok ? 'vl-cmp-ok' : 'vl-cmp-mal');
    cmp.style.display = '';
  }else{
    cmp.style.display = 'none';
  }
  const inv = currentModo === 'invitado';
  const luzIgnorada = !inv && vlParse(vlEl('vlTexto').value).items.some(it => it.electrica);
  vlEl('vlAvisoModo').style.display = luzIgnorada ? '' : 'none';
}
function vlRender(){
  const inv = currentModo === 'invitado';
  const thr = document.querySelector('#vlTable thead tr');
  thr.innerHTML = '<th class="vl-grip-th"></th><th>#</th><th>Precio</th><th>Pago</th>' + (inv ? '<th>Tipo</th>' : '') + '<th>Acción</th>';
  const NC = inv ? 6 : 5;
  const tbody = document.querySelector('#vlTable tbody');
  vlRenderResumen();
  const act = vlItems.filter(it => it.activo);
  if(!act.length){
    tbody.innerHTML = '<tr class="empty-row"><td colspan="' + NC + '">No quedan ventas en la lista.</td></tr>';
    return;
  }
  const wrap = document.querySelector('#vlTable').parentElement; if(wrap) wrap.scrollLeft = 0;
  tbody.innerHTML = act.map((it, i) => {
    const cls = it.dudoso ? 'vl-dudoso' : '';
    if(it.editando){
      return `
    <tr class="${cls}" data-vl-id="${it.id}">
      <td colspan="${NC}">
        <div class="vl-edit">
          <strong>${i + 1}.</strong>
          <input type="number" class="input" data-edit="precio" min="0" step="0.01" inputmode="decimal" placeholder="Precio" value="${it.precio ? it.precio : ''}" style="width:96px;">
          <select class="input" data-edit="pago"><option value="efectivo"${it.qr ? '' : ' selected'}>💵 Efectivo</option><option value="qr"${it.qr ? ' selected' : ''}>📱 QR</option></select>
          ${inv ? `<select class="input" data-edit="tipo"><option value="manual"${it.electrica ? '' : ' selected'}>🛠️ Manual</option><option value="electrico"${it.electrica ? ' selected' : ''}>⚡ Eléctrica</option></select>` : ''}
          <button type="button" class="btn btn-success btn-sm" data-vl-save="${it.id}">💾 Guardar</button>
          <button type="button" class="btn btn-secondary btn-sm" data-vl-cancel="${it.id}">✖</button>
        </div>
      </td>
    </tr>`;
    }
    return `
    <tr class="${cls}" data-vl-id="${it.id}">
      <td class="vl-grip" data-vl-grip="${it.id}" title="Mantén y arrastra para mover">☰</td>
      <td>${i + 1}</td>
      <td style="font-weight:700; font-size:15px;">${fmtMoney(it.precio)}${it.dudoso ? '<small style="display:block; font-weight:600; color:#d97706;">⚠️ revisar este número</small>' : ''}</td>
      <td>${it.qr ? '<span class="vl-badge vl-badge-qr">📱 QR</span>' : '<span class="vl-badge">💵 Efectivo</span>'}</td>
      ${inv ? `<td>${it.electrica ? '<span class="vl-badge vl-badge-luz">⚡ Eléctrica</span>' : '<span class="vl-badge">🛠️ Manual</span>'}</td>` : ''}
      <td style="white-space:nowrap;">
        <button type="button" class="btn btn-secondary btn-sm" data-vl-edit="${it.id}" title="Modificar">✏️<span class="vl-bt"> Modificar</span></button>
        <span class="ocr-del-btn" data-vl-del="${it.id}" title="Quitar de la lista">🗑️</span>
      </td>
    </tr>`;
  }).join('');
}
function vlBindTabla(){
  const tbody = document.querySelector('#vlTable tbody');
  if(!tbody || tbody.dataset.bound === '1') return;
  tbody.dataset.bound = '1';
  const find = id => vlItems.find(it => it.id === id);
  const guardar = (btn)=>{
    const it = find(btn.dataset.vlSave);
    const row = btn.closest('tr');
    if(!it || !row) return;
    const val = f => (row.querySelector('[data-edit="' + f + '"]') || {}).value || '';
    const precio = parseFloat(val('precio'));
    if(!(precio > 0)){ toast('Escribe un precio mayor a 0', 'error'); return; }
    it.precio = precio;
    it.qr = val('pago') === 'qr';
    if(currentModo === 'invitado') it.electrica = val('tipo') === 'electrico';
    it.dudoso = false; it.editando = false; it.nuevo = false;
    vlRender();
  };
  tbody.addEventListener('click', (e)=>{
    const bEdit = e.target.closest('[data-vl-edit]');
    const bSave = e.target.closest('[data-vl-save]');
    const bCancel = e.target.closest('[data-vl-cancel]');
    const bDel = e.target.closest('[data-vl-del]');
    if(bEdit){ const it = find(bEdit.dataset.vlEdit); if(it){ it.editando = true; vlRender(); } }
    else if(bCancel){
      const it = find(bCancel.dataset.vlCancel);
      if(it){ if(it.nuevo) it.activo = false; else it.editando = false; vlRender(); }
    }
    else if(bSave) guardar(bSave);
    else if(bDel){ const it = find(bDel.dataset.vlDel); if(it){ it.activo = false; vlRender(); } }
  });
  tbody.addEventListener('keydown', (e)=>{
    if(e.key !== 'Enter') return;
    const row = e.target.closest('tr');
    const b = row && row.querySelector('[data-vl-save]');
    if(b){ e.preventDefault(); guardar(b); }
  });
}
// ---------- Reordenar arrastrando (mantén apretado ☰ y mueve) ----------
function vlBindArrastre(){
  const tbody = document.querySelector('#vlTable tbody');
  if(!tbody || tbody.dataset.dragBound === '1') return;
  tbody.dataset.dragBound = '1';
  const wrap = tbody.closest('.table-wrap');
  let d = null; // estado del arrastre
  const filas = () => Array.from(tbody.querySelectorAll('tr[data-vl-id]'));
  const limpiar = () => filas().forEach(r => r.classList.remove('vl-drop-antes', 'vl-drop-final'));
  const destino = (y) => {
    const otras = filas().filter(r => r !== d.row);
    for(const r of otras){
      const b = r.getBoundingClientRect();
      if(y < b.top + b.height / 2) return { ref: r, final: false };
    }
    return { ref: otras[otras.length - 1] || null, final: true };
  };
  const mover = () => {
    d.row.style.transform = 'translateY(' + ((d.y - d.y0) + (wrap ? wrap.scrollTop - d.sc0 : 0)) + 'px)';
    limpiar();
    d.dest = destino(d.y);
    if(d.dest.ref) d.dest.ref.classList.add(d.dest.final ? 'vl-drop-final' : 'vl-drop-antes');
  };
  const parar = () => {
    if(d && d.timer) clearInterval(d.timer);
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', onCancel);
  };
  const onMove = (e) => {
    if(!d || e.pointerId !== d.id) return;
    e.preventDefault();
    d.y = e.clientY;
    mover();
  };
  const onUp = (e) => {
    if(!d || e.pointerId !== d.id) return;
    const dest = d.dest, row = d.row, idMov = row.dataset.vlId;
    parar(); d = null; limpiar();
    row.style.transform = '';
    if(!dest || !dest.ref){ vlRender(); return; }
    const mov = vlItems.find(it => it.id === idMov);
    const ref = vlItems.find(it => it.id === dest.ref.dataset.vlId);
    if(!mov || !ref){ vlRender(); return; }
    const resto = vlItems.filter(it => it !== mov);
    let pos = resto.indexOf(ref);
    if(dest.final) pos++;
    resto.splice(pos, 0, mov);
    vlItems = resto;
    vlRender();
    try{ if(navigator.vibrate) navigator.vibrate(20); }catch(_){}
  };
  const onCancel = () => {
    if(!d) return;
    const row = d.row;
    parar(); d = null; limpiar();
    row.style.transform = '';
    row.classList.remove('vl-arrastrando');
  };
  tbody.addEventListener('pointerdown', (e) => {
    const g = e.target.closest('[data-vl-grip]');
    if(!g || d) return;
    if(e.pointerType === 'mouse' && e.button !== 0) return;
    const row = g.closest('tr');
    if(!row) return;
    e.preventDefault();
    row.classList.add('vl-arrastrando');
    d = { id: e.pointerId, row, y0: e.clientY, y: e.clientY, sc0: wrap ? wrap.scrollTop : 0, dest: null, timer: null };
    // Desplazamiento automático al acercarse al borde de la lista
    d.timer = setInterval(() => {
      if(!d || !wrap) return;
      const b = wrap.getBoundingClientRect();
      let v = 0;
      if(d.y < b.top + 40) v = -10; else if(d.y > b.bottom - 40) v = 10;
      if(v){ wrap.scrollTop += v; mover(); }
    }, 30);
    document.addEventListener('pointermove', onMove, { passive: false });
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    mover();
  });
}
function vlAgregarFila(){
  vlItems.push({ id: 'vl' + (++vlSeq), precio: 0, qr: false, electrica: false, dudoso: false, activo: true, editando: true, nuevo: true });
  vlRender();
  setTimeout(()=>{ const all = document.querySelectorAll('#vlTable [data-edit="precio"]'); if(all.length) all[all.length - 1].focus(); }, 30);
}

// ---------- Registrar (recién aquí se guardan las ventas) ----------
async function vlRegistrar(){
  if(vlRegistrando) return;
  if(vlItems.some(it => it.activo && it.editando)){
    toast('Guarda o cancela la fila que estás editando', 'error');
    return;
  }
  const lista = vlItems.filter(it => it.activo && it.precio > 0);
  if(!lista.length){ toast('No hay ventas para registrar', 'error'); return; }
  vlRegistrando = true;
  const btn = vlEl('btnVlRegistrar');
  const txtBtn = btn.textContent;
  btn.disabled = true;
  const inv = currentModo === 'invitado';
  const persona = rapidoQrPersona();
  const diaKey = /^\d{4}-\d{2}-\d{2}$/.test(vlEl('vlFecha').value) ? vlEl('vlFecha').value : (ventaFilterDateKey() || dateKeyOffset(0));
  const base = new Date(stampForDay(diaKey)).getTime();
  let total = 0, hechas = 0;
  try{
    for(let i = 0; i < lista.length; i++){
      const it = lista[i];
      btn.textContent = 'Registrando ' + (i + 1) + '/' + lista.length + '...';
      saveVenta({
        codigo: 'OTRO', nombre: 'producto', cantidad: 1, total: it.precio,
        metodoPago: it.qr ? 'qr' : 'efectivo',
        modoDestino: (inv && it.electrica) ? 'electrico' : 'manual',
        qrPersona: it.qr ? persona : '', efectivoMonto: 0, qrMonto: 0,
        fecha: new Date(base + i * 1000).toISOString()
      });
      total += it.precio; hechas++;
      if(i % 4 === 3) await new Promise(r => setTimeout(r, 0)); // deja respirar a la pantalla
    }
  }catch(e){
    toast('Se registraron ' + hechas + ' de ' + lista.length + '. Error: ' + (e && e.message ? e.message : e), 'error');
  }
  vlRegistrando = false;
  btn.disabled = false;
  btn.textContent = txtBtn;
  try{ playCashRegisterSound(); }catch(e){}
  renderVentas();
  if(typeof renderFinanzas === 'function') renderFinanzas();
  closeModalById('modalVentasLote');
  toast('✔ ' + hechas + ' venta(s) registradas · ' + fmtMoney(total), 'success');
}

function vlInit(){
  const modal = vlEl('modalVentasLote');
  if(!modal) return;
  vlEl('btnVentasVoz').addEventListener('click', ()=> vlAbrir('voz'));
  vlEl('vlMic').addEventListener('click', ()=>{ if(vlQuiereEscuchar) vlDetenerVoz(); else vlIniciarVoz(); });
  vlEl('vlTexto').addEventListener('input', vlActualizarEntendi);
  vlEl('btnVlRevisar').addEventListener('click', vlIrARevisar);
  vlEl('btnVlCancelar').addEventListener('click', ()=> closeModalById('modalVentasLote'));
  vlEl('btnVlVolver').addEventListener('click', vlVolver);
  vlEl('btnVlAgregar').addEventListener('click', vlAgregarFila);
  vlEl('btnVlRegistrar').addEventListener('click', vlRegistrar);
  vlEl('vlTotalAnotado').addEventListener('input', vlRenderResumen);
  vlBindTabla();
  vlBindArrastre();
  // Si la ventana se cierra por cualquier vía (X, atrás, fondo), apaga el micrófono.
  new MutationObserver(()=>{ if(!modal.classList.contains('open')) vlDetenerVoz(); })
    .observe(modal, { attributes: true, attributeFilter: ['class'] });
}

// Pago mixto (QR + efectivo): si no hay nada escrito aún, deja por defecto
// todo en efectivo; la otra casilla se rellena sola con el total menos lo
// escrito (lo hace el listener de cada campo).
function syncSplitPago(){
  const box = document.getElementById('vSplitPago');
  if(!box) return;
  const total = parseFloat(document.getElementById('vPrecioTotal').value) || 0;
  const totalEl = document.getElementById('vSplitTotal');
  if(totalEl) totalEl.textContent = fmtMoney(total);
  const ef = document.getElementById('vEfectivoMonto');
  const qr = document.getElementById('vQrMonto');
  const efVal = parseFloat(ef.value);
  const qrVal = parseFloat(qr.value);
  if((isNaN(efVal) && isNaN(qrVal)) || (total > 0 && efVal === 0 && qrVal === 0)){
    ef.value = total.toFixed(2);
    qr.value = '0.00';
  }
}
function resetSplitPagoUI(){
  const box = document.getElementById('vSplitPago');
  if(!box) return;
  box.style.display = 'none';
  document.getElementById('vEfectivoMonto').value = '';
  document.getElementById('vQrMonto').value = '';
}

function handleVentaSubmit(e){
  e.preventDefault();
  const esOtro = document.getElementById('vEsOtro').value === '1';
  const cantidad = parseFloat(document.getElementById('vCantidad').value);
  const total = parseFloat(document.getElementById('vPrecioTotal').value);
  const metodoPago = document.getElementById('vMetodoPago').value;

  if(!cantidad || cantidad <= 0){
    toast('Ingresa una cantidad válida', 'error');
    return;
  }
  if(total === null || isNaN(total) || total < 0){
    toast('Ingresa un precio total válido', 'error');
    return;
  }
  if(!metodoPago){
    toast('Selecciona un método de pago', 'error');
    return;
  }

  let efectivoMonto = 0, qrMonto = 0;
  if(metodoPago === 'mixto'){
    efectivoMonto = parseFloat(document.getElementById('vEfectivoMonto').value) || 0;
    qrMonto = parseFloat(document.getElementById('vQrMonto').value) || 0;
    if(Math.abs((efectivoMonto + qrMonto) - total) > 0.01){
      toast('Efectivo + QR deben sumar el total', 'error');
      return;
    }
  }

  let codigo, nombre;
  if(esOtro){
    nombre = document.getElementById('vNombreOtroInput').value.trim();
    if(!nombre){
      toast('Escribe una descripción para el producto', 'error');
      return;
    }
    codigo = 'OTRO';
  }else{
    codigo = document.getElementById('vCodigo').value;
    nombre = document.getElementById('vNombre').value;
  }

  const modoDestino = document.getElementById('vModoDestino') ? document.getElementById('vModoDestino').value : 'manual';
  const qrPersona = document.getElementById('vQrPersona') ? document.getElementById('vQrPersona').value : '';

  // Si el modal está en modo "editar", actualiza la venta existente (ajusta
  // stock y efectivo) en vez de registrar una nueva.
  if(editingVentaId){
    const ok = updateVenta(editingVentaId, editingVentaModo, { codigo, nombre, cantidad, total, metodoPago, qrPersona, efectivoMonto, qrMonto, modoDestino });
    resetVentaEditUI();
    closeAllModals();
    if(!ok){ toast('No se encontró la venta', 'error'); return; }
    renderVentas();
    renderInventario();
    renderProductos();
    playClickSound();
    toast('Venta actualizada', 'success');
    return;
  }

  const ventaGuardada = saveVenta({ codigo, nombre, cantidad, total, metodoPago, modoDestino, qrPersona, efectivoMonto, qrMonto });
  notifySale(ventaGuardada);
  playCashRegisterSound();
  closeAllModals();
  renderVentas();
  renderInventario();
  renderProductos();
  toast('Venta registrada', 'success');
}

/* -------------------------------------------------------------------------
   4. VISTA: ESCÁNER / RESULTADO
   ------------------------------------------------------------------------- */

// Baja automáticamente la pantalla hasta la tarjeta con la información del
// producto detectado, para que se vea sin que el usuario tenga que hacer scroll.
function scrollToScanResult(elementId){
  const el = document.getElementById(elementId);
  if(el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderScanResult(codigo){
  saveSessionScanResult(codigo);
  renderScanResultInto('scanResult', codigo, 'lookup');
}

// Renderiza la misma tarjeta de resultado (usada en la pestaña "Escanear")
// dentro de cualquier contenedor. En las pestañas Inventario y Compras es
// idéntica, solo que el botón de acción dice "Registrar" y lleva al registro
// de cantidad en vez de abrir la venta.
function renderScanResultInto(elementId, codigo, context){
  const resultDiv = document.getElementById(elementId);
  if(!resultDiv) return;
  const p = getProductoByCodigo(codigo);

  if(!p){
    if(context === 'compra'){
      resultDiv.innerHTML = `
        <div class="scan-not-found">
          ⚠️ No se encontró ningún producto con el código <strong>${escapeHtml(codigo)}</strong>.<br>
          <span style="font-size:12px;">No hay problema: se creará un producto nuevo al registrar la compra.</span>
          <div style="margin-top:10px;">
            <button class="btn btn-primary btn-sm" id="btnCompraCreate_${elementId}">🛒 Registrar nuevo producto</button>
          </div>
        </div>`;
      const btnCreate = document.getElementById(`btnCompraCreate_${elementId}`);
      if(btnCreate) btnCreate.addEventListener('click', ()=>{
        closeCompraScan();
        openCompraDetalleForm(null, codigo);
      });
      return;
    }
    resultDiv.innerHTML = `
      <div class="scan-not-found">
        ⚠️ No se encontró ningún producto con el código <strong>${escapeHtml(codigo)}</strong>.
        ${(currentRole === 'guest' || !esMaestro()) ? '' : `
        <div style="margin-top:10px;">
          <button class="btn btn-primary btn-sm" id="btnCreateFromScan_${elementId}">+ Crear producto con este código</button>
        </div>`}
      </div>`;
    const btnCreate = document.getElementById(`btnCreateFromScan_${elementId}`);
    if(btnCreate) btnCreate.addEventListener('click', ()=>{
      if(context === 'inventario') closeInventarioScan();
      openProductModal(null, codigo);
    });
    return;
  }

  const secondBtnHtml = context === 'inventario'
    ? `<button class="btn btn-primary btn-sm" id="btnActionFromScan_${elementId}">📋 Registrar</button>`
    : context === 'compra'
      ? `<button class="btn btn-primary btn-sm" id="btnActionFromScan_${elementId}">🛒 Registrar ingreso</button>`
      : `<button class="btn btn-success btn-sm" id="btnActionFromScan_${elementId}">💰 Venderlo</button>`;

  // En el contexto de Inventario NO se muestra información de precios: solo
  // descripción, código, código de barras y stock actual.
  const stockRowHtml = `<div class="sr-row"><span>Stock actual</span><strong class="${(p.stock||0) < 0 ? 'stock-negative' : ''}">${p.stock || 0}</strong></div>`;
  const detailRowsHtml = context === 'inventario'
    ? `
      <div class="sr-row"><span>Código de barras</span><strong>${escapeHtml(p.codigoBarras || '-')}</strong></div>
      ${stockRowHtml}`
    : `
      <div class="sr-row"><span>Marca</span><strong>${escapeHtml(p.marca || '-')}</strong></div>
      <div class="sr-row"><span>Categoría</span><strong>${escapeHtml(p.categoria || '-')}</strong></div>
      ${stockRowHtml}
      ${currentRole === 'guest' ? '' : (esProductoElectrico(p) ? `
      <div class="sr-row"><span>Precio de compra</span><strong>${fmtMoney(p.precioCompra)}</strong></div>
      <div class="sr-row"><span>Precio de marca</span><strong>${fmtMoney(p.precioMarca)}</strong></div>` : `
      <div class="sr-row"><span>Precio distribuidor</span><strong>${fmtMoney(precioDistribuidorDe(p))}</strong></div>
      <div class="sr-row"><span>Descuento</span><strong>${descuentoDe(p)}%</strong></div>
      <div class="sr-row"><span>Precio de compra</span><strong>${fmtMoney(p.precioCompra)}</strong></div>`)}
      <div class="sr-row"><span>Precio de venta</span><strong>${fmtMoney(p.precioVenta)}</strong></div>`;

  const img = getImage(p.id);
  const imgHtml = img
    ? `<img src="${img}" class="sr-img" alt="" data-img-product="${p.id}" decoding="async">`
    : `<div class="sr-img sr-img-empty" data-img-product="${p.id}">🖼️</div>`;

  resultDiv.innerHTML = `
    <div class="scan-result-card">
      <div class="sr-head">
        <div class="sr-img-wrap">${imgHtml}${nuevoTag(p)}</div>
        <h4>📦 ${escapeHtml(p.nombre)}</h4>
      </div>
      <div class="sr-row"><span>Código</span><strong>${escapeHtml(p.codigo)}</strong></div>
      ${detailRowsHtml}
      <div style="margin-top:12px; display:flex; gap:8px; flex-wrap:wrap;">
        ${currentRole !== 'guest' && context !== 'compra' ? `<button class="btn btn-secondary btn-sm" id="btnEditFromScan_${elementId}">✏️ Editar producto</button>` : ''}
        ${secondBtnHtml}
      </div>
    </div>`;

  const btnEdit = document.getElementById(`btnEditFromScan_${elementId}`);
  if(btnEdit) btnEdit.addEventListener('click', ()=>{
    // Si venimos del registro de inventario, hay que cerrar el modal del
    // escáner antes de abrir el de edición: como ambos modales comparten
    // z-index, el del escáner (que está después en el DOM) taparía el de
    // editar producto y el clic parecería "no funcionar".
    if(context === 'inventario') closeInventarioScan();
    openProductModal(p);
  });
  document.getElementById(`btnActionFromScan_${elementId}`).addEventListener('click', ()=>{
    if(context === 'inventario'){
      closeInventarioScan();
      openInventarioCantidadBox(p, codigo);
    }else if(context === 'compra'){
      closeCompraScan();
      openCompraDetalleForm(p, codigo);
    }else{
      openVentaModal(p);
    }
  });
}

// scanContext: 'lookup' (pestaña Escanear normal), 'inventario' (registro de
// cantidad desde la pestaña Inventario) o 'compra' (registro de compra desde
// la pestaña Compras) — cambia qué pasa al detectar un código.
let scanContext = 'lookup';

/* -------------------------------------------------------------------------
   4b. SONIDOS DEL ESCÁNER (Web Audio API — sin archivos de audio)
   Un pitido corto y agudo cuando el OCR (numérico/alfanumérico) detecta un
   código, y el "beep-beep" clásico de lector de código de barras cuando lo
   detecta ZXing. Se sintetizan al instante, así que la app sigue funcionando
   sin internet.
   ------------------------------------------------------------------------- */
let audioCtx = null;
function ensureAudioCtx(){
  if(!audioCtx){
    try{ audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }catch(e){}
  }
  if(audioCtx && audioCtx.state === 'suspended'){ try{ audioCtx.resume(); }catch(e){} }
  return audioCtx;
}

// Programa un sonido SOLO cuando el contexto de audio ya está corriendo.
// Sin esto, si el contexto arranca en 'suspended' (política de autoplay de
// los navegadores) y las notas se programan antes de que reanude, se pierden
// y el sonido "no suena". Al esperar a que resume() termine, las notas se
// programan con el reloj ya avanzando y sí se escuchan.
function scheduleOnAudio(fn){
  const ctx = ensureAudioCtx();
  if(!ctx) return;
  const run = ()=>{ try{ fn(ctx); }catch(e){} };
  if(ctx.state === 'suspended'){
    try{
      const p = ctx.resume();
      if(p && p.then) p.then(run).catch(run);
      else setTimeout(run, 80);
    }catch(e){ setTimeout(run, 80); }
  }else{
    run();
  }
}

function playTone(freq, delay, dur, vol, type){
  const ctx = ensureAudioCtx();
  if(!ctx) return;
  const t0 = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type || 'sine';
  osc.frequency.setValueAtTime(freq, t0);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol || 0.2, t0 + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

// Pitido corto y agudo: código numérico/alfanumérico detectado por el OCR.
function playOcrBeep(){
  playTone(1760, 0, 0.09, 0.16, 'sine');
  playTone(2640, 0.02, 0.06, 0.08, 'sine');
}

// "Beep-beep" clásico de los lectores de código de barras de mano (el sonido
// más común de caja registradora): dos tonos rápidos, el segundo más grave.
function playBarcodeBeep(){
  playTone(2000, 0, 0.10, 0.18, 'square');
  playTone(1400, 0.13, 0.14, 0.18, 'square');
}

// Sonido de activar el modo pro: REVELACIÓN PREMIUM. Base cálida y profunda
// (La mayor add9) que se enciende suavemente, arpegio de campanitas de cristal
// ascendente, destello de brillo y un acorde dorado final largo y elegante.
// Refinado y lujoso, como desbloquear un nivel de oro.
function playProModeSound(){
  scheduleOnAudio(ctx => {
    const now = ctx.currentTime;
    const t0 = now + 0.02;

    // Base cálida profunda: acorde La mayor add9 (A2 E3 A3 C#4 B4) que respira
    const warm = (freq, t, dur, vol) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      o.connect(g);
      g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(vol, t + 0.3);
      g.gain.setValueAtTime(vol, t + dur * 0.7);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.start(t);
      o.stop(t + dur + 0.05);
    };
    warm(110.00, t0, 2.1, 0.07);      // A2
    warm(164.81, t0, 2.0, 0.06);      // E3
    warm(220.00, t0, 1.9, 0.05);      // A3
    warm(277.18, t0, 1.8, 0.04);      // C#4
    warm(246.94, t0, 1.7, 0.03);      // B4 (add9)

    // Campanita de cristal: parciales brillantes y ricas
    const bell = (freq, t, dur, vol) => {
      const partials = [1, 2.01, 2.92, 4.03, 5.4];
      const gains = [1, 0.42, 0.26, 0.14, 0.07];
      partials.forEach((mul, i) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = freq * mul;
        o.connect(g);
        g.connect(ctx.destination);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(vol * gains[i], t + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur * (0.5 + i * 0.18));
        o.start(t);
        o.stop(t + dur + 0.1);
      });
    };

    // Arpegio de cristal ascendente y elegante
    const notas = [659.26, 880.00, 1108.73, 1318.51, 1760.00];
    notas.forEach((f, i) => bell(f, t0 + 0.28 + i * 0.07, 1.3, 0.09));

    // Destello de brillo que sube suavemente
    const sh = ctx.createOscillator();
    const sg = ctx.createGain();
    sh.type = 'sine';
    sh.frequency.setValueAtTime(1100, t0 + 0.28);
    sh.frequency.exponentialRampToValueAtTime(3800, t0 + 0.85);
    sg.gain.setValueAtTime(0.0001, t0 + 0.28);
    sg.gain.linearRampToValueAtTime(0.04, t0 + 0.36);
    sg.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.95);
    sh.connect(sg);
    sg.connect(ctx.destination);
    sh.start(t0 + 0.28);
    sh.stop(t0 + 1.0);

    // Acorde dorado final: la tríada de cristal sonando junta y desvaneciéndose
    [659.26, 880.00, 1108.73].forEach(f => bell(f, t0 + 0.85, 1.6, 0.10));
    // Centelleo alto de plata al final
    bell(1760.00, t0 + 0.98, 1.2, 0.05);
    bell(2637.02, t0 + 1.05, 1.0, 0.03);
  });
}

// Aplica a cada pestaña exclusiva del modo pro su demora de aparición para
// que salgan UNA POR UNA (la animación y el barrido de brillo viven en CSS,
// usando la variable --reveal-delay). Además, hace que el menú BAJE (se
// desplace) para dejar visible cada pestaña cuando aparece, y si withSound es
// true, programa el campanilleo especial en su momento exacto.
function revealProOnlyItems(withSound){
  const items = document.querySelectorAll('.nav-pro-only');
  const delays = [0.15, 0.35, 0.55];
  items.forEach((el, i) => {
    const d = delays[i] || (0.15 + i * 0.2);
    el.style.setProperty('--reveal-delay', d + 's');
    if(withSound){
      setTimeout(()=> playProRevealSound(i), d * 1000 + 40);
    }
    setTimeout(()=> scrollProMenuToItem(el), (d + 0.35) * 1000);
  });
}

// Desplaza el menú lateral (suavemente) hasta dejar visible la pestaña dada.
function scrollProMenuToItem(el){
  const nav = document.querySelector('.sidebar-nav');
  if(!nav || !el) return;
  const containerTop = nav.getBoundingClientRect().top;
  const elTop = el.getBoundingClientRect().top;
  nav.scrollTo({ top: nav.scrollTop + (elTop - containerTop) - 16, behavior: 'smooth' });
}

// Sonido especial de cada pestaña al revelarse: un "pop" de cristal que sube
// de tono con cada pestaña (La → Do# → Mi → Sol → La'), como pequeñas joyas
// apareciendo una a una.
function playProRevealSound(i){
  scheduleOnAudio(ctx => {
    const t0 = ctx.currentTime + 0.01;
    const freqs = [880.00, 1108.73, 1318.51, 1567.98, 1760.00];
    const f = freqs[i] || 880.00;
    const bell = (freq, t, dur, vol) => {
      const partials = [1, 2.01, 2.92, 4.03];
      const gains = [1, 0.4, 0.22, 0.1];
      partials.forEach((mul, j) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = freq * mul;
        o.connect(g);
        g.connect(ctx.destination);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(vol * gains[j], t + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur * (0.5 + j * 0.18));
        o.start(t);
        o.stop(t + dur + 0.1);
      });
    };
    // La nota principal + su octava arriba (centelleo) que aparecen juntas
    bell(f, t0, 0.6, 0.14);
    bell(f * 2, t0 + 0.02, 0.45, 0.06);
    // Pequeño destello agudo que sube rápido (chispita)
    const sp = ctx.createOscillator();
    const sg = ctx.createGain();
    sp.type = 'sine';
    sp.frequency.setValueAtTime(f * 2, t0 + 0.02);
    sp.frequency.exponentialRampToValueAtTime(f * 4, t0 + 0.22);
    sg.gain.setValueAtTime(0.0001, t0 + 0.02);
    sg.gain.linearRampToValueAtTime(0.04, t0 + 0.06);
    sg.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.28);
    sp.connect(sg);
    sg.connect(ctx.destination);
    sp.start(t0 + 0.02);
    sp.stop(t0 + 0.3);
  });
}

function handleScannedCode(codigo, fromCamera){
  codigo = String(codigo).trim();
  if(!codigo) return;
  if(scanContext === 'inventario'){
    handleInventoryScan(codigo);
    if(fromCamera){
      scrollToScanResult('invScanResultBox');
    }
    return;
  }
  if(scanContext === 'compra'){
    // Al detectar el código se cierra el escáner y se abre directo el
    // formulario "Registrar ingreso" (no hay tarjeta de resultado que mostrar).
    handleCompraScan(codigo);
    return;
  }
  if(scanContext === 'venta'){
    // Al detectar el código se cierra el escáner y se abre directo el
    // formulario de registro de venta con ese producto.
    handleVentaScan(codigo);
    return;
  }
  if(scanContext === 'codigobarras'){
    // "Añadir código de barras": el primer código es el del producto y el
    // segundo (código de barras) se guarda en ese producto.
    handleCodigoBarrasScan(codigo, fromCamera);
    return;
  }
  renderScanResult(codigo);
  logScanHistory(codigo);
  if(fromCamera){
    scrollToScanResult('scanResult');
  }
}

const HISTORY_MAX = 300;

function logScanHistory(codigo){
  const p = getProductoByCodigo(codigo);
  db.historialEscaneos.unshift({
    codigo,
    encontrado: !!p,
    nombre: p ? p.nombre : '',
    fecha: todayISO()
  });
  if(db.historialEscaneos.length > HISTORY_MAX){
    db.historialEscaneos.length = HISTORY_MAX;
  }
  saveDB();
}

function logSearchHistory(query){
  query = String(query||'').trim();
  if(!query) return;
  // Evita registrar la misma búsqueda repetida justo seguida
  const last = db.historialBusquedas[0];
  if(last && normalize(last.query) === normalize(query)) return;
  db.historialBusquedas.unshift({ query, fecha: todayISO() });
  if(db.historialBusquedas.length > HISTORY_MAX){
    db.historialBusquedas.length = HISTORY_MAX;
  }
  saveDB();
}

// Registra cada registro de inventario (por escaneo o ajuste manual) con
// fecha y hora. Se guarda solo en LocalStorage de este dispositivo (ver
// saveDB/connectFirebase, que excluyen historialInventario de Firebase).
function logInventarioHistorial(producto, cantidad, tipo){
  db.historialInventario.unshift({
    codigo: producto.codigo,
    nombre: producto.nombre,
    cantidad,
    stockResultante: producto.stock || 0,
    tipo: tipo || 'registro',
    fecha: todayISO()
  });
  if(db.historialInventario.length > HISTORY_MAX){
    db.historialInventario.length = HISTORY_MAX;
  }
}

function fmtHistoryDate(iso){
  try{
    const d = new Date(iso);
    return d.toLocaleString('es-BO', { timeZone:'America/La_Paz', day:'2-digit', month:'2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit' });
  }catch(e){ return ''; }
}

// Solo la fecha (día/mes/año), sin hora.
function fmtDateShort(iso){
  try{
    const d = new Date(iso);
    return d.toLocaleDateString('es-BO', { timeZone:'America/La_Paz', day:'2-digit', month:'2-digit', year:'2-digit' });
  }catch(e){ return ''; }
}

function renderHistorial(){
  const scanBody = document.querySelector('#scanHistoryTable tbody');
  if(db.historialEscaneos.length === 0){
    scanBody.innerHTML = `<tr class="empty-row"><td colspan="5">Todavía no escaneaste ningún código.</td></tr>`;
  }else{
    scanBody.innerHTML = db.historialEscaneos.map(h => {
      const p = h.encontrado ? getProductoByCodigo(h.codigo) : null;
      const img = p ? getImage(p.id) : '';
      const thumb = img
        ? `<img src="${img}" class="venta-thumb" alt="" loading="lazy" decoding="async">`
        : `<div class="venta-thumb venta-thumb-empty">🖼️</div>`;
      return `
      <tr>
        <td class="venta-img-cell">${thumb}${nuevoTag(p)}</td>
        <td><strong>${escapeHtml(h.codigo)}</strong></td>
        <td>${h.encontrado ? escapeHtml(h.nombre) : '-'}</td>
        <td>${h.encontrado ? '<span class="badge badge-success-soft">Encontrado</span>' : '<span class="badge badge-danger-soft">No encontrado</span>'}</td>
        <td>${fmtHistoryDate(h.fecha)}</td>
      </tr>`;
    }).join('');
  }

  const invBody = document.querySelector('#inventarioHistoryTable tbody');
  if(invBody){
    if(db.historialInventario.length === 0){
      invBody.innerHTML = `<tr class="empty-row"><td colspan="7">Todavía no hay registros de inventario.</td></tr>`;
    }else{
      invBody.innerHTML = db.historialInventario.map(h => {
        const p = getProductoByCodigo(h.codigo);
        const img = p ? getImage(p.id) : '';
        const thumb = img
          ? `<img src="${img}" class="venta-thumb" alt="" loading="lazy" decoding="async">`
          : `<div class="venta-thumb venta-thumb-empty">🖼️</div>`;
        return `
        <tr>
          <td class="venta-img-cell">${thumb}${nuevoTag(p)}</td>
          <td><strong>${escapeHtml(h.codigo)}</strong></td>
          <td>${escapeHtml(h.nombre)}</td>
          <td>${h.cantidad > 0 ? '+' : ''}${h.cantidad}</td>
          <td>${h.stockResultante}</td>
          <td>${escapeHtml(h.tipo)}</td>
          <td>${fmtHistoryDate(h.fecha)}</td>
        </tr>`;
      }).join('');
    }
  }

  const searchList = document.getElementById('searchHistoryList');
  if(db.historialBusquedas.length === 0){
    searchList.innerHTML = `<p class="hint">Todavía no hiciste ninguna búsqueda en Productos.</p>`;
  }else{
    searchList.innerHTML = db.historialBusquedas.map(h => `
      <div class="history-search-row">
        <span>🔍 ${escapeHtml(h.query)}</span>
        <small>${fmtHistoryDate(h.fecha)}</small>
      </div>
    `).join('');
  }
}

const PAYMENT_LABELS = { efectivo: '💵 Efectivo', qr: '📱 QR', mixto: '💵📱 QR y Efectivo' };

// Personas que cobran por QR. Se eligen al registrar una venta con QR y se
// usan en el "Ajuste de cuentas" para separar lo cobrado por cada uno.
const QR_PERSONAS = ['Abner', 'José', 'Jona', 'Richard'];

// Muestra en el botón QR quién cobra, p. ej. "📱 QR de ABNER".
function updateQrTabLabel(qrTab){
  if(!qrTab) return;
  const sel = document.getElementById('vQrPersona');
  qrTab.textContent = '📱 QR de ' + (sel ? (sel.value || '') : '').toUpperCase();
}

// Abre el recuadro "QR de" para elegir quién cobra. Se abre CADA vez que se
// pulsa el botón QR (aunque ya diga "QR de ABNER") para poder cambiarlo.
function openQrPersonaPicker(){
  const container = document.getElementById('qrPersonaOptions');
  if(!container) return;
  const actual = document.getElementById('vQrPersona').value;
  container.innerHTML = QR_PERSONAS.map(p =>
    `<button type="button" class="btn btn-secondary qr-persona-option${p === actual ? ' active' : ''}" data-qr-persona="${escapeHtml(p)}" style="width:100%; margin-bottom:8px;">${escapeHtml(p)}</button>`
  ).join('');
  openModal('modalQrPersona');
}

// Filtro de la vista Ventas: por defecto solo muestra las ventas de HOY.
// 'hoy' | 'ayer' | 'anteayer' | 'todas' | 'YYYY-MM-DD'
let ventaDateFilter = 'hoy';

function localDateKey(d){
  return boliviaDateKey(d); // día de Bolivia (UTC-4), no el de la zona del dispositivo
}
function ventaFechaKey(iso){
  // Las fechas "YYYY-MM-DD" (p.ej. la fecha con la que se guardan los gastos)
  // se devuelven tal cual: "new Date('2026-08-15')" se interpreta como
  // medianoche UTC y, en zonas horarias detrás de UTC (Bolivia), correría el
  // día un lugar atrás. Los timestamps completos (ventas) se pasan a fecha local.
  if(/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return iso;
  try{ return localDateKey(new Date(iso)); }catch(e){ return ''; }
}
function dateKeyOffset(days){
  return boliviaDateKey(new Date(Date.now() - days * 86400000));
}
function ventasFiltradas(){
  return db.ventas.filter(v => {
    const k = ventaFechaKey(v.fecha);
    if(ventaDateFilter === 'todas') return true;
    if(ventaDateFilter === 'hoy') return k === dateKeyOffset(0);
    if(ventaDateFilter === 'ayer') return k === dateKeyOffset(1);
    if(ventaDateFilter === 'anteayer') return k === dateKeyOffset(2);
    if(/^\d{4}-\d{2}-\d{2}$/.test(ventaDateFilter)) return k === ventaDateFilter;
    if(/^\d{4}-\d{2}$/.test(ventaDateFilter)) return k.slice(0, 7) === ventaDateFilter;
    return true;
  });
}

// Meses (YYYY-MM) para el selector "Mes" de Ventas.
const MESES_ES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
function mesLabel(ym){
  const p = String(ym).split('-');
  const m = parseInt(p[1], 10);
  return (MESES_ES[m - 1] || ym) + ' ' + p[0];
}

// La fecha (YYYY-MM-DD) que se está viendo en la ventana de Ventas, o null si
// el filtro está en "Todas". Sirve para que gastos/préstamos y el ajuste de
// cuentas (CAMBIO incluido) se guarden y muestren POR DÍA, igual que las ventas.
function ventaFilterDateKey(){
  if(/^\d{4}-\d{2}-\d{2}$/.test(ventaDateFilter)) return ventaDateFilter;
  if(ventaDateFilter === 'hoy') return dateKeyOffset(0);
  if(ventaDateFilter === 'ayer') return dateKeyOffset(1);
  if(ventaDateFilter === 'anteayer') return dateKeyOffset(2);
  return null; // 'todas'
}
function ventasFilterLabel(){
  const map = { hoy: 'de hoy', ayer: 'de ayer', anteayer: 'de anteayer', todas: 'de todas las fechas' };
  if(/^\d{4}-\d{2}$/.test(ventaDateFilter)) return 'de ' + mesLabel(ventaDateFilter);
  return map[ventaDateFilter] || 'del ' + ventaDateFilter;
}

// Etiqueta de la columna "Pago": para QR y para el pago mixto muestra además quién cobró el QR.
function pagoLabel(v){
  if(v.metodoPago === 'mixto'){
    let txt = '💵📱 QR y Efectivo';
    if(v.qrPersona) txt += ` · ${escapeHtml(v.qrPersona)}`;
    return txt;
  }
  const base = PAYMENT_LABELS[v.metodoPago] || v.metodoPago || '';
  return v.metodoPago === 'qr' && v.qrPersona ? `${base} · ${escapeHtml(v.qrPersona)}` : base;
}

// Parte de una venta que entra por QR (0 si es de contado).
function qrMontoDeVenta(v){
  if(v.metodoPago === 'qr') return parseFloat(v.total) || 0;
  if(v.metodoPago === 'mixto') return parseFloat(v.qrMonto) || 0;
  return 0;
}
// Parte de una venta que entra por efectivo (0 si es solo QR).
function efectivoMontoDeVenta(v){
  if(v.metodoPago === 'efectivo') return parseFloat(v.total) || 0;
  if(v.metodoPago === 'mixto') return parseFloat(v.efectivoMonto) || 0;
  return 0;
}

// "CAMBIO": monto inicial (fondo de cambio) con el que arranca la cuenta del
// día. Se guarda POR DÍA (uno por fecha) y solo en este dispositivo, para que
// al cambiar el filtro (Hoy/Ayer/otra fecha) cada día tenga su propio monto.
// Si todavía no hay un monto para el día de hoy, usa el valor que estaba
// guardado antes (por modo).
function cambioStorageKey(fechaKey){
  const fecha = fechaKey || dateKeyOffset(0);
  return 'stockferre_cambio_v1_' + currentModo + '_' + fecha;
}
function getCambioBase(fechaKey){
  const fecha = fechaKey || dateKeyOffset(0);
  // Prioridad: db.ajustes (sincronizado con Firebase)
  if(db.ajustes && db.ajustes[fecha]){
    const v = db.ajustes[fecha].cambio;
    if(v != null) return parseFloat(v) || 0;
  }
  // Retrocompatibilidad: localStorage local
  const key = cambioStorageKey(fechaKey);
  try{
    const v = localStorage.getItem(key);
    if(v != null) return parseFloat(v) || 0;
  }catch(e){}
  if(!fechaKey || fechaKey === dateKeyOffset(0)){
    try{ return parseFloat(localStorage.getItem('stockferre_cambio_v1_' + currentModo)) || 0; }catch(e){}
  }
  return 0;
}
function setCambioBase(v, fechaKey){
  const val = Math.max(0, parseFloat(v) || 0);
  const fecha = fechaKey || dateKeyOffset(0);
  try{ localStorage.setItem(cambioStorageKey(fechaKey), String(val)); }catch(e){}
  if(db.ajustes){
    if(!db.ajustes[fecha]) db.ajustes[fecha] = {};
    db.ajustes[fecha].cambio = val;
    saveDB();
    syncAjusteDay(fecha, currentModo); // el ajuste viaja a los dispositivos del mismo dominio
  }
}

// CAMBIO por modo del INVITADO: cada modo (Manuales / Eléctricas) puede tener su
// propio fondo de cambio, que se muestra con su dot de color y se usa en el
// ajuste de cuentas y en el PDF de ese modo.
function cambioModoField(modo){
  return modo === 'manual' ? 'cambioManual' : 'cambioElectrico';
}
function getCambioForModo(fechaKey, modo){
  const fecha = fechaKey || dateKeyOffset(0);
  if(currentModo === 'invitado'){
    const v = db.ajustes && db.ajustes[fecha] ? db.ajustes[fecha][cambioModoField(modo)] : null;
    if(v != null) return parseFloat(v) || 0;
    return 0;
  }
  return getCambioBase(fechaKey);
}
function setCambioForModo(v, fechaKey, modo){
  const val = Math.max(0, parseFloat(v) || 0);
  const fecha = fechaKey || dateKeyOffset(0);
  if(currentModo === 'invitado'){
    try{ localStorage.setItem('stockferre_cambio_' + cambioModoField(modo) + '_v1_' + fecha, String(val)); }catch(e){}
    if(db.ajustes){
      if(!db.ajustes[fecha]) db.ajustes[fecha] = {};
      db.ajustes[fecha][cambioModoField(modo)] = val;
      saveDB();
      syncAjusteDay(fecha, currentModo); // el ajuste viaja a los dispositivos del mismo dominio
    }
    return;
  }
  setCambioBase(v, fechaKey);
}

// "DINERO REAL": monto escrito manualmente para comparar con el efectivo ajustado.
// Se guarda POR DÍA (igual que CAMBIO) para que al cambiar de día no se pierda.
function dineroRealStorageKey(fechaKey){
  const fecha = fechaKey || dateKeyOffset(0);
  return 'stockferre_dinero_real_v1_' + currentModo + '_' + fecha;
}
function getDineroReal(fechaKey){
  const fecha = fechaKey || dateKeyOffset(0);
  // Prioridad: db.ajustes (sincronizado con Firebase)
  if(db.ajustes && db.ajustes[fecha]){
    const v = db.ajustes[fecha].dineroReal;
    if(v != null) return parseFloat(v);
  }
  const key = dineroRealStorageKey(fechaKey);
  try{
    const v = localStorage.getItem(key);
    if(v != null) return parseFloat(v);
  }catch(e){}
  return NaN;
}
function setDineroReal(v, fechaKey){
  const val = parseFloat(v);
  if(isNaN(val)) return;
  const fecha = fechaKey || dateKeyOffset(0);
  try{ localStorage.setItem(dineroRealStorageKey(fechaKey), String(val)); }catch(e){}
  if(db.ajustes){
    if(!db.ajustes[fecha]) db.ajustes[fecha] = {};
    db.ajustes[fecha].dineroReal = val;
    saveDB();
    syncAjusteDay(fecha, currentModo); // el ajuste viaja a los dispositivos del mismo dominio
  }
}
function clearDineroReal(fechaKey){
  const fecha = fechaKey || dateKeyOffset(0);
  try{ localStorage.removeItem(dineroRealStorageKey(fecha)); }catch(e){}
  if(db.ajustes && db.ajustes[fecha]){
    delete db.ajustes[fecha].dineroReal;
    saveDB();
    syncAjusteDay(fecha, currentModo); // el ajuste viaja a los dispositivos del mismo dominio
  }
}
// "Ajuste de cuentas": resume el dinero de las ventas que se están mostrando
// (por defecto las de hoy) en Total Bs, Efectivo y QR, con el desglose de QR
// por cada persona que cobra. En los pagos mixtos, cada parte va a su columna.
// La suma total empieza desde el monto de "CAMBIO" del DÍA (ya no desde cero).
function renderAjusteCuentas(list){
  const panel = document.getElementById('ajusteCuentas');
  if(!panel) return;
  list = list || [];
  const dia = ventaFilterDateKey() || dateKeyOffset(0);
  const total = list.reduce((s,v)=> s + (parseFloat(v.total) || 0), 0);
  const efectivo = list.reduce((s,v)=> s + efectivoMontoDeVenta(v), 0);
  const qr = list.reduce((s,v)=> s + qrMontoDeVenta(v), 0);
  // Los gastos/préstamos marcados como "ajustar" del día que se ve restan del total vendido.
  const gastosDelDia = gastosPrestamosDelDia().filter(g=>g.ajustar);
  const gastosAjustados = gastosDelDia.reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const gastosEfectivo = gastosDelDia.filter(g=> (g.tipoPago||'efectivo') === 'efectivo').reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const gastosQr = gastosDelDia.filter(g=> g.tipoPago === 'qr').reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const esInvitado = currentModo === 'invitado';
  const ajusteAdminEl = document.querySelector('.ajuste-cambio-admin');
  const guestEl = document.getElementById('ajusteCambioGuest');
  if(ajusteAdminEl) ajusteAdminEl.style.display = esInvitado ? 'none' : '';
  if(guestEl) guestEl.style.display = esInvitado ? 'flex' : 'none';
  let cambioBase = getCambioBase(dia);
  if(esInvitado){
    const cm = getCambioForModo(dia, 'manual');
    const ce = getCambioForModo(dia, 'electrico');
    cambioBase = cm + ce;
    const cambioManEl = document.getElementById('ajusteCambioMan');
    const cambioElEl = document.getElementById('ajusteCambioEl');
    if(cambioManEl && document.activeElement !== cambioManEl) cambioManEl.value = cm;
    if(cambioElEl && document.activeElement !== cambioElEl) cambioElEl.value = ce;
  }
  const totalFinal = cambioBase + total - gastosAjustados;
  const efectivoFinal = cambioBase + efectivo - gastosEfectivo;
  const qrFinal = qr - gastosQr;
  document.getElementById('ajusteTotal').textContent = fmtMoney(totalFinal);
  document.getElementById('ajusteEfectivo').textContent = fmtMoney(efectivoFinal);
  document.getElementById('ajusteQr').textContent = fmtMoney(qrFinal);
  // Refleja el monto de CAMBIO guardado (sin pisar lo que se está escribiendo).
  const cambioEl = document.getElementById('ajusteCambio');
  if(!esInvitado && cambioEl && document.activeElement !== cambioEl) cambioEl.value = cambioBase;
  const notaG = document.getElementById('ajusteGastosNota');
  if(notaG){
    if(gastosAjustados > 0){
      notaG.style.display = '';
      let nota = `(−${fmtMoney(gastosAjustados)} en gastos/préstamos ajustados del total)`;
      const parts = [];
      if(gastosEfectivo > 0) parts.push(`💵 −${fmtMoney(gastosEfectivo)}`);
      if(gastosQr > 0) parts.push(`📱 −${fmtMoney(gastosQr)}`);
      if(parts.length) nota += ` — ${parts.join(', ')}`;
      notaG.textContent = nota;
    }else{
      notaG.style.display = 'none';
      notaG.textContent = '';
    }
  }
  const fechaEl = document.getElementById('ajusteFecha');
  if(fechaEl) fechaEl.textContent = ventasFilterLabel();
  const det = document.getElementById('ajusteQrDetalle');
  const porPersona = QR_PERSONAS
    .map(p => ({ persona: p, total: list.filter(v => v.qrPersona === p).reduce((s,v)=> s + qrMontoDeVenta(v), 0) }))
    .filter(x => x.total > 0);
  if(det){
    if(porPersona.length){
      det.style.display = '';
      det.innerHTML = porPersona.map(x => `<button type="button" class="ajuste-qr-chip" data-qr-persona="${escapeHtml(x.persona)}" title="Ver los pagos por QR de ${escapeHtml(x.persona)}">📱 <strong>${escapeHtml(x.persona)}</strong> · ${fmtMoney(x.total)}</button>`).join('');
    }else{
      det.style.display = 'none';
      det.innerHTML = '';
    }
  }
  // Dinero real vs ajuste de cuentas
  const realInput = document.getElementById('ajusteDineroReal');
  const resultadoEl = document.getElementById('ajusteRealResultado');
  // Restaura el valor guardado del día (sin pisar lo que se está escribiendo).
  if(realInput && document.activeElement !== realInput){
    const guardado = getDineroReal(dia);
    realInput.value = isNaN(guardado) ? '' : guardado;
  }
  if(realInput && resultadoEl){
    const realVal = parseFloat(realInput.value);
    if(!isNaN(realVal) && realVal >= 0){
      const diferencia = realVal - efectivoFinal;
      if(Math.abs(diferencia) < 0.005){
        resultadoEl.innerHTML = `<span class="ajuste-real-ok">✅ Cuadra exacto</span>`;
      }else if(diferencia > 0){
        resultadoEl.innerHTML = `<span class="ajuste-real-sobra">💰 Sobran ${fmtMoney(diferencia)}</span>`;
      }else{
        resultadoEl.innerHTML = `<span class="ajuste-real-falta">⚠️ Faltan ${fmtMoney(Math.abs(diferencia))}</span>`;
      }
      resultadoEl.style.display = '';
    }else{
      resultadoEl.innerHTML = '';
      resultadoEl.style.display = 'none';
    }
  }
}

// Gastos/préstamos del DÍA que se está viendo en Ventas (Hoy/Ayer/una fecha;
// si el filtro es "Todas" muestra todos). Son los que ajustan el estado de
// cuentas. Los de "sin color" solo se ven en el invitado: no se envían a ningún modo.
function gastosPrestamosDelDia(){
  const dia = ventaFilterDateKey();
  return dedupeGastosById((db.gastosPrestamos || []).filter(g => {
    if(dia && ventaFechaKey(g.fecha) !== dia) return false;
    if(currentModo !== 'invitado' && g.modo === 'ninguno') return false;
    return true;
  }));
}

// Quita duplicados por id (misma fecha/hora al escribirse en ambos modos).
function dedupeGastosById(list){
  const map = new Map();
  (list || []).forEach(g => { if(g && g.id != null && !map.has(g.id)) map.set(g.id, g); });
  return Array.from(map.values());
}

// Almacén NEUTRO del invitado: gastos/préstamos "sin color" que NO se mandan
// ni a Manuales ni a Eléctricas. Viven solo en este dispositivo del invitado.
function loadGuestNeutralGastos(){
  try{
    const raw = localStorage.getItem('stockferre_guest_gastos_v1');
    if(raw){
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    }
  }catch(e){}
  return [];
}
function saveGuestNeutralGastos(list){
  try{ localStorage.setItem('stockferre_guest_gastos_v1', JSON.stringify(list)); }catch(e){}
}

// Guarda los gastos/préstamos. En modo invitado se guarda en su propia base.
// En los modos del dueño se guarda normal (sin "sin color").
function saveGastosPrestamos(){
  if(currentModo === 'invitado'){
    db.gastosPrestamos = dedupeGastosById(db.gastosPrestamos || []);
    saveDB();
  }else{
    db.gastosPrestamos = (db.gastosPrestamos || []).filter(x => x.modo !== 'ninguno');
    saveDB();
  }
}

// Lista de gastos/préstamos del día + total (estilo "Historial de pagos QR").
// Cada fila tiene un punto de color (naranja = Manuales, amarillo = Eléctricas) que
// redirige el gasto al modo elegido, y su recuadro "Ajustar" para tachar los
// que restan del total del ajuste de cuentas.
function renderGastosPrestamos(){
  const listEl = document.getElementById('gastosPrestamosList');
  const totalEl = document.getElementById('gastosPrestamosTotal');
  const nota = document.getElementById('gpAjustadoNota');
  if(!listEl || !totalEl || !nota) return;
  const esInvitado = currentModo === 'invitado';
  const legendEl = document.getElementById('gpLegend');
  if(legendEl) legendEl.style.display = esInvitado ? '' : 'none';
  const fechaEl = document.getElementById('gpFecha');
  if(fechaEl) fechaEl.textContent = ventasFilterLabel();
  const list = dedupeGastosById(gastosPrestamosDelDia());
  listEl.innerHTML = list.map(g => {
    const md = (g.modo === undefined || g.modo === null) ? 'ninguno' : g.modo;
    const dotCls = md === 'electrico' ? 'el' : (md === 'manual' ? 'man' : 'none');
    const etiquetaModo = md === 'electrico' ? 'Eléctricas (amarillo)' : (md === 'manual' ? 'Manuales (naranja)' : 'Sin color');
    const dotTitle = esInvitado
      ? etiquetaModo + ' — toca para cambiar'
      : etiquetaModo;
    const dotBtn = esInvitado
      ? `<button type="button" class="gp-modo-dot ${dotCls}" title="${dotTitle}" data-gp-modo="${escapeHtml(g.id)}"></button>`
      : `<span class="gp-modo-dot static ${dotCls}" title="${dotTitle}"></span>`;
    const tp = g.tipoPago || 'efectivo';
    const tipoBadge = tp === 'qr'
      ? `<button type="button" class="gp-tipo-badge gp-tipo-qr" title="📱 QR — toca para cambiar a Efectivo" data-gp-tipo-toggle="${escapeHtml(g.id)}">📱 QR</button>`
      : `<button type="button" class="gp-tipo-badge gp-tipo-efectivo" title="💵 Efectivo — toca para cambiar a QR" data-gp-tipo-toggle="${escapeHtml(g.id)}">💵 Efectivo</button>`;
    return `
    <div class="gp-row">
      <strong>${fmtMoney(g.bs)}</strong>
      <span class="gp-obs">${g.observacion ? escapeHtml(g.observacion) : '-'}</span>
      ${tipoBadge}
      ${dotBtn}
      <label class="gp-tag" title="Restar del total del ajuste de cuentas y de los precios de Manuales/Eléctricas">
        <input type="checkbox" class="gp-chk" data-gp-ajustar="${escapeHtml(g.id)}" ${g.ajustar ? 'checked' : ''}> Ajustar
      </label>
      <button type="button" class="btn-icon" title="Eliminar" data-delete-gp="${escapeHtml(g.id)}">🗑️</button>
    </div>`;
  }).join('');
  const totalG = list.reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const ajustados = list.filter(g=>g.ajustar).reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  totalEl.innerHTML = `Total <strong>${fmtMoney(totalG)}</strong>`;
  nota.textContent = ajustados > 0 ? `Ajusta al estado de cuentas: −${fmtMoney(ajustados)}` : '';
}

function addGastoPrestamo(data){
  const nuevo = {
    id: uid('gp'),
    bs: parseFloat(data.bs) || 0,
    observacion: data.observacion || '',
    ajustar: false,
    tipoPago: data.tipoPago || 'efectivo',
    modo: data.modo || (currentModo === 'invitado' ? 'ninguno' : currentModo),
    // Se guarda en el día que se está viendo en Ventas (si es "Todas", hoy).
    fecha: ventaFilterDateKey() || todayISO()
  };
  db.gastosPrestamos.push(nuevo);
  saveGastosPrestamos();
  syncGastoPrestamoDoc(nuevo); // cada gasto es su propio documento en la nube
  renderVentas();
}

// Cambia el color/destino del gasto/préstamo: naranja → Manuales, amarillo →
// Eléctricas, gris (sin color) → no se envía a ningún modo.
function toggleGastoPrestamoModo(id){
  const g = (db.gastosPrestamos || []).find(x => x.id === id);
  if(!g) return;
  const orden = ['manual','electrico','ninguno'];
  const cur = (g.modo === undefined || g.modo === null) ? 'ninguno' : g.modo;
  const nuevo = orden[(orden.indexOf(cur) + 1) % orden.length];
  if(currentModo === 'invitado'){
    g.modo = nuevo;
    saveGastosPrestamos();
    syncGastoPrestamoDoc(g); // el color nuevo viaja a todos los dispositivos
  }else{
    // El dueño está viendo UNA base: el gasto se saca de ambas bases y queda
    // en la que corresponde al color elegido (gris = se queda en la actual,
    // sin enviarse a ningún modo).
    const otro = currentModo === 'manual' ? 'electrico' : 'manual';
    g.modo = nuevo;
    const m = loadModoDB(otro);
    m.gastosPrestamos = (m.gastosPrestamos || []).filter(x => x.id !== id);
    db.gastosPrestamos = (db.gastosPrestamos || []).filter(x => x.id !== id);
    if(nuevo === otro){
      m.gastosPrestamos.push(g);
    }else{
      db.gastosPrestamos.push(g);
    }
    persistModoDB(otro, m);
    saveDB();
    syncGastoPrestamoDoc(g); // el destino nuevo viaja a todos los dispositivos
    toast('Gasto enviado a ' + (nuevo === 'electrico' ? 'Eléctricas' : nuevo === 'manual' ? 'Manuales' : 'sin modo'), 'success');
  }
  renderVentas();
}

function toggleGastoPrestamoAjustar(id){
  const g = db.gastosPrestamos.find(x => x.id === id);
  if(!g) return;
  g.ajustar = !g.ajustar;
  saveGastosPrestamos();
  syncGastoPrestamoDoc(g); // el cable de "Ajustar" viaja a todos los dispositivos
  renderVentas();
  refreshModoDetalleIfOpen();
}

function deleteGastoPrestamo(id){
  const g = (db.gastosPrestamos || []).find(x => x.id === id);
  db.gastosPrestamos = (db.gastosPrestamos || []).filter(x => x.id !== id);
  marcarBorrado('gastosPrestamos', id); // el borrado viaja a los otros dispositivos
  const home = gpHome(g);
  if(home) deleteGastoPrestamoDocs([id], home); // borra también el documento en la nube
  saveGastosPrestamos();
  renderVentas();
  refreshModoDetalleIfOpen();
}

function toggleGastoPrestamoTipoPago(id){
  const g = (db.gastosPrestamos || []).find(x => x.id === id);
  if(!g) return;
  g.tipoPago = g.tipoPago === 'qr' ? 'efectivo' : 'qr';
  saveGastosPrestamos();
  syncGastoPrestamoDoc(g); // el tipo de pago viaja a todos los dispositivos
  renderVentas();
}

function syncVentasChips(){
  document.querySelectorAll('.venta-date-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.ventaDate === ventaDateFilter);
  });
  const input = document.getElementById('ventaDateInput');
  if(input) input.value = /^\d{4}-\d{2}-\d{2}$/.test(ventaDateFilter) ? ventaDateFilter : '';
  syncVentaMonthSelect();
}

// Llena el selector de meses con los meses que tienen ventas (más el mes
// actual) y marca el elegido.
function syncVentaMonthSelect(){
  const sel = document.getElementById('ventaMonthSelect');
  if(!sel) return;
  const esMes = /^\d{4}-\d{2}$/.test(ventaDateFilter);
  const meses = new Set([dateKeyOffset(0).slice(0, 7)]);
  (db.ventas || []).forEach(v => { const k = ventaFechaKey(v.fecha); if(k) meses.add(k.slice(0, 7)); });
  if(esMes) meses.add(ventaDateFilter);
  const lista = Array.from(meses).filter(m => /^\d{4}-\d{2}$/.test(m)).sort().reverse();
  sel.innerHTML = '<option value="">🗓️ Mes</option>' +
    lista.map(m => `<option value="${m}">${mesLabel(m).charAt(0).toUpperCase() + mesLabel(m).slice(1)}</option>`).join('');
  sel.value = esMes ? ventaDateFilter : '';
  sel.classList.toggle('active', esMes);
}

// Recordatorio semanal de respaldo: no es un export automático (el navegador
// no puede descargar sin que toques nada), pero te lo recuerda cada 7 días.
const EXPORT_PROMPT_KEY = 'stockferre_export_prompt_v1';
const EXPORT_PROMPT_DAYS = 7;
function getLastExportPrompt(){
  try{ return localStorage.getItem(EXPORT_PROMPT_KEY) || ''; }catch(e){ return ''; }
}
function markExportPrompt(){
  try{ localStorage.setItem(EXPORT_PROMPT_KEY, dateKeyOffset(0)); }catch(e){}
}
function daysSinceExportPrompt(){
  const last = getLastExportPrompt();
  if(!last) return Infinity;
  try{ return Math.floor((new Date() - new Date(last)) / 86400000); }catch(e){ return Infinity; }
}
function maybeShowExportReminder(){
  const el = document.getElementById('exportReminder');
  if(!el) return;
  if(currentRole === 'guest' || daysSinceExportPrompt() < EXPORT_PROMPT_DAYS){
    el.style.display = 'none';
    return;
  }
  el.style.display = 'block';
  el.innerHTML = `
    <span>💾 Hace más de una semana que no haces un respaldo de las ventas. Es recomendable exportarlas para que el registro no crezca demasiado.</span>
    <button class="btn btn-secondary btn-sm" id="btnExportNow">📤 Exportar ahora</button>
    <button class="btn btn-secondary btn-sm" id="btnDismissExport">Omitir</button>
  `;
}

// Ganancia neta de una venta = (precio de venta por unidad − precio de compra)
// × cantidad. Si el producto ya no existe no se puede calcular.
// La categoría "Otros" se excluye: no afecta la ganancia neta.
function esCategoriaOtros(p){ return p && normalize(p.categoria) === 'OTROS'; }
function gananciaVenta(v){
  const p = getProductoByCodigo(v.codigo);
  if(!p || esCategoriaOtros(p)) return null;
  const costo = parseFloat(p.precioCompra) || 0;
  const unit = parseFloat(v.precioUnitario) || 0;
  return (unit - costo) * (parseFloat(v.cantidad) || 1);
}

// En el invitado, el resumen de Ventas muestra también el total vendido al
// precio de venta separado por cada modo: Manuales y Eléctricas. A cada modo se
// le restan los gastos/préstamos del día que llevan su color Y están marcados
// como "Ajustar" (tachados): el punto decide a qué modo va, y el recuadro de
// tachar decide si resta de los precios. Se actualiza al instante.
// Botones de total por modo: al hacer clic abren un modal con el desglose.
let currentModoDetalleOpen = null;
function refreshModoDetalleIfOpen(){ if(currentModoDetalleOpen) openModoDetalle(currentModoDetalleOpen); }
function guestModoTotalesHTML(list){
  return `<span class="ventas-modo-totales">
    <button type="button" class="modo-total-btn man" data-modo-detalle="manual">🛠️ Total Manuales</button>
    <button type="button" class="modo-total-btn el" data-modo-detalle="electrico">⚡ Total Eléctricas</button>
  </span>`;
}

// Abre el modal de detalle por modo: calcula totales, efectivo, QR, gastos
// y desglose QR por persona con enlace al historial.
function openModoDetalle(modo){
  currentModoDetalleOpen = modo;
  const esMan = modo === 'manual';
  document.getElementById('modoDetalleTitle').textContent = esMan ? '🛠️ Detalle Manuales' : '⚡ Detalle Eléctricas';
  // Vista previa: es EXACTAMENTE el mismo documento que se imprime al
  // exportar el PDF (detalle de ventas, gastos/préstamos y resumen), mostrado
  // dentro de la app antes de abrir la otra ventana.
  const frame = document.getElementById('modoDetalleFrame');
  if(frame) frame.srcdoc = buildModoDetalleHtml(modo, true);
  openModal('modalModoDetalle');
}

function buildModoDetalleHtml(modo, preview){
  const esMan = modo === 'manual';
  const dia = ventaFilterDateKey() || dateKeyOffset(0);
  const ventasInvitado = _ordenarVentasAsc((db.ventas || []).filter(v => v.modoOrigin === modo && ventaFechaKey(v.fecha) === dia));
  const gastosAjustados = dedupeGastosById(gastosPrestamosDelDia()).filter(g => g.modo === modo && g.ajustar);
  const allGastos = dedupeGastosById(gastosPrestamosDelDia()).filter(g => g.modo === modo);
  const totalVentas = ventasInvitado.reduce((s,v)=> s + (parseFloat(v.total)||0), 0);
  const efectivoVentas = ventasInvitado.reduce((s,v)=> s + efectivoMontoDeVenta(v), 0);
  const qrVentas = ventasInvitado.reduce((s,v)=> s + qrMontoDeVenta(v), 0);
  const gastosTotal = gastosAjustados.reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const gastosEfectivo = gastosAjustados.filter(g=> (g.tipoPago||'efectivo') === 'efectivo').reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const gastosQr = gastosAjustados.filter(g=> g.tipoPago === 'qr').reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const aj = ajustesFromDB(db, dia);
  const cambioBase = getCambioForModo(dia, modo);
  const efectivoFinal = cambioBase + efectivoVentas - gastosEfectivo;
  const qrFinal = qrVentas - gastosQr;
  const totalFinal = cambioBase + totalVentas - gastosTotal;
  const dineroReal = aj.dineroReal;
  let resultadoHtml = '';
  if(!isNaN(dineroReal) && dineroReal >= 0){
    const diferencia = dineroReal - efectivoFinal;
    if(Math.abs(diferencia) < 0.005) resultadoHtml = `<div class="resumen-item total" style="color:#16a34a;"><span class="resumen-label">✅ Cuadra exacto</span></div>`;
    else if(diferencia > 0) resultadoHtml = `<div class="resumen-item" style="color:#d97706;"><span class="resumen-label">💰 Sobran</span><span class="resumen-val">${fmtMoney(diferencia)}</span></div>`;
    else resultadoHtml = `<div class="resumen-item" style="color:#dc2626;"><span class="resumen-label">⚠️ Faltan</span><span class="resumen-val">${fmtMoney(Math.abs(diferencia))}</span></div>`;
  }
  const secResumen = {
    totalMonto: totalVentas, cambioBase, gastosTotal, totalFinal,
    efectivoFinal, qrFinal, dineroReal, resultadoHtml
  };
  const dotColor = esMan ? '#f26522' : '#f6c000';
  const dotLabel = esMan ? 'Manuales' : 'Eléctricas';
  const puntoColor = esMan ? '#f26522' : '#f6c000';
  const diaParts = dia.split('-');
  const diaFmt = diaParts[2] + '/' + diaParts[1] + '/' + diaParts[0];

  let rows = '';
  ventasInvitado.forEach((v, i) => {
    rows += `<tr>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${i+1}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${fmtHistoryDate(v.fecha)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; font-weight:bold;">${escapeHtml(v.codigo)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${puntoColor};margin-right:4px;vertical-align:middle;"></span>${escapeHtml(v.nombre)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; text-align:center;">${v.cantidad}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; text-align:right; font-weight:bold;">${fmtMoney(v.total)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${pagoLabel(v)}</td>
    </tr>`;
  });

  let gastosRows = '';
  allGastos.forEach(g => {
    const tp = g.tipoPago === 'qr' ? '📱 QR' : '💵 Efectivo';
    gastosRows += `<tr>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; font-weight:bold;">${fmtMoney(g.bs)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${escapeHtml(g.observacion || '-')}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${tp}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${g.ajustar ? 'Si' : 'No'}</td>
    </tr>`;
  });

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Detalle ${dotLabel} - ${dia}</title>
<style>
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: letter portrait; margin: 15mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #1a1a1a; margin: 0; padding: 15mm; display:flex; flex-direction:column; min-height:100vh; }
  h1 { font-size: 18px; margin: 0 0 4px 0; color: ${dotColor}; }
  h2 { font-size: 14px; margin: 18px 0 6px 0; color: #333; border-bottom: 2px solid ${dotColor}; padding-bottom: 3px; }
  .meta { font-size: 10px; color: #666; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: ${dotColor}; color: #fff; padding: 5px 6px; text-align: left; font-size: 10px; }
  th:nth-child(5) { text-align: center; }
  th:nth-child(6) { text-align: right; }
  .ventas-section { flex: 1; }
  .resumen-footer { border-top: 2px solid #333; padding-top: 10px; margin-top: auto; }
  .resumen-grid { display: flex; flex-direction: column; gap: 2px; max-width: 260px; margin-left: auto; }
  .resumen-item { display: flex; justify-content: space-between; padding: 3px 0; }
  .resumen-item.total { font-size: 14px; font-weight: bold; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-total-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; flex-wrap: wrap; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-total-row .resumen-item { padding: 0; border: none; }
  .resumen-total-row .resumen-item.total { font-size: 14px; }
  .resumen-items-inline { display: flex; gap: 26px; font-size: 12px; }
  .resumen-items-inline .resumen-label { font-size: 11.5px; }
  .resumen-label { color: #555; }
  .resumen-val { font-weight: bold; }
  .footer { margin-top: 12px; font-size: 9px; color: #999; text-align: center; border-top: 1px solid #ddd; padding-top: 6px; }
  @media print {
    body { padding: 0; min-height: auto; }
    .no-print { display: none; }
  }
${preview ? '  body { padding: 12px !important; min-height: auto !important; }\n' : ''}</style></head><body>
  <h1>${esMan ? '🛠️ Detalle Manuales' : '⚡ Detalle Eléctricas'}</h1>
  <div class="meta">Fecha: <strong>${diaFmt}</strong> &nbsp;|&nbsp; Modo: <strong>Invitado</strong></div>
  <div class="ventas-section">
  ${ventasInvitado.length ? `
  <h2>Ventas (${ventasInvitado.length})</h2>
  <table>
    <thead><tr><th>#</th><th>Fecha</th><th>Código</th><th>Producto</th><th>Cant.</th><th>Total</th><th>Pago</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>` : `<p style="color:#999; text-align:center;">No hay ventas registradas para este día.</p>`}
  ${allGastos.length ? `
  <h2>Gastos / Préstamos (${allGastos.length})</h2>
  <table>
    <thead><tr><th>Monto</th><th>Observación</th><th>Tipo pago</th><th>Ajustar</th></tr></thead>
    <tbody>${gastosRows}</tbody>
  </table>` : ''}
  </div>
  <div class="resumen-footer">
    <div class="resumen-grid">
      ${resumenItemsHtml(secResumen, 'TOTAL FINAL', true, false, true, true)}
    </div>
    <div class="footer">StockFerre — ${dotLabel} — ${dia}</div>
  </div>
${preview ? '' : `  <div class="no-print" style="text-align:center; margin-top:20px;">
    <button onclick="window.print(); window.close();" style="padding:10px 24px; font-size:14px; background:${dotColor}; color:#fff; border:none; border-radius:6px; cursor:pointer;">🖨️ Imprimir / Guardar como PDF</button>
  </div>
`}
</body></html>`;

  return html;
}

// Abre la ventana de impresión / PDF con el HTML ya armado.
function abrirVentanaPDF(html){
  const win = window.open('', '_blank');
  if(!win){ toast('No se pudo abrir la ventana. Permití pop-ups para esta página.', 'error'); return; }
  win.document.write(html);
  win.document.close();
}

function exportModoDetallePDF(){
  if(!currentModoDetalleOpen) return;
  abrirVentanaPDF(buildModoDetalleHtml(currentModoDetalleOpen, false));
}

// Vista previa genérica (modal con el documento tal como saldrá en el PDF).
let vistaPreviaPDFExport = null;
function abrirVistaPreviaPDF(titulo, html, onExport){
  document.getElementById('vistaPreviaPDFTitle').textContent = titulo;
  document.getElementById('vistaPreviaPDFFrame').srcdoc = html;
  vistaPreviaPDFExport = onExport;
  openModal('modalVistaPreviaPDF');
}


// Detecta ventas repetidas: "repetido" = mismo código aparece 2+ veces;
// "duplicada" = mismo código y mismo precio total.
function detectarRepetidosVentas(list){
  const codeCount = new Map();
  list.forEach(v => codeCount.set(v.codigo, (codeCount.get(v.codigo)||0) + 1));
  const repetidos = new Set();
  const duplicadas = new Set();
  list.forEach(v => { if(codeCount.get(v.codigo) > 1) repetidos.add(v.id); });
  for(let i = 0; i < list.length; i++){
    for(let j = i + 1; j < list.length; j++){
      const a = list[i], b = list[j];
      if(a.codigo === b.codigo && a.total === b.total){
        duplicadas.add(a.id);
        duplicadas.add(b.id);
      }
    }
  }
  return { repetidos, duplicadas };
}

function renderTotalVentasDia(list){
  const el = document.getElementById('totalVentasDiaValor');
  const fe = document.getElementById('totalVentasDiaFecha');
  if(!el) return;
  list = list || [];
  // Se muestra la suma de TODAS las ventas que se están viendo en la pestaña
  // (las del día seleccionado: Hoy, Ayer, o la fecha del calendario).
  const total = list.reduce((s,v)=> s + (parseFloat(v.total) || 0), 0);
  el.textContent = fmtMoney(total);
  if(fe) fe.textContent = ventasFilterLabel();
}

// Ordena ventas de la mas antigua a la mas nueva (copia; no toca db.ventas).
function _ordenarVentasAsc(arr){
  return (arr || []).map((v, i) => ({ v, i }))
    .sort((a, b) => ((new Date(a.v.fecha) - new Date(b.v.fecha)) || (b.i - a.i)))
    .map(x => x.v);
}

function renderVentas(){
  const tbody = document.querySelector('#ventasTable tbody');
  const summary = document.getElementById('ventasSummary');
  const colspan = currentRole === 'guest' ? 10 : 11;

  if(db.ventas.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${colspan}">Todavía no registraste ninguna venta.</td></tr>`;
    summary.innerHTML = currentRole === 'guest' ? `0 ventas<br>${guestModoTotalesHTML([])}` : '0 ventas';
    renderTotalVentasDia([]);
    renderAjusteCuentas([]);
    renderGastosPrestamos();
    syncVentasChips();
    maybeShowExportReminder();
    return;
  }

  const list = ventasFiltradas();
  const search = normalize(document.getElementById('ventaSearch')?.value || '');
  const filtradoBase = search ? list.filter(v => normalize(v.codigo).includes(search) || normalize(v.nombre).includes(search)) : list;
  // Orden cronologico: la venta mas antigua arriba (#1) y la ultima registrada al final.
  const filtered = _ordenarVentasAsc(filtradoBase);
  if(filtered.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${colspan}">${search ? 'No se encontraron ventas para "' + escapeHtml(search) + '"' : 'No hay ventas ' + escapeHtml(ventasFilterLabel())}.</td></tr>`;
    summary.innerHTML = currentRole === 'guest'
      ? `0 ventas ${escapeHtml(ventasFilterLabel())}<br>${guestModoTotalesHTML([])}`
      : `0 ventas ${escapeHtml(ventasFilterLabel())}`;
    renderTotalVentasDia([]);
    renderAjusteCuentas([]);
    renderGastosPrestamos();
    syncVentasChips();
    maybeShowExportReminder();
    return;
  }

  tbody.innerHTML = filtered.map((v, idx) => {
    const gan = gananciaVenta(v);
    const ganCell = gan === null ? '<td class="admin-only">-</td>' : `<td class="admin-only"><strong>${fmtMoney(gan)}</strong></td>`;
    const accionesCell = `<td><button class="btn-icon" title="Editar venta" data-edit-venta="${v.id}">✏️</button><button class="btn-icon" title="Eliminar" data-delete-venta="${v.id}">🗑️</button></td>`;
    const modoDot = currentRole === 'guest' && v.modoOrigin
      ? `<span class="venta-modo-dot ${v.modoOrigin === 'manual' ? 'man' : 'el'}" title="${v.modoOrigin === 'manual' ? 'Manuales' : 'Eléctricas'}"></span>`
      : '';
    const p = getProductoByCodigo(v.codigo);
    const img = p ? getImage(p.id) : '';
    const thumbCell = img
      ? `<td class="venta-img-cell"><img src="${img}" class="venta-thumb" alt="" loading="lazy" decoding="async">${nuevoTag(p)}</td>`
      : `<td class="venta-img-cell"><div class="venta-thumb venta-thumb-empty">🖼️</div>${nuevoTag(p)}</td>`;
    return `
    <tr>
      <td class="venta-num">${idx + 1}</td>
      <td>${fmtHistoryDate(v.fecha)}</td>
      ${thumbCell}
      <td><strong>${escapeHtml(v.codigo)}</strong></td>
      <td>${modoDot}${escapeHtml(v.nombre)}</td>
      <td>${v.cantidad}</td>
      <td>${fmtMoney(v.precioUnitario)}</td>
      <td><strong>${fmtMoney(v.total)}</strong></td>
      ${ganCell}
      <td>${pagoLabel(v)}</td>
      ${accionesCell}
    </tr>`;
  }).join('');

  if(currentModo === 'manual'){
    const { repetidos, duplicadas } = detectarRepetidosVentas(filtered);
    const rows = tbody.querySelectorAll('tr');
    rows.forEach((tr, i) => {
      const v = filtered[i];
      if(duplicadas.has(v.id)) tr.classList.add('venta-duplicada');
      else if(repetidos.has(v.id)) tr.classList.add('venta-repetida');
    });
    const totRep = repetidos.size;
    const totDup = duplicadas.size;
    const totalMonto = filtered.reduce((sum, v) => sum + v.total, 0);
    let costoTotal = 0;
    let totalSinOtros = 0;
    filtered.forEach(v => {
      const p = getProductoByCodigo(v.codigo);
      if(p && !esCategoriaOtros(p)){
        costoTotal += (parseFloat(p.precioCompra) || 0) * (parseFloat(v.cantidad) || 1);
        totalSinOtros += parseFloat(v.total) || 0;
      }
    });
    const gananciaNeta = totalSinOtros - costoTotal;
    let repNote = '';
    if(totRep > 0) repNote += ` · <span style="color:#e65100;font-weight:700">${totRep} repetido${totRep>1?'s':''}</span>`;
    if(totDup > 0) repNote += ` · <span style="color:#b71c1c;font-weight:700">${totDup} duplicada${totDup>1?'s':''}</span>`;
    summary.innerHTML = `${filtered.length} venta${filtered.length === 1 ? '' : 's'} ${ventasFilterLabel()} · Total <strong>${fmtMoney(totalMonto)}</strong> · Ganancia neta ${fmtMoney(gananciaNeta)}${repNote}`;
  }else{
    const totalMonto = filtered.reduce((sum, v) => sum + v.total, 0);
    if(currentRole === 'guest'){
      summary.innerHTML = `${filtered.length} venta${filtered.length === 1 ? '' : 's'} ${escapeHtml(ventasFilterLabel())} · Total <strong>${fmtMoney(totalMonto)}</strong><br>${guestModoTotalesHTML(filtered)}`;
    }else{
      let costoTotal = 0;
      let totalSinOtros = 0;
      filtered.forEach(v => {
        const p = getProductoByCodigo(v.codigo);
        if(p && !esCategoriaOtros(p)){
          costoTotal += (parseFloat(p.precioCompra) || 0) * (parseFloat(v.cantidad) || 1);
          totalSinOtros += parseFloat(v.total) || 0;
        }
      });
      const gananciaNeta = totalSinOtros - costoTotal;
      summary.textContent = `${filtered.length} venta${filtered.length === 1 ? '' : 's'} ${ventasFilterLabel()} · Total ${fmtMoney(totalMonto)} · Ganancia neta ${fmtMoney(gananciaNeta)}`;
    }
  }
  renderTotalVentasDia(filtered);
  renderAjusteCuentas(filtered);
  renderGastosPrestamos();
  syncVentasChips();
  maybeShowExportReminder();
}

// Borra ventas de hace más de 3 meses para que la base no crezca sin límite
// (se recomienda exportarlas antes con "Exportar Excel").
function purgeVentasAntiguas(){
  const corte = new Date();
  corte.setDate(corte.getDate() - 90);
  const corteKey = localDateKey(corte);
  const antes = db.ventas.length;
  const borradasAntiguas = db.ventas.filter(v => ventaFechaKey(v.fecha) < corteKey);
  borradasAntiguas.forEach(v => marcarBorrado('ventas', v.id));
  deleteVentaDocs(borradasAntiguas.map(v => v.id), currentModo);
  db.ventas = db.ventas.filter(v => ventaFechaKey(v.fecha) >= corteKey);
  const borradas = antes - db.ventas.length;
  saveDB();
  renderVentas();
  if(borradas > 0) toast(`${borradas} venta(s) antigua(s) eliminadas`, 'success');
  else toast('No había ventas antiguas que borrar', 'warning');
}

/* -------------------------------------------------------------------------
   4d. PRODUCTOS MÁS VENDIDOS (solo dueño)
   Cuenta cuántas unidades vendió cada producto (suma de cantidades en
   Ventas) y muestra TODOS los productos ordenados del más al menos vendido
   (los sin ventas quedan al final con 0). Muestra su stock actual y el
   stock mínimo (editable en la misma tabla). Los 20 primeros llevan
   estrella dorada. Se puede filtrar por mes o ver todo el año.
   ------------------------------------------------------------------------- */

let topVentasMesFilter = '';

// Carga las ventas del modo invitado desde su propio localStorage.
function loadInvitadoVentas(){
  if(currentModo === 'invitado') return [];
  try{
    const raw = localStorage.getItem('stockferre_catalogo_v1_invitado');
    if(!raw) return [];
    const data = JSON.parse(raw);
    return data.ventas || [];
  }catch(e){ return []; }
}

// Ventas consideradas para el top: todas las del modo actual + las del invitado.
function ventasTopFiltradas(){
  const todas = (db.ventas || []).concat(loadInvitadoVentas());
  if(!topVentasMesFilter) return todas;
  return todas.filter(v => (v.fecha || '').slice(0,7) === topVentasMesFilter);
}

// Llena el selector con los meses que tienen ventas + la opción "Todo el año".
function syncTopVentasMesFilter(){
  const el = document.getElementById('topVentasMes');
  if(!el) return;
  const todas = (db.ventas || []).concat(loadInvitadoVentas());
  const meses = [...new Set(todas.map(v => (v.fecha || '').slice(0,7)).filter(Boolean))].sort().reverse();
  let html = '<option value="">Todo el año</option>';
  meses.forEach(m => {
    const [y, mo] = m.split('-').map(Number);
    const nombre = new Date(y, mo-1, 1).toLocaleString('es', { month:'long' });
    const label = nombre.charAt(0).toUpperCase() + nombre.slice(1) + ' ' + y;
    html += `<option value="${m}" ${m === topVentasMesFilter ? 'selected' : ''}>${label}</option>`;
  });
  el.innerHTML = html;
}

function topVentasPeriodoLabel(){
  if(!topVentasMesFilter) return 'de todo el año';
  const [y, mo] = topVentasMesFilter.split('-').map(Number);
  const nombre = new Date(y, mo-1, 1).toLocaleString('es', { month:'long' });
  return `de ${nombre.charAt(0).toUpperCase() + nombre.slice(1)} ${y}`;
}

// [{p, vendidos}] ordenado de más a menos vendido. Incluye todos los
// productos del inventario (los sin ventas van al final con vendidos = 0).
function productosMasVendidos(){
  const cantidades = {};
  ventasTopFiltradas().forEach(v => {
    const c = normalize(v.codigo);
    if(!c) return;
    cantidades[c] = (cantidades[c] || 0) + (parseFloat(v.cantidad) || 0);
  });
  return db.productos
    .map(p => ({ p, vendidos: cantidades[normalize(p.codigo)] || 0 }))
    .sort((a,b)=> b.vendidos - a.vendidos || normalize(a.p.codigo).localeCompare(normalize(b.p.codigo)));
}

function renderTopVentas(){
  const tbody = document.querySelector('#topVentasTable tbody');
  const summary = document.getElementById('topVentasSummary');
  if(!tbody || !summary) return;
  syncTopVentasMesFilter();
  const rows = productosMasVendidos();
  if(rows.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="6">Todavía no hay productos en el inventario.</td></tr>`;
    summary.textContent = '0 productos';
    return;
  }
  tbody.innerHTML = rows.map((r, i) => {
    const pos = i + 1;
    const top20 = pos <= 20;
    const bajo = (r.p.stockMin || 0) > 0 && r.p.stock <= r.p.stockMin;
    const img = getImage(r.p.id);
    const thumb = img
      ? `<img src="${img}" class="venta-thumb" alt="" loading="lazy" decoding="async">`
      : `<div class="venta-thumb venta-thumb-empty">🖼️</div>`;
    return `
    <tr class="${top20 ? 'top-row' : ''}">
      <td>${top20 ? `<span class="top-star" title="Top ${pos} más vendido">⭐ ${pos}</span>` : pos}</td>
      <td class="venta-img-cell">${thumb}${nuevoTag(r.p)}</td>
      <td><strong>${escapeHtml(r.p.nombre)}</strong><br><small class="hint">${escapeHtml(r.p.codigo)}</small></td>
      <td><strong>${r.vendidos}</strong></td>
      <td>${r.p.stock}${bajo ? ' <span class="badge badge-danger-soft">Bajo</span>' : ''}</td>
      <td><input type="number" class="input stock-min-input" data-codigo="${escapeHtml(r.p.codigo)}" value="${r.p.stockMin || 0}" min="0" step="1" title="Editar stock mínimo"></td>
    </tr>`;
  }).join('');
  const conVentas = rows.filter(r => r.vendidos > 0).length;
  summary.textContent = `Todos los productos (${rows.length}) ${topVentasPeriodoLabel()} · ${conVentas} con ventas · ⭐ los 20 primeros son los más vendidos`;
}

function exportTopVentasCSV(){
  const rows = productosMasVendidos();
  if(rows.length === 0){ toast('No hay productos para exportar', 'error'); return; }
  const header = ['POSICION','CODIGO','PRODUCTO','VENDIDOS','STOCK','STOCK_MINIMO'];
  const types = ['number','text','text','number','number','number'];
  const data = rows.map((r, i) => [i + 1, r.p.codigo, r.p.nombre, Number(r.vendidos)||0, Number(r.p.stock)||0, Number(r.p.stockMin)||0]);
  const sufijo = topVentasMesFilter ? topVentasMesFilter : 'todo_el_ano';
  downloadXLSX(`stockferre_mas_vendidos_${sufijo}.xlsx`, [{ name: 'Más vendidos', header, rows: data, types }]);
  toast('Top de más vendidos exportado a Excel', 'success');
}

// Historial de ventas de un producto específico (del modo actual + invitado).
function ventasProducto(codigo){
  const c = normalize(codigo);
  const todas = (db.ventas || []).concat(loadInvitadoVentas());
  return todas.filter(v => normalize(v.codigo) === c);
}

function openHistorialVentaProducto(codigo){
  const ventas = ventasProducto(codigo);
  const producto = getProductoByCodigo(codigo);
  const nombre = producto ? producto.nombre : codigo;
  const title = document.getElementById('historialVentaProductoTitle');
  const resumen = document.getElementById('historialVentaProductoResumen');
  const tbody = document.querySelector('#historialVentaProductoTable tbody');
  if(!tbody) return;
  title.textContent = 'Historial de ventas — ' + nombre;
  const totalUnidades = ventas.reduce((s,v) => s + (parseFloat(v.cantidad) || 0), 0);
  const totalMonto = ventas.reduce((s,v) => s + (parseFloat(v.total) || 0), 0);
  resumen.textContent = `${ventas.length} venta(s) · ${totalUnidades} unidades vendidas · Bs ${totalMonto.toFixed(2)}`;
  if(ventas.length === 0){
    tbody.innerHTML = '<tr class="empty-row"><td colspan="5">No hay ventas registradas para este producto.</td></tr>';
  } else {
    tbody.innerHTML = ventas.map(v => {
      const fecha = fmtHistoryDate(v.fecha);
      const cant = parseFloat(v.cantidad) || 0;
      const pu = parseFloat(v.precioUnitario) || (cant > 0 ? (parseFloat(v.total) || 0) / cant : 0);
      const total = parseFloat(v.total) || 0;
      const metodo = v.metodoPago || '';
      return `<tr>
        <td>${escapeHtml(fecha)}</td>
        <td>${cant}</td>
        <td>Bs ${pu.toFixed(2)}</td>
        <td><strong>Bs ${total.toFixed(2)}</strong></td>
        <td>${escapeHtml(metodo)}</td>
      </tr>`;
    }).join('');
  }
  openModal('modalHistorialVentaProducto');
}

// Importa solo la columna STOCK_MINIMO (por CODIGO) de un archivo Excel/CSV
// exportado, y actualiza el stock mínimo de cada producto.
function importTopVentasCSV(file){
  readTableFile(file, (rows)=>{
    try{
      const headers = rows[0].map(normalizeHeader);
      const idxCodigo = headers.indexOf('CODIGO');
      const idxMin = headers.findIndex(h => h.includes('STOCK_MINIMO') || h.includes('STOCK MINIMO') || h.includes('STOCK MIN'));
      if(idxCodigo === -1 || idxMin === -1){
        toast('El archivo debe tener columnas CODIGO y STOCK_MINIMO', 'error');
        return;
      }
      let aplicados = 0;
      for(let i = 1; i < rows.length; i++){
        const r = rows[i];
        const codigo = String(r[idxCodigo] || '').trim();
        const v = parseFloat(String(r[idxMin]).replace(',','.'));
        if(!codigo || isNaN(v)) continue;
        const p = getProductoByCodigo(codigo);
        if(!p) continue;
        p.stockMin = v < 0 ? 0 : Math.round(v);
        aplicados++;
      }
      saveDB();
      renderTopVentas();
      renderProductos();
      toast(`Stock mínimo actualizado para ${aplicados} producto(s)`, 'success');
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo Excel/CSV. Verifica el formato.', 'error');
    }
  });
}

/* -------------------------------------------------------------------------
   4e. PEDIDOS / REPOSICIÓN (solo dueño)
   Lista TODOS los productos ordenados de menor a mayor stock (primero los
   agotados, luego stock 1, 2, ...). Permite filtrar por marca y armar el
   pedido: stock mínimo editable y cantidad a pedir editable, con el botón
   "🪄 Llenar" que pone la cantidad exacta que falta para alcanzar el stock
   mínimo. Las cantidades del pedido se guardan solo en memoria mientras
   estás en la pestaña (no se guardan en la base de datos).
   ------------------------------------------------------------------------- */

const pedidoCantidades = {};
let pedidoRows = [];

// Cantidad exacta para llenar el stock mínimo (0 si el stock ya está bien).
function pedidoCantidadLlenar(p){
  return Math.max(0, (p.stockMin || 0) - (p.stock || 0));
}

// Cantidad a pedir: la que venga prellenada (llenar hasta el stock mínimo),
// o la que el usuario haya editado manualmente en esta sesión.
function pedidoCant(p){
  const key = normalize(p.codigo);
  return (key in pedidoCantidades) ? pedidoCantidades[key] : pedidoCantidadLlenar(p);
}

function updatePedidoSummary(){
  const summary = document.getElementById('pedidoSummary');
  if(!summary) return;
  let unidades = 0, costo = 0;
  pedidoRows.forEach((p) => {
    const cant = pedidoCant(p);
    unidades += cant;
    costo += cant * (parseFloat(p.precioCompra) || 0);
  });
  const n = pedidoRows.length;
  summary.textContent = `${n} producto${n === 1 ? '' : 's'} · ${unidades} unidades a pedir · Costo estimado ${fmtMoney(costo)}`;
}

function renderPedidos(){
  const tbody = document.querySelector('#pedidosTable tbody');
  const summary = document.getElementById('pedidoSummary');
  const marcaSel = document.getElementById('pedidoMarcaFilter');
  if(!tbody || !summary || !marcaSel) return;

  // Selector de marcas: todas las marcas que existan en la base de datos
  const marcas = [...new Set(db.productos.map(p => (p.marca || '').trim()).filter(Boolean))].sort((a,b)=> a.localeCompare(b, 'es'));
  const selActual = marcaSel.value;
  marcaSel.innerHTML = '<option value="">Todas las marcas</option>' + marcas.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
  marcaSel.value = marcas.includes(selActual) ? selActual : '';

  let list = db.productos.slice();
  if(marcaSel.value) list = list.filter(p => (p.marca || '').trim() === marcaSel.value);
  // Orden: stock ascendente (0 primero, luego 1, 2...) y por nombre si empatan
  list.sort((a,b)=> (a.stock || 0) - (b.stock || 0) || a.nombre.localeCompare(b.nombre, 'es'));
  pedidoRows = list;

  if(list.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="7">No hay productos${marcaSel.value ? ' de esa marca' : ''}.</td></tr>`;
    summary.textContent = '0 productos · 0 unidades · Bs 0.00';
    return;
  }

  tbody.innerHTML = list.map((p, i) => {
    const bajo = (p.stockMin || 0) > 0 && p.stock <= p.stockMin;
    const cant = pedidoCant(p);
    const img = getImage(p.id);
    const thumb = img
      ? `<img src="${img}" class="venta-thumb" alt="" loading="lazy" decoding="async">`
      : `<div class="venta-thumb venta-thumb-empty">🖼️</div>`;
    return `
    <tr class="${bajo ? 'pedido-bajo' : ''}">
      <td>${i + 1}</td>
      <td class="venta-img-cell">${thumb}${nuevoTag(p)}</td>
      <td>${p.marca ? escapeHtml(p.marca) : '-'}</td>
      <td><strong>${escapeHtml(p.nombre)}</strong><br><small class="hint">${escapeHtml(p.codigo)}</small></td>
      <td>${p.stock}${bajo ? ' <span class="badge badge-danger-soft">Bajo</span>' : ''}</td>
      <td><input type="number" class="input pedido-stockmin-input" data-codigo="${escapeHtml(p.codigo)}" value="${p.stockMin || 0}" min="0" step="1" title="Editar stock mínimo"></td>
      <td><input type="number" class="input pedido-cant-input" data-codigo="${escapeHtml(p.codigo)}" value="${cant}" min="0" step="1" title="Cantidad a pedir (editable)"></td>
    </tr>`;
  }).join('');

  updatePedidoSummary();
}

// Exporta el pedido visible (según el filtro de marca) con las cantidades.
function exportPedidosCSV(){
  if(pedidoRows.length === 0){ toast('No hay productos para exportar', 'error'); return; }
  const header = ['POSICION','MARCA','CODIGO','PRODUCTO','STOCK','STOCK_MINIMO','CANTIDAD_PEDIR'];
  const types = ['number','text','text','text','number','number','number'];
  const data = pedidoRows.map((p, i) => [
    i + 1, p.marca || '', p.codigo, p.nombre,
    Number(p.stock)||0, Number(p.stockMin)||0, Number(pedidoCant(p))||0
  ]);
  downloadXLSX(`stockferre_pedidos_${boliviaDateKey()}.xlsx`, [{ name: 'Pedido', header, rows: data, types }]);
  toast('Pedido exportado a Excel', 'success');
}

// Importa un archivo Excel/CSV del pedido: actualiza el stock mínimo (en la base)
// por CODIGO y las cantidades a pedir (en memoria, para esta sesión).
function importPedidosCSV(file){
  readTableFile(file, (rows)=>{
    try{
      const headers = rows[0].map(normalizeHeader);
      const idxCodigo = headers.indexOf('CODIGO');
      if(idxCodigo === -1){
        toast('El archivo debe tener la columna CODIGO', 'error');
        return;
      }
      const idxMin = headers.findIndex(h => h.includes('STOCK_MINIMO') || h.includes('STOCK MINIMO') || h.includes('STOCK MIN'));
      const idxCant = headers.findIndex(h => h.includes('CANTIDAD') || h.includes('CANT'));
      let mins = 0, cantidades = 0;
      const minUpdated = [];
      for(let i = 1; i < rows.length; i++){
        const r = rows[i];
        const codigo = String(r[idxCodigo] || '').trim();
        if(!codigo) continue;
        const p = getProductoByCodigo(codigo);
        if(!p) continue;
        if(idxMin > -1 && String(r[idxMin]).trim() !== ''){
          const v = parseFloat(String(r[idxMin]).replace(',','.'));
          if(!isNaN(v)){
            p.stockMin = v < 0 ? 0 : Math.round(v);
            minUpdated.push(p);
            mins++;
          }
        }
        if(idxCant > -1 && String(r[idxCant]).trim() !== ''){
          const v = parseFloat(String(r[idxCant]).replace(',','.'));
          if(!isNaN(v)){
            pedidoCantidades[normalize(codigo)] = v < 0 ? 0 : Math.round(v);
            cantidades++;
          }
        }
      }
      saveDB();
      syncProductoDocs(minUpdated, currentModo); // el stock mínimo importado también va a la nube
      renderPedidos();
      renderProductos();
      renderTopVentas();
      toast(`Importado: stock mínimo ${mins} · cantidades a pedir ${cantidades}`, 'success');
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo Excel/CSV. Verifica el formato.', 'error');
    }
  });
}

/* -------------------------------------------------------------------------
   4f. COMPRAS (registro de compras de productos, solo dueño)
   Es una pestaña paralela a Ventas: filtro por fechas (Hoy/Ayer/Anteayer/
   fecha/Todas), exportar/importar CSV, borrar antiguas y vaciar. Al registrar
   una compra se aumenta el stock y, OPCIONALMENTE, se actualizan la marca y
   los precios del producto (sin tocar las ventas ya registradas, que guardan
   su propio precio en cada registro).
   ------------------------------------------------------------------------- */

let compraDateFilter = 'todas';
let compraSearch = ''; // texto del buscador de la pestaña Ingresos

function comprasFiltradas(){
  return db.compras.filter(c => {
    const k = ventaFechaKey(c.fecha);
    if(compraDateFilter === 'todas') return true;
    if(compraDateFilter === 'hoy') return k === dateKeyOffset(0);
    if(compraDateFilter === 'ayer') return k === dateKeyOffset(1);
    if(compraDateFilter === 'anteayer') return k === dateKeyOffset(2);
    if(/^\d{4}-\d{2}-\d{2}$/.test(compraDateFilter)) return k === compraDateFilter;
    return true;
  });
}
function comprasFilterLabel(){
  const map = { hoy: 'de hoy', ayer: 'de ayer', anteayer: 'de anteayer', todas: 'de todas las fechas' };
  return map[compraDateFilter] || 'del ' + compraDateFilter;
}
function syncComprasChips(){
  document.querySelectorAll('.compra-date-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.compraDate === compraDateFilter);
  });
  const input = document.getElementById('compraDateInput');
  if(input) input.value = /^\d{4}-\d{2}-\d{2}$/.test(compraDateFilter) ? compraDateFilter : '';
}

// Agrupa los ingresos por código de producto. Si se pasa una lista (por
// ejemplo ya filtrada por fecha), agrupa solo esos.
// Los ingresos importados sin código quedan con "OTRO": para que productos
// distintos NO se junten en un solo grupo, "OTRO" se agrupa además por nombre.
function compraGrupoKey(c){
  const cod = String(c.codigo || '').trim();
  if(!cod || cod.toUpperCase() === 'OTRO') return 'OTRO · ' + String(c.nombre || '').trim();
  return cod;
}
function compraCodigoVisible(key){
  return String(key).startsWith('OTRO · ') ? 'OTRO' : key;
}
function comprasPorProducto(lista){
  const map = new Map();
  (lista || db.compras).forEach(c => {
    const k = compraGrupoKey(c);
    if(!map.has(k)) map.set(k, []);
    map.get(k).push(c);
  });
  return map;
}

// La pestaña Ingresos muestra el filtro de fechas (Hoy/Ayer/otra fecha/Todas)
// como antes, y debajo la lista de PRODUCTOS con su historial de ingresos
// (compras) filtrada por fecha y con el buscador por código o descripción.
// Al hacer clic en un producto se abre su historial (fechas, proveedor,
// precio y cantidad).
function renderCompras(){
  const tbody = document.querySelector('#comprasTable tbody');
  const summary = document.getElementById('comprasSummary');
  if(!tbody || !summary) return;
  syncComprasChips();
  const colspan = 10;

  if(db.compras.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${colspan}">Todavía no registraste ningún ingreso. Usa "➕ Nuevo ingreso" para registrar tu primera compra.</td></tr>`;
    summary.textContent = '0 ingresos';
    maybeShowCompraReminder();
    return;
  }

  const filtradas = comprasFiltradas();
  if(filtradas.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${colspan}">No hay ingresos ${comprasFilterLabel()}.</td></tr>`;
    summary.textContent = `0 ingresos ${comprasFilterLabel()}`;
    maybeShowCompraReminder();
    return;
  }

  const grupos = comprasPorProducto(filtradas);
  let entries = [...grupos.entries()].map(([codigo, compras]) => {
    const ultima = compras.reduce((a,b)=> new Date(b.fecha) > new Date(a.fecha) ? b : a);
    // La observación a mostrar es la del ingreso más RECIENTE que tenga una
    // (aunque el último ingreso no la tenga, así se sabe que el producto la tiene).
    const ultimaConObs = compras.find(c => c.observaciones);
    return {
      codigo,
      nombre: compras[0].nombre || codigo,
      veces: compras.length,
      unidades: compras.reduce((s,x)=> s + (x.cantidad||0), 0),
      total: compras.reduce((s,x)=> s + (x.total||0), 0),
      ultimaFecha: ultima.fecha,
      ultimoPrecio: ultima.precioUnitario || 0,
      ultimaObs: ultimaConObs ? ultimaConObs.observaciones : ''
    };
  });

  const s = normalize(compraSearch);
  if(s){
    entries = entries.filter(e => normalize(e.codigo).includes(s) || normalize(e.nombre).includes(s));
  }
  // Del ingreso más RECIENTE al más antiguo (por la fecha de su último ingreso).
  entries.sort((a,b)=> (new Date(b.ultimaFecha) - new Date(a.ultimaFecha)) || a.nombre.localeCompare(b.nombre, 'es'));

  if(entries.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${colspan}">No hay ingresos que coincidan con la búsqueda.</td></tr>`;
    summary.textContent = `${filtradas.length} ingreso(s) ${comprasFilterLabel()}`;
    maybeShowCompraReminder();
    return;
  }

  tbody.innerHTML = entries.map(e => {
    const prod = getProductoByCodigo(e.codigo);
    const img = prod ? getImage(prod.id) : '';
    const thumb = img
      ? `<img src="${img}" class="venta-thumb" alt="" loading="lazy" decoding="async">`
      : `<div class="venta-thumb venta-thumb-empty">🖼️</div>`;
    return `
    <tr data-compra-prod="${escapeHtml(e.codigo)}" style="cursor:pointer;" title="Ver historial de ingresos">
      <td class="venta-img-cell">${thumb}${nuevoTag(prod)}</td>
      <td><strong>${escapeHtml(compraCodigoVisible(e.codigo))}</strong></td>
      <td>${escapeHtml(e.nombre)}</td>
      <td title="${e.ultimaObs ? escapeHtml(e.ultimaObs) : ''}">${e.ultimaObs ? escapeHtml(obsPreview(e.ultimaObs)) : '-'}</td>
      <td>${e.veces}</td>
      <td>${e.unidades}</td>
      <td>${fmtMoney(e.ultimoPrecio)}</td>
      <td>${fmtCompraFecha(e.ultimaFecha)}</td>
      <td><strong>${fmtMoney(e.total)}</strong></td>
      <td><button class="btn btn-secondary btn-sm" data-view-compra-history="${escapeHtml(e.codigo)}">📋 Ver historial</button></td>
    </tr>`;
  }).join('');

  const totalGral = entries.reduce((s,e)=> s + e.total, 0);
  summary.textContent = `${entries.length} producto(s) · ${filtradas.length} ingreso(s) ${comprasFilterLabel()} · ${fmtMoney(totalGral)} invertido` +
    (comprasSinSubirSet.size ? ` · ⚠️ ${comprasSinSubirSet.size} ingreso(s) SIN SUBIR (solo en este dispositivo)` : '');
  maybeShowCompraReminder();
}

// Abre la ventana con el historial de ingresos (compras) del producto: cada
// compra con su fecha, proveedor, precio de compra, cantidad y observaciones.
// Color que identifica a cada persona que cobra por QR: se usa como borde del
// historial de pagos para distinguirlas de un vistazo.
function qrPersonaColor(persona){
  const colores = { 'Abner': '#e53e3e', 'José': '#38a169', 'Jona': '#3182ce', 'Richard': '#dd6b20' };
  return colores[persona] || '#805ad5';
}
// Pinta el borde de un modal con el color indicado.
function pintarBordeModal(modalId, color){
  const modal = document.getElementById(modalId);
  if(modal) modal.style.border = `3px solid ${color}`;
}

function openCompraHistorial(codigo){
  const compras = db.compras.filter(c => compraGrupoKey(c) === codigo);
  const p = getProductoByCodigo(codigo);
  const nombre = compras[0]?.nombre || (p ? p.nombre : codigo);
  // Marca: la del producto o, si no la tiene, la del ingreso más reciente que la guardó.
  const marcaHist = (p && p.marca) || (compras.slice().sort((x,y)=> new Date(y.fecha) - new Date(x.fecha)).map(marcaDeCompra).find(Boolean)) || '';
  document.getElementById('histProdInfo').innerHTML = `📦 <strong>${escapeHtml(nombre)}</strong> · <span style="font-size:12px;">Código: ${escapeHtml(compraCodigoVisible(codigo))}</span>` +
    ` · <span style="font-size:12px;">Marca: <strong>${marcaHist ? escapeHtml(marcaHist) : '—'}</strong></span>`;
  const tbody = document.querySelector('#histComprasTable tbody');
  const thr = document.querySelector('#histComprasTable thead tr');
  // SOLO Manuales: el historial muestra Precio distribuidor, Descuento, Precio de
  // compra y Precio de venta. Eléctricas conserva su tabla de siempre (P. Compra).
  const esManual = currentModo === 'manual';
  if(thr){
    thr.innerHTML = esManual
      ? '<th>Fecha</th><th>Proveedor</th><th>P. Distribuidor</th><th>Desc.</th><th>P. Compra</th><th>P. Venta</th><th>Cant.</th><th>Obs.</th><th></th>'
      : '<th>Fecha</th><th>Proveedor</th><th>P. Compra</th><th>Cant.</th><th>Obs.</th><th></th>';
  }
  const colspan = esManual ? 9 : 6;
  // Los ingresos anteriores a estos campos no los tienen: se muestra "—" (no se
  // inventa un valor, para no mostrar un dato que nunca se registró).
  const tiene = v => v !== undefined && v !== null && v !== '' && !isNaN(Number(v));
  const fmtDesc = v => tiene(v) ? (Math.round(Number(v) * 100) / 100) + '%' : '—';
  const fmtOpc = v => tiene(v) ? fmtMoney(Number(v)) : '—';
  if(compras.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="${colspan}">Todavía no hay ingresos registrados para este producto.</td></tr>`;
  }else{
    // Todos los ingresos: fecha anterior arriba y la más reciente abajo.
    tbody.innerHTML = compras.slice()
      .sort((a,b)=> new Date(a.fecha) - new Date(b.fecha))
      .map(c => {
        const precios = esManual
          ? `<td>${fmtOpc(c.precioDistribuidor)}</td>
        <td>${fmtDesc(c.descuento)}</td>
        <td>${fmtMoney(c.precioUnitario)}</td>
        <td>${fmtOpc(c.precioVenta)}</td>`
          : `<td>${fmtMoney(c.precioUnitario)}</td>`;
        return `
      <tr>
        <td>${fmtCompraFecha(c.fecha)}${comprasSinSubirSet.has(String(c.id)) ? ' <span class="badge badge-danger-soft" title="Solo existe en este dispositivo: los demás no lo ven">⏳ sin subir</span>' : ''}</td>
        <td>${escapeHtml(c.proveedor || '-')}</td>
        ${precios}
        <td>${c.cantidad}</td>
        <td style="white-space:pre-wrap; word-break:break-word; min-width:180px;">${c.observaciones ? escapeHtml(c.observaciones) : '-'}</td>
        <td><button class="btn-icon" title="Eliminar ingreso" data-delete-compra="${c.id}">🗑️</button></td>
      </tr>
    `;
      }).join('');
  }
  pintarBordeModal('modalCompraHistorial', '#805ad5');
  openModal('modalCompraHistorial');
}

// Historial de pagos por QR de una persona: ventana con cada venta donde esa
// persona cobró por QR. Muestra el número de la venta, fecha, código,
// producto, cuánto fue en QR y (si fue mixta) cuánto en efectivo, y el total.
function openQrHistorial(persona){
  const dia = ventaFilterDateKey();
  const ventas = _ordenarVentasAsc(db.ventas.filter(v => v.qrPersona === persona && qrMontoDeVenta(v) > 0 && (!dia || ventaFechaKey(v.fecha) === dia)));
  const baseNum = _ordenarVentasAsc(ventasFiltradas());
  const info = document.getElementById('histQrInfo');
  const tbody = document.querySelector('#histQrTable tbody');
  if(!info || !tbody) return;
  info.innerHTML = `📱 <strong>${escapeHtml(persona)}</strong> · <span style="font-size:12px;">Pagos por QR de ${ventas.length} venta${ventas.length === 1 ? '' : 's'}</span>`;
  if(ventas.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="7">${escapeHtml(persona)} no tiene pagos por QR registrados.</td></tr>`;
  }else{
    tbody.innerHTML = ventas.map(v => {
      const nro = baseNum.indexOf(v) + 1;
      const efCell = v.metodoPago === 'mixto' ? fmtMoney(efectivoMontoDeVenta(v)) : '-';
      return `
      <tr>
        <td>${nro}</td>
        <td>${fmtHistoryDate(v.fecha)}</td>
        <td><strong>${escapeHtml(v.codigo)}</strong></td>
        <td>${escapeHtml(v.nombre)}</td>
        <td><strong>${fmtMoney(qrMontoDeVenta(v))}</strong></td>
        <td>${efCell}</td>
        <td>${fmtMoney(v.total)}</td>
      </tr>`;
    }).join('');
  }
  const totalQr = ventas.reduce((s,v)=> s + qrMontoDeVenta(v), 0);
  const footer = document.getElementById('histQrFooter');
  if(footer){
    footer.innerHTML = `<td colspan="4" style="text-align:right; font-weight:700;">Total QR</td><td style="font-weight:800; color:var(--primary);">${fmtMoney(totalQr)}</td><td colspan="2"></td>`;
  }
  pintarBordeModal('modalQrHistorial', qrPersonaColor(persona));
  openModal('modalQrHistorial');
}

// Desde la ventana de características (pestaña Productos): abre la ventana de
// historial de ingresos del producto sin cambiar de pestaña.
function openProductIngresos(productId){
  const p = getProductoById(productId);
  if(!p) return;
  // Características queda DEBAJO (oculta): al cerrar el historial, o con "atrás",
  // se vuelve a Características en vez de salirse de todo.
  ocultarModalDebajo('modalProductoDetalle');
  openCompraHistorial(p.codigo);
}

// Borra UNA compra. Al borrarla se pregunta si el inventario se mantiene:
//   mantenerInventario = true  → el stock NO se toca.
//   mantenerInventario = false → la cantidad comprada se quita del stock.
function deleteCompra(id, mantenerInventario){
  const compra = db.compras.find(c => c.id === id);
  if(!compra) return;
  if(!mantenerInventario){
    const p = getProductoByCodigo(compra.codigo);
    if(p){
      p.stock = (p.stock || 0) - compra.cantidad;
      touchProducto(p);
      applyStockDelta(p, -compra.cantidad); // quita la cantidad también en la nube
    }
  }
  db.compras = db.compras.filter(c => c.id !== id);
  aplicarPreciosDeUltimosIngresos(); // si era el último, los precios vuelven al ingreso anterior
  comprasPendQuitar(id);
  marcarBorrado('compras', id); // el borrado viaja a los otros dispositivos
  deleteCompraDocs([id]); // y borra SU documento de la colección en la nube
  saveDB();
  renderCompras();
  renderInventario();
  renderProductos();
  // Si la ventana de historial estaba abierta, la refresca (o la cierra si el
  // producto se quedó sin ingresos).
  const histModal = document.getElementById('modalCompraHistorial');
  if(histModal && histModal.classList.contains('open')){
    if(db.compras.some(c => compraGrupoKey(c) === compraGrupoKey(compra))) openCompraHistorial(compraGrupoKey(compra));
    else closeModalById('modalCompraHistorial');
  }
  toast('Ingreso eliminado', 'success');
}

function vaciarHistorialCompras(){
  if(!esMaestro()){ toast('Solo la PC principal puede vaciar el historial de ingresos', 'error'); return; }
  if(!exigirIngresosActivos('vaciar el historial de ingresos')) return;
  ventaBorrarDialog('Vaciar historial de ingresos', '¿Vaciar todo el historial de ingresos?\n\n¿Mantener el inventario?\n• Sí = el inventario NO se modifica.\n• No = las cantidades se quitan del stock.',
    ()=> vaciarComprasConStock(false),
    ()=> vaciarComprasConStock(true));
}
function vaciarComprasConStock(quitarStock){
  if(quitarStock){
    db.compras.forEach(c => {
      const p = getProductoByCodigo(c.codigo);
      if(p){
        p.stock = (p.stock || 0) - c.cantidad;
        touchProducto(p);
        applyStockDelta(p, -c.cantidad); // quita la cantidad también en la nube
      }
    });
  }
  const idsBorrados = db.compras.map(c => c.id);
  idsBorrados.forEach(id => marcarBorrado('compras', id));
  db.compras = [];
  comprasPendGuardar(currentModo, []);
  deleteCompraDocs(idsBorrados); // vacía también la colección en la nube
  marcarVaciadoIngresosNube(); // los demás dispositivos quitan sus copias locales viejas
  saveDB();
  renderCompras();
  renderInventario();
  renderProductos();
  toast('Historial de ingresos vaciado', 'success');
}

// Borra SOLO los ingresos del día que se está viendo (Hoy, Ayer, Anteayer o la
// fecha elegida). Solo la PC principal. Pregunta si el stock se queda igual o
// si se quitan las cantidades de esos ingresos.
function borrarIngresosDelDia(){
  if(!esMaestro()){ toast('Solo la PC principal puede borrar ingresos', 'error'); return; }
  if(!exigirIngresosActivos('borrar ingresos')) return;
  if(compraDateFilter === 'todas'){
    toast('Primero elige un día (Hoy, Ayer, Anteayer o una fecha) para borrar sus ingresos', 'error');
    return;
  }
  const lista = comprasFiltradas();
  if(lista.length === 0){
    toast('No hay ingresos ' + comprasFilterLabel() + ' para borrar', 'warning');
    return;
  }
  const etiqueta = comprasFilterLabel();
  ventaBorrarDialog('Borrar ingresos ' + etiqueta,
    '¿Borrar los ' + lista.length + ' ingreso(s) ' + etiqueta + '?\n\n¿Mantener el inventario?\n• Sí = el inventario NO se modifica.\n• No = las cantidades de estos ingresos se quitan del stock.',
    ()=> borrarComprasDelDiaConStock(lista.map(c => c.id), false, etiqueta),
    ()=> borrarComprasDelDiaConStock(lista.map(c => c.id), true, etiqueta));
}
function borrarComprasDelDiaConStock(ids, quitarStock, etiqueta){
  const set = new Set(ids);
  const lista = db.compras.filter(c => set.has(c.id));
  if(quitarStock){
    lista.forEach(c => {
      const p = getProductoByCodigo(c.codigo);
      if(p){
        p.stock = (p.stock || 0) - c.cantidad;
        touchProducto(p);
        applyStockDelta(p, -c.cantidad); // quita la cantidad también en la nube
      }
    });
  }
  lista.forEach(c => marcarBorrado('compras', c.id));
  db.compras = db.compras.filter(c => !set.has(c.id));
  aplicarPreciosDeUltimosIngresos();
  comprasPendQuitar(Array.from(set));
  deleteCompraDocs(lista.map(c => c.id));
  saveDB();
  renderCompras();
  renderInventario();
  renderProductos();
  toast(lista.length + ' ingreso(s) ' + etiqueta + ' borrado(s)', 'success');
}

// Borra ingresos de hace más de 3 meses (el stock no se modifica).
function purgeComprasAntiguas(){
  if(!exigirIngresosActivos('borrar ingresos antiguos')) return;
  const corte = new Date();
  corte.setDate(corte.getDate() - 90);
  const corteKey = localDateKey(corte);
  const antes = db.compras.length;
  const idsBorrados = db.compras.filter(c => ventaFechaKey(c.fecha) < corteKey).map(c => c.id);
  db.compras = db.compras.filter(c => ventaFechaKey(c.fecha) >= corteKey);
  const borradas = antes - db.compras.length;
  if(idsBorrados.length){
    idsBorrados.forEach(id => marcarBorrado('compras', id));
    deleteCompraDocs(idsBorrados);
  }
  saveDB();
  renderCompras();
  if(borradas > 0) toast(`${borradas} ingreso(s) antiguo(s) eliminados`, 'success');
  else toast('No había ingresos antiguos que borrar', 'warning');
}

// Recordatorio semanal de respaldo para las compras (independiente del de ventas).
const COMPRA_EXPORT_PROMPT_KEY = 'stockferre_export_compra_prompt_v1';
function getLastCompraExportPrompt(){
  try{ return localStorage.getItem(COMPRA_EXPORT_PROMPT_KEY) || ''; }catch(e){ return ''; }
}
function markCompraExportPrompt(){
  try{ localStorage.setItem(COMPRA_EXPORT_PROMPT_KEY, dateKeyOffset(0)); }catch(e){}
}
function maybeShowCompraReminder(){
  const el = document.getElementById('exportCompraReminder');
  if(!el) return;
  const last = getLastCompraExportPrompt();
  if(last && new Date() - new Date(last) < EXPORT_PROMPT_DAYS * 86400000){
    el.style.display = 'none';
    return;
  }
  el.style.display = 'block';
  el.innerHTML = `
    <span>💾 Hace más de una semana que no haces un respaldo de los ingresos. Es recomendable exportarlos para que el registro no crezca demasiado.</span>
    <button class="btn btn-secondary btn-sm" id="btnCompraExportNow">📤 Exportar ahora</button>
    <button class="btn btn-secondary btn-sm" id="btnCompraDismiss">Omitir</button>
  `;
}

// Marca de un ingreso: la que se guardó en ese ingreso o, si es un ingreso
// antiguo (anterior a esta columna), la marca actual de su producto.
function marcaDeCompra(c){
  if(c && c.marca) return String(c.marca);
  const p = (c && c.productoId && db.productos.find(x => x.id === c.productoId)) ||
            (c && c.codigo ? getProductoByCodigo(c.codigo) : null);
  return (p && p.marca) ? String(p.marca) : '';
}

function exportComprasCSV(){
  if(db.compras.length === 0){
    toast('No hay ingresos para exportar', 'error');
    return;
  }
  const esManual = currentModo === 'manual';
  const tieneNum = v => v !== undefined && v !== null && v !== '' && !isNaN(Number(v));
  // Manuales: el Excel lleva también PRECIO DE VENTA (justo después del precio de compra).
  const header = ['FECHA','CODIGO','PRODUCTO','MARCA','PROVEEDOR','CANTIDAD','PRECIO DISTRIBUIDOR','DESCUENTO (%)','PRECIO DE COMPRA']
    .concat(esManual ? ['PRECIO DE VENTA'] : [])
    .concat(['TOTAL','METODO DE PAGO','OBSERVACIONES','MODO']);
  const types = ['text','text','text','text','text','number','number','number','number']
    .concat(esManual ? ['number'] : [])
    .concat(['number','text','text','text']);
  const modoTxt = MODO_LABELS[currentModo] || currentModo;
  const rows = db.compras.map(c => {
    const fila = [
      ventaFechaKey(c.fecha), c.codigo, c.nombre, marcaDeCompra(c), c.proveedor || '', Number(c.cantidad)||0,
      // Los ingresos viejos (antes del descuento) no tienen estos dos datos: se dejan en blanco.
      tieneNum(c.precioDistribuidor) ? Number(c.precioDistribuidor) : '',
      tieneNum(c.descuento) ? Number(c.descuento) : '',
      Number(c.precioUnitario)||0
    ];
    // Ingresos anteriores a este cambio no guardaron el precio de venta: en blanco, sin inventarlo.
    if(esManual) fila.push(tieneNum(c.precioVenta) ? Number(c.precioVenta) : '');
    return fila.concat([Number(c.total)||0, c.metodoPago, c.observaciones || '', modoTxt]);
  });
  downloadXLSX(`stockferre_ingresos_${boliviaDateKey()}.xlsx`, [{ name: 'Ingresos', header, rows, types }]);
  toast('Ingresos exportados a Excel', 'success');
}

// Importa compras desde un archivo Excel/CSV (un respaldo exportado antes).
// Se agregan como registros al historial de compras; NO modifica el stock
// (para no sumarlo dos veces si esa compra ya afectó el inventario).

// Convierte la fecha de una celda del archivo importado a "YYYY-MM-DD" (el
// formato que usa la app). Excel guarda las fechas como un número serial (días
// desde 1899-12-30): "8/8/2025" se guarda como 45876 y, sin convertir, la app
// la mostraría como un número raro. También acepta texto "8/8/2025" (d/m/a,
// el orden que se usa en Bolivia) y el timestamp ISO que exporta la app.
// Texto de fecha para Excel: "YYYY-MM-DD HH:mm" en hora de Bolivia (sin la "Z" de UTC,
// que en la noche mostraba el día siguiente). Las fechas de solo día pasan igual.
function fmtExcelFecha(iso){
  if(!iso) return '';
  if(/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if(isNaN(d.getTime())) return String(iso);
  const p = boliviaParts(d);
  return boliviaDateKey(d) + ' ' + String(p.h).padStart(2,'0') + ':' + String(p.mi).padStart(2,'0');
}
// Fecha de una venta importada → instante exacto, leyendo la hora como hora de Bolivia.
function fechaImportToStamp(raw){
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if(!s) return todayISO();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/.exec(s);
  if(m) return boliviaStamp(m[1], m[2]);
  if(/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(s)) return s;
  const k = fechaCeldaToISO(s);
  return /^\d{4}-\d{2}-\d{2}$/.test(k) ? boliviaStamp(k) : todayISO();
}
function fechaCeldaToISO(raw){
  const vacio = boliviaDateKey();
  if(raw === undefined || raw === null) return vacio;
  const s = String(raw).trim();
  if(!s) return vacio;
  // Ya es "YYYY-MM-DD" (solo fecha o timestamp con hora).
  if(/^\d{4}-\d{2}-\d{2}/.test(s)){
    if(/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    // "2026-10-05 21:30": sin zona horaria = hora de Bolivia → el día es el mismo.
    if(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)) return s.slice(0,10);
    const d = new Date(s);
    return isNaN(d.getTime()) ? s.slice(0,10) : (localDateKey(d) || s.slice(0,10));
  }
  // Número serial de Excel (una fecha guardada como número).
  if(/^\d+(\.\d+)?$/.test(s)){
    const n = Number(s);
    if(n >= 1 && n < 2958465){ // rango de fechas válidas de Excel
      const d = new Date(Math.round((n - 25569) * 86400000));
      if(!isNaN(d.getTime())){
        const y = d.getUTCFullYear();
        const mo = String(d.getUTCMonth()+1).padStart(2,'0');
        const da = String(d.getUTCDate()).padStart(2,'0');
        return y + '-' + mo + '-' + da;
      }
    }
  }
  // Texto "8/8/2025", "8-8-2025" o "8.8.2025" → día/mes/año.
  const md = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$/.exec(s);
  if(md){
    let d = Number(md[1]), mo = Number(md[2]), y = Number(md[3]);
    if(y < 100) y += 2000;
    if(mo >= 1 && mo <= 12 && d >= 1 && d <= 31){
      try{
        const dt = new Date(y, mo-1, d);
        if(dt.getFullYear() === y && dt.getMonth() === mo-1 && dt.getDate() === d){
          return y + '-' + String(mo).padStart(2,'0') + '-' + String(d).padStart(2,'0');
        }
      }catch(e){}
    }
  }
  return s;
}

// Fecha corta de la pestaña Ingresos: "d/m/aaaa" sin ceros a la izquierda,
// tal como se escribe la fecha en Excel ("8/8/2025"). No muestra la hora.
function fmtCompraFecha(iso){
  const k = ventaFechaKey(iso);
  if(/^\d{4}-\d{2}-\d{2}$/.test(k || '')){
    const p = k.split('-');
    return Number(p[2]) + '/' + Number(p[1]) + '/' + p[0];
  }
  try{
    const p = boliviaParts(new Date(iso));
    return p.d + '/' + p.m + '/' + p.y;
  }catch(e){ return ''; }
}

// Muestra la observación recortada en la lista de Ingresos ("CAMBIO DE PREC...")
// para que se vea de un vistazo; la completa se ve al abrir el producto.
function obsPreview(s){
  s = String(s || '').replace(/\s+/g, ' ').trim();
  if(!s) return '';
  return s.length > 20 ? s.slice(0, 20).trimEnd() + '...' : s;
}

function importComprasCSV(file){
  if(!exigirIngresosActivos('importar ingresos')) return;
  readTableFile(file, (rowsIn)=>{
    const nFilas = Math.max(0, ((rowsIn && rowsIn.length) || 0) - 1);
    confirmDialog('Confirmar importación de ingresos',
      'El archivo "' + (file && file.name ? file.name : 'ingresos') + '" trae ' + nFilas +
      ' fila(s). Nada se guarda hasta que aceptes. ¿Continuar con la importación?',
      ()=>{ ((rows)=>{
    try{
      const headers = rows[0].map(normalizeHeader);
      const idx = {
        fecha: headers.indexOf('FECHA'),
        codigo: headers.indexOf('CODIGO'),
        nombre: headers.findIndex(h => h.includes('PRODUCTO') || h.includes('DESCRIPCION')),
        proveedor: headers.indexOf('PROVEEDOR'),
        cantidad: headers.indexOf('CANTIDAD'),
        // Las tres columnas del ingreso, cada una por su propio encabezado:
        precioDistribuidor: headers.findIndex(h => h.includes('DISTRIBUIDOR')),
        descuento: headers.findIndex(h => h.includes('DESCUENTO')),
        precioCompra: headers.findIndex(h => h.includes('PRECIO') && h.includes('COMPRA') && !h.includes('DISTRIBUIDOR')),
        // Archivos viejos: una sola columna "PRECIO UNITARIO" (= precio de compra).
        precioUnitario: headers.findIndex(h => h.includes('PRECIO') && h.includes('UNITARIO')),
        total: headers.indexOf('TOTAL'),
        metodoPago: headers.findIndex(h => h.includes('PAGO')),
        observaciones: headers.findIndex(h => h.includes('OBSERVACION') || h.includes('NOTA')),
        modo: headers.indexOf('MODO'),
        // Opcionales, para crear productos nuevos con más datos
        marca: headers.indexOf('MARCA'),
        precioVenta: headers.findIndex(h => h.includes('PRECIO') && h.includes('VENTA'))
      };
      const hayPrecio = idx.total > -1 || idx.precioCompra > -1 || idx.precioUnitario > -1 || idx.precioDistribuidor > -1;
      if(idx.codigo === -1 || idx.nombre === -1 || !hayPrecio){
        toast('El archivo debe tener al menos columnas CODIGO, PRODUCTO y TOTAL (o PRECIO DE COMPRA)', 'error');
        return;
      }
      const vacia = v => v === undefined || v === null || String(v).trim() === '';
      const r2 = n => Math.round(n * 100) / 100;
      const modoDeTexto = t => {
        const s = normalizeHeader(t);
        if(!s) return '';
        if(s.includes('MANUAL')) return 'manual';
        if(s.includes('ELECTRIC')) return 'electrico';
        if(s.includes('INVITADO')) return 'invitado';
        return '';
      };
      // ¿Es un ingreso REAL (suma stock y crea los productos que falten) o solo
      // restaurar el historial de un respaldo (no toca el stock)?
      const sumarStock = confirm(
        'IMPORTAR INGRESOS\n\n' +
        'Aceptar → ingreso real: suma la cantidad al STOCK y crea como productos NUEVOS los que no existan.\n\n' +
        'Cancelar → solo guarda el historial de ingresos (respaldo): no cambia el stock ni crea productos.'
      );
      let importadas = 0, otroModo = 0, creados = 0, sinCodigo = 0;
      const nuevasCompras = [];
      const stockPorProducto = new Map(); // id -> { p, delta, nuevo }
      for(let i = 1; i < rows.length; i++){
        const r = rows[i];
        const nombre = String(r[idx.nombre] || '').trim();
        if(!nombre) continue;

        // Un ingreso exportado desde OTRO dueño (Manuales/Eléctricas) no se
        // mezcla aquí: la columna MODO lo identifica y esa fila se omite.
        if(idx.modo > -1){
          const mFila = modoDeTexto(r[idx.modo]);
          if(mFila && mFila !== currentModo){ otroModo++; continue; }
        }

        const cantidad = idx.cantidad > -1 ? (parseFloat(String(r[idx.cantidad]).replace(',','.')) || 1) : 1;

        // --- Precio distribuidor / descuento / precio de compra ---
        const celDist = idx.precioDistribuidor > -1 ? r[idx.precioDistribuidor] : undefined;
        const celDesc = idx.descuento > -1 ? r[idx.descuento] : undefined;
        const celCompra = idx.precioCompra > -1 ? r[idx.precioCompra] : (idx.precioUnitario > -1 ? r[idx.precioUnitario] : undefined);
        const celTotal = idx.total > -1 ? r[idx.total] : undefined;
        let dist = vacia(celDist) ? NaN : parsePrecio(celDist);
        let compra = vacia(celCompra) ? NaN : parsePrecio(celCompra);
        let desc = NaN;
        if(!vacia(celDesc)){
          const txt = String(celDesc).trim();
          desc = parsePrecio(txt.replace('%', ''));
          // Excel guarda 40% como 0,4: si cuadra con los precios, se pasa a 40.
          if(!txt.includes('%') && desc > 0 && desc <= 1 && dist > 0 && compra >= 0){
            const derivado = (1 - compra / dist) * 100;
            if(Math.abs(derivado - desc * 100) < 0.5) desc = desc * 100;
          }else if(!txt.includes('%') && desc > 0 && desc < 1 && isNaN(compra)){
            desc = desc * 100; // sin precio de compra para comprobar: una fracción (0,25) es un porcentaje de Excel (25%)
          }
        }
        if(!isNaN(dist) && !isNaN(desc) && isNaN(compra)){
          compra = r2(dist * (1 - Math.min(Math.max(desc, 0), 100) / 100));   // distribuidor + descuento → compra
        }else if(!isNaN(dist) && !isNaN(compra) && isNaN(desc)){
          desc = dist > 0 ? r2((1 - compra / dist) * 100) : 0;                 // distribuidor + compra → descuento
        }else if(isNaN(dist) && !isNaN(compra)){
          dist = compra; if(isNaN(desc)) desc = 0;                             // archivo viejo: solo precio de compra
        }else if(!isNaN(dist) && isNaN(compra) && isNaN(desc)){
          compra = dist; desc = 0;                                             // solo distribuidor
        }
        let total = vacia(celTotal) ? NaN : parsePrecio(celTotal);
        if(isNaN(compra)){
          // Sin ninguna columna de precio: se saca del total.
          compra = !isNaN(total) && cantidad > 0 ? r2(total / cantidad) : 0;
          if(isNaN(dist)) dist = compra;
          if(isNaN(desc)) desc = 0;
        }
        if(isNaN(total)) total = r2(compra * cantidad);
        if(isNaN(desc)) desc = 0;
        if(desc < 0) desc = 0;
        if(desc > 100) desc = 100;

        let codigo = String(r[idx.codigo] || '').trim();
        // El producto se identifica ÚNICAMENTE por su código.
        let p = codigo ? getProductoPorCodigo(codigo) : null;
        let esProductoNuevo = false;
        if(!p && sumarStock){
          // Producto que no existe en ESTE dueño (Manuales o Eléctricas): se crea
          // como producto nuevo, con su fecha de primer registro.
          if(!codigo){ sinCodigo++; continue; }
          p = {
            id: uid('producto'),
            codigo,
            nombre,
            marca: idx.marca > -1 ? String(r[idx.marca] || '').trim() : '',
            categoria: '',
            codigoBarras: '',
            precioCompra: compra,
            precioDistribuidor: dist,
            descuento: desc,
            precioMarca: 0,
            precioVenta: idx.precioVenta > -1 ? parsePrecio(r[idx.precioVenta]) : 0,
            stock: 0,
            stockMin: 0,
            fechaCreacion: todayISO(),
            fechaRegistro: todayISO(),
            _updatedAt: Date.now()
          };
          db.productos.push(p);
          syncProductoDoc(p, undefined, { crear: true });
          esProductoNuevo = true;
          creados++;
        }
        codigo = p ? p.codigo : (codigo || 'OTRO');
        const proveedor = idx.proveedor > -1 ? String(r[idx.proveedor] || '').trim() : '';
        const observaciones = idx.observaciones > -1 ? String(r[idx.observaciones] || '').trim() : '';
        const marcaFila = idx.marca > -1 ? String(r[idx.marca] === undefined || r[idx.marca] === null ? '' : r[idx.marca]).trim() : '';
        const compraNueva = {
          id: uid('compra'),
          codigo,
          nombre,
          cantidad,
          precioUnitario: compra,          // PRECIO DE COMPRA
          total,
          metodoPago: idx.metodoPago > -1 ? (String(r[idx.metodoPago]||'').toLowerCase().includes('qr') ? 'qr' : 'efectivo') : 'efectivo',
          fecha: idx.fecha > -1 ? fechaCeldaToISO(r[idx.fecha]) : boliviaDateKey(),
          proveedor,
          observaciones,
          productoId: p ? p.id : null
        };
        // PRECIO DISTRIBUIDOR y DESCUENTO (%) solo se guardan si el Excel realmente los traía
        // en esa fila. Un ingreso antiguo (celdas vacías) queda sin ellos y el historial
        // muestra "—": no se inventa "distribuidor = compra, 0 %".
        // MARCA del Excel: se guarda en el ingreso (o, si la fila no la trae, la del producto).
        const marcaIngreso = marcaFila || (p && p.marca) || '';
        if(marcaIngreso) compraNueva.marca = marcaIngreso;
        if(!vacia(celDist) || !vacia(celDesc)){
          compraNueva.precioDistribuidor = dist;
          compraNueva.descuento = desc;
        }
        // Manuales: columna PRECIO DE VENTA del Excel (si viene). Si la fila no la
        // trae, no se inventa; si el producto es nuevo, ya se creó con ese precio.
        if(currentModo === 'manual' && idx.precioVenta > -1 && !vacia(r[idx.precioVenta])){
          const pv = parsePrecio(r[idx.precioVenta]);
          if(!isNaN(pv)) compraNueva.precioVenta = pv;
        }
        db.compras.push(compraNueva);
        nuevasCompras.push(compraNueva);
        importadas++;
        if(sumarStock && p){
          // Suma al stock (producto nuevo o existente). El distintivo NUEVO solo lo
          // lleva el producto recién creado; un existente nunca se vuelve a marcar.
          // Producto que YA existía: si el Excel trae MARCA, se completa si estaba
          // vacía (o se cambia solo desde la PC principal, igual que en el formulario).
          let marcaCambio = false;
          if(!esProductoNuevo && marcaFila && marcaFila !== (p.marca || '') && (!p.marca || esMaestro())){
            p.marca = marcaFila;
            marcaCambio = true;
          }
          p.stock = (Number(p.stock) || 0) + cantidad;
          touchProducto(p);
          if(marcaCambio) syncProductoDoc(p);
          logInventarioHistorial(p, cantidad, 'compra');
          const e = stockPorProducto.get(p.id) || { p, delta: 0, nuevo: false };
          e.delta += cantidad;
          e.nuevo = e.nuevo || esProductoNuevo;
          stockPorProducto.set(p.id, e);
        }
      }
      db.compras.sort((a,b)=> new Date(b.fecha) - new Date(a.fecha));
      aplicarPreciosDeUltimosIngresos(); // precios del producto = último ingreso
      syncCompraDocs(nuevasCompras, currentModo); // cada ingreso, a su documento en la nube
      saveDB();
      // Stock en la nube: incremento atómico por producto (no pisa a otros dispositivos).
      stockPorProducto.forEach(e => applyStockDelta(e.p, e.delta, undefined, { crear: e.nuevo }));
      updateSidebarProductCount();
      renderCompras();
      renderProductos();
      renderInventario();
      let msg = sumarStock
        ? `Ingresos importados: ${importadas} · productos nuevos creados: ${creados} · stock actualizado`
        : `Ingresos importados: ${importadas} (solo historial: no se modificó el stock)`;
      if(sinCodigo) msg += ` · ${sinCodigo} fila(s) omitida(s) por no tener código`;
      if(otroModo) msg += ` · ${otroModo} fila(s) omitida(s) por ser de otro dueño`;
      toast(msg, (otroModo || sinCodigo) && !importadas ? 'warning' : 'success');
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo Excel/CSV. Verifica el formato.', 'error');
    }
      })(rowsIn); });
  });
}

/* -------------------------------------------------------------------------
   4g. FINANZAS: ESTADO FINANCIERO / RETIROS / DEUDAS (solo dueño)
   ------------------------------------------------------------------------- */

// Capital del negocio = suma de (stock × precio de compra) de cada producto.
function capitalEnProductos(){
  return db.productos.reduce((sum, p) => sum + ((p.stock || 0) * (parseFloat(p.precioCompra) || 0)), 0);
}

function renderFinanzas(){
  const capEl = document.getElementById('finCapital');
  const cajaEl = document.getElementById('finCaja');
  const totEl = document.getElementById('finTotal');
  const deudaEl = document.getElementById('finDeuda');
  if(!capEl || !cajaEl || !totEl) return;
  const capital = capitalEnProductos();
  const caja = Number(db.finanzas.caja) || 0;
  capEl.textContent = fmtMoney(capital);
  cajaEl.textContent = fmtMoney(caja);
  totEl.textContent = fmtMoney(capital + caja);
  if(deudaEl) deudaEl.textContent = fmtMoney(deudaPendienteTotal());
}

function openEditarCajaModal(){
  document.getElementById('cajaMonto').value = Number(db.finanzas.caja) || 0;
  openModal('modalEditarCaja');
}

function handleEditarCajaSubmit(e){
  e.preventDefault();
  const monto = parseFloat(document.getElementById('cajaMonto').value);
  if(isNaN(monto) || monto < 0){ toast('Ingresa un monto válido', 'error'); return; }
  db.finanzas = db.finanzas || {};
  db.finanzas.caja = monto;
  saveDB();
  renderFinanzas();
  closeAllModals();
  toast('Efectivo actualizado', 'success');
}

function exportFinanzasCSV(){
  const capital = capitalEnProductos();
  const caja = Number(db.finanzas.caja) || 0;
  const header = ['FECHA','CONCEPTO','MONTO'];
  const types = ['text','text','number'];
  const rows = [
    [fmtExcelFecha(todayISO()), 'Capital en productos (stock x precio de compra)', capital],
    [fmtExcelFecha(todayISO()), 'Efectivo actual', caja],
    [fmtExcelFecha(todayISO()), 'Deuda pendiente (deudas - pagos)', deudaPendienteTotal()],
    [fmtExcelFecha(todayISO()), 'Patrimonio total (productos + efectivo)', capital + caja]
  ];
  downloadXLSX(`stockferre_finanzas_${boliviaDateKey()}.xlsx`, [{ name: 'Finanzas', header, rows, types }]);
  toast('Estado financiero exportado a Excel', 'success');
}

/* ---------- RETIROS DE DINERO ---------- */
// La fecha del retiro se recuerda por modo (como en Compras) hasta que la cambien.
const RETIRO_FECHA_KEY = 'stockferre_retiro_fecha_v1_';
function getLastRetiroFecha(){
  try{
    const val = localStorage.getItem(RETIRO_FECHA_KEY + currentModo);
    return /^\d{4}-\d{2}-\d{2}$/.test(val) ? val : dateKeyOffset(0);
  }catch(e){ return dateKeyOffset(0); }
}
function setLastRetiroFecha(dateStr){
  try{ localStorage.setItem(RETIRO_FECHA_KEY + currentModo, dateStr || ''); }catch(e){}
}

// Filtro por mes en la vista de retiros: '' = todas, 'YYYY-MM' = ese mes.
let retiroMesFilter = '';
function retirosFiltrados(){
  const list = (db.finanzas.retiros || []).slice()
    .sort((a,b)=> new Date(b.fecha || 0) - new Date(a.fecha || 0));
  if(!retiroMesFilter) return list;
  return list.filter(r => (r.fecha || '').slice(0,7) === retiroMesFilter);
}
function syncRetiroMesFilter(){
  const el = document.getElementById('retirosMes');
  if(!el) return;
  const meses = [...new Set((db.finanzas.retiros || []).map(r => (r.fecha || '').slice(0,7)).filter(Boolean))].sort().reverse();
  let html = '<option value="">Todas las fechas</option>';
  meses.forEach(m => {
    const [y, mo] = m.split('-').map(Number);
    const nombre = new Date(y, mo-1, 1).toLocaleString('es', { month:'long' });
    const label = nombre.charAt(0).toUpperCase() + nombre.slice(1) + ' ' + y;
    html += `<option value="${m}" ${m === retiroMesFilter ? 'selected' : ''}>${label}</option>`;
  });
  el.innerHTML = html;
}

function renderRetiros(){
  const tbody = document.querySelector('#retirosTable tbody');
  const summary = document.getElementById('retirosSummary');
  if(!tbody || !summary) return;
  const list = retirosFiltrados();
  syncRetiroMesFilter();
  if(list.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="5">${retiroMesFilter ? 'No hay pagos en este mes.' : 'Todavía no registraste ningún pago.'}</td></tr>`;
    summary.textContent = '0 pagos';
    return;
  }
  tbody.innerHTML = list.map(r => `
    <tr>
      <td>${fmtDateShort(r.fecha)}</td>
      <td>${retiroMarca(r) ? `<strong>${escapeHtml(retiroMarca(r))}</strong>` : '-'}</td>
      <td><strong class="stock-negative">-${fmtMoney(r.monto)}</strong></td>
      <td>${escapeHtml(r.obs || '-')}</td>
      <td>
        <button class="btn-icon" title="Editar" data-edit-retiro="${r.id}">✏️</button>
        <button class="btn-icon" title="Eliminar" data-delete-retiro="${r.id}">🗑️</button>
      </td>
    </tr>
  `).join('');
  const total = list.reduce((s, r) => s + r.monto, 0);
  summary.textContent = `${list.length} pago${list.length === 1 ? '' : 's'} · total pagado ${fmtMoney(total)}`;
}

// Cuánto se ha pagado (en retiros) de la deuda de una marca.
function retirosPagadosMarca(marca){
  const key = normalize(marca);
  if(!key) return 0;
  return (db.finanzas.retiros || []).reduce((s, r) => normalize(retiroMarca(r)) === key ? s + r.monto : s, 0);
}

// Deuda total, pagado y saldo pendiente de cada marca: { marca: {deuda, pagado, saldo} }.
function deudaSaldos(){
  const res = {};
  (db.finanzas.deudas || []).forEach(d => {
    const m = String(d.marca || 'Otra').trim() || 'Otra';
    res[m] = res[m] || { deuda: 0, pagado: 0, saldo: 0 };
    res[m].deuda += d.monto;
  });
  Object.keys(res).forEach(m => {
    res[m].pagado = retirosPagadosMarca(m);
    res[m].saldo = res[m].deuda - res[m].pagado;
  });
  return res;
}

// Deuda total que queda por pagar (solo saldos positivos).
function deudaPendienteTotal(){
  const res = deudaSaldos();
  return Object.values(res).reduce((s, v) => s + (v.saldo > 0 ? v.saldo : 0), 0);
}

function openRetiroModal(retiro){
  document.getElementById('retiroModalTitle').textContent = retiro ? '✏️ Editar pago' : '➖ Nuevo pago';
  document.getElementById('rId').value = retiro ? retiro.id : '';
  document.getElementById('rMonto').value = retiro ? retiro.monto : '';
  document.getElementById('rFecha').value = retiro ? (retiro.fecha ? localDateKey(new Date(retiro.fecha)) : getLastRetiroFecha()) : getLastRetiroFecha();
  document.getElementById('rObs').value = retiro ? (retiro.obs || '') : '';
  const marca = retiro ? retiroMarca(retiro) : '';
  rebuildMarcaSelect('rMarca', marca, ['Salarios']);
  syncNuevaMarcaRow(document.getElementById('rMarca'), document.getElementById('rNuevaMarca'), document.getElementById('rNuevaMarcaRow'));
  openModal('modalRetiro');
}

function handleRetiroSubmit(e){
  e.preventDefault();
  const id = document.getElementById('rId').value;
  const monto = parseFloat(document.getElementById('rMonto').value);
  const obs = document.getElementById('rObs').value.trim();
  const marcaSel = document.getElementById('rMarca').value;
  const nuevaMarca = document.getElementById('rNuevaMarca').value.trim();
  const marca = marcaSel === '__nueva__' ? nuevaMarca : marcaSel;
  if(marcaSel === '__nueva__' && !marca){ toast('Escribe el nombre de la nueva marca', 'error'); return; }
  if(isNaN(monto) || monto <= 0){ toast('Ingresa un monto válido', 'error'); return; }
  const fechaElegida = document.getElementById('rFecha').value;
  setLastRetiroFecha(fechaElegida);

  db.finanzas = db.finanzas || {};
  db.finanzas.retiros = db.finanzas.retiros || [];
  db.finanzas.caja = Number(db.finanzas.caja) || 0;

  if(id){
    const r = db.finanzas.retiros.find(x => x.id === id);
    if(!r) return;
    const dif = monto - r.monto;
    r.monto = monto;
    r.obs = obs;
    r.marca = marca;
    r.fecha = compraFechaFromInput(fechaElegida);
    db.finanzas.caja -= dif;
  }else{
    db.finanzas.retiros.unshift({
      id: uid('retiro'),
      monto,
      obs,
      marca,
      fecha: compraFechaFromInput(fechaElegida)
    });
    db.finanzas.caja -= monto;
  }
  saveDB();
  renderRetiros();
  renderDeudas();
  renderFinanzas();
  closeAllModals();
  toast('Pago guardado', 'success');
}

function deleteRetiro(id){
  confirmDialog('Eliminar pago', '¿Eliminar este pago? El monto volverá al efectivo actual y a la deuda de su marca.', ()=>{
    const r = db.finanzas.retiros.find(x => x.id === id);
    if(!r) return;
    db.finanzas.caja = (Number(db.finanzas.caja) || 0) + r.monto;
    db.finanzas.retiros = db.finanzas.retiros.filter(x => x.id !== id);
    marcarBorrado('retiros', id); // el borrado viaja a los otros dispositivos
    saveDB();
    renderRetiros();
    renderDeudas();
    renderFinanzas();
    toast('Pago eliminado', 'success');
  });
}

function exportRetirosCSV(){
  const list = db.finanzas.retiros || [];
  if(list.length === 0){ toast('No hay pagos para exportar', 'error'); return; }
  const header = ['FECHA','MONTO','MARCA','OBSERVACION'];
  const types = ['text','number','text','text'];
  const rows = list.map(r => [fmtExcelFecha(r.fecha), Number(r.monto)||0, retiroMarca(r), r.obs || '']);
  downloadXLSX(`stockferre_pagos_${boliviaDateKey()}.xlsx`, [{ name: 'Pagos', header, rows, types }]);
  toast('Pagos exportados a Excel', 'success');
}

/* ---------- DEUDAS ---------- */
const DEUDA_FECHA_KEY = 'stockferre_deuda_fecha_v1_';
function getLastDeudaFecha(){
  try{
    const val = localStorage.getItem(DEUDA_FECHA_KEY + currentModo);
    return /^\d{4}-\d{2}-\d{2}$/.test(val) ? val : dateKeyOffset(0);
  }catch(e){ return dateKeyOffset(0); }
}
function setLastDeudaFecha(dateStr){
  try{ localStorage.setItem(DEUDA_FECHA_KEY + currentModo, dateStr || ''); }catch(e){}
}

// Marcas que siempre aparecen preseleccionadas en deudas y pagos.
const MARCAS_PREDEFINIDAS = ['Ingco','Truper','Dyllu'];

// Marca de un retiro para vincularlo a su deuda.
function retiroMarca(r){
  if(r && r.marca && String(r.marca).trim()) return String(r.marca).trim();
  const obs = String(r && r.obs || '').trim();
  const m = obs.match(/^pago\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

// Todas las marcas en uso (deudas + pagos), con las preseleccionadas primero.
function marcasExistentes(){
  const set = new Set();
  MARCAS_PREDEFINIDAS.forEach(m => set.add(m));
  (db.finanzas.deudas || []).forEach(d => { if(d.marca) set.add(String(d.marca).trim()); });
  (db.finanzas.retiros || []).forEach(r => { const m = retiroMarca(r); if(m && m !== 'Salarios') set.add(m); });
  return [...set];
}

// Llena el select de marca de un modal. 'valorActual' deja preseleccionada la
// marca al editar, y la opción "__nueva__" permite añadir una marca nueva.
function rebuildMarcaSelect(selectId, valorActual, extraOptions){
  const el = document.getElementById(selectId);
  if(!el) return;
  const set = new Set();
  marcasExistentes().forEach(m => set.add(m));
  (extraOptions || []).forEach(m => { if(m) set.add(m); });
  const marcas = [...set].sort((a,b)=> {
    const ia = MARCAS_PREDEFINIDAS.indexOf(a), ib = MARCAS_PREDEFINIDAS.indexOf(b);
    if(ia !== -1 && ib !== -1) return ia - ib;
    if(ia !== -1) return -1;
    if(ib !== -1) return 1;
    return a.localeCompare(b, 'es');
  });
  let html = marcas.map(m => `<option value="${escapeHtml(m)}" ${m === valorActual ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('');
  html += '<option value="__nueva__">➕ Añadir nueva marca...</option>';
  el.innerHTML = html;
}

// Revela el campo de "Nueva marca" cuando se elige esa opción en un select.
function syncNuevaMarcaRow(selectEl, inputEl, rowEl){
  if(!selectEl || !inputEl || !rowEl) return;
  if(selectEl.value === '__nueva__'){
    rowEl.style.display = 'block';
    inputEl.focus();
  }else{
    rowEl.style.display = 'none';
    inputEl.value = '';
  }
}

// Filtro por mes en la vista de deudas: '' = todas, 'YYYY-MM' = ese mes.
let deudaMesFilter = '';
function deudasFiltradas(){
  const deudas = (db.finanzas.deudas || []).slice()
    .sort((a,b)=> new Date(b.fecha || 0) - new Date(a.fecha || 0));
  if(!deudaMesFilter) return deudas;
  return deudas.filter(d => (d.fecha || '').slice(0,7) === deudaMesFilter);
}
function syncDeudaMesFilter(){
  const el = document.getElementById('deudasMes');
  if(!el) return;
  const meses = [...new Set((db.finanzas.deudas || []).map(d => (d.fecha || '').slice(0,7)).filter(Boolean))].sort().reverse();
  let html = '<option value="">Todas las fechas</option>';
  meses.forEach(m => {
    const [y, mo] = m.split('-').map(Number);
    const nombre = new Date(y, mo-1, 1).toLocaleString('es', { month:'long' });
    const label = nombre.charAt(0).toUpperCase() + nombre.slice(1) + ' ' + y;
    html += `<option value="${m}" ${m === deudaMesFilter ? 'selected' : ''}>${label}</option>`;
  });
  el.innerHTML = html;
}

function renderDeudas(){
  const groups = document.getElementById('deudasGroups');
  const totalEl = document.getElementById('deudasTotal');
  if(!groups || !totalEl) return;
  const deudas = deudasFiltradas();
  syncDeudaMesFilter();

  const saldos = deudaSaldos();
  const sumDeuda = Object.values(saldos).reduce((s,v)=> s + v.deuda, 0);
  const sumPagado = Object.values(saldos).reduce((s,v)=> s + v.pagado, 0);
  const sumSaldo = Object.values(saldos).reduce((s,v)=> s + v.saldo, 0);

  if((db.finanzas.deudas || []).length === 0){
    groups.innerHTML = `<p class="hint">Todavía no registraste ninguna deuda. Al registrar una deuda, aparece su opción de "Pago" en los retiros.</p>`;
    totalEl.textContent = `Deudas: ${fmtMoney(0)} · Pagado: ${fmtMoney(0)} · Saldo: ${fmtMoney(0)}`;
    return;
  }
  if(deudas.length === 0){
    groups.innerHTML = `<p class="hint">No hay deudas en este mes.</p>`;
    totalEl.textContent = `Deudas: ${fmtMoney(sumDeuda)} · Pagado: ${fmtMoney(sumPagado)} · Saldo: ${fmtMoney(sumSaldo)}`;
    return;
  }

  const grupos = {};
  deudas.forEach(d => {
    const m = String(d.marca || 'Otra').trim() || 'Otra';
    (grupos[m] = grupos[m] || []).push(d);
  });
  const marcas = Object.keys(grupos).sort((a,b)=> a.localeCompare(b, 'es'));

  groups.innerHTML = marcas.map(marca => {
    const items = grupos[marca];
    const sd = saldos[marca] || { deuda: 0, pagado: 0, saldo: 0 };
    return `
    <div class="deuda-group">
      <div class="deuda-group-header">
        <div>
          <h3>🏷️ ${escapeHtml(marca)}</h3>
          <small class="hint">Deuda ${fmtMoney(sd.deuda)} · Pagado ${fmtMoney(sd.pagado)} · Saldo pendiente <strong>${fmtMoney(sd.saldo)}</strong>${sd.saldo <= 0 ? ' ✓' : ''}</small>
        </div>
        <strong>${fmtMoney(sd.saldo)}</strong>
      </div>
      <div class="table-wrap" style="box-shadow:none; border-radius:0;">
        <table class="table" style="min-width:0;">
          <thead><tr><th>Fecha</th><th>Vencimiento</th><th>Monto</th><th>Observación</th><th>Acciones</th></tr></thead>
          <tbody>
            ${items.map(d => `
              <tr>
                <td>${fmtDateShort(d.fecha)}</td>
                <td>${escapeHtml(d.vencimiento || '-')}</td>
                <td><strong>${fmtMoney(d.monto)}</strong></td>
                <td>${escapeHtml(d.obs || '-')}</td>
                <td>
                  <button class="btn-icon" title="Editar" data-edit-deuda="${d.id}">✏️</button>
                  <button class="btn-icon" title="Eliminar" data-delete-deuda="${d.id}">🗑️</button>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>`;
  }).join('');

  totalEl.textContent = `Deudas: ${fmtMoney(sumDeuda)} · Pagado: ${fmtMoney(sumPagado)} · Saldo: ${fmtMoney(sumSaldo)}`;
}

function openDeudaModal(deuda){
  document.getElementById('deudaModalTitle').textContent = deuda ? '✏️ Editar deuda' : '➕ Nueva deuda';
  document.getElementById('dId').value = deuda ? deuda.id : '';
  document.getElementById('dMonto').value = deuda ? deuda.monto : '';
  document.getElementById('dFecha').value = deuda ? (deuda.fecha ? localDateKey(new Date(deuda.fecha)) : getLastDeudaFecha()) : getLastDeudaFecha();
  document.getElementById('dVencimiento').value = deuda ? (deuda.vencimiento || '') : '';
  document.getElementById('dObs').value = deuda ? (deuda.obs || '') : '';
  const marca = deuda ? (deuda.marca || '') : '';
  rebuildMarcaSelect('dMarca', marca, []);
  syncNuevaMarcaRow(document.getElementById('dMarca'), document.getElementById('dNuevaMarca'), document.getElementById('dNuevaMarcaRow'));
  openModal('modalDeuda');
}

function handleDeudaSubmit(e){
  e.preventDefault();
  const id = document.getElementById('dId').value;
  const marcaSel = document.getElementById('dMarca').value;
  const nuevaMarca = document.getElementById('dNuevaMarca').value.trim();
  const marca = marcaSel === '__nueva__' ? nuevaMarca : marcaSel;
  const monto = parseFloat(document.getElementById('dMonto').value);
  const obs = document.getElementById('dObs').value.trim();
  const vencimiento = document.getElementById('dVencimiento').value;
  if(!marca){ toast('Ingresa la marca', 'error'); return; }
  if(isNaN(monto) || monto <= 0){ toast('Ingresa un monto válido', 'error'); return; }
  const fechaElegida = document.getElementById('dFecha').value;
  setLastDeudaFecha(fechaElegida);

  db.finanzas = db.finanzas || {};
  db.finanzas.deudas = db.finanzas.deudas || [];

  if(id){
    const d = db.finanzas.deudas.find(x => x.id === id);
    if(!d) return;
    d.marca = marca;
    d.monto = monto;
    d.obs = obs;
    d.fecha = compraFechaFromInput(fechaElegida);
    d.vencimiento = vencimiento;
  }else{
    db.finanzas.deudas.unshift({
      id: uid('deuda'),
      marca,
      monto,
      obs,
      fecha: compraFechaFromInput(fechaElegida),
      vencimiento,
      registradoEn: todayISO()
    });
  }
  saveDB();
  renderDeudas();
  closeAllModals();
  toast('Deuda guardada', 'success');
}

function deleteDeuda(id){
  confirmDialog('Eliminar deuda', '¿Eliminar esta deuda?', ()=>{
    db.finanzas.deudas = db.finanzas.deudas.filter(x => x.id !== id);
    marcarBorrado('deudas', id); // el borrado viaja a los otros dispositivos
    saveDB();
    renderDeudas();
    toast('Deuda eliminada', 'success');
  });
}

function exportDeudasCSV(){
  const list = db.finanzas.deudas || [];
  if(list.length === 0){ toast('No hay deudas para exportar', 'error'); return; }
  const header = ['FECHA','MARCA','MONTO','VENCIMIENTO','OBSERVACION'];
  const types = ['text','text','number','text','text'];
  const rows = list.map(d => [fmtExcelFecha(d.fecha), d.marca || '', Number(d.monto)||0, d.vencimiento || '', d.obs || '']);
  downloadXLSX(`stockferre_deudas_${boliviaDateKey()}.xlsx`, [{ name: 'Deudas', header, rows, types }]);
  toast('Deudas exportadas a Excel', 'success');
}

/* ---------- GASTOS DEL DÍA (solo dueño) ---------- */
// Cada gasto guarda fecha y hora, cantidad, precio (Bs) y observación.
// Total de un gasto = cantidad × Bs. La vista agrupa por día y suma cada día.
const GASTO_FECHA_KEY = 'stockferre_gasto_fecha_v1_';
function getLastGastoFecha(){
  try{
    const val = localStorage.getItem(GASTO_FECHA_KEY + currentModo);
    return /^\d{4}-\d{2}-\d{2}$/.test(val) ? val : dateKeyOffset(0);
  }catch(e){ return dateKeyOffset(0); }
}
function setLastGastoFecha(dateStr){
  try{ localStorage.setItem(GASTO_FECHA_KEY + currentModo, dateStr || ''); }catch(e){}
}
function horaNow(){
  const p = boliviaParts();
  return String(p.h).padStart(2,'0') + ':' + String(p.mi).padStart(2,'0');
}
function horaKey(d){
  const p = boliviaParts(d);
  return String(p.h).padStart(2,'0') + ':' + String(p.mi).padStart(2,'0');
}
// Combina la fecha y la hora elegidas en un ISO que conserva ese momento local.
function gastoFechaFromInput(dateStr, horaStr){
  return boliviaStamp(dateStr, horaStr);
}
function fmtFechaBonita(key){
  try{
    const [y,m,d] = key.split('-').map(Number);
    const str = new Date(y, m-1, d).toLocaleDateString('es-BO', { weekday:'long', day:'numeric', month:'long', year:'numeric' });
    return str.charAt(0).toUpperCase() + str.slice(1);
  }catch(e){ return key; }
}

function renderGastos(){
  const tbody = document.querySelector('#gastosTable tbody');
  const summary = document.getElementById('gastosSummary');
  if(!tbody || !summary) return;
  const list = (db.gastos || []).slice()
    .sort((a,b)=> new Date(b.fecha || 0) - new Date(a.fecha || 0));
  if(list.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="6">Todavía no registraste ningún gasto.</td></tr>`;
    summary.textContent = '0 gastos';
    return;
  }
  const grupos = {};
  list.forEach(g => {
    const k = ventaFechaKey(g.fecha);
    (grupos[k] = grupos[k] || []).push(g);
  });
  const dias = Object.keys(grupos).sort().reverse();
  let html = '';
  dias.forEach(dia => {
    const items = grupos[dia];
    const diaTotal = items.reduce((s,g)=> s + g.total, 0);
    html += `<tr class="gasto-day-row"><td colspan="6">📅 ${fmtFechaBonita(dia)} · <strong>${fmtMoney(diaTotal)}</strong></td></tr>`;
    html += items.map(g => {
      const tp = g.tipoPago || 'efectivo';
      const tpBadge = tp === 'qr' ? '<span class="gp-tipo-badge gp-tipo-qr">📱 QR</span>' : '<span class="gp-tipo-badge gp-tipo-efectivo">💵 Efectivo</span>';
      return `
      <tr>
        <td>${fmtHistoryDate(g.fecha)}</td>
        <td>${g.cantidad}</td>
        <td>${fmtMoney(g.bs)}</td>
        <td><strong>${fmtMoney(g.total)}</strong></td>
        <td>${tpBadge} ${escapeHtml(g.obs || '-')}</td>
        <td>
          <button class="btn-icon" title="Editar" data-edit-gasto="${g.id}">✏️</button>
          <button class="btn-icon" title="Eliminar" data-delete-gasto="${g.id}">🗑️</button>
        </td>
      </tr>`;
    }).join('');
  });
  tbody.innerHTML = html;
  const totalGeneral = list.reduce((s,g)=> s + g.total, 0);
  summary.textContent = `${list.length} gasto${list.length === 1 ? '' : 's'} · total ${fmtMoney(totalGeneral)}`;
}

function recalcGastoTotal(){
  const cant = parseFloat(document.getElementById('gCant').value) || 0;
  const bs = parseFloat(document.getElementById('gBs').value) || 0;
  document.getElementById('gTotalHint').textContent = `Total: ${fmtMoney(cant * bs)}`;
}

function openGastoModal(gasto){
  document.getElementById('gastoModalTitle').textContent = gasto ? '✏️ Editar gasto' : '🧾 Nuevo gasto';
  document.getElementById('gId').value = gasto ? gasto.id : '';
  document.getElementById('gCant').value = gasto ? gasto.cantidad : 1;
  document.getElementById('gBs').value = gasto ? gasto.bs : '';
  document.getElementById('gObs').value = gasto ? (gasto.obs || '') : '';
  document.getElementById('gFecha').value = gasto ? (gasto.fecha ? localDateKey(new Date(gasto.fecha)) : getLastGastoFecha()) : getLastGastoFecha();
  document.getElementById('gHora').value = gasto ? horaKey(new Date(gasto.fecha)) : horaNow();
  const tp = gasto ? (gasto.tipoPago || 'efectivo') : 'efectivo';
  document.querySelectorAll('#modalGasto .scan-tab[data-gasto-tipo]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.gastoTipo === tp);
  });
  recalcGastoTotal();
  openModal('modalGasto');
}

function handleGastoSubmit(e){
  e.preventDefault();
  const id = document.getElementById('gId').value;
  const cant = parseFloat(document.getElementById('gCant').value);
  const bs = parseFloat(document.getElementById('gBs').value);
  const obs = document.getElementById('gObs').value.trim();
  const fecha = document.getElementById('gFecha').value;
  const hora = document.getElementById('gHora').value;
  const tipoBtn = document.querySelector('#modalGasto .scan-tab.active[data-gasto-tipo]');
  const tipoPago = tipoBtn ? tipoBtn.dataset.gastoTipo : 'efectivo';
  if(isNaN(cant) || cant <= 0){ toast('Ingresa una cantidad válida', 'error'); return; }
  if(isNaN(bs) || bs <= 0){ toast('Ingresa un precio válido', 'error'); return; }
  const total = cant * bs;
  const fechaISO = gastoFechaFromInput(fecha, hora);
  db.gastos = db.gastos || [];
  if(id){
    const g = db.gastos.find(x => x.id === id);
    if(!g) return;
    g.cantidad = cant;
    g.bs = bs;
    g.total = total;
    g.obs = obs;
    g.fecha = fechaISO;
    g.tipoPago = tipoPago;
  }else{
    db.gastos.unshift({ id: uid('gasto'), cantidad: cant, bs, total, obs, fecha: fechaISO, tipoPago });
  }
  setLastGastoFecha(fecha);
  saveDB();
  renderGastos();
  closeAllModals();
  toast('Gasto guardado', 'success');
}

function deleteGasto(id){
  confirmDialog('Eliminar gasto', '¿Eliminar este gasto?', ()=>{
    db.gastos = (db.gastos || []).filter(x => x.id !== id);
    marcarBorrado('gastos', id); // el borrado viaja a los otros dispositivos
    saveDB();
    renderGastos();
    toast('Gasto eliminado', 'success');
  });
}

/* -------------------------------------------------------------------------
   4c. INVENTARIO (stock por producto, escaneo de cantidades, export CSV)
   ------------------------------------------------------------------------- */

function renderInventario(){
  const tbody = document.querySelector('#inventarioTable tbody');
  if(db.productos.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="8">Todavía no hay productos.</td></tr>`;
    return;
  }

  const search = normalize(document.getElementById('invSearch').value);
  let list = db.productos.slice();
  if(search){
    list = list.filter(p => productMatchesSearch(p, search));
  }
  list.sort((a,b)=>{
    // Los productos registrados en inventario en ESTE dispositivo aparecen
    // primero (los más recientes arriba); el stock se sincroniza igual en
    // todos los dispositivos desde la nube, sin importar el orden local.
    const da = invUpdates[a.id] || '';
    const db = invUpdates[b.id] || '';
    if(da !== db) return da > db ? -1 : 1;
    return a.nombre.localeCompare(b.nombre, 'es');
  });

  if(list.length === 0){
    tbody.innerHTML = `<tr class="empty-row"><td colspan="8">No hay productos que coincidan.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(p => {
    const stock = p.stock || 0;
    const ultima = invUpdates[p.id] ? fmtHistoryDate(invUpdates[p.id]) : '-';
    const img = getImage(p.id);
    const thumb = img
      ? `<img src="${img}" class="venta-thumb" alt="" loading="lazy" decoding="async">`
      : `<div class="venta-thumb venta-thumb-empty">🖼️</div>`;
    return `
    <tr>
      <td class="venta-img-cell">${thumb}${nuevoTag(p)}</td>
      <td><strong>${escapeHtml(p.codigo)}</strong></td>
      <td>${escapeHtml(p.codigoBarras || '-')}</td>
      <td>${escapeHtml(p.nombre)}</td>
      <td>${p.categoria ? `<span class="badge badge-muted">${escapeHtml(p.categoria)}</span>` : '-'}</td>
      <td><strong class="${stock < 0 ? 'stock-negative' : ''}">${stock}</strong></td>
      <td>${ultima}</td>
      <td><button class="btn-icon" title="Editar" data-edit-inventario="${p.id}">✏️</button></td>
    </tr>
  `;
  }).join('');
}

/* -------------------------------------------------------------------------
   4c-bis. EDITAR INVENTARIO (corregir stock y código de barras a mano)
   ------------------------------------------------------------------------- */

function openEditarInventarioModal(producto){
  document.getElementById('eInvId').value = producto.id;
  document.getElementById('eInvNombreDisplay').textContent = producto.nombre;
  document.getElementById('eInvStock').value = producto.stock || 0;
  document.getElementById('eInvCodigoBarras').value = producto.codigoBarras || '';
  openModal('modalEditarInventario');
}

function handleEditarInventarioSubmit(e){
  e.preventDefault();
  const id = document.getElementById('eInvId').value;
  const p = getProductoById(id);
  if(!p) return;

  const stockVal = parseFloat(document.getElementById('eInvStock').value);
  if(isNaN(stockVal)){
    toast('Ingresa una cantidad de stock válida', 'error');
    return;
  }

  const stockAnterior = p.stock || 0;
  p.stock = stockVal; // se permite negativo, no se bloquea
  p.codigoBarras = document.getElementById('eInvCodigoBarras').value.trim();
  touchProducto(p);
  markInventarioActualizado(p.id);
  logInventarioHistorial(p, stockVal - stockAnterior, 'ajuste manual');
  saveDB();
  applyStockAbsolute(p, stockVal); // el stock exacto se guarda también en la nube
  renderInventario();
  renderProductos();
  closeAllModals();
  toast('Inventario actualizado', 'success');
}

// Mueve el bloque real del escáner (cámara, worker, botones) dentro de un
// contenedor destino, sin duplicar ni reiniciar nada — así "el escáner mismo"
// funciona igual en la pestaña Escanear y en el registro de inventario.
function moveScannerBlockTo(containerId){
  const block = document.getElementById('scannerBlock');
  const container = document.getElementById(containerId);
  if(block && container) container.appendChild(block);
}
function restoreScannerBlockHome(){
  const block = document.getElementById('scannerBlock');
  const home = document.getElementById('scannerBlockHome');
  if(block && home) home.appendChild(block);
}

function openInventarioScan(){
  scanContext = 'inventario';
  moveScannerBlockTo('scannerBlockPlaceholder');
  document.getElementById('invScanResultBox').innerHTML = '';
  openModal('modalInventarioScan');
  if(!ocrActive && !zxingLiveActive) startActiveScanner();
}

function closeInventarioScan(){
  stopActiveScanner();
  restoreScannerBlockHome();
  closeAllModals();
}

// Al detectar un código en la pestaña de Inventario se abre directamente el
// recuadro de cantidad: muestra el código y la descripción del producto, con
// una tabla de números 1-6 para registrar rápido y un botón "Más" para
// escribir una cantidad distinta con el teclado.
function handleInventoryScan(codigo){
  const p = getProductoByCodigo(codigo);
  const box = document.getElementById('invScanResultBox');
  if(!p){
    if(box) box.innerHTML = `<div class="scan-not-found">⚠️ No se encontró ningún producto con el código <strong>${escapeHtml(codigo)}</strong>.</div>`;
    toast('Producto no encontrado', 'error');
    return;
  }
  if(box) box.innerHTML = '';
  openInventarioCantidadBox(p, codigo);
}

// Abre el recuadro de "Registrar inventario" ya con la descripción del
// producto lista. Se puede registrar con los botones 1-6 (registro inmediato)
// o tocar "Más" para escribir una cantidad con el teclado y luego "Registrar".
function openInventarioCantidadBox(producto, codigo){
  const imgWrap = document.getElementById('invImgWrap');
  if(imgWrap){
    const im = getImage(producto.id);
    imgWrap.innerHTML = im
      ? `<img src="${im}" class="sr-img" alt="" data-img-product="${producto.id}" decoding="async">${nuevoTag(producto)}`
      : `<div class="sr-img sr-img-empty" data-img-product="${producto.id}">🖼️</div>${nuevoTag(producto)}`;
  }
  document.getElementById('invCodigo').value = codigo;
  document.getElementById('invCodigoDisplay').textContent = codigo;
  document.getElementById('invNombreDisplay').textContent = producto.nombre;
  document.getElementById('invStockActualDisplay').textContent = `Stock actual: ${producto.stock || 0}`;
  document.getElementById('invCantidad').value = 1;
  document.getElementById('invMasBox').style.display = 'none';
  openModal('modalInventarioDetalle');
}

function registrarInventarioCantidad(cantidad){
  const codigo = document.getElementById('invCodigo').value;
  const p = getProductoByCodigo(codigo);
  if(!p) return;

  if(!cantidad || cantidad <= 0){
    toast('Ingresa una cantidad válida', 'error');
    return;
  }

  p.stock = (p.stock || 0) + cantidad;
  touchProducto(p);
  markInventarioActualizado(p.id);
  logInventarioHistorial(p, cantidad, 'registro (escáner)');
  saveDB();
  applyStockDelta(p, cantidad); // la suma se aplica TAMBIÉN en la nube, atómica
  renderInventario();
  renderProductos();
  closeAllModals();
  toast(`Stock actualizado: ${p.nombre} → ${p.stock}`, 'success');

  // Sigue escaneando el siguiente producto sin que el usuario tenga que
  // volver a tocar el botón (pensado para hacer un conteo físico seguido)
  openInventarioScan();
}

function handleInventarioSubmit(e){
  e.preventDefault();
  const cantidad = parseFloat(document.getElementById('invCantidad').value);
  registrarInventarioCantidad(cantidad);
}

/* -------------------------------------------------------------------------
   4f. REGISTRO DE COMPRA (escáner + modal de cantidad/precios)
   ------------------------------------------------------------------------- */

function openCompraScan(){
  scanContext = 'compra';
  moveScannerBlockTo('compraScannerBlockPlaceholder');
  document.getElementById('compraScanResultBox').innerHTML = '';
  const manualInput = document.getElementById('manualCodeInput');
  if(manualInput) manualInput.value = '';
  openModal('modalCompraScan');
  if(!ocrActive && !zxingLiveActive) startActiveScanner();
}

function closeCompraScan(){
  stopActiveScanner();
  restoreScannerBlockHome();
  closeAllModals();
}

// Al detectar un código (escaneado con la cámara o escrito a mano) en la
// pestaña de Ingresos, se va DIRECTAMENTE al formulario "Registrar ingreso"
// sin pasar por la tarjeta de resultado: se cierra el escáner y se abre el
// formulario ya con la descripción, el último proveedor y la fecha elegida.
function handleCompraScan(codigo){
  const p = getProductoByCodigo(codigo);
  closeCompraScan();
  openCompraDetalleForm(p, codigo);
}

// Abre el recuadro "Registrar compra". Si el producto NO existe (producto==null)
// se creará al guardar; en ese caso siempre se guardan marca y precio de venta.
// Un SOLO formulario para dos usos:
//   • 'ingreso' → 🛒 Registrar ingreso de un producto que ya existe.
//   • 'nuevo'   → 🛒 Registrar nuevo producto: pide además código, marca y precio
//                 de venta, crea el producto en la base y registra su primer ingreso.
// Mismos campos y mismo cálculo (distribuidor / descuento / compra / total).
let compraFormModo = 'ingreso';
let compraFormOrigen = 'scan';        // 'scan' = viene del escáner/lista (sigue escaneando); 'boton' = botón + Nuevo producto

function openNuevoProductoForm(codigo){
  openCompraDetalleForm(null, codigo || '', { origen: 'boton' });
}

function applyCompraFormModo(){
  const nuevo = compraFormModo === 'nuevo';
  document.getElementById('compraModalTitle').textContent = nuevo ? '🛒 Registrar nuevo producto' : '🛒 Registrar ingreso';
  document.getElementById('btnCompraSubmit').textContent = nuevo ? 'Registrar nuevo producto' : 'Registrar ingreso';
  document.getElementById('cCodigo').readOnly = !nuevo;
  // Marca y precio de venta están SIEMPRE en el formulario (sin casillas que activar).
  // La marca es obligatoria solo al crear un producto; en uno existente solo la PC
  // principal puede cambiarla.
  document.getElementById('cMarcaLbl').textContent = nuevo ? 'Marca *' : 'Marca';
  document.getElementById('cMarca').readOnly = !nuevo && !esMaestro();
}

function openCompraDetalleForm(producto, codigo, opts){
  if(!exigirIngresosActivos()) return;
  if(producto && producto.codigo) codigo = producto.codigo; // se identifica por el código del producto
  const esNuevo = !producto;
  compraFormModo = esNuevo ? 'nuevo' : 'ingreso';
  compraFormOrigen = (opts && opts.origen) || 'scan';
  compraEstadoPrecios.ultimo = 'descuento';
  const cImg = document.getElementById('cImgWrap');
  if(cImg){
    const im = producto ? getImage(producto.id) : null;
    cImg.innerHTML = !producto
      ? ''
      : (im
        ? `<img src="${im}" class="sr-img" alt="" data-img-product="${producto.id}" decoding="async">${nuevoTag(producto)}`
        : `<div class="sr-img sr-img-empty" data-img-product="${producto.id}">🖼️</div>${nuevoTag(producto)}`);
  }
  document.getElementById('cCodigo').value = codigo || '';
  document.getElementById('cNombreInput').value = producto ? producto.nombre : '';
  document.getElementById('cNombreDisplay').textContent = producto ? producto.nombre : 'Producto nuevo (se creará al guardar)';
  document.getElementById('cCantidad').value = 1;
  // El precio del distribuidor arranca con el último precio de compra conocido
  // y sin descuento; el precio de compra se calcula solo.
  // Al ingresar un producto que ya existe, arranca con su precio distribuidor y su
  // descuento actuales; el precio de compra se calcula solo.
  document.getElementById('cPrecioDistribuidor').value = producto ? (precioDistribuidorDe(producto) || '') : '';
  document.getElementById('cDescuento').value = producto ? (descuentoDe(producto) || '') : '';
  document.getElementById('cProveedor').value = getLastCompraProveedor();
  document.getElementById('cObservaciones').value = '';
  document.getElementById('cFecha').value = getLastCompraFecha();
  document.getElementById('cMarca').value = producto ? (producto.marca || '') : '';
  document.getElementById('cPrecioVenta').value = producto ? (producto.precioVenta || '') : '';
  applyCompraFormModo();
  recalcCompraPrecios('distribuidor');
  recalcCompraTotal();
  openModal('modalCompraDetalle');
  if(esNuevo) setTimeout(()=>{ const c = document.getElementById('cCodigo'); if(c && !c.value) c.focus(); }, 80);
}

// Cálculo en los DOS sentidos, según lo que vayas escribiendo:
//   • precio distribuidor + descuento      → precio de compra
//   • precio distribuidor + precio de compra → descuento (%)
// Ej.: 100 Bs con 40% → 60 Bs;  100 Bs con compra 60 Bs → 40%.
// fuente = el campo que acaba de cambiar ('distribuidor' | 'descuento' | 'compra').
const compraEstadoPrecios = { ultimo: 'descuento' };
const estadoPreciosProducto = { ultimo: 'descuento' };
function calcPreciosBidireccional(elDist, elDesc, elComp, estado, fuente){
  if(!elDist || !elDesc || !elComp) return;
  if(fuente === 'descuento') estado.ultimo = 'descuento';
  if(fuente === 'compra') estado.ultimo = 'compra';
  const dist = parseFloat(elDist.value);
  const hayDist = !isNaN(dist) && dist >= 0;
  const compTxt = elComp.value.trim();
  const descTxt = elDesc.value.trim();
  if(fuente === 'compra' && compTxt === ''){ elDesc.value = ''; return; } // borró el precio de compra: no se rellena solo
  const desdeCompra = estado.ultimo === 'compra' && compTxt !== '';
  if(desdeCompra){
    const comp = parseFloat(compTxt);
    if(hayDist && dist > 0 && !isNaN(comp)){
      let d = (1 - comp / dist) * 100;
      if(d < 0) d = 0;      // compra mayor al distribuidor: se valida al guardar
      if(d > 100) d = 100;
      elDesc.value = String(r2n(d));
    }else if(!hayDist){
      elDesc.value = '';
    }
  }else{
    if(hayDist){
      let d = parseFloat(descTxt);
      if(isNaN(d) || d < 0) d = 0;
      if(d > 100) d = 100;
      elComp.value = r2n(dist * (1 - d / 100)).toFixed(2);
    }else if(fuente !== 'compra'){
      elComp.value = '';
    }
  }
}
// Cálculo en los DOS sentidos, según lo que vayas escribiendo:
//   • precio distribuidor + descuento        → precio de compra
//   • precio distribuidor + precio de compra → descuento (%)
function recalcCompraPrecios(fuente){
  calcPreciosBidireccional(document.getElementById('cPrecioDistribuidor'), document.getElementById('cDescuento'),
    document.getElementById('cPrecioCompra'), compraEstadoPrecios, fuente);
}
function bindPreciosBidireccional(idDist, idDesc, idComp, estado){
  const eD = document.getElementById(idDist), eS = document.getElementById(idDesc), eC = document.getElementById(idComp);
  if(!eD || !eS || !eC) return;
  eD.addEventListener('input', ()=> calcPreciosBidireccional(eD, eS, eC, estado, 'distribuidor'));
  eS.addEventListener('input', ()=> calcPreciosBidireccional(eD, eS, eC, estado, 'descuento'));
  eC.addEventListener('input', ()=> calcPreciosBidireccional(eD, eS, eC, estado, 'compra'));
}

// Precio de compra final del formulario (ya con el descuento aplicado).
function calcPrecioCompra(){
  const comp = parseFloat(document.getElementById('cPrecioCompra').value);
  if(!isNaN(comp)) return comp;
  const dist = parseFloat(document.getElementById('cPrecioDistribuidor').value);
  let desc = parseFloat(document.getElementById('cDescuento').value);
  if(isNaN(dist)) return NaN;
  if(isNaN(desc) || desc < 0) desc = 0;
  if(desc > 100) desc = 100;
  return Math.round(dist * (1 - desc / 100) * 100) / 100;
}

// Total = cantidad × precio de compra.
function recalcCompraTotal(){
  const calc = calcPrecioCompra();
  const cant = parseFloat(document.getElementById('cCantidad').value) || 0;
  const pre = isNaN(calc) ? 0 : calc;
  document.getElementById('cTotalDisplay').value = (cant * pre).toFixed(2);
}

// Convierte la fecha elegida en el recuadro ("YYYY-MM-DD", por defecto hoy)
// a un valor ISO que conserva ese día en la zona horaria del dispositivo,
// igual que lo hacen las ventas con todayISO(). Si no hay fecha, usa ahora.
function compraFechaFromInput(dateStr){
  if(!dateStr) return todayISO();
  return boliviaStamp(dateStr);
}

// La fecha de compra elegida se recuerda por modo (este dispositivo) y se
// mantiene entre una compra y otra hasta que la vuelvan a cambiar. Así, si
// estás registrando varios recibos de ayer, no tienes que volver a elegirla.
const COMPRA_FECHA_KEY = 'stockferre_compra_fecha_v1_';
function getLastCompraFecha(){
  try{
    const raw = localStorage.getItem(COMPRA_FECHA_KEY + currentModo) || '';
    const partes = raw.split('|');
    // La fecha recordada solo vale el MISMO día en que se eligió: al día siguiente
    // el formulario vuelve a proponer "hoy" (así no se registra con la fecha de ayer).
    return (/^\d{4}-\d{2}-\d{2}$/.test(partes[0]) && partes[1] === dateKeyOffset(0)) ? partes[0] : dateKeyOffset(0);
  }catch(e){ return dateKeyOffset(0); }
}
function setLastCompraFecha(dateStr){
  try{ localStorage.setItem(COMPRA_FECHA_KEY + currentModo, (dateStr || '') + '|' + dateKeyOffset(0)); }catch(e){}
}

// El último proveedor usado se recuerda por modo (como la fecha) para agilizar
// el registro de varios recibos seguidos del mismo distribuidor.
const COMPRA_PROVEEDOR_KEY = 'stockferre_compra_proveedor_v1_';
function getLastCompraProveedor(){
  try{ return localStorage.getItem(COMPRA_PROVEEDOR_KEY + currentModo) || ''; }catch(e){ return ''; }
}
function setLastCompraProveedor(val){
  try{ localStorage.setItem(COMPRA_PROVEEDOR_KEY + currentModo, val || ''); }catch(e){}
}

let compraConfirmada = false; // true solo mientras se ejecuta un ingreso ya confirmado
function handleCompraSubmit(e){
  e.preventDefault();
  if(!exigirIngresosActivos()) return;
  const codigo = document.getElementById('cCodigo').value.trim();
  const nombre = document.getElementById('cNombreInput').value.trim();
  const cantidad = parseFloat(document.getElementById('cCantidad').value);
  const precioCompra = calcPrecioCompra();
  let precioDistribuidor = parseFloat(document.getElementById('cPrecioDistribuidor').value);
  // Si solo se escribió el precio de compra, el distribuidor queda igual (sin descuento).
  if(isNaN(precioDistribuidor) && !isNaN(precioCompra)) precioDistribuidor = precioCompra;
  const descuentoRaw = parseFloat(document.getElementById('cDescuento').value);
  let descuento = isNaN(descuentoRaw) ? 0 : descuentoRaw;
  if(!isNaN(precioDistribuidor) && precioDistribuidor > 0 && !isNaN(precioCompra)){
    // Siempre consistente: descuento = lo que realmente se descontó.
    descuento = Math.round((1 - precioCompra / precioDistribuidor) * 10000) / 100;
    if(descuento < 0) descuento = 0;
  }
  const esFormNuevo = compraFormModo === 'nuevo';

  if(!codigo || !nombre){
    toast('Ingresa el código y la descripción', 'error');
    return;
  }
  if(esFormNuevo){
    const existente = getProductoByCodigo(codigo);
    if(existente){
      toast(`El código "${codigo}" ya existe (${existente.nombre}). Para sumarle stock usa 🛒 Nuevo ingreso y búscalo en la lista.`, 'error');
      return;
    }
    if(!document.getElementById('cMarca').value.trim()){
      toast('Ingresa la marca del producto nuevo', 'error');
      return;
    }
  }
  if(!cantidad || cantidad <= 0){
    toast('Ingresa una cantidad válida', 'error');
    return;
  }
  if(isNaN(precioDistribuidor) || precioDistribuidor < 0){
    toast('Ingresa el precio del distribuidor o el precio de compra', 'error');
    return;
  }
  if(descuento < 0 || descuento > 100){
    toast('El descuento debe estar entre 0 y 100%', 'error');
    return;
  }
  if(isNaN(precioCompra) || precioCompra < 0){
    toast('Ingresa un precio de compra válido', 'error');
    return;
  }
  if(precioCompra > precioDistribuidor + 0.005){
    toast('El precio de compra no puede ser mayor al precio del distribuidor', 'error');
    return;
  }

  const marca = document.getElementById('cMarca').value.trim();
  const precioVenta = parseFloat(document.getElementById('cPrecioVenta').value);

  if(currentRole === 'guest'){
    toast('Los invitados no pueden registrar ingresos', 'error');
    return;
  }
  // CONFIRMACIÓN OBLIGATORIA: nada se guarda hasta que se acepte el resumen.
  if(!compraConfirmada){
    const _selPago = document.getElementById('cMetodoPago');
    const _pagoTxt = _selPago && _selPago.options && _selPago.selectedIndex >= 0 ? _selPago.options[_selPago.selectedIndex].text : (_selPago ? _selPago.value : '');
    const _prov = document.getElementById('cProveedor').value.trim();
    const _obs = document.getElementById('cObservaciones').value.trim();
    confirmIngresoFormal({
      titulo: esFormNuevo ? 'INGRESO · PRODUCTO NUEVO' : 'COMPROBANTE DE INGRESO',
      subtitulo: 'Vista previa · aún no guardado',
      meta: [
        ['Fecha', ciFmtFecha(document.getElementById('cFecha').value)],
        ['Proveedor', _prov],
        ['Marca', marca],
        ['Método de pago', _pagoTxt]
      ],
      items: [{ codigo, nombre, cantidad, precio: precioCompra, total: precioCompra * cantidad, nuevo: esFormNuevo }],
      lineas: [
        ['Unidades', String(cantidad)],
        ['Precio distribuidor', fmtMoney(precioDistribuidor)],
        ['Descuento', descuento + '%']
      ],
      total: precioCompra * cantidad,
      obs: _obs
    }, ()=>{
        compraConfirmada = true;
        try{ handleCompraSubmit({ preventDefault(){} }); }
        finally{ compraConfirmada = false; }
      });
    return;
  }
  // Cualquier dueño (cualquier dispositivo) puede registrar ingresos de
  // productos existentes o NUEVOS. Si el código no existe en ESTE modo
  // (Manuales o Eléctricas), el producto se crea solo, con su fecha de primer registro.
  let p = getProductoPorCodigo(codigo); // solo por código
  const esNuevo = !p;
  if(esNuevo){
    p = {
      id: uid('producto'),
      codigo,
      nombre,
      marca,
      categoria: '',
      codigoBarras: '',
      precioCompra,
      precioDistribuidor,
      descuento,
      precioMarca: 0,
      precioVenta: !isNaN(precioVenta) && precioVenta >= 0 ? precioVenta : 0,
      stock: 0,
      fechaCreacion: todayISO(),
      fechaRegistro: todayISO(), // primer registro: de aquí cuenta el mes del distintivo NUEVO
      _updatedAt: Date.now()
    };
    db.productos.push(p);
    syncProductoDoc(p, undefined, { crear: true }); // el producto nuevo también tiene documento en la nube
  }

  p.stock = (p.stock || 0) + cantidad;

  // Producto que YA existía: la marca (solo la PC principal) y el precio de venta
  // se actualizan aquí si cambiaron. Los precios distribuidor / descuento / compra /
  // venta del producto pasan a ser los de ESTE ingreso si es el más reciente
  // (aplicarPreciosDeUltimosIngresos, más abajo). El producto NUEVO nace con los
  // precios del formulario.
  let datosCambiaron = false;
  if(!esNuevo){
    if(marca && esMaestro() && marca !== (p.marca || '')){ p.marca = marca; datosCambiaron = true; }
    if(!isNaN(precioVenta) && precioVenta >= 0 && precioVenta !== Number(p.precioVenta || 0)){ p.precioVenta = precioVenta; datosCambiaron = true; }
  }
  if(!esNuevo && datosCambiaron) syncProductoDoc(p); // solo si algo cambió
  touchProducto(p);

  const fechaElegida = document.getElementById('cFecha').value;
  setLastCompraFecha(fechaElegida);
  const proveedor = document.getElementById('cProveedor').value.trim();
  const observaciones = document.getElementById('cObservaciones').value.trim();
  setLastCompraProveedor(proveedor);
  const nuevaCompra = {
    id: uid('compra'),
    codigo: p.codigo || codigo, // código oficial del producto: así sus ingresos no se parten en grupos distintos
    nombre,
    cantidad,
    precioUnitario: precioCompra,
    precioDistribuidor,
    descuento,
    total: precioCompra * cantidad,
    metodoPago: document.getElementById('cMetodoPago').value,
    fecha: compraFechaFromInput(fechaElegida),
    proveedor,
    observaciones,
    productoId: p.id
  };
  if(p.marca) nuevaCompra.marca = p.marca; // el ingreso guarda la marca del producto
  // Manuales: el ingreso también guarda el precio de venta que tenía el producto
  // en ese momento (ya con el valor del formulario aplicado arriba).
  if(!isNaN(Number(p.precioVenta))) nuevaCompra.precioVenta = Number(p.precioVenta);
  db.compras.unshift(nuevaCompra);
  db.compras.sort((a,b)=> new Date(b.fecha) - new Date(a.fecha));
  // Los precios del producto = los del ingreso más reciente (este, si es el último por fecha).
  const preciosCambiados = aplicarPreciosDeUltimosIngresos();
  if(!esNuevo && preciosCambiados.indexOf(p) > -1) syncProductoDoc(p);
  syncCompraDoc(nuevaCompra, currentModo).then(ok => { // al instante, en SU documento de la nube
    if(ok) toast('✓ Ingreso guardado en Firebase', 'success');
  });

  logInventarioHistorial(p, cantidad, 'compra');
  saveDB();
  applyStockDelta(p, cantidad, undefined, { crear: esNuevo }); // la compra suma stock TAMBIÉN en la nube, atómica
  updateSidebarProductCount();
  renderCompras();
  renderInventario();
  renderProductos();
  closeAllModals();
  toast(esNuevo ? `Producto nuevo creado: ${nombre} → stock ${p.stock}` : `Ingreso registrado: ${nombre} → stock ${p.stock}`, 'success');

  // Al registrar, el formulario se cierra y la app se queda en la pestaña Ingresos
  // (ya no abre el escáner de "Registrar producto" después de cada ingreso).
}

/* -------------------------------------------------------------------------
   4d. NUEVA VENTA (buscar producto existente o vender algo "OTRO")
   ------------------------------------------------------------------------- */

function openVentaScan(){
  scanContext = 'venta';
  moveScannerBlockTo('ventaScannerBlockPlaceholder');
  document.getElementById('ventaScanResultBox').innerHTML = '';
  const manualInput = document.getElementById('manualCodeInput');
  if(manualInput) manualInput.value = '';
  openModal('modalVentaScan');
  if(!ocrActive && !zxingLiveActive) startActiveScanner();
}

function closeVentaScan(){
  stopActiveScanner();
  restoreScannerBlockHome();
  closeAllModals();
}

// Al detectar un código en "Nueva venta": si el producto existe se cierra el
// escáner y se abre directo el formulario de venta con ese producto. Si no
// existe, se avisa en el propio escáner y se puede seguir escaneando.
function handleVentaScan(codigo){
  const p = getProductoByCodigo(codigo);
  if(!p){
    const box = document.getElementById('ventaScanResultBox');
    if(box) box.innerHTML = `<p class="hint" style="margin:0;">No se encontró el código <strong>${escapeHtml(codigo)}</strong>. Verificá que esté bien escrito o escaneá de nuevo. Si el producto no está en el inventario, usá "OTRO".</p>`;
    toast('Producto no encontrado', 'error');
    return;
  }
  closeVentaScan();
  openVentaModal(p);
}

/* -------------------------------------------------------------------------
   AÑADIR CÓDIGO DE BARRAS (solo modo pro)
   Pestaña parecida a "Escanear" pero SIN el modo de escáner de código de
   barras. El flujo tiene DOS pasos, todo automático:
     1º  Se escanea el CÓDIGO del producto (numérico o alfanumérico). Si
         existe, se muestra el código y la descripción con claridad y la
         cámara pasa SOLA al modo de código de barras.
     2º  Se escanea el código de barras físico del producto y se guarda (o
         cambia) en el producto. Luego vuelve al modo numérico para poder
         continuar con otro producto.
   ------------------------------------------------------------------------- */

// Producto al que se le va a guardar el código de barras (null = aún no se
// identificó ningún producto en esta sesión de la pestaña).
let barcodePendingProduct = null;

function openCodigoBarrasView(){
  scanContext = 'codigobarras';
  barcodePendingProduct = null;
  moveScannerBlockTo('codigoBarrasScannerPlaceholder');
  // En esta pestaña el escáner de código de barras NO aparece como botón:
  // solo se usa automáticamente después de identificar el producto.
  const cbTab = document.querySelector('[data-scan-code-mode="codigobarras"]');
  if(cbTab) cbTab.style.display = 'none';
  const box = document.getElementById('codigoBarrasResult');
  if(box) box.innerHTML = '';
  setScanCodeMode('numerico').finally(()=>{
    if(!ocrActive && !zxingLiveActive) startActiveScanner();
  });
}

// Cabecera con la FOTO del producto (igual que en Escanear). Si no tiene foto
// muestra el recuadro 🖼️; al tocarla se abre la ventana para agregar una.
function cbHeadHtml(p){
  const img = getImage(p.id);
  const imgHtml = img
    ? `<img src="${img}" class="sr-img" alt="" data-img-product="${p.id}" decoding="async">`
    : `<div class="sr-img sr-img-empty" data-img-product="${p.id}">🖼️</div>`;
  return `<div class="sr-head">
        <div class="sr-img-wrap">${imgHtml}${nuevoTag(p)}</div>
        <h4>📦 ${escapeHtml(p.nombre)}</h4>
      </div>`;
}

function handleCodigoBarrasScan(codigo, fromCamera){
  const box = document.getElementById('codigoBarrasResult');
  if(!box) return;

  if(!barcodePendingProduct){
    // PASO 1: identificar el producto por su código interno.
    const p = getProductoByCodigo(codigo);
    if(!p){
      box.innerHTML = `<div class="scan-not-found">⚠️ No se encontró ningún producto con el código <strong>${escapeHtml(codigo)}</strong>. Verificá que esté bien escrito o escaneá de nuevo.</div>`;
      toast('Producto no encontrado', 'error');
      return;
    }
    barcodePendingProduct = p;
    box.innerHTML = `
      <div class="scan-result-card">
        ${cbHeadHtml(p)}
        <div class="sr-row"><span>Código</span><strong>${escapeHtml(p.codigo)}</strong></div>
        <div class="sr-row"><span>Código de barras actual</span><strong>${escapeHtml(p.codigoBarras || '-')}</strong></div>
        <p class="hint" style="margin:10px 0 0;">📷 Ahora escaneá el <strong>código de barras</strong> de este producto: la cámara ya cambió sola y se guardará automáticamente.</p>
      </div>`;
    // Pasa sola al escáner de código de barras.
    setScanCodeMode('codigobarras').finally(()=>{
      if(!ocrActive && !zxingLiveActive) startActiveScanner();
    });
    if(fromCamera) scrollToScanResult('codigoBarrasResult');
    return;
  }

  // PASO 2: se detectó el código de barras → se guarda en el producto.
  const p = barcodePendingProduct;
  barcodePendingProduct = null;
  p.codigoBarras = codigo;
  touchProducto(p);
  saveDB();
  syncProductoDoc(p); // mantiene el documento del producto en la nube al día
  box.innerHTML = `
    <div class="scan-result-card">
      ${cbHeadHtml(p)}
      <h4>✅ Código de barras guardado</h4>
      <div class="sr-row"><span>Producto</span><strong>${escapeHtml(p.nombre)}</strong></div>
      <div class="sr-row"><span>Código</span><strong>${escapeHtml(p.codigo)}</strong></div>
      <div class="sr-row"><span>Código de barras</span><strong>${escapeHtml(codigo)}</strong></div>
      <p class="hint" style="margin:10px 0 0;">Volvió al modo numérico: ya podés escanear el código de otro producto.</p>
    </div>`;
  // Vuelve al modo numérico para escanear el siguiente producto.
  setScanCodeMode('numerico').finally(()=>{
    if(!ocrActive && !zxingLiveActive) startActiveScanner();
  });
  if(fromCamera) scrollToScanResult('codigoBarrasResult');
  toast('Código de barras guardado', 'success');
}

function openNuevaVentaModal(){
  document.getElementById('ventaSearchInput').value = '';
  renderVentaSearchResults();
  openModal('modalNuevaVenta');
  setTimeout(()=> document.getElementById('ventaSearchInput').focus(), 50);
}

function renderVentaSearchResults(){
  const search = normalize(document.getElementById('ventaSearchInput').value);
  const container = document.getElementById('ventaSearchResults');

  let list = db.productos.slice();
  if(search){
    list = list.filter(p => productMatchesSearch(p, search));
  }
  list.sort((a,b)=> a.nombre.localeCompare(b.nombre, 'es'));
  list = list.slice(0, 30); // límite razonable para no saturar la lista

  if(list.length === 0){
    container.innerHTML = `<p class="hint" style="margin:0 0 8px;">No se encontró ningún producto. Usa "OTRO" para vender algo que no está en tu inventario.</p>`;
    return;
  }
  container.innerHTML = list.map(p => {
    const img = getImage(p.id);
    const thumb = img
      ? `<img src="${img}" class="vsi-thumb" alt="" loading="lazy" decoding="async">`
      : `<div class="vsi-thumb vsi-thumb-empty">🖼️</div>`;
    return `
    <button type="button" class="venta-search-item" data-venta-select="${p.id}">
      ${thumb}${nuevoTag(p)}
      <span class="vsi-info">
        <span class="vsi-nombre">${escapeHtml(p.nombre)}</span>
        <span class="vsi-meta">${escapeHtml(p.codigo)} · ${fmtMoney(p.precioVenta)} · ${escapeHtml(p.marca || 'Sin marca')}</span>
      </span>
    </button>`;
  }).join('');
}

// "Nuevo ingreso" abre la misma ventana de búsqueda que "Nueva venta", con su
// botón de escáner y el buscador por nombre/código. Al elegir un producto se
// abre el formulario de registro del ingreso.
function openNuevaCompraModal(){
  if(!exigirIngresosActivos()) return;
  document.getElementById('compraSearchInput').value = '';
  renderCompraSearchResults();
  openModal('modalNuevaCompra');
  setTimeout(()=> document.getElementById('compraSearchInput').focus(), 50);
}

function renderCompraSearchResults(){
  const container = document.getElementById('compraSearchResults');
  if(!container) return;
  const search = normalize(document.getElementById('compraSearchInput').value);

  let list = db.productos.slice();
  if(search){
    list = list.filter(p => productMatchesSearch(p, search));
  }
  list.sort((a,b)=> a.nombre.localeCompare(b.nombre, 'es'));
  list = list.slice(0, 30);

  if(list.length === 0){
    container.innerHTML = `<p class="hint" style="margin:0 0 8px;">No se encontró ningún producto. Escanea un código nuevo y el producto se creará al registrar el ingreso.</p>`;
    return;
  }
  container.innerHTML = list.map(p => {
    const img = getImage(p.id);
    const thumb = img
      ? `<img src="${img}" class="vsi-thumb" alt="" loading="lazy" decoding="async">`
      : `<div class="vsi-thumb vsi-thumb-empty">🖼️</div>`;
    return `
    <button type="button" class="venta-search-item" data-compra-select="${p.id}">
      ${thumb}${nuevoTag(p)}
      <span class="vsi-info">
        <span class="vsi-nombre">${escapeHtml(p.nombre)}</span>
        <span class="vsi-meta">${escapeHtml(p.codigo)} · Compra ${fmtMoney(p.precioCompra)} · ${escapeHtml(p.marca || 'Sin marca')}</span>
      </span>
    </button>`;
  }).join('');
}

const csvEscapeField = v => {
  v = String(v ?? '');
  // Protección contra inyección de fórmulas: si el texto empieza con =, +, -,
  // @ o tabulador, Excel lo interpreta como fórmula. Se antepone un apóstrofo
  // para que Excel lo trate como texto plano.
  if(/^[=+\-@\t]/.test(v)) v = "'" + v;
  return /[",\n]/.test(v) ? '"' + v.replace(/"/g,'""') + '"' : v;
};

/* -------------------------------------------------------------------------
   OCR DE FACTURAS: toma foto → Tesseract.js → parseo → vista previa
   ------------------------------------------------------------------------- */
let ocrParsedItems = [];

function ocrRenderTable(){
  const tbody = document.querySelector('#ocrTable tbody');
  const esIngco = ocrFormato === 'ingco';
  const thr = document.querySelector('#ocrTable thead tr');
  if(thr){
    thr.innerHTML = esIngco
      ? '<th>#</th><th>Código</th><th>Cant.</th><th>Descripción</th><th>P. Unit.</th><th>% Desc.</th><th>P. U. Desc.</th><th>Imp. Neto</th><th>Acción</th>'
      : '<th>#</th><th>Código</th><th>Cant.</th><th>Descripción</th><th>Precio unit.</th><th>Total</th><th>Acción</th>';
  }
  const NC = esIngco ? 9 : 7;
  const active = ocrParsedItems.filter(it => it.activo);
  const sumaTotal = active.reduce((s, it) => s + (Number(it.total) || 0), 0);
  document.getElementById('ocrResultCount').textContent = active.length + ' producto(s) por registrar · Total ' + fmtMoney(sumaTotal) + (ocrFacturaInfo ? ' · ' + ocrFacturaInfo : '');
  if(active.length === 0){
    tbody.innerHTML = '<tr class="empty-row"><td colspan="' + NC + '">No quedan productos en la lista.</td></tr>';
    return;
  }
  tbody.innerHTML = active.map((it, i) => {
    const cls = it.existe ? 'ocr-exists' : 'ocr-new';
    const estado = (it.marca ? '<small style="display:block; font-weight:600;">' + escapeHtml(it.marca) + '</small>' : '') +
      (it.existe ? '<small style="display:block; opacity:.7;">ya existe</small>' : '<small style="display:block; color:var(--primary);">producto nuevo</small>');
    if(it.editando){
      return `
    <tr class="${cls}" data-ocr-id="${it.id}">
      <td>${i + 1}</td>
      <td><input type="text" class="input" data-edit="codigo" value="${escapeHtml(it.codigo)}" style="width:100px;">
        <input type="text" class="input" data-edit="marca" value="${escapeHtml(it.marca || '')}" placeholder="Marca" style="width:100px; margin-top:4px;"></td>
      <td><input type="number" class="input" data-edit="cantidad" min="1" step="1" value="${it.cantidad}" style="width:70px;"></td>
      <td><input type="text" class="input" data-edit="descripcion" value="${escapeHtml(it.descripcion)}" style="min-width:200px; width:100%;"></td>
      ${esIngco ? `<td style="text-align:right;">${Number(it.precioDist || 0).toFixed(2)}</td><td style="text-align:center;">${Number(it.descuento || 0)}%</td>` : ''}
      <td><input type="number" class="input" data-edit="precio" min="0" step="0.01" value="${Number(it.precio).toFixed(2)}" style="width:90px;"></td>
      <td style="text-align:right; font-weight:600;">${fmtMoney(it.total)}</td>
      <td style="white-space:nowrap;">
        <button type="button" class="btn btn-success btn-sm" data-ocr-save="${it.id}">💾 Guardar</button>
        <button type="button" class="btn btn-secondary btn-sm" data-ocr-cancel="${it.id}">✖</button>
      </td>
    </tr>`;
    }
    return `
    <tr class="${cls}" data-ocr-id="${it.id}">
      <td>${i + 1}</td>
      <td><strong>${escapeHtml(it.codigo)}</strong>${estado}</td>
      <td style="text-align:center;">${it.cantidad}</td>
      <td style="min-width:180px;">${escapeHtml(it.descripcion)}</td>
      ${esIngco ? `<td style="text-align:right;">${Number(it.precioDist || 0).toFixed(2)}</td><td style="text-align:center;">${Number(it.descuento || 0)}%</td>` : ''}
      <td style="text-align:right;">${Number(it.precio).toFixed(2)}</td>
      <td style="text-align:right; font-weight:600;">${fmtMoney(it.total)}</td>
      <td style="white-space:nowrap;">
        <button type="button" class="btn btn-secondary btn-sm" data-ocr-edit="${it.id}">✏️ Modificar</button>
        <span class="ocr-del-btn" data-ocr-del="${it.id}" title="Quitar de la lista">🗑️</span>
      </td>
    </tr>`;
  }).join('');
}

// Acciones de la lista (Modificar / Guardar / Cancelar / Quitar). Se registra
// UNA sola vez sobre el cuerpo de la tabla.
function ocrBindTabla(){
  const tbody = document.querySelector('#ocrTable tbody');
  if(!tbody || tbody.dataset.bound === '1') return;
  tbody.dataset.bound = '1';
  tbody.addEventListener('click', (e)=>{
    const find = id => ocrParsedItems.find(it => it.id === id);
    const bEdit = e.target.closest('[data-ocr-edit]');
    const bSave = e.target.closest('[data-ocr-save]');
    const bCancel = e.target.closest('[data-ocr-cancel]');
    const bDel = e.target.closest('[data-ocr-del]');
    if(bEdit){
      const it = find(bEdit.dataset.ocrEdit);
      if(it){ it.editando = true; ocrRenderTable(); }
    }else if(bCancel){
      const it = find(bCancel.dataset.ocrCancel);
      if(it){ it.editando = false; ocrRenderTable(); }
    }else if(bSave){
      const it = find(bSave.dataset.ocrSave);
      const row = bSave.closest('tr');
      if(!it || !row) return;
      const val = f => (row.querySelector('[data-edit="' + f + '"]') || {}).value || '';
      // Se le quita "TR-" si lo escriben: en la app el código es solo el número.
      const codigo = val('codigo').trim().replace(/^TR-?/i, '');
      const cantidad = parseFloat(val('cantidad'));
      const precio = parseFloat(val('precio'));
      if(!codigo){ toast('El código no puede quedar vacío', 'error'); return; }
      if(!(cantidad > 0)){ toast('La cantidad debe ser mayor a 0', 'error'); return; }
      if(isNaN(precio) || precio < 0){ toast('Escribe un precio unitario válido', 'error'); return; }
      it.codigo = codigo;
      it.marca = val('marca').trim();
      it.cantidad = cantidad;
      it.descripcion = val('descripcion').trim() || codigo;
      if(ocrFormato === 'ingco' && it.precioDist > 0 && Math.abs(precio - it.precio) > 0.0001){
        it.descuento = Math.round((1 - precio / it.precioDist) * 10000) / 100; // el descuento sigue al precio
      }
      it.precio = precio;
      it.total = Math.round(precio * cantidad * 100) / 100;
      it.existe = db.productos.some(p => normalize(p.codigo) === normalize(codigo));
      it.editando = false;
      ocrRenderTable();
    }else if(bDel){
      const it = find(bDel.dataset.ocrDel);
      if(it){ it.activo = false; ocrRenderTable(); }
    }
  });
}

// ---------- PDF TRUPER ----------
// Lee la factura PDF de Truper (Salcedo Importaciones): por cada fila saca
// cantidad, código (sin el prefijo "TR-": en la app los códigos de la marca
// Truper son solo el número), descripción y precio unitario; y la fecha de la
// factura (los ingresos se guardan con ESA fecha, no con la de hoy).
let ocrFacturaFecha = '';   // ISO de la fecha de la factura (vacío = hoy)
let ocrFacturaInfo = '';    // texto informativo para la vista previa
let ocrFacturaHora = '';    // hora de la factura (HH:MM) para conservarla al cambiar el día
let ocrFormato = 'truper';  // 'truper' | 'ingco' (INGCO muestra también P. Unit y % Desc.)

// Convierte los items de texto de una página de pdf.js en filas de texto:
// agrupa por altura (y) y ordena por posición horizontal (x).
function truperRowsFromItems(items){
  const its = (items || []).filter(it => it && typeof it.str === 'string' && it.str.trim() && it.transform)
    .map(it => ({ s: it.str.trim(), x: it.transform[4], y: it.transform[5] }));
  its.sort((p, q) => (q.y - p.y) || (p.x - q.x));
  const rows = [];
  its.forEach(it => {
    const last = rows[rows.length - 1];
    if(last && Math.abs(last.y - it.y) <= 3) last.cells.push(it);
    else rows.push({ y: it.y, cells: [it] });
  });
  return rows.map(r => r.cells.sort((p, q) => p.x - q.x).map(c => c.s).join(' ').replace(/\s+/g, ' ').trim());
}

// Marca según el prefijo del código de la factura:
// TR- → Truper · VO- → Volteck · FI- → Fiero (otro prefijo → sin marca).
function truperMarcaPorPrefijo(cod){
  const c = String(cod || '').trim().toUpperCase();
  if(/^TR-?(?=\d)/.test(c) || c.startsWith('TR-')) return 'Truper';
  if(c.startsWith('VO-')) return 'Volteck';
  if(c.startsWith('FI-')) return 'Fiero';
  return '';
}

// Interpreta las filas de la factura. Devuelve { items, fecha, totalFactura }.
function truperParseRows(rows){
  const items = [];
  let fecha = '';
  let totalFactura = 0;
  const num = s => parseFloat(String(s).replace(/,/g, ''));
  const reFila = /^(\d{1,3})\s+(\d+(?:[.,]\d+)?)\s+([A-Za-zÁÉÍÓÚÑ.]+)\s+(\S+)\s+(.+?)\s+(\d[\d,]*\.\d{2})\s+(\d[\d,]*\.\d{2})$/;
  rows.forEach(line => {
    const mf = line.match(/FECHA:?\s*(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}))?/i);
    if(mf && !fecha) fecha = { d: mf[1], m: mf[2], y: mf[3], hh: mf[4] || '12', mi: mf[5] || '00' };
    const mt = line.match(/TOTAL\s*Bs\.?:?\s*(\d[\d,]*\.\d{2})/i);
    if(mt) totalFactura = num(mt[1]);
    const m = line.match(reFila);
    if(!m) return;
    const cantidad = num(m[2].replace(',', '.'));
    // Marca por prefijo (TR-/VO-/FI-). Al código de Truper se le quita el "TR-"
    // (solo queda el número); VO- y FI- se dejan como vienen.
    const marca = truperMarcaPorPrefijo(m[4]);
    const codigo = m[4].replace(/^TR-?/i, '').trim();
    if(!codigo || !(cantidad > 0)) return;
    // Descripción: la factura la escapa estilo CSV (8"" = 8"): se limpia.
    let desc = m[5].trim();
    if(desc.length > 1 && desc.startsWith('"') && desc.endsWith('"')) desc = desc.slice(1, -1);
    desc = desc.replace(/""/g, '"').replace(/\s+/g, ' ').trim();
    const precio = num(m[6]);
    const total = num(m[7]);
    const existe = db.productos.some(p => normalize(p.codigo) === normalize(codigo));
    items.push({
      id: 'ocr_' + Date.now() + '_' + items.length + '_' + Math.random().toString(36).slice(2,5),
      codigo, marca, cantidad, descripcion: desc, precio, total, existe, activo: true
    });
  });
  return { items, fecha, totalFactura };
}

function openPdfTruper(){
  if(!exigirIngresosActivos()) return;
  const inp = document.getElementById('filePdfTruper');
  if(!inp) return;
  inp.value = '';
  inp.click();
}

async function procesarPdfTruper(file){
  ocrFormato = 'truper';
  const tt = document.getElementById('ocrModalTitulo'); if(tt) tt.textContent = '📄 PDF Truper — revisar y registrar';
  ocrParsedItems = [];
  ocrFacturaFecha = '';
  ocrFacturaInfo = '';
  ocrFacturaHora = '';
  ocrBindTabla();
  const status = document.getElementById('ocrStatus');
  const prog = document.getElementById('ocrProgress');
  const step2 = document.getElementById('ocrStep2');
  document.getElementById('ocrProgressBar').style.width = '10%';
  if(status) status.textContent = 'Leyendo el PDF de Truper...';
  if(prog) prog.style.display = '';
  if(step2) step2.style.display = 'none';
  openModal('modalFacturaOCR');
  try{
    if(typeof window.__LAZY_LIBS__ !== 'undefined' && window.__LAZY_LIBS__.pdf){
      await window.__LAZY_LIBS__.pdf();
    }
    if(typeof pdfjsLib === 'undefined') throw new Error('No se pudo cargar el lector de PDF (revisa tu internet)');
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    let rows = [];
    for(let i = 1; i <= pdf.numPages; i++){
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      rows = rows.concat(truperRowsFromItems(tc.items));
      document.getElementById('ocrProgressBar').style.width = (10 + (i / pdf.numPages) * 80) + '%';
    }
    const r = truperParseRows(rows);
    if(!r.items.length){
      closeModalById('modalFacturaOCR');
      toast('No encontré productos en este PDF. ¿Es la factura de Truper en PDF original (no una foto)?', 'error');
      return;
    }
    ocrParsedItems = r.items;
    ocrFacturaHora = r.fecha ? (r.fecha.hh + ':' + r.fecha.mi) : '';
    if(r.fecha){
      ocrFacturaFecha = boliviaStamp(r.fecha.y + '-' + r.fecha.m + '-' + r.fecha.d, ocrFacturaHora);
    }
    const inpFecha = document.getElementById('ocrFechaFactura');
    if(inpFecha) inpFecha.value = r.fecha ? (r.fecha.y + '-' + r.fecha.m + '-' + r.fecha.d) : boliviaDateKey(new Date());
    const suma = r.items.reduce((s, it) => s + it.total, 0);
    const partes = [];
    if(!r.fecha) partes.push('⚠️ No encontré la fecha en el PDF: elígela arriba');
    if(r.totalFactura){
      partes.push(Math.abs(suma - r.totalFactura) < 0.05
        ? '✔ La suma (' + fmtMoney(suma) + ') coincide con el total de la factura'
        : '⚠️ La suma (' + fmtMoney(suma) + ') NO coincide con el total de la factura (' + fmtMoney(r.totalFactura) + '): revisa que no falte ninguna fila');
    }
    ocrFacturaInfo = partes.join(' · ');
    if(prog) prog.style.display = 'none';
    if(step2) step2.style.display = '';
    ocrRenderTable();
  }catch(err){
    console.error('PDF Truper error:', err);
    closeModalById('modalFacturaOCR');
    toast('Error al leer el PDF: ' + ((err && err.message) || err), 'error');
  }
}


// ---------- FACTURA INGCO (Nota de entrega DAJERS S.R.L.) ----------
// Lee el PDF por COLUMNAS (posición horizontal de cada texto): Código, Cant.,
// Descripción (puede ocupar 2 líneas), P. Unit., % Desc., P. U. Desc. e Imp. Neto.
// La fecha que se usa es la "Fecha de Venta" (no la de vencimiento).
function ingcoParseItems(pages){
  const items = [];
  const num = s => parseFloat(String(s).replace(/,/g, ''));
  const esNum = s => /^\d[\d,]*\.\d{2}$/.test(String(s).trim());
  let fecha = '', hora = '', totalFactura = 0, marcaFactura = '';
  pages.forEach(pg => {
    // celdas con posición; agrupadas por altura (y) igual que en Truper
    const its = (pg || []).filter(it => it && typeof it.str === 'string' && it.str.trim() && it.transform)
      .map(it => ({ s: it.str.trim(), x: it.transform[4], y: it.transform[5] }));
    its.sort((p, q) => (q.y - p.y) || (p.x - q.x));
    const rows = [];
    its.forEach(it => {
      const last = rows[rows.length - 1];
      if(last && Math.abs(last.y - it.y) <= 3) last.cells.push(it);
      else rows.push({ y: it.y, cells: [it] });
    });
    rows.forEach(r => r.cells.sort((p, q) => p.x - q.x));
    const textoDe = r => r.cells.map(c => c.s).join(' ').replace(/\s+/g, ' ').trim();

    let actual = null; // fila de producto abierta (para sumarle la 2ª línea de descripción)
    rows.forEach(r => {
      const t = textoDe(r);
      // Cabecera
      let m = t.match(/Venta\.?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
      if(m && !fecha) fecha = { d: m[1], m: m[2], y: m[3] };
      m = t.match(/Hora:?\s*(\d{2}):(\d{2})/i);
      if(m && !hora) hora = m[1] + ':' + m[2];
      m = t.match(/MARCA:?\s*([A-Za-z0-9ÁÉÍÓÚÑ]+)/i);
      if(m && !marcaFactura) marcaFactura = m[1];
      m = t.match(/Importe\s*Total:?\s*(\d[\d,]*\.\d{2})/i);
      if(m) totalFactura = num(m[1]);

      // ¿Fila de producto? = número de fila + código + cantidad + 3-4 importes
      const col = (x0, x1) => r.cells.filter(c => c.x >= x0 && c.x < x1);
      const cNro = col(0, 44), cCod = col(44, 125), cCant = col(125, 150);
      const cDesc = col(150, 395), cUnit = col(395, 455), cPct = col(455, 482);
      const cUdesc = col(482, 520), cNeto = col(520, 700);
      const esFila = cNro.length && /^\d{1,3}$/.test(cNro[0].s) && cCod.length && cCant.length &&
        /^\d+(?:[.,]\d+)?$/.test(cCant[0].s) && cUnit.length && esNum(cUnit[0].s) && cNeto.length && esNum(cNeto[0].s);
      if(esFila){
        const cantidad = num(cCant[0].s.replace(',', '.'));
        const codigo = cCod.map(c => c.s).join('').trim();
        const precioDist = num(cUnit[0].s);
        const descuento = cPct.length ? num(cPct[0].s) : 0;
        const precio = cUdesc.length && esNum(cUdesc[0].s) ? num(cUdesc[0].s) : precioDist;
        const total = num(cNeto[0].s);
        const desc = cDesc.map(c => c.s).join(' ');
        if(!codigo || !(cantidad > 0)) { actual = null; return; }
        actual = {
          id: 'ocr_' + Date.now() + '_' + items.length + '_' + Math.random().toString(36).slice(2,5),
          codigo, marca: '', cantidad, descripcion: desc, precioDist, descuento, precio, total,
          existe: db.productos.some(p => normalize(p.codigo) === normalize(codigo)), activo: true
        };
        actual._y = r.y;
        items.push(actual);
        return;
      }
      // 2ª línea de descripción: solo texto en la columna de descripción, justo debajo de la fila
      if(actual && r.cells.length && r.cells.every(c => c.x >= 150 && c.x < 395) && (actual._y - r.y) < 16 && (actual._y - r.y) > 0){
        actual.descripcion += ' ' + textoDe(r);
      }
    });
  });
  items.forEach(it => { it.descripcion = it.descripcion.replace(/\s+/g, ' ').trim(); it.marca = marcaFactura ? (marcaFactura.charAt(0).toUpperCase() + marcaFactura.slice(1).toLowerCase()) : ''; delete it._y; });
  return { items, fecha, hora, totalFactura };
}

function openPdfIngco(){
  if(!exigirIngresosActivos()) return;
  const inp = document.getElementById('filePdfIngco');
  if(!inp) return;
  inp.value = '';
  inp.click();
}

async function procesarPdfIngco(file){
  ocrFormato = 'ingco';
  const tt = document.getElementById('ocrModalTitulo'); if(tt) tt.textContent = '📄 Factura INGCO — revisar y registrar';
  ocrParsedItems = [];
  ocrFacturaFecha = '';
  ocrFacturaInfo = '';
  ocrFacturaHora = '';
  ocrBindTabla();
  const status = document.getElementById('ocrStatus');
  const prog = document.getElementById('ocrProgress');
  const step2 = document.getElementById('ocrStep2');
  document.getElementById('ocrProgressBar').style.width = '10%';
  if(status) status.textContent = 'Leyendo la factura INGCO...';
  if(prog) prog.style.display = '';
  if(step2) step2.style.display = 'none';
  openModal('modalFacturaOCR');
  try{
    if(typeof window.__LAZY_LIBS__ !== 'undefined' && window.__LAZY_LIBS__.pdf){
      await window.__LAZY_LIBS__.pdf();
    }
    if(typeof pdfjsLib === 'undefined') throw new Error('No se pudo cargar el lector de PDF (revisa tu internet)');
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    const pages = [];
    for(let i = 1; i <= pdf.numPages; i++){
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      pages.push(tc.items);
      document.getElementById('ocrProgressBar').style.width = (10 + (i / pdf.numPages) * 80) + '%';
    }
    const r = ingcoParseItems(pages);
    if(!r.items.length){
      closeModalById('modalFacturaOCR');
      toast('No encontré productos en este PDF. ¿Es la factura de INGCO en PDF original (no una foto)?', 'error');
      return;
    }
    ocrParsedItems = r.items;
    ocrFacturaHora = r.hora || '12:00';
    if(r.fecha) ocrFacturaFecha = boliviaStamp(r.fecha.y + '-' + r.fecha.m + '-' + r.fecha.d, ocrFacturaHora);
    const inpFecha = document.getElementById('ocrFechaFactura');
    if(inpFecha) inpFecha.value = r.fecha ? (r.fecha.y + '-' + r.fecha.m + '-' + r.fecha.d) : boliviaDateKey(new Date());
    const suma = r.items.reduce((s, it) => s + it.total, 0);
    const partes = [];
    if(!r.fecha) partes.push('⚠️ No encontré la Fecha de Venta en el PDF: elígela arriba');
    if(r.totalFactura){
      partes.push(Math.abs(suma - r.totalFactura) < 0.05
        ? '✔ La suma (' + fmtMoney(suma) + ') coincide con el total de la factura'
        : '⚠️ La suma (' + fmtMoney(suma) + ') NO coincide con el total de la factura (' + fmtMoney(r.totalFactura) + '): revisa que no falte ninguna fila');
    }
    ocrFacturaInfo = partes.join(' · ');
    if(prog) prog.style.display = 'none';
    if(step2) step2.style.display = '';
    ocrRenderTable();
  }catch(err){
    console.error('PDF INGCO error:', err);
    closeModalById('modalFacturaOCR');
    toast('Error al leer el PDF: ' + ((err && err.message) || err), 'error');
  }
}

function ocrConfirmarIngresos(){
  if(!exigirIngresosActivos()) return;
  if(ocrParsedItems.some(it => it.activo && it.editando)){
    toast('Guarda o cancela la fila que estás modificando antes de registrar', 'error');
    return;
  }
  const activos = ocrParsedItems.filter(it => it.activo && it.codigo && it.precio > 0);
  if(activos.length === 0){
    toast('No hay productos válidos para registrar', 'error');
    return;
  }
  const totalReg = activos.reduce((s, it) => s + (Number(it.total) || 0), 0);
  const nuevos = activos.filter(it => !it.existe).length;
  const _inpF = document.getElementById('ocrFechaFactura');
  const _marcaNuevos = (()=>{
    const c = {};
    activos.filter(it => !it.existe).forEach(it => { const k = it.marca || 'sin marca'; c[k] = (c[k] || 0) + 1; });
    return Object.keys(c).map(k => k + ' ' + c[k]).join(', ');
  })();
  const _unidades = activos.reduce((s, it) => s + (Number(it.cantidad) || 0), 0);
  confirmIngresoFormal({
    titulo: 'INGRESO DE FACTURA ' + (ocrFormato === 'ingco' ? 'INGCO' : 'TRUPER'),
    subtitulo: 'Vista previa · aún no guardado',
    meta: [
      ['Fecha de la factura', ciFmtFecha(_inpF ? _inpF.value : '')],
      ['Proveedor', ocrFormato === 'ingco' ? 'INGCO' : 'Truper'],
      ['Productos', String(activos.length)],
      ['Productos nuevos', nuevos ? (nuevos + ' (' + _marcaNuevos + ')') : 'Ninguno']
    ],
    items: activos.map(it => ({
      codigo: it.codigo,
      nombre: it.descripcion || it.codigo,
      cantidad: it.cantidad,
      precio: it.precio,
      total: Number(it.total) || 0,
      nuevo: !it.existe
    })),
    lineas: [['Unidades', String(_unidades)]],
    total: totalReg
  }, ()=> ocrRegistrarIngresos(activos));
}

function ocrRegistrarIngresos(activos){
  if(!exigirIngresosActivos()) return;

  const inpF = document.getElementById('ocrFechaFactura');
  const fecha = (inpF && inpF.value) ? boliviaStamp(inpF.value, ocrFacturaHora || '12:00') : (ocrFacturaFecha || new Date().toISOString()); // fecha de la factura
  let added = 0;
  let omitidos = 0;
  const codigosOmitidos = [];
  const nuevasCompras = [];

  activos.forEach(it => {
    const prod = db.productos.find(p => normalize(p.codigo) === normalize(it.codigo));
    if(prod){
      // Producto existe: registrar ingreso
      const compraNueva = {
        id: 'ocr_' + Date.now() + '_' + Math.random().toString(36).slice(2,6),
        codigo: prod.codigo,
        nombre: prod.nombre,
        cantidad: it.cantidad,
        precioUnitario: it.precio,
        precioDistribuidor: it.precioDist || it.precio,
        descuento: it.descuento || 0,
        total: it.total,
        fecha: fecha,
        metodoPago: 'efectivo',
        productoId: prod.id
      };
      db.compras.push(compraNueva);
      nuevasCompras.push(compraNueva);
      if(prod.marca) compraNueva.marca = prod.marca;
      // El ingreso guarda SU precio en el historial; el precio de la pestaña
      // Productos no se toca (igual que en "Nuevo ingreso").
      prod.stock = (parseFloat(prod.stock) || 0) + it.cantidad;
      touchProducto(prod);
      applyStockDelta(prod, it.cantidad); // suma el stock también en la nube, de forma atómica
      added++;
    }else{
      // Producto nuevo: solo la PC principal puede crearlo. Los demás
      // dispositivos lo reportan como omitido.
      const newProd = {
        id: 'ocr_' + Date.now() + '_' + Math.random().toString(36).slice(2,6),
        codigo: it.codigo,
        codigoBarras: '',
        nombre: it.descripcion || it.codigo,
        marca: it.marca || '',
        categoria: '',
        precioCompra: it.precio,
        precioDistribuidor: it.precioDist || it.precio,
        descuento: it.descuento || 0,
        precioMarca: 0,
        precioVenta: it.precio,
        stock: it.cantidad,
        stockMin: 0,
        fechaCreacion: todayISO(),
        fechaRegistro: todayISO(),
        _updatedAt: Date.now()
      };
      db.productos.push(newProd);
      const compraNuevaOcr = {
        id: 'ocr_' + Date.now() + '_' + Math.random().toString(36).slice(2,8),
        codigo: newProd.codigo,
        nombre: newProd.nombre,
        cantidad: it.cantidad,
        precioUnitario: it.precio,
        precioDistribuidor: it.precioDist || it.precio,
        descuento: it.descuento || 0,
        total: it.total,
        fecha: fecha,
        metodoPago: 'efectivo',
        productoId: newProd.id
      };
      if(newProd.marca) compraNuevaOcr.marca = newProd.marca;
      db.compras.push(compraNuevaOcr);
      nuevasCompras.push(compraNuevaOcr);
      touchProducto(newProd);
      syncProductoDoc(newProd, undefined, { crear: true });
      added++;
    }
  });

  syncCompraDocs(nuevasCompras, currentModo); // ingresos del OCR a su colección en la nube
  aplicarPreciosDeUltimosIngresos(); // precios del producto = último ingreso
  saveDB();
  renderCompras();
  renderProductos();
  closeModalById('modalFacturaOCR');
  let msgOcr = added + ' ingreso(s) registrado(s) correctamente';
  if(omitidos){
    msgOcr += ' — ' + omitidos + ' producto(s) nuevo(s) NO registrado(s): ' +
      codigosOmitidos.join(', ');
  }
  toast(msgOcr, omitidos && !added ? 'error' : (omitidos ? 'warning' : 'success'));
}

// Fuerza a Excel a tratar un campo como TEXTO anteponiendo un apóstrofo.
// Sin esto, una columna con códigos mezclados (números como 12399 y
// alfanuméricos como ABG031.1) hace que Excel detecte la columna como número
// y marque como "errores" los alfanuméricos (los productos INGCO salen "sin
// código"). Con el apóstrofo Excel muestra el código limpio como texto.
// Al re-importar, parseCSV quita el apóstrofo, así los códigos no se corrompen.
const csvText = v => {
  v = String(v ?? '');
  return v ? "'" + v : '';
};

// Formatea un número para el CSV exportado usando COMA como separador
// decimal (Excel en español/Latinoamérica lo necesita así; si se exporta
// con punto, Excel interpreta "120.50" como el número entero 12050).
// Esto solo afecta al archivo CSV: el resto de la app sigue mostrando los
// números con punto como siempre (fmtMoney, inputs, tablas, etc. no cambian).
// Si el campo termina teniendo una coma, downloadCSV lo entrecomilla
// automáticamente (ver csvEscapeField) para que Excel no lo separe en dos
// columnas.
function csvNumber(n, decimals){
  n = Number(n) || 0;
  const str = (typeof decimals === 'number') ? n.toFixed(decimals) : String(n);
  return str.replace('.', ',');
}

function downloadCSV(filename, header, rows){
  // Asegura que TODAS las filas tengan exactamente el mismo número de columnas
  // que el encabezado (ni una más ni una menos). Así ningún producto puede
  // salir "desfasado" (dato en la columna equivocada) aunque su registro venga
  // incompleto o tenga campos de más.
  const hLen = header.length;
  const csv = [header, ...rows].map(r => {
    const row = Array.isArray(r) ? r.slice(0, hLen) : [];
    while(row.length < hLen) row.push('');
    return row.map(csvEscapeField).join(',');
  }).join('\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Exporta a Excel (.xls en formato XML 2003) con TIPOS DE COLUMNA explícitos.
// A diferencia del CSV, Excel abre este archivo sin "errores" ni apóstrofos:
// los códigos van como Texto (no se convierten a número ni se pierden) y los
// precios/stock como Número. Cada hoja: { name, header, rows, types } donde
// types es un arreglo de 'text'/'number' en el mismo orden que header.
function downloadXLS(filename, sheets){
  const escXML = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const p = [];
  p.push('<?xml version="1.0" encoding="UTF-8"?>');
  p.push('<?mso-application progid="Excel.Sheet"?>');
  p.push('<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">');
  sheets.forEach(sheet => {
    p.push(`<Worksheet ss:Name="${escXML(sheet.name)}"><Table>`);
    p.push('<Row>' + sheet.header.map(h => `<Cell><Data ss:Type="String">${escXML(h)}</Data></Cell>`).join('') + '</Row>');
    sheet.rows.forEach(row => {
      const cells = row.map((v, i) => {
        if(sheet.types[i] === 'number'){
          const n = Number(v) || 0;
          return `<Cell><Data ss:Type="Number">${n}</Data></Cell>`;
        }
        return `<Cell><Data ss:Type="String">${escXML(v)}</Data></Cell>`;
      });
      p.push('<Row>' + cells.join('') + '</Row>');
    });
    p.push('</Table></Worksheet>');
  });
  p.push('</Workbook>');
  const blob = new Blob([p.join('')], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* -------------------------------------------------------------------------
   EXCEL REAL (.xlsx) — exportación e importación
   El .xls XML 2003 que se generaba antes abría en Excel con el aviso "El
   formato y la extensión del archivo no coinciden", y al guardar los cambios
   Excel lo convertía a .xlsx comprimido que la app no podía importar. Ahora se
   exporta un .xlsx de verdad (un ZIP con XML), que Excel abre y RE-guarda
   sin avisos, y la importación lee tanto el .xlsx exportado como el que Excel
   vuelve a guardar (compresión DEFLATE incluida).
   ------------------------------------------------------------------------- */
let crc32Table = null;
function crc32(bytes){
  if(!crc32Table){
    crc32Table = new Int32Array(256);
    for(let n = 0; n < 256; n++){
      let c = n;
      for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      crc32Table[n] = c;
    }
  }
  let c = -1;
  for(let i = 0; i < bytes.length; i++) c = (c >>> 8) ^ crc32Table[(c ^ bytes[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

const XLSX_CT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
const XLSX_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
const XLSX_WB = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Productos" sheetId="1" r:id="rId1"/></sheets></workbook>';
const XLSX_WB_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';

function downloadBlob(blob, filename){
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Empaqueta entradas { name, data:Uint8Array } en un ZIP real (método STORED,
// sin comprimir — Excel y LibreOffice lo abren igual). El .xlsx es un ZIP.
function buildZipBlob(entries){
  const enc = new TextEncoder();
  const H = 30;
  const chunks = [];
  const meta = [];
  let offset = 0;
  entries.forEach(e => {
    const data = e.data;
    const name = enc.encode(e.name);
    const crc = crc32(data);
    const h = new DataView(new ArrayBuffer(H));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 0, true);
    h.setUint16(8, 0, true);        // método STORED
    h.setUint16(10, 0, true);
    h.setUint16(12, 0x21, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, data.length, true);
    h.setUint32(22, data.length, true);
    h.setUint16(26, name.length, true);
    h.setUint16(28, 0, true);
    chunks.push(h.buffer, name.buffer, data.buffer);
    meta.push({ name, crc, len: data.length, off: offset });
    offset += H + name.length + data.length;
  });
  const cdStart = offset;
  meta.forEach(m => {
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true); cd.setUint16(6, 20, true);
    cd.setUint16(8, 0, true); cd.setUint16(10, 0, true);
    cd.setUint16(12, 0, true); cd.setUint16(14, 0x21, true);
    cd.setUint32(16, m.crc, true);
    cd.setUint32(20, m.len, true);
    cd.setUint32(24, m.len, true);
    cd.setUint16(28, m.name.length, true);
    cd.setUint16(30, 0, true); cd.setUint16(32, 0, true); cd.setUint16(34, 0, true);
    cd.setUint16(36, 0, true);
    cd.setUint32(42, m.off, true);
    chunks.push(cd.buffer, m.name.buffer);
    offset += 46 + m.name.length;
  });
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(4, 0, true); eocd.setUint16(6, 0, true);
  eocd.setUint16(8, meta.length, true);
  eocd.setUint16(10, meta.length, true);
  eocd.setUint32(12, offset - cdStart, true);
  eocd.setUint32(16, cdStart, true);
  eocd.setUint16(20, 0, true);
  chunks.push(eocd.buffer);
  return new Blob(chunks, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function colLetterXLSX(i){
  let s = '';
  i++;
  while(i > 0){ i--; s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26); }
  return s;
}

// Genera un .xlsx real: { name, header, rows, types } igual que downloadXLS.
function downloadXLSX(filename, sheets){
  const enc = new TextEncoder();
  const escXML = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const sheet = sheets[0];
  if(!sheet) return;
  let p = [];
  p.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  p.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>');
  p.push('<row r="1">' + sheet.header.map((h, ci) => `<c r="${colLetterXLSX(ci)}1" t="inlineStr"><is><t>${escXML(h)}</t></is></c>`).join('') + '</row>');
  sheet.rows.forEach((row, ri) => {
    const rn = ri + 2;
    const cells = row.map((v, ci) => {
      const ref = colLetterXLSX(ci) + rn;
      if(sheet.types && sheet.types[ci] === 'number'){
        const n = Number(v);
        return `<c r="${ref}"><v>${isFinite(n) ? n : 0}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t>${escXML(v)}</t></is></c>`;
    }).join('');
    p.push(`<row r="${rn}">${cells}</row>`);
  });
  p.push('</sheetData></worksheet>');
  const blob = buildZipBlob([
    { name: '[Content_Types].xml', data: enc.encode(XLSX_CT) },
    { name: '_rels/.rels', data: enc.encode(XLSX_RELS) },
    { name: 'xl/workbook.xml', data: enc.encode(XLSX_WB) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(XLSX_WB_RELS) },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(p.join('')) }
  ]);
  downloadBlob(blob, filename);
}

// Descomprime DEFLATE sin cabecera (RFC 1951) — usada para leer los .xlsx que
// Excel re-guarda comprimidos. Validada contra zlib en Node.
function inflateRawBytes(u8){
  let pi = 0, bitBuf = 0, bitCnt = 0;
  function readBits(n){
    let v = 0;
    for(let i = 0; i < n; i++){
      if(bitCnt === 0){ bitBuf = u8[pi++]; bitCnt = 8; }
      v |= (bitBuf & 1) << i;
      bitBuf >>= 1;
      bitCnt--;
    }
    return v;
  }
  const LENGTH_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LENGTH_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  function buildTables(lengths){
    const count = new Array(16).fill(0);
    for(const l of lengths) if(l > 0) count[l]++;
    let maxBits = 15;
    while(maxBits > 0 && !count[maxBits]) maxBits--;
    if(maxBits === 0) return null;
    const total = lengths.reduce((a, l) => a + (l > 0 ? 1 : 0), 0);
    const syms = new Array(total).fill(0);
    let pos = 0;
    for(let len = 1; len <= maxBits; len++){
      for(let s = 0; s < lengths.length; s++){
        if(lengths[s] === len) syms[pos++] = s;
      }
    }
    return { count, syms, maxBits };
  }
  function decodeSym(t){
    let code = 0, first = 0, index = 0;
    for(let len = 1; len <= (t ? t.maxBits : 1); len++){
      code |= readBits(1);
      const cnt = t ? t.count[len] : (len === 1 ? 1 : 0);
      if(code - first < cnt) return t ? t.syms[index + (code - first)] : 0;
      index += cnt;
      first = (first + cnt) << 1;
      code <<= 1;
    }
    return -1;
  }
  const FIXED_LIT = new Array(288).fill(0);
  for(let i = 0; i <= 143; i++) FIXED_LIT[i] = 8;
  for(let i = 144; i <= 255; i++) FIXED_LIT[i] = 9;
  for(let i = 256; i <= 279; i++) FIXED_LIT[i] = 7;
  for(let i = 280; i <= 287; i++) FIXED_LIT[i] = 8;
  const FIXED_DIST = new Array(30).fill(5);
  const out = [];
  function readBlock(litT, distT){
    for(;;){
      const sym = decodeSym(litT);
      if(sym < 0) throw new Error('Huffman inválido');
      if(sym < 256){ out.push(sym); continue; }
      if(sym === 256) return;
      let len = LENGTH_BASE[sym - 257] + readBits(LENGTH_EXTRA[sym - 257]);
      const dsym = decodeSym(distT);
      if(dsym < 0) throw new Error('Distancia inválida');
      const dist = DIST_BASE[dsym] + readBits(DIST_EXTRA[dsym]);
      for(let k = 0; k < len; k++){
        if(out.length < dist) throw new Error('Referencia fuera de rango');
        out.push(out[out.length - dist]);
      }
    }
  }
  for(;;){
    const bfinal = readBits(1);
    const btype = readBits(2);
    if(btype === 0){
      bitBuf = 0; bitCnt = 0;
      const blen = u8[pi] | (u8[pi+1] << 8);
      pi += 2; pi += 2;
      for(let k = 0; k < blen; k++) out.push(u8[pi++]);
    }else if(btype === 1){
      readBlock(buildTables(FIXED_LIT), buildTables(FIXED_DIST));
    }else if(btype === 2){
      const HLIT = readBits(5) + 257;
      const HDIST = readBits(5) + 1;
      const HCLEN = readBits(4) + 4;
      const ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
      const clLens = new Array(19).fill(0);
      for(let i = 0; i < HCLEN; i++) clLens[ORDER[i]] = readBits(3);
      const clTree = buildTables(clLens);
      const lengths = new Array(HLIT + HDIST).fill(0);
      let i = 0;
      while(i < HLIT + HDIST){
        const sym = decodeSym(clTree);
        if(sym < 16){ lengths[i++] = sym; }
        else if(sym === 16){
          const rep = 3 + readBits(2);
          const prev = i > 0 ? lengths[i-1] : 0;
          for(let k = 0; k < rep && i < lengths.length; k++) lengths[i++] = prev;
        }else if(sym === 17){
          i += 3 + readBits(3);
        }else{
          i += 11 + readBits(7);
        }
      }
      let distT = buildTables(lengths.slice(HLIT));
      if(!distT) distT = { count: new Array(16).fill(0), syms: [0], maxBits: 1 };
      readBlock(buildTables(lengths.slice(0, HLIT)), distT);
    }else{
      throw new Error('Bloque inválido');
    }
    if(bfinal) break;
  }
  return Uint8Array.from(out);
}

// Lee un ZIP (ArrayBuffer) y devuelve { nombre: Uint8Array } de cada archivo.
function unzipEntries(buffer){
  const u8 = new Uint8Array(buffer);
  const rdU16 = o => (u8[o] | (u8[o+1] << 8));
  const rdU32 = o => ((u8[o] | (u8[o+1] << 8) | (u8[o+2] << 16) | (u8[o+3] << 24)) >>> 0);
  let eocd = -1;
  for(let i = u8.length - 22; i >= 0; i--){
    if(u8[i] === 0x50 && u8[i+1] === 0x4b && u8[i+2] === 0x05 && u8[i+3] === 0x06){ eocd = i; break; }
  }
  if(eocd < 0) throw new Error('No es un ZIP válido');
  const total = rdU16(eocd + 10);
  const cdOff = rdU32(eocd + 16);
  const files = {};
  let pos = cdOff;
  for(let n = 0; n < total; n++){
    if(rdU32(pos) !== 0x02014b50) break;
    const method = rdU16(pos + 10);
    const csize = rdU32(pos + 20);
    const lhOff = rdU32(pos + 42);
    const namelen = rdU16(pos + 28);
    let nm = '';
    for(let k = 0; k < namelen; k++) nm += String.fromCharCode(u8[pos + 46 + k]);
    const lh = lhOff;
    const lnamelen = rdU16(lh + 26);
    const lextralen = rdU16(lh + 28);
    const dataStart = lh + 30 + lnamelen + lextralen;
    const data = u8.subarray(dataStart, dataStart + csize);
    if(method === 0){
      files[nm] = data;
    }else if(method === 8){
      files[nm] = inflateRawBytes(data);
    }else{
      throw new Error('ZIP método ' + method + ' no soportado');
    }
    pos += 46 + namelen + rdU16(pos + 30) + rdU16(pos + 32);
  }
  return files;
}

function decText(u8){
  try{ return new TextDecoder('UTF-8').decode(u8); }catch(e){ return String.fromCharCode.apply(null, u8); }
}

// Lee los textos de un .xlsx del que ya se extrajeron las entradas del ZIP.
function parseSharedStringsXML(xml){
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const out = [];
  const siEls = doc.getElementsByTagName('si');
  for(let i = 0; i < siEls.length; i++){
    const tEls = siEls[i].getElementsByTagName('t');
    let s = '';
    for(let j = 0; j < tEls.length; j++) s += (tEls[j].textContent || '');
    out.push(s);
  }
  return out;
}

// Convierte la hoja de un .xlsx a filas (arreglos), igual que parseCSV.
function parseSheetXML(xml, shared){
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const rows = [];
  const rowEls = doc.getElementsByTagName('row');
  for(let i = 0; i < rowEls.length; i++){
    const rowMap = {};
    let maxCol = -1;
    const cells = rowEls[i].getElementsByTagName('c');
    let seq = 0;
    for(let j = 0; j < cells.length; j++){
      const c = cells[j];
      const ref = c.getAttribute('r') || '';
      let col = seq;
      const m = /^([A-Za-z]+)/.exec(ref);
      if(m){ col = 0; const letters = m[1].toUpperCase(); for(let k = 0; k < letters.length; k++) col = col * 26 + (letters.charCodeAt(k) - 64) - 1; }
      let val = '';
      const t = c.getAttribute('t') || '';
      if(t === 'inlineStr'){
        const tEls = c.getElementsByTagName('t');
        if(tEls.length) val = tEls[0].textContent || '';
      }else if(t === 's'){
        const vEls = c.getElementsByTagName('v');
        if(vEls.length){
          const idx = parseInt(vEls[0].textContent || '0', 10);
          val = shared && shared[idx] != null ? shared[idx] : '';
        }
      }else if(t === 'str' || t === 'e' || t === ''){
        const vEls = c.getElementsByTagName('v');
        if(vEls.length) val = vEls[0].textContent || '';
      }else if(t === 'n'){
        const vEls = c.getElementsByTagName('v');
        if(vEls.length) val = vEls[0].textContent || '';
      }
      rowMap[col] = val;
      if(col > maxCol) maxCol = col;
      seq++;
    }
    const arr = [];
    for(let k = 0; k <= maxCol; k++) arr.push(rowMap[k] != null ? rowMap[k] : '');
    rows.push(arr);
  }
  return rows;
}

// Parsea un archivo .xls en formato XML 2003 (el mismo que genera downloadXLS)
// y devuelve un arreglo de filas, para poder importarlo en la app igual que un CSV.
function parseExcelXML(text){
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const rows = [];
  const rowEls = doc.getElementsByTagName('Row');
  for(let i = 0; i < rowEls.length; i++){
    const cells = rowEls[i].getElementsByTagName('Cell');
    const row = [];
    for(let j = 0; j < cells.length; j++){
      const dataEls = cells[j].getElementsByTagName('Data');
      row.push(dataEls.length ? (dataEls[0].textContent || '') : '');
    }
    rows.push(row);
  }
  return rows;
}

// ¿El archivo importado es un .xls de Excel (XML 2003) en vez de un CSV?
function isExcelXMLFile(file, text){
  const name = String(file && file.name || '').toLowerCase();
  if(name.endsWith('.xls')) return true;
  return String(text || '').trim().startsWith('<?xml');
}

// Exporta los productos a un archivo Excel (.xls) que abre directo sin errores
// ni apóstrofos. El CSV no podía hacerlo: Excel detecta la columna de códigos
// como número (por la mayoría de códigos numéricos) y marca como "errores" los
// alfanuméricos (los INGCO salían sin código). Con .xls cada columna declara
// su tipo (Texto para códigos, Número para precios) y Excel no infiere nada.
// La columna IMAGEN solo marca si el producto tiene foto guardada en este
// dispositivo: las fotos completas se respaldan con "Exportar backup" (JSON).
function exportProductosExcel(){
  if(db.productos.length === 0){
    toast('No hay productos para exportar', 'error');
    return;
  }
  // Manuales: CODIGO | DESCRIPCION | MARCA | PRECIO DISTRIBUIDOR | DESCUENTO | PRECIO DE COMPRA | PRECIO DE VENTA | ...
  // Eléctricas: conserva su estructura (precio compra / precio marca / precio venta).
  const manual = currentModo !== 'electrico';
  const header = manual
    ? ['CODIGO','DESCRIPCION','MARCA','PRECIO DISTRIBUIDOR','DESCUENTO (%)','PRECIO DE COMPRA','PRECIO DE VENTA','CODIGO DE BARRAS','CATEGORIA','STOCK','STOCK MIN','IMAGEN']
    : ['CODIGO','CODIGO DE BARRAS','DESCRIPCION','MARCA','CATEGORIA','PRECIO COMPRA','PRECIO MARCA','PRECIO VENTA','STOCK','STOCK MIN','CARACTERISTICAS','IMAGEN'];
  const types = manual
    ? ['text','text','text','number','number','number','number','text','text','number','number','text']
    : ['text','text','text','text','text','number','number','number','number','number','text','text'];
  const rows = db.productos.map(p => manual ? [
    p.codigo || '', p.nombre, p.marca || '',
    precioDistribuidorDe(p), descuentoDe(p), Number(p.precioCompra) || 0, Number(p.precioVenta) || 0,
    p.codigoBarras || '', p.categoria || '', p.stock, p.stockMin,
    getImage(p.id) ? '[foto local]' : ''
  ] : [
    p.codigo || '', p.codigoBarras || '', p.nombre, p.marca || '', p.categoria || '',
    p.precioCompra, p.precioMarca, p.precioVenta, p.stock,
    p.stockMin,
    p.caracteristicas || '',
    getImage(p.id) ? '[foto local]' : ''
  ]);
  downloadXLSX(`stockferre_productos_${boliviaDateKey()}.xlsx`, [{ name: 'Productos', header, rows, types }]);
  toast('Productos exportados a Excel (las fotos se respaldan con "Exportar backup")', 'success');
}

// Importa un archivo Excel/CSV de inventario (CODIGO, DESCRIPCION, ..., STOCK) para
// actualizar el stock y el código de barras de productos que YA existen.
// No crea productos nuevos (para eso está la importación de Productos, que
// sí incluye precios).
function importInventarioCSV(file){
  readTableFile(file, (rows)=>{
    try{
      const headers = rows[0].map(normalizeHeader);
      const idx = {
        codigo: headers.indexOf('CODIGO'),
        codigoBarras: headers.findIndex(h => h.includes('BARRA') || h.includes('BARCODE')),
        stock: headers.findIndex(h => h.includes('STOCK') || h.includes('CANTIDAD'))
      };
      if(idx.codigo === -1 || idx.stock === -1){
        toast('El archivo debe tener al menos columnas CODIGO y STOCK', 'error');
        return;
      }
      let actualizados = 0, noEncontrados = 0;
      const actualizadosList = [];
      for(let i = 1; i < rows.length; i++){
        const r = rows[i];
        const codigo = String(r[idx.codigo] || '').trim();
        if(!codigo) continue;
        const p = getProductoByCodigo(codigo);
        if(!p){ noEncontrados++; continue; }
        const stockAnterior = p.stock || 0;
        const nuevoStock = parseFloat(String(r[idx.stock] ?? '').replace(',','.'));
        if(!isNaN(nuevoStock)) p.stock = nuevoStock;
        if(idx.codigoBarras > -1){
          const cb = String(r[idx.codigoBarras] || '').trim();
          if(cb) p.codigoBarras = cb;
        }
        touchProducto(p);
        markInventarioActualizado(p.id);
        logInventarioHistorial(p, p.stock - stockAnterior, 'importación Excel');
        actualizadosList.push(p);
        actualizados++;
      }
      saveDB();
      syncProductoDocs(actualizadosList, currentModo); // el stock exacto también va a la nube
      renderInventario();
      renderProductos();
      renderHistorial();
      toast(`Inventario importado: ${actualizados} actualizados${noEncontrados ? ', ' + noEncontrados + ' no encontrados' : ''}`, 'success');
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo Excel/CSV. Verifica el formato.', 'error');
    }
  });
}

function exportVentasCSV(){
  if(db.ventas.length === 0){
    toast('No hay ventas para exportar', 'error');
    return;
  }
  const header = ['FECHA','CODIGO','PRODUCTO','CANTIDAD','PRECIO UNITARIO','TOTAL','METODO DE PAGO','EFECTIVO','QR','QR PERSONA'];
  const types = ['text','text','text','number','number','number','text','number','number','text'];
  const rows = _ordenarVentasAsc(db.ventas).map(v => [
    fmtExcelFecha(v.fecha), v.codigo, v.nombre, Number(v.cantidad)||0, Number(v.precioUnitario)||0, Number(v.total)||0, v.metodoPago,
    Number(efectivoMontoDeVenta(v))||0, Number(qrMontoDeVenta(v))||0, v.qrPersona || ''
  ]);
  downloadXLSX(`stockferre_ventas_${boliviaDateKey()}.xlsx`, [{ name: 'Ventas', header, rows, types }]);
  toast('Ventas exportadas a Excel', 'success');
}

// Devuelve las ventas de un arreglo que corresponden al día/filtro visible en
// la pestaña de Ventas (Hoy, Ayer, Anteayer, fecha del calendario o Todas).
function ventasDeDia(ventasArr){
  const diaKey = ventaFilterDateKey();
  if(!diaKey) return (ventasArr || []).slice();
  return (ventasArr || []).filter(v => ventaFechaKey(v.fecha) === diaKey);
}

// Gastos/préstamos del día dentro de la base de UN modo concreto.
function gastosDelDiaFromDB(dbObj, dia){
  const list = (dbObj.gastosPrestamos || []).filter(g => {
    if(dia && ventaFechaKey(g.fecha) !== dia) return false;
    if(g.modo === 'ninguno') return false;
    return true;
  });
  return dedupeGastosById(list);
}

// CAMBIO y DINERO REAL de un día dentro de la base de UN modo concreto.
function ajustesFromDB(dbObj, dia){
  const a = (dbObj.ajustes && dbObj.ajustes[dia]) || {};
  return {
    cambio: typeof a.cambio === 'number' ? a.cambio : 0,
    dineroReal: (typeof a.dineroReal === 'number') ? a.dineroReal : NaN
  };
}

// Calcula TODA la información de una sección de ventas (listado + gastos +
// ajuste: cambio, dinero real, sobra/falta/cuadra) y devuelve los datos y el
// HTML de la tabla. Sirve para exportar un modo en el PDF.
function computeVentasSectionData(list, allGastos, cambioBase, dineroReal, puntoColor){
  list = _ordenarVentasAsc(list);
  const totalMonto = list.reduce((s,v)=> s + (parseFloat(v.total)||0), 0);
  const efectivoTotal = list.reduce((s,v)=> s + efectivoMontoDeVenta(v), 0);
  const qrTotal = list.reduce((s,v)=> s + qrMontoDeVenta(v), 0);
  const gastosAjustados = allGastos.filter(g => g.ajustar);
  const gastosTotal = gastosAjustados.reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const gastosEfectivo = gastosAjustados.filter(g=> (g.tipoPago||'efectivo') === 'efectivo').reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const gastosQr = gastosAjustados.filter(g=> g.tipoPago === 'qr').reduce((s,g)=> s + (parseFloat(g.bs)||0), 0);
  const totalFinal = cambioBase + totalMonto - gastosTotal;
  const efectivoFinal = cambioBase + efectivoTotal - gastosEfectivo;
  const qrFinal = qrTotal - gastosQr;
  let resultadoHtml = '';
  if(!isNaN(dineroReal) && dineroReal >= 0){
    const diferencia = dineroReal - efectivoFinal;
    if(Math.abs(diferencia) < 0.005){
      resultadoHtml = `<div class="resumen-item total" style="color:#16a34a;"><span class="resumen-label">✅ Cuadra exacto</span></div>`;
    }else if(diferencia > 0){
      resultadoHtml = `<div class="resumen-item" style="color:#d97706;"><span class="resumen-label">💰 Sobran</span><span class="resumen-val">${fmtMoney(diferencia)}</span></div>`;
    }else{
      resultadoHtml = `<div class="resumen-item" style="color:#dc2626;"><span class="resumen-label">⚠️ Faltan</span><span class="resumen-val">${fmtMoney(Math.abs(diferencia))}</span></div>`;
    }
  }
  let rows = '';
  list.forEach((v, i) => {
    // Punto de identificación por modo: naranja para Manuales, amarillo para
    // Eléctricas. Si la venta no trae modo, se busca en el producto y como
    // última opción se usa el color de la sección.
    const punto = (v.modoOrigin || (function(){ try{ const p = getProductoByCodigo(v.codigo); return p && p.modoOrigin; }catch(e){ return ''; } })()) === 'electrico' ? '#f6c000' : '#f26522';
    rows += `<tr>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${i+1}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${fmtHistoryDate(v.fecha)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; font-weight:bold;">${escapeHtml(v.codigo)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;"><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${punto};margin-right:4px;vertical-align:middle;border:1px solid rgba(0,0,0,.2);"></span>${escapeHtml(v.nombre)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; text-align:center;">${v.cantidad}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; text-align:right;">${fmtMoney(v.precioUnitario)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; text-align:right; font-weight:bold;">${fmtMoney(v.total)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${pagoLabel(v)}</td>
    </tr>`;
  });
  let gastosRows = '';
  allGastos.forEach(g => {
    const tp = g.tipoPago === 'qr' ? '📱 QR' : '💵 Efectivo';
    const punto = g.modo === 'electrico' ? '#f6c000' : '#f26522';
    gastosRows += `<tr>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd; font-weight:bold;">${fmtMoney(g.bs)}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;"><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${punto};margin-right:4px;vertical-align:middle;border:1px solid rgba(0,0,0,.2);"></span>${escapeHtml(g.observacion || '-')}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${tp}</td>
      <td style="padding:4px 6px; border-bottom:1px solid #ddd;">${g.ajustar ? 'Si' : 'No'}</td>
    </tr>`;
  });
  return {
    list, allGastos, rows, gastosRows,
    totalMonto, efectivoTotal, qrTotal,
    gastosTotal, gastosEfectivo, gastosQr,
    cambioBase, totalFinal, efectivoFinal, qrFinal,
    dineroReal, resultadoHtml
  };
}

// HTML de las filas del resumen de ventas, con el orden pedido:
// 1) Total vendido, 2) Cambio, 3) Gastos totales, 4) TOTAL FINAL (con Efectivo
// y QR al lado), 5) Dinero real en caja, 6) ¿Sobra o falta?.
function resumenItemsHtml(o, totalLabel, conResultado, basico, apilado, sinReal){
  const cambio = basico ? '' : `<div class="resumen-item"><span class="resumen-label">💰 Cambio / Fondo</span><span class="resumen-val">${fmtMoney(o.cambioBase)}</span></div>`;
  const dineroReal = (basico || sinReal || isNaN(o.dineroReal) || o.dineroReal < 0) ? '' : `<div class="resumen-item" style="border-top:1px dashed #999; margin-top:6px; padding-top:6px;"><span class="resumen-label">💵 Dinero real en caja</span><span class="resumen-val">${fmtMoney(o.dineroReal)}</span></div>`;
  const efQR = apilado
    ? `<div class="resumen-item"><span class="resumen-label">💵 Efectivo</span><span class="resumen-val" style="color:#16a34a">${fmtMoney(o.efectivoFinal)}</span></div>
       <div class="resumen-item"><span class="resumen-label">📱 QR</span><span class="resumen-val" style="color:#2563eb">${fmtMoney(o.qrFinal)}</span></div>`
    : `<div class="resumen-total-row">
        <div class="resumen-item total" style="flex:1;"><span class="resumen-label">${totalLabel}</span><span class="resumen-val">${fmtMoney(o.totalFinal)}</span></div>
        <div class="resumen-items-inline">
          <div class="resumen-item"><span class="resumen-label">💵 Efectivo</span><span class="resumen-val" style="color:#16a34a">${fmtMoney(o.efectivoFinal)}</span></div>
          <div class="resumen-item"><span class="resumen-label">📱 QR</span><span class="resumen-val" style="color:#2563eb">${fmtMoney(o.qrFinal)}</span></div>
        </div>
      </div>`;
  const totalRow = apilado ? `<div class="resumen-item total"><span class="resumen-label">${totalLabel}</span><span class="resumen-val">${fmtMoney(o.totalFinal)}</span></div>` : '';
  return `
    <div class="resumen-item"><span class="resumen-label">Total vendido</span><span class="resumen-val">${fmtMoney(o.totalMonto)}</span></div>
    ${cambio}
    <div class="resumen-item"><span class="resumen-label">Gastos totales</span><span class="resumen-val" style="color:#dc2626">−${fmtMoney(o.gastosTotal)}</span></div>
    ${apilado ? totalRow : ''}
    ${apilado ? '' : efQR}
    ${apilado ? efQR : ''}
    ${dineroReal}
    ${!basico && !sinReal && conResultado ? (o.resultadoHtml || '') : ''}
  `;
}

// Convierte la sección computada de un modo en su bloque HTML (ventas +
// gastos + resumen del ajuste de cuentas).
function buildVentasSectionHtml(sec, titulo, dotColor){
  return `
  <div class="modo-section">
    <h2 style="color:${dotColor};">${titulo}</h2>
    <div class="meta">Total: <strong>${sec.list.length} venta(s)</strong></div>
    <table>
      <thead><tr><th>#</th><th>Fecha</th><th>Código</th><th>Producto</th><th>Cant.</th><th>Precio</th><th>Total</th><th>Pago</th></tr></thead>
      <tbody>${sec.rows}</tbody>
    </table>
    ${sec.allGastos.length ? `
    <h3 style="margin:14px 0 4px; font-size:12px; color:#333;">Gastos / Préstamos (${sec.allGastos.length})</h3>
    <table>
      <thead><tr><th>Monto</th><th>Observación</th><th>Tipo pago</th><th>Ajustar</th></tr></thead>
      <tbody>${sec.gastosRows}</tbody>
    </table>` : ''}
    <div class="resumen">
      <div class="resumen-grid">
        ${resumenItemsHtml(sec, 'TOTAL FINAL', true)}
      </div>
    </div>
  </div>`;
}

// HTML del resumen general (top del PDF), combinando Manuales + Eléctricas.
function buildGeneralResumenHtml(gen, dineroReal, resultadoHtml){
  const o = {
    totalMonto: gen.totalMonto,
    cambioBase: gen.cambioBase,
    gastosTotal: gen.gastosTotal,
    totalFinal: gen.totalFinal,
    efectivoFinal: gen.efectivoFinal,
    qrFinal: gen.qrFinal,
    dineroReal,
    resultadoHtml
  };
  return `
  <div class="general-box">
    <div class="general-title">RESUMEN GENERAL — Manuales + Eléctricas</div>
    <div class="resumen-grid">
      ${resumenItemsHtml(o, 'TOTAL GENERAL', true)}
    </div>
  </div>`;
}

// =========================================================================
//  ENVIAR PDF DE VENTAS POR WHATSAPP (por ahora solo Herramientas Manuales)
//  No toca Firebase: solo lee las ventas ya cargadas, arma el MISMO documento
//  que "Exportar PDF", lo convierte a un archivo PDF real y lo comparte.
// =========================================================================
const WHATSAPP_VENTAS_MANUAL = '59178477336';   // +591 78477336
let _ventasHtmlCaptura = null;

// Prefija cada regla CSS con un selector para que no afecte al resto de la app.
function _scopeCssPdf(cssText, prefix){
  const st = document.createElement('style');
  st.textContent = cssText;
  document.head.appendChild(st);
  let out = '';
  try{
    for(const r of Array.from(st.sheet.cssRules)){
      if(r.type !== 1) continue; // solo reglas normales (ignora @page / @media print)
      const sels = r.selectorText.split(',').map(x=>{
        x = x.trim();
        if(x === 'body' || x === 'html') return prefix;
        if(x === '*') return prefix + ', ' + prefix + ' *';
        return prefix + ' ' + x;
      }).join(',');
      out += sels + '{' + r.style.cssText + '}\n';
    }
  } finally { st.remove(); }
  return out;
}

// Convierte el HTML del reporte en un Blob PDF (sin abrir ventanas).
async function _htmlAPdfBlob(html){
  if(!window.html2pdf){
    if(!window.__LAZY_LIBS__ || !window.__LAZY_LIBS__.html2pdf) throw new Error('Generador de PDF no disponible');
    await window.__LAZY_LIBS__.html2pdf();
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('.no-print').forEach(n => n.remove());
  const css = Array.from(doc.querySelectorAll('style')).map(s => s.textContent).join('\n');
  const styleEl = document.createElement('style');
  styleEl.textContent = _scopeCssPdf(css, '#pdfRootWA') +
    '\n#pdfRootWA{padding:0 !important; min-height:0 !important; display:block !important; background:#fff;}';
  // OJO (causa del PDF en blanco): html2pdf CLONA el elemento con todo su estilo
  // en linea. Si la raiz tenia position:fixed;left:-10000px, la copia tambien
  // quedaba fuera de pantalla y el canvas salia vacio. Ahora la raiz es normal
  // y lo que va fuera de pantalla es un contenedor aparte (que no se clona).
  const wrap = document.createElement('div');
  wrap.style.cssText = 'position:fixed; left:-10000px; top:0; width:740px; height:1px; overflow:visible; pointer-events:none;';
  const root = document.createElement('div');
  root.id = 'pdfRootWA';
  root.style.cssText = 'width:740px; background:#fff; color:#1a1a1a; font-family:Arial,Helvetica,sans-serif;';
  root.innerHTML = doc.body.innerHTML;
  wrap.appendChild(root);
  document.head.appendChild(styleEl);
  document.body.appendChild(wrap);
  try{
    // Espera a que el navegador pinte el contenido antes de capturarlo.
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return await window.html2pdf().set({
      margin: [10, 10, 10, 10],
      image: { type: 'jpeg', quality: 0.95 },
      html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff', scrollX: 0, scrollY: 0, windowWidth: 740 },
      jsPDF: { unit: 'mm', format: 'letter', orientation: 'portrait' },
      pagebreak: { mode: ['css', 'legacy'], avoid: 'tr' }
    }).from(root).outputPdf('blob');
  } finally {
    wrap.remove(); styleEl.remove();
  }
}

// Intenta abrir directo el menu de compartir del celular con TODOS los PDF;
// si el navegador exige un toque nuevo (el PDF tardo en generarse), muestra una
// ventana con el boton final.
async function _entregarWhatsApp(items, texto, numero){
  const files = items.map(it => new File([it.blob], it.nombre, { type: 'application/pdf' }));
  if(navigator.canShare && navigator.canShare({ files })){
    try{ await navigator.share({ files, title: texto, text: texto }); return; }
    catch(e){ if(e && e.name === 'AbortError') return; /* sin permiso: ventana de abajo */ }
  }
  _mostrarEnvioWhatsApp(items, texto, numero);
}

function _mostrarEnvioWhatsApp(items, texto, numero){
  const files = items.map(it => new File([it.blob], it.nombre, { type: 'application/pdf' }));
  const puedeCompartir = !!(navigator.canShare && navigator.canShare({ files }));
  const ov = document.createElement('div');
  ov.style.cssText = 'position:fixed; inset:0; z-index:100000; background:rgba(0,0,0,.65); display:flex; align-items:center; justify-content:center; padding:16px;';
  const box = document.createElement('div');
  box.style.cssText = 'background:#14171c; color:#fff; border-radius:14px; padding:20px; max-width:380px; width:100%; display:flex; flex-direction:column; gap:10px; border:1px solid #2a2f37;';
  const tit = document.createElement('div');
  tit.style.cssText = 'font-size:17px; font-weight:700;';
  tit.textContent = items.length > 1 ? '📄 ' + items.length + ' PDF listos' : '📄 PDF de ventas listo';
  const sub = document.createElement('div');
  sub.style.cssText = 'font-size:13px; opacity:.8;';
  sub.textContent = texto + ' — ' + items.map(i => i.nombre).join(', ');
  box.appendChild(tit); box.appendChild(sub);
  const mkBtn = (txt, cls)=>{ const b = document.createElement('button'); b.type = 'button'; b.className = 'btn ' + cls; b.textContent = txt; b.style.width = '100%'; return b; };
  const cerrar = ()=> ov.remove();

  if(puedeCompartir){
    const bs = mkBtn('📲 Elegir contacto o grupo en WhatsApp', 'btn-success');
    bs.addEventListener('click', async ()=>{
      try{ await navigator.share({ files, title: texto, text: texto }); cerrar(); }
      catch(e){ if(!e || e.name !== 'AbortError') toast('No se pudo compartir: ' + ((e && e.message) || e), 'error'); }
    });
    box.appendChild(bs);
    const nota = document.createElement('div');
    nota.style.cssText = 'font-size:11.5px; opacity:.65;';
    nota.textContent = 'Se abre el menú del celular: elige WhatsApp y el contacto o grupo; se envían todos los PDF juntos.';
    box.appendChild(nota);
  }

  const bc = mkBtn('💬 Descargar PDF y abrir WhatsApp', 'btn-secondary');
  bc.addEventListener('click', ()=>{
    items.forEach((it, i) => setTimeout(()=>{
      const url = URL.createObjectURL(it.blob);
      const a = document.createElement('a');
      a.href = url; a.download = it.nombre;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(()=> URL.revokeObjectURL(url), 60000);
    }, i * 500));
    setTimeout(()=> window.open('https://wa.me/' + (numero || '') + '?text=' + encodeURIComponent(texto), '_blank'), items.length * 500 + 200);
    toast('PDF descargados. En WhatsApp adjúntalos (📎 → Documento). Si el navegador pide permiso para varias descargas, acéptalo.');
  });
  box.appendChild(bc);

  const bx = mkBtn('Cerrar', 'btn-secondary');
  bx.addEventListener('click', cerrar);
  box.appendChild(bx);
  ov.appendChild(box);
  ov.addEventListener('click', (e)=>{ if(e.target === ov) cerrar(); });
  document.body.appendChild(ov);
}

async function enviarVentasWhatsApp(){
  const esInvitado = currentRole === 'guest';
  if(!esInvitado && currentModo !== 'manual' && currentModo !== 'electrico'){
    toast('Este botón funciona en Manuales, Eléctricas o en el modo Invitado.', 'error');
    return;
  }
  const btn = document.getElementById('btnEnviarVentasWA');
  const txtOrig = btn ? btn.textContent : '';
  const progreso = (t)=>{ if(btn) btn.textContent = t; };
  if(btn){ btn.disabled = true; btn.textContent = '⏳ Generando PDF...'; }
  try{
    const limpiar = (t)=> t.replace(/[^\w\-]+/g, '-').replace(/-+/g, '-');
    if(esInvitado){
      // INVITADO: 3 PDF -> "Ventas", "Detalle Manuales" y "Detalle Eléctricas"
      const dia = ventaFilterDateKey() || dateKeyOffset(0);
      const docs = [];
      const htmlVentas = buildInvitadoVentasHtml(false);
      if(htmlVentas) docs.push({ nombre: 'Ventas-' + limpiar(dia) + '.pdf', html: htmlVentas });
      docs.push({ nombre: 'Detalle-Manuales-' + limpiar(dia) + '.pdf', html: buildModoDetalleHtml('manual', false) });
      docs.push({ nombre: 'Detalle-Electricas-' + limpiar(dia) + '.pdf', html: buildModoDetalleHtml('electrico', false) });
      const items = [];
      for(let i = 0; i < docs.length; i++){
        progreso('⏳ PDF ' + (i + 1) + ' de ' + docs.length + '...');
        items.push({ blob: await _htmlAPdfBlob(docs[i].html), nombre: docs[i].nombre });
      }
      await _entregarWhatsApp(items, '🧾 Ventas del día ' + dia, '');
    } else {
      // DUEÑO (Manuales o Eléctricas): un solo PDF del modo que está viendo.
      const cap = await new Promise((ok, no)=>{
        _ventasHtmlCaptura = (html, diaFmt, label)=> ok({ html, diaFmt, label });
        try{ exportVentasPDF(); } catch(e){ _ventasHtmlCaptura = null; return no(e); }
        if(_ventasHtmlCaptura){ _ventasHtmlCaptura = null; no(new Error('No se pudo armar el reporte')); }
      });
      const blob = await _htmlAPdfBlob(cap.html);
      const nombre = limpiar('Ventas-' + cap.label + '-' + cap.diaFmt) + '.pdf';
      await _entregarWhatsApp([{ blob, nombre }], (currentModo === 'manual' ? '🛠️' : '⚡') + ' Ventas ' + cap.label + ' — ' + cap.diaFmt, currentModo === 'manual' ? WHATSAPP_VENTAS_MANUAL : '');
    }
  } catch(err){
    console.error('Enviar ventas WhatsApp:', err);
    toast('No se pudo generar el PDF: ' + ((err && err.message) || err), 'error');
  } finally {
    _ventasHtmlCaptura = null;
    if(btn){ btn.disabled = false; btn.textContent = txtOrig; }
  }
}

function exportVentasPDF(){
  const dia = ventaFilterDateKey() || 'todas';
  const diaFmt = dia === 'todas' ? 'Todas las fechas' : dia;

  // -------------------- DUEÑO: PDF GENERAL (Manuales + Eléctricas) ---------
  if(currentRole === 'admin'){
    // Si el dueño está viendo un modo concreto (Manuales o Eléctricas), exporta
    // SOLO ese modo (sin mezclar ni caja general), con su color y su resumen.
    if(currentModo === 'manual' || currentModo === 'electrico'){
      const modoSn = currentModo;
      const esManSn = modoSn === 'manual';
      const dotColorSn = esManSn ? '#f26522' : '#f6c000';
      const dotLabelSn = esManSn ? 'Manuales' : 'Eléctricas';
      const emojiSn = esManSn ? '🛠️' : '⚡';
      const diaKeySn = ventaFilterDateKey() || dateKeyOffset(0);
      // Usamos el `db` en memoria (que, al estar el dueño en este modo, es la
      // base de ese modo) y los getters en vivo para que el PDF refleje al
      // instante el CAMBIO / DINERO REAL que se acaba de escribir en pantalla.
      const listSn = ventasDeDia(db.ventas);
      const allGastosSn = gastosPrestamosDelDia();
      const cambioSn = getCambioBase(diaKeySn);
      const dineroRealSn = getDineroReal(diaKeySn);
      const secSn = computeVentasSectionData(listSn, allGastosSn, cambioSn, dineroRealSn, dotColorSn);
      const htmlSn = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Ventas ${dotLabelSn} - ${diaFmt}</title>
<style>
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: letter portrait; margin: 15mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #1a1a1a; margin: 0; padding: 15mm; display:flex; flex-direction:column; min-height:100vh; }
  h1 { font-size: 18px; margin: 0 0 4px 0; color: ${dotColorSn}; }
  h2 { font-size: 14px; margin: 18px 0 6px 0; color: #333; border-bottom: 2px solid ${dotColorSn}; padding-bottom: 3px; }
  .meta { font-size: 10px; color: #666; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: ${dotColorSn}; color: #fff; padding: 5px 6px; text-align: left; font-size: 10px; }
  th:nth-child(5) { text-align: center; }
  th:nth-child(6), th:nth-child(7) { text-align: right; }
  .ventas-section { flex: 1; }
  .resumen-footer { border-top: 2px solid #333; padding-top: 10px; margin-top: auto; }
  .resumen-grid { display: flex; flex-direction: column; gap: 2px; max-width: 260px; margin-left: auto; }
  .resumen-item { display: flex; justify-content: space-between; padding: 3px 0; }
  .resumen-item.total { font-size: 14px; font-weight: bold; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-label { color: #555; }
  .resumen-val { font-weight: bold; }
  .resumen-total-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; flex-wrap: wrap; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-total-row .resumen-item { padding: 0; border: none; }
  .resumen-total-row .resumen-item.total { font-size: 14px; }
  .resumen-items-inline { display: flex; gap: 26px; font-size: 12px; }
  .resumen-items-inline .resumen-label { font-size: 11.5px; }
  .footer { margin-top: 12px; font-size: 9px; color: #999; text-align: center; border-top: 1px solid #ddd; padding-top: 6px; }
  @media print { body { padding: 0; min-height: auto; } .no-print { display: none; } }
</style></head><body>
  <h1>${emojiSn} Ventas ${dotLabelSn}</h1>
  <div class="meta">Fecha: <strong>${diaFmt}</strong> &nbsp;|&nbsp; Total: <strong>${listSn.length} venta(s)</strong></div>
  <div class="ventas-section">
  <table>
    <thead><tr><th>#</th><th>Fecha</th><th>Código</th><th>Producto</th><th>Cant.</th><th>Precio</th><th>Total</th><th>Pago</th></tr></thead>
    <tbody>${secSn.rows}</tbody>
  </table>
  ${secSn.allGastos.length ? `
  <h2>Gastos / Préstamos (${secSn.allGastos.length})</h2>
  <table>
    <thead><tr><th>Monto</th><th>Observación</th><th>Tipo pago</th><th>Ajustar</th></tr></thead>
    <tbody>${secSn.gastosRows}</tbody>
  </table>` : ''}
  </div>
  <div class="resumen-footer">
    <div class="resumen-grid">
      ${resumenItemsHtml(secSn, 'TOTAL FINAL', true, false, true)}
    </div>
    <div class="footer">StockFerre — ${dotLabelSn} — ${diaFmt}</div>
  </div>
  <div class="no-print" style="text-align:center; margin-top:20px;">
    <button onclick="window.print(); window.close();" style="padding:10px 24px; font-size:14px; background:${dotColorSn}; color:#fff; border:none; border-radius:6px; cursor:pointer;">🖨️ Imprimir / Guardar como PDF</button>
  </div>
</body></html>`;
      // Si "Enviar PDF por WhatsApp" pidió el documento, se lo entregamos en vez de abrir la ventana.
      if(typeof _ventasHtmlCaptura === 'function'){
        const _cb = _ventasHtmlCaptura; _ventasHtmlCaptura = null;
        _cb(htmlSn, diaFmt, dotLabelSn);
        return;
      }
      const winSn = window.open('', '_blank');
      if(!winSn){ toast('No se pudo abrir la ventana. Permití pop-ups para esta página.', 'error'); return; }
      winSn.document.write(htmlSn);
      winSn.document.close();
      return;
    }
    const diaKey = ventaFilterDateKey() || dateKeyOffset(0);
    const modos = [
      { dbObj: loadModoDB('manual'), dotColor:'#f26522', dotLabel:'Manuales', emoji:'🛠️' },
      { dbObj: loadModoDB('electrico'), dotColor:'#f6c000', dotLabel:'Eléctricas', emoji:'⚡' }
    ];
    const secciones = modos.map(m => {
      const list = ventasDeDia(m.dbObj.ventas);
      const allGastos = gastosDelDiaFromDB(m.dbObj, ventaFilterDateKey());
      const aj = ajustesFromDB(m.dbObj, diaKey);
      // Puntos de identificación: 🟠 naranja para Manuales, 🟡 amarillo para Eléctricas.
      const punto = m.dotLabel === 'Manuales' ? '#f26522' : '#f6c000';
      const sec = computeVentasSectionData(list, allGastos, aj.cambio, aj.dineroReal, punto);
      sec.dotColor = m.dotColor; sec.dotLabel = m.dotLabel; sec.emoji = m.emoji;
      return sec;
    });

    const gen = {
      totalMonto: secciones.reduce((s,x)=> s + x.totalMonto, 0),
      efectivoFinal: secciones.reduce((s,x)=> s + x.efectivoFinal, 0),
      qrFinal: secciones.reduce((s,x)=> s + x.qrFinal, 0),
      cambioBase: secciones.reduce((s,x)=> s + x.cambioBase, 0),
      gastosTotal: secciones.reduce((s,x)=> s + x.gastosTotal, 0),
      totalFinal: secciones.reduce((s,x)=> s + x.totalFinal, 0)
    };
    let dineroRealGen = NaN;
    if(secciones.every(x => !isNaN(x.dineroReal) && x.dineroReal >= 0)){
      dineroRealGen = secciones.reduce((s,x)=> s + x.dineroReal, 0);
    }
    let resultadoGen = '';
    if(!isNaN(dineroRealGen)){
      const dif = dineroRealGen - gen.efectivoFinal;
      if(Math.abs(dif) < 0.005) resultadoGen = `<div class="resumen-item total" style="color:#16a34a;"><span class="resumen-label">✅ Cuadra exacto</span></div>`;
      else if(dif > 0) resultadoGen = `<div class="resumen-item" style="color:#d97706;"><span class="resumen-label">💰 Sobran</span><span class="resumen-val">${fmtMoney(dif)}</span></div>`;
      else resultadoGen = `<div class="resumen-item" style="color:#dc2626;"><span class="resumen-label">⚠️ Faltan</span><span class="resumen-val">${fmtMoney(Math.abs(dif))}</span></div>`;
    }

    const seccionesHtml = secciones.map(sec => buildVentasSectionHtml(sec, `${sec.emoji} ${sec.dotLabel}`, sec.dotColor)).join('');

    const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Ventas General - ${diaFmt}</title>
<style>
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: letter portrait; margin: 15mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #1a1a1a; margin: 0; padding: 15mm; }
  h1 { font-size: 19px; margin: 0 0 4px 0; color: #333; }
  h2 { font-size: 15px; margin: 18px 0 2px 0; color: #333; border-bottom: 2px solid #333; padding-bottom: 3px; }
  h3 { margin: 14px 0 4px; font-size: 12px; color: #333; }
  .meta { font-size: 10px; color: #666; margin-bottom: 8px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: #333; color: #fff; padding: 5px 6px; text-align: left; font-size: 10px; }
  th:nth-child(5) { text-align: center; }
  th:nth-child(6), th:nth-child(7) { text-align: right; }
  .modo-section { page-break-before: always; }
  .resumen { border-top: 2px solid #333; padding-top: 10px; margin-top: 14px; }
  .resumen-grid { display: flex; flex-direction: column; gap: 2px; max-width: 280px; }
  .resumen-item { display: flex; justify-content: space-between; padding: 3px 0; }
  .resumen-item.total { font-size: 14px; font-weight: bold; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-label { color: #555; }
  .resumen-val { font-weight: bold; }
  .resumen-total-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; flex-wrap: wrap; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-total-row .resumen-item { padding: 0; border: none; }
  .resumen-total-row .resumen-item.total { font-size: 14px; }
  .resumen-items-inline { display: flex; gap: 26px; font-size: 12px; }
  .resumen-items-inline .resumen-label { font-size: 11.5px; }
  .general-box { border: 3px solid #333; border-radius: 10px; padding: 14px 18px; margin-top: 16px; background:#fff; }
  .general-title { font-size: 13px; font-weight: 800; color: #333; margin-bottom: 8px; letter-spacing:.03em; }
  .footer { margin-top: 16px; font-size: 9px; color: #999; text-align: center; border-top: 1px solid #ddd; padding-top: 6px; }
  @media print { body { padding: 0; } .no-print { display: none; } }
</style></head><body>
  <h1>🧾 VENTAS GENERAL</h1>
  <div class="meta">Fecha: <strong>${diaFmt}</strong> &nbsp;|&nbsp; Manuales: <strong>${secciones[0].list.length} venta(s)</strong> &nbsp;|&nbsp; Eléctricas: <strong>${secciones[1].list.length} venta(s)</strong></div>
  ${buildGeneralResumenHtml(gen, dineroRealGen, resultadoGen)}
  ${seccionesHtml}
  <div class="footer">StockFerre — Ventas General — ${diaFmt}</div>
  <div class="no-print" style="text-align:center; margin-top:20px;">
    <button onclick="window.print(); window.close();" style="padding:10px 24px; font-size:14px; background:#333; color:#fff; border:none; border-radius:6px; cursor:pointer;">🖨️ Imprimir / Guardar como PDF</button>
  </div>
</body></html>`;

    const win = window.open('', '_blank');
    if(!win){ toast('No se pudo abrir la ventana. Permití pop-ups para esta página.', 'error'); return; }
    win.document.write(html);
    win.document.close();
    return;
  }

  // -------------------- INVITADO: PDF de su propio día (modo único) --------
  // Primero se muestra la vista previa dentro de la app; desde ahí se exporta.
  const prevHtml = buildInvitadoVentasHtml(true);
  if(!prevHtml){ toast('No hay ventas para exportar', 'error'); return; }
  abrirVistaPreviaPDF('🧾 Ventas del Invitado', prevHtml, ()=> abrirVentanaPDF(buildInvitadoVentasHtml(false)));
}

// Arma el documento del PDF general del invitado (preview=true: versión para
// mostrar dentro de la app, sin el botón de imprimir).
function buildInvitadoVentasHtml(preview){
  const dia = ventaFilterDateKey() || 'todas';
  const diaFmt = dia === 'todas' ? 'Todas las fechas' : dia;
  const list = ventasFiltradas();
  if(!list.length) return '';
  const esMan = currentModo !== 'invitado' && currentModo === 'manual';
  const dotColor = currentModo === 'invitado' ? '#22c55e' : (esMan ? '#f26522' : '#f6c000');
  const dotLabel = currentModo === 'invitado' ? 'Ventas' : (esMan ? 'Manuales' : 'Eléctricas');
  const ajusteDia = dia === 'todas' ? dateKeyOffset(0) : dia;
  const allGastos = dedupeGastosById(gastosPrestamosDelDia());
  const aj = ajustesFromDB(db, ajusteDia);
  const comboCambio = currentModo === 'invitado'
    ? (getCambioForModo(ajusteDia, 'manual') + getCambioForModo(ajusteDia, 'electrico'))
    : aj.cambio;
  const sec = computeVentasSectionData(list, allGastos, comboCambio, aj.dineroReal, dotColor);

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Ventas ${dotLabel} - ${diaFmt}</title>
<style>
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: letter portrait; margin: 15mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #1a1a1a; margin: 0; padding: 15mm; display:flex; flex-direction:column; min-height:100vh; }
  h1 { font-size: 18px; margin: 0 0 4px 0; color: ${dotColor}; }
  h2 { font-size: 14px; margin: 18px 0 6px 0; color: #333; border-bottom: 2px solid ${dotColor}; padding-bottom: 3px; }
  .meta { font-size: 10px; color: #666; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: ${dotColor}; color: #fff; padding: 5px 6px; text-align: left; font-size: 10px; }
  th:nth-child(5) { text-align: center; }
  th:nth-child(6), th:nth-child(7) { text-align: right; }
  .ventas-section { flex: 1; }
  .resumen-footer { border-top: 2px solid #333; padding-top: 10px; margin-top: auto; }
  .resumen-grid { display: flex; flex-direction: column; gap: 2px; max-width: 260px; margin-left: auto; }
  .resumen-item { display: flex; justify-content: space-between; padding: 3px 0; }
  .resumen-item.total { font-size: 14px; font-weight: bold; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-label { color: #555; }
  .resumen-val { font-weight: bold; }
  .resumen-total-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; flex-wrap: wrap; border-top: 2px solid #333; padding-top: 5px; margin-top: 3px; }
  .resumen-total-row .resumen-item { padding: 0; border: none; }
  .resumen-total-row .resumen-item.total { font-size: 14px; }
  .resumen-items-inline { display: flex; gap: 26px; font-size: 12px; }
  .resumen-items-inline .resumen-label { font-size: 11.5px; }
  .footer { margin-top: 12px; font-size: 9px; color: #999; text-align: center; border-top: 1px solid #ddd; padding-top: 6px; }
  @media print { body { padding: 0; min-height: auto; } .no-print { display: none; } }
${preview ? '  body { padding: 12px !important; min-height: auto !important; }\n' : ''}</style></head><body>
  <h1>${currentModo === 'invitado' ? '🧾 Ventas del Invitado' : (esMan ? '🛠️ Ventas Manuales' : '⚡ Ventas Eléctricas')}</h1>
  <div class="meta">Fecha: <strong>${diaFmt}</strong> &nbsp;|&nbsp; Total: <strong>${list.length} venta(s)</strong></div>
  <div class="ventas-section">
  <table>
    <thead><tr><th>#</th><th>Fecha</th><th>Código</th><th>Producto</th><th>Cant.</th><th>Precio</th><th>Total</th><th>Pago</th></tr></thead>
    <tbody>${sec.rows}</tbody>
  </table>
  ${sec.allGastos.length ? `
  <h2>Gastos / Préstamos (${sec.allGastos.length})</h2>
  <table>
    <thead><tr><th>Monto</th><th>Observación</th><th>Tipo pago</th><th>Ajustar</th></tr></thead>
    <tbody>${sec.gastosRows}</tbody>
  </table>` : ''}
  </div>
  <div class="resumen-footer">
    <div class="resumen-grid">
      ${resumenItemsHtml(sec, 'TOTAL FINAL', true, false, true)}
    </div>
    <div class="footer">StockFerre — ${dotLabel} — ${diaFmt}</div>
  </div>
${preview ? '' : `  <div class="no-print" style="text-align:center; margin-top:20px;">
    <button onclick="window.print(); window.close();" style="padding:10px 24px; font-size:14px; background:${dotColor}; color:#fff; border:none; border-radius:6px; cursor:pointer;">🖨️ Imprimir / Guardar como PDF</button>
  </div>
`}
</body></html>`;

  return html;
}

// Importa ventas desde un archivo Excel/CSV (por ejemplo, un backup exportado
// antes). Se agregan como nuevos registros al historial de ventas; NO vuelve a
// descontar del stock (para evitar descontarlo dos veces si esas ventas ya
// habían afectado el stock cuando se registraron originalmente).
function importVentasCSV(file){
  readTableFile(file, (rows)=>{
    try{
      const headers = rows[0].map(normalizeHeader);
      const idx = {
        fecha: headers.indexOf('FECHA'),
        codigo: headers.indexOf('CODIGO'),
        nombre: headers.findIndex(h => h.includes('PRODUCTO') || h.includes('DESCRIPCION')),
        cantidad: headers.indexOf('CANTIDAD'),
        precioUnitario: headers.findIndex(h => h.includes('PRECIO') && h.includes('UNITARIO')),
        total: headers.indexOf('TOTAL'),
        metodoPago: headers.findIndex(h => h.includes('PAGO')),
        efectivo: headers.findIndex(h => h.includes('EFECTIVO')),
        qrMonto: headers.findIndex(h => h === 'QR'),
        qrPersona: headers.findIndex(h => h.includes('PERSONA'))
      };
      if(idx.codigo === -1 || idx.nombre === -1 || idx.total === -1){
        toast('El archivo debe tener al menos columnas CODIGO, PRODUCTO y TOTAL', 'error');
        return;
      }
      let importadas = 0;
      for(let i = 1; i < rows.length; i++){
        const r = rows[i];
        const nombre = String(r[idx.nombre] || '').trim();
        if(!nombre) continue;
        const cantidad = idx.cantidad > -1 ? (parseFloat(String(r[idx.cantidad]).replace(',','.')) || 1) : 1;
        const total = parsePrecio(r[idx.total]);
        const precioUnitario = idx.precioUnitario > -1 ? parsePrecio(r[idx.precioUnitario]) : (cantidad > 0 ? total / cantidad : 0);
        const mp = idx.metodoPago > -1 ? String(r[idx.metodoPago] || '').toLowerCase() : '';
        const metodoPago = mp.includes('mixto') ? 'mixto' : (mp.includes('qr') ? 'qr' : 'efectivo');
        let efectivoMonto = 0, qrMonto = 0;
        if(metodoPago === 'mixto'){
          efectivoMonto = idx.efectivo > -1 ? parsePrecio(r[idx.efectivo]) : 0;
          qrMonto = idx.qrMonto > -1 ? parsePrecio(r[idx.qrMonto]) : (total - efectivoMonto);
        }else if(metodoPago === 'qr'){
          qrMonto = total;
        }else{
          efectivoMonto = total;
        }
        db.ventas.push({
          id: uid('venta'),
          codigo: String(r[idx.codigo] || '').trim() || 'OTRO',
          nombre,
          cantidad,
          precioUnitario,
          total,
          metodoPago,
          qrPersona: idx.qrPersona > -1 ? String(r[idx.qrPersona] || '').trim() : '',
          efectivoMonto,
          qrMonto,
          fecha: idx.fecha > -1 ? fechaImportToStamp(r[idx.fecha]) : todayISO()
        });
        importadas++;
      }
      db.ventas.sort((a,b)=> new Date(b.fecha) - new Date(a.fecha));
      saveDB();
      syncVentaDocs(db.ventas, currentModo); // sube las importadas a la colección compartida
      renderVentas();
      toast(`Ventas importadas: ${importadas} (no se modificó el stock)`, 'success');
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo Excel/CSV. Verifica el formato.', 'error');
    }
  });
}

function exportInventarioCSV(){
  if(db.productos.length === 0){
    toast('No hay productos para exportar', 'error');
    return;
  }
  const header = ['CODIGO','DESCRIPCION','MARCA','CATEGORIA','CODIGO DE BARRAS','STOCK'];
  const types = ['text','text','text','text','text','number'];
  const rows = db.productos.map(p => [
    p.codigo, p.nombre, p.marca||'', p.categoria||'', p.codigoBarras||'', Number(p.stock)||0
  ]);
  downloadXLSX(`stockferre_inventario_${boliviaDateKey()}.xlsx`, [{ name: 'Inventario', header, rows, types }]);
  toast('Inventario exportado a Excel', 'success');
}

/* -------------------------------------------------------------------------
   5. VISTA: PRODUCTOS (tabla, búsqueda, filtro por categoría)
   ------------------------------------------------------------------------- */

function populateCategoryFilter(){
  const sel = document.getElementById('prodFilterCategoria');
  const current = sel.value;
  const cats = getAllCategoryNames();
  sel.innerHTML = '<option value="">Todas las categorías</option>' +
    cats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  if(cats.includes(current)) sel.value = current;
}

function populateCategoryDatalist(){
  const dl = document.getElementById('categoriasList');
  dl.innerHTML = getAllCategoryNames().map(c => `<option value="${escapeHtml(c)}">`).join('');
}

function getAllCategoryNames(){
  const set = new Set(db.categorias.map(c => c.trim()).filter(Boolean));
  db.productos.forEach(p => { if(p.categoria) set.add(p.categoria.trim()); });
  if(currentModo === 'invitado'){
    // Invitado: los dos catálogos juntos (como los productos).
    return Array.from(set).sort((a,b)=> a.localeCompare(b, 'es'));
  }
  // Dueño: solo las categorías de SU base. Un nombre que existe en la lista de
  // este modo pero solo lo usan productos del OTRO modo (categorías mezcladas
  // por datos viejos) no se muestra aquí: cada modo queda con lo suyo, igual
  // que la pestaña de Productos.
  const otro = currentModo === 'manual' ? 'electrico' : 'manual';
  const otroDB = loadModoDB(otro);
  const usadoEnOtro = new Set(((otroDB && otroDB.productos) || [])
    .map(p => normalize(String(p.categoria || ''))).filter(Boolean));
  const usadoAqui = new Set(db.productos
    .map(p => normalize(String(p.categoria || ''))).filter(Boolean));
  return Array.from(set)
    .filter(c => usadoAqui.has(normalize(c)) || !usadoEnOtro.has(normalize(c)))
    .sort((a,b)=> a.localeCompare(b, 'es'));
}

var prodSoloSinFoto = false; // filtro del botón "Productos sin foto"

function updateProdSinFotoUI(cantidad){
  const btn = document.getElementById('btnProdSinFoto');
  const info = document.getElementById('prodSinFotoInfo');
  if(btn){
    btn.classList.toggle('btn-primary', prodSoloSinFoto);
    btn.classList.toggle('btn-secondary', !prodSoloSinFoto);
    btn.textContent = prodSoloSinFoto ? '✖ Ver todos los productos' : '🖼️ Productos sin foto';
  }
  if(info){
    info.hidden = !prodSoloSinFoto;
    if(prodSoloSinFoto){
      info.textContent = cantidad === 0
        ? '🎉 Todos los productos tienen foto.'
        : `🖼️ ${cantidad} producto${cantidad === 1 ? '' : 's'} sin foto.`;
    }
  }
}

function toggleProductosSinFoto(){
  if(!esMaestro()) return;
  prodSoloSinFoto = !prodSoloSinFoto;
  renderProductos();
  if(prodSoloSinFoto) window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderProductos(){
  resetImgLazy();
  populateCategoryFilter();
  populateCategoryDatalist();

  const search = normalize(document.getElementById('prodSearch').value);
  const catFilter = document.getElementById('prodFilterCategoria').value;

  let list = db.productos.slice();
  if(catFilter){
    list = list.filter(p => normalize(p.categoria) === normalize(catFilter));
  }
  if(search){
    list = list.filter(p => productMatchesSearch(p, search));
  }
  // "Productos sin foto": solo en la PC principal (el botón y este filtro se
  // apagan solos si el suich de PC madre se desactiva).
  if(prodSoloSinFoto && !esMaestro()) prodSoloSinFoto = false;
  if(prodSoloSinFoto) list = list.filter(p => !getImage(p.id));
  updateProdSinFotoUI(list.length);
  list.sort((a,b)=> a.nombre.localeCompare(b.nombre, 'es'));

  const grid = document.getElementById('productsGrid');
  renderProductosTarjetas(grid, list);
  updateSidebarProductCount();
}

/* Los productos se muestran en tarjetas, con el mismo formato del catálogo:
   foto, código, descripción, marca, precio de venta y estado del stock.

   El invitado solo consulta. El dueño además ve los botones para editar y
   eliminar, y el botón de autollenar fotos. Tocar el resto de la tarjeta
   abre la ventana de características, igual que antes al tocar la fila. */
let _prodRenderToken = 0;
function renderProductosTarjetas(grid, list){
  if(!grid) return;
  grid.hidden = false;
  if(list.length === 0){
    _prodRenderToken++;
    grid.innerHTML = `<p class="hint prod-grid-empty">No hay productos que coincidan.</p>`;
    return;
  }
  const esInvitado = currentRole === 'guest';
  const cardHtml = (p, idx) => {
    const img = getImage(p.id);
    const countImg = getImageCount(p.id);
    const thumb = img
      ? (idx < IMG_LAZY_FIRST
          ? `<img src="${img}" alt="" data-img-product="${p.id}" decoding="async" loading="lazy">`
          : `<div class="prod-thumb-lazy" data-lazy-img="${p.id}"><span class="ph">🖼️</span></div>`)
      : `<span class="ph">🖼️</span>`;
    const stock = Number(p.stock) || 0;
    const stockMin = Number(p.stockMin) || 0;
    let pillCls = 'ok', pillTxt = 'En stock';
    if(stock <= 0){ pillCls = 'sin'; pillTxt = 'Agotado'; }
    else if(stockMin > 0 && stock <= stockMin){ pillCls = 'pocas'; pillTxt = `Pocas (${stock})`; }
    const acciones = esInvitado ? '' : `
        <span class="guest-card-actions">
          <button class="btn-icon" title="Editar" data-edit-product="${p.id}">✏️</button>
          <button class="btn-icon" title="Buscarle una foto" data-auto-img="${p.id}">🖼️</button>
          <button class="btn-icon master-only" title="Eliminar" data-delete-product="${p.id}">🗑️</button>
        </span>`;
    return `
    <div class="guest-card" data-guest-product="${p.id}">
      <span class="guest-card-img" data-img-product="${p.id}">
        ${thumb}
        ${nuevoTag(p)}
        ${countImg > 1 ? `<span class="nphotos">📷 ${countImg}</span>` : ''}
      </span>
      <span class="guest-card-body">
        <span class="guest-card-code">${escapeHtml(p.codigo || 'S/C')}</span>
        <span class="guest-card-name">${escapeHtml(p.nombre || 'Sin descripción')}</span>
        <span class="guest-card-brand">${escapeHtml(p.marca || 'Sin marca')}</span>
        ${acciones}
        <span class="guest-card-foot">
          <span class="price"><small>Precio</small>${fmtMoney(p.precioVenta)}</span>
          <span class="stock-pill ${pillCls}">${pillTxt}</span>
        </span>
      </span>
    </div>`;
  };
  // Render por tandas: las primeras tarjetas aparecen al instante y el resto
  // se agrega en los siguientes cuadros, así la pestaña abre sin congelarse
  // aunque haya miles de productos. (Solo dibuja; no toca datos.)
  const token = ++_prodRenderToken;
  const FIRST = 48, CHUNK = 120;
  const first = Math.min(FIRST, list.length);
  let html = '';
  for(let i = 0; i < first; i++) html += cardHtml(list[i], i);
  grid.innerHTML = html;
  armImgLazyLoader(grid);
  let pos = first;
  const next = ()=>{
    if(token !== _prodRenderToken || pos >= list.length) return;
    const end = Math.min(pos + CHUNK, list.length);
    let h = '';
    for(let i = pos; i < end; i++) h += cardHtml(list[i], i);
    pos = end;
    grid.insertAdjacentHTML('beforeend', h);
    armImgLazyLoader(grid);
    if(pos < list.length) requestAnimationFrame(next);
  };
  if(pos < list.length) requestAnimationFrame(next);
}

function updateSidebarProductCount(){
  const el = document.getElementById('sidebarProductCount');
  if(el) el.textContent = `${db.productos.length} producto${db.productos.length === 1 ? '' : 's'}`;
}

/* -------------------------------------------------------------------------
   6. VISTA: CATEGORÍAS (botones para filtrar)
   ------------------------------------------------------------------------- */

function renderCategorias(){
  const grid = document.getElementById('categoriesGrid');
  const cats = getAllCategoryNames();

  if(cats.length === 0){
    grid.innerHTML = `<p class="hint">Aún no hay categorías. Agrega una arriba o crea productos con categoría.</p>`;
    return;
  }

  grid.innerHTML = cats.map(c => {
    const count = db.productos.filter(p => normalize(p.categoria) === normalize(c)).length;
    const catProd = db.productos.find(p => normalize(p.categoria) === normalize(c));
    const img = catProd ? getImage(catProd.id) : '';
    const thumb = img
      ? `<img src="${img}" class="cat-thumb" alt="" loading="lazy" decoding="async">`
      : `<div class="cat-thumb cat-thumb-empty">📂</div>`;
    return `
      <div class="stat-card cat-card" style="text-align:left; border:none; position:relative;">
        <button class="btn-icon cat-del-btn" title="Eliminar categoría" data-delete-category="${escapeHtml(c)}">🗑️</button>
        <div data-filter-category="${escapeHtml(c)}" style="cursor:pointer;">
          ${thumb}
          <div class="stat-label">${escapeHtml(c)}</div>
          <div class="stat-value">${count}</div>
        </div>
      </div>`;
  }).join('');

  grid.querySelectorAll('[data-filter-category]').forEach(el=>{
    el.addEventListener('click', ()=>{
      const cat = el.dataset.filterCategory;
      showView('productos');
      document.getElementById('prodFilterCategoria').value = cat;
      renderProductos();
    });
  });

  grid.querySelectorAll('[data-delete-category]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{
      e.stopPropagation();
      const cat = btn.dataset.deleteCategory;
      const count = db.productos.filter(p => normalize(p.categoria) === normalize(cat)).length;
      confirmDialog(
        'Eliminar categoría',
        `¿Eliminar la categoría "${cat}"?\n\nSe quitará de ${count} producto(s). Los productos no se borran, solo quedan sin categoría.`,
        ()=>{
          db.categorias = db.categorias.filter(c => normalize(c) !== normalize(cat));
          db.productos.forEach(p => {
            if(normalize(p.categoria) === normalize(cat)){
              p.categoria = '';
              touchProducto(p);
            }
          });
          saveDB();
          syncProductoDocs(db.productos, currentModo);
          renderCategorias();
          renderProductos();
          toast('Categoría "' + cat + '" eliminada', 'success');
        }
      );
    });
  });
}

/* -------------------------------------------------------------------------
   7. MODAL DE PRODUCTO
   ------------------------------------------------------------------------- */

function openProductModal(producto, prefillCodigo){
  // Producto NUEVO: se usa el mismo formulario que "+ Nuevo producto" de Ingresos
  // (crea el producto y registra su primer ingreso). Editar sigue como antes.
  if(!producto){ openNuevoProductoForm(prefillCodigo); return; }
  const form = document.getElementById('formProducto');
  form.reset();
  populateCategoryDatalist();
  // Código y marca solo los edita la PC maestra; en los demás dispositivos
  // quedan de solo lectura (lo demás es editable para todos).
  ['pCodigo', 'pMarca'].forEach(idEl=>{
    const el = document.getElementById(idEl);
    if(el) el.readOnly = !esMaestro();
  });

  if(producto){
    document.getElementById('modalProductoTitle').textContent = 'Editar producto';
    document.getElementById('pId').value = producto.id;
    document.getElementById('pCodigo').value = producto.codigo;
    document.getElementById('pCodigoBarras').value = producto.codigoBarras || '';
    document.getElementById('pNombre').value = producto.nombre;
    document.getElementById('pMarca').value = producto.marca || '';
    document.getElementById('pCategoria').value = producto.categoria || '';
    // Manuales: distribuidor → descuento → compra → venta. Eléctricas: compra, marca, venta.
    const pManual = !esProductoElectrico(producto);
    document.getElementById('pDistWrap').style.display = pManual ? '' : 'none';
    document.getElementById('pDescWrap').style.display = pManual ? '' : 'none';
    document.getElementById('pMarcaWrap').style.display = pManual ? 'none' : '';
    estadoPreciosProducto.ultimo = 'descuento';
    document.getElementById('pPrecioDistribuidor').value = pManual ? (precioDistribuidorDe(producto) || '') : '';
    document.getElementById('pDescuento').value = pManual ? (descuentoDe(producto) || '') : '';
    document.getElementById('pPrecioCompra').value = producto.precioCompra || '';
    document.getElementById('pPrecioMarca').value = pManual ? '' : (producto.precioMarca || '');
    document.getElementById('pPrecioVenta').value = producto.precioVenta || '';
  }else{
    document.getElementById('modalProductoTitle').textContent = 'Nuevo producto';
    document.getElementById('pId').value = '';
    if(prefillCodigo) document.getElementById('pCodigo').value = prefillCodigo;
  }
  openModal('modalProducto');
}

function handleProductSubmit(e){
  e.preventDefault();
  const data = {
    id: document.getElementById('pId').value || null,
    codigo: document.getElementById('pCodigo').value,
    codigoBarras: document.getElementById('pCodigoBarras').value,
    nombre: document.getElementById('pNombre').value,
    marca: document.getElementById('pMarca').value,
    categoria: document.getElementById('pCategoria').value,
    precioDistribuidor: document.getElementById('pPrecioDistribuidor').value,
    descuento: document.getElementById('pDescuento').value,
    precioCompra: document.getElementById('pPrecioCompra').value,
    precioMarca: document.getElementById('pPrecioMarca').value,
    precioVenta: document.getElementById('pPrecioVenta').value
  };
  if(!data.codigo.trim() || !data.nombre.trim()){
    toast('Código y descripción son obligatorios', 'error');
    return;
  }
  if(document.getElementById('pDistWrap').style.display !== 'none'){
    const dd = numONaN(data.precioDistribuidor), cc = numONaN(data.precioCompra);
    if(!isNaN(dd) && !isNaN(cc) && cc > dd + 0.005){
      toast('El precio de compra no puede ser mayor al precio del distribuidor', 'error');
      return;
    }
  }
  // Evitar duplicar código en otro producto distinto
  const dup = getProductoByCodigo(data.codigo);
  if(dup && dup.id !== data.id){
    toast('Ya existe otro producto con ese código', 'error');
    return;
  }
  const saved = saveProducto(data);
  closeAllModals();
  renderProductos();
  renderCategorias();
  if(saved) toast('Producto guardado', 'success');
  // Si venimos del escáner, refresca el resultado mostrado
  if(saved) renderScanResult(saved.codigo);
}

/* -------------------------------------------------------------------------
   7b. IMAGEN DEL PRODUCTO (local, no Firebase)
   ------------------------------------------------------------------------- */
let imgTargetId = null;
let imgTargetIndex = 0; // foto actualmente visible en el carrusel del modal
let detTargetId = null; // id del producto abierto en la ventana de características

// Muestra la ventana con las características del producto. Los campos que se
// ven aquí coinciden con las columnas del CSV exportar/importar.
// Un producto se considera "de Eléctricas" si su modo de origen lo dice (en el
// invitado viene etiquetado por buildGuestDB) o si el modo activo es eléctrico.
function esProductoElectrico(p){
  if(!p) return false;
  if(p.modoOrigin) return p.modoOrigin === 'electrico';
  return currentModo === 'electrico';
}

function openProductDetails(productId){
  const p = getProductoById(productId);
  if(!p) return;
  detTargetId = productId;
  // Todas las fotos del producto, deslizables.
  const detImgs = getImages(p.id);
  const detImg = document.getElementById('detImg');
  // Si la página en caché es vieja, detImg es un <img>: se muestra la primera foto.
  if(detImg.tagName !== 'DIV'){
    if(detImgs.length){
      detImg.src = detImgs[0];
      detImg.style.display = 'block';
    }else{
      detImg.removeAttribute('src');
      detImg.style.display = 'none';
    }
  }else if(detImgs.length){
    detImg.innerHTML = detImgs.map((src, i)=>`<img src="${src}" alt="Foto ${i+1}" decoding="async">`).join('');
    detImg.style.display = 'flex';
  }else{
    detImg.innerHTML = '';
    detImg.style.display = 'none';
  }
  updateDetImgCounter();
  document.getElementById('detCodigo').textContent = p.codigo || '-';
  document.getElementById('detBarras').textContent = p.codigoBarras || '-';
  document.getElementById('detNombre').textContent = p.nombre || '-';
  document.getElementById('detMarca').textContent = p.marca || '-';
  document.getElementById('detCategoria').textContent = p.categoria || '-';
  document.getElementById('detPCompra').textContent = fmtMoney(p.precioCompra);
  document.getElementById('detPMarca').textContent = fmtMoney(p.precioMarca);
  document.getElementById('detPVenta').textContent = fmtMoney(p.precioVenta);
  document.getElementById('detPDist').textContent = fmtMoney(precioDistribuidorDe(p));
  document.getElementById('detPDesc').textContent = descuentoDe(p) + '%';
  // Manuales: Precio distribuidor → Descuento → Precio de compra → Precio de venta.
  // Eléctricas: "Precio último" + "Precio de venta" (el precio de compra se oculta).
  const detEsElec = esProductoElectrico(p);
  ['detRowDist','detRowDesc'].forEach(id => { const el = document.getElementById(id); if(el) el.style.display = detEsElec ? 'none' : ''; });
  const detRowPCompra = document.getElementById('detPCompra').closest('.detail-row');
  const detRowPMarca = document.getElementById('detPMarca').closest('.detail-row');
  if(detRowPCompra) detRowPCompra.style.display = detEsElec ? 'none' : '';
  if(detRowPMarca){
    detRowPMarca.style.display = detEsElec ? '' : 'none';
    detRowPMarca.classList.toggle('price-guest-hide', !detEsElec);
    const detLblPMarca = detRowPMarca.querySelector('.detail-label');
    if(detLblPMarca) detLblPMarca.textContent = detEsElec ? 'Precio último' : 'Precio de marca';
  }
  document.getElementById('detStock').textContent = p.stock;
  document.getElementById('detStockMin').textContent = p.stockMin || 0;
  document.getElementById('detCaracteristicas').value = detEsElec ? (p.caracteristicas || '') : '';
  // Manuales: sin "Características" (ni cuadro de texto ni botón Guardar).
  const detBloqueCar = document.getElementById('detCaracteristicas').closest('.detail-block');
  if(detBloqueCar) detBloqueCar.style.display = detEsElec ? '' : 'none';
  const detBtnGuardarCar = document.getElementById('btnDetSaveCaract');
  if(detBtnGuardarCar) detBtnGuardarCar.style.display = detEsElec ? '' : 'none';
  const detTitulo = document.querySelector('#modalProductoDetalle .modal-header h3');
  if(detTitulo) detTitulo.textContent = detEsElec ? '📋 Características del producto' : '📋 Detalle del producto';
  // Los invitados no tienen acceso a Ingresos, así que se les oculta el botón.
  const detVerIngresos = document.getElementById('btnDetVerIngresos');
  if(detVerIngresos) detVerIngresos.style.display = currentRole === 'guest' ? 'none' : '';
  // Botón "Vender": abre el modal de venta con este producto (en la fecha del
  // día que se está viendo).
  const detVender = document.getElementById('btnDetVender');
  if(detVender){
    detVender.onclick = ()=>{
      // La venta se abre ENCIMA de Características: al cerrarla se vuelve a ella.
      ocultarModalDebajo('modalProductoDetalle');
      openVentaModal(p);
    };
  }
  openModal('modalProductoDetalle');
}

// Muestra "2 / 3" debajo de las fotos del modal de detalles al deslizar.
function updateDetImgCounter(){
  const carousel = document.getElementById('detImg');
  const counter = document.getElementById('detImgCounter');
  if(!counter || !carousel || carousel.tagName !== 'DIV') return;
  const imgs = carousel.querySelectorAll('img');
  if(imgs.length < 2){ counter.textContent = ''; return; }
  const center = carousel.scrollLeft + carousel.clientWidth / 2;
  let active = 0;
  imgs.forEach((img, i)=>{
    const c = img.offsetLeft + img.offsetWidth / 2;
    if(Math.abs(c - center) < Math.abs(imgs[active].offsetLeft + imgs[active].offsetWidth / 2 - center)) active = i;
  });
  counter.textContent = (active + 1) + ' / ' + imgs.length;
}

// Guarda las características escritas en el recuadro blanco de la ventana del producto.
function saveDetCaracteristicas(){
  const p = getProductoById(detTargetId);
  if(!p){ toast('No se pudo guardar', 'error'); return; }
  if(!esProductoElectrico(p)) return; // Manuales ya no tiene características
  p.caracteristicas = document.getElementById('detCaracteristicas').value;
  touchProducto(p);
  p._carAt = Date.now(); // edición explícita: sobrevive a una "Eliminar características" anterior
  saveDB();
  syncProductoDoc(p); // mantiene el documento del producto en la nube al día
  renderProductos();
  toast('Características guardadas', 'success');
}

function openImageModal(productId){
  const p = getProductoById(productId);
  if(!p) return;
  imgTargetId = productId;
  imgTargetIndex = 0;
  document.getElementById('imgProductName').textContent = p.nombre;
  document.getElementById('imgProductCode').textContent = p.codigo + (p.codigoBarras ? ' · ' + p.codigoBarras : '');
  renderImgCarousel();
  document.getElementById('imgUrlInput').value = '';
  document.getElementById('imgUrlStatus').style.display = 'none';
  document.getElementById('btnImgLoadUrl').disabled = false;
  openModal('modalImagen');
}

// Dibuja todas las fotos del producto en el carrusel (se desliza al arrastrar).
function renderImgCarousel(){
  const imgs = getImages(imgTargetId);
  const carousel = document.getElementById('imgPreview');
  const wrap = document.getElementById('imgPreviewWrap');
  const info = document.getElementById('imgPreviewInfo');
  const removeBtn = document.getElementById('btnImgRemove');
  if(!carousel) return;
  // Si la página en caché es vieja, imgPreview es un <img> y no un carrusel:
  // se usa el modo simple (una sola foto a la vez).
  if(carousel.tagName !== 'DIV'){
    if(imgs.length){
      carousel.src = imgs[0];
      carousel.style.display = 'block';
      if(removeBtn) removeBtn.style.display = '';
    }else{
      carousel.removeAttribute('src');
      carousel.style.display = 'none';
      if(removeBtn) removeBtn.style.display = 'none';
    }
    if(wrap) wrap.style.display = imgs.length ? 'block' : 'none';
    if(info) info.style.display = 'none';
    return;
  }
  if(imgs.length === 0){
    carousel.innerHTML = '';
    if(wrap) wrap.style.display = 'none';
    if(info) info.style.display = 'none';
    if(removeBtn) removeBtn.style.display = 'none';
    return;
  }
  carousel.innerHTML = imgs.map((src, i)=>`<img src="${src}" alt="Foto ${i+1}" data-index="${i}" decoding="async">`).join('');
  if(wrap) wrap.style.display = 'block';
  if(info) info.style.display = 'flex';
  if(removeBtn) removeBtn.style.display = '';
  carousel.scrollLeft = 0;
  updateImgIndicator();
}

// Actualiza el contador, los puntos y las flechas según la foto visible.
function updateImgIndicator(){
  const carousel = document.getElementById('imgPreview');
  if(!carousel || carousel.tagName !== 'DIV') return;
  // querySelectorAll devuelve un NodeList (sin .map): se convierte a arreglo.
  const imgs = Array.from(carousel.querySelectorAll('img'));
  const total = imgs.length;
  if(!total) return;
  // La foto activa es la que está más cerca del centro del carrusel.
  const center = carousel.scrollLeft + carousel.clientWidth / 2;
  let active = 0;
  imgs.forEach((img, i)=>{
    const c = img.offsetLeft + img.offsetWidth / 2;
    if(Math.abs(c - center) < Math.abs(imgs[active].offsetLeft + imgs[active].offsetWidth / 2 - center)) active = i;
  });
  imgTargetIndex = active;
  const counter = document.getElementById('imgPreviewCounter');
  if(counter) counter.textContent = (active + 1) + ' / ' + total;
  const dots = document.getElementById('imgPreviewDots');
  if(dots) dots.innerHTML = imgs.map((_, i)=>
    `<span class="carousel-dot${i === active ? ' active' : ''}" data-index="${i}"></span>`
  ).join('');
  const prev = document.getElementById('btnImgPrev');
  const next = document.getElementById('btnImgNext');
  if(prev) prev.style.visibility = total > 1 ? 'visible' : 'hidden';
  if(next) next.style.visibility = total > 1 ? 'visible' : 'hidden';
  const removeBtn = document.getElementById('btnImgRemove');
  if(removeBtn) removeBtn.textContent = total > 1 ? `🗑️ Quitar foto ${active + 1}/${total}` : '🗑️ Quitar imagen';
}

// Mueve el carrusel hacia el lado indicado (1 = siguiente, -1 = anterior).
function slideImgCarousel(dir){
  const carousel = document.getElementById('imgPreview');
  if(!carousel || carousel.tagName !== 'DIV') return;
  const imgs = carousel.querySelectorAll('img');
  if(imgs.length < 2) return;
  const next = Math.min(Math.max(imgTargetIndex + dir, 0), imgs.length - 1);
  const targetLeft = imgs[next].getBoundingClientRect().left - carousel.getBoundingClientRect().left + carousel.scrollLeft;
  carousel.scrollTo({ left: targetLeft, behavior: 'smooth' });
  imgTargetIndex = next;
  updateImgIndicator();
}

function handleImgFile(file){
  if(!file || !imgTargetId) return;
  if(getImages(imgTargetId).length >= MAX_IMGS){ toast('Máximo 3 fotos por producto', 'error'); return; }
  compressImage(file).then(data=>{
    return saveImageLocal(imgTargetId, data);
  }).then(ok=>{
    if(ok){
      renderImgCarousel();
      renderProductos();
      toast('Foto añadida en este dispositivo', 'success');
    }else{
      toast('No se pudo guardar la imagen', 'error');
    }
  }).catch(err=>{
    console.error(err);
    toast('No se pudo leer la imagen', 'error');
  });
}

function handleImgUrl(){
  const url = document.getElementById('imgUrlInput').value.trim();
  if(!url || !imgTargetId){ toast('Escribe una URL válida', 'error'); return; }
  if(getImages(imgTargetId).length >= MAX_IMGS){ toast('Máximo 3 fotos por producto', 'error'); return; }
  const btn = document.getElementById('btnImgLoadUrl');
  const status = document.getElementById('imgUrlStatus');
  btn.disabled = true;
  if(status){ status.style.display = 'block'; status.textContent = '⏳ Cargando imagen... (si tarda, se intenta con un proxy)'; }
  fetchImageAsDataURL(url).then(data=>{
    status.textContent = '⏳ Comprimiendo imagen...';
    return compressDataURL(data);
  }).then(compressed=>{
    // Se guarda también el link original: así el export puede mostrar la URL
    // de la foto en la columna IMAGEN (respaldo del origen de cada imagen).
    return saveImageLocal(imgTargetId, compressed, url);
  }).then(ok=>{
    btn.disabled = false;
    if(status) status.style.display = 'none';
    if(ok){
      renderImgCarousel();
      renderProductos();
      document.getElementById('imgUrlInput').value = '';
      toast('Foto añadida (con su link) en este dispositivo', 'success');
    }else{
      toast('No se pudo guardar la imagen', 'error');
    }
  }).catch(err=>{
    btn.disabled = false;
    const msg = (err && err.message) ? err.message : 'No se pudo cargar la imagen desde esa URL.';
    if(status){ status.style.display = 'block'; status.textContent = '⚠️ ' + msg; }
    console.error(err);
    toast('No se pudo cargar la imagen desde esa URL', 'error');
  });
}

// Autollenar imagen: busca en la web la foto del producto y la guarda automáticamente.
// Usa el servidor local (localhost:8765) si está corriendo, si no intenta con proxies CORS.
// Si todo falla, abre Google Imágenes para búsqueda manual.
const LOCAL_PROXY = 'http://localhost:8765';
let localServerOk = null; // null = no probado, true/false = resultado del test
let localServerVersion = 0; // versión del servidor local (2 = verificación estricta)

// Verifica el servidor local y su versión. Los servidores viejos (que no tienen
// /api/product-page) hacen que el autollenado verificdo no funcione.
async function chequearServidorLocal(){
  try{
    const resp = await fetch(LOCAL_PROXY + '/api/ping', {signal: AbortSignal.timeout(3000)});
    const data = await resp.json();
    localServerOk = !!(data && data.ok);
    localServerVersion = (data && data.version) || 1;
  }catch(e){
    localServerOk = false;
    localServerVersion = 0;
  }
  return localServerOk;
}

// Arma las consultas de búsqueda para un producto. La primera (código + marca
// + nombre) es la que mejores resultados da en Bing/Google; las demás son
// respaldos por si la primera no encuentra nada.
function queriesParaProducto(p){
  const qs = [];
  if(!p) return qs;
  const codigo = String(p.codigo || '').trim();
  const marca = String(p.marca || '').trim();
  const nombre = String(p.nombre || '').trim();
  if(codigo && marca && nombre) qs.push([codigo, marca, nombre].join(' '));
  if(codigo && nombre) qs.push([codigo, nombre].join(' '));
  if(codigo && marca) qs.push([codigo, marca].join(' '));
  if(codigo) qs.push(codigo);
  return qs.filter(Boolean);
}

// Normaliza un texto para comparar (minúsculas, sin acentos, solo letras y
// números, colapsando los espacios).
function normToken(s){
  return String(s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

// true si el token aparece como PALABRA COMPLETA en el texto (no como parte
// de otra palabra). Es clave para códigos numéricos: "12399" NO debe contar
// como coincidencia dentro de "512399" ni "123990".
function tokenEnTexto(texto, token){
  if(!token) return false;
  const t = ' ' + String(texto || '') + ' ';
  return t.indexOf(' ' + token + ' ') !== -1;
}

// Puntúa qué tan probable es que una imagen candidata sea la foto real del
// producto: pesa muchísimo que el CÓDIGO aparezca en la página/título/URL de
// la imagen, luego la marca y las palabras del nombre. Las fichas técnicas,
// catálogos y manuales se penalizan.
function puntuarCandidato(c, p){
  const texto = normToken((c.page || '') + ' ' + (c.title || '') + ' ' + (c.image || ''));
  let s = 0;
  const codigo = normToken(p.codigo);
  const marca = normToken(p.marca);
  const nombre = normToken(p.nombre);
  if(codigo && tokenEnTexto(texto, codigo)) s += 15;
  if(marca && marca.length >= 3 && tokenEnTexto(texto, marca)) s += 4;
  if(nombre){
    for(const w of nombre.split(' ')){
      if(w.length >= 3 && tokenEnTexto(texto, w)) s += 1;
    }
  }
  // Penaliza si en la página/título aparece OTRO código parecido (ej. CT13506
  // en vez de CT13316): suele ser otro producto de la misma marca.
  if(codigo && /\D/.test(codigo)){
    const codes = texto.match(/\b(?:ct|ztr|m6t|li-)[a-z0-9-]*/g) || [];
    for(const c2 of codes){
      if(c2 !== codigo && c2.startsWith(codigo.slice(0, 2)) && Math.abs(c2.length - codigo.length) <= 3){
        s -= 8;
      }
    }
  }
  // Las imágenes sin página de producto (solo URL de foto) suelen ser menos
  // confiables que las que vienen de una página de tienda.
  if((c.page || '').length > 8) s += 1;
  if(/ficha|spec|manual|caracter|document|pdf|xlsx/.test(texto)) s -= 6;
  return s;
}

// Descarga (por el servidor local) la página candidata y extrae sus metadatos.
async function obtenerPaginaProducto(pageUrl, codigo){
  const sep = codigo ? '&codigo=' + encodeURIComponent(codigo) : '';
  const resp = await fetch(LOCAL_PROXY + '/api/product-page?url=' + encodeURIComponent(pageUrl) + sep, { signal: AbortSignal.timeout(20000) });
  const data = await resp.json();
  if(data.error) throw new Error(data.error);
  return data;
}

// Confirmación ESTRICTA, solo 2 niveles de evidencia (ninguno acepta "parecido",
// solo el producto exacto):
//   Nivel 1: el código aparece como palabra completa en el título/URL visible Y
//            la página muestra la marca o una palabra del nombre.
//   Nivel 2: el sku/mpn EXACTO de la página (datos JSON-LD del producto) ES el
//            código Y la página muestra la marca o una palabra del nombre.
// Se excluyen páginas de otros productos de la misma familia (CT13506 vs CT13316).
// NOTA: NO se usa "código en el <head>" como evidencia: en sitios como Truper
// el <head> incluye listas de varios productos (con todos sus códigos) y eso
// confirmaba páginas de productos DISTINTOS al buscado.
async function paginaConfirmaProducto(info, p){
  if(!info || !info.url) return false;
  const verText = normToken((info.ogTitle || '') + ' ' + (info.title || '') + ' ' + (info.url || ''));
  const codigo = normToken(p.codigo);
  if(!codigo) return false;

  const marca = normToken(p.marca);
  const nombre = normToken(p.nombre);
  const tienePalabra = () => {
    let w = 0;
    if(marca && marca.length >= 3 && tokenEnTexto(verText, marca)) w += 2;
    if(nombre){
      for(const t of nombre.split(' ')){
        if(t.length >= 3 && tokenEnTexto(verText, t)) w++;
      }
    }
    return w >= 1;
  };
  const codeVisible = tokenEnTexto(verText, codigo);
  const sku = normToken(info.sku || info.mpn || info.modelo);
  const skuExacto = !!(sku && sku === codigo);

  if(/\D/.test(codigo)){
    const codes = verText.match(/\b(?:ct|ztr|m6t|li-)[a-z0-9-]*/g) || [];
    const conflicto = codes.some(c2 => c2 !== codigo && c2.startsWith(codigo.slice(0, 2)) && Math.abs(c2.length - codigo.length) <= 3);
    if(conflicto) return false;
  }

  if(codeVisible && tienePalabra()) return true;
  if(skuExacto && tienePalabra()) return true;
  return false;
}

// Busca la foto de un producto PERO solo guarda imágenes verificadas: consulta
// por consulta (empieza por la más completa), descarga las páginas candidatas
// y exige que confirmen el código exacto del producto. Si ninguna lo confirma,
// NO pone ninguna imagen (mejor vacío que equivocado).
// Devuelve { ok, reason } con el motivo si no se pudo:
//   'sin-servidor'  el server local no responde
//   'sin-busqueda'  los buscadores no respondieron/entregaron nada (red/firewall)
//   'sin-paginas'   la búsqueda dio fotos pero ninguna con página de producto
//   'sin-confirma'  había páginas pero ninguna confirmó el código exacto
async function buscarYGuardarImagen(productId, p, queries){
  if(!localServerOk) return { ok:false, reason:'sin-servidor' };
  let huboCandidatos = false;
  let huboPaginas = false;
  let huboErrorRed = false;
  for(const q of queries){
    let cands = [];
    try{
      const data = await localSearchImages(q);
      cands = data.results || [];
      if(data.sources && (String(data.sources.bing).indexOf('error') === 0 || String(data.sources.yandex).indexOf('error') === 0)){
        huboErrorRed = true;
      }
    }catch(e){ cands = []; }
    if(cands.length) huboCandidatos = true;
    const conPagina = cands.filter(c => c.page);
    if(conPagina.length) huboPaginas = true;
    if(!conPagina.length) continue;
    conPagina.sort((a, b) => puntuarCandidato(b, p) - puntuarCandidato(a, p));

    let verificadas = 0;
    for(const cand of conPagina){
      let info = null;
      try{ info = await obtenerPaginaProducto(cand.page, p.codigo); }catch(e){ continue; }
      if(!info || !info.url) continue;
      let confirmada = false;
      try{ confirmada = await paginaConfirmaProducto(info, p); }catch(e){}
      if(!confirmada) continue;
      verificadas++;
      const imgs = [info.ogImage || '', ...(info.images || [])].filter(Boolean);
      for(const img of imgs){
        try{
          await fetchAndSaveImage(productId, img, true);
          return { ok:true };
        }catch(e){
          // Esta foto no se pudo descargar: probar otra imagen de la misma página.
        }
      }
      if(verificadas >= 3) break;
    }
    // Ninguna página de esta consulta confirmó y dio imagen descargable:
    // pasar a la siguiente consulta.
  }
  if(huboPaginas) return { ok:false, reason:'sin-confirma' };
  if(huboCandidatos) return { ok:false, reason:'sin-paginas' };
  if(huboErrorRed) return { ok:false, reason:'red-bloqueada' };
  return { ok:false, reason:'sin-busqueda' };
}

async function autoFillProductImage(productId){
  const p = getProductoById(productId);
  if(!p) return;
  if(getImages(productId).length >= MAX_IMGS){ toast('Este producto ya tiene 3 fotos', 'error'); return; }
  const queries = queriesParaProducto(p);
  if(!queries.length){ toast('El producto no tiene datos para buscar', 'error'); return; }
  const btn = document.querySelector('[data-auto-img="'+productId+'"]');
  const origText = btn ? btn.textContent : '';
  if(btn){ btn.disabled = true; btn.textContent = '⏳ Buscando...'; }

  try{
    if(localServerOk === null){
      await chequearServidorLocal();
    }
    if(localServerOk && localServerVersion < 2){
      toast('⚠️ El servidor local está desactualizado. Cierra la app y ábrela con "Iniciar StockFerre.bat".', 'error');
      if(btn){ btn.disabled = false; btn.textContent = origText; }
      return;
    }
    const res = await buscarYGuardarImagen(productId, p, queries);
    if(res && res.ok){
      renderProductos();
      toast('✅ Imagen autollenada', 'success');
      if(btn){ btn.disabled = false; btn.textContent = origText; }
      return;
    }
  }catch(e){ console.warn('AutoFill falló:', e); }

  // No se encontró una página que confirme el código exacto: abre Google
  // Imágenes para pegar el link manualmente (así nunca ponemos foto de otro).
  window.open('https://www.google.com/search?q='+encodeURIComponent(queries[0])+'&tbm=isch', '_blank', 'noopener');
  toast('⚠️ No se confirmó el código del producto en ninguna página. Copia la dirección de la imagen correcta y pégala en la caja de link.', 'warning');
  if(btn){ btn.disabled = false; btn.textContent = origText; }
}

// Búsqueda de imágenes via servidor local (sin CORS).
async function localSearchImages(query){
  const resp = await fetch(LOCAL_PROXY + '/api/search-images?q='+encodeURIComponent(query), {signal: AbortSignal.timeout(20000)});
  const data = await resp.json();
  if(data.error) throw new Error(data.error);
  return {
    sources: data.sources || {},
    results: (data.results || [])
      .filter(r => r.image && (!r.width || r.width >= 80) && (!r.height || r.height >= 80))
      .map(r => ({ image: r.image, page: r.page || '', title: r.title || '' }))
  };
}

// Búsqueda de imágenes DuckDuckGo via proxies CORS externos (fallback).
async function ddgImageSearchProxy(query){
  const pageUrl = 'https://duckduckgo.com/?q='+encodeURIComponent(query)+'&iar=images&iax=images&ia=images';
  const proxies = [
    'https://api.allorigins.win/raw?url=',
    'https://corsproxy.io/?url='
  ];
  let pageHtml = null;
  for(const proxy of proxies){
    try{
      const resp = await fetch(proxy + encodeURIComponent(pageUrl), {signal: AbortSignal.timeout(8000)});
      if(resp.ok){ pageHtml = await resp.text(); break; }
    }catch(e){ continue; }
  }
  if(!pageHtml) throw new Error('No se pudo acceder a DuckDuckGo');
  const vqdMatch = pageHtml.match(/vqd[=:]["']?([0-9a-zA-Z_-]+)/i);
  if(!vqdMatch) throw new Error('No VQD token');
  const apiUrl = 'https://duckduckgo.com/i.js?l=us-en&o=json&q='+encodeURIComponent(query)+'&vqd='+vqdMatch[1];
  for(const proxy of proxies){
    try{
      const resp = await fetch(proxy + encodeURIComponent(apiUrl), {signal: AbortSignal.timeout(8000)});
      if(resp.ok){
        const apiData = await resp.json();
        if(apiData.results && apiData.results.length > 0){
          for(const r of apiData.results){
            if((r.width||0) >= 100 && (r.height||0) >= 100) return r.image;
          }
          return apiData.results[0].image;
        }
      }
    }catch(e){ continue; }
  }
  return null;
}

// Búsqueda de imágenes en BING vía proxies CORS (fallback desde el navegador,
// sin depender del servidor local). Bing es útil cuando DuckDuckGo está
// bloqueado o lento en la red del local.
async function bingImageSearchProxy(query){
  const proxies = [
    'https://api.allorigins.win/raw?url=',
    'https://corsproxy.io/?url='
  ];
  let html = null;
  for(const proxy of proxies){
    try{
      const pageUrl = 'https://www.bing.com/images/search?q='+encodeURIComponent(query)+'&qft=%2Bfilterui%3aphoto-photo&form=HDRSC2';
      const resp = await fetch(proxy + encodeURIComponent(pageUrl), {signal: AbortSignal.timeout(12000)});
      if(resp.ok){ html = await resp.text(); break; }
    }catch(e){ continue; }
  }
  if(!html) throw new Error('No se pudo acceder a Bing');
  const urls = [];
  const re = /murl&quot;:&quot;([^&]+)/g;
  let m;
  while((m = re.exec(html)) !== null){
    const decoded = m[1].replace(/\\u0026/g,'&').replace(/&amp;/g,'&');
    if(!/^https?:\/\//i.test(decoded)) continue;
    if(!/\.(jpe?g|png|webp|gif|avif)(\?|$)/i.test(decoded)) continue;
    if(!urls.includes(decoded)) urls.push(decoded);
    if(urls.length >= 5) break;
  }
  return urls;
}
async function ddgInstantImage(query){
  const url = 'https://api.duckduckgo.com/?q='+encodeURIComponent(query)+'&format=json';
  const resp = await fetch(url, {signal: AbortSignal.timeout(5000)});
  const data = await resp.json();
  if(data.Image && /^https?:\/\//i.test(data.Image)) return data.Image;
  if(data.AbstractImage && data.AbstractImage.Src && /^https?:\/\//i.test(data.AbstractImage.Src)){
    return data.AbstractImage.Src;
  }
  return null;
}

// Mide las dimensiones reales de un dataURL (para descartar iconos/logos).
function imageDimsDataURL(dataURL){
  return new Promise(res => {
    const img = new Image();
    img.onload = () => res({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => res(null);
    img.src = dataURL;
  });
}

// Descarga una imagen desde URL y la guarda como foto del producto.
// skipRender=true evita redibujar todo el listado (se usa en "Autollenar
// todos", que procesa cientos de productos seguidos).
async function fetchAndSaveImage(productId, url, skipRender){
  const data = await fetchImageAsDataURL(url);
  const compressed = await compressDataURL(data);
  const dims = await imageDimsDataURL(compressed);
  if(!dims || Math.max(dims.w, dims.h) < 200){
    throw new Error('Imagen demasiado pequeña (posible logo o icono)');
  }
  const ok = await saveImageLocal(productId, compressed, url);
  if(!ok) throw new Error('No se pudo guardar');
  if(imgTargetId === productId){
    const imgInput = document.getElementById('imgUrlInput');
    if(imgInput) imgInput.value = '';
    renderImgCarousel();
  }
  if(!skipRender) renderProductos();
}

// Autollenar todos: recorre los productos sin imagen y les busca una foto,
// procesando varios a la vez. Solo guarda imágenes VERIFICADAS (la página del
// producto confirma el código exacto); los que no se puedan confirmar quedan
// sin foto para no mezclarlos con otros productos.
async function autoFillAllProducts(){
  // LOS PRODUCTOS QUE YA TIENEN FOTO NO SE TOCAN NUNCA: solo se procesan los
  // que están 100% sin foto. (Esto asegura que el modo Manuales —que ya tiene
  // sus fotos— no se modifica de ninguna forma aunque se pulse el botón.)
  const sinFoto = db.productos.filter(p => getImages(p.id).length === 0);
  if(!sinFoto.length){ toast('Todos los productos ya tienen foto', 'info'); return; }

  if(localServerOk === null){
    await chequearServidorLocal();
  }
  if(!localServerOk){
    toast('⚠️ El autollenado necesita el servidor local. Cierra la app y ábrela con "Iniciar StockFerre.bat".', 'error');
    return;
  }
  if(localServerVersion < 2){
    toast('⚠️ El servidor local está desactualizado. Cierra la app y ábrela con "Iniciar StockFerre.bat" para cargar el nuevo.', 'error');
    return;
  }

  const lista = sinFoto.filter(p => queriesParaProducto(p).length > 0);

  if(!confirm('Se buscarán imágenes VERIFICADAS para ' + lista.length + ' producto(s) SIN FOTO.\n' +
    'Los que ya tienen foto NO se tocan (ej. todo el modo Manuales).\n' +
    'Solo se guardará la foto si la página del producto confirma su código exacto.\n' +
    'Los que no se confirmen quedarán sin foto (para no equivocarse).\n\nTardará unos minutos. ¿Continuar?')) return;

  const btn = document.getElementById('btnAutoFillAll');
  const origText = btn ? btn.textContent : '';
  if(btn){ btn.disabled = true; }

  let ok = 0, fail = 0, hechas = 0, total = lista.length;
  const motivos = { 'sin-confirma': 0, 'sin-paginas': 0, 'sin-busqueda': 0, 'red-bloqueada': 0, 'sin-servidor': 0 };
  const CONC = 5;
  let idx = 0;

  const actualizarBoton = () => {
    if(btn) btn.textContent = '⏳ ' + (hechas) + '/' + total + ' · ✅ ' + ok + ' · ⚠️ ' + fail;
  };

  async function worker(){
    while(idx < total){
      const i = idx++;
      const p = lista[i];
      const queries = queriesParaProducto(p);
      let res;
      try{
        res = await buscarYGuardarImagen(p.id, p, queries);
      }catch(e){
        console.warn('AutoFill error para ' + p.codigo + ':', e);
        res = { ok:false, reason:'sin-busqueda' };
      }
      if(res && res.ok) ok++;
      else{
        fail++;
        if(res && motivos.hasOwnProperty(res.reason)) motivos[res.reason]++;
        else motivos['sin-busqueda']++;
      }
      hechas++;
      actualizarBoton();
    }
  }

  actualizarBoton();
  await Promise.all(Array.from({ length: CONC }, worker));

  if(btn){ btn.disabled = false; btn.textContent = origText; }
  renderProductos();
  const partes = [];
  if(motivos['sin-confirma']) partes.push('sin página que confirme: ' + motivos['sin-confirma']);
  if(motivos['sin-paginas']) partes.push('sin página de producto: ' + motivos['sin-paginas']);
  if(motivos['sin-busqueda']) partes.push('buscadores sin respuesta: ' + motivos['sin-busqueda']);
  if(motivos['red-bloqueada']) partes.push('red/buscadores bloqueados: ' + motivos['red-bloqueada']);
  toast('✅ ' + ok + ' con foto verificada · ⚠️ ' + fail + ' sin foto' + (partes.length ? ' — ' + partes.join(' · ') : ''), ok > 0 ? 'success' : 'warning');
}

function removeCurrentImage(){
  if(!imgTargetId) return;
  const imgs = getImages(imgTargetId);
  if(imgs.length === 0) return;
  const idx = Math.min(Math.max(imgTargetIndex, 0), imgs.length - 1);
  const nombre = document.getElementById('imgProductName').textContent;
  const texto = imgs.length > 1
    ? `¿Quitar la foto ${idx + 1} de ${imgs.length} de "${nombre}"?`
    : `¿Quitar la imagen de "${nombre}"?`;
  confirmDialog('Quitar foto', texto, ()=>{
    removeImageAtLocal(imgTargetId, idx).then(ok=>{
      if(ok){
        imgTargetIndex = Math.max(0, idx - 1);
        renderImgCarousel();
        renderProductos();
        toast('Foto quitada', 'success');
      }else{
        toast('No se pudo quitar la foto', 'error');
      }
    });
  });
}

/* -------------------------------------------------------------------------
   8. IMPORTAR CSV DE PRODUCTOS
   ------------------------------------------------------------------------- */

// Excel en español guarda "CSV separado por comas" usando en realidad punto y
// coma (porque usa la coma como separador decimal de los precios). Detectamos
// el delimitador real mirando la primera línea del archivo.
function detectDelimiter(text){
  const firstLine = text.split(/\r\n|\r|\n/, 1)[0] || '';
  const candidates = [',', ';', '\t'];
  let best = ',', bestCount = 0;
  candidates.forEach(d=>{
    const count = firstLine.split(d).length - 1;
    if(count > bestCount){ bestCount = count; best = d; }
  });
  return best;
}

// Parser CSV: soporta coma, punto y coma o tabulador como delimitador,
// y campos entre comillas.
function parseCSV(text, delimiter){
  // Quita el BOM (marca de orden de bytes) que Excel agrega al guardar "CSV UTF-8"
  text = text.replace(/^\uFEFF/, '');
  text = text.replace(/\r\n/g,'\n').replace(/\r/g,'\n');
  delimiter = delimiter || detectDelimiter(text);

  // Quita el apóstrofo con que se exportan los códigos para que Excel los lea
  // como texto (ver csvText). Así, al re-importar, '12399 vuelve a ser 12399.
  const clean = f => (f.length && f[0] === "'") ? f.slice(1) : f;

  const rows = [];
  let row = [], field = '', inQuotes = false;

  for(let i = 0; i < text.length; i++){
    const ch = text[i];
    if(inQuotes){
      if(ch === '"'){
        if(text[i+1] === '"'){ field += '"'; i++; }
        else{ inQuotes = false; }
      }else{
        field += ch;
      }
    }else{
      if(ch === '"'){ inQuotes = true; }
      else if(ch === delimiter){ row.push(clean(field)); field = ''; }
      else if(ch === '\n'){ row.push(clean(field)); rows.push(row); row = []; field = ''; }
      else{ field += ch; }
    }
  }
  if(field.length || row.length){ row.push(clean(field)); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}

function normalizeHeader(h){
  return String(h||'')
    .trim().toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g,'') // quita acentos
    .replace(/\s+/g,' ');
}

function parsePrecio(raw){
  if(raw === undefined || raw === null) return 0;
  const cleaned = String(raw).trim().replace(/[^\d.,-]/g,'');
  if(!cleaned) return 0;
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  let normalized;
  if(lastComma > lastDot){
    // Formato latino: "1.234,56" — puntos como miles y coma decimal.
    normalized = cleaned.replace(/\./g,'').replace(',', '.');
  }else if(lastDot > lastComma){
    // Formato US: "1,234.56" — comas como miles y punto decimal.
    normalized = cleaned.replace(/,/g,'');
  }else if(cleaned.includes(',')){
    // Solo coma: "120,5" — la coma es el decimal.
    normalized = cleaned.replace(',', '.');
  }else{
    normalized = cleaned;
  }
  const n = parseFloat(normalized);
  return isNaN(n) ? 0 : n;
}

// Lee cualquier archivo de tabla (CSV, .xls viejo o .xlsx real exportado por la
// app o re-guardado por Excel) y entrega las filas como arreglos de texto.
// Es el mismo lector que usa "Importar Excel" de Productos.
function readTableFile(file, cb){
  const reader = new FileReader();
  reader.onload = (e)=>{
    const u8 = new Uint8Array(e.target.result);
    try{
      let rows = null;
      if(u8.length > 30 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04){
        const files = unzipEntries(e.target.result);
        let sheet = null;
        for(const k in files){
          if(/^xl\/worksheets\/sheet\d+\.xml$/.test(k)){ sheet = files[k]; break; }
        }
        if(!sheet){
          toast('El archivo .xlsx no tiene una hoja de cálculo válida', 'error');
          return;
        }
        const shared = files['xl/sharedStrings.xml']
          ? parseSharedStringsXML(decText(files['xl/sharedStrings.xml']))
          : null;
        rows = parseSheetXML(decText(sheet), shared);
      }else{
        const text = decText(u8).replace(/^\uFEFF/, '');
        rows = isExcelXMLFile(file, text) ? parseExcelXML(text) : parseCSV(text);
      }
      if(!rows || rows.length < 2){
        toast('El archivo no tiene datos', 'error');
        return;
      }
      cb(rows);
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo. Verifica el formato.', 'error');
    }
  };
  reader.onerror = ()=> toast('Error al leer el archivo', 'error');
  reader.readAsArrayBuffer(file);
}

function importProductsCSV(file){
  if(!esMaestro()){
    toast('Importar productos solo está disponible en la PC principal.', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = async (e)=>{
    try{
      // Acepta tres formatos:
      //  - .xlsx real (ZIP): exportado por la app o re-guardado por Excel
      //  - .xls XML 2003 (exportado por versiones viejas de la app)
      //  - CSV (coma, punto y coma o tabulador)
      const u8 = new Uint8Array(e.target.result);
      let rows;
      if(u8.length > 30 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04){
        const files = unzipEntries(e.target.result);
        let sheet = null;
        for(const k in files){
          if(/^xl\/worksheets\/sheet\d+\.xml$/.test(k)){ sheet = files[k]; break; }
        }
        if(!sheet){
          toast('El archivo .xlsx no tiene una hoja de cálculo válida', 'error');
          return;
        }
        const shared = files['xl/sharedStrings.xml']
          ? parseSharedStringsXML(decText(files['xl/sharedStrings.xml']))
          : null;
        rows = parseSheetXML(decText(sheet), shared);
      }else{
        const text = decText(u8).replace(/^\uFEFF/, '');
        rows = isExcelXMLFile(file, text) ? parseExcelXML(text) : parseCSV(text);
      }
      if(rows.length < 2){
        toast('El archivo no tiene datos', 'error');
        return;
      }
      const headers = rows[0].map(normalizeHeader);
      const idx = {
        codigo: headers.indexOf('CODIGO'),
        codigoBarras: headers.findIndex(h => h.includes('BARRA') || h.includes('BARCODE')),
        nombre: headers.findIndex(h => h.includes('DESCRIPCION') || h === 'NOMBRE'),
        marca: headers.indexOf('MARCA'),
        categoria: headers.indexOf('CATEGORIA'),
        // Manuales: PRECIO DISTRIBUIDOR → DESCUENTO → PRECIO DE COMPRA → PRECIO DE VENTA
        precioDistribuidor: headers.findIndex(h => h.includes('DISTRIBUIDOR')),
        descuento: headers.findIndex(h => h.includes('DESCUENTO')),
        // Acepta "PRECIO COMPRA", "PRECIO DE COMPRA", "PRECIO_COMPRA", etc. (sin confundirse con el distribuidor)
        precioCompra: headers.findIndex(h => h.includes('PRECIO') && h.includes('COMPRA') && !h.includes('DISTRIBUIDOR')),
        precioMarca: headers.findIndex(h => h.includes('PRECIO') && h.includes('MARCA') && !h.includes('BARRA')),
        precioVenta: headers.findIndex(h => h.includes('PRECIO') && h.includes('VENTA')),
        stock: headers.findIndex(h => h.includes('STOCK') && !h.includes('MIN')),
        stockMin: headers.findIndex(h => h.includes('STOCK') && h.includes('MIN')),
        // Manuales ya no tiene características: esa columna se ignora (aunque el archivo la traiga).
        caracteristicas: currentModo === 'electrico' ? headers.findIndex(h => h.includes('CARACTERISTICA') || h.includes('OBSERVACION') || h.includes('NOTA')) : -1,
        imagen: headers.findIndex(h => h.includes('IMAGEN') || h.includes('FOTO'))
      };
      if(idx.codigo === -1 || idx.nombre === -1){
        toast('El archivo debe tener al menos columnas CODIGO y DESCRIPCION', 'error');
        return;
      }
      if(idx.precioVenta === -1 || (idx.precioCompra === -1 && idx.precioDistribuidor === -1)){
        toast('No se encontraron las columnas de precio (se importarán los productos, pero revisa los precios manualmente)', 'warning');
      }

      // RAÍZ del problema de duplicados: reimportar el mismo Excel en otro
      // dispositivo generaba ids NUEVOS y subía documentos duplicados. Ahora,
      // antes de importar, se consultan los códigos que YA existen en la nube:
      // si el código ya tiene documento, el producto local adopta ESE id y la
      // importación actualiza el documento existente en vez de duplicarlo.
      let cloudCodeMap = null;
      try{ if(firebaseToggleOn() && typeof firebase !== 'undefined') cloudCodeMap = await buildCloudCodeMap(currentModo); }catch(e){ cloudCodeMap = null; }
      let creados = 0, actualizados = 0, sinCrear = 0;
      const importadosList = [];
      for(let i = 1; i < rows.length; i++){
        const r = rows[i];
        const codigo = String(r[idx.codigo] || '').trim();
        if(!codigo) continue;
        const codigoBarras = idx.codigoBarras > -1 ? String(r[idx.codigoBarras] || '').trim() : '';
        const nombre = String(r[idx.nombre] || '').trim();
        const marca = idx.marca > -1 ? String(r[idx.marca] || '').trim() : '';
        const categoria = idx.categoria > -1 ? String(r[idx.categoria] || '').trim() : '';
        let precioCompra = idx.precioCompra > -1 ? parsePrecio(r[idx.precioCompra]) : 0;
        let precioMarca = idx.precioMarca > -1 ? parsePrecio(r[idx.precioMarca]) : 0;
        // Manuales: cada columna se guarda en su propio campo (distribuidor, descuento, compra).
        // Un archivo viejo sin PRECIO DISTRIBUIDOR usa PRECIO MARCA como distribuidor.
        let pDist, pDesc;
        if(currentModo !== 'electrico'){
          const celDist = idx.precioDistribuidor > -1 ? r[idx.precioDistribuidor] : (idx.precioMarca > -1 ? r[idx.precioMarca] : undefined);
          const celComp = idx.precioCompra > -1 ? r[idx.precioCompra] : undefined;
          const d0 = celdaVacia(celDist) ? NaN : parsePrecio(celDist);
          const c0 = celdaVacia(celComp) ? NaN : parsePrecio(celComp);
          const dsc = parseDescuentoCelda(idx.descuento > -1 ? r[idx.descuento] : undefined, d0, c0);
          const rr = resolverPrecios(d0, dsc, c0);
          if(rr.dist > 0 || rr.compra > 0){ pDist = rr.dist; pDesc = rr.desc; precioCompra = rr.compra; }
          else { precioCompra = 0; }
          precioMarca = 0;
        }
        const precioVenta = idx.precioVenta > -1 ? parsePrecio(r[idx.precioVenta]) : 0;
        const stockVal = idx.stock > -1 ? parsePrecio(r[idx.stock]) : null;
        const stockMinVal = idx.stockMin > -1 ? parsePrecio(r[idx.stockMin]) : null;
        const caracteristicas = idx.caracteristicas > -1 ? String(r[idx.caracteristicas] || '').trim() : '';

        if(categoria) upsertCategoria(categoria);

        let productoId = null;
        const existing = getProductoByCodigo(codigo);
        if(existing){
          existing.nombre = nombre || existing.nombre;
          existing.marca = marca || existing.marca;
          existing.categoria = categoria || existing.categoria;
          existing.codigoBarras = codigoBarras || existing.codigoBarras;
          existing.precioCompra = precioCompra || existing.precioCompra;
          existing.precioMarca = precioMarca || existing.precioMarca;
          existing.precioVenta = precioVenta || existing.precioVenta;
          if(pDist !== undefined){ existing.precioDistribuidor = pDist; existing.descuento = pDesc; existing.precioMarca = 0; }
          if(stockVal !== null) existing.stock = stockVal;
          if(stockMinVal !== null) existing.stockMin = stockMinVal;
          if(caracteristicas){ existing.caracteristicas = caracteristicas; existing._carAt = Date.now(); }
          touchProducto(existing);
          productoId = existing.id;
          importadosList.push(existing);
          actualizados++;
        }else{
          // Los productos NUEVOS solo se crean desde Ingresos: aquí se omiten.
          sinCrear++;
          continue;
        }
        // Si el CSV trae una columna IMAGEN, se guarda la foto en este
        // dispositivo (local, no Firebase). Si el valor es un link (https),
        // se guarda también como el link original de la foto para poder
        // re-exportarlo después (columna IMAGEN con la URL de respaldo).
        if(idx.imagen > -1 && productoId){
          const imgVal = String(r[idx.imagen] || '').trim();
          if(imgVal && (imgVal.startsWith('data:') || /^https?:\/\//i.test(imgVal))){
            // Reemplaza las fotos del producto con la del CSV (una sola foto).
            saveImagesLocal(productoId, [imgVal], /^https?:\/\//i.test(imgVal) ? [imgVal] : ['']);
          }
        }
      }
      saveDB();
      syncProductoDocs(importadosList, currentModo); // los productos importados también van a la nube
      renderProductos();
      renderCategorias();
      toast(`Importación completa: ${actualizados} actualizados` + (sinCrear ? ` · ${sinCrear} producto(s) nuevo(s) omitido(s): los nuevos se registran desde Ingresos` : ''), sinCrear && !actualizados ? 'warning' : 'success');
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo Excel/CSV. Verifica el formato.', 'error');
    }
  };
  reader.onerror = ()=> toast('Error al leer el archivo', 'error');
  reader.readAsArrayBuffer(file);
}

/* -------------------------------------------------------------------------
   9. BACKUP / RESTAURAR (JSON)
   ------------------------------------------------------------------------- */

function exportBackup(){
  // invUpdates = registro local de "últimos inventariados" (para que el orden
  // de la pestaña Inventario también viaje en el backup).
  const data = Object.assign({}, db, { imagenes: imgCache, imgUrl: imgUrlCache, invUpdates: invUpdates || {} });
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `stockferre_backup_${boliviaDateKey()}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast('Backup exportado', 'success');
}

function importBackup(file){
  const reader = new FileReader();
  reader.onload = (e)=>{
    try{
      const parsed = JSON.parse(e.target.result);
      if(!parsed || !Array.isArray(parsed.productos)){
        toast('El archivo no tiene un formato de backup válido', 'error');
        return;
      }
      confirmDialog('Restaurar backup', 'Esto reemplazará todos los productos y categorías actuales. ¿Continuar?', ()=>{
        if(!esMaestro()){
          // PC que no es la maestra: solo restaura ventas e historial; el
          // catálogo lo administra la PC principal.
          const solo = normalizeDB({
            productos: db.productos || [],
            categorias: db.categorias || [],
            contador: db.contador,
            ventas: parsed.ventas || []
          });
          db.ventas = solo.ventas;
          saveDB();
          backfillVentas(currentModo);
          renderVentas();
          toast('Backup restaurado: solo ventas e historial (los productos los maneja la PC principal)', 'success');
          return;
        }
        db = normalizeDB({
          productos: parsed.productos || [],
          categorias: parsed.categorias || [],
          contador: parsed.contador || { producto: (parsed.productos.length || 0) + 1, venta: 1 },
          ventas: parsed.ventas || []
        });
        saveDB();
        syncProductoDocs(db.productos, currentModo); // los productos restaurados también van a la nube
        backfillVentas(currentModo); // las ventas restauradas también suben a la colección compartida
        // Restaura el orden local de inventario ("últimos registrados en este
        // dispositivo") si el backup lo trae.
        if(parsed.invUpdates && typeof parsed.invUpdates === 'object'){
          invUpdates = parsed.invUpdates;
          saveInvUpdates();
        }
        // Restaura las imágenes locales (solo de este dispositivo), incluyendo
        // el link original de cada foto cuando lo tenía. Soporta tanto el
        // formato viejo (1 sola foto) como el nuevo (varias fotos por producto).
        const urlsMap = (parsed.imgUrl && typeof parsed.imgUrl === 'object') ? parsed.imgUrl : {};
        if(parsed.imagenes && typeof parsed.imagenes === 'object'){
          Promise.all(
            Object.keys(parsed.imagenes).map(id => saveImagesLocal(id, parsed.imagenes[id], urlsMap[id] || ''))
          ).then(()=> loadImagesForModo(currentModo));
        }
        renderProductos();
        renderCategorias();
        toast('Backup restaurado correctamente', 'success');
      });
    }catch(err){
      console.error(err);
      toast('No se pudo leer el archivo de backup', 'error');
    }
  };
  reader.readAsText(file, 'UTF-8');
}

/* -------------------------------------------------------------------------
   9b. FOTOS DE LOS PRODUCTOS (exportar / importar SOLO las imágenes)
   -------------------------------------------------------------------------
   Las fotos viven en IndexedDB (no en Firebase): tiendas "imgs_manual" e
   "imgs_electrico". Este respaldo guarda SOLO las fotos (con el link original
   de cada una cuando lo tenía) para poder pasarlas a otro dispositivo sin
   llevar productos, ventas ni stock.
   ------------------------------------------------------------------------- */

function _fotosNormMapa(map){
  const out = {};
  if(!map || typeof map !== 'object') return out;
  Object.keys(map).forEach(id=>{
    const v = map[id];
    let dataArr = [], urlArr = [], cod = '', barras = '';
    if(Array.isArray(v)){
      dataArr = v.filter(x => typeof x === 'string' && x);
    }else if(v && typeof v === 'object'){
      const d = (v.data !== undefined) ? v.data : v.d;
      const u = (v.url !== undefined) ? v.url : v.u;
      dataArr = Array.isArray(d) ? d.filter(Boolean) : (d ? [d] : []);
      urlArr = Array.isArray(u) ? u : (u ? [u] : []);
      cod = v.codigo ? String(v.codigo) : '';
      barras = v.codigoBarras ? String(v.codigoBarras) : '';
    }else if(typeof v === 'string'){
      dataArr = [v];
    }
    dataArr = dataArr.slice(0, MAX_IMGS);
    urlArr = urlArr.slice(0, dataArr.length);
    if(dataArr.length) out[id] = { data: dataArr, url: urlArr, codigo: cod, codigoBarras: barras };
  });
  return out;
}

// Índice de los productos ACTUALES de un modo (por id, código y código de
// barras). Las fotos se guardan ligadas al id del producto, pero al
// reimportar el Excel después de un "Poner todo desde cero" los productos
// reciben ids NUEVOS: el CÓDIGO sigue siendo el mismo, así que sirve para
// reenganchar las fotos exportadas a su producto.
function _productosIndexModo(modo){
  const idx = { byId: {}, byCodigo: {}, byBarras: {} };
  let lista = [];
  try{
    if(currentModo === modo && db && Array.isArray(db.productos)) lista = db.productos;
    else lista = (loadModoDB(modo) || {}).productos || [];
  }catch(e){}
  if(!Array.isArray(lista)) lista = [];
  lista.forEach(p=>{
    if(!p) return;
    if(p.id) idx.byId[p.id] = p;
    const c = p.codigo ? normalize(String(p.codigo)) : '';
    if(c && !idx.byCodigo[c]) idx.byCodigo[c] = p;
    const b = p.codigoBarras ? normalize(String(p.codigoBarras)) : '';
    if(b && !idx.byBarras[b]) idx.byBarras[b] = p;
  });
  return idx;
}

function _codigoYBarrasDeId(idx, id){
  const p = idx.byId[id];
  return {
    codigo: p && p.codigo ? String(p.codigo) : '',
    codigoBarras: p && p.codigoBarras ? String(p.codigoBarras) : ''
  };
}

// Convierte una foto guardada como Blob (versiones viejas de la app) en
// dataURL para que el JSON exportado traiga texto y no un objeto vacío.
function _blobADataURL(blob){
  return new Promise(resolve=>{
    try{
      const fr = new FileReader();
      fr.onload = ()=> resolve(String(fr.result || ''));
      fr.onerror = ()=> resolve('');
      fr.readAsDataURL(blob);
    }catch(e){ resolve(''); }
  });
}

// Reengancha las fotos cuyo id ya no existe en este dispositivo (catálogo
// importado de nuevo = ids nuevos) usando el código / código de barras.
// Devuelve el mapa reescrito con los ids ACTUALES y cuántas no empataron.
function _fotosReenganchar(mapa, modo){
  const idx = _productosIndexModo(modo);
  const out = {};
  let sin = 0;
  Object.keys(mapa).forEach(id=>{
    const e = mapa[id];
    let dest = id;
    if(!idx.byId[id]){
      const c = e.codigo ? normalize(String(e.codigo)) : '';
      const b = e.codigoBarras ? normalize(String(e.codigoBarras)) : '';
      const p = (c && idx.byCodigo[c]) || (b && idx.byBarras[b]) || null;
      if(p && p.id) dest = String(p.id);
      else sin++;
    }
    if(out[dest]){
      out[dest].data = out[dest].data.concat(e.data).slice(0, MAX_IMGS);
      out[dest].url = out[dest].url.concat(e.url).slice(0, MAX_IMGS);
    }else{
      out[dest] = { data: e.data.slice(0, MAX_IMGS), url: e.url.slice(0, MAX_IMGS) };
    }
  });
  return { mapa: out, sin: sin };
}

// Lee TODAS las fotos de ambos modos y las descarga como un .json.
function exportFotosProductos(){
  openImgDB().then(db => new Promise(resolve=>{
    // Guarda también el CÓDIGO de cada producto: si el catálogo del otro
    // dispositivo se creó de nuevo (ids nuevos), el import podrá reenganchar
    // la foto por código aunque el id ya no exista.
    const idxM = _productosIndexModo('manual');
    const idxE = _productosIndexModo('electrico');
    const out = { _tipo: 'stockferre_fotos', version: 1, fecha: new Date().toISOString(), imgs_manual: {}, imgs_electrico: {} };
    const stores = ['imgs_manual', 'imgs_electrico'].filter(s => db.objectStoreNames.contains(s));
    if(!stores.length){ resolve(out); return; }
    let pend = stores.length;
    const tx = db.transaction(stores, 'readonly');
    stores.forEach(s=>{
      const idx = s === 'imgs_manual' ? idxM : idxE;
      const req = tx.objectStore(s).getAll();
      req.onsuccess = ()=>{
        const items = (req.result || []).filter(it => it && it.id);
        Promise.all(items.map(it=>{
          const raw = Array.isArray(it.data) ? it.data : (it.data ? [it.data] : []);
          return Promise.all(raw.map(d=>{
            if(typeof d === 'string' && d) return Promise.resolve(d);
            if(typeof Blob !== 'undefined' && d instanceof Blob) return _blobADataURL(d);
            return Promise.resolve('');
          })).then(arr => ({ it: it, data: arr.filter(Boolean) }));
        })).then(res=>{
          res.forEach(r=>{
            if(!r.data.length) return;
            const it = r.it;
            const urlArr = Array.isArray(it.url) ? it.url : (it.url ? [it.url] : []);
            const cod = _codigoYBarrasDeId(idx, it.id);
            out[s][it.id] = { data: r.data, url: urlArr, codigo: cod.codigo, codigoBarras: cod.codigoBarras };
          });
          if(--pend === 0) resolve(out);
        }).catch(()=>{ if(--pend === 0) resolve(out); });
      };
      req.onerror = ()=>{ if(--pend === 0) resolve(out); };
    });
  })).then(out=>{
    const total = Object.keys(out.imgs_manual).length + Object.keys(out.imgs_electrico).length;
    if(!total){ toast('No hay fotos para exportar', 'error'); return; }
    const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'stockferre_fotos_' + boliviaDateKey() + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('Fotos exportadas (' + total + ' productos)', 'success');
  }).catch(err=>{ console.error('Error exportando fotos', err); toast('No se pudieron exportar las fotos', 'error'); });
}

// Escribe en IndexedDB las fotos importadas (reemplaza las de cada producto
// incluido y deja intactas las de los demás).
function _fotosEscribirEnIndexedDB(manual, electrico){
  return openImgDB().then(db => new Promise(resolve=>{
    const stores = [];
    if(Object.keys(manual).length) stores.push('imgs_manual');
    if(Object.keys(electrico).length) stores.push('imgs_electrico');
    if(!stores.length){ resolve(true); return; }
    const tx = db.transaction(stores, 'readwrite');
    Object.keys(manual).forEach(id=>{
      const r = manual[id];
      tx.objectStore('imgs_manual').put({ id: id, data: r.data, url: r.url }, id);
    });
    Object.keys(electrico).forEach(id=>{
      const r = electrico[id];
      tx.objectStore('imgs_electrico').put({ id: id, data: r.data, url: r.url }, id);
    });
    tx.oncomplete = ()=> resolve(true);
    tx.onerror = ()=>{ console.error('Error escribiendo fotos', tx.error); resolve(false); };
  })).catch(err=>{ console.error('Error escribiendo fotos', err); return false; });
}

function importFotosProductos(file){
  const reader = new FileReader();
  reader.onload = (e)=>{
    try{
      const parsed = JSON.parse(e.target.result) || {};
      let manual = _fotosNormMapa(parsed.imgs_manual);
      let electrico = _fotosNormMapa(parsed.imgs_electrico);
      // Compatibilidad: un backup COMPLETO (JSON) guarda las fotos en "imagenes"
      // (y los links en "imgUrl"), sin separar por modo. En ese caso se asignan
      // al modo actual.
      if(!Object.keys(manual).length && !Object.keys(electrico).length && parsed.imagenes){
        const legacy = _fotosNormMapa(parsed.imagenes);
        const urls = (parsed.imgUrl && typeof parsed.imgUrl === 'object') ? parsed.imgUrl : {};
        Object.keys(legacy).forEach(id=>{
          if(!legacy[id].url.length && urls[id]){
            const u = Array.isArray(urls[id]) ? urls[id] : [urls[id]];
            legacy[id].url = u.slice(0, legacy[id].data.length);
          }
        });
        // El backup trae los productos viejos (con su código): se les copia a
        // las fotos para poder reengancharlas por código en este dispositivo.
        if(Array.isArray(parsed.productos)){
          const codById = {}, barById = {};
          parsed.productos.forEach(p=>{
            if(!p || !p.id) return;
            if(p.codigo) codById[p.id] = String(p.codigo);
            if(p.codigoBarras) barById[p.id] = String(p.codigoBarras);
          });
          Object.keys(legacy).forEach(id=>{
            if(!legacy[id].codigo && codById[id]) legacy[id].codigo = codById[id];
            if(!legacy[id].codigoBarras && barById[id]) legacy[id].codigoBarras = barById[id];
          });
        }
        if(currentModo === 'manual') manual = legacy; else electrico = legacy;
      }
      // REENGANCHE: si el id de una foto ya no existe en este dispositivo
      // (p. ej. el catálogo se volvió a importar y los ids cambiaron), la foto
      // se le asigna al producto con el MISMO CÓDIGO. Así el import "reconoce"
      // las fotos exportadas antes de un "Poner todo desde cero".
      const rM = _fotosReenganchar(manual, 'manual');
      const rE = _fotosReenganchar(electrico, 'electrico');
      manual = rM.mapa;
      electrico = rE.mapa;
      const sin = rM.sin + rE.sin;
      const total = Object.keys(manual).length + Object.keys(electrico).length;
      if(!total){ toast('El archivo no tiene fotos válidas para importar (¿es un JSON exportado con "📤 Exportar fotos" o un backup?)', 'error'); return; }
      const avisoSin = sin
        ? '\n\n⚠️ ' + sin + ' producto(s) del archivo no tienen coincidencia en este dispositivo. Primero importa el Excel de ese modo (para que existan los códigos) y vuelve a intentarlo.'
        : '';
      confirmDialog('Importar fotos',
        'Se importarán las fotos de ' + total + ' productos (se reemplazan las fotos de esos productos en este dispositivo).' + avisoSin + ' ¿Continuar?',
        ()=>{
          _fotosEscribirEnIndexedDB(manual, electrico).then(ok=>{
            if(!ok){ toast('No se pudieron importar las fotos', 'error'); return; }
            return loadImagesForModo(currentModo).then(()=>{
              rerenderCurrentView();
              toast('Fotos importadas (' + total + ' productos' + (sin ? ', ' + sin + ' sin coincidencia' : '') + ')', sin ? 'info' : 'success');
            });
          });
        });
    }catch(err){
      console.error('Error leyendo archivo de fotos', err);
      toast('No se pudo leer el archivo de fotos', 'error');
    }
  };
  reader.onerror = ()=> toast('Error al leer el archivo', 'error');
  reader.readAsText(file, 'UTF-8');
}

// Vacía el catálogo SOLO del modo actual (Manuales o Eléctricas): quita todos
// los productos y categorías de ese modo, tanto localmente como de la nube.
// Se usa antes de reimportar el Excel de ese modo, para que no queden
// mezclados productos del otro modo. Ventas, compras, gastos e historial NO
// se tocan.
function vaciarCatalogo(){
  if(currentRole === 'guest'){ toast('Los invitados no pueden vaciar el catálogo', 'error'); return; }
  if(!esMaestro()){ toast('Solo la PC principal puede vaciar el catálogo', 'error'); return; }
  const nombre = currentModo === 'electrico' ? 'Eléctricas' : 'Manuales';
  confirmDialog('Vaciar catálogo del modo ' + nombre,
    '¿Estás seguro de vaciar todos los productos de ' + nombre + '?\n\nSe eliminarán TODOS los productos y categorías de ' + nombre + ' (en este dispositivo y en la nube). Ventas, compras, gastos e historial NO se tocan. Esta acción no se puede deshacer.',
    ()=>{
      const ids = (db.productos || []).map(p => p.id);
      ids.forEach(id => marcarBorrado('productos', id)); // el vaciado viaja a los otros dispositivos
      db.productos = [];
      db.categorias = [];
      saveDB(); // sube el catálogo vacío (con las tumbas) a la nube
      vaciarProductosNube(ids); // borra también los documentos de producto de la nube
      ids.forEach(id => removeImageLocal(id)); // quita las fotos locales de esos productos
      renderProductos();
      renderCategorias();
      renderInventario();
      document.getElementById('scanResult').innerHTML = '';
      toast('Catálogo de ' + nombre + ' vaciado. Reimporta el Excel de ' + nombre, 'success');
    });
}

// Borra de la nube los documentos de producto de ESTE modo (dueño + categoría),
// en lotes. Incluye los documentos "fantasma" que la nube tenga de este mismo modo
// (otro id, import repetido): si quedaran, volverían al catálogo con la asimilación.
// Nunca toca la colección de otro modo (cada modo tiene la suya).
async function vaciarProductosNube(ids){
  const modo = currentModo;
  const col = fbProductsCol(modo);
  if(!col || !fbConfigOk(modo)) return;
  try{
    const fs = col.firestore;
    const todos = new Set((ids || []).map(id => String(id)));
    try{ const snap = await col.get(); snap.docs.forEach(d => todos.add(String(d.id))); }catch(e){ /* se borran al menos los conocidos */ }
    if(currentModo === modo){
      const tb = (db.tombstones && db.tombstones.productos) || {};
      let nuevas = 0;
      todos.forEach(id => { if(!tb[id]){ marcarBorrado('productos', id); nuevas++; } });
      if(nuevas) saveDB();
    }
    const lista = Array.from(todos);
    for(let i = 0; i < lista.length; i += 450){
      const batch = fs.batch();
      lista.slice(i, i + 450).forEach(id => { batch.delete(col.doc(id)); });
      await batch.commit();
    }
  }catch(e){ console.error('Error vaciando productos de la nube', e); }
}

/* -------------------------------------------------------------------------
   PONER TODO DESDE CERO / BORRAR DATOS DE ESTE DISPOSITIVO — POR DUEÑO Y CATEGORÍA
   -------------------------------------------------------------------------
   Cada modo (🛠️ Manuales, ⚡ Eléctricas) es un dueño + categoría con SUS datos:
     • NUBE: colecciones "stockferre_<tipo>_<modo>" y el documento
       "stockferre/inventario_<modo>" (en el proyecto de Firebase de ESE modo).
       Manuales vive en app-perez-2; Eléctricas y el Invitado en
       app-ferreteria-bd73f (por eso NUNCA se borra "todo el proyecto").
     • LOCAL (este navegador): claves "..._<modo>", su base ampliada (IndexedDB)
       y su tienda de fotos "imgs_<modo>".

   "Poner todo desde cero" → reinicia SOLO el modo desde el que se pulsa:
     nube de ESE modo + marca de generación PROPIA de ese modo (los dispositivos
     limpian solo los datos locales de ese modo al abrir la app).
   "Borrar todos los datos de este dispositivo" → solo LOCAL, solo ese modo;
     no escribe NADA en Firebase.
   ------------------------------------------------------------------------- */

// Colecciones de la nube que pertenecen a UN modo.
function coleccionesDelModo(modo){
  return ['stockferre_productos_', 'stockferre_ventas_', 'stockferre_ajustes_',
          'stockferre_gastosprestamos_', 'stockferre_compras_'].map(n => n + modo);
}

// Marca de generación POR MODO (antes era una sola para todo).
function resetGenKeyFor(modo){ return RESET_GEN_KEY + '_' + modo; }
function resetGenFieldFor(modo){ return 'resetGen_' + modo; }

// Última comprobación de la generación remota hecha en esta sesión
// (para no quemar lecturas del cupo gratis con el vigía de 12 segundos).
let resetGenSessionChecked = false;

// Comprueba si la nube de algún modo fue reiniciada desde OTRO dispositivo. Si
// es así, limpia SOLO los datos locales de ESE modo y recarga la página.
// Devuelve true cuando mandó a recargar (el llamador debe dejar de conectar).
async function checkRemoteResetGen(){
  try{
    if(!firebaseToggleOn() || typeof firebase === 'undefined') return false;
    if(!fbConfigOk('manual') && !fbConfigOk('electrico')) return false;
    const now = Date.now();
    if(resetGenSessionChecked){
      // Máximo una vez cada 5 minutos durante la sesión (siempre la primera).
      let last = 0;
      try{ last = Number(localStorage.getItem('stockferre_reset_gen_checked_v1')) || 0; }catch(e){}
      if(now - last < 5 * 60 * 1000) return false;
    }
    resetGenSessionChecked = true;
    try{ localStorage.setItem('stockferre_reset_gen_checked_v1', String(now)); }catch(e){}
    const limpiados = [];
    // El proyecto 'manual' guarda solo el modo manual y el 'electrico' solo el modo
    // eléctrico (+ invitado): cada modo lee la marca de SU proyecto.
    const modos = ['manual', 'electrico'];
    // IMPORTANTE: la persistencia offline se activa ANTES de la primera lectura. Si se
    // activaba después, Firestore la rechazaba en silencio (failed-precondition) y un
    // ingreso aún sin confirmar se perdía al recargar la página.
    // Además las dos lecturas van EN PARALELO y con 3 s de tope (antes: seguidas, hasta
    // 16 s de espera antes de conectar).
    const snaps = await Promise.all(modos.map(modo => {
      const fs = fsFor(modo);
      if(!fs) return null;
      try{ enableOfflinePersistence(fs, fbProjectKeyFor(modo)); }catch(e){}
      return withTimeout(fs.collection('stockferre').doc('_meta').get(), 3000).catch(() => null);
    }));
    for(let i = 0; i < modos.length; i++){
      const modo = modos[i];
      const fs = fsFor(modo);
      if(!fs) continue;
      try{
        const snap = snaps[i];
        if(!snap || !snap.exists) continue;
        const g = Number((snap.data() || {})[resetGenFieldFor(modo)]) || 0;
        if(!g) continue;
        let local = 0;
        try{ local = Number(localStorage.getItem(resetGenKeyFor(modo))) || 0; }catch(e){}
        if(g <= local) continue;
        // La nube de ESTE modo se reinició DESPUÉS de que este navegador guardó
        // sus datos: se limpian solo los datos locales de este modo.
        try{ localStorage.setItem(resetGenKeyFor(modo), String(g)); }catch(e){}
        await wipeLocalModo(modo);
        limpiados.push(modo);
      }catch(e){ /* ese proyecto no está disponible */ }
    }
    if(!limpiados.length) return false;
    try{ toast('Se limpiaron los datos de ' + limpiados.map(m => MODO_LABELS[m] || m).join(' y ') + ' en este dispositivo para iniciar desde cero', 'success'); }catch(e){}
    setTimeout(()=>{ location.reload(); }, 800);
    return true;
  }catch(e){ return false; }
}

// Borra de la nube SOLO los datos de UN modo: sus colecciones y su documento de
// catálogo (conservando la contraseña de ese dueño). No toca otros modos, ni el
// Invitado, ni la marca de generación.
async function wipeCloudModo(modo, onProgress){
  const fs = fsFor(modo);
  if(!fs) throw new Error('El proyecto de ' + (MODO_LABELS[modo] || modo) + ' no está configurado');
  const nombres = coleccionesDelModo(modo);
  let total = 0;
  for(let n = 0; n < nombres.length; n++){
    const name = nombres[n];
    const col = fs.collection(name);
    for(;;){
      const snap = await withTimeout(col.limit(500).get(), 20000);
      if(!snap || !snap.docs || !snap.docs.length) break;
      const batch = fs.batch();
      snap.docs.forEach(d => batch.delete(d.ref));
      await withTimeout(batch.commit(), 20000);
      total += snap.docs.length;
      if(onProgress) onProgress(name, total);
      if(snap.docs.length < 500) break;
    }
  }
  // Documento de catálogo del modo: se vacía, pero se conserva la contraseña.
  const ref = fs.collection('stockferre').doc('inventario_' + modo);
  let passEnc = null;
  try{
    const s = await withTimeout(ref.get(), 15000);
    if(s && s.exists) passEnc = (s.data() || {})._passEnc || null;
  }catch(e){ /* sin lectura: se reinicia sin contraseña guardada en la nube */ }
  if(passEnc) await withTimeout(ref.set({ _passEnc: passEnc }), 15000);
  else await withTimeout(ref.delete(), 15000);
  return total;
}

// Borra los datos LOCALES de UN solo modo en ESTE navegador: sus claves de
// localStorage/sessionStorage, su copia ampliada (IndexedDB) y su tienda de fotos.
// Conserva: contraseña del modo, marcas de generación, sesión, interruptor de
// Firebase, caché del Service Worker y todo lo de los otros modos.
async function wipeLocalModo(modo){
  const clavePass = passKeyFor(modo);
  const esDelModo = k => {
    if(!k || k === clavePass) return false;
    if(k.indexOf(RESET_GEN_KEY) === 0) return false;
    if(k.indexOf('stockferre_') !== 0 && k.indexOf('fs_') !== 0) return false;
    return k.slice(-(modo.length + 1)) === '_' + modo || k.indexOf('_' + modo + '_') !== -1;
  };
  const legacy = (modo === 'manual') ? [LEGACY_STORAGE_KEY, LEGACY_INV_UPDATES_KEY] : [];
  const borrar = k => esDelModo(k) || legacy.indexOf(k) !== -1;
  try{
    for(let i = localStorage.length - 1; i >= 0; i--){
      const k = localStorage.key(i);
      if(borrar(k)) localStorage.removeItem(k);
    }
  }catch(e){}
  try{
    for(let i = sessionStorage.length - 1; i >= 0; i--){
      const k = sessionStorage.key(i);
      if(borrar(k)) sessionStorage.removeItem(k);
    }
  }catch(e){}
  try{ Object.keys(blobCache).forEach(k => { if(borrar(k)) delete blobCache[k]; }); }catch(e){}
  // Almacén ampliado (IndexedDB "kv"): solo las claves de este modo.
  try{
    const d = await openKV();
    await new Promise(resolve => {
      try{
        const tx = d.transaction(KV_STORE, 'readwrite');
        const os = tx.objectStore(KV_STORE);
        const req = os.openCursor();
        req.onsuccess = ()=>{
          const cur = req.result;
          if(cur){ if(borrar(String(cur.key))) cur.delete(); cur.continue(); }
        };
        tx.oncomplete = ()=> resolve();
        tx.onerror = ()=> resolve();
        tx.onabort = ()=> resolve();
      }catch(e){ resolve(); }
    });
  }catch(e){}
  // Fotos: solo la tienda de ESTE modo.
  try{ await clearImagesForModo(modo); }catch(e){}
  try{ if(currentModo === modo){ db = defaultDB(); invUpdates = {}; } }catch(e){}
}

// Botón "Poner todo desde cero": reinicia SOLO el modo (dueño + categoría) desde
// el que se pulsa. Primero la nube de ese modo, luego este navegador (solo ese modo).
function globalReset(){
  if(currentRole === 'guest' || currentModo === 'invitado'){ toast('Los invitados no pueden hacer esto', 'error'); return; }
  const modo = currentModo;
  const nombre = MODO_LABELS[modo] || modo;
  confirmDialog('Poner todo desde cero — ' + nombre,
    'Esto borra PERMANENTEMENTE los datos de ' + nombre + ' (y SOLO de ' + nombre + '):\n\n' +
    '• Productos y categorías de ' + nombre + '.\n' +
    '• Ventas, ingresos, gastos, deudas, pagos e historial de ' + nombre + '.\n' +
    '• En la nube (Firebase) de ' + nombre + ' y en los dispositivos que usan ' + nombre + ' (se limpian solos al abrir la app).\n\n' +
    'NO se toca el otro dueño/categoría, ni el Modo Invitado. Se conserva la contraseña de ' + nombre + '.\n' +
    'Después deberás importar de nuevo el Excel de ' + nombre + '. ¿Continuar?',
    ()=>{ runGlobalReset(modo); });
}

async function runGlobalReset(modo){
  const btn = document.getElementById('btnGlobalReset');
  const originalText = btn ? btn.textContent : '';
  const nombre = MODO_LABELS[modo] || modo;
  try{
    if(btn){ btn.disabled = true; btn.textContent = '🔄 Preparando…'; }
    // 1) Corta TODO lo que podría seguir subiendo datos viejos.
    disconnectFirebase();
    disconnectGuestFirebase();
    stopSyncWatchdog();
    Object.keys(fbWriteQueues).forEach(k => delete fbWriteQueues[k]);
    Object.keys(fbWriteRetryTimers).forEach(k => {
      if(fbWriteRetryTimers[k]) clearTimeout(fbWriteRetryTimers[k]);
      delete fbWriteRetryTimers[k];
    });
    // 2) NUBE DE ESTE MODO: primero su marca de generación (merge: no pisa la del
    //    otro modo) y después sus colecciones. Los demás modos no se tocan.
    let total = 0;
    const gen = Date.now();
    const conNube = firebaseToggleOn() && typeof firebase !== 'undefined' && fbConfigOk(modo);
    if(conNube){
      const fs = fsFor(modo);
      if(!fs) throw new Error('No se pudo conectar con el proyecto de ' + nombre);
      if(btn) btn.textContent = '🔄 Marcando generación de ' + nombre + '…';
      const marca = { _ts: gen };
      marca[resetGenFieldFor(modo)] = gen;
      await withTimeout(fs.collection('stockferre').doc('_meta').set(marca, { merge: true }), 15000);
      total = await wipeCloudModo(modo, (colName, tot)=>{
        if(btn) btn.textContent = '🗑️ Borrando ' + nombre + ' → ' + colName + ' (' + tot + ')';
      });
    }
    // 3) ESTE NAVEGADOR: solo los datos locales de este modo.
    try{ localStorage.setItem(resetGenKeyFor(modo), String(gen)); }catch(e){}
    if(btn) btn.textContent = '🧹 Limpiando ' + nombre + ' en este dispositivo…';
    await wipeLocalModo(modo);
    toast(conNube
      ? nombre + ' borrado (' + total + ' documentos de la nube). Este dispositivo arranca en blanco en ' + nombre + '.'
      : 'Datos locales de ' + nombre + ' borrados (la sincronización está apagada: la nube no se tocó).', 'success');
    setTimeout(()=>{ location.reload(); }, 800);
  }catch(err){
    console.error('Error al poner todo desde cero', err);
    if(btn){ btn.disabled = false; btn.textContent = originalText; }
    toast('No se pudo completar el borrado: ' + (err && err.message ? err.message : err), 'error');
  }
}

// Botón "Borrar todos los datos de este dispositivo": SOLO local y SOLO el modo
// (dueño + categoría) de la sesión actual. No escribe ni borra nada en Firebase.
function factoryReset(){
  const modo = currentModo;
  const nombre = MODO_LABELS[modo] || modo;
  confirmDialog('Borrar datos de este dispositivo — ' + nombre,
    'Esto borra SOLO la copia local de ' + nombre + ' guardada en ESTE dispositivo (productos, categorías, ventas locales, fotos de ' + nombre + ').\n\n' +
    '• No borra nada de Firebase.\n' +
    '• No toca a los otros dueños/categorías ni a los otros dispositivos.\n' +
    '• Al volver a abrir, los datos compartidos de ' + nombre + ' se descargan de nuevo de la nube.\n\n¿Continuar?',
    async ()=>{
      try{
        // Corta cualquier subida pendiente: aquí NADA debe viajar a la nube.
        disconnectFirebase();
        disconnectGuestFirebase();
        stopSyncWatchdog();
        await wipeLocalModo(modo);
        // Hasta recibir la copia de la nube, este dispositivo no sube su catálogo
        // (vacío) encima del compartido.
        if(modo !== 'invitado'){ try{ localStorage.setItem('fs_esperar_nube_' + modo, '1'); }catch(e){} }
        toast('Datos locales de ' + nombre + ' borrados en este dispositivo', 'success');
        setTimeout(()=>{ location.reload(); }, 600);
      }catch(err){
        console.error('Error borrando datos locales', err);
        toast('No se pudo completar el borrado local: ' + (err && err.message ? err.message : err), 'error');
      }
    });
}

/* -------------------------------------------------------------------------
   10. NAVEGACIÓN / VISTAS
   ------------------------------------------------------------------------- */

/* =========================================================================
   FACTURAS (crédito fiscal)
   -------------------------------------------------------------------------
   Pestaña "Facturas" con dos partes:
     • COMPRAS: montos de compras CON factura (lo que genera tu crédito). Se
       pueden escribir a mano o subir los PDF de las facturas de compra: de
       cada PDF solo se toma el importe base de crédito fiscal y la fecha.
     • VENTAS:  subes las facturas digitales en PDF (varias a la vez). La app
       lee cada producto, lo separa en Manuales / Eléctricas buscando su
       código en el catálogo de cada modo y suma el total de cada grupo. Si un
       producto no tiene código (o no está en ningún catálogo) te pregunta a
       cuál va, y lo recuerda para la próxima. También se pueden anotar los
       totales de meses anteriores que no tienen PDF.
     • IMPUESTOS (Régimen General, mes a mes desde enero 2026):
         IVA débito  = 13 % de las ventas facturadas
         IVA crédito = 13 % de las compras con factura
         IVA a pagar = débito − crédito − saldo a favor anterior (si sobra
                       crédito pasa como saldo al mes siguiente)
         IT          = 3 % de las ventas facturadas (se paga siempre)
       Sin crédito, cada Bs facturado paga 13 % + 3 % = 16 %.
       El impuesto de un mes se declara y paga el mes siguiente, hasta el día
       límite configurado (por defecto el 9).
       No modela la actualización por UFV ni la compensación del IT con IUE.
   Se guarda en este dispositivo (LocalStorage + IndexedDB) y, si Firebase está
   conectado, se sincroniza en la colección "stockferre_facturas" para que los
   demás dispositivos lo vean igual. Cada PDF pasa por una pantalla de REVISIÓN
   (fecha, monto, productos) antes de guardarse. NOTA: las claves usan "regCompras"/"regVentas" (no
   "compras") porque persistBlob() vacía cualquier campo llamado "compras".
   ========================================================================= */
const FACTURAS_KEY = 'stockferre_facturas_v1';
const FACT_PORC = 0.03;           // IT: 3 % de las ventas facturadas (no se reduce con crédito)
const FACT_IVA = 0.13;            // IVA: 13 % (débito en ventas, crédito en compras con factura)
const FACT_MES_INICIO = '2026-01';
let factData = null;
let factTab = 'ventas';           // 'compras' | 'ventas' | 'impuestos'
let factMes = '';                 // 'YYYY-MM' o 'todos'
let factProcesando = false;

function factDefault(){ return { regCompras: [], regVentas: [], regVentasMes: [], memoria: {}, saldoInicial: 0, nit: '', diaVence: 9, cfgTs: 0 }; }

function factNormalizar(o){
  const d = Object.assign(factDefault(), o || {});
  if(!Array.isArray(d.regCompras)) d.regCompras = [];
  if(!Array.isArray(d.regVentas)) d.regVentas = [];
  if(!Array.isArray(d.regVentasMes)) d.regVentasMes = [];
  if(!d.memoria || typeof d.memoria !== 'object') d.memoria = {};
  d.saldoInicial = Number(d.saldoInicial) || 0;
  d.nit = String(d.nit || '');
  d.cfgTs = Number(d.cfgTs) || 0;
  d.diaVence = Math.min(28, Math.max(1, parseInt(d.diaVence, 10) || 9));
  return d;
}

function factLoad(){
  if(factData) return factData;
  let obj = null;
  try{ const raw = localStorage.getItem(FACTURAS_KEY); if(raw) obj = JSON.parse(raw); }catch(e){}
  if(!obj && blobCache[FACTURAS_KEY]) obj = blobCache[FACTURAS_KEY];
  factData = factNormalizar(obj);
  if(!obj){
    // LocalStorage lleno o vacío: intenta recuperar la copia de IndexedDB.
    kvGet(FACTURAS_KEY).then(j => {
      try{
        if(!j) return;
        const o = factNormalizar(JSON.parse(j));
        if(!factData.regCompras.length && !factData.regVentas.length && !factData.regVentasMes.length &&
           (o.regCompras.length || o.regVentas.length || o.regVentasMes.length)){
          factData = o;
          if(currentView === 'facturas') renderFacturas();
        }
      }catch(e){}
    });
  }
  return factData;
}

function factSave(){ persistBlob(FACTURAS_KEY, factData); }

function factRound(n){ return Math.round((Number(n) || 0) * 100) / 100; }
function factId(){ return 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function factMesDe(fecha){ return String(fecha || '').slice(0, 7); }
function factEnMes(fecha){ return factMes === 'todos' || factMesDe(fecha) === factMes; }
function factMesLabel(ym){
  if(ym === 'todos') return 'Todos los meses';
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  if(!m) return ym || '';
  const n = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  return n[parseInt(m[2], 10) - 1] + ' ' + m[1];
}

// ---------- Lectura del PDF ----------
// Reutiliza truperRowsFromItems (agrupa el texto de pdf.js en filas).
// Formato de la factura digital:
//   "<CÓDIGO> - <DESCRIPCIÓN>" (puede ocupar varias filas)
//   "Unidad de Medida: ..."
//   "<cant> X <precio> - <descuento> <importe>"
function facturaParseRows(rows){
  const num = s => parseFloat(String(s).replace(/,/g, ''));
  const out = { nro: '', autorizacion: '', cliente: '', nit: '', nitEmisor: '', fecha: '', total: 0, items: [] };
  const reQty = /^(\d[\d,]*(?:\.\d+)?)\s*X\s*(\d[\d,]*\.\d{2})\s*-\s*(\d[\d,]*\.\d{2})\s+(\d[\d,]*\.\d{2})$/i;
  let iDetalle = -1, iSub = rows.length;
  rows.forEach((line, i) => {
    if(iDetalle < 0 && /^DETALLE$/i.test(line)) iDetalle = i;
    if(iDetalle >= 0 && i > iDetalle && iSub === rows.length && /^SUBTOTAL\b/i.test(line)) iSub = i;
  });
  const cab = rows.slice(0, iDetalle >= 0 ? iDetalle : rows.length);
  cab.forEach((line, i) => {
    if(!out.nitEmisor && /^NIT$/i.test(line) && /^\d{5,}$/.test(cab[i + 1] || '')) out.nitEmisor = cab[i + 1];
    if(!out.nro && /^FACTURA\s*N[°º.]?\s*$/i.test(line) && /^\d+$/.test(cab[i + 1] || '')) out.nro = cab[i + 1];
    const mf = line.match(/FECHA DE EMISI[ÓO]N:?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
    if(mf && !out.fecha) out.fecha = mf[3] + '-' + mf[2] + '-' + mf[1];
    const mn = line.match(/^NIT\/CI\/CEX:?\s*(\S+)/i);
    if(mn && !out.nit) out.nit = mn[1];
  });
  const iAut = cab.findIndex(l => /^C[ÓO]D\.?\s*AUTORIZACI[ÓO]N/i.test(l));
  if(iAut >= 0){
    const partes = [];
    for(let k = iAut + 1; k < cab.length && !/[:]/.test(cab[k]) && /^[0-9A-F]+$/i.test(cab[k]); k++) partes.push(cab[k]);
    out.autorizacion = partes.join('');
  }
  const iCli = cab.findIndex(l => /^NOMBRE\/RAZ[ÓO]N SOCIAL:/i.test(l));
  if(iCli >= 0){
    const partes = [cab[iCli].replace(/^NOMBRE\/RAZ[ÓO]N SOCIAL:\s*/i, '')];
    for(let k = iCli + 1; k < cab.length && !/:/.test(cab[k]); k++) partes.push(cab[k]);
    out.cliente = partes.join(' ').trim();
  }
  rows.forEach(line => {
    const mt = line.match(/^TOTAL\s*Bs\.?:?\s*(\d[\d,]*\.\d{2})$/i);
    if(mt) out.total = num(mt[1]);
  });
  if(iDetalle < 0) return out;
  let buf = [];
  for(let i = iDetalle + 1; i < iSub; i++){
    const line = rows[i];
    if(/^Unidad de Medida/i.test(line)) continue;
    const m = line.match(reQty);
    if(!m){ buf.push(line); continue; }
    let desc = buf.join(' ').replace(/\s+/g, ' ').trim();
    buf = [];
    let codigo = '';
    // "<código> - <descripción>": el código no tiene espacios y lleva algún número.
    const mc = desc.match(/^(\S+)\s+-\s+(.+)$/);
    if(mc && /\d/.test(mc[1])){ codigo = mc[1]; desc = mc[2]; }
    out.items.push({
      codigo, descripcion: desc,
      cantidad: num(m[1]), precio: num(m[2]), descuento: num(m[3]), importe: num(m[4]),
      modo: null
    });
  }
  return out;
}

// ---------- Clasificación Manuales / Eléctricas ----------
function factDbDeModo(modo){
  if(db && currentModo === modo) return db;
  return loadModoDB(modo);
}

function factClaveMemoria(it){
  if(it.codigo) return 'C:' + normalize(it.codigo);
  return 'D:' + normalize(it.descripcion).replace(/\s+/g, ' ');
}

// Devuelve 'manual' | 'electrico' | null (null = hay que preguntar).
function factClasificar(it){
  const d = factLoad();
  if(it.codigo){
    const variantes = Array.from(new Set([it.codigo, String(it.codigo).replace(/^TR-?/i, '')])).filter(Boolean);
    let enM = false, enE = false;
    const dbM = factDbDeModo('manual'), dbE = factDbDeModo('electrico');
    variantes.forEach(c => {
      if(findProductoInDB(dbM, c)) enM = true;
      if(findProductoInDB(dbE, c)) enE = true;
    });
    if(enM && !enE) return 'manual';
    if(enE && !enM) return 'electrico';
    // En ambos catálogos o en ninguno: se mira si ya se respondió antes.
  }
  const mem = d.memoria[factClaveMemoria(it)];
  return (mem === 'manual' || mem === 'electrico') ? mem : null;
}

// ---------- Cálculos ----------
function factPad(n){ return String(n).padStart(2, '0'); }

// Meses desde enero 2026 (o desde el primer dato) hasta el último mes con datos
// o el mes actual.
function factMesesRango(){
  const d = factLoad();
  const hoy = boliviaDateKey(new Date()).slice(0, 7);
  let ini = FACT_MES_INICIO, fin = hoy;
  const ver = m => { if(/^\d{4}-\d{2}$/.test(m || '')){ if(m < ini) ini = m; if(m > fin) fin = m; } };
  d.regVentas.forEach(v => ver(factMesDe(v.fecha)));
  d.regCompras.forEach(c => ver(factMesDe(c.fecha)));
  d.regVentasMes.forEach(x => ver(x.mes));
  const out = [];
  let [y, m] = ini.split('-').map(Number);
  const [fy, fm] = fin.split('-').map(Number);
  while((y < fy || (y === fy && m <= fm)) && out.length < 120){
    out.push(y + '-' + factPad(m));
    m++; if(m > 12){ m = 1; y++; }
  }
  return out;
}

// Una fila por mes con el cálculo de IVA + IT (el saldo a favor se arrastra).
function factMensual(){
  const d = factLoad();
  let saldo = factRound(d.saldoInicial || 0);
  return factMesesRango().map(mes => {
    let manual = 0, electrico = 0, pend = 0, compras = 0, nFact = 0;
    d.regVentas.forEach(v => {
      if(factMesDe(v.fecha) !== mes) return;
      nFact++;
      v.items.forEach(it => {
        const imp = Number(it.importe) || 0;
        if(it.modo === 'manual') manual += imp;
        else if(it.modo === 'electrico') electrico += imp;
        else pend += imp;
      });
    });
    d.regVentasMes.forEach(x => {
      if(x.mes !== mes) return;
      manual += Number(x.manual) || 0;
      electrico += Number(x.electrico) || 0;
    });
    d.regCompras.forEach(c => { if(factMesDe(c.fecha) === mes) compras += Number(c.monto) || 0; });
    const ventas = manual + electrico + pend;
    const debito = factRound(ventas * FACT_IVA);
    const credito = factRound(compras * FACT_IVA);
    const saldoAnt = saldo;
    const neto = factRound(debito - credito - saldoAnt);
    const ivaPagar = neto > 0 ? neto : 0;
    saldo = neto < 0 ? factRound(-neto) : 0;
    const it = factRound(ventas * FACT_PORC);
    return {
      mes, nFact,
      manual: factRound(manual), electrico: factRound(electrico), pend: factRound(pend),
      ventas: factRound(ventas), compras: factRound(compras),
      debito, credito, saldoAnt, ivaPagar, saldoSig: saldo, it,
      total: factRound(ivaPagar + it),
      // Cuánto más podrías facturar este mes sin pagar IVA (sigue pagando IT).
      margen: factRound(Math.max(0, (credito + saldoAnt - debito) / FACT_IVA))
    };
  });
}

// Fecha límite (ISO) de un periodo: el mes siguiente, en el día configurado (por defecto el 9).
function factVenceISO(mes){
  const d = factLoad();
  const day = d.diaVence || 9;
  let [y, m] = String(mes).split('-').map(Number);
  if(!y || !m) return '';
  m++; if(m > 12){ m = 1; y++; }
  return y + '-' + factPad(m) + '-' + factPad(day);
}
function factVenceTxt(mes){
  const v = factVenceISO(mes);
  if(!v) return '';
  const p = v.split('-');
  return p[2] + '/' + p[1] + '/' + p[0];
}

// Periodo que toca pagar ahora: el mes anterior mientras no pase su vencimiento.
function factProximoPeriodo(){
  const hoy = boliviaDateKey(new Date());
  const [y, m] = hoy.split('-').map(Number);
  const prev = m === 1 ? (y - 1) + '-12' : y + '-' + factPad(m - 1);
  const cur = y + '-' + factPad(m);
  const v = factVenceISO(prev);
  return (v && hoy > v) ? cur : prev;
}

function factCalc(){
  const d = factLoad();
  const filas = factMensual();
  let fila;
  if(factMes === 'todos'){
    const sum = k => factRound(filas.reduce((a, f) => a + f[k], 0));
    const ult = filas[filas.length - 1] || {};
    fila = {
      mes: 'todos', manual: sum('manual'), electrico: sum('electrico'), pend: sum('pend'),
      ventas: sum('ventas'), compras: sum('compras'), debito: sum('debito'), credito: sum('credito'),
      saldoAnt: filas[0] ? filas[0].saldoAnt : 0, ivaPagar: sum('ivaPagar'), saldoSig: ult.saldoSig || 0,
      it: sum('it'), total: sum('total'), margen: ult.margen || 0
    };
  }else{
    fila = filas.find(f => f.mes === factMes) ||
      { mes: factMes, manual: 0, electrico: 0, pend: 0, ventas: 0, compras: 0, debito: 0, credito: 0, saldoAnt: 0, ivaPagar: 0, saldoSig: 0, it: 0, total: 0, margen: 0 };
  }
  return {
    fila, filas,
    ventas: d.regVentas.filter(v => factEnMes(v.fecha)),
    compras: d.regCompras.filter(c => factEnMes(c.fecha)),
    ventasMes: d.regVentasMes.filter(x => factEnMes(x.mes))
  };
}

// ---------- Facturas de COMPRA (PDF): solo importe y fecha ----------
async function factAsegurarPdfJs(){
  if(window.__LAZY_LIBS__ && window.__LAZY_LIBS__.pdf) await window.__LAZY_LIBS__.pdf();
  if(typeof pdfjsLib === 'undefined') throw new Error('No se pudo cargar el lector de PDF (revisa tu internet)');
}

async function factLeerFilas(file){
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  let rows = [];
  for(let p = 1; p <= pdf.numPages; p++){
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    rows = rows.concat(truperRowsFromItems(tc.items));
  }
  return rows;
}

// De una factura de compra solo interesa: importe base de crédito fiscal, fecha,
// número y proveedor. Se busca en el texto completo porque las columnas del
// encabezado se mezclan en las mismas filas.
function factCompraParse(rows){
  const t = rows.join('\n');
  const num = s => parseFloat(String(s).replace(/,/g, ''));
  const out = { nro: '', proveedor: '', nitProv: '', nitComprador: '', fecha: '', monto: 0 };
  let m = t.match(/IMPORTE BASE CR[ÉE]DITO FISCAL\s*Bs\.?\s*(\d[\d,]*\.\d{2})/i);
  if(!m) m = t.match(/(?:^|\n)\s*TOTAL\s*Bs\.?\s*(\d[\d,]*\.\d{2})/i);
  if(m) out.monto = num(m[1]);
  m = t.match(/(?:Fecha(?: de emisi[óo]n)?):?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
  if(m) out.fecha = m[3] + '-' + m[2] + '-' + m[1];
  m = t.match(/FACTURA\s*N[°º.]\s*(\d+)/i);
  if(m) out.nro = m[1];
  m = t.match(/(?:^|\s)NIT\s+(\d{5,})/i);
  if(m) out.nitProv = m[1];
  m = t.match(/NIT\/CI\/CEX:?\s*(\d+)/i);
  if(m) out.nitComprador = m[1];
  out.proveedor = String(rows[0] || '').replace(/\s+NIT\s+\d+.*$/i, '').trim();
  return out;
}

// ---------- Sincronización con Firebase ----------
// Los datos de Facturas viven en la colección "stockferre_facturas" del proyecto
// de Eléctricas (el mismo donde vive el modo invitado), un documento por registro
// (c_ compra, v_ venta PDF, m_ ventas de un mes) y uno "cfg" con el saldo inicial,
// el día límite, el NIT y la memoria de clasificación. Los borrados se guardan
// como documento "deleted" para que un dispositivo con datos viejos no los reviva.
// Respeta el interruptor "Conectar a Firebase" de la app.
const FACT_COL = 'stockferre_facturas';
let factNubeUnsub = null;
let factNubePrimera = true;
let factRenderTimer = null;

function factTocar(rec){ rec._ts = Date.now(); return rec; }
function factNubeCol(){
  try{
    const fs = fbFirestoreOrNull('electrico');
    return fs ? fs.collection(FACT_COL) : null;
  }catch(e){ return null; }
}
function factDocId(kind, id){ return kind + '_' + id; }
function factLimpio(o){ try{ return JSON.parse(JSON.stringify(o)); }catch(e){ return {}; } }
function factNubeErr(e){ if(e && e.code !== 'permission-denied') console.error('Facturas/Firebase:', e); }

function factSubirReg(kind, rec){
  const col = factNubeCol();
  if(!col || !rec || !rec.id) return;
  try{ col.doc(factDocId(kind, rec.id)).set(Object.assign(factLimpio(rec), { kind, deleted: false })).catch(factNubeErr); }
  catch(e){ factNubeErr(e); }
}
function factNubeBorrar(kind, id){
  const col = factNubeCol();
  if(!col || !id) return;
  try{ col.doc(factDocId(kind, id)).set({ kind, id, deleted: true, _ts: Date.now() }).catch(factNubeErr); }
  catch(e){ factNubeErr(e); }
}
function factSubirCfg(extra){
  const d = factLoad();
  d.cfgTs = Date.now();
  factSave();
  const col = factNubeCol();
  if(!col) return;
  try{ col.doc('cfg').set(Object.assign({ _ts: d.cfgTs }, factLimpio(extra || {})), { merge: true }).catch(factNubeErr); }
  catch(e){ factNubeErr(e); }
}

function factRenderSuave(){
  if(currentView !== 'facturas') return;
  clearTimeout(factRenderTimer);
  factRenderTimer = setTimeout(() => {
    const a = document.activeElement, root = document.getElementById('view-facturas');
    if(a && root && root.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && a.id !== 'factMes'){ factRenderSuave(); return; }
    renderFacturas();
  }, 400);
}

function factNubeIniciar(){
  if(factNubeUnsub) return;
  const col = factNubeCol();
  if(!col) return;
  factNubePrimera = true;
  try{
    factNubeUnsub = col.onSnapshot(snap => {
      const d = factLoad();
      let cambio = false;
      const arrDe = { c: 'regCompras', v: 'regVentas', m: 'regVentasMes' };
      snap.docChanges().forEach(ch => {
        if(ch.doc.metadata.hasPendingWrites) return;
        const id = ch.doc.id, data = ch.doc.data();
        if(!data) return;
        if(id === 'cfg'){
          if((data._ts || 0) >= (d.cfgTs || 0)){
            if(data.saldoInicial !== undefined) d.saldoInicial = Number(data.saldoInicial) || 0;
            if(data.diaVence !== undefined) d.diaVence = Math.min(28, Math.max(1, parseInt(data.diaVence, 10) || 9));
            if(data.nit !== undefined) d.nit = String(data.nit || '');
            if(data.memoria && typeof data.memoria === 'object') Object.assign(d.memoria, data.memoria);
            d.cfgTs = data._ts || d.cfgTs || 0;
            cambio = true;
          }
          return;
        }
        const nombre = arrDe[data.kind];
        if(!nombre) return;
        const rid = id.slice(2), arr = d[nombre];
        const i = arr.findIndex(x => x && x.id === rid);
        if(ch.type === 'removed' || data.deleted){
          if(i !== -1){ arr.splice(i, 1); cambio = true; }
          return;
        }
        const rec = Object.assign({}, data);
        delete rec.kind; delete rec.deleted;
        if(i === -1){ arr.push(rec); cambio = true; }
        else if((rec._ts || 0) >= (arr[i]._ts || 0)){ arr[i] = rec; cambio = true; }
      });
      // Primera lectura REAL del servidor: sube lo que este dispositivo tenía y la nube no.
      if(factNubePrimera && !snap.metadata.fromCache){
        factNubePrimera = false;
        const enNube = new Set(snap.docs.map(x => x.id));
        [['c', 'regCompras'], ['v', 'regVentas'], ['m', 'regVentasMes']].forEach(par => {
          d[par[1]].forEach(r => { if(r && r.id && !enNube.has(factDocId(par[0], r.id))) factSubirReg(par[0], r); });
        });
        if(!enNube.has('cfg') && (d.saldoInicial || d.nit || d.diaVence !== 9 || Object.keys(d.memoria).length)){
          factSubirCfg({ saldoInicial: d.saldoInicial, diaVence: d.diaVence, nit: d.nit, memoria: d.memoria });
        }
      }
      if(cambio){ factSave(); factRenderSuave(); }
    }, err => {
      factNubeErr(err);
      factNubeUnsub = null;
    });
  }catch(e){ factNubeErr(e); factNubeUnsub = null; }
}

// ---------- Revisión antes de guardar (compras y ventas en PDF) ----------
let factRev = null;   // { tipo, entradas: [{ ok, estado, msg, file, f }], fallidas: [] }

function factRevAbrir(tipo){
  factRev = { tipo, entradas: [], fallidas: [] };
  document.getElementById('factRevTitulo').textContent = tipo === 'compras'
    ? '📄 Facturas de COMPRA — revisar y registrar'
    : '📄 Facturas de VENTA — revisar y registrar';
  document.getElementById('factRevStep2').style.display = 'none';
  document.getElementById('factRevProgress').style.display = '';
  document.getElementById('factRevBar').style.width = '5%';
  document.getElementById('factRevStatus').textContent = 'Leyendo los PDF...';
  openModal('modalFactRevision');
}

function factRevProgreso(i, n, nombre){
  document.getElementById('factRevBar').style.width = (5 + (i / n) * 90) + '%';
  document.getElementById('factRevStatus').textContent = 'Leyendo factura ' + (i + 1) + ' de ' + n + '…  ' + nombre;
}

function factRevCerrar(){
  closeModalById('modalFactRevision');
  factRev = null;
}

function factFechaOk(f){ return /^\d{4}-\d{2}-\d{2}$/.test(String(f || '')); }
function factVentaIgual(a, b){
  return !!((a.autorizacion && a.autorizacion === b.autorizacion) ||
    (!a.autorizacion && a.nro && a.nro === b.nro && a.fecha === b.fecha && Math.abs((a.total || 0) - (b.total || 0)) < 0.005));
}
function factCompraIgual(a, b){
  return !!(a.nro && b.nro && a.nro === b.nro && (a.nitProv || '') === (b.nitProv || '') && a.fecha === b.fecha);
}

function factRevHtmlCompras(){
  return `<div class="table-wrap" style="max-height:420px; overflow-y:auto;"><table class="table">
    <thead><tr><th></th><th>Fecha</th><th>Proveedor / N°</th><th style="text-align:right;">Monto (Bs)</th><th style="text-align:right;">Crédito 13 %</th><th>Estado</th></tr></thead>
    <tbody>${factRev.entradas.map((e, i) => `
      <tr class="${e.estado !== 'ok' ? 'fact-rev-aviso' : ''}">
        <td><input type="checkbox" data-rev-chk="${i}" ${e.ok ? 'checked' : ''}></td>
        <td><input type="date" class="input" data-rev-fecha="${i}" value="${escapeHtml(e.f.fecha)}"></td>
        <td>${escapeHtml(e.f.proveedor || '—')}<br><small>N° ${escapeHtml(e.f.nro || '?')} · ${escapeHtml(e.file)}</small></td>
        <td><input type="number" class="input" step="0.01" min="0" data-rev-monto="${i}" value="${e.f.monto}" style="width:115px; text-align:right;"></td>
        <td style="text-align:right;" data-rev-cred="${i}">${fmtMoney(factRound(e.f.monto * FACT_IVA))}</td>
        <td><small>${escapeHtml(e.msg)}</small></td>
      </tr>`).join('')}</tbody></table></div>`;
}

function factRevHtmlVentas(){
  return `<div style="max-height:440px; overflow-y:auto;">${factRev.entradas.map((e, i) => `
    <div class="fact-rev-card ${e.estado === 'dup' ? 'fact-rev-aviso' : ''}">
      <div class="fact-rev-cab">
        <label><input type="checkbox" data-rev-chk="${i}" ${e.ok ? 'checked' : ''}> <strong>N° ${escapeHtml(e.f.nro || '?')}</strong></label>
        <label>📅 <input type="date" class="input" data-rev-fecha="${i}" value="${escapeHtml(e.f.fecha)}" style="width:auto;"></label>
        <span class="fact-rev-cli">${escapeHtml(e.f.cliente || '')}</span>
        <strong>${fmtMoney(e.f.total)}</strong>
      </div>
      ${e.msg ? `<div class="fact-rev-msg">${escapeHtml(e.msg)}</div>` : ''}
      <div class="table-wrap" style="box-shadow:none;"><table class="table">
        <thead><tr><th>Código</th><th>Descripción</th><th style="text-align:right;">Importe</th><th>Grupo</th></tr></thead>
        <tbody>${e.f.items.map((it, j) => `
          <tr class="${!it.modo ? 'fact-rev-pend' : ''}">
            <td>${escapeHtml(it.codigo || '—')}</td>
            <td>${escapeHtml(it.descripcion)}${it.cantidad !== 1 ? ' <small>(x' + it.cantidad + ')</small>' : ''}</td>
            <td style="text-align:right;">${fmtMoney(it.importe)}</td>
            <td><select class="input" data-rev-sel="${i}|${j}">
              <option value="" ${!it.modo ? 'selected' : ''}>— elegir —</option>
              <option value="manual" ${it.modo === 'manual' ? 'selected' : ''}>🛠️ Manual</option>
              <option value="electrico" ${it.modo === 'electrico' ? 'selected' : ''}>⚡ Eléctrica</option>
            </select></td>
          </tr>`).join('')}</tbody></table></div>
    </div>`).join('')}</div>`;
}

function factRevMostrar(){
  document.getElementById('factRevProgress').style.display = 'none';
  document.getElementById('factRevStep2').style.display = '';
  document.getElementById('factRevLista').innerHTML = factRev.tipo === 'compras' ? factRevHtmlCompras() : factRevHtmlVentas();
  factRevResumen();
}

function factRevResumen(){
  const el = document.getElementById('factRevResumen');
  if(!el || !factRev) return;
  const sel = factRev.entradas.filter(e => e.ok);
  let html = sel.length + ' de ' + factRev.entradas.length + ' seleccionada(s)';
  if(factRev.tipo === 'compras'){
    const tot = factRound(sel.reduce((a, e) => a + (Number(e.f.monto) || 0), 0));
    html += ' · Total <strong>' + fmtMoney(tot) + '</strong> · crédito fiscal (13 %) <strong>' + fmtMoney(factRound(tot * FACT_IVA)) + '</strong>';
  }else{
    let m = 0, el2 = 0, p = 0;
    sel.forEach(e => e.f.items.forEach(it => {
      const imp = Number(it.importe) || 0;
      if(it.modo === 'manual') m += imp; else if(it.modo === 'electrico') el2 += imp; else p += imp;
    }));
    const tot = factRound(m + el2 + p);
    html += ' · 🛠️ Manuales <strong>' + fmtMoney(factRound(m)) + '</strong> · ⚡ Eléctricas <strong>' + fmtMoney(factRound(el2)) + '</strong>' +
      (p > 0 ? ' · ⚠️ Sin clasificar <strong>' + fmtMoney(factRound(p)) + '</strong>' : '') +
      ' · Total <strong>' + fmtMoney(tot) + '</strong> · IT 3 % <strong>' + fmtMoney(factRound(tot * FACT_PORC)) + '</strong>';
  }
  el.innerHTML = html;
  const notas = document.getElementById('factRevNotas');
  if(notas){
    notas.style.display = factRev.fallidas.length ? '' : 'none';
    notas.textContent = factRev.fallidas.length ? '⚠️ No pude leer: ' + factRev.fallidas.join(', ') : '';
  }
}

function factRevOnChange(e){
  if(!factRev) return;
  const t = e.target;
  if(t.dataset.revChk !== undefined){ factRev.entradas[+t.dataset.revChk].ok = t.checked; }
  else if(t.dataset.revFecha !== undefined){ factRev.entradas[+t.dataset.revFecha].f.fecha = t.value; }
  else if(t.dataset.revSel !== undefined){
    const p = t.dataset.revSel.split('|'), it = factRev.entradas[+p[0]].f.items[+p[1]];
    it.modo = t.value || null;
    const tr = t.closest('tr'); if(tr) tr.classList.toggle('fact-rev-pend', !it.modo);
    if(it.modo){
      // Misma respuesta para los demás pendientes iguales de esta tanda.
      const clave = factClaveMemoria(it);
      factRev.entradas.forEach((en, a) => en.f.items.forEach((o, b) => {
        if(!o.modo && factClaveMemoria(o) === clave){
          o.modo = it.modo;
          const s = document.querySelector('[data-rev-sel="' + a + '|' + b + '"]');
          if(s){ s.value = it.modo; const r = s.closest('tr'); if(r) r.classList.remove('fact-rev-pend'); }
        }
      }));
    }
  }
  factRevResumen();
}

function factRevOnInput(e){
  if(!factRev) return;
  const t = e.target;
  if(t.dataset.revMonto !== undefined){
    const i = +t.dataset.revMonto;
    factRev.entradas[i].f.monto = parseFloat(t.value) || 0;
    const c = document.querySelector('[data-rev-cred="' + i + '"]');
    if(c) c.textContent = fmtMoney(factRound(factRev.entradas[i].f.monto * FACT_IVA));
    factRevResumen();
  }
}

// ----- Ventas (PDF): lee todo, muestra la revisión y recién al confirmar guarda -----
async function factProcesarArchivos(files){
  if(factProcesando) return;
  const lista = Array.from(files || []).filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if(!lista.length){ toast('Elige uno o varios PDF de facturas', 'error'); return; }
  factProcesando = true;
  factRevAbrir('ventas');
  const d = factLoad();
  try{
    await factAsegurarPdfJs();
    for(let i = 0; i < lista.length; i++){
      const file = lista[i];
      factRevProgreso(i, lista.length, file.name);
      try{
        const rows = await factLeerFilas(file);
        const f = facturaParseRows(rows);
        if(!f.items.length){
          const cp = factCompraParse(rows);
          factRev.fallidas.push(file.name + ((d.nit && cp.nitComprador === d.nit && cp.monto > 0) ? ' (parece factura de COMPRA: súbela en Compras)' : ''));
          continue;
        }
        const suma = factRound(f.items.reduce((s, it) => s + it.importe, 0));
        const msgs = [];
        let estado = 'ok';
        f.items.forEach(it => { it.modo = factClasificar(it); it.auto = it.modo; });
        if(f.total){
          msgs.push(Math.abs(suma - f.total) <= 0.05
            ? '✔ La suma de los productos (' + fmtMoney(suma) + ') coincide con el total de la factura'
            : '⚠️ La suma (' + fmtMoney(suma) + ') NO coincide con el total de la factura (' + fmtMoney(f.total) + '): revisa que no falte ninguna fila');
        }
        if(!f.fecha){ f.fecha = boliviaDateKey(new Date()); msgs.unshift('⚠️ No encontré la fecha en el PDF: elígela arriba'); }
        if(!f.total) f.total = suma;
        const dup = d.regVentas.some(v => factVentaIgual(v, f)) || factRev.entradas.some(en => factVentaIgual(en.f, f));
        if(dup){ estado = 'dup'; msgs.unshift('Ya estaba registrada (se deja sin marcar)'); }
        f.archivo = file.name;
        factRev.entradas.push({ ok: estado !== 'dup', estado, msg: msgs.join(' · '), file: file.name, f });
      }catch(err){
        console.error('Factura PDF error:', file.name, err);
        factRev.fallidas.push(file.name);
      }
    }
    if(!factRev.entradas.length){
      const fal = factRev.fallidas.slice();
      factRevCerrar();
      toast('No encontré productos en: ' + (fal.join(', ') || 'los PDF') + '. ¿Son facturas digitales originales (no fotos)?', 'error');
      return;
    }
    factRevMostrar();
  }catch(err){
    factRevCerrar();
    toast('Error al leer el PDF: ' + ((err && err.message) || err), 'error');
  }finally{
    factProcesando = false;
  }
}

// ----- Compras (PDF): solo importe base de crédito fiscal + fecha -----
async function factProcesarCompras(files){
  if(factProcesando) return;
  const lista = Array.from(files || []).filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if(!lista.length){ toast('Elige uno o varios PDF de facturas de compra', 'error'); return; }
  factProcesando = true;
  factRevAbrir('compras');
  const d = factLoad();
  try{
    await factAsegurarPdfJs();
    for(let i = 0; i < lista.length; i++){
      const file = lista[i];
      factRevProgreso(i, lista.length, file.name);
      try{
        const f = factCompraParse(await factLeerFilas(file));
        if(!(f.monto > 0)){ factRev.fallidas.push(file.name); continue; }
        let estado = 'ok';
        const msgs = [];
        if(d.nit && f.nitProv === d.nit){ estado = 'venta'; msgs.push('Parece una VENTA tuya (el emisor eres tú): súbela en Ventas'); }
        else if(d.nit && f.nitComprador && f.nitComprador !== d.nit){ estado = 'ajena'; msgs.push('No está a tu NIT (' + f.nitComprador + '): no da crédito fiscal'); }
        if(!f.fecha){ f.fecha = boliviaDateKey(new Date()); msgs.push('⚠️ No encontré la fecha: elígela'); }
        const dup = d.regCompras.some(c => factCompraIgual(c, f)) || factRev.entradas.some(en => factCompraIgual(en.f, f));
        if(dup){ estado = 'dup'; msgs.unshift('Ya estaba registrada (se deja sin marcar)'); }
        if(!msgs.length) msgs.push('✔ Listo');
        f.archivo = file.name;
        factRev.entradas.push({ ok: estado === 'ok', estado, msg: msgs.join(' · '), file: file.name, f });
      }catch(err){
        console.error('Factura compra PDF error:', file.name, err);
        factRev.fallidas.push(file.name);
      }
    }
    if(!factRev.entradas.length){
      const fal = factRev.fallidas.slice();
      factRevCerrar();
      toast('No pude leer el importe en: ' + (fal.join(', ') || 'los PDF'), 'error');
      return;
    }
    factRevMostrar();
  }catch(err){
    factRevCerrar();
    toast('Error al leer el PDF: ' + ((err && err.message) || err), 'error');
  }finally{
    factProcesando = false;
  }
}

function factRevConfirmar(){
  if(!factRev) return;
  const sel = factRev.entradas.filter(e => e.ok);
  if(!sel.length){ toast('Marca al menos una factura para registrar', 'error'); return; }
  for(const e of sel){
    if(!factFechaOk(e.f.fecha)){ toast('Falta la fecha de la factura N° ' + (e.f.nro || '?'), 'error'); return; }
    if(factRev.tipo === 'compras' && !(e.f.monto > 0)){ toast('Falta el monto de la factura N° ' + (e.f.nro || '?'), 'error'); return; }
  }
  const d = factLoad();
  const cfg = {};
  const hechas = [];
  if(factRev.tipo === 'compras'){
    sel.forEach(e => {
      const f = e.f;
      if(d.regCompras.some(c => factCompraIgual(c, f))) return;
      const reg = factTocar({
        id: factId(), fecha: f.fecha, monto: factRound(f.monto),
        nota: (f.proveedor || 'Proveedor') + (f.nro ? ' · Fact. N° ' + f.nro : ''),
        nro: f.nro, nitProv: f.nitProv, proveedor: f.proveedor, archivo: f.archivo
      });
      d.regCompras.push(reg);
      hechas.push({ kind: 'c', rec: reg });
      if(!d.nit && f.nitComprador){ d.nit = f.nitComprador; cfg.nit = d.nit; }
    });
  }else{
    sel.forEach(e => {
      const f = e.f;
      if(d.regVentas.some(v => factVentaIgual(v, f))) return;
      f.items.forEach(it => {
        if(it.modo && it.modo !== it.auto){
          const clave = factClaveMemoria(it);
          d.memoria[clave] = it.modo;
          cfg.memoria = cfg.memoria || {};
          cfg.memoria[clave] = it.modo;
        }
        delete it.auto;
      });
      const reg = factTocar({
        id: factId(), nro: f.nro, autorizacion: f.autorizacion, fecha: f.fecha,
        cliente: f.cliente, nit: f.nit, total: f.total, archivo: f.archivo, items: f.items
      });
      d.regVentas.push(reg);
      hechas.push({ kind: 'v', rec: reg });
      if(!d.nit && f.nitEmisor){ d.nit = f.nitEmisor; cfg.nit = d.nit; }
    });
  }
  const tipo = factRev.tipo;
  factSave();
  hechas.forEach(h => factSubirReg(h.kind, h.rec));
  if(Object.keys(cfg).length) factSubirCfg(cfg);
  if(hechas.length){
    const meses = Array.from(new Set(hechas.map(h => factMesDe(h.rec.fecha))));
    factMes = meses.length === 1 ? meses[0] : 'todos';
  }
  factRevCerrar();
  renderFacturas();
  if(!hechas.length){ toast('No se registró nada (ya estaban registradas)', 'error'); return; }
  const tot = factRound(hechas.reduce((a, h) => a + (tipo === 'compras' ? h.rec.monto : h.rec.total), 0));
  toast(hechas.length + (tipo === 'compras' ? ' compra(s) registrada(s)' : ' factura(s) de venta registrada(s)') + ' (' + fmtMoney(tot) + ')', 'success');
}

function factResolver(facturaId, idx, modo){
  const d = factLoad();
  const v = d.regVentas.find(x => x.id === facturaId);
  const it = v && v.items[idx];
  if(!it) return;
  it.modo = modo || null;
  const tocadas = [v];
  let cfgMem = null;
  if(modo){
    const clave = factClaveMemoria(it);
    d.memoria[clave] = modo;
    cfgMem = { memoria: { [clave]: modo } };
    // Aplica la misma respuesta a los demás pendientes iguales.
    d.regVentas.forEach(x => x.items.forEach(o => {
      if(!o.modo && factClaveMemoria(o) === clave){ o.modo = modo; if(tocadas.indexOf(x) < 0) tocadas.push(x); }
    }));
  }
  tocadas.forEach(x => { factTocar(x); factSubirReg('v', x); });
  if(cfgMem) factSubirCfg(cfgMem);
  factSave();
  renderFacturas();
}

function factBorrarFactura(id){
  const d = factLoad();
  const v = d.regVentas.find(x => x.id === id);
  if(!v || !confirm('¿Borrar la factura N° ' + (v.nro || '?') + ' (' + fmtMoney(v.total) + ')?')) return;
  d.regVentas = d.regVentas.filter(x => x.id !== id);
  factSave();
  factNubeBorrar('v', id);
  renderFacturas();
}

function factAgregarCompra(){
  const monto = parseFloat(document.getElementById('factCompraMonto').value);
  const fecha = document.getElementById('factCompraFecha').value || boliviaDateKey(new Date());
  const nota = document.getElementById('factCompraNota').value.trim();
  if(!(monto > 0)){ toast('Escribe el monto total de la compra con factura', 'error'); return; }
  const d = factLoad();
  const reg = factTocar({ id: factId(), fecha, monto: factRound(monto), nota });
  d.regCompras.push(reg);
  factSave();
  factSubirReg('c', reg);
  if(factMes !== 'todos') factMes = factMesDe(fecha);
  renderFacturas();
  toast('Compra con factura registrada', 'success');
}

function factBorrarCompra(id){
  const d = factLoad();
  const c = d.regCompras.find(x => x.id === id);
  if(!c || !confirm('¿Borrar la compra de ' + fmtMoney(c.monto) + '?')) return;
  d.regCompras = d.regCompras.filter(x => x.id !== id);
  factSave();
  factNubeBorrar('c', id);
  renderFacturas();
}

function factAgregarVentaMes(){
  const mes = (document.getElementById('factVmMes').value || '').trim();
  const manual = parseFloat(document.getElementById('factVmManual').value) || 0;
  const electrico = parseFloat(document.getElementById('factVmElec').value) || 0;
  const nota = document.getElementById('factVmNota').value.trim();
  if(!/^\d{4}-\d{2}$/.test(mes)){ toast('Elige el mes (ej. 2026-03)', 'error'); return; }
  if(!(manual > 0) && !(electrico > 0)){ toast('Escribe el total de ventas con factura (Manuales y/o Eléctricas)', 'error'); return; }
  const d = factLoad();
  const reg = factTocar({ id: factId(), mes, manual: factRound(manual), electrico: factRound(electrico), nota });
  d.regVentasMes.push(reg);
  factSave();
  factSubirReg('m', reg);
  if(factMes !== 'todos') factMes = mes;
  renderFacturas();
  toast('Ventas de ' + factMesLabel(mes) + ' registradas', 'success');
}

function factBorrarVentaMes(id){
  const d = factLoad();
  const x = d.regVentasMes.find(o => o.id === id);
  if(!x || !confirm('¿Borrar las ventas anotadas de ' + factMesLabel(x.mes) + '?')) return;
  d.regVentasMes = d.regVentasMes.filter(o => o.id !== id);
  factSave();
  factNubeBorrar('m', id);
  renderFacturas();
}

// ---------- Pantalla ----------
function renderFacturas(){
  const root = document.getElementById('view-facturas');
  if(!root) return;
  const d = factLoad();
  if(!factNubeUnsub) factNubeIniciar();
  if(!factMes) factMes = factProximoPeriodo();
  const sel = document.getElementById('factMes');
  const meses = factMesesRango().slice().reverse();
  if(factMes !== 'todos' && meses.indexOf(factMes) < 0) meses.unshift(factMes);
  sel.innerHTML = meses.map(m => `<option value="${m}">${escapeHtml(factMesLabel(m))}</option>`).join('') + '<option value="todos">Todo el año (acumulado)</option>';
  sel.value = factMes;
  root.querySelectorAll('[data-fact-tab]').forEach(b => b.classList.toggle('active', b.dataset.factTab === factTab));

  const abiertas = Array.from(root.querySelectorAll('details.fact-det[open]')).map(x => x.dataset.fid);
  const c = factCalc();
  const r = c.fila;
  const periodo = factMes === 'todos' ? 'todo el año' : factMesLabel(factMes);
  const vence = factMes !== 'todos' ? factVenceTxt(factMes) : '';
  document.getElementById('factResumen').innerHTML = `
    <div class="cards-grid">
      <div class="stat-card"><div class="stat-label">🛒 Compras con factura</div><div class="stat-value">${fmtMoney(r.compras)}</div></div>
      <div class="stat-card"><div class="stat-label">💰 Ventas con factura</div><div class="stat-value">${fmtMoney(r.ventas)}</div></div>
      <div class="stat-card" style="border-left-color:${r.ivaPagar > 0 ? 'var(--danger)' : 'var(--success)'};"><div class="stat-label">IVA a pagar (13 % − crédito)</div><div class="stat-value">${fmtMoney(r.ivaPagar)}</div></div>
      <div class="stat-card" style="border-left-color:var(--warning);"><div class="stat-label">IT a pagar (3 %)</div><div class="stat-value">${fmtMoney(r.it)}</div></div>
      <div class="stat-card" style="border-left-color:var(--danger);"><div class="stat-label">TOTAL a pagar</div><div class="stat-value">${fmtMoney(r.total)}</div></div>
    </div>
    <div class="fact-estado ${r.saldoSig > 0 ? 'ok' : ''}" ${r.saldoSig > 0 ? '' : 'style="background:rgba(220,38,38,.12); border:1px solid var(--danger);"'}>
      ${r.saldoSig > 0
        ? `<strong style="color:var(--success);">1. ✅ Crédito fiscal acumulado: ${fmtMoney(r.saldoSig)}</strong>
           <br>Con el 13 %: equivale a poder facturar <strong>${fmtMoney(r.margen)}</strong> más sin pagar IVA (${fmtMoney(r.saldoSig)} ÷ 13 %). El IT (3 %) se paga igual.`
        : `<strong style="color:var(--danger);">1. ⚠️ SIN crédito fiscal acumulado: ${fmtMoney(0)}</strong>
           <br style="color:var(--danger);"><span style="color:var(--danger);">Con el 13 %: ${fmtMoney(0)}. Cada Bs 100 que factures paga Bs 13 de IVA + Bs 3 de IT (16 %). Necesitas compras con factura para generar crédito.</span>`}
      ${vence ? `<br>📅 Este periodo se declara y paga hasta el <strong>${vence}</strong>.` : ''}
    </div>
    <p class="hint fact-nube">${factNubeUnsub
      ? '☁️ Sincronizado con Firebase: los demás dispositivos ven estos mismos datos.'
      : '💾 Solo en este dispositivo (Firebase está apagado o sin conexión). Al conectarlo se suben solos.'}</p>`;

  const body = document.getElementById('factBody');
  body.innerHTML = factTab === 'compras' ? factHtmlCompras(c)
    : factTab === 'impuestos' ? factHtmlImpuestos(c)
    : factHtmlVentas(c);
  body.querySelectorAll('details.fact-det').forEach(x => { if(abiertas.indexOf(x.dataset.fid) >= 0) x.open = true; });
  const f = document.getElementById('factCompraFecha');
  if(f && !f.value) f.value = boliviaDateKey(new Date());
  const vm = document.getElementById('factVmMes');
  if(vm && !vm.value) vm.value = factMes !== 'todos' ? factMes : boliviaDateKey(new Date()).slice(0, 7);
}

function factHtmlCompras(c){
  const filas = c.compras.slice().sort((a, b) => String(b.fecha).localeCompare(String(a.fecha))).map(x => `
    <tr>
      <td>${escapeHtml(x.fecha)}</td>
      <td>${escapeHtml(x.nota || '—')}</td>
      <td style="text-align:right;">${fmtMoney(x.monto)}</td>
      <td style="text-align:right;">${fmtMoney(factRound(x.monto * FACT_IVA))}</td>
      <td><button class="btn btn-secondary btn-sm" data-fact-del-compra="${x.id}">🗑️</button></td>
    </tr>`).join('');
  return `
    <div class="toolbar">
      <button class="btn btn-primary" data-fact-subir-compra>📄 Subir facturas de compra PDF</button>
      <span class="hint">Solo se toma el importe y la fecha; no hace falta ver los productos.</span>
    </div>
    <p class="hint" id="factStatusC" style="display:none; margin-bottom:12px;"></p>
    <div class="panel"><div class="panel-body">
      <p class="hint" style="margin:0 0 10px;">O escribe a mano el <strong>total de lo que compraste con factura</strong> (con la fecha de la compra; sirve también para meses anteriores). El 13 % de ese monto es tu crédito fiscal.</p>
      <div class="fact-form">
        <label>Total compra con factura (Bs) *<input type="number" id="factCompraMonto" class="input" step="0.01" min="0.01" placeholder="0.00"></label>
        <label>Fecha<input type="date" id="factCompraFecha" class="input"></label>
        <label>Detalle (opcional)<input type="text" id="factCompraNota" class="input" placeholder="Ej: Truper, proveedor..."></label>
        <button class="btn btn-primary" data-fact-add-compra>➕ Agregar</button>
      </div>
    </div></div>
    <div class="table-wrap">
      <table class="table">
        <thead><tr><th>Fecha</th><th>Detalle</th><th style="text-align:right;">Monto</th><th style="text-align:right;">Crédito 13 %</th><th></th></tr></thead>
        <tbody>${filas || '<tr><td colspan="5" class="hint" style="text-align:center;">Sin compras con factura en este periodo</td></tr>'}</tbody>
      </table>
    </div>`;
}

function factHtmlVentas(c){
  const r = c.fila;
  const pend = [];
  c.ventas.forEach(v => v.items.forEach((it, idx) => { if(!it.modo) pend.push({ v, it, idx }); }));
  const it3 = n => fmtMoney(factRound(n * FACT_PORC));
  const pendHtml = pend.length ? `
    <div class="panel fact-pend"><div class="panel-header"><h3>⚠️ ${pend.length} producto(s) sin clasificar</h3></div>
    <div class="panel-body">
      <p class="hint" style="margin:0 0 10px;">No encontré estos productos (o no tienen código). Dime a cuál grupo van; lo recordaré para las próximas facturas.</p>
      ${pend.map(p => `
        <div class="fact-pend-row">
          <div class="fact-pend-desc">
            <strong>${escapeHtml(p.it.codigo || 'Sin código')}</strong> — ${escapeHtml(p.it.descripcion)}
            <small>Factura N° ${escapeHtml(p.v.nro || '?')} · ${fmtMoney(p.it.importe)}</small>
          </div>
          <div class="fact-pend-btns">
            <button class="btn btn-secondary btn-sm" data-fact-res="${p.v.id}|${p.idx}|manual">🛠️ Manual</button>
            <button class="btn btn-secondary btn-sm" data-fact-res="${p.v.id}|${p.idx}|electrico">⚡ Eléctrica</button>
          </div>
        </div>`).join('')}
    </div></div>` : '';

  const facturas = c.ventas.slice().sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)) || Number(b.nro) - Number(a.nro)).map(v => `
    <details class="fact-det" data-fid="${v.id}">
      <summary>
        <span><strong>N° ${escapeHtml(v.nro || '?')}</strong> · ${escapeHtml(v.fecha)} · ${escapeHtml(v.cliente || '')}</span>
        <span><strong>${fmtMoney(v.total)}</strong>
          <button class="btn btn-secondary btn-sm" data-fact-del-venta="${v.id}" title="Borrar factura">🗑️</button></span>
      </summary>
      <div class="table-wrap" style="box-shadow:none;">
        <table class="table">
          <thead><tr><th>Código</th><th>Descripción</th><th style="text-align:right;">Importe</th><th>Grupo</th></tr></thead>
          <tbody>${v.items.map((it, idx) => `
            <tr>
              <td>${escapeHtml(it.codigo || '—')}</td>
              <td>${escapeHtml(it.descripcion)}${it.cantidad !== 1 ? ' <small>(x' + it.cantidad + ')</small>' : ''}</td>
              <td style="text-align:right;">${fmtMoney(it.importe)}</td>
              <td>
                <select class="input" data-fact-sel="${v.id}|${idx}">
                  <option value="" ${!it.modo ? 'selected' : ''}>— elegir —</option>
                  <option value="manual" ${it.modo === 'manual' ? 'selected' : ''}>🛠️ Manual</option>
                  <option value="electrico" ${it.modo === 'electrico' ? 'selected' : ''}>⚡ Eléctrica</option>
                </select>
              </td>
            </tr>`).join('')}</tbody>
        </table>
      </div>
    </details>`).join('');

  const mesesManuales = c.ventasMes.slice().sort((a, b) => String(b.mes).localeCompare(String(a.mes))).map(x => `
    <tr>
      <td>${escapeHtml(factMesLabel(x.mes))}</td>
      <td style="text-align:right;">${fmtMoney(x.manual)}</td>
      <td style="text-align:right;">${fmtMoney(x.electrico)}</td>
      <td>${escapeHtml(x.nota || '—')}</td>
      <td><button class="btn btn-secondary btn-sm" data-fact-del-vmes="${x.id}">🗑️</button></td>
    </tr>`).join('');

  return `
    <div class="toolbar">
      <button class="btn btn-primary" data-fact-subir>📄 Subir facturas PDF</button>
      <span class="hint">Puedes elegir varias a la vez (ej. 15).</span>
    </div>
    <p class="hint" id="factStatus" style="display:none; margin-bottom:12px;"></p>
    ${pendHtml}
    <div class="panel">
      <div class="panel-header"><h3>Resultado — ${escapeHtml(factMes === 'todos' ? 'todo el año' : factMesLabel(factMes))}</h3><span class="hint">${c.ventas.length} factura(s) PDF</span></div>
      <div class="table-wrap" style="box-shadow:none; border-radius:0;">
        <table class="table fact-result">
          <thead><tr><th>Grupo</th><th style="text-align:right;">Total vendido</th><th style="text-align:right;">IT 3 %</th></tr></thead>
          <tbody>
            <tr><td>🛠️ Herramientas Manuales</td><td style="text-align:right;">${fmtMoney(r.manual)}</td><td style="text-align:right;">${it3(r.manual)}</td></tr>
            <tr><td>⚡ Herramientas Eléctricas</td><td style="text-align:right;">${fmtMoney(r.electrico)}</td><td style="text-align:right;">${it3(r.electrico)}</td></tr>
            ${r.pend > 0 ? `<tr><td>⚠️ Sin clasificar</td><td style="text-align:right;">${fmtMoney(r.pend)}</td><td style="text-align:right;">${it3(r.pend)}</td></tr>` : ''}
            <tr class="fact-total"><td><strong>TOTAL</strong></td><td style="text-align:right;"><strong>${fmtMoney(r.ventas)}</strong></td><td style="text-align:right;"><strong>${it3(r.ventas)}</strong></td></tr>
          </tbody>
        </table>
      </div>
    </div>
    ${facturas || '<p class="hint" style="text-align:center;">Aún no hay facturas PDF en este periodo.</p>'}
    <details class="fact-det" style="margin-top:16px;">
      <summary><span><strong>➕ Anotar ventas con factura de un mes sin PDF</strong> (enero–noviembre, etc.)</span></summary>
      <div class="panel-body">
        <div class="fact-form">
          <label>Mes *<input type="month" id="factVmMes" class="input" placeholder="2026-03"></label>
          <label>Manuales (Bs)<input type="number" id="factVmManual" class="input" step="0.01" min="0" placeholder="0.00"></label>
          <label>Eléctricas (Bs)<input type="number" id="factVmElec" class="input" step="0.01" min="0" placeholder="0.00"></label>
          <label>Nota (opcional)<input type="text" id="factVmNota" class="input"></label>
          <button class="btn btn-primary" data-fact-add-vmes>➕ Agregar</button>
        </div>
        ${mesesManuales ? `<div class="table-wrap" style="margin-top:12px; box-shadow:none;"><table class="table">
          <thead><tr><th>Mes</th><th style="text-align:right;">Manuales</th><th style="text-align:right;">Eléctricas</th><th>Nota</th><th></th></tr></thead>
          <tbody>${mesesManuales}</tbody></table></div>` : ''}
      </div>
    </details>`;
}

function factHtmlImpuestos(c){
  const d = factLoad();
  const filas = c.filas;
  const prox = filas.find(f => f.mes === factProximoPeriodo());
  const tot = k => factRound(filas.reduce((a, f) => a + f[k], 0));
  const money = n => fmtMoney(n);
  const proxHtml = prox ? `
    <div class="fact-prox">
      <div class="fact-prox-t">📅 Próximo pago: periodo <strong>${escapeHtml(factMesLabel(prox.mes))}</strong>${' — vence el <strong>' + factVenceTxt(prox.mes) + '</strong>'}</div>
      <div class="fact-prox-n">
        <span>IVA <strong>${money(prox.ivaPagar)}</strong></span> + <span>IT <strong>${money(prox.it)}</strong></span> =
        <span class="fact-prox-total">${money(prox.total)}</span>
      </div>
      <small>Ventas con factura ${money(prox.ventas)} · compras con factura ${money(prox.compras)}${prox.pend > 0 ? ' · ⚠️ hay ' + money(prox.pend) + ' sin clasificar (cuentan igual para el IVA y el IT)' : ''}</small>
    </div>` : '';
  const filasHtml = filas.map(f => `
    <tr class="${prox && f.mes === prox.mes ? 'fact-actual' : ''}">
      <td>${escapeHtml(factMesLabel(f.mes))}</td>
      <td style="text-align:right;">${money(f.compras)}</td>
      <td style="text-align:right;">${money(f.ventas)}</td>
      <td style="text-align:right;">${money(f.debito)}</td>
      <td style="text-align:right;">${money(f.credito)}</td>
      <td style="text-align:right;">${money(f.saldoAnt)}</td>
      <td style="text-align:right;">${money(f.ivaPagar)}</td>
      <td style="text-align:right;">${money(f.it)}</td>
      <td style="text-align:right;"><strong>${money(f.total)}</strong></td>
      <td>${factVenceTxt(f.mes)}</td>
    </tr>`).join('');
  return `
    ${proxHtml}
    <div class="panel"><div class="panel-body">
      <div class="fact-form">
        <label>Saldo de crédito fiscal (IVA) que traías de antes de enero 2026 (Bs)
          <input type="number" id="factSaldoInicial" class="input" step="0.01" min="0" value="${d.saldoInicial || ''}" placeholder="0.00">
        </label>
        <label>Día límite de cada mes para declarar y pagar
          <input type="number" id="factDiaVence" class="input" step="1" min="1" max="28" value="${d.diaVence}">
        </label>
        <p class="hint" style="margin:0;">Saldo: si tu F-200 de diciembre 2025 terminó con saldo a favor, anótalo. Si no, déjalo vacío.</p>
      </div>
    </div></div>
    <div class="table-wrap">
      <table class="table fact-impuestos">
        <thead><tr>
          <th>Periodo</th><th style="text-align:right;">Compras</th><th style="text-align:right;">Ventas</th>
          <th style="text-align:right;">IVA débito 13 %</th><th style="text-align:right;">IVA crédito 13 %</th>
          <th style="text-align:right;">Saldo a favor anterior</th><th style="text-align:right;">IVA a pagar</th>
          <th style="text-align:right;">IT 3 %</th><th style="text-align:right;">Total a pagar</th><th>Vence</th>
        </tr></thead>
        <tbody>${filasHtml}
          <tr class="fact-total">
            <td><strong>TOTAL</strong></td>
            <td style="text-align:right;"><strong>${money(tot('compras'))}</strong></td>
            <td style="text-align:right;"><strong>${money(tot('ventas'))}</strong></td>
            <td style="text-align:right;"><strong>${money(tot('debito'))}</strong></td>
            <td style="text-align:right;"><strong>${money(tot('credito'))}</strong></td>
            <td></td>
            <td style="text-align:right;"><strong>${money(tot('ivaPagar'))}</strong></td>
            <td style="text-align:right;"><strong>${money(tot('it'))}</strong></td>
            <td style="text-align:right;"><strong>${money(tot('total'))}</strong></td><td></td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="hint" style="margin-top:12px;">
      Cálculo orientativo para el Régimen General: IVA 13 % sobre el total facturado (el IVA va incluido en el precio), IT 3 % sobre las ventas facturadas.
      El impuesto de un mes se declara y paga hasta el día ${d.diaVence} del mes siguiente.
      No incluye la actualización del saldo por UFV ni la compensación del IT con el IUE. Confírmalo con tu contador o con el SIN antes de pagar.
    </p>`;
}

// =========================================================================
//  PDF "RESULTADO DE FACTURAS E IMPUESTOS" (crédito que queda y cuánto pagar
//  en Manuales, Eléctricas y total, según el periodo elegido) + WhatsApp.
//  Solo LEE los datos de Facturas ya cargados: no toca Firebase ni guarda nada.
//  El crédito fiscal (IVA) es uno solo para todo el negocio; para separar el
//  pago por modo se reparte en proporción a las ventas facturadas de cada uno.
// =========================================================================
function factReparto(total, pesos){
  const suma = pesos.reduce((a, x) => a + x, 0);
  const out = pesos.map(() => 0);
  if(!(suma > 0)) return out;
  let ult = -1;
  pesos.forEach((x, i) => { if(x > 0) ult = i; out[i] = factRound(total * x / suma); });
  const dif = factRound(total - out.reduce((a, x) => a + x, 0));
  if(ult >= 0) out[ult] = factRound(out[ult] + dif);
  return out;
}

// Desglose de UN mes por grupo (Manuales / Eléctricas / sin clasificar).
function factDesgloseMes(f){
  const defs = [['manual', '🛠️ Herramientas Manuales', f.manual], ['electrico', '⚡ Herramientas Eléctricas', f.electrico]];
  if(f.pend > 0) defs.push(['pend', '❔ Sin clasificar', f.pend]);
  const pesos = defs.map(x => x[2]);
  const disp = factRound(f.credito + f.saldoAnt);
  const usado = factRound(Math.min(f.debito, disp));
  const deb = factReparto(f.debito, pesos);
  const ap = factReparto(usado, pesos);
  const it = factReparto(f.it, pesos);
  return {
    usado, disp,
    grupos: defs.map((x, i) => {
      const iva = factRound(deb[i] - ap[i]);
      return { key: x[0], label: x[1], ventas: factRound(x[2]), debito: deb[i], credAp: ap[i], iva, it: it[i], total: factRound(iva + it[i]) };
    })
  };
}

// Todo lo que lleva el PDF para el periodo elegido (un mes o el acumulado).
function factResultadoPeriodo(){
  const c = factCalc();
  const r = c.fila;
  const meses = factMes === 'todos' ? c.filas : [r];
  const grupos = {};
  let usado = 0;
  meses.forEach(f => {
    const d = factDesgloseMes(f);
    usado += d.usado;
    d.grupos.forEach(g => {
      const a = grupos[g.key] || (grupos[g.key] = { key: g.key, label: g.label, ventas: 0, debito: 0, credAp: 0, iva: 0, it: 0, total: 0 });
      ['ventas', 'debito', 'credAp', 'iva', 'it', 'total'].forEach(k => { a[k] = factRound(a[k] + g[k]); });
    });
  });
  const lista = ['manual', 'electrico', 'pend'].filter(k => grupos[k] && (k !== 'pend' || grupos[k].ventas > 0)).map(k => grupos[k]);
  if(!lista.length) ['manual', 'electrico'].forEach((k, i) => lista.push({ key: k, label: i ? '⚡ Herramientas Eléctricas' : '🛠️ Herramientas Manuales', ventas: 0, debito: 0, credAp: 0, iva: 0, it: 0, total: 0 }));
  return { r, grupos: lista, usado: factRound(usado), meses };
}

// Detalle del periodo para el PDF: ventas por producto (separadas por modo) y compras.
function factResultadoDetalle(){
  const c = factCalc();
  const g = { manual: [], electrico: [], pend: [] };
  c.ventas.forEach(v => {
    (v.items || []).forEach(it => {
      const k = it.modo === 'manual' ? 'manual' : (it.modo === 'electrico' ? 'electrico' : 'pend');
      g[k].push({
        fecha: v.fecha || '', nro: v.nro || '', codigo: it.codigo || '', descripcion: it.descripcion || '',
        cantidad: Number(it.cantidad) || 0, precio: Number(it.precio) || 0,
        descuento: Number(it.descuento) || 0, importe: Number(it.importe) || 0
      });
    });
  });
  Object.keys(g).forEach(k => g[k].sort((a, b) => String(a.fecha).localeCompare(String(b.fecha))));
  const compras = c.compras.slice().sort((a, b) => String(a.fecha).localeCompare(String(b.fecha))).map(x => ({
    fecha: x.fecha || '',
    empresa: String(x.proveedor || x.nota || '').replace(/\s*·\s*Fact\.?\s*N°.*$/i, '').trim() || '—',
    monto: Number(x.monto) || 0
  }));
  return { ventas: g, compras, ventasMes: c.ventasMes };
}

function factBuildResultadoHtml(preview){
  const R = factResultadoPeriodo();
  const r = R.r;
  const periodo = factMesLabel(factMes);
  const vence = factMes !== 'todos' ? factVenceTxt(factMes) : '';
  const m = n => escapeHtml(fmtMoney(n));
  const hoy = boliviaDateKey(new Date()).split('-').reverse().join('/');
  const tot = k => factRound(R.grupos.reduce((a, g) => a + g[k], 0));
  const color = { manual: '#f26522', electrico: '#f6c000', pend: '#999999' };
  const nombre = { manual: 'Manuales', electrico: 'Eléctricas', pend: 'Sin clasificar' };
  const D = factResultadoDetalle();
  const fFmt = f => { const p = String(f || '').split('-'); return p.length === 3 ? p[2] + '/' + p[1] + '/' + p[0] : escapeHtml(f || ''); };
  const tablaVentas = (key, titulo) => {
    const lst = D.ventas[key];
    if(!lst.length) return '';
    const sub = factRound(lst.reduce((a, x) => a + x.importe, 0));
    const hayDesc = lst.some(x => x.descuento > 0);
    return `
  <h2><span class="dot" style="background:${color[key]};"></span>${titulo} — ${lst.length} producto(s)</h2>
  <table class="det">
    <thead><tr><th class="l" style="width:11%;">Fecha</th><th class="l" style="width:14%;">Código</th><th class="l">Descripción</th><th style="width:8%;">Cant.</th><th style="width:13%;">Precio</th>${hayDesc ? '<th style="width:11%;">Desc.</th>' : ''}<th style="width:14%;">Importe</th></tr></thead>
    <tbody>${lst.map(x => `
      <tr><td class="l n">${fFmt(x.fecha)}</td><td class="l n">${escapeHtml(x.codigo || '—')}</td><td class="l n">${escapeHtml(x.descripcion)}</td><td>${x.cantidad}</td><td>${m(x.precio)}</td>${hayDesc ? '<td>' + m(x.descuento) + '</td>' : ''}<td class="b">${m(x.importe)}</td></tr>`).join('')}
      <tr class="tot"><td class="l" colspan="${hayDesc ? 6 : 5}">TOTAL ${titulo.toUpperCase()}</td><td>${m(sub)}</td></tr>
    </tbody>
  </table>`;
  };
  const hayVentasDet = D.ventas.manual.length || D.ventas.electrico.length || D.ventas.pend.length;
  const ventasMesHtml = D.ventasMes.length ? `
  <p class="nota" style="color:#555;">Ventas anotadas a mano (sin PDF de factura): ${D.ventasMes.map(x => escapeHtml(factMesLabel(x.mes)) + ' — Manuales ' + m(x.manual) + ', Eléctricas ' + m(x.electrico)).join(' · ')}</p>` : '';
  const totCompras = factRound(D.compras.reduce((a, x) => a + x.monto, 0));
  const comprasHtml = `
  <h2>Compras con factura</h2>
  ${D.compras.length ? `<table class="det">
    <thead><tr><th class="l" style="width:16%;">Fecha</th><th class="l">Empresa</th><th style="width:22%;">Monto</th></tr></thead>
    <tbody>${D.compras.map(x => `
      <tr><td class="l n">${fFmt(x.fecha)}</td><td class="l n">${escapeHtml(x.empresa)}</td><td class="b">${m(x.monto)}</td></tr>`).join('')}
      <tr class="tot"><td class="l" colspan="2">TOTAL COMPRAS</td><td>${m(totCompras)}</td></tr>
    </tbody>
  </table>` : '<div class="meta">Sin compras con factura en este periodo.</div>'}`;
  const quedaTxt = factMes === 'todos' ? 'Crédito que queda al final' : 'Crédito que queda (pasa al mes siguiente)';
  const filas = R.grupos.map(g => `
      <tr>
        <td class="l"><span class="dot" style="background:${color[g.key] || '#999'};"></span>${escapeHtml(nombre[g.key] || g.label)}</td>
        <td>${m(g.ventas)}</td><td>${m(g.debito)}</td><td>${m(g.credAp)}</td>
        <td>${m(g.iva)}</td><td>${m(g.it)}</td><td class="b">${m(g.total)}</td>
      </tr>`).join('');
  const tarjetas = R.grupos.filter(g => g.key !== 'pend').map(g => `
      <div class="card" style="border-top:4px solid ${color[g.key]};">
        <div class="card-t">${escapeHtml(nombre[g.key])}</div>
        <div class="card-v">${m(g.total)}</div>
        <div class="card-s">IVA ${m(g.iva)} + IT ${m(g.it)}</div>
      </div>`).join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Facturas e impuestos - ${escapeHtml(periodo)}</title>
<style>
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; box-sizing: border-box; }
  @page { size: letter portrait; margin: 15mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 12px; color: #1a1a1a; margin: 0; padding: 15mm; }
  h1 { font-size: 20px; margin: 0 0 4px 0; color: #f26522; }
  h2 { font-size: 14px; margin: 20px 0 6px 0; color: #333; border-bottom: 2px solid #f26522; padding-bottom: 3px; }
  .meta { font-size: 11px; color: #666; margin-bottom: 8px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; table-layout: fixed; }
  th { background: #f26522; color: #fff; padding: 7px 5px; text-align: right; font-size: 10.5px; vertical-align: middle; }
  th.l { text-align: left; width: 21%; }
  td { padding: 8px 5px; text-align: right; border-bottom: 1px solid #ddd; font-size: 11.5px; word-wrap: break-word; }
  td.l { text-align: left; font-weight: bold; }
  td.b { font-weight: bold; }
  tr.tot td { background: #fff3ea; font-weight: bold; border-top: 2px solid #333; }
  .dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; }
  .cred td { text-align: left; font-size: 12px; }
  .cred td.n { text-align: right; font-weight: bold; width: 30%; }
  .cred tr.dest td { background: #eafaf1; border-top: 2px solid #27ae60; font-size: 13px; }
  .cards { display: flex; gap: 12px; margin-top: 8px; }
  .card { flex: 1; border: 1px solid #ddd; border-radius: 6px; padding: 10px 12px; text-align: center; }
  .card-t { font-size: 11px; color: #555; font-weight: bold; text-transform: uppercase; }
  .card-v { font-size: 20px; font-weight: bold; margin: 4px 0; }
  .card-s { font-size: 10px; color: #777; }
  .big { margin-top: 16px; padding: 12px; border: 2px solid #c0392b; border-radius: 8px; text-align: center; }
  .big span { display: block; font-size: 11px; color: #555; margin-bottom: 2px; }
  .big strong { font-size: 26px; color: #c0392b; }
  .ok { margin-top: 10px; padding: 9px 11px; background: #eafaf1; border: 1px solid #27ae60; border-radius: 6px; font-size: 11.5px; }
  .nota { margin-top: 16px; font-size: 9.5px; color: #888; line-height: 1.45; }
  .footer { margin-top: 12px; font-size: 9px; color: #999; text-align: center; border-top: 1px solid #ddd; padding-top: 6px; }
  .blk { page-break-inside: avoid; }
  .det td.n { font-weight: normal; font-size: 10.5px; }
  .det td.l.n { font-weight: normal; }
  .det tr { page-break-inside: avoid; }
  .det th.l { width: auto; }
  @media print { body { padding: 0; } .no-print { display: none; } }
${preview ? '  body { padding: 14px !important; }\n' : ''}</style></head><body>
  <h1 style="font-size:22px; text-align:center; margin:0;">CONTROL MAESTRO<br>DE OPERACIONES COMERCIALES FACTURADAS</h1>
  <div style="font-size:16px; font-weight:bold; color:#333; text-align:center; margin:4px 0 6px;">${escapeHtml(factEncabezadoLineas()[2])}</div>
  <div class="meta" style="text-align:center;">${vence ? 'Vence el: <strong>' + vence + '</strong> &nbsp;|&nbsp; ' : ''}Generado: ${hoy}</div>

  ${hayVentasDet ? tablaVentas('manual', 'Ventas Manuales') + tablaVentas('electrico', 'Ventas Eléctricas') + tablaVentas('pend', 'Ventas sin clasificar') : '<h2>Ventas del periodo</h2><div class="meta">No hay facturas de venta con productos en este periodo.</div>'}
  ${ventasMesHtml}
  ${comprasHtml}

  <div class="blk">
  <h2>Crédito fiscal (IVA)</h2>
  <table class="cred">
    <tr><td>Compras con factura</td><td class="n">${m(r.compras)}</td></tr>
    <tr><td>Crédito generado por compras (13 %)</td><td class="n">${m(r.credito)}</td></tr>
    <tr><td>Saldo de crédito del mes anterior</td><td class="n">${m(r.saldoAnt)}</td></tr>
    <tr><td>Crédito disponible</td><td class="n">${m(factRound(r.credito + r.saldoAnt))}</td></tr>
    <tr><td>Crédito usado para bajar el IVA</td><td class="n">${m(R.usado)}</td></tr>
    <tr class="dest"><td><strong>${quedaTxt}</strong></td><td class="n">${m(r.saldoSig)}</td></tr>
  </table>
  ${r.saldoSig > 0
    ? `<div class="ok"><strong style="color:#1e8449;">1. Crédito fiscal acumulado: ${m(r.saldoSig)}</strong><br>Con el 13 %: puedes facturar hasta <strong>${m(r.margen)}</strong> más sin pagar IVA (el IT 3 % se paga igual).</div>`
    : `<div class="ok" style="background:#fdecea; border-color:#c0392b;"><strong style="color:#c0392b;">1. SIN crédito fiscal acumulado: ${m(0)}</strong><br>Con el 13 %: ${m(0)}. Cada Bs 100 que factures paga Bs 13 de IVA + Bs 3 de IT (16 %).</div>`}
  </div>

  <div class="blk">
  <h2>Cuánto hay que pagar</h2>
  <div class="cards">${tarjetas}
    <div class="card" style="border-top:4px solid #c0392b;">
      <div class="card-t">Total</div>
      <div class="card-v" style="color:#c0392b;">${m(r.total)}</div>
      <div class="card-s">IVA ${m(tot('iva'))} + IT ${m(tot('it'))}</div>
    </div>
  </div>
  <table>
    <thead><tr>
      <th class="l">Grupo</th><th>Ventas con factura</th><th>IVA débito 13 %</th><th>Crédito aplicado</th>
      <th>IVA a pagar</th><th>IT 3 %</th><th>Total a pagar</th>
    </tr></thead>
    <tbody>${filas}
      <tr class="tot"><td class="l">TOTAL</td><td>${m(tot('ventas'))}</td><td>${m(tot('debito'))}</td><td>${m(tot('credAp'))}</td><td>${m(tot('iva'))}</td><td>${m(tot('it'))}</td><td>${m(tot('total'))}</td></tr>
    </tbody>
  </table>
  <div class="big"><span>TOTAL A PAGAR — ${escapeHtml(periodo)}</span><strong>${m(r.total)}</strong></div>
  </div>

  <p class="nota">El crédito fiscal es uno solo para todo el negocio; para separar el pago entre Manuales y Eléctricas se reparte en proporción a las ventas facturadas de cada grupo. IVA 13 % sobre lo facturado, IT 3 % sobre las ventas facturadas. Cálculo orientativo (no incluye actualización por UFV ni compensación del IT con el IUE): confírmalo con tu contador o con el SIN antes de pagar.</p>
  <div class="footer">TIENDA 1 — StockFerre — Facturas e impuestos — ${escapeHtml(periodo)}</div>
</body></html>`;
}

function factTextoResultado(){
  const R = factResultadoPeriodo();
  const periodo = factMesLabel(factMes);
  const g = k => R.grupos.find(x => x.key === k);
  const man = g('manual'), ele = g('electrico');
  return '🧾 Facturas e impuestos — ' + periodo +
    '\n🛠️ Manuales: ' + fmtMoney(man ? man.total : 0) +
    '\n⚡ Eléctricas: ' + fmtMoney(ele ? ele.total : 0) +
    '\n💰 TOTAL a pagar: ' + fmtMoney(R.r.total) +
    '\n🏦 Crédito que queda: ' + fmtMoney(R.r.saldoSig);
}

// =========================================================================
//  PDF NATIVO (tamaño CARTA VERTICAL) del resultado de Facturas.
//  Se dibuja directamente (texto vectorial), sin "tomar una foto" de la
//  pantalla con html2pdf: así el tamaño de página es siempre carta vertical,
//  no depende del tamaño de la ventana y no necesita descargar ninguna librería.
//  Orden: ventas, compras, crédito fiscal y cuánto hay que pagar.
// =========================================================================
const FACT_HW = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const FACT_HWB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];

// Texto -> caracteres WinAnsi (lo que entiende la fuente Helvetica del PDF).
function pdfEnc(s){
  const map = { '—': '\x97', '–': '\x96', '’': '\x92', '‘': '\x91', '“': '\x93', '”': '\x94', '•': '\x95', '…': '\x85' };
  let out = '';
  for(const ch of String(s == null ? '' : s).normalize('NFC')){
    const c = ch.charCodeAt(0);
    if(map[ch]) out += map[ch];
    else if(c >= 32 && c <= 255) out += ch;
    else if(c === 9 || c === 10) out += ' ';
  }
  return out;
}
function pdfEsc(s){ return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }
function pdfCharW(ch, bold){
  const c = ch.charCodeAt(0);
  const T = bold ? FACT_HWB : FACT_HW;
  if(c >= 32 && c <= 126) return T[c - 32];
  if(c === 0x97 || c === 0x85) return 1000;
  if(c === 0x96) return 556;
  if(c === 0x92 || c === 0x91) return 222;
  if(c === 0x93 || c === 0x94) return 333;
  if(c === 0x95) return 350;
  if(c === 0xB7) return 278;
  if(c === 0xB0) return 400;
  if(c === 0xF7 || c === 0xD7) return 584;
  if(c === 0xBF) return 611;
  if(c === 0xA1) return 333;
  const b = ch.normalize('NFD').charCodeAt(0);
  return (b >= 32 && b <= 126) ? T[b - 32] : 556;
}
function pdfW(s, size, bold){ let w = 0; for(const ch of s) w += pdfCharW(ch, bold); return w * size / 1000; }
function pdfWrap(s, maxw, size, bold){
  s = pdfEnc(s);
  const out = [];
  let linea = '';
  const empuja = pal => {
    // palabra más ancha que la columna: se parte por letras
    while(pdfW(pal, size, bold) > maxw && pal.length > 1){
      let k = pal.length - 1;
      while(k > 1 && pdfW(pal.slice(0, k), size, bold) > maxw) k--;
      if(linea){ out.push(linea); linea = ''; }
      out.push(pal.slice(0, k)); pal = pal.slice(k);
    }
    return pal;
  };
  s.split(/\s+/).filter(Boolean).forEach(pal => {
    const prueba = linea ? linea + ' ' + pal : pal;
    if(pdfW(prueba, size, bold) <= maxw){ linea = prueba; return; }
    if(linea){ out.push(linea); linea = ''; }
    linea = empuja(pal);
  });
  if(linea) out.push(linea);
  return out.length ? out : [''];
}

// Encabezado del documento (3 líneas centradas).
function factEncabezadoLineas(){
  const per = factMes === 'todos' ? 'TODO EL AÑO (ACUMULADO)' : String(factMesLabel(factMes)).toUpperCase();
  return ['CONTROL MAESTRO', 'DE OPERACIONES COMERCIALES FACTURADAS', per];
}

function factPdfNativo(){
  const R = factResultadoPeriodo(), D = factResultadoDetalle(), r = R.r;
  const periodo = factMesLabel(factMes);
  const vence = factMes !== 'todos' ? factVenceTxt(factMes) : '';
  const hoy = boliviaDateKey(new Date()).split('-').reverse().join('/');
  const W = 612, H = 792, M = 40, CW = 532, LIM = M + 18;
  const ORANGE = '#f26522', COLOR = { manual: '#f26522', electrico: '#f6c000', pend: '#999999' };
  const NOMBRE = { manual: 'Manuales', electrico: 'Eléctricas', pend: 'Sin clasificar' };
  const fFmt = f => { const p = String(f || '').split('-'); return p.length === 3 ? p[2] + '/' + p[1] + '/' + p[0] : String(f || ''); };
  const pages = [];
  let cur, y;
  const nuevaPagina = () => { cur = []; pages.push(cur); y = H - M; };
  nuevaPagina();
  const rg = (hex, op) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => (v / 255).toFixed(3)).join(' ') + ' ' + op; };
  const nn = v => String(Math.round(v * 100) / 100);
  const txt = (x, yy, s, size, o) => {
    o = o || {};
    s = pdfEnc(s);
    if(!s) return;
    const w = pdfW(s, size, o.bold);
    const xx = o.a === 'r' ? x - w : (o.a === 'c' ? x - w / 2 : x);
    cur.push('BT /F' + (o.bold ? 2 : 1) + ' ' + size + ' Tf ' + rg(o.c || '#1a1a1a', 'rg') + ' ' + nn(xx) + ' ' + nn(yy) + ' Td (' + pdfEsc(s) + ') Tj ET');
  };
  const rect = (x, yy, w, h, fill, stroke, lw) => {
    let op = '';
    if(fill) op += rg(fill, 'rg') + ' ';
    if(stroke) op += rg(stroke, 'RG') + ' ' + (lw || 1) + ' w ';
    cur.push(op + nn(x) + ' ' + nn(yy) + ' ' + nn(w) + ' ' + nn(h) + ' re ' + (fill && stroke ? 'B' : (fill ? 'f' : 'S')));
  };
  const linea = (x1, x2, yy, c, lw) => cur.push(rg(c, 'RG') + ' ' + (lw || 0.5) + ' w ' + nn(x1) + ' ' + nn(yy) + ' m ' + nn(x2) + ' ' + nn(yy) + ' l S');
  const punto = (cx, cy, rad, c) => {
    const k = 0.5523 * rad;
    cur.push(rg(c, 'rg') + ' ' + nn(cx + rad) + ' ' + nn(cy) + ' m ' +
      nn(cx + rad) + ' ' + nn(cy + k) + ' ' + nn(cx + k) + ' ' + nn(cy + rad) + ' ' + nn(cx) + ' ' + nn(cy + rad) + ' c ' +
      nn(cx - k) + ' ' + nn(cy + rad) + ' ' + nn(cx - rad) + ' ' + nn(cy + k) + ' ' + nn(cx - rad) + ' ' + nn(cy) + ' c ' +
      nn(cx - rad) + ' ' + nn(cy - k) + ' ' + nn(cx - k) + ' ' + nn(cy - rad) + ' ' + nn(cx) + ' ' + nn(cy - rad) + ' c ' +
      nn(cx + k) + ' ' + nn(cy - rad) + ' ' + nn(cx + rad) + ' ' + nn(cy - k) + ' ' + nn(cx + rad) + ' ' + nn(cy) + ' c f');
  };
  const necesita = h => { if(y - h < LIM) nuevaPagina(); };
  const h2 = (label, dotC) => {
    necesita(70);
    y -= 26;
    if(dotC) punto(M + 4, y + 4, 4, dotC);
    txt(M + (dotC ? 14 : 0), y, label, 12, { bold: true, c: '#333333' });
    linea(M, M + CW, y - 5, ORANGE, 1.5);
    y -= 10;
  };
  const parrafo = (s, size, c, bold, lh) => {
    pdfWrap(s, CW, size, bold).forEach(l => { necesita(lh + 2); y -= lh; txt(M, y, l, size, { c, bold }); });
  };

  // tabla: cols [{w,a}], head [..] (o null), rows [{cells, tot, bold, fill, span}]
  const tabla = (cols, head, rows, o) => {
    o = o || {};
    const fs = o.fs || 9, col = o.color || ORANGE, lh = fs + 2.5, pad = 4;
    const cabecera = () => {
      if(!head) return;
      const ls = head.map((h, i) => pdfWrap(h, cols[i].w - 2 * pad, 8.5, true));
      const hh = Math.max.apply(null, ls.map(l => l.length)) * 11 + 8;
      necesita(hh + 34);
      rect(M, y - hh, CW, hh, col);
      let x = M;
      ls.forEach((l, i) => {
        l.forEach((t, k) => txt(cols[i].a === 'r' ? x + cols[i].w - pad : x + pad, y - 12.5 - k * 11, t, 8.5, { bold: true, c: '#ffffff', a: cols[i].a === 'r' ? 'r' : 'l' }));
        x += cols[i].w;
      });
      y -= hh;
    };
    cabecera();
    rows.forEach(rw => {
      const span = rw.span || 1;
      const ec = span > 1 ? [{ w: cols.slice(0, span).reduce((a, c) => a + c.w, 0), a: cols[0].a }].concat(cols.slice(span)) : cols;
      const bold = !!(rw.bold || rw.tot);
      const celdas = rw.cells.map(c => (c && typeof c === 'object') ? c : { t: c });
      const ls = celdas.map((c, i) => pdfWrap(String(c.t), ec[i].w - 2 * pad - (c.dot ? 10 : 0), fs, bold));
      const rh = Math.max.apply(null, ls.map(l => l.length)) * lh + 7;
      if(y - rh < LIM){ nuevaPagina(); cabecera(); }
      if(rw.fill) rect(M, y - rh, CW, rh, rw.fill);
      if(rw.tot) linea(M, M + CW, y, '#333333', 1);
      let x = M;
      ls.forEach((l, i) => {
        const c = celdas[i], der = ec[i].a === 'r';
        if(c.dot) punto(x + pad + 3, y - 3.5 - fs + fs * 0.35, 3.2, c.dot);
        l.forEach((t, k) => txt(der ? x + ec[i].w - pad : x + pad + (c.dot ? 10 : 0), y - 3.5 - fs - k * lh, t, fs, { a: der ? 'r' : 'l', bold, c: c.c }));
        x += ec[i].w;
      });
      linea(M, M + CW, y - rh, rw.line || '#dddddd', rw.line ? 1.2 : 0.5);
      y -= rh;
    });
    y -= 4;
  };

  // ---------- Encabezado ----------
  y -= 12;
  const encab = factEncabezadoLineas();
  encab.forEach((l, i) => {
    const sz = i < 2 ? 17 : 14;
    y -= sz + 5;
    txt(M + CW / 2, y, l, sz, { bold: true, c: i < 2 ? ORANGE : '#333333', a: 'c' });
  });
  y -= 15;
  txt(M + CW / 2, y, (vence ? 'Vence el: ' + vence + '   |   ' : '') + 'Generado: ' + hoy, 9, { c: '#666666', a: 'c' });
  y -= 4;

  // ---------- 1. VENTAS ----------
  const claves = ['manual', 'electrico', 'pend'].filter(k => D.ventas[k].length);
  if(!claves.length){
    h2('Ventas del periodo');
    parrafo('No hay facturas de venta con productos en este periodo.', 9, '#666666', false, 12);
  }
  claves.forEach(k => {
    const lst = D.ventas[k];
    const sub = lst.reduce((a, x) => a + x.importe, 0);
    const hayDesc = lst.some(x => x.descuento > 0);
    const fijos = 54 + 66 + 34 + 62 + 68 + (hayDesc ? 52 : 0);
    const cols = [{ w: 54, a: 'l' }, { w: 66, a: 'l' }, { w: CW - fijos, a: 'l' }, { w: 34, a: 'r' }, { w: 62, a: 'r' }]
      .concat(hayDesc ? [{ w: 52, a: 'r' }] : []).concat([{ w: 68, a: 'r' }]);
    const head = ['Fecha', 'Código', 'Descripción', 'Cant.', 'Precio'].concat(hayDesc ? ['Desc.'] : []).concat(['Importe']);
    const rows = lst.map(x => ({ cells: [fFmt(x.fecha), x.codigo || '—', x.descripcion, String(x.cantidad), fmtMoney(x.precio)].concat(hayDesc ? [fmtMoney(x.descuento)] : []).concat([fmtMoney(x.importe)]) }));
    rows.push({ tot: true, fill: '#fff3ea', span: hayDesc ? 6 : 5, cells: ['TOTAL VENTAS ' + NOMBRE[k].toUpperCase(), fmtMoney(sub)] });
    h2('Ventas ' + NOMBRE[k] + ' — ' + lst.length + ' producto(s)', COLOR[k]);
    tabla(cols, head, rows, { fs: 8.5 });
  });
  if(D.ventasMes.length){
    parrafo('Ventas anotadas a mano (sin PDF de factura): ' + D.ventasMes.map(x => factMesLabel(x.mes) + ' — Manuales ' + fmtMoney(x.manual) + ', Eléctricas ' + fmtMoney(x.electrico)).join(' · '), 8, '#555555', false, 11);
  }

  // ---------- 2. COMPRAS ----------
  h2('Compras con factura');
  if(D.compras.length){
    const tc = D.compras.reduce((a, x) => a + x.monto, 0);
    const rows = D.compras.map(x => ({ cells: [fFmt(x.fecha), x.empresa, fmtMoney(x.monto)] }));
    rows.push({ tot: true, fill: '#fff3ea', span: 2, cells: ['TOTAL COMPRAS', fmtMoney(tc)] });
    tabla([{ w: 80, a: 'l' }, { w: CW - 80 - 100, a: 'l' }, { w: 100, a: 'r' }], ['Fecha', 'Empresa', 'Monto'], rows, { fs: 9 });
  }else{
    parrafo('Sin compras con factura en este periodo.', 9, '#666666', false, 12);
  }

  // ---------- 3. CRÉDITO FISCAL ----------
  h2('Crédito fiscal (IVA)');
  const quedaTxt = factMes === 'todos' ? 'Crédito que queda al final' : 'Crédito que queda (pasa al mes siguiente)';
  tabla([{ w: CW - 130, a: 'l' }, { w: 130, a: 'r' }], null, [
    { cells: ['Compras con factura', fmtMoney(r.compras)] },
    { cells: ['Crédito generado por compras (13 %)', fmtMoney(r.credito)] },
    { cells: ['Saldo de crédito del mes anterior', fmtMoney(r.saldoAnt)] },
    { cells: ['Crédito disponible', fmtMoney(r.credito + r.saldoAnt)] },
    { cells: ['Crédito usado para bajar el IVA', fmtMoney(R.usado)] },
    { cells: [quedaTxt, fmtMoney(r.saldoSig)], bold: true, fill: '#eafaf1', line: '#27ae60' }
  ], { fs: 10 });
  const tieneCred = r.saldoSig > 0;
  const tit = tieneCred ? '1. Crédito fiscal acumulado: ' + fmtMoney(r.saldoSig) : '1. SIN crédito fiscal acumulado: ' + fmtMoney(0);
  const det = tieneCred
    ? 'Con el 13 %: puedes facturar hasta ' + fmtMoney(r.margen) + ' más sin pagar IVA (el IT 3 % se paga igual).'
    : 'Con el 13 %: ' + fmtMoney(0) + '. Cada Bs 100 que factures paga Bs 13 de IVA + Bs 3 de IT (16 %).';
  const dl = pdfWrap(det, CW - 20, 9.5, false);
  const bh = 12 + 14 + dl.length * 12;
  necesita(bh + 10);
  rect(M, y - bh, CW, bh, tieneCred ? '#eafaf1' : '#fdecea', tieneCred ? '#27ae60' : '#c0392b', 1);
  txt(M + 10, y - 17, tit, 10.5, { bold: true, c: tieneCred ? '#1e8449' : '#c0392b' });
  dl.forEach((l, i) => txt(M + 10, y - 31 - i * 12, l, 9.5, { c: '#333333' }));
  y -= bh + 6;

  // ---------- 4. CUÁNTO HAY QUE PAGAR ----------
  h2('Cuánto hay que pagar');
  const tot = k => R.grupos.reduce((a, g) => a + g[k], 0);
  const tarjetas = R.grupos.filter(g => g.key !== 'pend').map(g => ({ t: NOMBRE[g.key], v: g.total, s: 'IVA ' + fmtMoney(g.iva) + ' + IT ' + fmtMoney(g.it), c: COLOR[g.key] }))
    .concat([{ t: 'Total', v: r.total, s: 'IVA ' + fmtMoney(tot('iva')) + ' + IT ' + fmtMoney(tot('it')), c: '#c0392b', rojo: true }]);
  necesita(66);
  const cw = (CW - 10 * (tarjetas.length - 1)) / tarjetas.length;
  tarjetas.forEach((t, i) => {
    const x = M + i * (cw + 10);
    rect(x, y - 54, cw, 54, '#ffffff', '#dddddd', 0.8);
    rect(x, y - 3, cw, 3, t.c);
    txt(x + cw / 2, y - 18, t.t.toUpperCase(), 8, { bold: true, c: '#555555', a: 'c' });
    txt(x + cw / 2, y - 35, fmtMoney(t.v), 15, { bold: true, c: t.rojo ? '#c0392b' : '#1a1a1a', a: 'c' });
    txt(x + cw / 2, y - 47, t.s, 7.5, { c: '#777777', a: 'c' });
  });
  y -= 64;
  const filas = R.grupos.map(g => ({ cells: [{ t: NOMBRE[g.key], dot: COLOR[g.key] }, fmtMoney(g.ventas), fmtMoney(g.debito), fmtMoney(g.credAp), fmtMoney(g.iva), fmtMoney(g.it), fmtMoney(g.total)], bold: false }));
  filas.push({ tot: true, fill: '#fff3ea', cells: ['TOTAL', fmtMoney(tot('ventas')), fmtMoney(tot('debito')), fmtMoney(tot('credAp')), fmtMoney(tot('iva')), fmtMoney(tot('it')), fmtMoney(tot('total'))] });
  tabla([{ w: 92, a: 'l' }, { w: 76, a: 'r' }, { w: 74, a: 'r' }, { w: 74, a: 'r' }, { w: 70, a: 'r' }, { w: 62, a: 'r' }, { w: 84, a: 'r' }],
    ['Grupo', 'Ventas con factura', 'IVA débito 13 %', 'Crédito aplicado', 'IVA a pagar', 'IT 3 %', 'Total a pagar'], filas, { fs: 8.5 });
  necesita(64);
  y -= 6;
  rect(M, y - 48, CW, 48, '#ffffff', '#c0392b', 1.5);
  txt(M + CW / 2, y - 17, 'TOTAL A PAGAR — ' + periodo, 9, { c: '#555555', a: 'c' });
  txt(M + CW / 2, y - 40, fmtMoney(r.total), 22, { bold: true, c: '#c0392b', a: 'c' });
  y -= 58;
  parrafo('El crédito fiscal es uno solo para todo el negocio; para separar el pago entre Manuales y Eléctricas se reparte en proporción a las ventas facturadas de cada grupo. IVA 13 % sobre lo facturado, IT 3 % sobre las ventas facturadas. Cálculo orientativo (no incluye actualización por UFV ni compensación del IT con el IUE): confírmalo con tu contador o con el SIN antes de pagar.', 7.5, '#888888', false, 10);

  // ---------- Pie de página y armado del archivo PDF ----------
  const n = pages.length;
  pages.forEach((pg, i) => {
    cur = pg;
    linea(M, M + CW, M + 6, '#dddddd', 0.5);
    txt(W / 2, M - 6, 'TIENDA 1 — StockFerre — Facturas e impuestos — ' + periodo + '   |   Página ' + (i + 1) + ' de ' + n, 7.5, { c: '#999999', a: 'c' });
  });
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [' + pages.map((_, i) => (5 + 2 * i) + ' 0 R').join(' ') + '] /Count ' + n + ' >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((pg, i) => {
    const s = pg.join('\n');
    objs[5 + 2 * i] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + W + ' ' + H + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + (6 + 2 * i) + ' 0 R >>';
    objs[6 + 2 * i] = '<< /Length ' + s.length + ' >>\nstream\n' + s + '\nendstream';
  });
  let out = '%PDF-1.4\n';
  const offs = [];
  for(let i = 1; i < objs.length; i++){ offs[i] = out.length; out += i + ' 0 obj\n' + objs[i] + '\nendobj\n'; }
  const xref = out.length;
  out += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
  for(let i = 1; i < objs.length; i++) out += String(offs[i]).padStart(10, '0') + ' 00000 n \n';
  out += 'trailer\n<< /Size ' + objs.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
  const bytes = new Uint8Array(out.length);
  for(let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255;
  return new Blob([bytes], { type: 'application/pdf' });
}

function factVistaPreviaResultado(){
  if(!factMes) factMes = factProximoPeriodo();
  abrirVistaPreviaPDF('🧾 Facturas e impuestos — ' + factMesLabel(factMes), factBuildResultadoHtml(true), () => factPdfResultado('pdf'));
}

async function factPdfResultado(accion){
  const btnId = accion === 'wa' ? 'btnFactPdfWA' : 'btnVistaPreviaExportar';
  const btn = document.getElementById(btnId);
  const txtOrig = btn ? btn.textContent : '';
  if(btn){ btn.disabled = true; btn.textContent = '⏳ Generando PDF...'; }
  try{
    if(!factMes) factMes = factProximoPeriodo();
    const blob = factPdfNativo();   // PDF carta vertical dibujado directo (sin html2pdf)
    const nombre = ('Facturas-impuestos-' + (factMes === 'todos' ? 'acumulado' : factMes)).replace(/[^\w\-]+/g, '-') + '.pdf';
    if(accion === 'wa'){
      await _entregarWhatsApp([{ blob, nombre }], factTextoResultado(), '');
    }else{
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = nombre;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast('PDF descargado: ' + nombre);
    }
  }catch(err){
    console.error('PDF facturas:', err);
    toast('No se pudo generar el PDF: ' + ((err && err.message) || err), 'error');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = txtOrig; }
  }
}

function setupFacturasEventos(){
  const root = document.getElementById('view-facturas');
  if(!root) return;
  const inp = document.getElementById('factFiles');
  inp.addEventListener('change', () => { if(inp.files && inp.files.length) factProcesarArchivos(inp.files); inp.value = ''; });
  const modalRev = document.getElementById('modalFactRevision');
  if(modalRev){
    modalRev.addEventListener('change', factRevOnChange);
    modalRev.addEventListener('input', factRevOnInput);
    document.getElementById('btnFactRevCancelar').addEventListener('click', factRevCerrar);
    document.getElementById('btnFactRevConfirmar').addEventListener('click', factRevConfirmar);
  }
  const inpC = document.getElementById('factFilesCompra');
  inpC.addEventListener('change', () => { if(inpC.files && inpC.files.length) factProcesarCompras(inpC.files); inpC.value = ''; });
  document.getElementById('factMes').addEventListener('change', e => { factMes = e.target.value; renderFacturas(); });
  const bPdf = document.getElementById('btnFactPdf'); if(bPdf) bPdf.addEventListener('click', factVistaPreviaResultado);
  const bPdfWa = document.getElementById('btnFactPdfWA'); if(bPdfWa) bPdfWa.addEventListener('click', () => factPdfResultado('wa'));
  root.addEventListener('click', e => {
    const t = e.target.closest('button');
    if(!t) return;
    if(t.dataset.factTab){ factTab = t.dataset.factTab; renderFacturas(); return; }
    if(t.hasAttribute('data-fact-subir')){ inp.value = ''; inp.click(); return; }
    if(t.hasAttribute('data-fact-subir-compra')){ inpC.value = ''; inpC.click(); return; }
    if(t.hasAttribute('data-fact-add-compra')){ factAgregarCompra(); return; }
    if(t.hasAttribute('data-fact-add-vmes')){ factAgregarVentaMes(); return; }
    if(t.dataset.factDelCompra){ factBorrarCompra(t.dataset.factDelCompra); return; }
    if(t.dataset.factDelVmes){ factBorrarVentaMes(t.dataset.factDelVmes); return; }
    if(t.dataset.factDelVenta){ e.preventDefault(); factBorrarFactura(t.dataset.factDelVenta); return; }
    if(t.dataset.factRes){ const p = t.dataset.factRes.split('|'); factResolver(p[0], parseInt(p[1], 10), p[2]); }
  });
  root.addEventListener('change', e => {
    if(e.target.id === 'factDiaVence'){
      const d = factLoad();
      d.diaVence = Math.min(28, Math.max(1, parseInt(e.target.value, 10) || 9));
      factSubirCfg({ diaVence: d.diaVence });
      renderFacturas();
      return;
    }
    if(e.target.id === 'factSaldoInicial'){
      const d = factLoad();
      d.saldoInicial = Math.max(0, parseFloat(e.target.value) || 0);
      factSubirCfg({ saldoInicial: d.saldoInicial });
      renderFacturas();
      return;
    }
    const s = e.target.closest('select[data-fact-sel]');
    if(!s) return;
    const p = s.dataset.factSel.split('|');
    factResolver(p[0], parseInt(p[1], 10), s.value);
  });
}

const VIEW_TITLES = {
  inicio: 'Inicio',
  escaner: 'Escanear',
  productos: 'Productos',
  categorias: 'Categorías',
  ventas: 'Ventas',
  topventas: 'Productos más vendidos',
  pedidos: 'Pedidos',
  compras: 'Ingresos',
  finanzas: 'Estado Financiero',
  retiros: 'Pagos',
  deudas: 'Deudas',
  gastos: 'Gastos del día',
  codigobarras: 'Añadir código de barras',
  inventario: 'Inventario',
  historial: 'Historial',
  facturas: 'Facturas',
  config: 'Configuración'
};

function updateInicioClock(){
  const timeEl = document.getElementById('inicioTime');
  const dateEl = document.getElementById('inicioDate');
  if(!timeEl || !dateEl) return;
  const now = new Date();
  timeEl.textContent = now.toLocaleTimeString('es-BO', { timeZone:'America/La_Paz', hour:'2-digit', minute:'2-digit', second:'2-digit' });
  dateEl.textContent = now.toLocaleDateString('es-BO', { timeZone:'America/La_Paz', weekday:'long', day:'numeric', month:'long', year:'numeric' });
}

function showView(name){
  if(welcomeTimer){ clearTimeout(welcomeTimer); welcomeTimer = null; }
  currentView = name;
  if(currentRole === 'guest' && (name === 'inventario' || name === 'compras' || name === 'finanzas' || name === 'retiros' || name === 'deudas' || name === 'gastos' || name === 'codigobarras' || name === 'topventas' || name === 'pedidos' || name === 'facturas')){
    toast('Los invitados no tienen acceso a esa sección', 'error');
    name = 'productos';
  }
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-' + name).classList.add('active');
  document.querySelectorAll('.nav-item[data-view]').forEach(btn=>{
    // El escáner ya no tiene pestaña propia: se abre desde Productos.
    btn.classList.toggle('active', btn.dataset.view === (name === 'escaner' ? 'productos' : name));
  });
  requestAnimationFrame(updateTopbarHeightVar);
  document.getElementById('viewTitle').textContent = VIEW_TITLES[name] || '';
  document.body.classList.toggle('inicio-theme', name === 'inicio');
  document.body.classList.remove('welcome-view');
  closeSidebarMobile();
  closeAllModals(); // por si venías con el escáner de inventario u otro modal abierto
  restoreScannerBlockHome();
  scanContext = 'lookup';
  // Fuera de "Añadir código de barras" el modo de escáner de código de barras
  // vuelve a estar disponible en la pestaña Escanear.
  const cbTab = document.querySelector('[data-scan-code-mode="codigobarras"]');
  if(cbTab) cbTab.style.display = '';

  if(name === 'inicio') updateInicioClock();
  if(name === 'productos') renderProductos();
  if(name === 'categorias') renderCategorias();
  if(name === 'ventas') renderVentas();
  if(name === 'topventas') renderTopVentas();
  if(name === 'pedidos') renderPedidos();
  if(name === 'compras') renderCompras();
  if(name === 'facturas') renderFacturas();
  if(name === 'finanzas') renderFinanzas();
  if(name === 'retiros') renderRetiros();
  if(name === 'deudas') renderDeudas();
  if(name === 'gastos') renderGastos();
  if(name === 'inventario') renderInventario();
  if(name === 'historial') renderHistorial();
  if(name === 'escaner'){
    document.getElementById('scanResult').innerHTML = '';
    if(!ocrActive && !zxingLiveActive) startActiveScanner();
  }else if(name === 'codigobarras'){
    openCodigoBarrasView();
  }else{
    stopActiveScanner();
  }
  saveSessionViewState(name);

  // "Atrás" del celular/navegador dentro del escáner: vuelve a Productos en
  // vez de salirse de Chrome. Entrar al escáner deja UNA entrada en el
  // historial; al salir por otro camino (botón, menú) esa entrada se consume.
  if(name === 'escaner' && !sfScanHist){
    try{ history.pushState({ sfScan: 1 }, ''); sfScanHist = true; }catch(e){ /* sin soporte */ }
  }else if(name !== 'escaner' && sfScanHist){
    sfScanHist = false;
    try{ sfHistSkip++; history.back(); }catch(e){ sfHistSkip = Math.max(0, sfHistSkip - 1); }
  }
}

function closeSidebarMobile(){
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarOverlay').classList.remove('open');
}

/* -------------------------------------------------------------------------
   10b. MODO: HERRAMIENTAS MANUALES / HERRAMIENTAS ELÉCTRICAS / INVITADO
   Manuales y Eléctricas son como "dos apps iguales" con bases de datos
   separadas (LocalStorage y Firebase independientes — ver
   storageKey()/invUpdatesKey()/firebaseDocId()). Cada modo puede tener su
   propia contraseña (guardada solo en este dispositivo), configurable desde
   la barra lateral de cada uno.

   El INVITADO no aparece en la pantalla principal: entra desde la puerta de
   contraseña ("Entrar como invitado") y va directo a su menú (barra lateral
   naranja), que combina los productos de Manuales y Eléctricas. El invitado
   no ve precio de compra ni de marca, no puede editar productos, y no tiene
   acceso a Inventario ni Configuración. Las ventas que registra se guardan
   en la base del modo al que pertenece el producto (ver guestCommitVenta).
   ------------------------------------------------------------------------- */
const MODO_KEY = 'stockferre_modo_v1';
const ROLE_KEY = 'stockferre_role_v1';
const REMEMBER_KEY = 'stockferre_remember_v1';
const NOTIF_KEY = 'stockferre_notif_v1';
const FIREBASE_KEY = 'stockferre_firebase_v1';
const MODO_LABELS = { manual: 'Herramientas Manuales', electrico: 'Herramientas Eléctricas', invitado: 'Modo Invitado' };

// "Dónde quedó la app": la última vista activa se guarda en sessionStorage, que
// solo se borra al CERRAR Chrome o la pestaña. Así, si la pestaña sigue viva
// (por ejemplo al volver de otra app y el navegador recargó la página), la app
// vuelve a la misma vista en vez de empezar desde Inicio. Al cerrar Chrome o la
// pestaña, sessionStorage se vacía solo y la app abre de nuevo desde Inicio.
const SESSION_VIEW_KEY = 'stockferre_session_view_v1';
function saveSessionViewState(viewName){
  try{
    sessionStorage.setItem(SESSION_VIEW_KEY, JSON.stringify({
      view: viewName || currentView,
      modo: currentModo,
      role: currentRole,
      scroll: 0,
      t: Date.now()
    }));
  }catch(e){}
}
// Guarda hasta dónde estaba desplazada la página (al salir de la pestaña o al
// recargar), para volver al mismo punto.
function saveSessionScroll(){
  try{
    let st = JSON.parse(sessionStorage.getItem(SESSION_VIEW_KEY));
    if(!st || !st.view) return;
    st.scroll = Math.round(window.scrollY || document.documentElement.scrollTop || 0);
    sessionStorage.setItem(SESSION_VIEW_KEY, JSON.stringify(st));
  }catch(e){}
}
function readSessionViewState(){
  try{ return JSON.parse(sessionStorage.getItem(SESSION_VIEW_KEY)) || null; }catch(e){ return null; }
}
// Devuelve el estado guardado de la pestaña si hay una sección (distinta de
// Inicio) a la que volver; si no, null y la app abre en Inicio.
function sesionRestaurable(){
  const ses = readSessionViewState();
  if(!ses || !ses.view || ses.view === 'inicio') return null;
  if(!['manual', 'electrico', 'invitado'].includes(ses.modo)) return null;
  if(!document.getElementById('view-' + ses.view)) return null;
  return ses;
}
function saveSessionScanResult(codigo){
  try{
    let st = JSON.parse(sessionStorage.getItem(SESSION_VIEW_KEY)) || {};
    st.view = 'escaner';
    st.lastCodigo = codigo;
    sessionStorage.setItem(SESSION_VIEW_KEY, JSON.stringify(st));
  }catch(e){}
}

let pendingGateModo = null;

// "Mantener sesión abierta": guarda qué modos no deben pedir contraseña en
// ESTE dispositivo (localStorage). No afecta a otros celulares ni PCs.
function getRememberedModes(){
  try{ return JSON.parse(localStorage.getItem(REMEMBER_KEY)) || {}; }catch(e){ return {}; }
}
function isRemembered(modo){ return !!getRememberedModes()[modo]; }
function setRememberedMode(modo, on){
  const obj = getRememberedModes();
  obj[modo] = !!on;
  try{ localStorage.setItem(REMEMBER_KEY, JSON.stringify(obj)); }catch(e){}
}
function syncRememberSwitchUI(){
  const sw = document.getElementById('rememberSwitch');
  if(!sw) return;
  sw.checked = currentModo === 'invitado' ? false : isRemembered(currentModo);
}

// "Activar notificaciones": avisa (con una notificación del navegador) cuando
// se registra una venta, tanto aquí como la que llega sincronizada por
// Firebase desde otro dispositivo. El permiso se pide al activar el suich y
// solo se guarda en este dispositivo.
function getNotifEnabled(){
  try{ return JSON.parse(localStorage.getItem(NOTIF_KEY)) || {}; }catch(e){ return {}; }
}
// De FÁBRICA está activado: si nunca se tocó el suich en este dispositivo, la
// opción viene en ON (el permiso del navegador se pide con el primer gesto).
function notifEnabled(modo){
  const obj = getNotifEnabled();
  if(obj[modo] === undefined) return true;
  return !!obj[modo];
}
function setNotifEnabled(modo, on){
  const obj = getNotifEnabled();
  obj[modo] = !!on;
  try{ localStorage.setItem(NOTIF_KEY, JSON.stringify(obj)); }catch(e){}
}
function syncNotifSwitchUI(){
  const sw = document.getElementById('notifySwitch');
  if(!sw) return;
  sw.checked = currentModo === 'invitado' ? false : notifEnabled(currentModo);
}

// "Conectar a Firebase": switch global de este dispositivo. De fábrica viene
// ENCENDIDO (la app conserva el comportamiento de siempre). Al apagarlo, la
// app deja de leer/escribir en Firebase: todo queda solo en este dispositivo.
// Solo afecta a este dispositivo, no a los demás.
function firebaseToggleOn(){
  try{ return localStorage.getItem(FIREBASE_KEY) !== '0'; }catch(e){ return true; }
}
function setFirebaseToggle(on){
  try{ localStorage.setItem(FIREBASE_KEY, on ? '1' : '0'); }catch(e){}
}
function setFirebaseToggleUI(on){
  const a = document.getElementById('firebaseSwitch');
  const b = document.getElementById('firebaseSwitchConfig');
  if(a) a.checked = !!on;
  if(b) b.checked = !!on;
}
function syncFirebaseSwitchUI(){
  setFirebaseToggleUI(firebaseToggleOn());
}

// Modo pro: recuerda en este dispositivo si el usuario lo dejó abierto (el
// submenú con Estado Financiero / Pagos / Deudas). El tema de colores es
// independiente: solo cambia los colores.
function syncProModeUI(){
  let pro = false;
  try{ pro = localStorage.getItem('stockferre_proMode') === '1'; }catch(e){}
  const group = document.getElementById('proGroup');
  const sub = document.getElementById('proSub');
  if(pro){
    if(group) group.classList.add('open');
    if(sub) sub.classList.add('open');
  }
  applyTheme(readSavedTheme(), false);
}

// Pestaña "👑 Modo Pro": al presionarla abre/cierra el submenú que se desliza
// hacia abajo con las pestañas exclusivas (Estado Financiero, Pagos, Deudas,
// Gastos del día).
function toggleProMode(){
  const group = document.getElementById('proGroup');
  const sub = document.getElementById('proSub');
  if(!group || !sub) return;
  const on = !group.classList.contains('open');
  group.classList.toggle('open', on);
  sub.classList.toggle('open', on);
  try{ localStorage.setItem('stockferre_proMode', on ? '1' : '0'); }catch(err){}
}

// Paleta de temas: blanco, negro, naranjado o amarillo.
function readSavedTheme(){
  try{
    let t = localStorage.getItem('stockferre_theme');
    if(t === 'dorado') return 'negro';
    if(t) return t;
  }catch(e){}
  return 'negro';
}

// Aplica el tema elegido en la paleta. Si showToast es true avisa con un
// mensaje (al abrir la app se aplica en silencio).
function applyTheme(color, showToast){
  if(!color || color === 'dorado') color = 'negro';
  document.body.classList.remove('theme-blanco', 'theme-negro', 'theme-naranja', 'theme-amarillo');
  document.body.classList.add('theme-' + color);
  try{ localStorage.setItem('stockferre_theme', color); }catch(err){}
  document.querySelectorAll('.palette-swatch').forEach(sw=>{
    sw.classList.toggle('active', sw.dataset.theme === color);
  });
  if(showToast){
    const NOMBRES = { blanco:'blanco', negro:'negro', naranja:'naranjado', amarillo:'amarillo' };
    toast('🎨 Tema ' + (NOMBRES[color] || color) + ' activado', 'success');
  }
}
function notificationsSupported(){ return 'Notification' in window; }
function requestNotifPermission(){
  return new Promise(resolve => {
    if(!notificationsSupported()){ resolve(false); return; }
    if(Notification.permission === 'granted'){ resolve(true); return; }
    if(Notification.permission === 'denied'){ resolve(false); return; }
    try{
      Notification.requestPermission().then(resolve).catch(()=> resolve(false));
    }catch(e){ resolve(false); }
  });
}
function notifySale(venta){
  if(!notificationsSupported()) return;
  if(!notifEnabled(currentModo)) return;
  if(!venta) return;
  if(Notification.permission !== 'granted'){
    // Las notificaciones vienen activadas de fábrica, pero el navegador pide
    // el permiso una sola vez: se solicita con este gesto del usuario (al
    // registrar la venta) si aún no fue concedido ni denegado.
    requestNotifPermission();
    return;
  }
  try{
    const total = (venta.total !== undefined && venta.total !== null) ? venta.total : 0;
    const cantidad = venta.cantidad || 1;
    const n = new Notification('💵 Nueva venta registrada', {
      body: (venta.nombre || 'Producto') + ' — ' + fmtMoney(total) + ' (x' + cantidad + ')'
    });
    n.onclick = ()=>{ try{ window.focus(); }catch(e){ /* ignorar */ } n.close(); };
  }catch(e){ /* ignorar */ }
}
// Compara las ventas antes/después de una sincronización remota y avisa las
// nuevas (ventas registradas en otro dispositivo).
function notifyNewRemoteSales(prevIds, newVentas){
  if(!notificationsSupported()) return;
  if(!notifEnabled(currentModo)) return;
  const prev = new Set(prevIds || []);
  (newVentas || []).forEach(v => {
    if(v && v.id && !prev.has(v.id)) notifySale(v);
  });
}

function passKeyFor(modo){ return 'stockferre_pass_' + modo + '_v1'; }

// Ofuscación simple (NO es seguridad real, solo evita que se vea la
// contraseña "a simple vista" en LocalStorage). Suficiente para separar el
// acceso entre los dos dueños del negocio.
function encodePass(pass){ return btoa(unescape(encodeURIComponent('sf::' + pass))); }

// La contraseña de cada modo se guarda DENTRO de la base de ese modo (campo
// _passEnc). Como la base se sincroniza por Firebase (ver saveDB/persistModoDB),
// la contraseña que pones en la PC también existe en el celular y al revés.
// La clave local antigua (passKeyFor) se conserva como respaldo y para migrar.
function getPassEnc(modo){
  try{
    const enc = loadModoDB(modo)._passEnc;
    if(enc) return enc;
  }catch(e){ /* ignorar */ }
  try{ return localStorage.getItem(passKeyFor(modo)); }catch(e){ return null; }
}
function hasPassword(modo){ return !!getPassEnc(modo); }
function setPassword(modo, pass){
  const enc = encodePass(pass);
  const dbObj = loadModoDB(modo);
  dbObj._passEnc = enc;
  persistModoDB(modo, dbObj);
  if(modo === currentModo && db) db._passEnc = enc; // para que saveDB() no la borre
  try{ localStorage.setItem(passKeyFor(modo), enc); }catch(e){}
}
function removePassword(modo){
  const dbObj = loadModoDB(modo);
  delete dbObj._passEnc;
  persistModoDB(modo, dbObj);
  if(modo === currentModo && db) delete db._passEnc; // para que saveDB() no la reescriba
  try{ localStorage.removeItem(passKeyFor(modo)); }catch(e){}
}
function checkPassword(modo, pass){
  return getPassEnc(modo) === encodePass(pass);
}

// Si el dueño ya tenía una contraseña en la clave local antigua, la pasa a la
// base del modo y la sube a Firebase una sola vez para que se sincronice a
// los demás celulares.
function migrateLegacyPasswords(){
  ['manual','electrico'].forEach(modo=>{
    try{
      const old = localStorage.getItem(passKeyFor(modo));
      if(!old) return;
      const dbObj = loadModoDB(modo);
      if(!dbObj._passEnc){
        dbObj._passEnc = old;
        persistModoDB(modo, dbObj);
        if(modo === currentModo && db) db._passEnc = old;
      }
    }catch(e){ /* ignorar */ }
  });
}

// Cambia la base de datos activa (LocalStorage + Firebase) al modo indicado.
// 'invitado' no se guarda como último modo: es una sesión temporal.
function switchModoData(modo){
  disconnectFirebase();
  disconnectGuestFirebase();
  modeToken++; // anula las lecturas async que quedaron en vuelo del modo anterior
  currentModo = modo;
  if(modo !== 'invitado'){ try{ localStorage.setItem(MODO_KEY, modo); }catch(e){} }
  document.body.classList.remove('modo-manual', 'modo-electrico', 'modo-invitado');
  document.body.classList.add('modo-' + modo);
  loadDB();
  loadInvUpdates();
  setSyncStatus('local');
  updateSidebarBrand();
  updatePasswordButtonLabel();
  syncRememberSwitchUI();
  syncNotifSwitchUI();
  // Carga las imágenes locales de este modo (IndexedDB, no Firebase)
  loadImagesForModo(modo).then(()=> rerenderCurrentView());
  if(modo === 'invitado') connectGuestFirebase();
  else connectFirebase();
}

// Punto de entrada desde los botones de Inicio (🛠️ Manuales / ⚡ Eléctricas).
// Si ese modo tiene contraseña puesta, pide la contraseña antes de entrar;
// si no, entra directo como dueño (admin) — así es "por ahora".
function attemptEnterModo(modo){
  // Un invitado nunca puede "colarse" como dueño: si el modo no tiene
  // contraseña, no hay puerta por la que entrar como administrador.
  if(currentRole === 'guest'){
    if(hasPassword(modo)){
      openPasswordGate(modo);
    }else{
      toast('Este modo no tiene contraseña. Pídele la contraseña al dueño.', 'warning');
    }
    return;
  }
  // Sesión recordada en este dispositivo: entra directo como dueño, sin pedir
  // contraseña (solo afecta al dispositivo local).
  if(isRemembered(modo)){
    currentRole = 'admin';
    try{ localStorage.setItem(ROLE_KEY, 'admin'); }catch(e){}
    enterModo(modo);
    return;
  }
  if(hasPassword(modo)){
    openPasswordGate(modo);
  }else{
    currentRole = 'admin';
    try{ localStorage.setItem(ROLE_KEY, 'admin'); }catch(e){}
    enterModo(modo);
  }
}

// El invitado ya no elige a cuál app entrar: entra directo al menú de
// invitado, que combina los productos de Manuales y Eléctricas.
function enterModoAsGuest(){
  guestSessionScans = [];
  guestSessionSearches = [];
  guestSessionInventory = [];
  currentRole = 'guest';
  try{ localStorage.removeItem(ROLE_KEY); }catch(e){}
  enterModo('invitado');
}

function enterModo(modo){
  switchModoData(modo);
  applyRoleUI();
  showWelcomeForMode(modo);
  if(currentRole === 'guest'){
    toast('Entraste al modo invitado', 'success');
  }else{
    toast(`Entraste a ${MODO_LABELS[modo]}`, 'success');
  }
}

// Pantalla de bienvenida: se muestra al entrar a un modo, con el nombre en el
// color de ese modo (naranja/amarillo/verde). Conserva el menú lateral para
// navegar. Dura medio segundo y salta sola a la pestaña Productos.
function showWelcomeForMode(modo){
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-welcome').classList.add('active');
  const sub = modo === 'manual' ? 'Herramientas Manuales'
    : modo === 'electrico' ? 'Herramientas Eléctricas'
    : 'TIENDA 1';
  document.getElementById('welcomeSubtitle').textContent = sub;
  // Logo grande debajo del título: 🛠️ en Manuales, ⚡ en Eléctricas, y en el
  // Invitado los dos logos juntos (🛠️ ⚡) en una sola fila.
  const logoEl = document.getElementById('welcomeLogo');
  if(logoEl){
    logoEl.innerHTML = modo === 'manual' ? '<span>🛠️</span>'
      : modo === 'electrico' ? '<span>⚡</span>'
      : '<span>🛠️</span><span>⚡</span>';
  }
  document.querySelectorAll('.nav-item[data-view]').forEach(btn=> btn.classList.remove('active'));
  document.getElementById('viewTitle').textContent = sub;
  document.body.classList.remove('inicio-theme');
  document.body.classList.add('welcome-view');
  closeSidebarMobile();
  closeAllModals();
  restoreScannerBlockHome();
  scanContext = 'lookup';
  // Salto automático a la pestaña de productos tras medio segundo.
  if(welcomeTimer) clearTimeout(welcomeTimer);
  welcomeTimer = setTimeout(()=>{ welcomeTimer = null; showView('productos'); }, 500);
  // Sonido de ingreso de sesión al entrar a las pantallas de bienvenida
  setTimeout(playLoginSound, 350);
}

// Sonido de "ingreso de sesión" (el clásico timbre/chime de bienvenida),
// generado con Web Audio para no depender de archivos de audio.
function playLoginSound(){
  try{
    const AC = window.AudioContext || window.webkitAudioContext;
    if(!AC) return;
    const ctx = sfAudioCtx(AC);
    if(ctx.state === 'suspended' && ctx.resume) ctx.resume();
    const now = ctx.currentTime;

    const tone = (freq, start, dur, vol) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      o.connect(g);
      g.connect(ctx.destination);
      g.gain.setValueAtTime(0, now + start);
      g.gain.linearRampToValueAtTime(vol, now + start + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
      o.start(now + start);
      o.stop(now + start + dur + 0.05);
    };

    // Chime ascendente cálido estilo "inicio de sesión"
    tone(523.25, 0.00, 0.7, 0.35);  // Do5
    tone(659.25, 0.00, 0.7, 0.28);  // Mi5
    tone(783.99, 0.00, 0.7, 0.22);  // Sol5
    tone(1046.5, 0.10, 0.8, 0.15);  // Do6 (brillo final)
  }catch(e){}
}

// Sonido al apretar los botones del menú lateral (distinto al de ingreso de
// sesión), generado con Web Audio. Chime suave, similar al de la pantalla de
// inicio/bienvenida pero más corto y discreto.
// Un solo AudioContext reutilizado: crear uno nuevo en cada clic era lo que
// hacía lenta la navegación del menú (y el navegador limita cuántos caben).
let _sfSharedAudioCtx = null;
function sfAudioCtx(AC){
  try{
    if(!_sfSharedAudioCtx || _sfSharedAudioCtx.state === 'closed') _sfSharedAudioCtx = new AC();
    return _sfSharedAudioCtx;
  }catch(e){ return new AC(); }
}
function playClickSound(){
  try{
    const AC = window.AudioContext || window.webkitAudioContext;
    if(!AC) return;
    const ctx = sfAudioCtx(AC);
    if(ctx.state === 'suspended' && ctx.resume) ctx.resume();
    const now = ctx.currentTime;

    const tone = (freq, start, dur, vol) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      o.connect(g);
      g.connect(ctx.destination);
      g.gain.setValueAtTime(0, now + start);
      g.gain.linearRampToValueAtTime(vol, now + start + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
      o.start(now + start);
      o.stop(now + start + dur + 0.05);
    };

    // Acorde mayor corto, en la línea del chime de bienvenida
    tone(523.25, 0.00, 0.25, 0.14);  // Do5
    tone(659.25, 0.00, 0.25, 0.12);  // Mi5
    tone(783.99, 0.00, 0.25, 0.10);  // Sol5
  }catch(e){}
}

// Sonido de venta registrada, generado con Web Audio. Arpegio ascendente
// suave y armónico (Cmaj7) con ondas puras: cálido y gentil con el oído,
// sin sonidos bruscos.
function playCashRegisterSound(){
  try{
    const AC = window.AudioContext || window.webkitAudioContext;
    if(!AC) return;
    const ctx = sfAudioCtx(AC);
    if(ctx.state === 'suspended' && ctx.resume) ctx.resume();
    const now = ctx.currentTime;

    // Nota suave: onda seno, ataque lento, caída larga y serena
    const note = (freq, start, dur, vol) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      o.connect(g);
      g.connect(ctx.destination);
      g.gain.setValueAtTime(0, now + start);
      g.gain.linearRampToValueAtTime(vol, now + start + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
      o.start(now + start);
      o.stop(now + start + dur + 0.05);
    };

    // Arpegio ascendente Cmaj7, cálido y armónico
    note(523.25,  0.00, 1.1, 0.16);  // Do5
    note(659.25,  0.10, 1.1, 0.14);  // Mi5
    note(783.99,  0.20, 1.2, 0.13);  // Sol5
    note(987.77,  0.30, 1.3, 0.12);  // Si5
    note(1046.50, 0.42, 1.5, 0.10);  // Do6
  }catch(e){}
}

function openPasswordGate(modo){
  pendingGateModo = modo;
  document.getElementById('gateModoLabel').textContent = MODO_LABELS[modo];
  const input = document.getElementById('gatePassInput');
  if(input) input.value = '';
  openModal('modalPasswordGate');
  setTimeout(()=>{ if(input) input.focus(); }, 150);
}

function applyRoleUI(){
  document.body.classList.toggle('role-guest', currentRole === 'guest');
  // Oculta los botones maestros (crear/borrar/importar) si esta PC no es la principal.
  applyMasterUI();
  // Los productos se ven en tarjetas siempre, pero los botones de editar y
  // eliminar dependen de quién seas, así que hay que repintar al cambiar de rol.
  const vistaProductos = document.getElementById('view-productos');
  if(vistaProductos && vistaProductos.classList.contains('active')) renderProductos();
}

// Restaura el modo guardado al abrir la app (sin pedir contraseña de nuevo:
// la contraseña solo se pide al elegir un modo desde Inicio). La app siempre
// abre como dueño en la pantalla principal: el modo invitado no se recuerda.
function restoreModo(){
  let modo = 'manual';
  try{ modo = localStorage.getItem(MODO_KEY) || 'manual'; }catch(e){}
  if(modo === 'invitado') modo = 'manual';
  currentRole = 'admin';
  // Si esta pestaña ya estaba dentro de una sección (sessionStorage), se
  // conserva el modo y el rol con los que estaba, sin volver a pedir contraseña.
  const ses = sesionRestaurable();
  if(ses){
    modo = ses.modo;
    currentRole = (ses.modo === 'invitado' || ses.role === 'guest') ? 'guest' : 'admin';
    if(ses.modo === 'invitado') currentRole = 'guest';
  }
  currentModo = modo;
  document.body.classList.remove('modo-manual', 'modo-electrico', 'modo-invitado');
  document.body.classList.add('modo-' + modo);
  applyRoleUI();
}

function updateSidebarBrand(){
  const iconEl = document.querySelector('.sidebar-brand .brand-icon');
  const strongEl = document.querySelector('.sidebar-brand .brand-text strong');
  const smallEl = document.querySelector('.sidebar-brand .brand-text small');
  // Logo según el modo: Manuales usa la llave cruzada con martillo 🛠️,
  // Eléctricas el ⚡ amarillo, y el Invitado muestra los dos juntos.
  // En el Invitado los logos NO van arriba con las letras: se quitan de ahí y
  // se muestran debajo de las pestañas, apilados en vertical y centrados.
  if(iconEl){
    iconEl.innerHTML = currentModo === 'invitado' ? ''
      : (currentModo === 'manual' ? '🛠️' : '⚡');
  }
  const logosEl = document.getElementById('sidebarLogos');
  if(logosEl){
    logosEl.innerHTML = currentModo === 'invitado' ? '<span>🛠️</span><span>⚡</span>' : '';
  }
  if(strongEl) strongEl.textContent = MODO_LABELS[currentModo] || 'TIENDA 1';
  if(smallEl){
    // "Consulta de productos" desaparece en Manuales y Eléctricas; en el
    // Invitado se muestra "Modo invitado".
    if(currentRole === 'guest'){
      smallEl.textContent = '👤 Modo invitado';
      smallEl.style.display = '';
    }else if(currentModo === 'manual' || currentModo === 'electrico'){
      smallEl.textContent = '';
      smallEl.style.display = 'none';
    }else{
      smallEl.textContent = 'Consulta de productos';
      smallEl.style.display = '';
    }
  }
}

// El botón "🔒 Agregar contraseña" se muestra dentro de Manuales y Eléctricas
// (dueño), y no para invitados.
function updatePasswordButtonLabel(){
  const btn = document.getElementById('btnAddPassword');
  if(!btn) return;
  btn.textContent = hasPassword(currentModo) ? '🔒 Cambiar contraseña' : '🔒 Agregar contraseña';
}

function openSetPasswordModal(){
  document.getElementById('setPassModoLabel').textContent = MODO_LABELS[currentModo];
  document.getElementById('setPassInput').value = '';
  document.getElementById('setPassConfirm').value = '';
  document.getElementById('btnRemovePassword').style.display = hasPassword(currentModo) ? 'inline-block' : 'none';
  openModal('modalSetPassword');
}

function handleSetPasswordSubmit(e){
  e.preventDefault();
  const p1 = document.getElementById('setPassInput').value;
  const p2 = document.getElementById('setPassConfirm').value;
  if(p1.length < 4){ toast('La contraseña debe tener al menos 4 caracteres', 'error'); return; }
  if(p1 !== p2){ toast('Las contraseñas no coinciden', 'error'); return; }
  setPassword(currentModo, p1);
  toast(`Contraseña guardada para ${MODO_LABELS[currentModo]}`, 'success');
  updatePasswordButtonLabel();
  closeAllModals();
}

/* -------------------------------------------------------------------------
   11. MODALES / TOASTS / CONFIRMACIÓN
   ------------------------------------------------------------------------- */

/* --- "ATRÁS" DEL CELULAR/NAVEGADOR: CIERRA VENTANA POR VENTANA (DUEÑOS) ---
   Cada modal abierto deja UNA entrada en el historial. Al apretar atrás se
   cierra SOLO la ventana de arriba; si quedan más, se re-armo la entrada para
   que el próximo atrás cierre la siguiente. Cuando ya no queda ninguna, el
   atrás funciona normal (sale de la app). Los invitados no usan esto. */
function pushModalHistory(){
  try{ history.pushState({ sfModal: 1 }, ''); sfModalHistDepth++; }
  catch(e){ /* sin soporte: el atrás queda como siempre */ }
}
// Consume las entradas de historia de modales ya cerrados con la X/fondo.
function consumeModalHistory(n){
  n = Math.min(n || 0, sfModalHistDepth);
  if(n <= 0) return;
  sfModalHistDepth -= n;
  sfHistSkip += n;
  for(let i = 0; i < n; i++) history.back();
}
// Detiene la cámara si la ventana que se cierra es la de un escáner.
function stopScannerForModal(id){
  if(id === 'modalInventarioScan' || id === 'modalVentaScan' || id === 'modalCompraScan'){
    try{ stopActiveScanner(); restoreScannerBlockHome(); scanContext = 'lookup'; }catch(e){ /* ignorar */ }
  }
  if(id === 'modalBarcodeScan'){
    try{ stopBarcodeScanner(); }catch(e){ /* ignorar */ }
  }
}
// Cierra SOLO la ventana que está arriba de todas. Devuelve true si había.
function closeTopModal(){
  const abiertos = Array.from(document.querySelectorAll('.modal.open'));
  if(!abiertos.length) return false;
  const top = abiertos[abiertos.length - 1];
  stopScannerForModal(top.id);
  closeModalById(top.id);
  return true;
}
// "Atrás" estando en la vista Escáner (sin ventanas abiertas): vuelve a Productos.
function scanBackToProducts(){
  if(currentView === 'escaner' && sfScanHist){
    sfScanHist = false;           // la entrada ya la consumió el navegador
    showView('productos');
  }
}
window.addEventListener('popstate', ()=>{
  if(sfHistSkip > 0){ sfHistSkip--; return; } // pop que solo consume un cierre por UI
  if(sfModalHistDepth > 0) sfModalHistDepth--;        // el navegador acaba de comer UNA entrada nuestra
  if(!document.querySelector('.modal.open')){         // nada abierto: ¿estamos en el escáner?
    scanBackToProducts();
    return;
  }
  // Quedan ventanas: re-usa la entrada actual (replace) para que el próximo
  // "atrás" cierre la siguiente sin dejar entradas muertas en la historia.
  sfClosingFromPop = true;
  closeTopModal();
  sfClosingFromPop = false;
  if(document.querySelector('.modal.open')){
    try{ history.replaceState({ sfModal: 1 }, ''); }catch(e){ /* ignorar */ }
  }
});

// Oculta (sin cerrar) la ventana que queda debajo cuando se abre otra encima.
// Al cerrar la de arriba, la de abajo reaparece sola (ver refrescarModalesDebajo).
function ocultarModalDebajo(id){
  const m = document.getElementById(id);
  if(m && m.classList.contains('open')) m.classList.add('modal-behind');
}
function refrescarModalesDebajo(){
  const abiertos = Array.from(document.querySelectorAll('.modal.open'));
  abiertos.forEach((m, i)=>{ if(i === abiertos.length - 1) m.classList.remove('modal-behind'); });
  document.querySelectorAll('.modal:not(.open).modal-behind').forEach(m => m.classList.remove('modal-behind'));
}
// Cierra todo MENOS las ventanas "de consulta" que siguen siendo válidas
// (Historial de ingresos y Características del producto): así, al confirmar
// algo desde ellas, solo se retrocede un paso y no se sale de todo.
function closeAllModalsKeepViewers(){
  const keep = new Set();
  const hist = document.getElementById('modalCompraHistorial');
  if(hist && hist.classList.contains('open')) keep.add('modalCompraHistorial');
  const det = document.getElementById('modalProductoDetalle');
  if(det && det.classList.contains('open') && typeof detTargetId !== 'undefined' && getProductoById(detTargetId)) keep.add('modalProductoDetalle');
  Array.from(document.querySelectorAll('.modal.open')).forEach(m=>{
    if(keep.has(m.id)) return;
    stopScannerForModal(m.id);
    closeModalById(m.id);
  });
  refrescarModalesDebajo();
}

function openModal(id){
  const el = document.getElementById(id);
  const yaAbierto = !!el && el.classList.contains('open');
  document.getElementById('modalBackdrop').classList.add('open');
  el.classList.add('open');
  if(!yaAbierto) pushModalHistory();
}
// Cierra únicamente el modal indicado, sin tocar otros modales que puedan
// estar abiertos debajo (por ejemplo el escáner de código de barras, que se
// abre "encima" del recuadro de registrar inventario).
function closeModalById(id){
  const modal = document.getElementById(id);
  if(!modal) return;
  const estabaAbierto = modal.classList.contains('open');
  modal.classList.remove('open');
  if(!document.querySelector('.modal.open')){
    document.getElementById('modalBackdrop').classList.remove('open');
  }
  if(id === 'modalModoDetalle') currentModoDetalleOpen = null;
  if(id === 'modalProductoDetalle'){
    // Libera las fotos (base64) del detalle para no saturar la memoria del celular.
    const di = document.getElementById('detImg');
    if(di && di.tagName === 'DIV') di.innerHTML = '';
  }
  if(estabaAbierto && !sfClosingFromPop) consumeModalHistory(1);
  refrescarModalesDebajo();
}
function closeAllModals(){
  currentModoDetalleOpen = null;
  const inventarioScanWasOpen = document.getElementById('modalInventarioScan').classList.contains('open');
  const barcodeScanWasOpen = document.getElementById('modalBarcodeScan').classList.contains('open');
  const ventaScanWasOpen = document.getElementById('modalVentaScan').classList.contains('open');
  const compraScanWasOpen = document.getElementById('modalCompraScan').classList.contains('open');
  document.querySelectorAll('.modal.open').forEach(m => m.classList.remove('open'));
  document.querySelectorAll('.modal-behind').forEach(m => m.classList.remove('modal-behind'));
  document.getElementById('modalBackdrop').classList.remove('open');
  if(inventarioScanWasOpen || ventaScanWasOpen || compraScanWasOpen){
    stopActiveScanner();
    restoreScannerBlockHome();
    scanContext = 'lookup';
  }
  if(barcodeScanWasOpen){
    stopBarcodeScanner();
  }
  consumeModalHistory(sfModalHistDepth);
}

let confirmCallback = null;
function confirmDialog(title, message, onAccept){
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmMessage').textContent = message;
  confirmCallback = onAccept;
  openModal('modalConfirm');
}

// Confirmación FORMAL de ingresos (estilo comprobante, como la factura Truper/INGCO).
//   o = { titulo, subtitulo, meta:[[etiqueta, valor],...], items:[{codigo, nombre, cantidad, precio, total, nuevo}],
//         lineas:[[etiqueta, valor],...], total, obs }
let ciCallback = null;
function ciFmtFecha(v){
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? (m[3] + '/' + m[2] + '/' + m[1]) : (v || '—');
}
function confirmIngresoFormal(o, onAccept){
  const $ = id => document.getElementById(id);
  $('ciTitulo').textContent = o.titulo || 'COMPROBANTE DE INGRESO';
  $('ciSubtitulo').textContent = o.subtitulo || 'Vista previa · aún no guardado';
  $('ciModo').textContent = currentModo === 'electrico' ? 'Herramientas eléctricas' : 'Herramientas manuales';
  $('ciMeta').innerHTML = (o.meta || []).map(([k, v]) =>
    '<div><small>' + escapeHtml(k) + '</small><span>' + escapeHtml(v || '—') + '</span></div>').join('');
  $('ciItems').innerHTML = (o.items || []).map((it, i) =>
    '<tr><td>' + (i + 1) + '</td>' +
    '<td class="ci-cod">' + escapeHtml(it.codigo) + '</td>' +
    '<td>' + escapeHtml(it.nombre) + (it.nuevo ? '<span class="ci-tag">NUEVO</span>' : '') + '</td>' +
    '<td class="ci-r">' + escapeHtml(it.cantidad) + '</td>' +
    '<td class="ci-r">' + fmtMoney(it.precio) + '</td>' +
    '<td class="ci-r"><strong>' + fmtMoney(it.total) + '</strong></td></tr>').join('');
  $('ciTotales').innerHTML =
    (o.lineas || []).map(([k, v]) => '<div class="ci-linea"><span>' + escapeHtml(k) + '</span><b>' + escapeHtml(v) + '</b></div>').join('') +
    '<div class="ci-total-final"><span>TOTAL</span><span>' + fmtMoney(o.total) + '</span></div>';
  const obs = $('ciObs');
  obs.style.display = o.obs ? '' : 'none';
  obs.textContent = o.obs ? ('Observaciones: ' + o.obs) : '';
  ciCallback = onAccept;
  openModal('modalConfirmIngreso');
}

// Diálogo "¿Mantener inventario?" al borrar o vaciar ventas/compras:
//   onKeep    → Sí (el inventario NO se modifica).
//   onRestore → No (el inventario sí se modifica).
let ventaBorrarCallbacks = null;
function ventaBorrarDialog(title, message, onKeep, onRestore, soloRestore){
  if(title) document.getElementById('ventaBorrarTitle').textContent = title;
  document.getElementById('ventaBorrarMessage').textContent = message;
  ventaBorrarCallbacks = { onKeep, onRestore };
  const keepBtn = document.getElementById('ventaBorrarKeepBtn');
  if(keepBtn){
    // En modo "solo restaurar" (eliminar una venta) se oculta la opción de
    // mantener inventario: se confirma y el stock se devuelve automáticamente.
    keepBtn.style.display = soloRestore ? 'none' : '';
  }
  const restoreBtn = document.getElementById('ventaBorrarRestoreBtn');
  if(restoreBtn){
    restoreBtn.textContent = soloRestore ? 'Eliminar' : 'No, modificar inventario';
  }
  openModal('modalVentaBorrar');
}

function toast(message, type){
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' ' + type : '');
  el.textContent = message;
  container.appendChild(el);
  setTimeout(()=>{ el.remove(); }, 3200);
}

/* -------------------------------------------------------------------------
   12. ESCÁNER DE TEXTO / OCR (Tesseract.js)
   Lee códigos numéricos (12345) y alfanuméricos (HNV3445, TR1223, TR23-23)
   impresos en etiquetas, en tiempo real, sin tomar fotos.
   ------------------------------------------------------------------------- */

// Palabras que suelen aparecer junto al código en las etiquetas y deben ignorarse
const OCR_IGNORE_WORDS = [
  'NUEVO','NEW','OFERTA','DESCUENTO','EXCELENTE','EXC','IMPORTADO','IMPORT',
  'PROMO','PROMOCION','CALIDAD','GARANTIA','ORIGINAL','SALE','STOCK','PRECIO',
  'FERRETERIA','BOLIVIA','MARCA','MODELO','PROD','PRODUCTO'
];

// Dos modos de escaneo: numérico puro (más preciso para códigos como 17736)
// y alfanumérico (2-4 letras + 2-5 números, guion opcional, ej: HNV3445)
// Incluimos el espacio en el whitelist para que Tesseract separe correctamente
// el código de otros números/textos cercanos en la etiqueta (precio, marca, etc.)
const OCR_MODES = {
  numerico: {
    pattern: /^[0-9]{3,8}$/,
    whitelist: '0123456789 '
  },
  alfanumerico: {
    pattern: /^[A-Z]{2,4}[0-9]{2,5}(-[0-9]{2,4})?$/,
    whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789- '
  }
};

let scanCodeMode = 'numerico';

// El recuadro punteado en pantalla (CSS .ocr-guide) está definido como
// porcentajes del contenedor visible, pero el <video> se muestra con
// object-fit:cover (recorta y escala la imagen nativa de la cámara para
// llenar el contenedor). Si calculamos el recorte a analizar usando
// porcentajes directos sobre videoWidth/videoHeight, NO coincide con lo que
// el recuadro punteado muestra en pantalla — por eso "escaneaba todo lo que
// la cámara ve". Esta función calcula primero qué parte del video nativo es
// la que realmente se ve en el contenedor, y recién ahí aplica el porcentaje
// del recuadro sobre esa parte visible.
// IMPORTANTE: estos porcentajes deben coincidir con los de .ocr-guide en styles.css
const GUIDE_BOX = { left: 0.15, right: 0.15, top: 0.35, bottom: 0.35 };

function getGuideBoxCropRect(videoEl, box){
  box = box || GUIDE_BOX;
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  const containerW = videoEl.clientWidth || vw;
  const containerH = videoEl.clientHeight || vh;

  // object-fit:cover -> la imagen se escala para cubrir el contenedor,
  // recortando el excedente en un solo eje
  const coverScale = Math.max(containerW / vw, containerH / vh);
  const visibleW = containerW / coverScale;
  const visibleH = containerH / coverScale;
  const offsetX = (vw - visibleW) / 2;
  const offsetY = (vh - visibleH) / 2;

  const boxW = visibleW * (1 - box.left - box.right);
  const boxH = visibleH * (1 - box.top - box.bottom);
  const boxX = offsetX + visibleW * box.left;
  const boxY = offsetY + visibleH * box.top;

  return { x: boxX, y: boxY, w: boxW, h: boxH };
}

const OCR_INTERVAL_MS = 250;

let ocrWorker = null;
let ocrWarmPromise = null; // promesa del precálculo del lector OCR (en segundo plano)
let ocrStream = null;
let ocrTimer = null;
let ocrBusy = false;
let ocrActive = false;
let ocrPaused = false; // true mientras se muestra/analiza una foto congelada

function cleanOcrToken(raw){
  return raw.toUpperCase().replace(/[^A-Z0-9-]/g,'').trim();
}

function extractCandidateCodes(text){
  if(!text) return [];
  const pattern = OCR_MODES[scanCodeMode].pattern;
  const tokens = text.split(/[\s\n\r,;:|]+/).map(cleanOcrToken).filter(Boolean);
  const seen = new Set();
  const candidates = [];
  tokens.forEach(tok=>{
    if(seen.has(tok)) return;
    seen.add(tok);
    if(OCR_IGNORE_WORDS.includes(tok)) return;
    if(pattern.test(tok)) candidates.push(tok);
  });
  return candidates;
}

function pickBestCandidate(candidates){
  if(candidates.length === 0) return null;
  const existing = candidates.find(c => getProductoByCodigo(c));
  if(existing) return existing;
  return candidates[0];
}

// Normaliza confusiones típicas de OCR entre letras y números parecidos
// (O/0, I/1, S/5, B/8, Z/2, G/6) para poder comparar "a ojo" contra los
// códigos ya guardados, incluso si el OCR leyó mal alguno de esos caracteres.
function normalizeForFuzzyMatch(str){
  return String(str||'').toUpperCase().replace(/[^A-Z0-9]/g,'')
    .replace(/O/g,'0').replace(/I/g,'1').replace(/S/g,'5')
    .replace(/B/g,'8').replace(/Z/g,'2').replace(/G/g,'6');
}

function findProductoFuzzy(token){
  if(!token || token.length < 3) return null;
  const norm = normalizeForFuzzyMatch(token);
  return db.productos.find(p => normalizeForFuzzyMatch(p.codigo) === norm) || null;
}

// Resuelve el mejor código a partir del texto leído por el OCR:
// 1) un candidato con forma válida que ya existe en la base
// 2) una corrección por confusión de caracteres (solo modo alfanumérico)
// 3) el primer candidato con forma válida (para poder crear el producto)
function resolveScannedText(text){
  const candidates = extractCandidateCodes(text);
  const exactExisting = candidates.find(c => getProductoByCodigo(c));
  if(exactExisting) return exactExisting;

  if(scanCodeMode === 'alfanumerico'){
    const tokens = String(text||'').split(/[\s\n\r,;:|]+/).map(cleanOcrToken).filter(Boolean);
    for(const tok of tokens){
      if(OCR_IGNORE_WORDS.includes(tok)) continue;
      const fuzzyMatch = findProductoFuzzy(tok);
      if(fuzzyMatch) return fuzzyMatch.codigo;
    }
  }

  return candidates[0] || null;
}

function setOcrStatus(msg){
  const el = document.getElementById('ocrStatus');
  if(el) el.textContent = msg;
}

let ocrStarting = false;
let ocrGen = 0;              // sube cada vez que se cierra el escáner: invalida arranques a medias
let ocrWorkerPromise = null; // creación del motor en curso (evita crear dos a la vez)
let ocrIdleTimer = null;     // libera memoria si el escáner lleva rato cerrado

// Intentos para crear el motor de lectura: primero los CDN por defecto y, si
// alguno falla (red lenta, CDN bloqueado, idioma sin descargar), se prueba con
// otras direcciones de respaldo.
const OCR_WORKER_ATTEMPTS = [
  {},
  { langPath: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0_best_int' },
  {
    workerPath: 'https://unpkg.com/tesseract.js@5/dist/worker.min.js',
    corePath: 'https://unpkg.com/tesseract.js-core@5',
    langPath: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0_best_int'
  }
];

async function createOcrWorkerRobust(){
  let lastErr = null;
  for(const extra of OCR_WORKER_ATTEMPTS){
    let w = null;
    try{
      w = await Tesseract.createWorker('eng', 1, Object.assign({
        errorHandler: err => console.warn('Tesseract:', err)
      }, extra));
      if(w) return w;
    }catch(err){
      lastErr = err;
      console.warn('No se pudo crear el motor OCR, probando otra ruta...', err);
      try{ if(w) await w.terminate(); }catch(e){ /* ignorar */ }
    }
  }
  throw lastErr || new Error('No se pudo crear el motor OCR');
}

// Devuelve el motor OCR (lo reutiliza si ya existe; si se está creando, espera
// a esa misma creación en vez de lanzar otra).
function getOcrWorker(){
  if(ocrWorker) return Promise.resolve(ocrWorker);
  if(!ocrWorkerPromise){
    ocrWorkerPromise = (async()=>{
      if(typeof Tesseract === 'undefined'){
        if(!window.__LAZY_LIBS__ || !window.__LAZY_LIBS__.tesseract) throw new Error('Tesseract no disponible');
        await window.__LAZY_LIBS__.tesseract();
      }
      const w = await createOcrWorkerRobust();
      ocrWorker = w;
      return w;
    })();
    const p = ocrWorkerPromise;
    p.then(()=>{ if(ocrWorkerPromise === p) ocrWorkerPromise = null; },
           ()=>{ if(ocrWorkerPromise === p) ocrWorkerPromise = null; });
  }
  return ocrWorkerPromise;
}

async function ocrApplyParams(w){
  await w.setParameters({
    tessedit_char_whitelist: OCR_MODES[scanCodeMode].whitelist,
    tessedit_pageseg_mode: '6',
    preserve_interword_spaces: '1'
  });
}

// Descarta el motor actual (queda en null ANTES de terminarlo, así ninguna otra
// parte del código puede volver a usarlo ya cerrado).
function dropOcrWorker(){
  const w = ocrWorker;
  ocrWorker = null;
  if(w){ try{ Promise.resolve(w.terminate()).catch(()=>{}); }catch(e){ /* ignorar */ } }
}

// Lee un canvas con el motor OCR. Nunca toca un motor ya cerrado.
async function ocrRecognize(canvas){
  const w = ocrWorker;
  if(!w) throw new Error('ocr-worker-null');
  try{
    const r = await w.recognize(canvas);
    return (r && r.data && r.data.text) || '';
  }catch(err){
    const msg = String((err && err.message) || err);
    // Motor roto/cerrado: se descarta para que se cree uno nuevo
    if(w === ocrWorker && /postMessage|terminat|null/i.test(msg)) dropOcrWorker();
    throw err;
  }
}

// Precalienta el motor en segundo plano (opcional).
function warmupOcrWorker(){
  if(ocrWorker || ocrWorkerPromise) return;
  getOcrWorker().catch(err=> console.warn('Precálculo del OCR falló (se reintenta al abrir el escáner)', err));
}

async function startOcrScanner(){
  if(ocrActive || ocrStarting) return;
  ensureAudioCtx(); // desbloquea el audio dentro del gesto que abrió la cámara
  ocrStarting = true;
  const myGen = ++ocrGen;
  const cancelled = ()=> myGen !== ocrGen;
  if(ocrIdleTimer){ clearTimeout(ocrIdleTimer); ocrIdleTimer = null; }
  setOcrStatus('Cargando lector de texto (una sola vez)...');

  // Cámara y motor se preparan EN PARALELO: así no se espera dos veces.
  const videoEl = document.getElementById('ocrVideo');
  const workerPromise = getOcrWorker();
  workerPromise.catch(()=>{}); // el error se maneja más abajo

  try{
    setOcrStatus('Iniciando cámara...');
    const stream = await getCameraStream();
    if(cancelled()){ stream.getTracks().forEach(t=>t.stop()); return; }
    ocrStream = stream;
    videoEl.srcObject = ocrStream;
    videoEl.muted = true;
    videoEl.setAttribute('playsinline', '');
    await videoEl.play();
    tryContinuousFocus(ocrStream);
  }catch(err){
    console.warn(err);
    if(cancelled()) return;
    setOcrStatus(cameraErrorMessage(err));
    ocrStarting = false;
    return;
  }
  if(cancelled()) return;

  try{
    setOcrStatus('Preparando el lector de texto...');
    const w = await workerPromise;
    if(cancelled()) return;
    await ocrApplyParams(w);
  }catch(err){
    console.warn(err);
    if(cancelled()) return;
    // Si el motor quedó roto, se descarta para que el próximo intento parta limpio
    dropOcrWorker();
    setOcrStatus('No se pudo iniciar el motor de lectura de texto. Verifica tu conexión a internet y vuelve a abrir el escáner (la primera vez descarga ~10 MB).');
    ocrStarting = false;
    return;
  }

  if(cancelled()) return;
  ocrActive = true;
  ocrStarting = false;
  setOcrStatus('🔎 Buscando código...');
  scheduleNextOcrCapture();
}

// ---- Cámara compartida por los 3 escáneres --------------------------------
async function getCameraStream(){
  if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
    throw Object.assign(new Error('Cámara no disponible'), { name: 'NotSupportedError' });
  }
  try{
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
  }catch(err){
    if(err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) throw err;
    // Segundo intento con restricciones mínimas (algunas cámaras no aceptan las anteriores)
    return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
  }
}

function tryContinuousFocus(stream){
  try{
    const track = stream.getVideoTracks()[0];
    const caps = track && track.getCapabilities ? track.getCapabilities() : null;
    if(caps && caps.focusMode && caps.focusMode.indexOf('continuous') >= 0){
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(()=>{});
    }
  }catch(e){ /* el enfoque automático es opcional */ }
}

function cameraErrorMessage(err){
  const n = err && err.name;
  if(n === 'NotAllowedError' || n === 'SecurityError') return 'No hay permiso para usar la cámara. Actívalo en el navegador y vuelve a intentar.';
  if(n === 'NotFoundError' || n === 'OverconstrainedError') return 'No se encontró ninguna cámara en este equipo.';
  if(n === 'NotReadableError') return 'La cámara está siendo usada por otra aplicación. Ciérrala e intenta de nuevo.';
  if(n === 'NotSupportedError') return 'Este navegador no permite usar la cámara aquí. Abre la app con el acceso directo o desde https.';
  return 'No se pudo acceder a la cámara. Verifica los permisos del navegador o usa la búsqueda manual.';
}

function scheduleNextOcrCapture(){
  if(!ocrActive || ocrPaused) return;
  ocrTimer = setTimeout(runOcrCapture, OCR_INTERVAL_MS);
}

// Convierte el recorte a blanco y negro (umbral) para que Tesseract lea
// mucho mejor las etiquetas fotografiadas con la cámara del celular.
// Escala de grises + realce de contraste (sin forzar blanco/negro puro).
// Un umbral fijo puede "borrar" el texto por completo con luz de tienda
// desigual; Tesseract ya aplica su propia binarización adaptativa internamente,
// así que aquí solo le damos una imagen de mayor contraste para ayudarlo.
function preprocessCanvas(canvas){
  const ctx = canvas.getContext('2d');
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = imgData.data;
  const n = canvas.width * canvas.height;

  const gray = new Uint8ClampedArray(n);
  let min = 255, max = 0;
  for(let i = 0, j = 0; i < d.length; i += 4, j++){
    const g = 0.299*d[i] + 0.587*d[i+1] + 0.114*d[i+2];
    gray[j] = g;
    if(g < min) min = g;
    if(g > max) max = g;
  }

  const range = Math.max(max - min, 1); // evita división por cero en imágenes planas
  for(let i = 0, j = 0; i < d.length; i += 4, j++){
    const stretched = ((gray[j] - min) / range) * 255;
    d[i] = d[i+1] = d[i+2] = stretched;
  }
  ctx.putImageData(imgData, 0, 0);
}

async function runOcrCapture(){
  if(!ocrActive || ocrBusy || ocrPaused) return;
  const videoEl = document.getElementById('ocrVideo');
  const canvasEl = document.getElementById('ocrCanvas');
  if(!videoEl || !videoEl.videoWidth){ scheduleNextOcrCapture(); return; }

  ocrBusy = true;
  try{
    // Recorta exactamente lo que se ve dentro del recuadro punteado (~5cm de distancia)
    const crop = getGuideBoxCropRect(videoEl);

    // Escala el recorte para el OCR: los códigos son pequeños en la imagen
    // original y una imagen más grande mejora la precisión, pero una imagen
    // gigante también hace que Tesseract tarde más por fotograma. 1.7x es un
    // punto medio bueno: rápido de analizar y legible en la mayoría de etiquetas.
    const scale = 1.7;
    canvasEl.width = crop.w * scale;
    canvasEl.height = crop.h * scale;
    const ctx = canvasEl.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(videoEl, crop.x, crop.y, crop.w, crop.h, 0, 0, canvasEl.width, canvasEl.height);
    preprocessCanvas(canvasEl);

    setOcrStatus('🔎 Analizando etiqueta...');
    const text = await ocrRecognize(canvasEl);
    if(ocrPaused) return; // se tomó una foto manual mientras se analizaba este fotograma: descartar
    const best = resolveScannedText(text);

    if(best){
      const now = Date.now();
      if(!(window.__lastOcrCode === best && now - (window.__lastOcrTime||0) < 3000)){
        window.__lastOcrCode = best;
        window.__lastOcrTime = now;
        playOcrBeep();
        handleScannedCode(best, true);
      }
      if(ocrActive) setOcrStatus('✅ Código detectado: ' + best);
    }else if(ocrActive){
      // Muestra lo último que "vio" el OCR (aunque no coincida) para poder
      // ajustar el encuadre o diagnosticar si el motor no está leyendo nada.
      const raw = String(text||'').replace(/\s+/g,' ').trim();
      if(raw){
        setOcrStatus('🔎 Leyendo: "' + raw.slice(0,28) + '" — buscando código...');
      }else{
        setOcrStatus('🔎 Buscando código... (acerca más la etiqueta o mejora la luz)');
      }
    }
  }catch(err){
    console.warn('Error de OCR', err);
    // Si el motor se cayó, se vuelve a crear en silencio y el escaneo continúa
    if(ocrActive && !ocrWorker){
      try{
        setOcrStatus('Reiniciando lector de texto...');
        const w = await getOcrWorker();
        await ocrApplyParams(w);
        if(ocrActive) setOcrStatus('🔎 Buscando código...');
      }catch(e2){
        if(ocrActive) setOcrStatus('El lector de texto se detuvo. Cierra y vuelve a abrir el escáner.');
      }
    }
  }finally{
    ocrBusy = false;
    scheduleNextOcrCapture();
  }
}

// Captura un único fotograma (más grande y con más margen que el recorte
// continuo) y lo analiza con calma. Al tocar el botón, el usuario deja de
// mover el celular justo en ese instante, así que sale mucho más nítido
// que un fotograma tomado en movimiento durante el escaneo continuo.
async function captureShot(){
  if(!ocrActive || !ocrWorker) return;
  const videoEl = document.getElementById('ocrVideo');
  const canvasEl = document.getElementById('ocrCanvas');
  const frozenImg = document.getElementById('ocrFrozenImg');
  if(!videoEl || !videoEl.videoWidth) return;

  // Pausa el escaneo continuo y congela la imagen DE INMEDIATO, sin esperar
  // a que termine un análisis en curso (si lo había) — así el botón responde
  // al instante en vez de parecer que "no hace nada".
  ocrPaused = true;
  if(ocrTimer){ clearTimeout(ocrTimer); ocrTimer = null; }

  // Usa el mismo recuadro punteado que se ve en pantalla: lo que captura
  // debe ser exactamente lo que el usuario ve encuadrado, ni más ni menos.
  const crop = getGuideBoxCropRect(videoEl);
  const scale = 2.2;
  canvasEl.width = crop.w * scale;
  canvasEl.height = crop.h * scale;
  const ctx = canvasEl.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(videoEl, crop.x, crop.y, crop.w, crop.h, 0, 0, canvasEl.width, canvasEl.height);

  // Muestra la foto congelada (antes del preprocesamiento) para dar la sensación de "captura"
  frozenImg.src = canvasEl.toDataURL('image/jpeg', 0.85);
  frozenImg.classList.add('visible');
  document.getElementById('btnCaptureShot').style.display = 'none';
  document.getElementById('btnResumeLive').style.display = '';
  setOcrStatus('📸 Foto capturada. Analizando...');

  ocrBusy = true;
  try{
    preprocessCanvas(canvasEl);
    // recognize() se encola automáticamente si el motor todavía estaba
    // procesando un fotograma del escaneo continuo; no hace falta esperar aquí.
    const text = await ocrRecognize(canvasEl);
    const best = resolveScannedText(text);

    if(best){
      playOcrBeep();
      handleScannedCode(best, true);
      setOcrStatus('✅ Código detectado: ' + best);
    }else{
      const raw = String(text || '').replace(/\s+/g,' ').trim();
      setOcrStatus(raw
        ? '⚠️ No coincide ningún código. Se leyó: "' + raw.slice(0,28) + '"'
        : '⚠️ No se detectó texto legible. Intenta de nuevo o cambia de modo (numérico/alfanumérico).');
    }
  }catch(err){
    console.warn('Error al capturar foto', err);
    setOcrStatus('No se pudo analizar la foto. Intenta de nuevo.');
  }finally{
    ocrBusy = false;
  }
}

function resumeLiveScan(){
  ocrPaused = false;
  const frozenImg = document.getElementById('ocrFrozenImg');
  frozenImg.classList.remove('visible');
  frozenImg.removeAttribute('src');
  document.getElementById('btnCaptureShot').style.display = '';
  document.getElementById('btnResumeLive').style.display = 'none';
  if(ocrActive){
    setOcrStatus('🔎 Buscando código...');
    scheduleNextOcrCapture();
  }
}

function stopOcrScanner(){
  ocrGen++; // cancela cualquier arranque que siga a medias
  ocrActive = false;
  ocrStarting = false;
  ocrPaused = false;
  if(ocrTimer){ clearTimeout(ocrTimer); ocrTimer = null; }
  if(ocrStream){
    ocrStream.getTracks().forEach(t => t.stop());
    ocrStream = null;
  }
  const videoEl = document.getElementById('ocrVideo');
  if(videoEl) videoEl.srcObject = null;
  // El motor NO se cierra al instante: se reutiliza si el escáner se vuelve a
  // abrir pronto (evita el error "postMessage of null" y la espera de recarga).
  // Si pasan 2 minutos sin usarse, se libera la memoria.
  if(ocrWorker && !ocrIdleTimer){
    ocrIdleTimer = setTimeout(()=>{ ocrIdleTimer = null; if(!ocrActive && !ocrStarting) dropOcrWorker(); }, 120000);
  }
  const frozenImg = document.getElementById('ocrFrozenImg');
  if(frozenImg){ frozenImg.classList.remove('visible'); frozenImg.removeAttribute('src'); }
  const btnCapture = document.getElementById('btnCaptureShot');
  const btnResume = document.getElementById('btnResumeLive');
  if(btnCapture) btnCapture.style.display = '';
  if(btnResume) btnResume.style.display = 'none';
  setOcrStatus('Iniciando cámara...');
}

// Escaneo en vivo de código de barras (ZXing) reutilizando el mismo
// contenedor de cámara ("ocr-reader") que los modos numérico/alfanumérico
// (Tesseract). Es el tercer modo del escáner principal, y como el bloque
// del escáner se comparte entre la pestaña "Escanear" y el registro de
// cantidad de inventario, funciona igual en los dos lugares.
let zxingLiveEngine = null;
let zxingLiveActive = false;
let zxingGen = 0;

const BARCODE_FORMATS_NATIVE = ['ean_13','ean_8','upc_a','upc_e','code_128','code_39','code_93','itf','codabar','qr_code'];

// Motor de lectura de códigos de barras usado por los dos lectores de la app.
// Usa el detector NATIVO del navegador cuando existe (mucho más rápido y
// preciso en celulares Android) y, si no, ZXing con modo "esforzado" y cámara
// en alta resolución. Devuelve { stop }.
async function startBarcodeEngine(videoEl, onCode){
  let stopped = false, stream = null, timer = null, zReader = null;
  const stop = ()=>{
    stopped = true;
    if(timer){ clearTimeout(timer); timer = null; }
    if(zReader){ try{ zReader.reset(); }catch(e){} zReader = null; }
    if(stream){ stream.getTracks().forEach(t=>t.stop()); stream = null; }
    try{ videoEl.srcObject = null; }catch(e){}
  };
  try{
    stream = await getCameraStream();
    if(stopped){ stop(); return { stop }; }
    videoEl.srcObject = stream;
    videoEl.muted = true;
    videoEl.setAttribute('playsinline', '');
    await videoEl.play();
    tryContinuousFocus(stream);

    let detector = null;
    if(window.BarcodeDetector){
      try{
        let f = BARCODE_FORMATS_NATIVE;
        if(window.BarcodeDetector.getSupportedFormats){
          const sup = await window.BarcodeDetector.getSupportedFormats();
          f = f.filter(x => sup.indexOf(x) >= 0);
        }
        if(f.length) detector = new window.BarcodeDetector({ formats: f });
      }catch(e){ detector = null; }
    }

    if(detector){
      const tick = async()=>{
        if(stopped) return;
        try{
          if(videoEl.readyState >= 2){
            const codes = await detector.detect(videoEl);
            if(!stopped && codes && codes.length && codes[0].rawValue) onCode(codes[0].rawValue);
          }
        }catch(e){ /* frame sin código: normal */ }
        if(!stopped) timer = setTimeout(tick, 150);
      };
      tick();
    }else{
      await window.__LAZY_LIBS__.zxing();
      if(typeof ZXing === 'undefined') throw new Error('No se pudo cargar ZXing');
      if(stopped){ stop(); return { stop }; }
      const hints = new Map();
      hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
      const BF = ZXing.BarcodeFormat;
      hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS,
        [BF.EAN_13, BF.EAN_8, BF.UPC_A, BF.UPC_E, BF.CODE_128, BF.CODE_39, BF.CODE_93, BF.ITF, BF.CODABAR, BF.QR_CODE]);
      zReader = new ZXing.BrowserMultiFormatReader(hints, 200);
      Promise.resolve(zReader.decodeFromStream(stream, videoEl, (result)=>{
        if(stopped || !result) return;
        onCode(result.getText());
      })).catch(err=> console.warn('ZXing:', err));
    }
  }catch(err){
    stop();
    throw err;
  }
  return { stop };
}

function barcodeErrorMessage(err){
  const n = err && err.name;
  if(n) return cameraErrorMessage(err);
  return 'No se pudo cargar el lector de códigos de barras (revisa tu conexión a internet).';
}

async function startZxingLiveScanner(){
  if(zxingLiveActive) return;
  ensureAudioCtx(); // desbloquea el audio dentro del gesto que abrió la cámara
  zxingLiveActive = true;
  const myGen = ++zxingGen;
  setOcrStatus('Iniciando cámara...');
  try{
    const videoEl = document.getElementById('ocrVideo');
    const eng = await startBarcodeEngine(videoEl, (code)=>{
      if(!zxingLiveActive || myGen !== zxingGen) return;
      const now = Date.now();
      if(!(window.__lastOcrCode === code && now - (window.__lastOcrTime||0) < 3000)){
        window.__lastOcrCode = code;
        window.__lastOcrTime = now;
        playBarcodeBeep();
        handleScannedCode(code, true);
      }
      setOcrStatus('✅ Código de barras detectado: ' + code);
    });
    if(myGen !== zxingGen){ eng.stop(); return; } // se cerró mientras arrancaba
    zxingLiveEngine = eng;
    setOcrStatus('🔎 Buscando código de barras...');
  }catch(err){
    console.warn('Error al iniciar el escáner de código de barras', err);
    if(myGen === zxingGen){
      setOcrStatus(barcodeErrorMessage(err));
      zxingLiveActive = false;
    }
  }
}

function stopZxingLiveScanner(){
  zxingGen++;
  zxingLiveActive = false;
  if(zxingLiveEngine){
    try{ zxingLiveEngine.stop(); }catch(e){ /* ignorar */ }
    zxingLiveEngine = null;
  }
}

// Envoltorios: arrancan/paran el mecanismo de cámara correcto según el modo
// de escaneo activo (Tesseract para numérico/alfanumérico, ZXing para
// código de barras), sin que el resto del código tenga que saber cuál es.
function startActiveScanner(){
  if(scanCodeMode === 'codigobarras') startZxingLiveScanner();
  else startOcrScanner();
}
function stopActiveScanner(){
  stopOcrScanner();
  stopZxingLiveScanner();
}

async function setScanCodeMode(mode){
  if(mode === scanCodeMode) return;
  if(mode !== 'codigobarras' && !OCR_MODES[mode]) return;

  // Cambiar desde/hacia código de barras usa un mecanismo de cámara distinto
  // (ZXing en vez de Tesseract), así que ahí sí hace falta reiniciar la
  // cámara. Entre numérico y alfanumérico se mantiene la cámara encendida y
  // solo se actualiza la lista de caracteres permitidos.
  const switchingEngine = (mode === 'codigobarras') || (scanCodeMode === 'codigobarras');
  const wasActive = ocrActive || zxingLiveActive;

  if(switchingEngine && wasActive) stopActiveScanner();

  scanCodeMode = mode;
  document.querySelectorAll('[data-scan-code-mode]').forEach(btn=>{
    btn.classList.toggle('active', btn.dataset.scanCodeMode === mode);
  });
  const captureRow = document.querySelector('.scan-capture-row');
  if(captureRow) captureRow.style.display = (mode === 'codigobarras') ? 'none' : '';

  if(switchingEngine){
    if(wasActive) startActiveScanner();
  }else if(ocrWorker){
    // Si el lector Tesseract ya está activo, actualiza el whitelist de
    // caracteres sin reiniciar la cámara
    try{
      const w = ocrWorker;
      if(w) await w.setParameters({ tessedit_char_whitelist: OCR_MODES[mode].whitelist });
    }catch(err){ console.warn(err); }
  }
}

/* -------------------------------------------------------------------------
   12b. ESCÁNER DE CÓDIGO DE BARRAS (ZXing) — solo para el botón 📷 del
   campo "Código de barras" en el registro de inventario. No toca ni
   comparte nada con el escáner OCR de texto (Tesseract).
   ------------------------------------------------------------------------- */

let bcEngine = null;
let bcActive = false;
let bcGen = 0;

function setBcStatus(msg){
  const el = document.getElementById('bcStatus');
  if(el) el.textContent = msg;
}

async function startBarcodeScanner(){
  ensureAudioCtx(); // desbloquea el audio dentro del gesto que abrió la cámara
  if(bcActive) return;
  bcActive = true;
  const myGen = ++bcGen;
  setBcStatus('Iniciando cámara...');
  try{
    const videoEl = document.getElementById('bcVideo');
    const eng = await startBarcodeEngine(videoEl, (code)=>{
      if(!bcActive || myGen !== bcGen) return;
      playBarcodeBeep();
      stopBarcodeScanner();
      // Solo cierra el recuadro de la cámara de código de barras: el recuadro
      // de "Registrar inventario" (cantidad / código de barras) debe seguir
      // abierto detrás, con el campo ya lleno, listo para tocar "Registrar".
      closeModalById('modalBarcodeScan');
      const input = document.getElementById('invCodigoBarras');
      if(input) input.value = code;
      toast('Código de barras detectado: ' + code, 'success');
    });
    if(myGen !== bcGen){ eng.stop(); return; }
    bcEngine = eng;
    setBcStatus('🔎 Buscando código de barras...');
  }catch(err){
    console.error('Error al iniciar el escáner de código de barras', err);
    if(myGen === bcGen){
      setBcStatus(barcodeErrorMessage(err));
      bcActive = false;
    }
  }
}

function stopBarcodeScanner(){
  bcGen++;
  bcActive = false;
  if(bcEngine){
    try{ bcEngine.stop(); }catch(e){ /* ignorar */ }
    bcEngine = null;
  }
  const videoEl = document.getElementById('bcVideo');
  if(videoEl) videoEl.srcObject = null;
}

function openBarcodeScanModal(){
  openModal('modalBarcodeScan');
  startBarcodeScanner();
}

/* -------------------------------------------------------------------------
   13. EVENTOS / INICIALIZACIÓN
   ------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------
   Barra fija de Productos + 3 botones de Inicio (suich con contraseña)
   ------------------------------------------------------------------------- */
// La barra con buscador/categorías/ESCANEAR se queda pegada justo debajo de la
// barra superior; esta variable CSS guarda la altura real de esa barra.
function updateTopbarHeightVar(){
  const t = document.querySelector('.topbar');
  if(!t) return;
  document.documentElement.style.setProperty('--topbar-h', t.offsetHeight + 'px');
}

const INICIO_MODOS_KEY = 'stockferre_inicio_modos_v1';
const INICIO_MODOS_PASS = '2516';
// Por defecto ENCENDIDO (como estaba la app antes) para no dejar al dueño sin
// sus botones. Solo se apaga si alguien lo apaga a propósito.
function inicioModosActivo(){
  try{ return localStorage.getItem(INICIO_MODOS_KEY) !== '0'; }catch(e){ return true; }
}
function applyInicioModosUI(){
  const on = inicioModosActivo();
  ['btnModoManual', 'btnModoElectrico'].forEach(id=>{
    const el = document.getElementById(id);
    if(el) el.style.display = on ? '' : 'none';
  });
  ['inicioModosSwitch', 'inicioModosSwitchConfig'].forEach(id=>{
    const el = document.getElementById(id);
    if(el) el.checked = on;
  });
}
function setInicioModosActivo(on){
  try{ localStorage.setItem(INICIO_MODOS_KEY, on ? '1' : '0'); }catch(e){}
  applyInicioModosUI();
}
function setupInicioModosSwitch(){
  ['inicioModosSwitch', 'inicioModosSwitchConfig'].forEach(id=>{
    const el = document.getElementById(id);
    if(!el) return;
    el.addEventListener('change', ()=>{
      if(el.checked){
        // Para ENCENDERLO se pide contraseña: se deja apagado hasta validarla.
        el.checked = false;
        const inp = document.getElementById('inicioModosPassInput');
        if(inp) inp.value = '';
        openModal('modalInicioModosPass');
        setTimeout(()=>{ if(inp) inp.focus(); }, 150);
      }else{
        setInicioModosActivo(false);
        toast('Reincorporar datos completos: apagado', 'success');
      }
    });
  });
  const form = document.getElementById('formInicioModosPass');
  if(form) form.addEventListener('submit', (e)=>{
    e.preventDefault();
    const val = document.getElementById('inicioModosPassInput').value;
    if(val === INICIO_MODOS_PASS){
      closeAllModals();
      setInicioModosActivo(true);
      toast('Reincorporar datos completos: activado', 'success');
    }else{
      toast('Contraseña incorrecta', 'error');
    }
  });
  applyInicioModosUI();
}

function setupProductosScanButton(){
  const go = document.getElementById('btnScanFromProducts');
  if(go) go.addEventListener('click', ()=> showView('escaner'));
  const back = document.getElementById('btnScanBack');
  if(back) back.addEventListener('click', ()=> showView('productos'));
  window.addEventListener('resize', updateTopbarHeightVar);
  updateTopbarHeightVar();
}

function setupEventListeners(){
  // Navegación
  document.querySelectorAll('.nav-item[data-view]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      showView(btn.dataset.view);
    });
  });

  // Pestaña Facturas (crédito fiscal e impuestos)
  setupFacturasEventos();

  // Sonido de clic al apretar cualquier botón del menú lateral.
  document.getElementById('sidebar').addEventListener('click', (e)=>{
    if(e.target.closest('button')) playClickSound();
  });

  // Botón "Opciones": abre/cierra el panel inferior del menú (productos,
  // estado de sincronización, contraseña, volver al inicio, sesión y avisos).
  document.getElementById('btnToggleOptions').addEventListener('click', ()=>{
    document.getElementById('sidebarOptions').classList.toggle('open');
  });

  // "CAMBIO" en Ajuste de cuentas: al modificarlo, la suma del día que se ve
  // pasa a empezar desde ese monto en vez de cero. Se guarda por día.
  document.getElementById('ajusteCambio').addEventListener('change', (e)=>{
    setCambioBase(parseFloat(e.target.value) || 0, ventaFilterDateKey() || dateKeyOffset(0));
    renderAjusteCuentas(ventasFiltradas());
  });

  // "CAMBIO" por modo del invitado (Manuales naranja / Eléctricas amarillo).
  const ajusteCambioMan = document.getElementById('ajusteCambioMan');
  const ajusteCambioEl = document.getElementById('ajusteCambioEl');
  if(ajusteCambioMan) ajusteCambioMan.addEventListener('change', (e)=>{
    setCambioForModo(parseFloat(e.target.value) || 0, ventaFilterDateKey() || dateKeyOffset(0), 'manual');
    renderAjusteCuentas(ventasFiltradas());
  });
  if(ajusteCambioEl) ajusteCambioEl.addEventListener('change', (e)=>{
    setCambioForModo(parseFloat(e.target.value) || 0, ventaFilterDateKey() || dateKeyOffset(0), 'electrico');
    renderAjusteCuentas(ventasFiltradas());
  });

  // "Dinero real" en Ajuste de cuentas: al escribir, compara con el efectivo ajustado.
  // Se guarda POR DÍA para que no se pierda al cambiar de fecha.
  const realInput = document.getElementById('ajusteDineroReal');
  if(realInput){
    realInput.addEventListener('input', ()=>{
      renderAjusteCuentas(ventasFiltradas());
    });
    realInput.addEventListener('change', ()=>{
      const val = parseFloat(realInput.value);
      const fecha = ventaFilterDateKey() || dateKeyOffset(0);
      if(!isNaN(val)){
        setDineroReal(val, fecha);
      } else {
        // Si borran el campo, eliminar el guardado para ese día
        clearDineroReal(fecha);
      }
    });
  }

  // Sidebar móvil
  // El botón ☰ abre el menú y, si ya está abierto, lo cierra (PC y celular).
  document.getElementById('hamburgerBtn').addEventListener('click', ()=>{
    const sb = document.getElementById('sidebar');
    if(sb.classList.contains('open')){ closeSidebarMobile(); return; }
    sb.classList.add('open');
    document.getElementById('sidebarOverlay').classList.add('open');
  });
  document.getElementById('sidebarOverlay').addEventListener('click', closeSidebarMobile);

  // Botones de Inicio: Herramientas Manuales (naranja) / Herramientas Eléctricas (amarillo) / Invitado (verde)
  document.getElementById('btnModoManual').addEventListener('click', ()=> attemptEnterModo('manual'));
  document.getElementById('btnModoElectrico').addEventListener('click', ()=> attemptEnterModo('electrico'));
  document.getElementById('btnModoInvitado').addEventListener('click', ()=> enterModoAsGuest());

  // Botón casita (arriba, junto al nombre de la tienda): regresa a la pantalla
  // principal como dueño (admin). Si no, quedaba el rol de invitado y después
  // no se podía entrar a Manuales/Eléctricas desde Inicio.
  document.getElementById('btnHome').addEventListener('click', ()=>{
    stopActiveScanner();
    currentRole = 'admin';
    try{ localStorage.setItem(ROLE_KEY, 'admin'); }catch(e){}
    applyRoleUI();
    showView('inicio');
  });

  // Puerta de contraseña al entrar a un modo que tiene contraseña puesta
  document.getElementById('formPasswordGate').addEventListener('submit', (e)=>{
    e.preventDefault();
    const val = document.getElementById('gatePassInput').value;
    if(checkPassword(pendingGateModo, val)){
      currentRole = 'admin';
      try{ localStorage.setItem(ROLE_KEY, 'admin'); }catch(err){}
      closeAllModals();
      enterModo(pendingGateModo);
    }else{
      toast('Contraseña incorrecta', 'error');
    }
  });
  document.getElementById('btnGateAsGuest').addEventListener('click', ()=>{
    closeAllModals();
    enterModoAsGuest();
  });

  // "Mantener sesión abierta": no pedir contraseña en este dispositivo
  document.getElementById('rememberSwitch').addEventListener('change', (e)=>{
    if(currentModo === 'invitado') return;
    setRememberedMode(currentModo, e.target.checked);
    toast(e.target.checked
      ? 'Sesión abierta: ya no pedirá contraseña en este dispositivo'
      : 'Se pedirá contraseña al entrar en este dispositivo', 'success');
  });

  // "Activar notificaciones": avisar al registrarse una venta
  document.getElementById('notifySwitch').addEventListener('change', async (e)=>{
    if(currentModo === 'invitado') return;
    if(e.target.checked){
      if(!notificationsSupported()){
        e.target.checked = false;
        toast('Este navegador no soporta notificaciones', 'error');
        return;
      }
      if(Notification.permission === 'denied'){
        e.target.checked = false;
        toast('Notificaciones bloqueadas. Actívalas en la configuración del navegador.', 'error');
        return;
      }
      const ok = await requestNotifPermission();
      if(!ok){
        e.target.checked = false;
        toast('No se pudo activar las notificaciones', 'error');
        return;
      }
      setNotifEnabled(currentModo, true);
      toast('Notificaciones activadas', 'success');
      notifySale({ nombre: 'Notificaciones activadas', total: 0, cantidad: 1 });
    }else{
      setNotifEnabled(currentModo, false);
      toast('Notificaciones desactivadas', 'success');
    }
  });

  // "Conectar a Firebase": al apagarlo la app deja de sincronizar con otros
  // dispositivos; al encenderlo vuelve a conectarse (y se descarga la última
  // copia de la nube). El resultado se refleja en el menú lateral y en
  // Configuración (mismo interruptor, mismo estado).
  function aplicarSwitchFirebase(on){
    setFirebaseToggle(on);
    setFirebaseToggleUI(on);
    if(on){
      toast('Conectando a Firebase...', 'success');
      if(currentModo === 'invitado') connectGuestFirebase();
      else connectFirebase();
    }else{
      disconnectFirebase();
      disconnectGuestFirebase();
      setSyncStatus('local');
      toast('Firebase apagado: todo queda solo en este dispositivo', 'success');
    }
  }
  setupInicioModosSwitch();
  setupProductosScanButton();
  const swFB = document.getElementById('firebaseSwitch');
  if(swFB) swFB.addEventListener('change', (e)=> aplicarSwitchFirebase(e.target.checked));
  const swFBConfig = document.getElementById('firebaseSwitchConfig');
  if(swFBConfig) swFBConfig.addEventListener('change', (e)=> aplicarSwitchFirebase(e.target.checked));

  // "PC principal (maestra)": solo se enciende EN la PC principal del dueño.
  // Con el interruptor apagado este dispositivo no crea ni borra productos
  // (los productos nuevos los crea la PC principal).
  const btnPull = document.getElementById('btnSyncPullProductos');
  if(btnPull) btnPull.addEventListener('click', async ()=>{
    btnPull.disabled = true;
    try{
      const modos = currentModo === 'invitado' ? ['manual','electrico'] : [currentModo];
      let n = 0;
      for(const m of modos){ n += await assimilateCatalogFromCloud(m, true); }
      toast(n ? n + ' producto(s) nuevo(s) traído(s) de la nube' : 'No faltaba ningún producto: ya tienes todo lo de la nube', n ? 'success' : 'info');
    }catch(e){
      toast('No se pudo leer la nube: ' + ((e && e.message) || e), 'error');
    }finally{ btnPull.disabled = false; }
  });
  const btnPush = document.getElementById('btnSyncPushProductos');
  if(btnPush) btnPush.addEventListener('click', async ()=>{
    if(currentModo === 'invitado'){ toast('Hazlo desde Manuales o Eléctricas', 'error'); return; }
    btnPush.disabled = true;
    try{
      const r = await reenviarProductosNuevosANube(currentModo);
      toast(r.subidos ? r.subidos + ' producto(s) nuevo(s) enviado(s) a la nube' : 'Todos tus productos nuevos ya estaban en la nube (' + r.revisados + ' revisados)', r.subidos ? 'success' : 'info');
    }catch(e){
      toast('No se pudo enviar (¿sin internet?): ' + ((e && e.message) || e), 'error');
    }finally{ btnPush.disabled = false; }
  });
  const swIng = document.getElementById('ingresosSwitch');
  if(swIng){
    syncIngresosSwitchUI();
    swIng.addEventListener('change', (e)=>{
      setIngresosActivos(e.target.checked); // Ingresos + PC principal, todo en uno
      if(e.target.checked){
        revisarVaciadoIngresos(); // al activarlo, primero se limpia lo que ya se vació
        setTimeout(()=>{ try{ revisarPendientesAlEncender(); }catch(err){ console.error(err); } }, 300);
      }
      toast(e.target.checked
        ? 'ACTIVADO: este dispositivo registra ingresos y es la PC principal (crea y borra productos)'
        : 'APAGADO: sin ingresos y sin funciones de PC principal en este dispositivo', 'success');
    });
  }

  // Instalar la app (PWA): el botón de Configuración y la guía según cómo se
  // abrió el archivo (file://, localhost o ya instalada).
  const btnInstall = document.getElementById('btnInstallPWA');
  if(btnInstall) btnInstall.addEventListener('click', handleInstallClick);
  updatePWAInstallUI();

  // Pestaña "👑 Modo Pro": abre/cierra el submenú (Estado Financiero / Pagos /
  // Deudas) que se desliza hacia abajo. La paleta de colores solo cambia el
  // tema (blanco, negro, naranjado, amarillo), sin tocar las pestañas.
  document.getElementById('proToggle').addEventListener('click', toggleProMode);
  document.getElementById('themePalette').addEventListener('click', (e)=>{
    const sw = e.target.closest('.palette-swatch');
    if(!sw) return;
    applyTheme(sw.dataset.theme, true);
  });

  // Agregar/cambiar/quitar contraseña (dentro de Manuales y Eléctricas)
  document.getElementById('btnAddPassword').addEventListener('click', openSetPasswordModal);
  document.getElementById('formSetPassword').addEventListener('submit', handleSetPasswordSubmit);
  document.getElementById('btnRemovePassword').addEventListener('click', ()=>{
    confirmDialog('Quitar contraseña', `¿Seguro que quieres quitar la contraseña de ${MODO_LABELS[currentModo]}?`, ()=>{
      removePassword(currentModo);
      toast('Contraseña eliminada', 'success');
      updatePasswordButtonLabel();
      closeAllModals();
    });
  });

  // Cerrar modales: el DUEÑO cierra ventana por ventana (la X y el fondo
  // cierran solo la ventana de arriba); el INVITADO cierra todo como antes.
  const cerrarDesdeBoton = (btn)=>{
    const m = btn.closest('.modal');
    if(m){
      stopScannerForModal(m.id);
      closeModalById(m.id);
    }else{
      closeAllModals();
    }
  };
  document.querySelectorAll('[data-close-modal]').forEach(btn=>{
    btn.addEventListener('click', ()=> cerrarDesdeBoton(btn));
  });
  // La "X" de arriba y los botones "Cerrar" cierran al instante al soltar el dedo,
  // sin esperar al "click" del navegador (en el celular se retrasaba y parecía
  // colgada). preventDefault evita el click fantasma sobre lo que haya debajo.
  document.querySelectorAll('[data-close-modal]').forEach(btn=>{
    let t0 = null;
    btn.addEventListener('touchstart', (e)=>{
      const t = e.touches[0];
      t0 = t ? { x: t.clientX, y: t.clientY } : null;
    }, { passive: true });
    btn.addEventListener('touchend', (e)=>{
      if(!t0) return;
      const t = e.changedTouches[0];
      const movio = t && (Math.abs(t.clientX - t0.x) > 10 || Math.abs(t.clientY - t0.y) > 10);
      t0 = null;
      if(movio) return;           // fue un deslizamiento, no un toque
      e.preventDefault();         // cancela el click retrasado/fantasma
      e.stopImmediatePropagation(); // evita que el click normal cierre dos veces
      cerrarDesdeBoton(btn);
    }, { passive: false });
    btn.addEventListener('touchcancel', ()=>{ t0 = null; }, { passive: true });
  });
  document.getElementById('modalBackdrop').addEventListener('click', ()=>{
    closeTopModal();
  });

  // Lightbox: cerrar con clic en fondo, botón o tecla Escape
  document.getElementById('imgLightbox').addEventListener('click', (e)=>{
    if(e.target === e.currentTarget || e.target.id === 'imgLightboxClose' || e.target.closest('.img-lightbox-close')){
      closeImageLightbox();
    }
  });
  document.addEventListener('keydown', (e)=>{
    if(e.key === 'Escape') closeImageLightbox();
  });

  // Lightbox global: clic en cualquier .venta-thumb o .cat-thumb con <img> abre el lightbox
  document.addEventListener('click', (e)=>{
    const thumb = e.target.closest('.venta-thumb, .cat-thumb');
    if(thumb && thumb.tagName === 'IMG'){
      openImageLightbox(thumb.src);
    }
  });

  // Thumbnails del buscador de nueva venta: clic abre lightbox (no selecciona)
  document.getElementById('ventaSearchResults').addEventListener('click', (e)=>{
    const thumb = e.target.closest('.vsi-thumb');
    if(thumb && thumb.tagName === 'IMG'){
      e.stopImmediatePropagation();
      openImageLightbox(thumb.src);
    }
  });

  // Thumbnails del buscador de nueva compra: clic abre lightbox (no selecciona)
  document.getElementById('compraSearchResults').addEventListener('click', (e)=>{
    const thumb = e.target.closest('.vsi-thumb');
    if(thumb && thumb.tagName === 'IMG'){
      e.stopImmediatePropagation();
      openImageLightbox(thumb.src);
    }
  });

  // Confirm modal
  document.getElementById('confirmAcceptBtn').addEventListener('click', ()=>{
    if(confirmCallback) confirmCallback();
    confirmCallback = null;
    closeAllModalsKeepViewers();
  });

  // Confirmación formal de ingresos
  document.getElementById('ciAcceptBtn').addEventListener('click', ()=>{
    if(ciCallback) ciCallback();
    ciCallback = null;
    closeAllModalsKeepViewers();
  });

  // Escáner
  document.querySelectorAll('[data-scan-code-mode]').forEach(btn=>{
    btn.addEventListener('click', ()=> setScanCodeMode(btn.dataset.scanCodeMode));
  });
  document.getElementById('btnCaptureShot').addEventListener('click', captureShot);
  document.getElementById('btnResumeLive').addEventListener('click', resumeLiveScan);
  document.getElementById('btnManualCodeGo').addEventListener('click', ()=>{
    const val = document.getElementById('manualCodeInput').value.trim();
    if(val) handleScannedCode(val);
  });
  document.getElementById('manualCodeInput').addEventListener('keydown', (e)=>{
    if(e.key === 'Enter'){
      e.preventDefault();
      const val = e.target.value.trim();
      if(val) handleScannedCode(val);
    }
  });

  // Productos
  { const _bNP = document.getElementById('btnNewProduct'); if(_bNP) _bNP.addEventListener('click', ()=> openProductModal()); } // el botón ya no existe: los productos nuevos solo se crean desde Ingresos
  document.getElementById('btnExportProducts').addEventListener('click', exportProductosExcel);
  document.getElementById('formProducto').addEventListener('submit', handleProductSubmit);

  let _prodSearchTimer = null;
  document.getElementById('prodSearch').addEventListener('input', ()=>{
    clearTimeout(_prodSearchTimer);
    _prodSearchTimer = setTimeout(renderProductos, isMobile() ? 250 : 120);
  });
  document.getElementById('prodSearch').addEventListener('change', (e)=>{
    logSearchHistory(e.target.value);
  });
  document.getElementById('prodFilterCategoria').addEventListener('change', renderProductos);
  // Tarjetas de productos: los botones de editar, eliminar y autollenar
  // para el dueño; tocar la foto abre las fotos del producto y tocar el resto
  // de la tarjeta abre la ventana de características.
  document.getElementById('productsGrid').addEventListener('click', (e)=>{
    const editId = e.target.closest('[data-edit-product]')?.dataset.editProduct;
    const delId = e.target.closest('[data-delete-product]')?.dataset.deleteProduct;
    const imgId = e.target.closest('[data-img-product]')?.dataset.imgProduct;
    const autoImgId = e.target.closest('[data-auto-img]')?.dataset.autoImg;
    if(editId){ openProductModal(getProductoById(editId)); return; }
    if(delId){ deleteProducto(delId); return; }
    if(autoImgId){ autoFillProductImage(autoImgId); return; }
    if(imgId){ openImageModal(imgId); return; }
    const card = e.target.closest('[data-guest-product]');
    if(card) openProductDetails(card.dataset.guestProduct);
  });

  // Imagen del producto (local, no Firebase): tomar foto / subir / web
  document.getElementById('btnImgTakePhoto').addEventListener('click', ()=> document.getElementById('fileImgCamera').click());
  document.getElementById('btnImgUploadDevice').addEventListener('click', ()=> document.getElementById('fileImgGallery').click());
  document.getElementById('btnImgLoadUrl').addEventListener('click', handleImgUrl);
  document.getElementById('imgUrlInput').addEventListener('keydown', (e)=>{
    if(e.key === 'Enter'){ e.preventDefault(); handleImgUrl(); }
  });
  document.getElementById('btnImgRemove').addEventListener('click', removeCurrentImage);
  // Carrusel de fotos del modal de imagen: deslizar, flechas y puntos. Se
  // protegen con existencias para que una versión vieja de la página en caché
  // no rompa el arranque de la app.
  const imgCarousel = document.getElementById('imgPreview');
  if(imgCarousel) imgCarousel.addEventListener('scroll', ()=> requestAnimationFrame(updateImgIndicator));
  const imgPrevBtn = document.getElementById('btnImgPrev');
  if(imgPrevBtn) imgPrevBtn.addEventListener('click', ()=> slideImgCarousel(-1));
  const imgNextBtn = document.getElementById('btnImgNext');
  if(imgNextBtn) imgNextBtn.addEventListener('click', ()=> slideImgCarousel(1));
  const imgDots = document.getElementById('imgPreviewDots');
  if(imgDots && imgCarousel){
    imgDots.addEventListener('click', (e)=>{
      const dot = e.target.closest('.carousel-dot');
      if(!dot) return;
      const imgs = imgCarousel.querySelectorAll('img');
      const idx = parseInt(dot.dataset.index || '0', 10);
      if(imgs[idx]) imgCarousel.scrollTo({ left: imgs[idx].getBoundingClientRect().left - imgCarousel.getBoundingClientRect().left + imgCarousel.scrollLeft, behavior: 'smooth' });
    });
  }
  // Contador del carrusel de fotos del modal de detalles.
  const detImgEl = document.getElementById('detImg');
  if(detImgEl) detImgEl.addEventListener('scroll', ()=> requestAnimationFrame(updateDetImgCounter));
  // Busca la foto del producto en Google Imágenes usando código + marca
  document.getElementById('btnImgWebSearch').addEventListener('click', ()=>{
    const p = imgTargetId ? getProductoById(imgTargetId) : null;
    if(!p) return;
    const query = [p.codigo, p.marca].filter(Boolean).join(' ');
    if(!query){ toast('El producto no tiene código', 'error'); return; }
    window.open('https://www.google.com/search?q=' + encodeURIComponent(query) + '&tbm=isch', '_blank', 'noopener');
  });
  // Autollenar imagen: busca automáticamente la foto del producto en la web
  document.getElementById('btnImgAutoFill').addEventListener('click', ()=>{
    if(imgTargetId) autoFillProductImage(imgTargetId);
  });
  document.getElementById('btnDetSaveCaract').addEventListener('click', saveDetCaracteristicas);
  document.getElementById('btnDetVerIngresos').addEventListener('click', ()=> openProductIngresos(detTargetId));
  // Desde la ventana "Registrar venta": ver el historial de ingresos del
  // producto seleccionado (solo dueños; el botón está oculto para invitados).
  document.getElementById('btnVentaVerIngresos').addEventListener('click', ()=>{
    const codigo = document.getElementById('vCodigo').value;
    if(!codigo) return;
    ocultarModalDebajo('modalVenta');
    openCompraHistorial(codigo);
  });
  document.getElementById('fileImgCamera').addEventListener('change', (e)=>{
    if(e.target.files[0]) handleImgFile(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('fileImgGallery').addEventListener('change', (e)=>{
    if(e.target.files[0]) handleImgFile(e.target.files[0]);
    e.target.value = '';
  });

  // Categorías
  document.getElementById('btnAddCategory').addEventListener('click', ()=>{
    const input = document.getElementById('newCategoryInput');
    const val = input.value.trim();
    if(!val){ toast('Escribe un nombre de categoría', 'error'); return; }
    upsertCategoria(val);
    saveDB();
    input.value = '';
    renderCategorias();
    toast('Categoría agregada', 'success');
  });

  // Ventas
  document.getElementById('btnNuevaVenta').addEventListener('click', openNuevaVentaModal);
  document.getElementById('btnVentaScan').addEventListener('click', ()=>{
    closeAllModals();
    openVentaScan();
  });
  document.getElementById('btnCloseVentaScan').addEventListener('click', closeVentaScan);
  // Menu desplegable "Exportar" (Excel y PDF)
  (function(){
    const menu = document.getElementById('menuExportarVentas');
    const toggle = document.getElementById('btnMenuExportarVentas');
    const panel = document.getElementById('panelExportarVentas');
    if(!menu || !toggle || !panel) return;
    const cerrar = ()=>{ panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); };
    toggle.addEventListener('click', (e)=>{
      e.stopPropagation();
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
    });
    panel.addEventListener('click', (e)=>{ if(e.target.closest('button')) cerrar(); });
    document.addEventListener('click', (e)=>{ if(!menu.contains(e.target)) cerrar(); });
    document.addEventListener('keydown', (e)=>{ if(e.key === 'Escape') cerrar(); });
  })();
  document.getElementById('btnExportVentas').addEventListener('click', exportVentasCSV);
  document.getElementById('btnExportVentasPDF').addEventListener('click', exportVentasPDF);
  document.getElementById('btnEnviarVentasWA').addEventListener('click', enviarVentasWhatsApp);
  document.getElementById('btnImportVentas').addEventListener('click', ()=> document.getElementById('fileImportVentas').click());
  document.getElementById('fileImportVentas').addEventListener('change', (e)=>{
    if(e.target.files[0]) importVentasCSV(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('btnPurgeVentas').addEventListener('click', ()=>{
    confirmDialog('Borrar ventas antiguas', '¿Borrar las ventas de hace más de 3 meses? Se recomienda exportarlas antes con "Exportar Excel". El stock de los productos no se modifica.', ()=>{
      purgeVentasAntiguas();
    });
  });
  document.getElementById('btnVaciarVentas').addEventListener('click', vaciarHistorialVentas);
  document.getElementById('ventaBorrarKeepBtn').addEventListener('click', ()=>{
    const cb = ventaBorrarCallbacks;
    ventaBorrarCallbacks = null;
    if(cb && cb.onKeep) cb.onKeep();
    closeAllModalsKeepViewers();
  });
  document.getElementById('ventaBorrarRestoreBtn').addEventListener('click', ()=>{
    const cb = ventaBorrarCallbacks;
    ventaBorrarCallbacks = null;
    if(cb && cb.onRestore) cb.onRestore();
    closeAllModalsKeepViewers();
  });
  document.getElementById('ventasDates').addEventListener('click', (e)=>{
    const chip = e.target.closest('.venta-date-chip[data-venta-date]');
    if(!chip) return;
    ventaDateFilter = chip.dataset.ventaDate;
    document.getElementById('ventaDateInput').value = '';
    document.getElementById('ventaDateBtn').textContent = '📅 Calendario';
    renderVentas();
  });
  document.getElementById('ventaDateInput').addEventListener('change', (e)=>{
    ventaDateFilter = e.target.value || 'todas';
    const btn = document.getElementById('ventaDateBtn');
    if(e.target.value){
      const d = new Date(e.target.value + 'T12:00:00');
      btn.textContent = '📅 ' + d.toLocaleDateString('es-VE', {day:'2-digit', month:'short', year:'numeric'});
    }else{
      btn.textContent = '📅 Calendario';
    }
    renderVentas();
  });
  document.getElementById('ventaMonthSelect').addEventListener('change', (e)=>{
    ventaDateFilter = e.target.value || 'todas';
    document.getElementById('ventaDateInput').value = '';
    document.getElementById('ventaDateBtn').textContent = '📅 Calendario';
    renderVentas();
  });
  document.getElementById('ventaSearch').addEventListener('input', ()=> renderVentas());
  document.getElementById('ventasSummary').addEventListener('click', (e)=>{
    const modoBtn = e.target.closest('[data-modo-detalle]');
    if(modoBtn){ openModoDetalle(modoBtn.dataset.modoDetalle); return; }
  });
  document.getElementById('btnExportModoDetallePDF').addEventListener('click', exportModoDetallePDF);
  document.getElementById('btnVistaPreviaExportar').addEventListener('click', ()=>{ if(vistaPreviaPDFExport) vistaPreviaPDFExport(); });
  document.getElementById('ajusteQrDetalle').addEventListener('click', (e)=>{
    const chip = e.target.closest('[data-qr-persona]');
    if(!chip) return;
    openQrHistorial(chip.dataset.qrPersona);
  });
  document.getElementById('formGastoPrestamo').addEventListener('submit', (e)=>{
    e.preventDefault();
    const bs = parseFloat(document.getElementById('gpBs').value);
    if(!bs || bs <= 0){ toast('Ingresa un monto en Bs', 'error'); return; }
    const tipoBtn = document.querySelector('#gpTipoPago .scan-tab.active');
    const tipoPago = tipoBtn ? tipoBtn.dataset.gpTipo : 'efectivo';
    addGastoPrestamo({
      bs: bs,
      observacion: document.getElementById('gpObs').value.trim(),
      tipoPago: tipoPago
    });
    document.getElementById('gpBs').value = '';
    document.getElementById('gpObs').value = '';
    toast('Gasto/préstamo agregado', 'success');
  });
  document.getElementById('gastosPrestamosList').addEventListener('click', (e)=>{
    const tipoBtn = e.target.closest('[data-gp-tipo-toggle]');
    if(tipoBtn){ toggleGastoPrestamoTipoPago(tipoBtn.dataset.gpTipoToggle); return; }
    const dot = e.target.closest('[data-gp-modo]');
    if(dot){ toggleGastoPrestamoModo(dot.dataset.gpModo); return; }
    const del = e.target.closest('[data-delete-gp]');
    if(del){ deleteGastoPrestamo(del.dataset.deleteGp); return; }
    const chk = e.target.closest('[data-gp-ajustar]');
    if(chk) toggleGastoPrestamoAjustar(chk.dataset.gpAjustar);
  });
  document.getElementById('gpTipoPago').addEventListener('click', (e)=>{
    const btn = e.target.closest('[data-gp-tipo]');
    if(!btn) return;
    document.querySelectorAll('#gpTipoPago .scan-tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
  document.getElementById('exportReminder').addEventListener('click', (e)=>{
    if(e.target.id === 'btnExportNow'){
      exportVentasCSV();
      markExportPrompt();
      maybeShowExportReminder();
    }else if(e.target.id === 'btnDismissExport'){
      markExportPrompt();
      maybeShowExportReminder();
    }
  });
  let _ventaSearchTimer = null;
  document.getElementById('ventaSearchInput').addEventListener('input', ()=>{
    clearTimeout(_ventaSearchTimer);
    _ventaSearchTimer = setTimeout(renderVentaSearchResults, isMobile() ? 250 : 120);
  });
  document.getElementById('ventaSearchResults').addEventListener('click', (e)=>{
    const id = e.target.closest('[data-venta-select]')?.dataset.ventaSelect;
    if(!id) return;
    const p = getProductoById(id);
    closeAllModals();
    if(p) openVentaModal(p);
  });
  document.getElementById('btnVentaOtro').addEventListener('click', ()=>{
    closeAllModals();
    openVentaModalOtro();
  });
  document.getElementById('btnRegistroRapido').addEventListener('click', openRegistroRapido);
  vlInit(); // registro por voz / foto
  document.querySelectorAll('[data-rr-key]').forEach(b=>{
    b.addEventListener('click', ()=> rapidoKey(b.dataset.rrKey));
  });
  document.getElementById('btnRrSiguiente').addEventListener('click', rapidoSiguiente);
  document.getElementById('btnRrCerrar').addEventListener('click', ()=> { rapidoResetModo(); closeModalById('modalRegistroRapido'); });
  document.getElementById('formVenta').addEventListener('submit', handleVentaSubmit);
  document.getElementById('vCantidad').addEventListener('input', recalcVentaPrecioUnitario);
  document.getElementById('vPrecioTotal').addEventListener('input', ()=>{
    recalcVentaPrecioUnitario();
    if(document.getElementById('vMetodoPago').value === 'mixto') syncSplitPago();
  });
  document.querySelectorAll('[data-payment-method]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      document.querySelectorAll('[data-payment-method]').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('vMetodoPago').value = btn.dataset.paymentMethod;
      const qrTab = document.querySelector('[data-payment-method="qr"]');
      const splitBox = document.getElementById('vSplitPago');
      if(btn.dataset.paymentMethod === 'qr'){
        openQrPersonaPicker(); // siempre abre el recuadro, aun con "QR de ABNER"
        if(splitBox) splitBox.style.display = 'none';
      }else if(btn.dataset.paymentMethod === 'mixto'){
        if(splitBox) splitBox.style.display = '';
        syncSplitPago();
        openQrPersonaPicker(); // el QR también necesita saber de quién es
      }else{
        if(qrTab) qrTab.textContent = '📱 QR';
        if(splitBox) splitBox.style.display = 'none';
      }
    });
  });
  // Reparto del pago mixto: al escribir uno de los dos montos, el otro se
  // rellena solo con el total menos lo escrito.
  const splitEf = document.getElementById('vEfectivoMonto');
  const splitQr = document.getElementById('vQrMonto');
  if(splitEf) splitEf.addEventListener('input', ()=>{
    const total = parseFloat(document.getElementById('vPrecioTotal').value) || 0;
    const ef = parseFloat(splitEf.value) || 0;
    splitQr.value = Math.max(0, total - ef).toFixed(2);
  });
  if(splitQr) splitQr.addEventListener('input', ()=>{
    const total = parseFloat(document.getElementById('vPrecioTotal').value) || 0;
    const qr = parseFloat(splitQr.value) || 0;
    splitEf.value = Math.max(0, total - qr).toFixed(2);
  });
  const qrSel = document.getElementById('vQrPersona');
  if(qrSel) qrSel.innerHTML = QR_PERSONAS.map(p=>`<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
  const qrOpts = document.getElementById('qrPersonaOptions');
  if(qrOpts){
    qrOpts.addEventListener('click', (e)=>{
      const btn = e.target.closest('[data-qr-persona]');
      if(!btn) return;
      document.getElementById('vQrPersona').value = btn.dataset.qrPersona;
      updateQrTabLabel(document.querySelector('[data-payment-method="qr"]'));
      closeModalById('modalQrPersona');
    });
  }
  document.querySelector('#ventasTable tbody').addEventListener('click', (e)=>{
    const editId = e.target.closest('[data-edit-venta]')?.dataset.editVenta;
    if(editId){
      openVentaEditModal(editId);
      return;
    }
    const delId = e.target.closest('[data-delete-venta]')?.dataset.deleteVenta;
    if(!delId) return;
    const v = db.ventas.find(x => x.id === delId);
    const nombre = v ? (v.nombre || v.codigo) : 'esta venta';
    ventaBorrarDialog('Eliminar venta', `¿Eliminar "${nombre}"?`,
      null,
      ()=> deleteVenta(delId, false),
      true);
  });

  // Compras
  document.getElementById('btnNuevaCompra').addEventListener('click', openNuevaCompraModal);
  document.getElementById('btnCompraScan').addEventListener('click', ()=>{
    closeAllModals();
    openCompraScan();
  });

  // PDF Truper
  document.getElementById('btnPdfTruper').addEventListener('click', openPdfTruper);
  document.getElementById('btnPdfIngco').addEventListener('click', openPdfIngco);
  document.getElementById('filePdfIngco').addEventListener('change', (e)=>{
    if(e.target.files[0]) procesarPdfIngco(e.target.files[0]);
  });
  document.getElementById('filePdfTruper').addEventListener('change', (e)=>{
    if(e.target.files[0]) procesarPdfTruper(e.target.files[0]);
  });
  document.getElementById('btnOCRBack').addEventListener('click', ()=> closeModalById('modalFacturaOCR'));
  document.getElementById('btnOCRConfirmar').addEventListener('click', ocrConfirmarIngresos);
  let _compraSearchTimer = null;
  document.getElementById('compraSearchInput').addEventListener('input', ()=>{
    clearTimeout(_compraSearchTimer);
    _compraSearchTimer = setTimeout(renderCompraSearchResults, isMobile() ? 250 : 120);
  });
  document.getElementById('compraSearchResults').addEventListener('click', (e)=>{
    const id = e.target.closest('[data-compra-select]')?.dataset.compraSelect;
    if(!id) return;
    const p = getProductoById(id);
    closeAllModals();
    if(p) openCompraDetalleForm(p, p.codigo);
  });
  document.getElementById('btnCloseCompraScan').addEventListener('click', closeCompraScan);
  document.getElementById('btnExportCompras').addEventListener('click', exportComprasCSV);
  document.getElementById('btnImportCompras').addEventListener('click', ()=> document.getElementById('fileImportCompras').click());
  document.getElementById('fileImportCompras').addEventListener('change', (e)=>{
    if(e.target.files[0]) importComprasCSV(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('btnPurgeCompras').addEventListener('click', ()=>{
    confirmDialog('Borrar ingresos antiguos', '¿Borrar los ingresos de hace más de 3 meses? Se recomienda exportarlos antes con "Exportar Excel". El stock de los productos no se modifica.', ()=>{
      purgeComprasAntiguas();
    });
  });
  document.getElementById('btnVaciarCompras').addEventListener('click', vaciarHistorialCompras);
  document.getElementById('btnBorrarDiaCompras').addEventListener('click', borrarIngresosDelDia);
  document.getElementById('comprasDates').addEventListener('click', (e)=>{
    const chip = e.target.closest('.compra-date-chip[data-compra-date]');
    if(!chip) return;
    compraDateFilter = chip.dataset.compraDate;
    document.getElementById('compraDateInput').value = '';
    document.getElementById('compraDateBtn').textContent = '📅 Calendario';
    renderCompras();
  });
  document.getElementById('compraDateInput').addEventListener('change', (e)=>{
    compraDateFilter = e.target.value || 'todas';
    const btn = document.getElementById('compraDateBtn');
    if(e.target.value){
      const d = new Date(e.target.value + 'T12:00:00');
      btn.textContent = '📅 ' + d.toLocaleDateString('es-VE', {day:'2-digit', month:'short', year:'numeric'});
    }else{
      btn.textContent = '📅 Calendario';
    }
    renderCompras();
  });
  document.getElementById('compraSearch').addEventListener('input', (e)=>{
    compraSearch = e.target.value;
    renderCompras();
  });
  document.getElementById('exportCompraReminder').addEventListener('click', (e)=>{
    if(e.target.id === 'btnCompraExportNow'){
      exportComprasCSV();
      markCompraExportPrompt();
      maybeShowCompraReminder();
    }else if(e.target.id === 'btnCompraDismiss'){
      markCompraExportPrompt();
      maybeShowCompraReminder();
    }
  });
  document.getElementById('formCompra').addEventListener('submit', handleCompraSubmit);
  document.getElementById('cCantidad').addEventListener('input', recalcCompraTotal);
  document.getElementById('cPrecioDistribuidor').addEventListener('input', ()=>{ recalcCompraPrecios('distribuidor'); recalcCompraTotal(); });
  document.getElementById('cDescuento').addEventListener('input', ()=>{ recalcCompraPrecios('descuento'); recalcCompraTotal(); });
  document.getElementById('cPrecioCompra').addEventListener('input', ()=>{ recalcCompraPrecios('compra'); recalcCompraTotal(); });
  bindPreciosBidireccional('pPrecioDistribuidor', 'pDescuento', 'pPrecioCompra', estadoPreciosProducto);
  document.getElementById('btnCompraNuevoProducto').addEventListener('click', ()=>{
    closeAllModals();
    openNuevoProductoForm();
  });
  document.querySelectorAll('[data-compra-payment]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      document.querySelectorAll('[data-compra-payment]').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('cMetodoPago').value = btn.dataset.compraPayment;
    });
  });
  // Lista de productos en la pestaña Ingresos: al hacer clic se abre el historial.
  document.querySelector('#comprasTable tbody').addEventListener('click', (e)=>{
    if(e.target.closest('.venta-thumb')) return;
    const cod = e.target.closest('[data-view-compra-history]')?.dataset.viewCompraHistory;
    const row = e.target.closest('tr[data-compra-prod]');
    if(cod) openCompraHistorial(cod);
    else if(row) openCompraHistorial(row.dataset.compraProd);
  });
  // Historial de ingresos del producto: botón para eliminar un ingreso.
  document.querySelector('#histComprasTable tbody').addEventListener('click', (e)=>{
    const delId = e.target.closest('[data-delete-compra]')?.dataset.deleteCompra;
    if(!delId) return;
    const c = db.compras.find(x => x.id === delId);
    const nombre = c ? (c.nombre || c.codigo) : 'este ingreso';
    ventaBorrarDialog('Eliminar ingreso', `¿Eliminar "${nombre}"?\n\n¿Mantener el inventario?\n• Sí = el inventario NO se modifica.\n• No = la cantidad comprada se quita del stock.`,
      ()=> deleteCompra(delId, true),
      ()=> deleteCompra(delId, false));
  });

  // Estado Financiero / Retiros / Deudas
  document.getElementById('btnEditarCaja').addEventListener('click', openEditarCajaModal);
  document.getElementById('formEditarCaja').addEventListener('submit', handleEditarCajaSubmit);
  document.getElementById('btnExportFinanzas').addEventListener('click', exportFinanzasCSV);
  document.getElementById('btnNuevoRetiro').addEventListener('click', ()=> openRetiroModal());
  document.getElementById('btnExportRetiros').addEventListener('click', exportRetirosCSV);
  document.getElementById('formRetiro').addEventListener('submit', handleRetiroSubmit);
  document.querySelector('#retirosTable tbody').addEventListener('click', (e)=>{
    const editId = e.target.closest('[data-edit-retiro]')?.dataset.editRetiro;
    const delId = e.target.closest('[data-delete-retiro]')?.dataset.deleteRetiro;
    if(editId){
      const r = (db.finanzas.retiros || []).find(x => x.id === editId);
      if(r) openRetiroModal(r);
    }
    if(delId) deleteRetiro(delId);
  });
  document.getElementById('btnNuevaDeuda').addEventListener('click', ()=> openDeudaModal());
  document.getElementById('btnExportDeudas').addEventListener('click', exportDeudasCSV);
  document.getElementById('formDeuda').addEventListener('submit', handleDeudaSubmit);
  document.getElementById('deudasGroups').addEventListener('click', (e)=>{
    const editId = e.target.closest('[data-edit-deuda]')?.dataset.editDeuda;
    const delId = e.target.closest('[data-delete-deuda]')?.dataset.deleteDeuda;
    if(editId){
      const d = (db.finanzas.deudas || []).find(x => x.id === editId);
      if(d) openDeudaModal(d);
    }
    if(delId) deleteDeuda(delId);
  });
  document.getElementById('retirosMes').addEventListener('change', (e)=>{
    retiroMesFilter = e.target.value;
    renderRetiros();
  });
  document.getElementById('deudasMes').addEventListener('change', (e)=>{
    deudaMesFilter = e.target.value;
    renderDeudas();
  });
  document.getElementById('rMarca').addEventListener('change', (e)=>{
    syncNuevaMarcaRow(e.target, document.getElementById('rNuevaMarca'), document.getElementById('rNuevaMarcaRow'));
  });
  document.getElementById('dMarca').addEventListener('change', (e)=>{
    syncNuevaMarcaRow(e.target, document.getElementById('dNuevaMarca'), document.getElementById('dNuevaMarcaRow'));
  });

  // Gastos del día
  document.getElementById('btnNuevoGasto').addEventListener('click', ()=> openGastoModal());
  document.getElementById('formGasto').addEventListener('submit', handleGastoSubmit);
  document.getElementById('gCant').addEventListener('input', recalcGastoTotal);
  document.getElementById('gBs').addEventListener('input', recalcGastoTotal);
  document.querySelector('#modalGasto .modal-body').addEventListener('click', (e)=>{
    const btn = e.target.closest('[data-gasto-tipo]');
    if(!btn) return;
    document.querySelectorAll('#modalGasto .scan-tab[data-gasto-tipo]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
  document.querySelector('#gastosTable tbody').addEventListener('click', (e)=>{
    const editId = e.target.closest('[data-edit-gasto]')?.dataset.editGasto;
    const delId = e.target.closest('[data-delete-gasto]')?.dataset.deleteGasto;
    if(editId){
      const g = (db.gastos || []).find(x => x.id === editId);
      if(g) openGastoModal(g);
    }
    if(delId) deleteGasto(delId);
  });

  // Productos más vendidos (filtro por mes + stock mínimo editable + import/export)
  document.getElementById('topVentasMes').addEventListener('change', (e)=>{
    topVentasMesFilter = e.target.value;
    renderTopVentas();
  });
  document.getElementById('btnExportTopVentas').addEventListener('click', exportTopVentasCSV);
  document.getElementById('btnImportTopVentas').addEventListener('click', ()=> document.getElementById('fileImportTopVentas').click());
  document.getElementById('fileImportTopVentas').addEventListener('change', (e)=>{
    if(e.target.files[0]) importTopVentasCSV(e.target.files[0]);
    e.target.value = '';
  });
  document.querySelector('#topVentasTable tbody').addEventListener('change', (e)=>{
    if(!e.target.classList.contains('stock-min-input')) return;
    const val = parseInt(e.target.value, 10);
    const p = getProductoByCodigo(e.target.dataset.codigo);
    if(!p) return;
    p.stockMin = isNaN(val) || val < 0 ? 0 : val;
    saveDB();
    renderTopVentas();
    renderProductos();
    toast('Stock mínimo actualizado', 'success');
  });
  document.querySelector('#topVentasTable tbody').addEventListener('click', (e)=>{
    if(e.target.closest('.venta-thumb') || e.target.closest('.stock-min-input')) return;
    const row = e.target.closest('tr');
    if(!row) return;
    const codigo = row.querySelector('.hint')?.textContent?.trim();
    if(codigo) openHistorialVentaProducto(codigo);
  });

  // Pedidos (reposición por stock / marca)
  document.getElementById('pedidoMarcaFilter').addEventListener('change', renderPedidos);
  document.getElementById('btnExportPedidos').addEventListener('click', exportPedidosCSV);
  document.getElementById('btnImportPedidos').addEventListener('click', ()=> document.getElementById('fileImportPedidos').click());
  document.getElementById('fileImportPedidos').addEventListener('change', (e)=>{
    if(e.target.files[0]) importPedidosCSV(e.target.files[0]);
    e.target.value = '';
  });
  document.querySelector('#pedidosTable tbody').addEventListener('change', (e)=>{
    if(e.target.classList.contains('pedido-stockmin-input')){
      const val = parseInt(e.target.value, 10);
      const p = getProductoByCodigo(e.target.dataset.codigo);
      if(!p) return;
      p.stockMin = isNaN(val) || val < 0 ? 0 : val;
      saveDB();
      syncProductoDoc(p); // el stock mínimo también se comparte en la nube
      renderPedidos();
      toast('Stock mínimo actualizado', 'success');
    }else if(e.target.classList.contains('pedido-cant-input')){
      const val = parseInt(e.target.value, 10);
      pedidoCantidades[normalize(e.target.dataset.codigo)] = isNaN(val) || val < 0 ? 0 : val;
      updatePedidoSummary();
    }
  });

  // Inventario
  document.getElementById('invSearch').addEventListener('input', renderInventario);
  document.getElementById('btnRegistroInventario').addEventListener('click', openInventarioScan);
  document.getElementById('btnCloseInventarioScan').addEventListener('click', closeInventarioScan);
  document.getElementById('btnExportInventario').addEventListener('click', exportInventarioCSV);
  document.getElementById('btnImportInventario').addEventListener('click', ()=> document.getElementById('fileImportInventario').click());
  document.getElementById('fileImportInventario').addEventListener('change', (e)=>{
    if(e.target.files[0]) importInventarioCSV(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('formInventario').addEventListener('submit', handleInventarioSubmit);
  document.querySelectorAll('.inv-qty-btn').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      registrarInventarioCantidad(parseInt(btn.dataset.invQty, 10));
    });
  });
  document.getElementById('btnInvMas').addEventListener('click', ()=>{
    const masBox = document.getElementById('invMasBox');
    if(masBox){
      masBox.style.display = 'block';
      document.getElementById('invCantidad').focus();
    }
  });
  document.querySelector('#inventarioTable tbody').addEventListener('click', (e)=>{
    const editId = e.target.closest('[data-edit-inventario]')?.dataset.editInventario;
    if(editId){
      const p = getProductoById(editId);
      if(p) openEditarInventarioModal(p);
    }
  });
  document.getElementById('formEditarInventario').addEventListener('submit', handleEditarInventarioSubmit);

  // Historial
  document.getElementById('btnClearScanHistory').addEventListener('click', ()=>{
    confirmDialog('Borrar historial de escaneos', '¿Seguro que quieres borrar todo el historial de códigos escaneados?', ()=>{
      db.historialEscaneos = [];
      saveDB();
      renderHistorial();
      toast('Historial de escaneos borrado', 'success');
    });
  });
  document.getElementById('btnClearInventarioHistory').addEventListener('click', ()=>{
    confirmDialog('Borrar historial de inventario', '¿Seguro que quieres borrar todo el historial de registros de inventario?', ()=>{
      db.historialInventario = [];
      saveDB();
      renderHistorial();
      toast('Historial de inventario borrado', 'success');
    });
  });
  document.getElementById('btnClearSearchHistory').addEventListener('click', ()=>{
    confirmDialog('Borrar historial de búsquedas', '¿Seguro que quieres borrar todo el historial de búsquedas?', ()=>{
      db.historialBusquedas = [];
      saveDB();
      renderHistorial();
      toast('Historial de búsquedas borrado', 'success');
    });
  });

  // Importaciones CSV (desde Productos y desde Configuración)
  document.getElementById('btnImportProducts').addEventListener('click', ()=> document.getElementById('fileImportProducts').click());
  document.getElementById('btnImportProductsConfig').addEventListener('click', ()=> document.getElementById('fileImportProducts').click());
  document.getElementById('btnVaciarProductos').addEventListener('click', vaciarCatalogo);
  // Autollenar todos los productos
  document.getElementById('btnAutoFillAll').addEventListener('click', autoFillAllProducts);
  document.getElementById('btnProdSinFoto').addEventListener('click', toggleProductosSinFoto);
  document.getElementById('fileImportProducts').addEventListener('change', (e)=>{
    if(e.target.files[0]) importProductsCSV(e.target.files[0]);
    e.target.value = '';
  });

  // Backup / Configuración
  document.getElementById('btnExportBackup').addEventListener('click', exportBackup);
  document.getElementById('btnImportBackup').addEventListener('click', ()=> document.getElementById('fileImportBackup').click());
  document.getElementById('fileImportBackup').addEventListener('change', (e)=>{
    if(e.target.files[0]) importBackup(e.target.files[0]);
    e.target.value = '';
  });
  // Fotos de los productos (solo las imágenes, para pasarlas a otro dispositivo)
  const btnExpFotos = document.getElementById('btnExportFotos');
  const btnImpFotos = document.getElementById('btnImportFotos');
  const fileImpFotos = document.getElementById('fileImportFotos');
  if(btnExpFotos) btnExpFotos.addEventListener('click', exportFotosProductos);
  if(btnImpFotos) btnImpFotos.addEventListener('click', ()=> document.getElementById('fileImportFotos').click());
  if(fileImpFotos) fileImpFotos.addEventListener('change', (e)=>{
    if(e.target.files[0]) importFotosProductos(e.target.files[0]);
    e.target.value = '';
  });
  document.getElementById('btnManualSync').addEventListener('click', manualSync);
  const btnDiagAlm = document.getElementById('btnDiagAlmacen');
  if(btnDiagAlm) btnDiagAlm.addEventListener('click', abrirDiagAlmacen);
  const btnDiagCopiar = document.getElementById('btnDiagAlmacenCopiar');
  if(btnDiagCopiar) btnDiagCopiar.addEventListener('click', ()=>{
    const pre = document.getElementById('diagAlmacenOut');
    if(!pre) return;
    try{ navigator.clipboard.writeText(pre.textContent).then(()=> toast('Informe copiado', 'success')); }
    catch(e){ toast('No se pudo copiar; selecciona el texto manualmente', 'warning'); }
  });
  document.getElementById('btnVaciarCatalogo').addEventListener('click', vaciarCatalogo);
  document.getElementById('btnFactoryReset').addEventListener('click', factoryReset);
  document.getElementById('btnGlobalReset').addEventListener('click', globalReset);
}

/* -------------------------------------------------------------------------
   DIAGNÓSTICO DE ALMACENAMIENTO (SOLO LECTURA)
   Mide qué ocupa espacio en ESTE navegador. No borra, no escribe y no cambia
   nada: sirve para saber la causa real del aviso "almacenamiento lleno" antes
   de decidir si algo se puede limpiar.
   ------------------------------------------------------------------------- */
function diagBytesUtf8(str){
  try{ return new TextEncoder().encode(str).length; }catch(e){ return String(str).length; }
}
function diagFmt(n){
  n = Number(n) || 0;
  if(n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
  if(n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}
// Desglose de una base de catálogo: cuánto pesa cada sección y cuántos registros tiene.
function diagDesgloseBase(nombre, raw, out){
  let o;
  try{ o = JSON.parse(raw); }catch(e){ out.push('  (' + nombre + ': no se pudo leer el JSON)'); return null; }
  const partes = [];
  Object.keys(o || {}).forEach(k => {
    let sz = 0;
    try{ sz = diagBytesUtf8(JSON.stringify(o[k])); }catch(e){}
    const v = o[k];
    const cant = Array.isArray(v) ? v.length + ' reg.' : (v && typeof v === 'object' ? Object.keys(v).length + ' claves' : '');
    partes.push({ k, sz, cant });
  });
  partes.sort((a,b)=> b.sz - a.sz);
  partes.slice(0, 8).forEach(p => out.push('    · ' + p.k + ': ' + diagFmt(p.sz) + (p.cant ? ' (' + p.cant + ')' : '')));
  return o;
}

async function medirAlmacenamiento(){
  const out = [];
  const L = t => out.push(t);
  L('INFORME DE ALMACENAMIENTO — ' + new Date().toLocaleString());
  L('Modo activo: ' + currentModo + ' · Navegador: ' + (navigator.onLine ? 'con internet' : 'SIN internet'));
  L('');

  // 1) Total del navegador para este sitio
  let est = null;
  try{ if(navigator.storage && navigator.storage.estimate) est = await navigator.storage.estimate(); }catch(e){}
  if(est){
    L('== TOTAL DEL NAVEGADOR PARA ESTE SITIO ==');
    L('Usado: ' + diagFmt(est.usage) + ' de ' + diagFmt(est.quota) + ' (' + (est.quota ? (est.usage / est.quota * 100).toFixed(1) : '?') + '%)');
    const ud = est.usageDetails || null;
    if(ud){
      Object.keys(ud).forEach(k => L('  · ' + k + ': ' + diagFmt(ud[k])));
    }
    L('');
  }

  // 2) localStorage
  L('== LOCALSTORAGE (límite típico ~5 MB) ==');
  let lsTotal = 0;
  const lsItems = [];
  try{
    for(let i = 0; i < localStorage.length; i++){
      const k = localStorage.key(i);
      const v = localStorage.getItem(k) || '';
      const sz = (k.length + v.length) * 2; // el navegador cuenta 2 bytes por carácter
      lsTotal += sz;
      lsItems.push({ k, sz, v });
    }
  }catch(e){ L('  no se pudo leer: ' + e.message); }
  lsItems.sort((a,b)=> b.sz - a.sz);
  L('Total: ' + diagFmt(lsTotal) + ' en ' + lsItems.length + ' claves');
  lsItems.slice(0, 12).forEach(it => L('  · ' + it.k + ': ' + diagFmt(it.sz)));
  const catalogos = lsItems.filter(it => /^stockferre_catalogo_v1(_|$)/.test(it.k));
  if(catalogos.length){
    L('');
    L('Desglose de cada copia del catálogo en localStorage:');
    catalogos.forEach(it => {
      L('  ▸ ' + it.k + ' (' + diagFmt(it.sz) + ')');
      diagDesgloseBase(it.k, it.v, out);
    });
  }
  const legacy = lsItems.find(it => it.k === LEGACY_STORAGE_KEY);
  const manualNuevo = lsItems.find(it => it.k === 'stockferre_catalogo_v1_manual');
  if(legacy && manualNuevo){
    L('');
    L('⚠ DUPLICADO: existe la copia ANTIGUA "' + LEGACY_STORAGE_KEY + '" (' + diagFmt(legacy.sz) + ') además de la actual de Manuales (' + diagFmt(manualNuevo.sz) + '). Es una migración vieja que nunca se retiró.');
  }
  L('');

  // 3) IndexedDB propio (almacén ampliado)
  L('== INDEXEDDB: ALMACÉN AMPLIADO (' + KV_DB + ') ==');
  let kvTotal = 0;
  try{
    const d = await openKV();
    const items = await new Promise(resolve => {
      const arr = [];
      try{
        const tx = d.transaction(KV_STORE, 'readonly');
        const req = tx.objectStore(KV_STORE).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if(cur){ arr.push({ k: cur.key, v: typeof cur.value === 'string' ? cur.value : JSON.stringify(cur.value) }); cur.continue(); }
          else resolve(arr);
        };
        req.onerror = () => resolve(arr);
      }catch(e){ resolve(arr); }
    });
    items.forEach(it => { it.sz = diagBytesUtf8(it.v); kvTotal += it.sz; });
    items.sort((a,b)=> b.sz - a.sz);
    L('Total: ' + diagFmt(kvTotal) + ' en ' + items.length + ' claves');
    items.slice(0, 12).forEach(it => {
      const enLs = lsItems.find(x => x.k === it.k);
      let igual = '';
      if(enLs) igual = (enLs.v === it.v) ? ' · IDÉNTICA a la de localStorage (copia duplicada a propósito)' : ' · distinta a la de localStorage';
      else if(/^stockferre_catalogo_v1/.test(it.k)) igual = ' · SOLO aquí (localStorage no la tiene: estaba lleno)';
      L('  · ' + it.k + ': ' + diagFmt(it.sz) + igual);
    });
  }catch(e){ L('  no se pudo leer: ' + (e && e.message || e)); }
  L('');

  // 4) Fotos (solo en este dispositivo)
  L('== FOTOS DE PRODUCTOS (IndexedDB ' + IMG_DB_NAME + ') — NO están en Firebase ==');
  try{
    const idb = await openImgDB();
    for(const st of ['imgs_manual', 'imgs_electrico']){
      if(!idb.objectStoreNames.contains(st)) continue;
      const r = await new Promise(resolve => {
        let n = 0, fotos = 0, bytes = 0;
        try{
          const tx = idb.transaction(st, 'readonly');
          const req = tx.objectStore(st).openCursor();
          req.onsuccess = () => {
            const cur = req.result;
            if(cur){
              n++;
              const v = cur.value || {};
              const arr = Array.isArray(v.data) ? v.data : (v.data ? [v.data] : []);
              fotos += arr.length;
              arr.forEach(x => { bytes += typeof x === 'string' ? x.length : 0; });
              cur.continue();
            }else resolve({ n, fotos, bytes });
          };
          req.onerror = () => resolve({ n, fotos, bytes });
        }catch(e){ resolve({ n, fotos, bytes }); }
      });
      L('  · ' + st + ': ' + r.n + ' productos con foto, ' + r.fotos + ' fotos, ≈ ' + diagFmt(r.bytes));
    }
  }catch(e){ L('  no se pudo leer: ' + (e && e.message || e)); }
  L('');

  // 5) Bases de datos IndexedDB que existen (incluye la copia offline de Firestore)
  L('== TODAS LAS BASES INDEXEDDB DE ESTE SITIO ==');
  try{
    if(indexedDB.databases){
      const dbs = await indexedDB.databases();
      (dbs || []).forEach(x => L('  · ' + x.name + (x.version ? ' (v' + x.version + ')' : '')));
      L('  (Las que empiezan por "firestore/" son la caché offline que guarda el propio Firebase de cada proyecto.)');
    }else L('  este navegador no permite listarlas');
  }catch(e){ L('  no se pudo listar: ' + (e && e.message || e)); }
  L('');

  // 6) Cache Storage (Service Worker)
  L('== CACHE STORAGE (Service Worker) ==');
  try{
    if(window.caches){
      const names = await caches.keys();
      for(const nm of names){
        const c = await caches.open(nm);
        const reqs = await c.keys();
        let bytes = 0, opacos = 0;
        const grandes = [];
        for(const rq of reqs){
          try{
            const res = await c.match(rq);
            if(!res) continue;
            if(res.type === 'opaque'){ opacos++; continue; }
            const b = await res.clone().blob();
            bytes += b.size;
            grandes.push({ u: rq.url, sz: b.size });
          }catch(e){}
        }
        grandes.sort((a,b)=> b.sz - a.sz);
        L('  · ' + nm + ': ' + reqs.length + ' archivos, ' + diagFmt(bytes) + (opacos ? ' (+' + opacos + ' opacos de tamaño oculto)' : ''));
        grandes.slice(0, 4).forEach(g => L('      - ' + g.u.slice(0, 80) + ': ' + diagFmt(g.sz)));
      }
      if(!names.length) L('  (vacío)');
    }else L('  no disponible');
  }catch(e){ L('  no se pudo leer: ' + (e && e.message || e)); }
  L('');

  // 7) Tamaño del documento grande que se sube a Firestore (límite 1 MiB = 1.048.576 B)
  L('== DOCUMENTO GRANDE QUE SE SUBE A FIRESTORE (límite 1.048.576 B) ==');
  ['manual', 'electrico'].forEach(modo => {
    try{
      const base = (modo === currentModo && db) ? db : loadModoDB(modo);
      const { historialEscaneos, historialBusquedas, historialInventario, ventas, ajustes, gastosPrestamos, compras, ...syncData } = base;
      const sz = diagBytesUtf8(JSON.stringify(syncData));
      const pct = (sz / 1048576 * 100).toFixed(0);
      L('  · ' + modo + ': ' + diagFmt(sz) + ' (' + pct + '% del límite) · ' + (base.productos || []).length + ' productos' +
        (sz > 900000 ? '  ⚠ CERCA O SOBRE EL LÍMITE' : ''));
    }catch(e){ L('  · ' + modo + ': no se pudo calcular'); }
  });
  L('');

  // 8) Qué existe solo en este dispositivo (nunca se sube a Firebase)
  L('== SOLO EN ESTE DISPOSITIVO (no está en Firebase) ==');
  L('  · Fotos de productos (arriba).');
  L('  · Historial de escaneos, búsquedas e inventario (máx. ' + HISTORY_MAX + ' c/u).');
  L('  · Preferencias (tema, modo pro, recordar sesión, etc.).');
  L('  · Cualquier cambio hecho SIN internet o con la sincronización apagada hasta que se suba.');
  L('');
  L('Este informe no modificó nada.');
  return out.join('\n');
}

async function abrirDiagAlmacen(){
  const pre = document.getElementById('diagAlmacenOut');
  if(pre) pre.textContent = 'Midiendo… (puede tardar unos segundos)';
  openModal('modalDiagAlmacen');
  let txt;
  try{ txt = await medirAlmacenamiento(); }
  catch(e){ txt = 'No se pudo completar el informe: ' + (e && e.message || e); }
  if(pre) pre.textContent = txt;
}

function init(){
  restoreModo(); // decide qué modo/rol estaba activo ANTES de cargar datos
  primeKVCache(); // si el LocalStorage está lleno, recupera las bases de IndexedDB en memoria
  loadDB();
  loadInvUpdates();
  loadImagesForModo(currentModo).then(()=> rerenderCurrentView()); // imágenes locales de este dispositivo
  migrateLegacyPasswords(); // sube contraseñas viejas para sincronizarlas
  setupEventListeners();
  window.addEventListener('pagehide', saveSessionScroll);
  document.addEventListener('visibilitychange', ()=>{ if(document.hidden) saveSessionScroll(); });
  syncRememberSwitchUI();
  syncNotifSwitchUI();
  syncFirebaseSwitchUI();
  syncProModeUI();
  updateSidebarProductCount();
  updateSidebarBrand();
  updatePasswordButtonLabel();
  // Si la pestaña ya estaba en una sección, vuelve a ella; si se cerró la
  // pestaña o Chrome (sessionStorage vacío), abre en el menú de Inicio.
  applyRoleUI();
  const sesion = sesionRestaurable();
  if(sesion){
    // Misma pestaña de Chrome todavía viva (recarga, o Chrome descartó la
    // pestaña por memoria): vuelve a la misma sección y posición.
    updateSidebarBrand();
    updatePasswordButtonLabel();
    showView(sesion.view);
    if(sesion.scroll > 0){
      [150, 500, 1200].forEach(ms => setTimeout(()=> window.scrollTo(0, sesion.scroll), ms));
    }
    if(currentModo === 'invitado') connectGuestFirebase(); else connectFirebase();
  }else{
    showView('inicio');
    connectFirebase(); // no bloquea el arranque; si no está configurado, sigue todo local
  }
  updateInicioClock();
  setInterval(updateInicioClock, 1000);
  // La vigía de sincronización: reconecta sola si Firebase se cae o queda una
  // escritura fallando, para que los datos lleguen al instante a los otros
  // dispositivos apenas vuelva la red.
  startSyncWatchdog();
  // El OCR ya no se precarga al abrir la app: se descarga/arranca recién al
  // usarlo (ver startOcrScanner), así la app abre al instante incluso en
  // computadoras viejas.
}

document.addEventListener('DOMContentLoaded', init);
