// Tries to create GUIVIT's Always Free Ampere A1 machine in Oracle Cloud until there is capacity.
// Runs in GitHub Actions (.github/workflows/retry.yml) for at most MAX_MINUTES, then hands over to
// the next run. The settings come from the repository's secrets; the logs, which are public, carry
// no IP address and no Oracle identifier. Writes created=true to GITHUB_OUTPUT once the machine exists.
// No dependencies: requests are signed here as OCI documents (draft-cavage HTTP signatures).
import { createHash, createSign } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { request } from 'node:https';

const NAME = 'guivit';
const SHAPE = 'VM.Standard.A1.Flex';
const OCPUS = 2, MEMORY_GB = 12, BOOT_GB = 100;
// 90 s: at 60 s Oracle answered every other launch with 429 (too many requests for the tenant).
const INTERVAL = 90;
const MAX_MINUTES = Number(process.env.MAX_MINUTES || 340);

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};
const tenancy = env('OCI_TENANCY');
const user = env('OCI_USER');
const fingerprint = env('OCI_FINGERPRINT');
const region = env('OCI_REGION');
const privateKey = env('OCI_KEY');
const PUBLIC_KEY = env('SSH_PUBLIC_KEY').trim();
const IAAS = `iaas.${region}.oraclecloud.com`;
const IDENTITY = `identity.${region}.oraclecloud.com`;

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const log = (message) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${message}`);

class OciError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function call(method, host, path, body) {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const headers = { date: new Date().toUTCString(), host };
  const signed = ['date', '(request-target)', 'host'];
  if (data !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(data));
    headers['x-content-sha256'] = createHash('sha256').update(data).digest('base64');
    signed.push('content-length', 'content-type', 'x-content-sha256');
  }
  const text = signed.map((h) => h === '(request-target)' ? `(request-target): ${method.toLowerCase()} ${path}` : `${h}: ${headers[h]}`).join('\n');
  const signature = createSign('RSA-SHA256').update(text).sign(privateKey, 'base64');
  headers.authorization = `Signature version="1",keyId="${tenancy}/${user}/${fingerprint}",algorithm="rsa-sha256",headers="${signed.join(' ')}",signature="${signature}"`;
  headers.accept = 'application/json';
  return new Promise((resolve, reject) => {
    const req = request({ method, host, path, headers, timeout: 60_000 }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
        if (res.statusCode >= 400) reject(new OciError(res.statusCode, json?.code, json?.message ?? `HTTP ${res.statusCode}`));
        else resolve({ data: json, next: res.headers['opc-next-page'] });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

const q = (params) => '?' + new URLSearchParams(params).toString();
async function listAll(host, path, params) {
  const out = [];
  let page;
  do {
    const r = await call('GET', host, `/20160918/${path}${q({ ...params, ...(page ? { page } : {}) })}`);
    out.push(...r.data);
    page = r.next;
  } while (page);
  return out;
}

async function existingA1() {
  const all = await listAll(IAAS, 'instances', { compartmentId: tenancy });
  return all.find((i) => i.shape === SHAPE && !['TERMINATED', 'TERMINATING'].includes(i.lifecycleState));
}

/** The public subnet guivit-public of guivit-vcn, made earlier by the same script run locally. */
async function publicSubnet() {
  for (const vcn of await listAll(IAAS, 'vcns', { compartmentId: tenancy })) {
    if (vcn.lifecycleState !== 'AVAILABLE') continue;
    for (const s of await listAll(IAAS, 'subnets', { compartmentId: tenancy, vcnId: vcn.id })) {
      if (s.lifecycleState === 'AVAILABLE' && !s.prohibitPublicIpOnVnic) return s.id;
    }
  }
  throw new Error('No public subnet');
}

async function ubuntuImage() {
  const images = await listAll(IAAS, 'images', {
    compartmentId: tenancy, operatingSystem: 'Canonical Ubuntu', operatingSystemVersion: '24.04',
    shape: SHAPE, sortBy: 'TIMECREATED', sortOrder: 'DESC',
  });
  const image = images.find((i) => !i.displayName.includes('Minimal'));
  log(`Image ${image.displayName}`);
  return image.id;
}

function created(how) {
  log(how);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'created=true\n');
}

async function main() {
  const end = Date.now() + MAX_MINUTES * 60_000;
  if (await existingA1()) return created('The machine already exists');
  const [ad] = await listAll(IDENTITY, 'availabilityDomains', { compartmentId: tenancy });
  const details = {
    availabilityDomain: ad.name, compartmentId: tenancy, displayName: NAME, shape: SHAPE,
    shapeConfig: { ocpus: OCPUS, memoryInGBs: MEMORY_GB },
    sourceDetails: { sourceType: 'image', imageId: await ubuntuImage(), bootVolumeSizeInGBs: BOOT_GB },
    createVnicDetails: { subnetId: await publicSubnet(), assignPublicIp: true },
    metadata: { ssh_authorized_keys: PUBLIC_KEY },
  };
  log(`Trying ${SHAPE} ${OCPUS} OCPU / ${MEMORY_GB} GB every ${INTERVAL} s for ${MAX_MINUTES} min`);
  const counts = {};
  for (let attempt = 1; Date.now() < end; attempt++) {
    try {
      if (await existingA1()) return created('The machine already exists');
      await call('POST', IAAS, '/20160918/instances', details);
      return created(`Attempt ${attempt}: created`);
    } catch (e) {
      const kind = e instanceof OciError ? `${e.status} ${e.message}` : `network: ${e.message}`;
      const retry = !(e instanceof OciError) || e.status === 429 || e.status === 500 || /capacity/i.test(e.message ?? '');
      if (!retry) {
        log(`Attempt ${attempt}: stopped on ${e.status} ${e.code}: ${e.message}`);
        process.exit(1);
      }
      counts[kind] = (counts[kind] ?? 0) + 1;
      if (attempt === 1 || attempt % 20 === 0) log(`Attempt ${attempt}: ${kind}`);
      await sleep(INTERVAL);
    }
  }
  log(`No capacity in this run: ${Object.entries(counts).map(([k, n]) => `${n}× ${k}`).join(', ')}`);
}

main().catch((e) => { log(`Stopped: ${e.status ?? ''} ${e.code ?? ''} ${e.message}`); process.exit(1); });
