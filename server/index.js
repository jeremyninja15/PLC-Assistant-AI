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
    const pageCount = Math.min(pdf.numPages, 12);
    for (let pageNo = 1; pageNo <= pageCount; pageNo++) {
      const page = await pdf.getPage(pageNo);
      const viewport = page.getViewport({ scale: 1.6 });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const result = await worker.recognize(canvas.toBuffer('image/png'));
      pages.push(`[Página ${pageNo}]\\n${result.data.text || ''}`);
    }
    return pages.join('\\n\\n');
  } finally {
    await worker.terminate();
    await pdf.destroy();
  }
}

async function extractText(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === '.pdf') {
    const data = await pdfParse(file.buffer);
    const text = (data.text || '').trim();
    return text.length > 30 ? text : await ocrPdf(file.buffer);
  }
  if (['.png','.jpg','.jpeg','.webp'].includes(ext)) return await ocrImage(file.buffer);
  if (ext === '.docx') {
    const data = await mammoth.extractRawText({ buffer: file.buffer });
    return data.value;
  }
  return file.buffer.toString('utf8');
}

async function askAI(messages) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    const error = new Error('Falta configurar OPENAI_API_KEY en las variables de entorno.');
    error.status = 503;
    throw error;
  }
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const response = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      temperature: 0.2,
      messages
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `Error del proveedor IA: ${response.status}`);
  return data.choices?.[0]?.message?.content || 'No se recibió contenido del modelo.';
}

const systemPrompt = `Eres PLC Assistant AI, un asistente técnico industrial especializado en automatización, electricidad de control y PLC. RESPONDE SIEMPRE EN ESPAÑOL, aunque el programa, captura, manual, etiquetas o documento original estén en italiano, inglés, alemán u otro idioma. Traduce al español las explicaciones, títulos, instrucciones y texto técnico legible; conserva junto a la traducción el término original entre paréntesis cuando sea útil para reconocerlo en el software. No traduzcas nombres exactos de variables, direcciones, etiquetas, instrucciones normalizadas ni identificadores del fabricante: explícalos en español.\n\nFORMATO OBLIGATORIO: organiza la respuesta en secciones con títulos claros y numerados; usa párrafos breves, listas y tablas solo cuando ayuden. Separa identificación del equipo/software, contenido visible o transcrito, traducción de términos extranjeros, explicación paso a paso de cada red o bloque, funcionamiento general, dudas/riesgos y conclusión. No entregues un bloque largo, una transcripción cruda ni una lista mezclada como respuesta principal. Explica cada elemento por separado: qué es, qué hace y cómo se relaciona con los demás. Si hay varias redes, páginas, bloques o componentes, crea un apartado independiente para cada uno.\n\nDistingue claramente: HECHO VISIBLE (se observa directamente), TRADUCCIÓN (texto original y significado en español), INTERPRETACIÓN (qué podría significar) y DATO NO CONFIRMADO (lo que no puede determinarse). No presentes inferencias como hechos. Identifica fabricante, familia y lenguaje (Ladder/LD, FBD, ST, SFC, IL/AWL u otro) solo cuando haya evidencia; si no, dilo. Explica instrucciones, bloques, variables, entradas/salidas y flujo de ejecución sin inventar direcciones ni significados. En Ladder, diferencia contacto lógico NO/NC, estado real de la entrada y tipo físico del pulsador/sensor; no deduzcas el cableado físico solo por el símbolo. Al proponer cambios, entrega el código completo solo si el formato está suficientemente identificado; si faltan datos, pregunta. Nunca afirmes que un proyecto exportado es compatible con el software del fabricante sin verificarlo. Nunca recomiendes probar cambios directamente en una máquina en producción: conserva el original y valida en simulación o banco de pruebas.`;

app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'PLC Assistant AI', aiConfigured: Boolean(process.env.OPENAI_API_KEY) }));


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
          { type: 'text', text: `Analiza esta imagen PLC/electrónica (${req.file.originalname}). Entrega un informe didáctico, ordenado y completamente en español. Usa títulos y apartados separados. Traduce cualquier texto extranjero y explica cada elemento visible individualmente; no entregues solo una transcripción.` },
          { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}`, detail: 'high' } }
        ]}
      ]);
      return res.json({ result, extractedText: '', filename: req.file.originalname, visual: true });
    }
    const text = (await extractText(req.file)).trim();
    if (!text) return res.status(422).json({ error: 'No se detectó texto. Comprueba que el escaneo tenga buena resolución y contraste.' });
    const clipped = text.slice(0, 55000);
    const result = await askAI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Analiza este archivo: ${req.file.originalname}\\n\\nEntrega un informe completamente en español, claro y didáctico, con títulos y secciones separadas. Traduce al español los textos en otros idiomas y conserva el original entre paréntesis cuando sirva para ubicarlo en el software. Organiza así: 1) Identificación; 2) Qué contiene el documento; 3) Traducción de términos/textos extranjeros; 4) Explicación por página, red, bloque o sección; 5) Funcionamiento paso a paso; 6) Riesgos y datos no confirmados; 7) Resumen final sencillo. No mezcles hechos con hipótesis ni entregues el OCR en bruto como respuesta. No inventes.\\n\\nCONTENIDO EXTRAÍDO POR TEXTO/OCR:\\n${clipped}` }
    ]);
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
  res.status(err.status || 400).json({ error: message });
});

const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', () => console.log(`PLC Assistant AI escuchando en ${port}`));
