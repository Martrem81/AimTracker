import {describe,it,expect} from 'vitest'
import {backup,csv,restore,valid,type State} from '../workspace'
import {createSyntheticAcceptanceDataset} from '../domain/mechanicalSeed'
function fixture():State{
 return {mode:'coach',preferences:{metric:'median',goals:{sample:850}},workspace:createSyntheticAcceptanceDataset({today:'2026-12-15',nowMs:Date.UTC(2026,11,15,12)})}
}
describe('workspace backup',()=>{
 it('round trips the five-player workspace, settings and first scores',async()=>{
  const data=fixture()
  expect(valid(data)).toBe(true)
  expect(await restore(await backup(data))).toEqual(data)
 })
 it('rejects changes, unknown versions and duplicated attempts',async()=>{
  const data=fixture()
  const encoded=await backup(data)
  await expect(restore(encoded.replace('median','first'))).rejects.toThrow()
  await expect(restore(encoded.replace('aimtracker-v1','aimtracker-v2'))).rejects.toThrow()
  data.workspace.attempts.push(data.workspace.attempts[0])
  await expect(restore(await backup(data))).rejects.toThrow()
 })
 it('escapes names and spreadsheet formula prefixes in CSV',()=>{
  const w=fixture().workspace
  w.profiles[0].player='=2+2'
  w.attempts[0].scenarioName='a"b,c'
  expect(csv(w)).toContain('"\'=2+2","a""b,c"')
 })
})
