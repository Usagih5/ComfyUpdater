// Persisted migration data is untrusted. No Node imports: shared by main and renderer.
type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const strings = (v: unknown): boolean => Array.isArray(v) && v.every(str);
const rows = (v: unknown, check: (v: Obj) => boolean): boolean => Array.isArray(v) && v.every(x => obj(x) && check(x));
const sha = (v: unknown): boolean => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const safeRelative = (v: string): boolean => !/^[\\/]|^[A-Za-z]:/.test(v) && v.split(/[\\/]/).every(p => !!p && p !== '.' && p !== '..' && !/[<>:"|?*\x00-\x1f]/.test(p));
const nullable = (v: unknown): boolean => v === null || str(v);
export const MIGRATION_REGENERATE = '迁移计划缺少完整预检或结构无效，请重新生成迁移计划；旧记录和输入已保留。';
export function validMigrationRecord(v: unknown): boolean {
  return obj(v) && v.schema === 1 && ['planned', 'copied', 'deps', 'verified'].includes(v.stage as string) &&
    ['token', 'sourceRoot', 'targetRoot', 'packagePath', 'createdAt', 'name'].every(k => str(v[k])) &&
    ['archive', 'directory'].includes(v.packageKind as string) && ['stable', 'experimental'].includes(v.tag as string) &&
    rows(v.items, i => ['kind', 'label', 'source'].every(k => str(i[k])) && ['copy', 'reference', 'skip'].includes(i.strategy as string) && num(i.bytes) && num(i.entries)) &&
    strings(v.extraCandidates) && strings(v.referencedCategories) && strings(v.installScripts) &&
    ['copiedBytes', 'requiredBytes', 'freeBytes'].every(k => num(v[k])) &&
    (v.workspaceId === undefined || str(v.workspaceId)) && (v.yamlFile === undefined || str(v.yamlFile)) &&
    (v.depsResults === undefined || rows(v.depsResults, r => str(r.name) && ['requirements', 'install.py'].includes(r.kind as string) && typeof r.ok === 'boolean' && (r.error === undefined || str(r.error)))) &&
    (v.verifyReport === undefined || (obj(v.verifyReport) && typeof v.verifyReport.ready === 'boolean' && (v.verifyReport.classes === null || num(v.verifyReport.classes)) && strings(v.verifyReport.importFailed) && strings(v.verifyReport.notes) && strings(v.verifyReport.logTail)));
}
export function validMigrationPlan(v: unknown): boolean {
  if (!obj(v) || !obj(v.preflight)) return false;
  if (v.packageIdentity !== undefined && (!obj(v.packageIdentity) || !sha(v.packageIdentity.sha256) || !num(v.packageIdentity.bytes) || !num(v.packageIdentity.mtimeMs))) return false;
  if (v.conflicts !== undefined && !rows(v.conflicts, c => str(c.path) && safeRelative(c.path) && sha(c.sourceSha256) && sha(c.packageSha256) && ['skip-identical', 'source-preserve-package'].includes(c.action as string) && (c.action !== 'skip-identical' || c.sourceSha256 === c.packageSha256))) return false;
  if (v.journal !== undefined && (!obj(v.journal) || !obj(v.journal.files) || typeof v.journal.packageReady !== 'boolean' || !strings(v.journal.groups) || !Object.entries(v.journal.files).every(([k,e]) => safeRelative(k) && obj(e) && sha(e.sha256) && str(e.source)))) return false;
  const p = v.preflight, d = p.dbMigrations;
  return rows(p.versionSpan, c => ['name', 'from', 'to'].every(k => str(c[k])) && (c.note === undefined || str(c.note))) &&
    typeof p.gitAvailable === 'boolean' && strings(p.notes) &&
    rows(p.nodes, n => str(n.name) && typeof n.hasRequirements === 'boolean' && typeof n.hasInstallScript === 'boolean' && typeof n.usesRembg === 'boolean' && strings(n.gitDeps) && strings(n.pinConflicts) && (n.requirementsRaw === undefined || str(n.requirementsRaw)) && (n.pythonRequires === undefined || nullable(n.pythonRequires))) &&
    obj(d) && nullable(d.current) && nullable(d.target) && num(d.willDropTags) && num(d.willDropAssets) && typeof d.autoBacksUp === 'boolean' &&
    rows(d.steps, s => str(s.revision) && nullable(s.downRevision) && str(s.note)) &&
    rows(d.losses, l => str(l.revision) && str(l.table) && (l.rows === null || num(l.rows)) && ['drop-table', 'delete-rows'].includes(l.kind as string)) &&
    obj(d.tableCounts) && Object.values(d.tableCounts).every(num);
}
