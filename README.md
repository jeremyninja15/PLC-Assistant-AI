# PLC Assistant AI

Asistente técnico industrial para comprender documentación y programas de PLC.

## Estado
Primera versión (MVP): carga de documentos, extracción de texto y análisis técnico con IA. La compatibilidad de lectura depende del formato; los proyectos nativos propietarios pueden requerir exportarlos desde el software del fabricante.

## Funciones iniciales
- Carga de PDF, DOCX, TXT, CSV, XML, JSON y archivos de texto de automatización.
- Detección orientativa de fabricante, lenguaje y estructura.
- Explicación en español técnico.
- Preguntas sobre el documento y propuestas de modificación.
- Descarga del texto generado como archivo independiente.

## Requisitos
- Node.js 20+
- Una API key de OpenAI (o endpoint compatible)

## Configuración
1. Copia `.env.example` a `.env`.
2. Configura `OPENAI_API_KEY` y, opcionalmente, `OPENAI_MODEL`.
3. Ejecuta:

```bash
npm install
npm run dev
```

La aplicación estará en `http://localhost:5173`. Para producción: `npm run build && npm start`.

## Variables
- `OPENAI_API_KEY`: clave privada del proveedor.
- `OPENAI_MODEL`: modelo compatible con Chat Completions (por defecto `gpt-4o-mini`).
- `OPENAI_BASE_URL`: endpoint compatible opcional.
- `PORT`: puerto HTTP (Railway lo asigna automáticamente).

## Seguridad y límites
- El sistema analiza archivos y genera propuestas; no se conecta a PLC ni ejecuta cambios en máquinas.
- Conserva siempre el original y valida cualquier cambio en un entorno de pruebas antes de llevarlo a producción.
- Los formatos nativos propietarios pueden no ser legibles ni reconstruibles. Exporta a PDF, XML, CSV o texto desde el software del fabricante cuando sea posible.
- Los archivos se procesan en memoria y no se guardan como biblioteca persistente en esta versión.
- No subas credenciales, contraseñas, datos sensibles ni programas cuya divulgación no esté autorizada.
