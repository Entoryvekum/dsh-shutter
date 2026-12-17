import { DatabaseSync as NativeDatabase } from 'node:sqlite'
import { expect,it } from 'vitest'
import * as boundary from './fixtures/observed-sqlite.mjs'

it('observes real DB instances through nested callback scopes and restores only the exact current binding',()=>{
  const observed:string[]=[],databases:NativeDatabase[]=[]
  const outer=boundary.observeSqliteDatabases(database=>{databases.push(database);observed.push('outer')})
  const inner=boundary.observeSqliteDatabases(database=>{expect(databases.at(-1)).toBe(database);observed.push('inner')})
  try {
    expect(()=>outer()).toThrow('different scope')
    const actual=new boundary.DatabaseSync(':memory:')
    expect(actual).toBeInstanceOf(NativeDatabase);expect(actual.constructor).toBe(NativeDatabase)
    expect(actual.prepare('SELECT 7 AS native').get()).toEqual({native:7});expect(observed).toEqual(['outer','inner'])
    inner();inner()
    const next=new boundary.DatabaseSync(':memory:')
    expect(next.constructor).toBe(NativeDatabase);expect(observed).toEqual(['outer','inner','outer'])
    outer();outer();expect(boundary.DatabaseSync).toBe(NativeDatabase)
    const unobserved=new NativeDatabase(':memory:')
    try {expect(unobserved.prepare('SELECT 9 AS native').get()).toEqual({native:9});expect(observed).toHaveLength(3)}finally {unobserved.close()}
  } finally {inner();outer();for(const database of databases)database.close()}
})

it('leaves invalid observation unchanged and preserves a callback error after its actual DB was acquired',()=>{
  expect(()=>boundary.observeSqliteDatabases(null as never)).toThrow(TypeError)
  expect('setDatabaseConstructor' in boundary).toBe(false);expect(boundary.DatabaseSync).toBe(NativeDatabase)
  const primary=new Error('Actual DB callback failure')
  let owned:NativeDatabase|undefined
  const restore=boundary.observeSqliteDatabases(database=>{owned=database;throw primary})
  try {
    expect(()=>new boundary.DatabaseSync(':memory:')).toThrow(primary)
    expect(owned).toBeInstanceOf(NativeDatabase)
    expect(owned!.prepare('SELECT 11 AS native').get()).toEqual({native:11})
  } finally {restore();restore();owned?.close()}
  expect(boundary.DatabaseSync).toBe(NativeDatabase)
})

// Compile-only: callers never receive an API capable of installing a constructor.
function checkObserverOnly(){
  // @ts-expect-error A native class is not an observation callback.
  boundary.observeSqliteDatabases(NativeDatabase)
}
void checkObserverOnly
