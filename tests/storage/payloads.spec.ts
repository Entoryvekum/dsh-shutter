import { afterEach,describe,expect,it,vi } from 'vitest'
import { canonicalJsonHash } from '../../src/storage/core/canonical-json.js'
import { readPayloads,readPayloadSource,preparePayloadRead } from '../../src/storage/accounting/payloads.js'
import { transaction } from '../../src/storage/core/sql-domain.js'
import { accountingFixture } from './accounting-fixture.js'

const fixtures:ReturnType<typeof accountingFixture>[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const f of fixtures.splice(0)) f.db.close()})
function fixture(){const f=accountingFixture();fixtures.push(f);return f}

describe('explicit canonical dictionary body reads',()=>{
  it('reads only requested PKs in supplied order, preserves full JSON and validates the actual range plan',()=>{
    const {db}=fixture(),one={tools:[],values:{'2':'two','10':'ten'},scalar:1.25},two='minimal text',ids=[canonicalJsonHash(one),canonicalJsonHash(two)]
    for(const value of [...ids,...Array.from({length:30},(_,index)=>canonicalJsonHash('unrequested body '+index))]) db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(value.hash,value.json)
    const sql:string[]=[],prepare=db.prepare.bind(db);vi.spyOn(db,'prepare').mockImplementation(value=>{sql.push(value);return prepare(value)})
    expect(readPayloads(db,{payloadIds:[ids[1]!.hash,ids[0]!.hash]})).toEqual([{payloadId:ids[1]!.hash,value:two},{payloadId:ids[0]!.hash,value:one}])
    expect(sql.filter(value=>value.includes('FROM request_payloads'))).toEqual(Array(2).fill('SELECT payloadJson FROM request_payloads WHERE payloadId=?'))
    const plan=prepare('EXPLAIN QUERY PLAN SELECT payloadJson FROM request_payloads WHERE payloadId=?').all(ids[0]!.hash).map(row=>String(row.detail)).join('\n')
    expect(plan).toMatch(/SEARCH request_payloads .*\(payloadId=\?\)/);expect(plan).not.toMatch(/SCAN/)
    expect(readPayloads(db,{payloadIds:[]})).toEqual([])
  })
  it('shares exact body/hash validation inside an existing transaction without committing its owner',()=>{
    const {db}=fixture(),body=canonicalJsonHash('source text')
    db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(body.hash,body.json)
    expect(()=>readPayloadSource(db,body.hash)).toThrow('enclosing transaction')
    transaction(db,false,()=>{expect(readPayloadSource(db,body.hash)).toBe('source text');expect(db.isTransaction).toBe(true)})
    expect(db.isTransaction).toBe(false)
    expect(()=>transaction(db,false,()=>readPayloadSource(db,'f'.repeat(64)))).toThrow('does not exist')
  })
  it('rejects malformed/duplicate/missing addresses, and never returns malformed hash or noncanonical body as a legal value',()=>{
    const {db}=fixture(),value=canonicalJsonHash({text:'source'}),bad='f'.repeat(64)
    db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(value.hash,value.json)
    expect(()=>preparePayloadRead({payloadIds:[value.hash,value.hash]})).toThrow('repeats')
    expect(()=>preparePayloadRead({payloadIds:['x']})).toThrow('canonical payload address')
    expect(()=>preparePayloadRead({payloadIds:[],all:true} as unknown as Parameters<typeof preparePayloadRead>[0])).toThrow('explicit')
    expect(()=>readPayloads(db,{payloadIds:[bad]})).toThrow('does not exist')
    expect(db.isTransaction).toBe(false)
    db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(bad,'null')
    expect(()=>readPayloads(db,{payloadIds:[bad]})).toThrow('corrupt canonical content')
    db.prepare('DELETE FROM request_payloads WHERE payloadId=?').run(value.hash)
    db.prepare('INSERT INTO request_payloads VALUES (?,?)').run(value.hash,'{ "text": "source" }')
    expect(()=>readPayloads(db,{payloadIds:[value.hash]})).toThrow('corrupt canonical content')
    expect(db.isTransaction).toBe(false)
  })
})
