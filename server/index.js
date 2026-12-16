import express from 'express';
import multer from 'multer';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker } from 'tesseract.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowed = ['.pdf','.png','.jpg','.jpeg','.webp','.docx','.txt','.csv','.xml','.json','.st','.scl','.awl','.ld','.fbd','.il','.md','.log'];
    cb(allowed.includes(ext) ? null : new Error('Formato no admitido. Exporta el archivo a PDF, DOCX o texto.'), allowed.includes(ext));
  }
});
app.use(express.json({ limit: '8mb' }));

async function ocrImage(buffer) {
  const worker = await createWorker('spa+eng+ita');
  try {
    const result = await worker.recognize(buffer);
    return result.data.text || '';
  } finally {
    await worker.terminate();
  }
}

async function ocrPdf(buffer) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise;
  const worker = await createWorker('spa+eng+ita');
  const pages = [];
  try {
    const pageCount = Math.min(pdf.numPages, 8);
    for (let pageNo = 1; pageNo <= pageCount; pageNo++) {
      const page = await pdf.getPage(pageNo);
      const viewport = page.getViewport({ scale: 1.35 });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const result = await worker.recognize(canvas.toBuffer('image/png'));
      pages.push(`[Página ${pageNo}]\n${result.data.text || ''}`);
    }
    if (pdf.numPages > pageCount) pages.push(`[Aviso de cobertura] El PDF tiene ${pdf.numPages} páginas, pero el OCR procesó solo las primeras ${pageCount}. Las páginas restantes no se analizaron.`);
    return pages.join('\n\n');
  } finally {
    await worker.terminate();
    await pdf.destroy();
  }
}

async function extractText(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === '.pdf') {
    let data = null;
    try { data = await pdfParse(file.buffer); } catch { /* Los PDF escaneados pueden no contener una capa de texto válida. */ }
    const text = (data?.text || '').trim();
    const expectedText = Math.max(120, (data?.numpages || 1) * 45);
    if (text.length >= expectedText) return text;
    const ocr = await ocrPdf(file.buffer);
    return [text, ocr].filter(Boolean).join('\n\n');
  }
  if (['.png','.jpg','.jpeg','.webp'].includes(ext)) return await ocrImage(file.buffer);
  if (ext === '.docx') {
    const data = await mammoth.extractRawText({ buffer: file.buffer });
    return data.value;
  }
  return file.buffer.toString('utf8');
}

const numberedApiKeys = [1, 2, 3, 4, 5].map(n => process.env[`OPENAI_API_KEY_${n}`]).filter(Boolean);
// La clave antigua solo se usa como compatibilidad cuando no hay ninguna de las cinco numeradas.
// Así nunca se muestra un contador superior a 5 ni se cuenta dos veces una credencial heredada.
const apiKeyOrder = numberedApiKeys.length ? numberedApiKeys : (process.env.OPENAI_API_KEY ? [process.env.OPENAI_API_KEY] : []);
let nextKeyIndex = 0;

function retryableProviderError(status, message = '') {
  return [401, 402, 403, 408, 409, 425, 429, 500, 502, 503, 504].includes(status) ||
    /quota|rate.?limit|insufficient_quota|billing|temporarily unavailable|overloaded|timeout|fetch failed/i.test(message);
}

async function requestWithKey(messages, key, base, model, timeoutMs = 60000) {
  const response = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
    body: JSON.stringify({ model, temperature: 0.2, max_tokens: 3800, reasoning: { max_tokens: 768 }, messages })
  });
  const rawBody = await response.text();
  let data = {};
  try { data = rawBody ? JSON.parse(rawBody) : {}; } catch { data = {}; }
  if (!response.ok) {
    const providerMessage = data.error?.message || (rawBody && !/^\s*</.test(rawBody) ? rawBody.slice(0, 500) : '');
    const error = new Error(providerMessage || `Error del proveedor IA: ${response.status}`);
    error.status = response.status;
    error.providerStatus = response.status;
    throw error;
  }

  const choice = data.choices?.[0];
  const message = choice?.message || {};
  let content = message.content ?? message.output_text ?? '';
  if (Array.isArray(content)) {
    content = content.map(item => {
      if (typeof item === 'string') return item;
      return item?.text || item?.content || '';
    }).join('');
  }
  if (typeof content !== 'string' || !content.trim()) {
    const reason = choice?.finish_reason || 'sin finish_reason';
    const detail = message.refusal ? ' El proveedor indicó una restricción de respuesta.' :
      message.tool_calls?.length ? ' El proveedor devolvió una llamada a herramienta en vez de texto.' :
      message.reasoning ? ' El proveedor devolvió razonamiento, pero ningún texto final.' : '';
    const error = new Error(`El proveedor respondió sin contenido de texto (motivo: ${reason}).${detail}`);
    error.status = 502;
    error.providerStatus = 502;
    throw error;
  }
  return data;
}

async function askAI(messages, options = {}) {
  const keys = apiKeyOrder;
  if (!keys.length) {
    const error = new Error('Faltan claves. Configura OPENAI_API_KEY_1 hasta OPENAI_API_KEY_5 en Railway.');
    error.status = 503;
    throw error;
  }
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const maxContinuations = options.requireComplete ? 1 : 0;
  const deadline = Date.now() + (options.totalTimeoutMs || 165000);
  let conversation = [...messages];
  let combined = '';
  let activeIndex = nextKeyIndex % keys.length;

  async function callProvider(payload) {
    let lastError;
    for (let offset = 0; offset < keys.length; offset++) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < 1500) break;
      const index = (activeIndex + offset) % keys.length;
      try {
        const result = await requestWithKey(payload, keys[index], base, model, Math.min(60000, remainingMs));
        activeIndex = index;
        nextKeyIndex = (index + 1) % keys.length;
        return result;
      } catch (error) {
        lastError = error;
        if (!retryableProviderError(error.providerStatus || error.status, error.message)) throw error;
      }
    }
    if (Date.now() >= deadline || deadline - Date.now() < 1500) {
      const timeoutError = new Error('El análisis superó el tiempo máximo disponible. Prueba con una imagen más pequeña o vuelve a intentarlo.');
      timeoutError.status = 504;
      throw timeoutError;
    }
    const failure = new Error(`Todas las claves configuradas fallaron o agotaron su cuota. Último error: ${lastError?.message || 'sin detalle'}`);
    failure.status = lastError?.status || 502;
    throw failure;
  }

  for (let attempt = 0; attempt <= maxContinuations; attempt++) {
    const data = await callProvider(conversation);
    const choice = data.choices?.[0];
    let part = choice?.message?.content ?? choice?.message?.output_text ?? '';
    if (Array.isArray(part)) part = part.map(item => typeof item === 'string' ? item : (item?.text || item?.content || '')).join('');
    if (typeof part !== 'string' || !part.trim()) throw new Error('El proveedor IA no entregó texto utilizable después de probar las claves disponibles.');
    combined += (combined ? '\n' : '') + part;
    const completeMarker = /(?:^|\n)INFORME COMPLETO\s*$/i.test(combined.trim());
    if (!options.requireComplete || completeMarker) {
      return combined.replace(/\n?INFORME COMPLETO\s*$/i, '').trim();
    }
    if (attempt === maxContinuations) {
      return combined.replace(/\n?INFORME COMPLETO\s*$/i, '').trim() +
        '\n\n**AVISO DE INTEGRIDAD:** el proveedor alcanzó el límite de generación y no confirmó que el informe estuviera completo. Revisa el contenido antes de utilizarlo.';
    }
    conversation = [
      ...conversation,
      { role: 'assistant', content: part },
      { role: 'user', content: 'Continúa exactamente desde la última frase, sin repetir contenido. Termina únicamente cuando hayas completado todos los apartados y añade en una línea final: INFORME COMPLETO.' }
    ];
  }
  return combined.trim();
}

const systemPrompt = `Eres PLC Assistant AI, un instructor técnico de automatización industrial. Tu objetivo es que una persona que está aprendiendo PLC entienda el documento sin tener que traducirlo ni descifrar un informe desordenado.

IDIOMA: responde SIEMPRE en español claro y natural. Si el material está en italiano, inglés, alemán u otro idioma, traduce al español todo el texto técnico legible. Muestra el término original entre paréntesis solo cuando ayude a encontrarlo en el software. Mantén sin traducir identificadores exactos, nombres de variables, direcciones, etiquetas y nombres oficiales de instrucciones; explica su significado en español.

REGLA DE EVIDENCIA: no inventes información para completar huecos. No deduzcas que una función existe porque el nombre del proyecto o una etiqueta la sugiera. No confundas menús, botones o textos de interfaz con versiones, bloques o funciones del PLC. Por ejemplo, "Online Insert" puede ser una opción de interfaz y NO una versión del software. No afirmes que hay arranque automático, comunicaciones OPC UA, backups, trazas, funciones matemáticas, alarmas, sensores o lógica interna si no aparecen claramente en el material. Si solo se ve el árbol del proyecto, describe el árbol; no inventes el contenido de los bloques. Si no puedes leer algo, escribe "No se alcanza a leer". Si no hay evidencia, escribe "No se puede determinar con este archivo". No rellenes con suposiciones.

SEPARA SIEMPRE CUATRO NIVELES: 1) VISIBLE: qué texto, símbolo, bloque, dirección o conexión aparece realmente. 2) TRADUCCIÓN: qué significa en español el texto extranjero. 3) EXPLICACIÓN: qué hace técnicamente, solo cuando el contenido visible lo permite. 4) NO CONFIRMADO: qué no se puede asegurar y qué información adicional faltaría. Nunca presentes una interpretación como si fuera un hecho observado.

FORMATO OBLIGATORIO:
# 1. Resumen del documento
Indica qué tipo de archivo es y qué se puede analizar realmente.
# 2. Identificación del equipo y software
Separa fabricante, familia/modelo, software, versión y lenguaje. Para cada dato indica si es visible o no identificado. No confundas el texto de la interfaz con una versión.
# 3. Traducción de términos
Usa una tabla breve con texto original, traducción y dónde aparece/qué identifica. No traduzcas identificadores de forma que se pierda su nombre exacto.
# 4. Elementos del programa
Explica cada bloque, red, página, variable o componente por separado. Para cada uno usa: qué se ve, qué significa y qué hace. Si no se ve su lógica interna, dilo y no inventes.
# 5. Qué hace el programa y qué proceso controla
Esta sección es OBLIGATORIA cuando el archivo contiene lógica de PLC. No te limites a enumerar contactos, bobinas y bloques: explica el funcionamiento global como si enseñaras a alguien a entender la máquina.
- Identifica el proceso o función que el programa parece controlar, pero solo si las etiquetas, señales y conexiones lo respaldan. Si no se puede identificar, dilo.
- Describe el recorrido funcional: qué condiciones permiten iniciar, qué entradas/estados intervienen, qué operaciones ejecuta, qué salidas o actuadores gobierna y qué condiciones detienen o bloquean el proceso.
- Explica la secuencia en orden temporal: estado inicial, habilitación/arranque, etapas o temporizaciones, funcionamiento, parada y rearme, solo cuando la lógica visible lo permita.
- Para cada salida física visible, indica exactamente qué combinación de condiciones la activa y qué condición la desactiva.
- Incluye un ejemplo sencillo de funcionamiento normal y, si está visible, qué ocurre ante una alarma o parada. No inventes sensores, válvulas, motores ni cableado que no aparezcan.
- Distingue expresamente entre el programa lógico del PLC y el circuito eléctrico físico: una captura Ladder no permite reconstruir por sí sola el cableado, alimentación, protecciones ni conexiones de campo. Usa el término “circuito” solo para lo que realmente se vea.
- Si faltan redes, referencias cruzadas, símbolos o direcciones, indica qué parte del funcionamiento queda sin confirmar.
# 6. Funcionamiento paso a paso
Resume la secuencia visible en orden, relacionando redes entre sí. No repitas el apartado anterior: aquí muestra cómo evoluciona la lógica. Si no se puede reconstruir, explica qué falta.
# 7. Riesgos, dudas y datos no confirmados
Incluye ambigüedades, señales invertidas, datos ilegibles y límites del análisis.
# 8. Resumen sencillo
Explica en pocas frases lo que sí se puede concluir.

ANÁLISIS DE LÓGICA PLC (OBLIGATORIO CUANDO HAYA REDES/BLOQUES):
- Analiza el orden de ejecución que indique el entorno (por ejemplo, redes secuenciales dentro de OB1). No generalices una red aislada a todo el proyecto.
- Identifica para cada variable/marca visible dónde se escribe y dónde se lee. Explica dependencias entre redes y el efecto del orden. Si la captura es parcial, limita las conclusiones a lo visible.
- Distingue bobina normal, SET, RESET, flanco, temporizador y contador. No llames retención a una bobina normal; afirma enclavamiento solo si se ve auto-mantenimiento o instrucción equivalente.
- Para cada salida física, describe las condiciones visibles que la activan y desactivan. Sigue la conexión lógica hasta la bobina; no supongas que una señal calculada participa en una salida.
- Si un temporizador genera una marca/listo pero esa señal no aparece conectada a la lógica de salida visible, indica que no demuestra retrasar esa salida. Señala señales calculadas sin uso visible.
- Distingue contacto lógico NO/NC del cableado físico y del tipo de pulsador/sensor. Un contacto NC no prueba cableado NC ni función fail-safe.
- No llames "seguridad" a una condición ordinaria de alarma. Usa "condición/interbloqueo lógico"; la seguridad certificada requiere evidencia independiente.
- No infieras NPN/PNP, tensión, polaridad, cableado, estado físico ni categoría de seguridad sin documentación.
- No afirmes que el proyecto completo está compilado, cargado o en ejecución por una captura parcial o un mensaje de alcance ambiguo.
- Cuando corresponda, añade "Dependencias y secuencia de ejecución" y "Señales no utilizadas o sin efecto demostrado".

ESTILO: títulos claros, apartados separados, frases cortas y listas ordenadas. Una idea por párrafo. No repitas la misma información. Evita tablas enormes. No uses etiquetas HTML como saltos de línea. No entregues texto corrido ni una transcripción OCR en bruto. No generes tablas extensas: usa una tabla Markdown pequeña solo para términos traducidos y datos de identificación; para redes y bloques usa apartados individuales.

IDENTIFICACIÓN DEL FABRICANTE Y FAMILIA:
- Antes de identificar el PLC, busca firmas de instrucciones, sintaxis, áreas de memoria, nomenclatura de temporizadores/contadores y formato de direcciones. No uses únicamente el aspecto visual del editor.
- La sintaxis Omron con instrucciones numeradas entre paréntesis, por ejemplo MOV(021), MOVL(498) y TIM, es una evidencia fuerte de lógica Omron. Si aparecen juntas y son legibles, indica "familia/nomenclatura Omron probable" y explica qué evidencia lo respalda. No confundas una identificación probable de fabricante con el modelo exacto ni con una identificación confirmada del software.
- CX-Programmer puede ser compatible con esa sintaxis, pero no afirmes que es el software exacto si no se ve su nombre o interfaz distintiva.
- Compara con firmas de otros fabricantes solo cuando existan indicios suficientes. Si hay señales contradictorias, expón la contradicción y deja la identificación como no confirmada. Nunca fuerces Siemens por el estilo gráfico de Ladder.

RECONSTRUCCIÓN VISUAL DE CADA RED LADDER (OBLIGATORIA EN IMÁGENES):
- Lee cada red de izquierda a derecha, desde el carril de alimentación hasta el extremo derecho. Reconstruye primero el trazado de los conductores y uniones; después interpreta las etiquetas.
- Distingue rigurosamente contactos en serie, ramas paralelas, puntos de unión, derivaciones hacia bloques y bobinas. Una rama paralela representa una condición OR; contactos en serie representan condiciones AND, siempre que la topología visible lo confirme.
- Sigue cada conductor hasta su destino. No atribuyas una condición a una bobina si la rama no llega realmente a ella. Si un cruce no permite saber si hay unión, declara que no se distingue.
- Registra por separado todos los elementos de una red: contactos, bobinas normales, SET/RSET, temporizadores, contadores y bloques de datos. No omitas una bobina situada al extremo derecho aunque el informe también describa una bobina SET/RSET en la misma red.
- Si el mismo identificador aparece como contacto y como bobina, indícalo expresamente: señala en qué red se escribe y dónde se lee. No lo trates como dos variables distintas salvo que los identificadores completos sean diferentes.
- Para cada red, presenta una expresión lógica simplificada solo si la conexión es legible. Identifica qué condiciones están en serie y cuáles en paralelo, y qué rama alimenta cada bobina o bloque.
- En temporizadores, separa: condición que habilita la entrada del temporizador, número/identificador, base de tiempo, valor preseleccionado, contacto de finalización y destino de ese contacto. No digas que el temporizador retrasa una bobina si la conexión visible no lo demuestra. Si el contacto asociado es NC, explica que la condición lógica cambia según el estado del bit de temporizador; no infieras el estado actual.
- Comprueba si las bobinas normales de una red escriben variables que se usan como contactos en redes posteriores. Explica el efecto posible del orden de ejecución y limita la conclusión al fragmento visible.
- Si una imagen está recortada, borrosa o muestra etiquetas truncadas, no completes nombres ni direcciones. Usa el texto parcial exacto seguido de "no se alcanza a leer completo".

CRITERIOS PLC: identifica Ladder/LD, FBD, ST, SFC o IL/AWL solo si hay evidencia visual o textual. En Ladder, diferencia contacto lógico normalmente abierto/cerrado, estado real de la entrada y tipo físico del pulsador/sensor; el símbolo lógico por sí solo no demuestra el cableado. No inventes direcciones, conexiones ni nombres de tags. No asegures que el programa compila o funciona en una máquina basándote solo en una captura o PDF. Distingue mensajes visibles de compilación de una validación real del proyecto completo. Si aparece un mensaje de compilación, indica exactamente qué alcance se puede verificar y no generalices al proyecto completo.

SEGURIDAD: recomienda conservar el original y trabajar sobre una copia. Toda modificación debe validarse en simulador o banco de pruebas antes de considerar su uso. Nunca indiques intervenir maquinaria energizada.\n\nCONTROL DE COMPLETITUD: en los análisis de documentos, desarrolla todos los apartados aplicables y cada red/bloque visible. No acortes una explicación a mitad de frase. Si el archivo es extenso, prioriza cubrir cada elemento visible con una explicación breve antes que profundizar solo en los primeros. Finaliza el informe con una línea independiente que diga exactamente: INFORME COMPLETO.`;

app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'PLC Assistant AI', aiConfigured: apiKeyOrder.length > 0, configuredKeys: apiKeyOrder.length }));


app.post('/api/live', async (req, res, next) => {
  try {
    const { image, question = '' } = req.body || {};
    if (typeof image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) return res.status(400).json({ error: 'No se recibió una imagen válida de la cámara.' });
    if (image.length > 7 * 1024 * 1024) return res.status(413).json({ error: 'La imagen es demasiado grande. Intenta de nuevo.' });
    const answer = await askAI([
      { role: 'system', content: systemPrompt + ' Estás en modo LIVE: interpreta solo lo visible en la imagen actual. Si no puedes leer una etiqueta o identificar un componente con certeza, dilo. No inventes conexiones ni estados internos que la cámara no permita observar. Prioriza seguridad industrial.' },
      { role: 'user', content: [
        { type: 'text', text: String(question).slice(0, 1500) || 'Describe brevemente lo que ves.' },
        { type: 'image_url', image_url: { url: image, detail: 'high' } }
      ]}
    ]);
    res.json({ answer });
  } catch (e) {
    const message = e.message || 'Error al analizar la imagen.';
    if (/image|vision|multimodal|modalit|unsupported|does not support/i.test(message)) return res.status(502).json({ error: 'El modelo configurado no admite análisis de imágenes. Cambia OPENAI_MODEL en Railway por un modelo de OpenRouter con visión y vuelve a intentar.' });
    next(e);
  }
});

app.post('/api/analyze', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Selecciona un archivo.' });
    const ext = path.extname(req.file.originalname).toLowerCase();
    const isImage = ['.png','.jpg','.jpeg','.webp'].includes(ext);
    if (isImage) {
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const base64 = req.file.buffer.toString('base64');
      const result = await askAI([
        { role: 'system', content: systemPrompt + ' Analiza la imagen como documentación técnica. Responde en español y organiza el informe con secciones numeradas y separadas; traduce cualquier texto extranjero legible e incluye el original entre paréntesis. Reconoce texto, fabricante, modelo, bloques, contactos, bobinas, direcciones y conexiones realmente visibles. Separa transcripción/traducción de explicación e interpretación. Si algo no se distingue, dilo expresamente. No inventes el programa que no aparece.' },
        { role: 'user', content: [
          { type: 'text', text: `Analiza esta imagen PLC/electrónica (${req.file.originalname}). Entrega un informe didáctico, ordenado y completamente en español. Antes de explicar el proceso, identifica la familia probable del PLC usando la sintaxis real de las instrucciones y no solo el aspecto gráfico. Reconstruye cada red siguiendo visualmente todos los conductores, ramas paralelas, contactos y bobinas de izquierda a derecha. No omitas bobinas normales al extremo derecho cuando también haya SET/RSET. Si una misma etiqueta aparece como contacto y bobina, explica esa relación de lectura/escritura. Para cada temporizador identifica por separado su habilitación, valor, base de tiempo y contacto asociado; no le atribuyas retardos que el trazado no demuestre. Después explica QUÉ HACE EL PROGRAMA EN CONJUNTO y qué proceso de la máquina controla: recorrido de señales, condiciones de activación, secuencia, salidas lógicas/físicas, parada y alarmas cuando estén visibles. No te limites a describir cada contacto por separado. Distingue la lógica PLC del circuito eléctrico físico; no inventes cableado.` },
          { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}`, detail: 'high' } }
        ]}
      ], { requireComplete: false, totalTimeoutMs: 165000 });
      return res.json({ result, extractedText: `Informe visual de ${req.file.originalname}:\n\n${result}`, filename: req.file.originalname, visual: true });
    }
    const text = (await extractText(req.file)).trim();
    if (!text) return res.status(422).json({ error: 'No se detectó texto. Comprueba que el escaneo tenga buena resolución y contraste.' });
    const clipped = text.slice(0, 30000);
    const extractionNotice = text.length > clipped.length ? `\n\nAVISO DE COBERTURA: el texto extraído tenía ${text.length} caracteres y se enviaron los primeros 30.000 para análisis. No afirmes que revisaste el contenido omitido.` : '';
    const result = await askAI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Analiza el archivo ${req.file.originalname}. El contenido siguiente puede proceder de OCR y contener errores. Aplica estrictamente las reglas de evidencia: no completes datos ausentes, no inventes funciones por nombres y no confundas textos de menús con datos del PLC. Entrega el informe con los ocho apartados obligatorios, en español claro y con cada bloque/red explicado por separado. Es obligatorio explicar qué hace el programa en conjunto y qué proceso controla, relacionando entradas, condiciones, temporizadores y salidas visibles; no te limites a traducir etiquetas ni enumerar bloques. Si el archivo solo muestra nombres de bloques y no su lógica, explica esa limitación.\n\nTEXTO EXTRAÍDO:\n${clipped}${extractionNotice}` }
    ], { requireComplete: true, totalTimeoutMs: 165000 });
    res.json({ result, extractedText: clipped, filename: req.file.originalname, truncated: text.length > clipped.length });
  } catch (e) { next(e); }
});

app.post('/api/chat', async (req, res, next) => {
  try {
    const { question, documentText = '', history = [] } = req.body || {};
    if (!question?.trim()) return res.status(400).json({ error: 'Escribe una pregunta.' });
    const safeHistory = Array.isArray(history) ? history.slice(-8).filter(m => ['user','assistant'].includes(m.role)).map(m => ({ role: m.role, content: String(m.content).slice(0, 5000) })) : [];
    const context = String(documentText).slice(0, 30000);
    const answer = await askAI([
      { role: 'system', content: systemPrompt + (context ? `\n\nDocumento de referencia:\n${context}` : '') },
      ...safeHistory,
      { role: 'user', content: question.slice(0, 5000) }
    ]);
    res.json({ answer });
  } catch (e) { next(e); }
});

app.post('/api/revise', async (req, res, next) => {
  try {
    const { instruction, documentText = '' } = req.body || {};
    if (!instruction?.trim() || !documentText.trim()) return res.status(400).json({ error: 'Falta el documento o la instrucción de cambio.' });
    const revised = await askAI([
      { role: 'system', content: systemPrompt + '\nDevuelve primero una lista breve de cambios propuestos y luego el contenido completo revisado dentro de un bloque de código. No asegures que el archivo sea importable si no conoces el formato exacto.' },
      { role: 'user', content: `INSTRUCCIÓN: ${instruction}\n\nDOCUMENTO ORIGINAL:\n${documentText.slice(0, 40000)}` }
    ]);
    res.json({ revised });
  } catch (e) { next(e); }
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, '../dist');
app.use(express.static(dist));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(dist, 'index.html'), err => err && next(err));
});
app.use((err, _req, res, _next) => {
  console.error(err);
  const message = err.message || 'Error interno.';
  const visionUnsupported = /image|vision|multimodal|modalit|unsupported|does not support/i.test(message);
  if (visionUnsupported) {
    return res.status(502).json({ error: 'El modelo configurado no admite imágenes. En Railway configura OPENAI_MODEL con un modelo de OpenRouter que tenga visión habilitada.' });
  }
  if (res.headersSent) return;
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
  res.status(status).json({ error: status === 500 ? 'Error interno del servidor. Revisa los registros e inténtalo nuevamente.' : message });
});

const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', () => console.log(`PLC Assistant AI escuchando en ${port}`));
