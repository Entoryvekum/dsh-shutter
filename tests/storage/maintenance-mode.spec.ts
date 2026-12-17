import { DatabaseSync } from 'node:sqlite'
import { afterEach,describe,expect,it,vi } from 'vitest'
import { canonicalJson } from '../../src/storage/core/canonical-json.js'
import { readMaintenanceMode,readMaintenanceModeReference,readMaintenanceResume } from '../../src/storage/maintenance/maintenance-mode.js'
import { SESSION_SCHEMA_SQL } from '../../src/storage/core/schema.js'
import { activityId } from '../../src/storage/primitives.js'

const databases:DatabaseSync[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const database of databases.splice(0)) database.close()})
function fixture() {
  const db=new DatabaseSync(':memory:',{readBigInts:true,enableForeignKeyConstraints:true});databases.push(db);db.exec(SESSION_SCHEMA_SQL)
  const add=(kind:'silence'|'resume',source:number|null=null)=>{
    const id=Number(db.prepare("INSERT INTO activities(kind) VALUES ('maintenance-instruction')").run().lastInsertRowid)
    db.prepare('INSERT INTO maintenance_instructions VALUES (?,?,?,NULL,?)').run(id,kind,source,canonicalJson('x'.repeat(70000)))
    return activityId(id)
  }
  return {db,add}
}

describe('one maintenance mode interpretation for worker and body-free overview',()=>{
  it('reads only the latest bounded scalar sources without fetching a large reason body',()=>{
    const f=fixture()
    expect(readMaintenanceModeReference(f.db)).toEqual({mode:'normal',instruction:null})
    const silence=f.add('silence'),prepare=f.db.prepare.bind(f.db),queries:string[]=[]
    vi.spyOn(f.db,'prepare').mockImplementation(sql=>{queries.push(sql);return prepare(sql)})
    expect(readMaintenanceModeReference(f.db)).toEqual({mode:'silenced',instruction:{activityId:silence,kind:'silence',resumesActivityId:null,referenceTaskStartActivityId:null}})
    expect(queries).toHaveLength(2)
    expect(queries.every(sql=>!sql.includes('reasonJson')&&!sql.includes('*'))).toBe(true)
    const tail=queries[0]!,opcodes=prepare('EXPLAIN '+tail).all()
    expect(opcodes.some(row=>row.opcode==='Last')).toBe(true);expect(tail).toMatch(/LIMIT 1$/)
    expect(prepare('EXPLAIN QUERY PLAN '+queries[1]!).all(silence).map(row=>row.detail).join('\n')).toMatch(/SEARCH activities USING INTEGER PRIMARY KEY \(rowid=\?\)/)
    expect(readMaintenanceMode(f.db).instruction?.reasonJson).toBe(canonicalJson('x'.repeat(70000)))
    const resume=f.add('resume',silence),narrow=readMaintenanceModeReference(f.db)
    expect(narrow).toEqual({mode:'normal',instruction:{activityId:resume,kind:'resume',resumesActivityId:silence,referenceTaskStartActivityId:null}})
    expect(readMaintenanceResume(f.db,silence)?.activityId).toBe(resume)
    expect(readMaintenanceMode(f.db)).toEqual({mode:narrow.mode,instruction:{...narrow.instruction!,reasonJson:canonicalJson('x'.repeat(70000))}})
    expect(f.db.isTransaction).toBe(false)
  })
  it('fails broken actual and resume sources without rewriting the tail or returning normal',()=>{
    const f=fixture(),silence=f.add('silence'),resume=f.add('resume',silence)
    f.db.exec('PRAGMA foreign_keys=OFF')
    f.db.prepare('DELETE FROM activities WHERE activityId=?').run(silence)
    expect(()=>readMaintenanceModeReference(f.db)).toThrow('earlier silence')
    expect(()=>readMaintenanceMode(f.db)).toThrow('earlier silence')
    expect(()=>readMaintenanceResume(f.db,silence)).toThrow('earlier silence')
    expect(f.db.prepare('SELECT activityId FROM maintenance_instructions ORDER BY activityId DESC LIMIT 1').get()!.activityId).toBe(BigInt(resume))
    f.db.prepare('DELETE FROM activities WHERE activityId=?').run(resume)
    expect(()=>readMaintenanceModeReference(f.db)).toThrow('actual activity')
  })
})
