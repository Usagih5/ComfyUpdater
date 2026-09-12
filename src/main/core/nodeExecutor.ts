import { execFile } from 'node:child_process';
import { lstat, mkdir, writeFile, unlink } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { safePath, contained } from './nodeSafety.js';
import { normalizeRepo } from './extensionCatalog.js';
import type { NodeDependencies, NodeCommand } from './nodeManager.js';

// Called only by production composition; no probes or process execution at import/construction.
export function createProductionNodeExecutor(root: string, store: string): Pick<NodeDependencies, 'execute' | 'python'> {
  const git = join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe');
  const python = join(root, 'python_embeded', 'python.exe');
  const home = join(store, 'executor-home');
  async function run(tool: 'git' | 'python', args: string[], cwd: string) {
    if (process.env.COMFYUP_ACCEPTANCE_ROOT || process.argv.includes('--isolated-acceptance')) throw new Error('ISOLATED: production executor denied');
    if (!isAbsolute(cwd) || !(contained(root, cwd) || contained(store, cwd))) throw new Error('Executor cwd outside managed environment');
    await safePath(cwd); await safePath(home); await mkdir(home, { recursive: true });
    const file = tool === 'git' ? git : python;
    await safePath(file); if (!(await lstat(file)).isFile()) throw new Error('可信 Git/Python 可执行文件不可用');
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) if (process.env[key]) env[key] = process.env[key];
    Object.assign(env, { PATH: join(process.env.SystemRoot || 'C:\\Windows', 'System32'), HOME: home, USERPROFILE: home, TMP: home, TEMP: home,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'empty.gitconfig'), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ALLOW_PROTOCOL: 'https',
      PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PIP_CONFIG_FILE: 'NUL', PIP_NO_INPUT: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_KEYRING_PROVIDER: 'disabled' });
    const prefix = tool === 'git' ? ['-c','core.hooksPath='+home,'-c','core.fsmonitor=false','-c','credential.helper=','-c','protocol.allow=never','-c','protocol.https.allow=always','-c','http.followRedirects=false','-c','init.templateDir='+home] : ['-I','-B'];
    return new Promise<{ stdout: string }>((ok, fail) => execFile(file, [...prefix, ...args], { cwd, env, shell: false, windowsHide: true, timeout: 15 * 60 * 1000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => error ? fail(new Error(String(stderr || error.message).slice(-8192))) : ok({ stdout: String(stdout) })));
  }
  async function execute(command: NodeCommand) {
    if (!Array.isArray(command.args) || command.args.some(a => typeof a !== 'string' || /[\x00\r\n]/.test(a))) throw new Error('Unsafe argv');
    if (command.tool === 'python') {
      const a = command.args;
      if (a.length !== 5 || a.slice(0, 4).join(' ') !== '-m pip install -r' || !contained(root, a[4])) throw new Error('Python executor only accepts managed requirements');
      await safePath(a[4]);
      return run('python', ['-m','pip','--isolated','install','--no-input','--disable-pip-version-check','-r',a[4]], command.cwd);
    }
    if (command.tool !== 'git') throw new Error('Tool denied');
    const a = command.args;
    const fetchIndex = a.indexOf('fetch');
    if (fetchIndex >= 0) {
      if (a.slice(fetchIndex, fetchIndex + 3).join(' ') !== 'fetch --no-tags --' || a.length !== fetchIndex + 5 || !/^[a-f0-9]{40}$/i.test(a.at(-1)!)) throw new Error('Only exact commit fetch allowed');
      normalizeRepo(a.at(-2)!);
    }
    if (!['init','fetch','checkout','remote','merge-base','status'].some(v => a.includes(v))) throw new Error('Git operation denied');
    return run('git', a, command.cwd);
  }
  return { execute, python: {
    snapshot: async () => (await run('python', ['-m','pip','--isolated','freeze'], root)).stdout,
    async restore(snapshot) {
      // Freeze is best-effort, not an archive. Reject executable options/direct URLs on restore.
      const lines = snapshot.split(/\r?\n/).filter(Boolean);
      if (lines.some(line => !/^[A-Za-z0-9][A-Za-z0-9_.-]*==[A-Za-z0-9][A-Za-z0-9_.+!-]*$/.test(line))) throw new Error('pip 快照含非固定版本项，需人工恢复；保留 pending');
      await safePath(home); await mkdir(home, { recursive: true });
      const file = join(home, `restore-${randomUUID()}.txt`);
      await writeFile(file, lines.join('\n'), { flag: 'wx' });
      try { await run('python', ['-m','pip','--isolated','install','--no-input','-r',file], root); }
      finally { await unlink(file).catch(() => {}); }
    },
  } };
}
