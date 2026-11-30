// 极简只读 SQLite 解析：仅用于「迁移前预检」的只读统计。
//
// 为什么不用 node:sqlite：Electron 30 内置的是 Node 20.16，没有 node:sqlite 内置模块，
// 运行时必然抛 ERR_UNKNOWN_BUILTIN_MODULE（预检里那条「无法读取迁移数据库状态」即由此而来）。
// 这里直接按 SQLite 文件格式解析字节：不开连接、不加锁、不写任何字节，也不依赖源环境的
// python.exe（预检必须能在任意残缺环境上跑通）。
//
// 覆盖面：普通 rowid 表（b-tree 根页 0x05/0x0d）。遇到 WITHOUT ROWID、索引表或越界数据
// 返回 null，由调用方降级为「未知」，绝不猜测。
import { readFile } from 'node:fs/promises';

const MAGIC = 'SQLite format 3\u0000';

interface Varint { value: number; size: number }

function readVarint(buf: Buffer, offset: number): Varint {
  let value = 0;
  let size = 0;
  for (let index = 0; index < 9; index++) {
    const byte = buf[offset + index];
    if (byte === undefined) throw new Error('varint 越界');
    size++;
    if (index === 8) return { value: value * 256 + byte, size };
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, size };
  }
  throw new Error('varint 过长');
}

function serialLength(type: number): number {
  if (type === 0 || type === 8 || type === 9) return 0;
  if (type === 1) return 1;
  if (type === 2) return 2;
  if (type === 3) return 3;
  if (type === 4) return 4;
  if (type === 5) return 6;
  if (type === 6 || type === 7) return 8;
  return Math.floor((type - (type % 2 === 0 ? 12 : 13)) / 2);
}

function decodeValue(buf: Buffer, offset: number, type: number): unknown {
  if (type === 0) return null;
  if (type === 8) return 0;
  if (type === 9) return 1;
  if (type >= 1 && type <= 6) {
    const width = serialLength(type);
    let value = 0n;
    for (let index = 0; index < width; index++) value = (value << 8n) | BigInt(buf[offset + index]);
    // 必须用 asIntN 做符号扩展：value 是从字节无符号拼出来的非负 BigInt，
    // 对它做 `value << shift >> shift` 只是左移再右移，结果仍是正数（-1 会被读成 255）。
    const signed = BigInt.asIntN(width * 8, value);
    // 8 字节列可能超出双精度安全整数范围；此时保留 BigInt 以免 Number() 悄悄改值。
    return signed >= -9007199254740991n && signed <= 9007199254740991n ? Number(signed) : signed;
  }
  if (type === 7) return buf.readDoubleBE(offset);
  const length = serialLength(type);
  const bytes = buf.subarray(offset, offset + length);
  return type % 2 === 1 ? bytes.toString('utf8') : bytes;
}

export interface SqliteRead {
  /** 文件字节数 */
  size: number;
  /** sqlite_master 中登记的普通表名（不含索引/sqlite_ 前缀内部表） */
  tables: string[];
  /** 表主键行数；表不存在或结构不受支持（WITHOUT ROWID / 溢出链异常）时为 null */
  countRows(table: string): number | null;
  /** 读单行单列文本值（如 alembic_version.version_num）；不可用时为 null */
  singleText(table: string, column: string): string | null;
}

class SqliteFile implements SqliteRead {
  readonly size: number;
  private readonly buf: Buffer;
  private readonly pageSize: number;
  private readonly usable: number;
  private readonly schemaEntries: { name: string; root: number; type: string }[];
  // 注意：先赋值字段再解析，类字段初始化器（useDefineForClassFields）会在构造函数体之前运行，
  // 直接写 `readonly pageSize = this.buf.readUInt16BE(16)` 会读到 undefined。
  constructor(buf: Buffer) {
    this.buf = buf;
    this.size = buf.length;
    const raw = buf.readUInt16BE(16);
    this.pageSize = raw === 1 ? 65536 : raw;
    if (this.pageSize < 512 || this.pageSize > 65536 || (this.pageSize & (this.pageSize - 1)) !== 0) throw new Error('SQLite 页大小异常');
    this.usable = this.pageSize - buf.readUInt8(20);
    this.schemaEntries = [];
    for (const row of this.tableRows(1)) {
      const type = String(row.values[0] ?? '');
      const name = String(row.values[1] ?? '');
      const root = Number(row.values[3] ?? 0);
      if (type === 'table' && name && root > 0 && !name.startsWith('sqlite_')) this.schemaEntries.push({ name, root, type });
    }
  }

  get tables(): string[] { return this.schemaEntries.map(entry => entry.name).sort(); }

  private pageOffset(page: number): number {
    const offset = (page - 1) * this.pageSize;
    if (page < 1 || offset + this.pageSize > this.buf.length) throw new Error('SQLite 页号越界');
    return offset;
  }

  /** 读到第 page 页的 b-tree 页头起始偏移（第 1 页前 100 字节是数据库头） */
  private headerOffset(page: number): number {
    return this.pageOf(page) + (page === 1 ? 100 : 0);
  }

  private pageOf(page: number): number { return this.pageOffset(page); }

  private pageType(page: number): number { return this.buf.readUInt8(this.headerOffset(page)); }

  private cellCount(page: number): number { return this.buf.readUInt16BE(this.headerOffset(page) + 3); }

  private cellPointers(page: number): number[] {
    const header = this.headerOffset(page);
    const type = this.pageType(page);
    const start = header + (type === 2 || type === 5 ? 12 : 8);
    const count = this.cellCount(page);
    if (start + count * 2 > this.buf.length) throw new Error('SQLite cell 指针越界');
    const out: number[] = [];
    for (let index = 0; index < count; index++) out.push(this.pageOf(page) + this.buf.readUInt16BE(start + index * 2));
    return out;
  }

  /** 把页内局部负载 + 溢出链拼成完整记录 */
  private payload(page: number, pointer: number, size: number): Buffer {
    const maxLocal = this.usable - 35;
    let local = size;
    if (size > maxLocal) {
      const minLocal = Math.floor(((this.usable - 12) * 32) / 255) - 23;
      const candidate = minLocal + ((size - minLocal) % (this.usable - 4));
      local = candidate <= maxLocal ? candidate : minLocal;
    }
    const parts: Buffer[] = [this.buf.subarray(pointer, pointer + local)];
    let remaining = size - local;
    if (remaining > 0) {
      let next = this.buf.readUInt32BE(pointer + local);
      let guard = 0;
      while (remaining > 0 && next > 0) {
        if (++guard > 100000) throw new Error('SQLite 溢出链过长');
        const offset = this.pageOffset(next);
        parts.push(this.buf.subarray(offset + 4, offset + Math.min(this.pageSize, 4 + remaining)));
        remaining -= this.pageSize - 4;
        next = this.buf.readUInt32BE(offset);
      }
      if (remaining > 0) throw new Error('SQLite 溢出链不完整');
    }
    return Buffer.concat(parts);
  }

  private decodeRecord(record: Buffer): unknown[] {
    const headerSize = readVarint(record, 0);
    const types: number[] = [];
    let cursor = headerSize.size;
    while (cursor < headerSize.value) {
      const entry = readVarint(record, cursor);
      types.push(entry.value);
      cursor += entry.size;
    }
    const values: unknown[] = [];
    let body = headerSize.value;
    for (const type of types) {
      values.push(decodeValue(record, body, type));
      body += serialLength(type);
    }
    return values;
  }

  /** 遍历整棵表 b-tree 读取所有行（预检只关心小表） */
  private tableRows(rootPage: number): { rowid: number; values: unknown[] }[] {
    const rows: { rowid: number; values: unknown[] }[] = [];
    const stack = [rootPage];
    let visited = 0;
    while (stack.length) {
      if (++visited > 20000) throw new Error('SQLite 页遍历过多');
      const page = stack.pop()!;
      const type = this.pageType(page);
      if (type === 5) {
        const header = this.headerOffset(page);
        for (let index = 0; index < this.cellCount(page); index++) {
          const pointer = this.pageOf(page) + this.buf.readUInt16BE(header + 12 + index * 2);
          stack.push(this.buf.readUInt32BE(pointer));
        }
        stack.push(this.buf.readUInt32BE(header + 8)); // 最右子页
      } else if (type === 13) {
        for (const pointer of this.cellPointers(page)) {
          const size = readVarint(this.buf, pointer);
          const rowid = readVarint(this.buf, pointer + size.size);
          rows.push({ rowid: rowid.value, values: this.decodeRecord(this.payload(page, pointer + size.size + rowid.size, size.value)) });
        }
      } else {
        throw new Error('SQLite 表结构不受支持');
      }
    }
    return rows;
  }

  /** 只数叶子页 cell：等于表行数，无需解码任何记录 */
  countRows(table: string): number | null {
    const entry = this.schemaEntries.find(item => item.name.toLowerCase() === table.toLowerCase());
    if (!entry) return null;
    try {
      let total = 0;
      const stack = [entry.root];
      let visited = 0;
      while (stack.length) {
        if (++visited > 20000) return null;
        const page = stack.pop()!;
        const type = this.pageType(page);
        if (type === 5) {
          const header = this.headerOffset(page);
          for (let index = 0; index < this.cellCount(page); index++) stack.push(this.buf.readUInt32BE(this.pageOf(page) + this.buf.readUInt16BE(header + 12 + index * 2)));
          stack.push(this.buf.readUInt32BE(header + 8));
        } else if (type === 13) {
          total += this.cellCount(page);
        } else return null;
      }
      return total;
    } catch { return null; }
  }

  singleText(table: string, column: string): string | null {
    const entry = this.schemaEntries.find(item => item.name.toLowerCase() === table.toLowerCase());
    if (!entry) return null;
    try {
      const rows = this.tableRows(entry.root);
      if (!rows.length) return null;
      const columns = this.columnNames(entry.name);
      const index = columns.indexOf(column);
      if (index < 0) return null;
      const value = rows[0].values[index];
      return typeof value === 'string' ? value : value === null || value === undefined ? null : String(value);
    } catch { return null; }
  }

  /** 列名来自 sqlite_master.sql 的 CREATE TABLE 语句；解析失败时返回空数组 */
  private columnNames(table: string): string[] {
    try {
      const ddl = this.singleDdl(table);
      if (!ddl) return [];
      const body = ddl.slice(ddl.indexOf('(') + 1);
      const names: string[] = [];
      let depth = 0;
      let current = '';
      for (const char of body) {
        if (char === '(') depth++;
        if (char === ')') { if (depth === 0) break; depth--; }
        if (char === ',' && depth === 0) { names.push(current); current = ''; continue; }
        current += char;
      }
      names.push(current);
      return names
        .map(part => part.trim())
        .filter(Boolean)
        .filter(part => !/^(primary|unique|check|foreign|constraint)\b/i.test(part))
        .map(part => part.split(/\s+/)[0].replace(/["'`[\]]/g, ''));
    } catch { return []; }
  }

  private singleDdl(table: string): string | null {
    for (const row of this.tableRows(1)) {
      if (String(row.values[1] ?? '').toLowerCase() === table.toLowerCase()) return String(row.values[4] ?? '');
    }
    return null;
  }
}

/** 打开只读快照；文件不存在/非 SQLite/结构不支持时返回 null（预检据此降级） */
export async function openSqliteReadOnly(file: string): Promise<SqliteRead | null> {
  let buf: Buffer;
  try { buf = await readFile(file); } catch { return null; }
  if (buf.length < 512 || buf.toString('latin1', 0, 16) !== MAGIC) return null;
  try { return new SqliteFile(buf); } catch { return null; }
}
