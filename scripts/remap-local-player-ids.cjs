// One-time offline migration for the December 2026 local SQLite snapshot.
// Run against a backed-up, quiescent database. The two exports authenticate
// the old and new identity maps; profile fields are deliberately never imported.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, realpathSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const [file, beforeFile, targetFile] = process.argv.slice(2);
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const db = new DatabaseSync(realpathSync(file));
const all = sql => db.prepare(sql).all();
const changed = {};
const versions = new Map();
function version(old) {
  if (old == null) return old;
  assert(versions.has(old), 'Unrecognized snapshot ' + old);
  return versions.get(old);
}
function rename(old, next) {
  assert(!versions.has(old) || versions.get(old) === next);
  versions.set(old, next);
  return next;
}
function pairs(rows) {
  assert(rows.every(r => typeof r.nickname === 'string' && Number.isSafeInteger(r.playerId) && r.playerId > 0));
  assert.equal(new Set(rows.map(r => r.nickname)).size, rows.length);
  assert.equal(new Set(rows.map(r => r.playerId)).size, rows.length);
  return new Map(rows.map(r => [r.nickname, r.playerId]));
}
function revise(table, column, transform) {
  const rows = all(`SELECT rowid AS _row, * FROM ${table} WHERE ${column} IS NOT NULL`);
  for (const row of rows) {
    const obj = JSON.parse(row[column]);
    const extra = transform(obj, row) || {};
    const values = { [column]: JSON.stringify(obj), ...extra };
    if (Object.entries(values).every(([key, value]) => row[key] === value)) continue;
    db.prepare(`UPDATE ${table} SET ${Object.keys(values).map(k => k + '=?').join(',')} WHERE rowid=?`)
      .run(...Object.values(values), row._row);
    changed[table] = (changed[table] || 0) + 1;
  }
}
function redirect(table, column) {
  const stmt = db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`);
  for (const [old, next] of versions) if (old !== next) stmt.run(next, old);
}

db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
try {
  const before = pairs(read(beforeFile)), target = pairs(read(targetFile));
  const stored = pairs(all('SELECT nickname,id AS playerId FROM players'));
  assert.deepEqual(stored, before, 'Database must match the supplied original identity map');
  assert([...target.keys()].every(n => before.has(n)));
  assert([...before.keys()].every(n => target.has(n) || (n === 'NiKo' && before.get(n) === 4)));
  const mapping = new Map([...before].map(([n, old]) => [old, target.get(n) ?? old]));
  assert.equal(mapping.size, new Set(mapping.values()).size);
  function id(old) {
    if (old >= 1000000000) return old; // Independent grid directory.
    assert(mapping.has(old), 'Unmapped player ID ' + old);
    return mapping.get(old);
  }
  function person(key) {
    return typeof key === 'string' && /^player:\d+$/.test(key) ? 'player:' + id(Number(key.slice(7))) : key;
  }
  function convertList(obj, key) {
    if (obj?.[key]) obj[key] = obj[key].map(id);
  }
  // These formats did not contain active rows/explicit player IDs in the
  // audited source. Stop for inspection if a newer database introduces any.
  for (const table of ['games','card_queue','card_outbox','card_build_jobs','chain_rooms','chain_queue','timeline_rooms'])
    assert.equal(all('SELECT count(*) AS n FROM ' + table)[0].n, 0, 'Additional state in ' + table);
  for (const [table, col, key] of [['timeline_releases','payload','player_ids'],['timeline_daily','deck','players'],['timeline_games','deck','players']])
    assert.equal(all(`SELECT count(*) AS n FROM ${table} WHERE instr(${col}, '"${key}"')>0`)[0].n, 0);
  assert(!all('PRAGMA foreign_key_check').length);
  // Only historical graph source fingerprints are present. Keep their original
  // provenance, and prohibit treating a pre-migration candidate as current.
  assert(!all('SELECT 1 FROM card_graphs g JOIN card_catalog c ON c.revision=g.source_revision').length);

  revise('card_graphs','payload',(g,row) => {
    assert.equal(row.version,g.version);
    g.version = '';
    assert.equal(hash(g),row.version);
    for (const p of g.players) p.id=id(p.id);
    for (const e of g.edges) [e.a,e.b]=[id(e.a),id(e.b)].sort((a,b)=>a-b);
    for (const bucket of Object.values(g.pairs))
      for (const pair of bucket) pair.splice(0,2,...pair.map(id).sort((a,b)=>a-b));
    g.version=rename(row.version,hash(g));
    return { version:g.version };
  });
  redirect('card_catalog','graph_version');
  revise('card_admin_events','payload', e => {
    if (e.before) e.before=version(e.before);
    if (e.version) e.version=version(e.version);
  });
  function question(q) {
    if (!q) return;
    q.start=id(q.start); q.end=id(q.end);
    convertList(q,'pool');
    if (q.graphVersion) q.graphVersion=version(q.graphVersion);
  }
  function results(rows) {
    for (const result of rows || []) convertList(result,'path');
  }
  function round(r) {
    if (!r) return;
    for (const k of ['board','hand','deck','discarded']) convertList(r,k);
    convertList(r.best,'path');
  }
  revise('card_daily','payload',questions => { questions.forEach(question); });
  revise('card_matches','payload',m => { m.questions.forEach(question); });
  revise('card_seats','payload',s => { round(s.current); results(s.results); });
  revise('card_results','payload',r => {
    r.match.graphVersion=version(r.match.graphVersion);
    r.match.questions.forEach(question);
    r.players.forEach(p=>results(p.results));
  });
  revise('card_requests','response',r => {
    if (!r.graphVersion) return;
    r.graphVersion=version(r.graphVersion);
    question(r.question); round(r.current); convertList(r,'solution');
    for (const edges of [r.connections,r.evidence])
      for (const e of edges || []) { e.a=id(e.a); e.b=id(e.b); }
    (r.players || []).forEach(p=>results(p.results));
  });

  revise('grid_editions','payload',(e,row) => {
    assert.equal(hash(e),row.version);
    for (const p of [...e.players,...(e.records || [])]) {
      p.id=id(p.id);
      if (p.personKey) p.personKey=person(p.personKey);
    }
    return {version:rename(row.version,hash(e))};
  });
  redirect('grid_catalog','version'); redirect('grid_catalog_history','version');
  revise('grid_rosters','payload',(r,row) => {
    assert.equal(hash(r),row.hash);
    for (const p of r.people) p.id=id(p.id);
    for (const key of Object.keys(r.groups))
      r.groups[key]=Object.fromEntries(Object.entries(r.groups[key]).map(([k,v])=>[id(Number(k)),v]));
    return {hash:rename(row.hash,hash(r))};
  });
  revise('grid_puzzles','payload',(p,row) => {
    assert.equal(hash([row.day,row.difficulty,row.roster,p]),row.id);
    p.edition=version(p.edition);
    p.answers=p.answers.map(group=>group.map(id));
    const roster=version(row.roster);
    return {roster,id:rename(row.id,hash([row.day,row.difficulty,roster,p]))};
  });
  redirect('grid_games','puzzle');
  revise('grid_games','moves',moves=>{ for (const m of moves) m.playerId=id(m.playerId); });

  revise('chain_editions','payload',(e,row)=>{
    assert.equal(hash(e),row.version);
    e.source=version(e.source);
    for (const p of e.people) { p.key=person(p.key); convertList(p,'ids'); }
    for (const t of e.topics) t.members=t.members.map(person);
    for (const c of e.conflicts) { c.person=person(c.person); for(const v of c.values) v.id=id(v.id); }
    for (const d of e.options.decisions) { d.person=person(d.person); d.playerId=id(d.playerId); }
    return {version:rename(row.version,hash(e))};
  });
  for (const table of ['chain_catalog','chain_publications','chain_games']) redirect(table,'version');
  revise('chain_games','payload',g=>{
    g.answers=g.answers.map(person);
    for (const r of g.roster) {r.id=id(r.id);r.person=person(r.person);}
  });
  for (const [table,col] of [['grid_player_access','identity'],['chain_moves','person'],['chain_moves','accepted']]) {
    const rows=all(`SELECT rowid AS r,${col} AS key FROM ${table} WHERE ${col} LIKE 'player:%'`);
    const stmt=db.prepare(`UPDATE ${table} SET ${col}=? WHERE rowid=?`);
    for(const row of rows) stmt.run(person(row.key),row.r);
  }
  revise('daily_challenge_attempts','guesses',guesses=>{ guesses.splice(0,guesses.length,...guesses.map(id)); });
  revise('match_records','replay',replay=>{
    for(const r of replay) {
      if (r.targetPlayerId != null) r.targetPlayerId=id(r.targetPlayerId);
      for (const key of Object.keys(r.guessesByPlayer || {})) convertList(r.guessesByPlayer,key);
      for (const guesses of [r.sharedGuesses,...Object.values(r.teamGuesses || {})])
        for (const g of guesses || []) g.playerId=id(g.playerId);
    }
  });
  const columns = {players:'id',card_career_reviews:'player_id',card_careers:'player_id',
    card_career_tenures:'player_id',daily_challenges:'target_player_id',player_change_items:'player_id',
    player_difficulties:'player_id',grid_player_access:'id',chain_eligibility:'player_id',
    chain_moves:'player_id',timeline_career_events:'player_id'};
  for (const {name} of all("SELECT name FROM sqlite_master WHERE type='table'")) {
    for (const fk of all(`PRAGMA foreign_key_list("${name}")`))
      if (['players','card_careers'].includes(fk.table) && name !== 'games') assert.equal(columns[name],fk.from);
  }
  db.exec('CREATE TEMP TABLE remap(old INTEGER PRIMARY KEY, next INTEGER NOT NULL UNIQUE)');
  const stage=db.prepare('INSERT INTO remap VALUES (?,?)');
  for (const [old,next] of mapping) stage.run(old,next);
  for (const [table,col] of Object.entries(columns)) {
    const unknown=all(`SELECT DISTINCT ${col} AS id FROM ${table} WHERE ${col} IS NOT NULL AND ${col} NOT IN (SELECT old FROM remap)`);
    assert(unknown.every(r=>table==='grid_player_access' && r.id>=1000000000),table+' has unknown player references');
    db.exec(`UPDATE ${table} SET ${col}=-${col} WHERE ${col} IN (SELECT old FROM remap WHERE old!=next);
      UPDATE ${table} SET ${col}=(SELECT next FROM remap WHERE old=-${table}.${col}) WHERE ${col}<0`);
  }
  db.exec("UPDATE sqlite_sequence SET seq=max(seq,(SELECT max(id) FROM players)) WHERE name='players'");
  assert.deepEqual(all('PRAGMA foreign_key_check'),[]);
  assert.equal(all('PRAGMA integrity_check')[0].integrity_check,'ok');
  assert.deepEqual(pairs(all('SELECT nickname,id AS playerId FROM players')),new Map([...stored.keys()].map(n=>[n,target.get(n) ?? before.get(n)])));
  db.exec('COMMIT');
  console.log(JSON.stringify({players:stored.size,renumbered:[...mapping].filter(([a,b])=>a!==b).length,snapshotVersions:versions.size,changed}));
} catch (e) {
  db.exec('ROLLBACK');
  throw e;
} finally {
  db.close();
}
