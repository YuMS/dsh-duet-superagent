import type { Store } from '../app/store.ts'

/** Model-visible handles are short, durable and never resolved by fuzzy matching. */
export class DuetIds {
  constructor(private readonly store:Store) {
    store.db.exec('CREATE TABLE IF NOT EXISTS duet_ids (kind TEXT NOT NULL, raw TEXT NOT NULL, short TEXT NOT NULL, PRIMARY KEY(kind,raw), UNIQUE(kind,short))')
  }
  short(kind:string,raw:string):string {
    const row=this.store.db.prepare('SELECT short FROM duet_ids WHERE kind=? AND raw=?').get(kind,raw)
    if(row)return String(row.short)
    // Native worker IDs share a fixed prefix; use numbered session handles.
    const short=kind==='session' ? `s${Number(this.store.db.prepare('SELECT COUNT(*) AS n FROM duet_ids WHERE kind=?').get(kind)!.n)+1}` : raw.slice(0,6)
    if(!short||short.length>6)throw Error('agent_short_id_exhausted')
    const collision=this.store.db.prepare('SELECT raw FROM duet_ids WHERE kind=? AND short=?').get(kind,short)
    if(collision)throw Error('agent_short_id_collision')
    this.store.db.prepare('INSERT INTO duet_ids(kind,raw,short) VALUES (?,?,?)').run(kind,raw,short)
    return short
  }
  raw(kind:string,short:string):string|undefined {
    if(short.length>6)return undefined
    const row=this.store.db.prepare('SELECT raw FROM duet_ids WHERE kind=? AND short=?').get(kind,short)
    return row ? String(row.raw) : undefined
  }
}
