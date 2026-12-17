import { DatabaseSync } from 'node:sqlite'
// A real transaction spills dirty SQLite pages before an actual process kill. The journal
// is never fabricated; the IPC latch replaces timing/sleep guesses about whether it is hot.
const db=new DatabaseSync(process.argv[2])
db.exec('PRAGMA journal_mode=DELETE;PRAGMA synchronous=FULL;PRAGMA cache_size=1;PRAGMA cache_spill=ON;BEGIN IMMEDIATE;CREATE TABLE uncommitted_hot_data(value BLOB)')
const insert=db.prepare('INSERT INTO uncommitted_hot_data VALUES (zeroblob(8192))')
for(let index=0;index<100;index++) insert.run()
process.send('journal-spilled')
process.on('message',()=>{throw new Error('Hot child must exit by the test-controlled crash')})
