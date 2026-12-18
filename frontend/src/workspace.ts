import * as m from './domain/mechanicalTraining'
export type Preferences = {metric?:'first'|'best'|'last'|'mean'|'median', goals?:Record<string,number>}
export type State = {mode:'solo'|'coach',workspace:m.MechanicalWorkspace,preferences:Preferences}
const validators = {
  profiles:m.validateMechanicalProfileCollection, scenarios:m.validateTrainingScenarioCollection,
  routines:m.validateTrainingRoutineCollection, assignments:m.validateRoutineAssignmentCollection,
  attempts:m.validateTrainingAttemptCollection, devices:m.validateMechanicalSyncDeviceCollection,
  batches:m.validateMechanicalImportBatchCollection, audit:m.validateMechanicalAuditEventCollection,
  excuses:m.validateMechanicalExcuseCollection, settings:m.validateMechanicalSettingsCollection
}
export function valid(s:State){
  if(!s || !['solo','coach'].includes(s.mode)|| !s.workspace || !s.preferences || typeof s.preferences!=='object'||Array.isArray(s.preferences))return false
  const {metric,goals}=s.preferences
  if(metric!==undefined&&!['first','best','last','mean','median'].includes(metric))return false
  if(goals!==undefined&&(!goals||typeof goals!=='object'||Array.isArray(goals)||!Object.values(goals).every(Number.isFinite)))return false
  const w=s.workspace
  return Object.entries(validators).every(([k,check])=>{
    const rows=w[k as keyof typeof validators]
    return check(rows)&&new Set(rows.map(x=>x.id)).size===rows.length
  })&&w.profiles.length>0&&w.settings.length<=1
}
export function openDB():Promise<IDBDatabase>{
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open('aimtracker-v1',1)
    req.onupgradeneeded=()=>req.result.createObjectStore('workspace')
    req.onerror=()=>reject(req.error)
    req.onsuccess=()=>resolve(req.result)
  })
}
type Row={revision:number,data:State}
export function load(db:IDBDatabase,key='current'):Promise<Row|undefined>{
  return new Promise((resolve,reject)=>{
    const req=db.transaction('workspace').objectStore('workspace').get(key)
    req.onsuccess=()=>resolve(req.result)
    req.onerror=()=>reject(req.error)
  })
}
export function save(db:IDBDatabase,revision:number,data:State,restore=false):Promise<void>{
  return new Promise((resolve,reject)=>{
    if(!valid(data))return reject(Error('invalid'))
    const tx=db.transaction('workspace','readwrite')
    tx.onabort=()=>reject(tx.error)
    tx.oncomplete=()=>resolve()
    const store=tx.objectStore('workspace')
    const req=store.get('current')
    req.onsuccess=()=>{
      if((req.result?.revision??0)!==revision){tx.abort();return}
      if(restore&&req.result)store.put(req.result,'previous')
      store.put({revision:revision+1,data},'current')
    }
  })
}
async function hash(data:State){
 const bytes=new TextEncoder().encode(JSON.stringify(data))
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('')
}
export async function backup(data:State){
 return JSON.stringify({format:'aimtracker-v1',data,checksum:await hash(data)})
}
export async function restore(input:string):Promise<State>{
 const b=JSON.parse(input)
 if(b?.format!=='aimtracker-v1'||!valid(b.data)||b.checksum!==await hash(b.data))throw Error('invalid')
 return b.data
}
export function csv(w:m.MechanicalWorkspace){
 const players=new Map(w.profiles.map(p=>[p.id,p.player]))
 const row=(fields:(string|number|boolean)[])=>fields.map(v=>{
  const text=typeof v==='string'&&/^[\s]*[=+@-]/.test(v)?"'"+v:String(v)
  return '"'+text.replaceAll('"','""')+'"'
 }).join(',')
 return [row(['player','scenario','hash','startUTC','score','accuracy','seconds','confidence','eligible','incomplete']),...w.attempts.map(a=>row([players.get(a.playerId)??a.playerId,a.scenarioName,a.scenarioHash,new Date(a.challengeStartUtcMs).toISOString(),a.score,a.accuracy??'',a.durationSeconds??'',a.confidence,a.eligible,a.incomplete]))].join('\r\n')
}
