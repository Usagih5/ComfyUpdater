// 用 Node 22 自带的 node:sqlite 建一个「真」SQLite 库作为正确答案，
// 再让纯手写只读解析器 src/main/core/sqliteRead.ts 读同一个文件，逐项比对。
// 目的：保证 Electron 30（Node 20，没有 node:sqlite）下的迁移预检统计不是靠猜。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteReadOnly } from '../src/main/core/sqliteRead.ts';

const ROWS = 2000;
const LONG_BODY = 'z'.repeat(5000) + '-tail';

async function buildFixtureDatabase(file) {
  const db = new DatabaseSync(file);
  try {
    // 512 字节页：2000 行 × 约 130 字节必定撑出内部页（0x05），而不是只有叶子页（0x0d）。
    db.exec('PRAGMA page_size = 512');
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec(`CREATE TABLE docs(
      id INTEGER PRIMARY KEY,
      body TEXT,
      num INTEGER,
      ratio REAL,
      payload BLOB,
      maybe TEXT
    )`);
    db.exec('CREATE INDEX idx_docs_num ON docs(num)');
    // 混合列类型：TEXT / INTEGER（含负数与 2/4 字节整数）/ REAL / BLOB / NULL。
    db.exec('CREATE TABLE typed(label TEXT, neg INTEGER, small INTEGER, big INTEGER, real_col REAL, blob_col BLOB, null_col TEXT)');
    db.prepare('INSERT INTO typed(label,neg,small,big,real_col,blob_col,null_col) VALUES(?,?,?,?,?,?,?)')
      .run('hello', -7, 255, 4294967296, 1.25, Buffer.from('bytes', 'utf8'), null);
    db.exec('CREATE TABLE empty_table(id INTEGER PRIMARY KEY, value TEXT)');
    db.exec('CREATE TABLE longtext(id INTEGER PRIMARY KEY, body TEXT)');
    db.prepare('INSERT INTO longtext(body) VALUES(?)').run(LONG_BODY);
    // AUTOINCREMENT 会让 SQLite 内部建 sqlite_sequence —— 解析器必须把它过滤掉。
    db.exec('CREATE TABLE seq(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT)');
    for (const value of ['a', 'b', 'c']) db.prepare('INSERT INTO seq(value) VALUES(?)').run(value);

    const insert = db.prepare('INSERT INTO docs(body,num,ratio,payload,maybe) VALUES(?,?,?,?,?)');
    db.exec('BEGIN');
    for (let index = 0; index < ROWS; index++) {
      insert.run(`row-${String(index).padStart(5, '0')}-${'x'.repeat(110)}`, index, index / 3, Buffer.from([1, 2, 3, 4]), index % 7 === 0 ? null : `note-${index}`);
    }
    db.exec('COMMIT');

    const expected = {
      docs: Number(db.prepare('SELECT COUNT(*) AS c FROM docs').get().c),
      empty_table: Number(db.prepare('SELECT COUNT(*) AS c FROM empty_table').get().c),
      typed: Number(db.prepare('SELECT COUNT(*) AS c FROM typed').get().c),
      longtext: Number(db.prepare('SELECT COUNT(*) AS c FROM longtext').get().c),
      seq: Number(db.prepare('SELECT COUNT(*) AS c FROM seq').get().c),
    };
    const rootPage = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE type='table' AND name='docs'").get().rootpage);
    const internalTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
    return { expected, rootPage, internalTables };
  } finally {
    db.close();
  }
}

test('read-only sqlite parser agrees with node:sqlite on a real multi-page database', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'comfy-sqlite-read-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'fixture.db');
  const { expected, rootPage, internalTables } = await buildFixtureDatabase(file);

  // 先证明 fixture 本身确实跨越多个 b-tree 页：根页类型必须是内部页 0x05。
  const bytes = await fs.readFile(file);
  const pageSize = bytes.readUInt16BE(16) === 1 ? 65536 : bytes.readUInt16BE(16);
  assert.equal(pageSize, 512);
  assert.equal(bytes[(rootPage - 1) * pageSize], 5, 'docs 的根页应是内部表页 0x05（否则这个测试没覆盖到内部页）');
  assert.equal(expected.docs, ROWS);
  // 自检：答案库里确实存在 sqlite_ 内部表，才谈得上「必须被过滤」。
  assert(internalTables.some(name => name.startsWith('sqlite_')));

  const read = await openSqliteReadOnly(file);
  assert(read, 'openSqliteReadOnly should read a valid database');
  assert.equal(read.size, bytes.length);

  // 表清单：只含普通表，且不含 sqlite_ 前缀内部表 / 索引 / 视图。
  assert.deepEqual(read.tables, ['docs', 'empty_table', 'longtext', 'seq', 'typed']);
  assert(!read.tables.some(name => /^sqlite_/i.test(name)), 'sqlite_ 内部表必须被过滤');
  assert(!read.tables.includes('idx_docs_num'), '索引不应出现在表清单里');

  // 行数逐项与 SELECT COUNT(*) 对齐（含 0 行表）。
  for (const [table, count] of Object.entries(expected)) assert.equal(read.countRows(table), count, `countRows(${table})`);
  assert.equal(read.countRows('missing_table'), null);

  // 混合列类型解码：TEXT / 负整数 / 整数 / REAL / BLOB / NULL。
  assert.equal(read.singleText('typed', 'label'), 'hello');
  assert.equal(read.singleText('typed', 'neg'), '-7');
  assert.equal(read.singleText('typed', 'small'), '255');
  assert.equal(read.singleText('typed', 'big'), '4294967296');
  assert.equal(read.singleText('typed', 'real_col'), '1.25');
  assert.equal(read.singleText('typed', 'blob_col'), 'bytes');
  assert.equal(read.singleText('typed', 'null_col'), null);
  // 列不存在 / 表不存在 → null，不抛错。
  assert.equal(read.singleText('typed', 'no_such_column'), null);
  assert.equal(read.singleText('missing_table', 'label'), null);

  // 跨越溢出链的负载（5000+ 字节 > 每页局部容量）必须原样读回。
  assert.equal(read.singleText('longtext', 'body'), LONG_BODY);

  // 多页表里也能取到字符串列（解码所有行不炸即可，取值非空）。
  const body = read.singleText('docs', 'body');
  assert.equal(typeof body, 'string');
  assert.match(body, /^row-\d{5}-x+$/);
});

// 负数符号扩展回归：早先 decodeValue 用 `(value << shift) >> shift` 做符号扩展，
// 但 value 是从字节无符号拼出来的非负 BigInt，左移只会置位 bit63、不会变负，
// 于是 -1 被读成 255、-100000 被读成 16677216。现在改用 BigInt.asIntN，
// 这条测试把 1/3/4/6 字节宽度的负整数都钉住，防止回退。
// 8 字节整数经 Number() 仍可能有精度损失，这里取 2^53 这种双精度可精确表示的值来断言。
test('signed INTEGER columns are sign-extended', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'comfy-sqlite-read-neg-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'neg.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA page_size = 512');
    db.exec('CREATE TABLE signed(minus_one INTEGER, one INTEGER, two INTEGER, three INTEGER, four INTEGER, six INTEGER, eight INTEGER, big8 INTEGER)');
    // 依次覆盖 SQLite 的 1/1/2/3/4/6/8 字节有符号整数存储类。
    // big8 用字符串传参：JS Number 无法精确表示 2^63 附近的值，交给 INTEGER 亲和性转成整数存储。
    db.prepare('INSERT INTO signed VALUES(?,?,?,?,?,?,?,?)').run(-1, -7, -300, -100000, -2147483648, -140737488355328, -9007199254740992, '-9223372036854775807');
  } finally {
    db.close();
  }
  const read = await openSqliteReadOnly(file);
  assert(read);
  assert.equal(read.singleText('signed', 'minus_one'), '-1');
  assert.equal(read.singleText('signed', 'one'), '-7');
  assert.equal(read.singleText('signed', 'two'), '-300');
  assert.equal(read.singleText('signed', 'three'), '-100000');
  assert.equal(read.singleText('signed', 'four'), '-2147483648');
  assert.equal(read.singleText('signed', 'six'), '-140737488355328');
  assert.equal(read.singleText('signed', 'eight'), '-9007199254740992');
  // 超出双精度安全整数的 8 字节值必须原样保留（走 BigInt，不能被 Number() 改成 …776000）。
  assert.equal(read.singleText('signed', 'big8'), '-9223372036854775807');
});

test('non-sqlite, truncated and missing inputs degrade to null', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'comfy-sqlite-read-bad-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));

  const junk = join(directory, 'not-a-db.bin');
  await fs.writeFile(junk, Buffer.from(Array.from({ length: 2048 }, (_, index) => index % 251)));
  assert.equal(await openSqliteReadOnly(junk), null, '非 SQLite 文件应返回 null');

  const tiny = join(directory, 'tiny.db');
  await fs.writeFile(tiny, 'SQLite format 3\0');
  assert.equal(await openSqliteReadOnly(tiny), null, '过短的文件应返回 null');

  const magicOnly = join(directory, 'bad-header.db');
  const bad = Buffer.alloc(1024);
  Buffer.from('SQLite format 3\0', 'latin1').copy(bad, 0);
  bad.writeUInt16BE(1234, 16); // 非法页大小（非 2 的幂）
  await fs.writeFile(magicOnly, bad);
  assert.equal(await openSqliteReadOnly(magicOnly), null, '页大小非法的库应返回 null');

  assert.equal(await openSqliteReadOnly(join(directory, 'does-not-exist.db')), null, '文件不存在应返回 null');
});
