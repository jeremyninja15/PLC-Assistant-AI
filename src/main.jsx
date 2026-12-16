import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

async function readApiResponse(response) {
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch {
    const status = response.status;
    const detail = raw.trim().slice(0, 180);
    throw new Error(status === 502 || status === 503 || status === 504
      ? 'El servidor o el proveedor de IA no pudo completar la solicitud. Espera unos segundos e inténtalo otra vez.'
      : `El servidor devolvió una respuesta inesperada (${status}). ${detail}`);
  }
  if (!response.ok && !data.error) {
    data.error = `La solicitud falló (HTTP ${response.status}).`;
  }
  return data;
}

function App() {
  const [file, setFile] = useState(null);
  const [doc, setDoc] = useState('');
  const [filename, setFilename] = useState('');
  const [analysis, setAnalysis] = useState('');
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState([]);
  const [revision, setRevision] = useState('');
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [tab, setTab] = useState('analysis');
  const [liveOpen, setLiveOpen] = useState(false);
  const [liveActive, setLiveActive] = useState(false);
  const [liveBusy, setLiveBusy] = useState(false);
  const [liveQuestion, setLiveQuestion] = useState('');
  const [liveAnswer, setLiveAnswer] = useState('');
  const [liveError, setLiveError] = useState('');
  const [liveVoice, setLiveVoice] = useState(true);
  const [apiHealth, setApiHealth] = useState(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const liveTimerRef = useRef(null);
  const liveBusyRef = useRef(false);
  const liveQuestionRef = useRef('');
  const recognitionRef = useRef(null);

  const ready = useMemo(() => Boolean(doc), [doc]);
  const stopLive = () => {
    if (liveTimerRef.current) clearInterval(liveTimerRef.current);
    liveTimerRef.current = null;
    if (streamRef.current) streamRef.current.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    if (recognitionRef.current) { try { recognitionRef.current.stop(); } catch {} }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    setLiveActive(false); setLiveBusy(false); liveBusyRef.current = false;
  };
  useEffect(() => { fetch('/api/health').then(r => r.json()).then(setApiHealth).catch(() => setApiHealth(null)); }, []);
  useEffect(() => () => stopLive(), []);
  const askLiveFrame = async (questionText = '') => {
    if (!streamRef.current || liveBusyRef.current) return;
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    liveBusyRef.current = true; setLiveBusy(true);
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 960 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      const image = canvas.toDataURL('image/jpeg', 0.72);
      const r = await fetch('/api/live', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ image, question: questionText || 'Describe brevemente lo que ves y destaca cualquier elemento técnico relevante.' }) });
      const data = await readApiResponse(r);
      if (!r.ok) throw new Error(data.error || 'No se pudo analizar la imagen.');
      setLiveAnswer(data.answer);
      if (questionText && liveVoice && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(data.answer);
        utterance.lang = 'es-CL'; window.speechSynthesis.speak(utterance);
      }
    } catch (e) { setLiveError(e.message); }
    finally { liveBusyRef.current = false; setLiveBusy(false); }
  };
  const startLive = async () => {
    setLiveError('');
    if (!navigator.mediaDevices?.getUserMedia) { setLiveError('Este navegador no permite acceder a la cámara. Abre la web mediante HTTPS.'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:{ ideal:'environment' }, width:{ ideal:1280 }, height:{ ideal:720 } }, audio:false });
      streamRef.current = stream;
      setLiveActive(true);
      if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play(); }
      liveQuestionRef.current = '';
    } catch (e) { stopLive(); setLiveError(e.name === 'NotAllowedError' ? 'Permite el acceso a la cámara en los ajustes del navegador.' : 'No se pudo iniciar la cámara: ' + e.message); }
  };
  const submitLiveQuestion = () => {
    const q = liveQuestion.trim();
    if (!q) return;
    liveQuestionRef.current = q;
    setLiveQuestion('');
    askLiveFrame(q);
  };
  const startLiveVoice = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) { setLiveError('El reconocimiento de voz no está disponible en este navegador. Puedes escribir tu pregunta.'); return; }
    try {
      const recognition = new SpeechRecognition();
      recognition.lang = 'es-CL'; recognition.continuous = false; recognition.interimResults = false;
      recognition.onresult = event => { const q = event.results?.[0]?.[0]?.transcript || ''; if (q) { liveQuestionRef.current = q; askLiveFrame(q); } };
      recognition.onerror = () => setLiveError('No se pudo reconocer la voz. Revisa el permiso del micrófono o escribe tu pregunta.');
      recognitionRef.current = recognition; recognition.start();
    } catch { setLiveError('No se pudo activar el micrófono.'); }
  };
  const upload = async () => {
    if (!file) return;
    setBusy('analysis'); setError(''); setAnalysis(''); setMessages([]); setRevision('');
    const body = new FormData(); body.append('file', file);
    try {
      const r = await fetch('/api/analyze', { method: 'POST', body, signal: AbortSignal.timeout(210000) });
      const data = await readApiResponse(r);
      if (!r.ok) throw new Error(data.error || 'No se pudo analizar el archivo.');
      setDoc(data.extractedText); setFilename(data.filename); setAnalysis(data.result);
      setTab('analysis');
    } catch (e) { setError(e.name === 'TimeoutError' ? 'El análisis tardó demasiado y se canceló. Prueba con una imagen más pequeña o vuelve a intentarlo.' : e.message); }
    finally { setBusy(''); }
  };
  const sendQuestion = async () => {
    if (!question.trim()) return;
    const q = question.trim(); const next = [...messages, { role: 'user', content: q }];
    setMessages(next); setQuestion(''); setBusy('chat'); setError('');
    try {
      const r = await fetch('/api/chat', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ question:q, documentText:doc, history:messages }) });
      const data = await readApiResponse(r); if (!r.ok) throw new Error(data.error || 'Error al consultar.');
      setMessages([...next, { role:'assistant', content:data.answer }]);
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  };
  const revise = async () => {
    if (!instruction.trim() || !doc) return;
    setBusy('revision'); setError('');
    try {
      const r = await fetch('/api/revise', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ instruction, documentText:doc }) });
      const data = await readApiResponse(r); if (!r.ok) throw new Error(data.error || 'No se pudo generar la propuesta.');
      setRevision(data.revised); setTab('revision');
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  };
  const download = (content, name) => {
    const blob = new Blob([content], { type:'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
  };
  const inlineText = (value, keyPrefix = 'in') => String(value).split(/(\*\*[^*]+\*\*)/g).map((part,index) => part.startsWith('**') && part.endsWith('**') ? <strong key={keyPrefix+index}>{part.slice(2,-2)}</strong> : part);
  const pretty = (s) => {
    const lines = String(s || '').replace(/<br\s*\/?\s*>/gi, '\n').split(/\r?\n/);
    const nodes = [];
    for (let i=0; i<lines.length;) {
      const value = lines[i].trim();
      if (!value) { i++; continue; }
      if (value.startsWith('|')) {
        const tableLines = [];
        while (i<lines.length && lines[i].trim().startsWith('|')) tableLines.push(lines[i++].trim());
        const rows = tableLines.filter(row => !/^\|?\s*:?-{3,}/.test(row));
        if (rows.length) {
          const cells = row => row.replace(/^\|/,'').replace(/\|$/,'').split('|').map(cell=>cell.trim());
          const headers = cells(rows[0]);
          nodes.push(<div className="report-table-wrap" key={'table'+i}><table className="report-table"><thead><tr>{headers.map((cell,k)=><th key={k}>{inlineText(cell,'h'+k)}</th>)}</tr></thead><tbody>{rows.slice(1).map((row,r)=><tr key={r}>{cells(row).map((cell,k)=><td key={k}>{inlineText(cell,'c'+r+'-'+k)}</td>)}</tr>)}</tbody></table></div>);
        }
        continue;
      }
      const heading = value.match(/^(#{1,4})\s+(.+)$/);
      if (heading) { nodes.push(<h3 className="report-heading" key={i}>{inlineText(heading[2])}</h3>); i++; continue; }
      if (/^[-*_]{3,}$/.test(value)) { nodes.push(<hr className="report-divider" key={i}/>); i++; continue; }
      const numbered = value.match(/^(\d+)[.)]\s+(.+)$/);
      if (numbered) { nodes.push(<p className="report-list-item" key={i}><b>{numbered[1]}.</b> {inlineText(numbered[2])}</p>); i++; continue; }
      if (/^[-•*]\s+/.test(value)) { nodes.push(<p className="report-list-item" key={i}>• {inlineText(value.replace(/^[-•*]\s+/,''))}</p>); i++; continue; }
      const label = value.match(/^(HECHO VISIBLE|VISIBLE|TRADUCCIÓN|INTERPRETACIÓN|EXPLICACIÓN|DATO NO CONFIRMADO|NO CONFIRMADO|CONCLUSIÓN|RESUMEN)\s*:\s*(.*)$/i);
      if (label) { nodes.push(<p key={i}><b>{label[1]}:</b> {inlineText(label[2])}</p>); i++; continue; }
      nodes.push(<p key={i}>{inlineText(value)}</p>); i++;
    }
    return nodes;
  };
  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-icon">PLC</div><div><b>PLC Assistant</b><small>INDUSTRIAL AI</small></div></div>
      <div className="side-label">ESPACIO DE TRABAJO</div>
      <button className="nav active"><span>⌘</span> Analizador</button>
      <button className="nav" onClick={() => setTab('chat')}><span>◌</span> Asistente técnico</button>
      <button className="nav" onClick={() => setTab('revision')}><span>⇄</span> Modificar programa</button>
      <div className="side-bottom"><div className="status-dot"/> Procesamiento seguro<div className="side-note">Los archivos se procesan temporalmente. No se conecta a equipos físicos.</div></div>
    </aside>
    <main className="main">
      <header><div><div className="eyebrow">AUTOMATIZACIÓN · SOPORTE TÉCNICO</div><h1>Centro de análisis PLC</h1><p>Comprende programas, documentación y lógica de control.</p></div><div className="top-pill"><span/> ASISTENTE DISPONIBLE</div></header>
      <div className="api-key-status" role="status"><b>CLAVES DE IA</b><span>{apiHealth?.aiConfigured ? `${apiHealth.configuredKeys}/5 claves configuradas` : 'Sin claves configuradas'}</span><small>Configúralas en Railway → Variables: OPENAI_API_KEY_1, OPENAI_API_KEY_2, OPENAI_API_KEY_3, OPENAI_API_KEY_4 y OPENAI_API_KEY_5. Se prueban automáticamente cuando una agota cuota o falla temporalmente. No pegues claves aquí ni en el código.</small></div>
      <div className="live-launch"><div><b>PLC LIVE</b><span>Analiza lo que enfoca tu cámara, sin subir archivos.</span></div><button className={liveOpen?'live-toggle on':'live-toggle'} onClick={()=>{setLiveOpen(v=>!v);if(liveOpen)stopLive();}}> {liveOpen?'Cerrar LIVE':'◉ Iniciar LIVE'} </button></div>
      {liveOpen && <section className="live-panel">
        <div className="live-head"><div><b>VISIÓN EN DIRECTO</b><small>{liveActive ? (liveBusy?'Analizando imagen…':'Cámara activa · analiza cuando preguntas') : 'Modo independiente · no modifica tu espacio de trabajo'}</small></div><button className="live-close" onClick={()=>{stopLive();setLiveOpen(false);}}>Desactivar LIVE ×</button></div>
        <div className="live-grid"><div className="live-camera"><video ref={videoRef} autoPlay muted playsInline/><div className="live-camera-placeholder" style={{display:liveActive?'none':'flex'}}>La cámara aparecerá aquí al activar LIVE</div></div>
        <div className="live-side"><div className="live-answer">{liveBusy?'Observando la imagen…':liveAnswer || 'Activa la cámara y apunta a un equipo, pantalla, placa o esquema eléctrico.'}</div>
        <label className="live-voice-check"><input type="checkbox" checked={liveVoice} onChange={e=>setLiveVoice(e.target.checked)}/> Leer respuestas en voz alta</label>
        <div className="live-compose"><input value={liveQuestion} onChange={e=>setLiveQuestion(e.target.value)} onKeyDown={e=>e.key==='Enter'&&submitLiveQuestion()} placeholder="Pregunta sobre lo que estás enfocando…"/><button disabled={!liveActive||!liveQuestion.trim()||liveBusy} onClick={submitLiveQuestion}>Preguntar</button></div>
        <div className="live-actions">{!liveActive?<button className="primary" onClick={startLive}>Permitir cámara e iniciar →</button>:<><button onClick={()=>askLiveFrame("Describe lo que ves ahora y destaca elementos técnicos relevantes.")}>◉ Analizar ahora</button><button onClick={startLiveVoice}>🎙 Hablar</button><button className="live-stop" onClick={stopLive}>Detener cámara</button></>}</div>
        {liveError && <div className="error">{liveError}</div>}
        <small className="live-disclaimer">Las imágenes se analizan mediante IA y pueden contener errores. No uses sus respuestas como autorización para intervenir maquinaria energizada.</small></div></div>
      </section>}
      <section className="workspace">
        <div className="upload-card">
          <div className="section-heading"><div><span className="step">01</span><h2>Documento de trabajo</h2></div><span className="muted">Máx. 15 MB</span></div>
          <label className="dropzone">
            <input type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.docx,.txt,.csv,.xml,.json,.st,.scl,.awl,.ld,.fbd,.il,.md,.log" onChange={e => {setFile(e.target.files?.[0] || null);setError('');}} />
            <div className="file-icon">↑</div><b>{file ? file.name : 'Selecciona un archivo para comenzar'}</b>
            <span>{file ? `${(file.size/1024/1024).toFixed(2)} MB · Listo para analizar` : 'Arrastra o busca un PDF, imagen, Word, XML o código PLC'}</span>
            <small>PDF (incluye escaneados) · PNG · JPG · WEBP · DOCX · TXT · CSV · XML · JSON · ST · SCL · AWL · LD · FBD</small>
          </label>
          <button className="primary" disabled={!file || Boolean(busy)} onClick={upload}>{busy === 'analysis' ? 'Analizando documento…' : 'Analizar documento'} <span>→</span></button>
          {filename && <div className="loaded"><span className="check">✓</span> Documento cargado: <b>{filename}</b></div>}
        </div>
        <div className="results-card">
          <div className="section-heading"><div><span className="step">02</span><h2>Área de trabajo</h2></div><span className="muted">{ready ? 'DOCUMENTO EN CONTEXTO' : 'ESPERANDO DOCUMENTO'}</span></div>
          <div className="tabs">
            <button className={tab==='analysis'?'selected':''} onClick={()=>setTab('analysis')}>Análisis</button>
            <button className={tab==='chat'?'selected':''} onClick={()=>setTab('chat')}>Preguntar a la IA</button>
            <button className={tab==='revision'?'selected':''} onClick={()=>setTab('revision')}>Proponer cambios</button>
          </div>
          {error && <div className="error">{error}</div>}
          {tab==='analysis' && <div className="result-body">{analysis ? <><div className="result-toolbar"><span className="result-tag">INFORME TÉCNICO</span><button className="text-button" onClick={()=>download(analysis, 'analisis-plc.txt')}>↓ Descargar informe</button></div><div className="prose">{pretty(analysis)}</div></> : <div className="empty"><div className="empty-symbol">⌁</div><b>El análisis aparecerá aquí</b><span>Sube un programa, documento o imagen para identificar su estructura y entender cómo funciona.</span></div>}</div>}
          {tab==='chat' && <div className="chat-panel"><div className="chat-messages">{messages.length ? messages.map((m,i)=><div className={`message ${m.role}`} key={i}><b>{m.role==='user'?'TÚ':'PLC AI'}</b><div>{pretty(m.content)}</div></div>) : <div className="empty"><div className="empty-symbol">◌</div><b>Consulta al asistente técnico</b><span>{ready?'Pregunta por una instrucción, bloque, variable o secuencia.':'Primero carga un documento para darle contexto a la IA.'}</span></div>}</div><div className="composer"><input value={question} onChange={e=>setQuestion(e.target.value)} onKeyDown={e=>e.key==='Enter'&&sendQuestion()} placeholder="Ej. ¿Qué hace este bloque TON?" /><button disabled={!ready||!question.trim()||Boolean(busy)} onClick={sendQuestion}>Enviar ↑</button></div></div>}
          {tab==='revision' && <div className="revision-panel"><div className="revision-warning">⚠ Las modificaciones son propuestas de IA. Revisa cada cambio y valida una copia en simulación o banco de pruebas.</div><label>¿Qué necesitas modificar?</label><textarea value={instruction} onChange={e=>setInstruction(e.target.value)} placeholder="Ej. Agrega una condición de seguridad para impedir el arranque si el sensor de puerta está activo."/><button className="primary" disabled={!ready||!instruction.trim()||Boolean(busy)} onClick={revise}>{busy==='revision'?'Generando propuesta…':'Generar propuesta de modificación →'}</button>{revision && <div className="revision-output"><div className="result-toolbar"><span className="result-tag">PROPUESTA GENERADA</span><button className="text-button" onClick={()=>download(revision,'propuesta-plc.txt')}>↓ Descargar propuesta</button></div><div className="prose">{pretty(revision)}</div></div>}</div>}
        </div>
      </section>
      <footer><span>PLC ASSISTANT AI <b>·</b> VERSIÓN 0.1.0</span><span>Herramienta de apoyo. Verifica siempre en documentación oficial y entorno de pruebas.</span></footer>
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
