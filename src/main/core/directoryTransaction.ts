import { existsSync, readFileSync, writeFileSync, renameSync, lstatSync } from "fs";
import { resolve, relative, isAbsolute, dirname, parse } from "path";

interface Journal { version: 1; root: string; moves: { from: string; to: string; reversed?: boolean }[] }
function checked(root: string, path: string): string {
  const full = resolve(path), rel = relative(resolve(root), full);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("事务路径越界");
  let current = full;
  while (true) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error("事务拒绝链接路径");
    if (current === parse(current).root) break;
    current = dirname(current);
  }
  return full;
}
/** Write-ahead rename journal. Recovery rolls back, never deletes either candidate. */
export class DirectoryTransaction {
  private constructor(private file: string, private journal: Journal) {}
  static create(root: string, file: string): DirectoryTransaction {
    checked(root, file);
    if (existsSync(file)) throw new Error("事务已存在");
    const tx = new DirectoryTransaction(file, { version: 1, root: resolve(root), moves: [] });
    tx.save(); return tx;
  }
  static open(root: string, file: string): DirectoryTransaction {
    checked(root, file);
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data.version !== 1 || data.root !== resolve(root) || !Array.isArray(data.moves)) throw new Error("未知或旧版目录事务，需要人工检查");
    for (const m of data.moves) {
      if (!m || typeof m.from !== "string" || typeof m.to !== "string" || (m.reversed !== undefined && typeof m.reversed !== "boolean")) throw new Error("损坏的目录事务");
      checked(root, m.from); checked(root, m.to);
      if (m.from === m.to) throw new Error("事务路径冲突");
    }
    return new DirectoryTransaction(file, data);
  }
  private save(): void {
    checked(this.journal.root, this.file); checked(this.journal.root, `${this.file}.tmp`);
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.journal), { flag: "w", flush: true });
    renameSync(`${this.file}.tmp`, this.file);
  }
  move(from: string, to: string): void {
    from = checked(this.journal.root, from); to = checked(this.journal.root, to);
    if (!existsSync(from) || existsSync(to)) throw new Error("事务移动源缺失或目标冲突");
    this.journal.moves.push({ from, to }); this.save();
    renameSync(from, to);
  }
  rollback(): void {
    for (const m of [...this.journal.moves].reverse()) {
      if (m.reversed) continue;
      checked(this.journal.root, m.from); checked(this.journal.root, m.to);
      const source = existsSync(m.from), target = existsSync(m.to);
      if (source === target) throw new Error("事务位置有歧义，保留数据并拒绝覆盖");
      if (target) renameSync(m.to, m.from);
      // If interrupted after rename, the next attempt sees source only.
      m.reversed = true; this.save();
    }
  }
}
