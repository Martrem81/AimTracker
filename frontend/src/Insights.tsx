import { useMemo, useState } from 'react';
import { Activity, Flag, Flame, Timer, Trophy } from 'lucide-react';
import { addDaysIso, createMechanicalEngine, dateInTimezone, diffDaysIso, isValidIsoDate, normalizeScenarioName, timezoneForPlayer, type MechanicalWorkspace } from './domain/mechanicalTraining.ts';
import { computeStreaks } from './domain/mechanicalAnalytics.ts';
import { regionalLocale } from './locale';
import { byScenario, daily, metrics, summarize, type Metric } from './trends';
import type { Preferences } from './workspace';
import './insights.css';

interface Props { coach?:boolean; workspace: MechanicalWorkspace; language: 'en'|'es'; playerId: string; demo: boolean; preferences?: Preferences; onPreferences?: (prefs: Preferences) => void }
export default function Insights(props: Props) {
  return <Dashboard key={String(props.demo) + props.playerId} {...props} />;
}

function Dashboard({coach,workspace, language, playerId, demo, preferences, onPreferences}: Props) {
  const t = (en: string, es: string) => language === 'es' ? es : en;
  const locale = regionalLocale(language);
  const numbers = new Intl.NumberFormat(locale, {maximumFractionDigits: 2});
  const compact = new Intl.NumberFormat(locale, {notation: 'compact', maximumFractionDigits: 2});
  const dates = new Intl.DateTimeFormat(locale, {month:'short', day:'numeric', timeZone:'UTC'});
  const num = (v?: number | null) => v != null && Number.isFinite(v) ? numbers.format(v) : '—';
  const date = (v: string) => dates.format(new Date(v+'T12:00:00Z'));
  const tickLabel = (v: number) => Math.abs(v) >= 10000 ? compact.format(v) : num(v);
  const labels = {
    first:t('First valid','Primer intento válido'), best:t('Daily best','Mejor del día'),
    last:t('Last','Último'), mean:t('Average','Promedio'), median:t('Median','Mediana'),
  };
  const status = (v: string) => v === 'confirmed' ? t('Confirmed','Confirmado')
    : v === 'probable' ? t('Probable','Probable') : t('Coverage unknown','Cobertura insuficiente');
  const [temporary, setTemporary] = useState<Preferences>({});
  const prefs = !demo && preferences && onPreferences ? preferences : temporary;
  function save(next: Preferences) {
    if (!demo && onPreferences && preferences) onPreferences(next);
    else setTemporary(next);
  }
  const metric = prefs.metric && metrics.includes(prefs.metric) ? prefs.metric : 'first';
  const [scenario, setScenario] = useState('');
  const [period, setPeriod] = useState(30);
  const [until, setUntil] = useState('');
  const [focus, setFocus] = useState('');
  const profile = workspace.profiles.find(p => p.id === playerId);
  const zone = timezoneForPlayer(workspace, profile);
  const today = dateInTimezone(Date.now(), zone);
  const groups = useMemo(() => byScenario(workspace.attempts, playerId), [workspace.attempts, playerId]);
  const options = useMemo(() => [...groups].sort((a,b) => a[1][0].scenarioName.localeCompare(b[1][0].scenarioName,locale)), [groups,locale]);
  const revisions = useMemo(() => {
    const names = new Map<string, number>();
    for (const [,attempts] of options) {
      const name = normalizeScenarioName(attempts[0].scenarioName);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    return names;
  }, [options]);
  const key = groups.has(scenario) ? scenario : options[0]?.[0] ?? '';
  const engine = useMemo(() => createMechanicalEngine(workspace,{today, nowMs:Date.now()}),[workspace,today]);
  const days = useMemo(() => daily(groups.get(key) ?? [],zone,engine.coverageForPlayer(playerId)),[groups,key,zone,engine,playerId]);
  const end = until || days.at(-1)?.date || today;
  const start = addDaysIso(end,1-period);
  const summary = summarize(days,end,period,metric);
  const {rows} = summary;
  const windows = [7,14,30].map(span=>{
    const {mean,n}=summarize(days,end,span,metric);
    const prior = summarize(days,addDaysIso(end,-span),span,metric);
    const delta = mean !== null && prior.mean !== null ? mean-prior.mean : null;
    return {span,mean,n,delta,priorN:prior.n};
  });
  const week = engine.resolveRange(playerId,addDaysIso(end,-6),end);
  const unknown = week.reduce((n,d)=>n+d.unverified+d.syncPending,0);
  const streak = computeStreaks(engine.resolveRange(playerId,start,end)).current;
  const done = week.reduce((n,d)=>n+d.completed,0);
  const planned = week.reduce((n,d)=>n+d.effectiveScheduled,0);
  const targetKey = JSON.stringify([playerId,key]);
  const goal = prefs.goals?.[targetKey];
  const target = typeof goal === 'number' && Number.isFinite(goal) ? goal : undefined;
  const selected = rows.find(d=>d.date===focus) ?? rows.at(-1);
  const scores = rows.flatMap(d=>[d.best,d[metric]]);
  const [compare,setCompare]=useState('')
  const comparison = useMemo(()=>{
    if(!coach || !compare || !groups.get(key)?.[0]?.scenarioHash) return null
    const other=workspace.profiles.find(p=>p.id===compare)
    if(!other || other.id===playerId) return null
    const matches=byScenario(workspace.attempts,other.id).get(key)
    if(!matches?.length)return null
    return summarize(daily(matches,other.timezone,engine.coverageForPlayer(other.id)),end,period,metric)
  },[coach,compare,groups,key,workspace,playerId,engine,end,period,metric])
  function report(){
    const lines=[
      'AimTracker · '+profile?.player+' · '+groups.get(key)?.[0].scenarioName,
      addDaysIso(end,-6)+' — '+end+' · '+zone,
      t('Routine completion','Cumplimiento')+' '+done+'/'+planned+' · '+t('Unverified or pending','Sin verificar o pendientes')+' '+unknown,
      t('Scenario results','Resultados del escenario')+' · '+labels[metric],
      ...days.filter(d=>d.date<=end&&d.date>=addDaysIso(end,-6)).map(d=>d.date+' · '+num(d[metric])+' · '+labels.first+' '+num(d.first)+' ('+status(d.status)+') · '+labels.best+' '+num(d.best))
    ]
    const url=URL.createObjectURL(new Blob([lines.join('\n')],{type:'text/plain;charset=utf-8'}))
    const link=document.createElement('a')
    link.href=url;link.download='AimTracker-'+end+'.txt';link.click()
    setTimeout(()=>URL.revokeObjectURL(url),10000)
  }
  const high = Math.max(...scores), low = Math.min(...scores);
  const padding = Math.max((high-low)*0.15,1);
  const ceil = high + padding, floor = low-padding;
  const total = rows.reduce((n,d)=>n+d.count,0);
  const timed = rows.reduce((n,d)=>n+d.timed,0);
  const minutes = rows.reduce((n,d)=>n+d.seconds,0)/60;
  const y = (score:number) => 100*(ceil-score)/(ceil-floor);
  const x = (day:string) => rows.length === 1 ? 50 : 100*diffDaysIso(rows[0].date,day)/Math.max(1,diffDaysIso(rows[0].date,rows.at(-1)!.date));
  const draw = (field:Metric) => rows.map(d=>x(d.date)+','+y(d[field])).join(' ');
  if (!days.length) return <section className="ai-panel ai-empty">
    <Activity size={32}/>
    <h2>{t('Start tracking your progress','Empieza a medir tu progreso')}</h2>
    <p>{t('Import results in Sync or explore the demo. Each scenario gets its own chart after the first valid attempt.','Importa resultados en Sincronización o explora la demo. Cada escenario tendrá su gráfica después del primer intento válido.')}</p>
  </section>;
  return <section className="ai-dash" aria-label={t('Progress','Progreso')}>
    <div className="ai-filters">
      <label>{t('Scenario','Escenario')}
        <select value={key} onChange={e=>{setScenario(e.target.value);setUntil('');setFocus('')}}>
          {options.map(([id,list])=>{
            const {scenarioName,scenarioHash} = list[0];
            const split = (revisions.get(normalizeScenarioName(scenarioName)) ?? 0) > 1;
            return <option key={id} value={id}>
              {scenarioName}{split ? ' · '+(scenarioHash || t('No hash','Sin hash')) : ''}
            </option>;
          })}
        </select>
      </label>
      <label>{t('Reference','Referencia')}
        <select value={metric} onChange={e=>save({...prefs,metric:e.target.value as Metric})}>
          {metrics.map(m=><option value={m} key={m}>{labels[m]}</option>)}
        </select>
      </label>
      <label>{t('Period','Periodo')}
        <select value={period} onChange={e=>{setPeriod(+e.target.value);setFocus('')}}>
          {[7,14,30,90,365].map(n=><option key={n} value={n}>{n} {t('days','días')}</option>)}
        </select>
      </label>
      <label>{t('Through','Hasta')}
        <input type="date" lang={locale} min="1901-01-01" value={end} onChange={e=>{if(isValidIsoDate(e.target.value) && e.target.value>='1901-01-01'){setUntil(e.target.value);setFocus('')}}}/>
      </label>
    </div>
    <div className="ai-stats">
      <div className="ai-panel"><Trophy/><span>{t('Personal best','Récord personal')}</span><strong>{num(days.findLast(d=>d.date<=end)?.record)}</strong><small>{t('Through','Hasta')} {date(end)}</small></div>
      <div className="ai-panel"><Activity/><span>{t('Routine · 7 days','Rutina · 7 días')}</span><strong>{planned ? num(done)+' / '+num(planned) : '—'}</strong><small>{unknown ? num(unknown)+' '+t('unverified','sin verificar') : t('Completed / scheduled','Completados / previstos')}</small></div>
      <div className="ai-panel"><Flame/><span>{t('Routine streak','Racha de rutina')}</span><strong>{num(streak)}</strong><small>{t('Full days in range','Días completos del periodo')}</small></div>
      <div className="ai-panel"><Timer/><span>{t('Scenario time','Tiempo de práctica')}</span><strong>{num(timed ? minutes : null)} <small>min</small></strong><small>{num(timed)} / {num(total)} {t('timed','con duración')}</small></div>
    </div>
    {!selected ? <div className="ai-panel">{t('No valid attempts in this period.','Sin intentos válidos en el periodo.')} <button onClick={()=>setUntil('')}>{t('Latest result','Último resultado')}</button></div> : <>
      <div className="ai-grid">
        <article className="ai-panel">
          <header><h2>{t('Score progression','Evolución de puntuación')}</h2><small>{num(rows.length)} {t('active days','días activos')}</small></header>
          <div className="ai-key"><span>{labels[metric]}</span>{metric!=='best' && <span>{labels.best}</span>}<small>{zone}</small></div>
          <div className="ai-chart">
            {[0,25,50,75,100].map(tick=><div key={tick} className="ai-line" style={{top:tick+'%'}}><small>{tickLabel(ceil-(ceil-floor)*tick/100)}</small></div>)}
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              {metric!=='best' && <polyline points={draw('best')} stroke="var(--secondary)" strokeDasharray="5 5"/>}
              <polygon points={'0,100 '+draw(metric)+' 100,100'} fill="var(--accent)" opacity={rows.length>1 ? '.08':'0'}/>
              <polyline points={draw(metric)} stroke="var(--accent)"/>
            </svg>
            {metric!=='best' && rows.map(d=><i key={d.date} style={{left:x(d.date)+'%',top:y(d.best)+'%'}}/>)}
            {rows.map(d=><button key={d.date} type="button" tabIndex={-1} aria-pressed={d===selected}
              aria-label={date(d.date)+' · '+labels[metric]+' '+num(d[metric])}
              title={date(d.date)+' · '+num(d[metric])} data-uncertain={metric==='first' && d.status==='unverified'}
              style={{left:x(d.date)+'%',top:y(d[metric])+'%'}} onClick={()=>setFocus(d.date)} onFocus={()=>setFocus(d.date)}/>)}
          </div>
          <div className="ai-axis"><small>{date(rows[0].date)}</small>{rows.length>1 && <small>{date(rows.at(-1)!.date)}</small>}</div>
          <div className="ai-means">{windows.map(({span,mean,n,delta,priorN})=>
            <div key={span}>
              <small>{t('Avg','Media')} · {span} {t('days','días')}</small>
              <b>{num(mean)}</b>
              <small>n = {num(n)}</small>
              {delta !== null && <small className="ai-delta">{delta>0 ? '+' : ''}{num(delta)} {t('vs previous','vs. anterior')} (n = {num(priorN)})</small>}
            </div>
          )}</div>
        </article>
        <article className="ai-panel">
          <header><h2>{t('Day detail','Detalle diario')}</h2><select aria-label={t('Training day','Día de práctica')} value={selected.date} onChange={e=>setFocus(e.target.value)}>{rows.map(d=><option key={d.date} value={d.date}>{date(d.date)}</option>)}</select></header>
          <div className="ai-score"><span>{labels.first}</span><strong>{num(selected.first)}</strong><small>{status(selected.status)}</small></div>
          <dl>{metrics.slice(1).map(m=><div key={m}><dt>{labels[m]}</dt><dd>{num(selected[m])}</dd></div>)}
            <div><dt>{t('Additional attempts','Intentos adicionales')}</dt><dd>{num(selected.count-1)}</dd></div>
          </dl>
          <form key={JSON.stringify([targetKey,target])} onSubmit={e=>{
            e.preventDefault();
            const value=String(new FormData(e.currentTarget).get('goal') ?? '');
            const goals={...prefs.goals};
            if(value) goals[targetKey]=Number(value);
            else delete goals[targetKey];
            save({...prefs,goals});
          }}>
            <label><Flag size={15}/> {t('Score goal','Meta de puntos')}<input type="number" name="goal" min="0" step="any" defaultValue={target}/></label>
            <button>{t('Save','Guardar')}</button>
          </form>
          {target!==undefined && <p role="status">{labels[metric]} · {num(selected[metric])} / {num(target)}</p>}
        </article>
      </div>
      <section className="ai-panel actions">
        <button className="btn" onClick={report}>{t('Download 7-day report','Descargar informe de 7 días')}</button>
        {coach && workspace.profiles.length>1 && <>
          <label>{t('Compare player','Comparar jugador')} <select value={compare} onChange={e=>setCompare(e.target.value)}>
            <option value="">—</option>
            {workspace.profiles.filter(p=>p.id!==playerId).map(p=><option key={p.id} value={p.id}>{p.player}</option>)}
          </select></label>
          {compare&&<span role="status">{comparison?.n&&summary.n ?
            t('Mean by local day','Media por día local')+' · '+labels[metric]+' · '+profile?.player+' '+num(summary.mean)+' (n='+summary.n+') / '+workspace.profiles.find(p=>p.id===compare)?.player+' '+num(comparison.mean)+' (n='+comparison.n+')'
            :t('No shared scenario version with sufficient coverage.','Sin versión común del escenario con cobertura suficiente.')}</span>}
        </>}
      </section>
      <div className="ai-panel ai-notes">
        <b>{t('Standard deviation','Desviación estándar')} · {num(summary.sd)} (n = {summary.n})</b>
        {summary.plateau && <p>{t('Possible plateau. The last two blocks of seven active days differ by less than 1% in mean score.','Posible estancamiento. La puntuación media de los últimos dos bloques de siete días activos difiere menos del 1 %.')}</p>}
        <p>{t('Averages use one reference score per active day up to the end date. Hollow first attempts lack coverage and are excluded from averages and trends. Scores are grouped by name and scenario hash. Files without a hash are grouped by name only.', 'Las medias usan una referencia por día activo hasta la fecha final. Los primeros intentos sin cobertura se marcan con círculos vacíos y quedan fuera de medias y tendencias. Se agrupa por nombre y hash de escenario. Sin hash solo se usa el nombre.')}</p>
      </div>
    </>}
  </section>;
}
