import {useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Activity, Crosshair, Settings2, Moon, Sun, Users, User, ArrowRight, Database, Download, FolderOpen, ShieldCheck} from 'lucide-react'
import {initialLanguage} from './locale'
import {addDaysIso,dateInTimezone,defaultMechanicalSettings,emptyMechanicalWorkspace,MECHANICAL_DEFAULT_TIMEZONE as zone,type MechanicalWorkspace} from './domain/mechanicalTraining'
import {createSyntheticAcceptanceDataset} from './domain/mechanicalSeed'
import MechanicalTrainingPage from './components/MechanicalTrainingPage'
import Insights from './Insights'
import {openDB,save,load,valid,backup,restore,csv,type State} from './workspace'
import './shell.css'

function readSetting(key:string){
 try{return localStorage.getItem(key)}catch{return null}
}
function download(body:string,kind:'csv'|'json'){
 const url=URL.createObjectURL(new Blob([body],{type:kind==='csv'?'text/csv;charset=utf-8':'application/json'}))
 const a=document.createElement('a')
 a.href=url;a.download='AimTracker-'+new Date().toISOString().slice(0,10)+'.'+kind
 a.click();setTimeout(()=>URL.revokeObjectURL(url),10000)
}
function example(language:'es'|'en'):State{
 const today=dateInTimezone(Date.now(),zone)
 const w=createSyntheticAcceptanceDataset({today,nowMs:Date.now(),language})
 const rows=w.attempts.filter(a=>dateInTimezone(a.challengeStartUtcMs,zone)===w.simulateDate)
 for(let i=4;i<=90;i++){
  if(i%7===0)continue
  for(const a of rows){
   const key=a.id+'-'+i
   const start=a.challengeStartUtcMs-(i-1)*86400000
   w.attempts.push({...a,id:key,sourceKey:key,challengeStartUtcMs:start,challengeEndUtcMs:start+60000,
    score:Math.round(a.score*(1-i*.0028+.024*Math.sin(i*1.72)+.019*Math.cos(i*.8)))})
  }
 }
 for(const b of w.batches)b.coverageStartUtcMs=Date.now()-92*86400000
 for(const routine of w.routines)routine.versions[0].effectiveFrom=addDaysIso(today,-91)
 for(const a of w.assignments)a.startDate=addDaysIso(today,-91)
 return {mode:'coach',workspace:w,preferences:{}}
}
type Tab='progress'|'summary'|'sync'|'routines'|'settings'
const db=openDB()
export function App(){
 const [language,setLanguage]=useState(()=>initialLanguage(readSetting('aimtracker_lang')??'',navigator.languages))
 const t=(en:string,es:string)=>language==='es'?es:en
 const [light,setLight]=useState(readSetting('aimtracker_theme')==='light')
 const [loaded,setLoaded]=useState(false)
 const [failed,setFailed]=useState(false)
 const [busy,setBusy]=useState(false)
 const [notice,setNotice]=useState('')
 const [state,setState]=useState<State>()
 const [demo,setDemo]=useState<State>()
 const [mode,setMode]=useState<State['mode']>('solo')
 const [name,setName]=useState('')
 const [root,setRoot]=useState('')
 const [player,setPlayer]=useState('')
 const [jump,setJump]=useState(0)
 const [tab,setTab]=useState<Tab>('progress')
 const revision=useRef(0)
 const current=useRef<State|undefined>(undefined)
 const queue=useRef(Promise.resolve())
 const pending=useRef(0)
 const broken=useRef(false)
 const session=useRef(0)
 const token=session.current
 const data=demo??state
 const profile=data?.workspace.profiles.find(p=>p.id===player)??data?.workspace.profiles[0]
 useEffect(()=>{
  document.documentElement.lang=language
  document.documentElement.dataset.theme=light?'light':'dark'
  try{localStorage.setItem('aimtracker_lang',language)
  localStorage.setItem('aimtracker_theme',light?'light':'dark')}catch{/* Browser may block preferences. */}
 },[language,light])
 useEffect(()=>{
  db.then(d=>load(d)).then(row=>{
   if(row){if(!valid(row.data))throw Error();revision.current=row.revision;current.current=row.data;setState(row.data);if(row.data.mode==="coach")setTab("summary")}
   setLoaded(true)
  }).catch(()=>{setFailed(true);broken.current=true})
  function warn(e:BeforeUnloadEvent){if(pending.current||broken.current){e.preventDefault();e.returnValue=true}}
  window.addEventListener('beforeunload',warn)
  return ()=>window.removeEventListener('beforeunload',warn)
 },[])
 function commit(next:State,replacing=false){
  if(broken.current||token!==session.current)return
  if(demo){setDemo(next);return}
  current.current=next;setState(next);pending.current++;setBusy(true)
  queue.current=queue.current.then(async()=>{
    if(!broken.current){await save(await db,revision.current,next,replacing);revision.current++}
  }).catch(()=>{broken.current=true;setFailed(true)}).finally(()=>{if(!--pending.current)setBusy(false)})
 }
 function patch(changes:Partial<MechanicalWorkspace>){
  const base=demo??current.current
  if(base)commit({...base,workspace:{...base.workspace,...changes}})
 }
 function go(next:Tab){if(next==='sync')setJump(n=>n+1);setTab(next);setNotice('');window.scrollTo(0,0)}
 function toggleDemo(){
  session.current++;setDemo(demo?undefined:example(language));setPlayer('');go('progress')
 }
 function start(){
  const now=new Date().toISOString(),w=emptyMechanicalWorkspace()
  w.profiles.push({id:crypto.randomUUID(),active:true,player:name.trim(),timezone:zone,createdAt:now,updatedAt:now})
  w.settings.push(defaultMechanicalSettings(now))
  commit({mode,workspace:w,preferences:{}});go(root.trim()?'sync':mode==='coach'?'summary':'progress')
 }
 async function recover(file?:File){
  try{
   const next=file?await restore(await file.text()):(await load(await db,'previous'))?.data
   if(!next||!valid(next))throw Error()
   if(!confirm(t('Replace this workspace? A pre-restore copy will be kept.','¿Reemplazar los datos? Se conservará una copia anterior.')+' '+next.workspace.profiles.length+' '+t('profiles','perfiles')+' · '+next.workspace.attempts.length+' '+t('attempts','intentos')))return
   if(pending.current||demo||token!==session.current)return
   commit(next,true);session.current++;setPlayer('');setRoot('');go('progress')
  }catch{setNotice(t('No valid backup found. Your data is unchanged.','No hay una copia válida. Tus datos siguen intactos.'))}
 }
 const restoreButton=<label className="btn file"><Database size={16}/>{t('Restore backup','Restaurar copia')}<input type="file" disabled={busy} accept=".json" onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void recover(f)}}/></label>
 const folder=<label className="field">{t('Results folder · optional','Carpeta de resultados · opcional')}<input data-testid="root" value={root} onChange={e=>setRoot(e.target.value)} placeholder={t('Paste a local path or leave empty for detection','Pega una ruta local o deja vacío para detectar')}/></label>
 const demoBtn=<button className="btn demo" disabled={busy} onClick={toggleDemo}>{demo?t('Exit demo','Salir de la demo'):t('Try demo','Probar demo')}</button>
 const progress=t('Progress','Progreso'),training=t('Training','Entrenamiento'),settings=t('Settings','Ajustes')
 const getBackup=async()=>{if(data)download(await backup(data),'json')}
 return <>
 <header className="top"><div className="rail">
 <div className="brand"><img alt="" src="/mark.svg"/>AimTracker</div>
 {data&&<nav>{([['progress',Activity,progress],['summary',Crosshair,training],['settings',Settings2,settings]] as const).map(([id,Icon,label])=><button key={id} aria-current={(tab==='sync'||tab==='routines'?'summary':tab)===id?'page':undefined} onClick={()=>go(id)}><Icon size={17}/>{label}</button>)}</nav>}
 <div className="tools">{data&&demoBtn}<select aria-label="Language / Idioma" value={language} onChange={e=>setLanguage(e.target.value as 'es'|'en')}><option value="en">English</option><option value="es">Español</option></select><button className="theme" aria-label={t('Change theme','Cambiar tema')} onClick={()=>setLight(!light)}>{light?<Moon size={17}/>:<Sun size={17}/>}</button></div>
 </div></header>
 <main>
 {failed?<section className="panel" role="alert"><h2>{t('Storage unavailable or changed in another tab','Almacenamiento no disponible o modificado en otra pestaña')}</h2><p>{t('Changes may be unsaved. Export a copy before reloading.','Puede haber cambios sin guardar. Exporta una copia antes de recargar.')}</p>{data&&<button className="btn" onClick={getBackup}>JSON</button>} <button className="btn" onClick={()=>location.reload()}>{t('Reload','Recargar')}</button></section>:!loaded?<p>…</p>:!data?
 <div className="welcome">
 <section><div className="kicker"><Crosshair size={16}/> {t('Aim training journal','Diario de puntería')}</div>
 <h1>{t('Track your','Registra tu')}<br/><em>{t('first attempt.','primer intento.')}</em></h1>
 <p>{t('See where each day starts. Compare your opening score with later practice and your personal best, one scenario at a time.','Descubre cómo empiezas cada día. Compara tu primera puntuación con la práctica posterior y tu récord en cada escenario.')}</p>
 <svg className="art" aria-hidden="true" viewBox="0 0 480 158"><defs><pattern id="mesh" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="1" fill="currentColor" opacity=".25"/></pattern></defs><rect width="480" height="158" fill="url(#mesh)"/>{[118,102,111,87,96,65,71,50,63,46,29,35].map((y,i)=><g key={i} transform={'translate('+(20+i*40)+','+y+')'}><path d="M0 0v25" stroke="currentColor" opacity=".5"/><circle r="5" fill="var(--secondary)"/><circle cy="25" r="5" fill="var(--accent)"/></g>)}</svg>
 <div className="legend"><span>{t('First valid','Primer válido')}</span><span>{t('Daily best','Mejor del día')}</span></div>
 </section>
 <form className="panel" onSubmit={e=>{e.preventDefault();if(name.trim())start()}}>
 <h2>{t('Set up your workspace','Configura tu espacio')}</h2>
 <div className="modes">{([['solo',User,t('Individual','Individual')],['coach',Users,t('Coach','Entrenador')]] as const).map(([id,Icon,label])=><button type="button" key={id} aria-pressed={mode===id} onClick={()=>setMode(id)}><Icon size={20}/>{label}</button>)}</div>
 <label className="field">{mode==='coach'?t('First player','Primer jugador'):t('Your alias','Tu alias')}<input required maxLength={60} data-testid="alias" value={name} onChange={e=>setName(e.target.value)}/></label>
 {folder}<small>{zone} · {t('You can change the timezone in Training.','Puedes cambiar la zona en Entrenamiento.')}</small>
 <button type="submit" disabled={!name.trim()} className="btn btn-primary" data-testid="start">{t('Create profile','Crear perfil')} <ArrowRight size={18}/></button>
 <div className="actions">{restoreButton}<button type="button" className="btn demo" onClick={toggleDemo}>{t('Try demo','Probar demo')}</button></div>
 </form></div>:<>
 {demo&&<div className="banner" role="status">{t('Demo • Fictional results • Changes disappear on exit','Demo • Resultados ficticios • Los cambios se descartan al salir')}</div>}
 <div className="head"><div><div className="kicker">{data.mode==='coach'?t('Coach','Entrenador'):'Individual'} / AimTracker</div>
 <h1>{tab==='progress'?progress:tab==='settings'?settings:training}</h1></div>
 <div className="actions">{tab==='progress'&&<select aria-label={t('Player','Jugador')} value={profile?.id} onChange={e=>setPlayer(e.target.value)}>{data.workspace.profiles.map(p=><option key={p.id} value={p.id}>{p.player}</option>)}</select>}
 {!demo&&tab!=='settings'&&<button className="btn btn-primary" onClick={()=>go('sync')}><FolderOpen size={17}/>{t('Import results','Importar resultados')}</button>}</div></div>
 {tab==='progress'?<>
 {!data.workspace.routines.length&&<div className="banner">{t('Import local results or add scenarios by hand. Assign a routine to track adherence.','Importa resultados locales o añade escenarios a mano. Asigna una rutina para medir el cumplimiento.')} <button className="btn" onClick={()=>go('routines')}>{t('Build a routine','Crear rutina')} →</button></div>}
 <Insights coach={data.mode==='coach'} language={language} workspace={data.workspace} playerId={profile?.id??''} demo={!!demo} preferences={data.preferences} onPreferences={preferences=>commit({...data,preferences})}/>
 </>:tab==='settings'?<div className="columns"><section className="panel">
 <h2>{t('Workspace','Espacio de trabajo')}</h2>
 <label className="field">{t('Home view','Vista inicial')}<select value={data.mode} onChange={e=>commit({...data,mode:e.target.value as State['mode']})}><option value="solo">Individual</option><option value="coach">{t('Coach','Entrenador')}</option></select></label>
 <p>{t('Both modes share your profiles. Use Training → Summary to manage players and routines to plan exercises.','Ambos modos comparten perfiles. Gestiona jugadores en Entrenamiento → Resumen y planifica ejercicios en Rutinas.')}</p>
 {!demo&&folder}<small>{t('The path is cleared on reload. Scan only a folder used by one player.','La ruta se borra al recargar. Escanea solo carpetas de una persona.')}</small>
 </section><section className="panel"><h2>{t('Data & recovery','Datos y recuperación')}</h2>
 <p>{t('Keep the same browser profile. Export JSON before updating or clearing site data. Receiver files are separate.','Usa el mismo perfil de navegador. Exporta JSON antes de actualizar o borrar datos. El receptor se respalda aparte.')}</p>
 <div className="actions"><button className="btn btn-primary" disabled={busy} onClick={getBackup}><Download size={16}/> JSON</button><button className="btn" onClick={()=>download(csv(data.workspace),'csv')}>CSV</button>{!demo&&restoreButton}</div>
 {!demo&&<button className="btn" disabled={busy} onClick={()=>recover()}>{t('Use pre-restore copy','Usar copia previa a la restauración')}</button>}
 <div role="status">{notice}</div></section></div>:<>
 {tab==='sync'&&!demo&&<section className="path">{folder}</section>}
 <MechanicalTrainingPage key={tab+String(!!demo)+String(session.current)+jump} language={language} apiBase={location.origin} workspace={data.workspace} rosterPlayers={[]} onChange={patch} initialTab={tab} initialPlayerId={profile?.id} initialDate={demo?addDaysIso(dateInTimezone(Date.now(),zone),-1):undefined} onRequestDemo={toggleDemo} demoMode={!!demo} scanRoot={demo?'':root}/>
 </>}
 </>}
 <footer><ShieldCheck size={15}/>{demo?t('Temporary demo','Demo temporal'):busy?t('Saving…','Guardando…'):t('Local workspace','Espacio local')} · 0.1.0-rc.1</footer>
 </main></>
}
createRoot(document.getElementById('root')!).render(<App/>)
