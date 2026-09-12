import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request } from 'node:https';

export const REWRITE_HOSTS = ['github.com', 'raw.githubusercontent.com', 'pypi.org', 'files.pythonhosted.org', 'download.pytorch.org'] as const;
export interface MirrorConfig { enabled: boolean; userConfirmed: boolean; prefix: string; originalHosts: string[] }
export interface ResourceSource { originalSource: string; actualSource: string; mirrored: boolean; trusted: false }
// Conservative: reject IPv6 literals/answers rather than accidentally accept mapped/private ranges.
export function isPublicAddress(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a,b,c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 2))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
export function publicHttps(value: string): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\\\u0000-\u001f\u007f]/.test(value)) throw new Error('Invalid resource URL');
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.search || (u.port && u.port !== '443')) throw new Error('Only credential-free HTTPS without query/fragment is allowed');
  const h = u.hostname;
  if (h.endsWith('.') || !h.includes('.') || /(?:^|\.)(localhost|local|internal|lan|home|test|invalid)$/.test(h) || h.includes(':') || (isIP(h) && !isPublicAddress(h))) throw new Error('Non-public host');
  return u.href;
}
export function resourceSource(original: string, mirror?: MirrorConfig): ResourceSource {
  const originalSource = publicHttps(original);
  let actualSource = originalSource;
  if (mirror?.enabled) {
    if (mirror.userConfirmed !== true || !Array.isArray(mirror.originalHosts) || !mirror.originalHosts.length || mirror.originalHosts.some(h => !(REWRITE_HOSTS as readonly string[]).includes(h))) throw new Error('Mirror requires explicit user configuration and original-host allowlist');
    if (!mirror.originalHosts.includes(new URL(originalSource).hostname)) throw new Error('Original host not allowed for rewriting');
    const prefix = publicHttps(mirror.prefix);
    actualSource = publicHttps(prefix.replace(/\/$/, '') + '/' + originalSource);
  }
  return { originalSource, actualSource, mirrored: actualSource !== originalSource, trusted: false };
}
export interface MetadataResponse { text: string; actualSource: string }
export type MetadataTransport = (url: string, maxBytes: number) => Promise<MetadataResponse>;
/** Public metadata GET only. DNS answers are checked then pinned into the TLS request; redirects are refused. */
export const fetchPublicMetadata: MetadataTransport = async (url, maxBytes) => {
  const safe = publicHttps(url);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) throw new Error('Invalid byte limit');
  const addresses = await Promise.race([lookup(new URL(safe).hostname, { all: true }), new Promise<never>((_, reject) => { const t = setTimeout(() => reject(new Error('DNS timeout')), 10000); t.unref(); })]);
  if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) throw new Error('DNS returned non-public or unsupported address');
  return new Promise((resolve, reject) => {
    const req = request(safe, { method: 'GET', agent: false, headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' }, lookup: (_host, _opts, cb) => cb(null, addresses[0].address, 4) }, res => {
      if (res.statusCode !== 200 || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) { res.resume(); reject(new Error('Metadata HTTP status/encoding rejected (redirects disabled)')); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) { req.destroy(new Error('Metadata too large')); } else chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), actualSource: safe }));
    });
    const timer = setTimeout(() => req.destroy(new Error('Metadata timeout')), 15000);
    req.on('close', () => clearTimeout(timer)); req.on('error', reject); req.end();
  });
};
export function boundedJson(text: string, maxBytes: number): unknown {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('JSON exceeds size limit');
  return JSON.parse(text);
}
export function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
  return value as Record<string, any>;
}
export function field(value: unknown, max = 2048): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new Error('Invalid text field');
  return value;
}
export function isoDate(value: unknown): string {
  const s = field(value, 40);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(s) || !Number.isFinite(Date.parse(s)) || new Date(s).toISOString() !== s) throw new Error('Invalid ISO date');
  return s;
}
