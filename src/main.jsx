import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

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

  const ready = useMemo(() => Boolean(doc), [doc]);
  const upload = async () => {
    if (!file) return;
    setBusy('analysis'); setError(''); setAnalysis(''); setMessages([]); setRevision('');
    const body = new FormData(); body.append('file', file);
    try {
      const r = await fetch('/api/analyze', { method: 'POST', body });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'No se pudo analizar el archivo.');
      setDoc(data.extractedText); setFilename(data.filename); setAnalysis(data.result);
      setTab('analysis');
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  };
  const sendQuestion = async () => {
    if (!question.trim()) return;
    const q = question.trim(); const next = [...messages, { role: 'user', content: q }];
    setMessages(next); setQuestion(''); setBusy('chat'); setError('');
    try {
      const r = await fetch('/api/chat', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ question:q, documentText:doc, history:messages }) });
      const data = await r.json(); if (!r.ok) throw new Error(data.error || 'Error al consultar.');
      setMessages([...next, { role:'assistant', content:data.answer }]);
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  };
  const revise = async () => {
    if (!instruction.trim() || !doc) return;
    setBusy('revision'); setError('');
    try {
      const r = await fetch('/api/revise', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ instruction, documentText:doc }) });
      const data = await r.json(); if (!r.ok) throw new Error(data.error || 'No se pudo generar la propuesta.');
      setRevision(data.revised); setTab('revision');
    } catch (e) { setError(e.message); }
    finally { setBusy(''); }
  };
  const download = (content, name) => {
    const blob = new Blob([content], { type:'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
  };
  const pretty = (s) => s.split('\\n').map((line,i) => <p key={i}>{line || '\u00a0'}</p>);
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
      <section className="workspace">
        <div className="upload-card">
          <div className="section-heading"><div><span className="step">01</span><h2>Documento de trabajo</h2></div><span className="muted">Máx. 15 MB</span></div>
          <label className="dropzone">
            <input type="file" accept=".pdf,.docx,.txt,.csv,.xml,.json,.st,.scl,.awl,.ld,.fbd,.il,.md,.log" onChange={e => {setFile(e.target.files?.[0] || null);setError('');}} />
            <div className="file-icon">↑</div><b>{file ? file.name : 'Selecciona un archivo para comenzar'}</b>
            <span>{file ? `${(file.size/1024/1024).toFixed(2)} MB · Listo para analizar` : 'Arrastra o busca un PDF, Word, XML o código PLC'}</span>
            <small>PDF · DOCX · TXT · CSV · XML · JSON · ST · SCL · AWL · LD · FBD</small>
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
          {tab==='analysis' && <div className="result-body">{analysis ? <><div className="result-toolbar"><span className="result-tag">INFORME TÉCNICO</span><button className="text-button" onClick={()=>download(analysis, 'analisis-plc.txt')}>↓ Descargar informe</button></div><div className="prose">{pretty(analysis)}</div></> : <div className="empty"><div className="empty-symbol">⌁</div><b>El análisis aparecerá aquí</b><span>Sube un programa o documento para identificar su estructura y entender cómo funciona.</span></div>}</div>}
          {tab==='chat' && <div className="chat-panel"><div className="chat-messages">{messages.length ? messages.map((m,i)=><div className={`message ${m.role}`} key={i}><b>{m.role==='user'?'TÚ':'PLC AI'}</b><div>{pretty(m.content)}</div></div>) : <div className="empty"><div className="empty-symbol">◌</div><b>Consulta al asistente técnico</b><span>{ready?'Pregunta por una instrucción, bloque, variable o secuencia.':'Primero carga un documento para darle contexto a la IA.'}</span></div>}</div><div className="composer"><input value={question} onChange={e=>setQuestion(e.target.value)} onKeyDown={e=>e.key==='Enter'&&sendQuestion()} placeholder="Ej. ¿Qué hace este bloque TON?" /><button disabled={!ready||!question.trim()||Boolean(busy)} onClick={sendQuestion}>Enviar ↑</button></div></div>}
          {tab==='revision' && <div className="revision-panel"><div className="revision-warning">⚠ Las modificaciones son propuestas de IA. Revisa cada cambio y valida una copia en simulación o banco de pruebas.</div><label>¿Qué necesitas modificar?</label><textarea value={instruction} onChange={e=>setInstruction(e.target.value)} placeholder="Ej. Agrega una condición de seguridad para impedir el arranque si el sensor de puerta está activo."/><button className="primary" disabled={!ready||!instruction.trim()||Boolean(busy)} onClick={revise}>{busy==='revision'?'Generando propuesta…':'Generar propuesta de modificación →'}</button>{revision && <div className="revision-output"><div className="result-toolbar"><span className="result-tag">PROPUESTA GENERADA</span><button className="text-button" onClick={()=>download(revision,'propuesta-plc.txt')}>↓ Descargar propuesta</button></div><div className="prose">{pretty(revision)}</div></div>}</div>}
        </div>
      </section>
      <footer><span>PLC ASSISTANT AI <b>·</b> VERSIÓN 0.1.0</span><span>Herramienta de apoyo. Verifica siempre en documentación oficial y entorno de pruebas.</span></footer>
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
