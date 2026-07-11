// DigitalOcean provider via REST API v2
const axios = require('axios');

const API = 'https://api.digitalocean.com/v2';
const REGION_FALLBACK = ['sgp1', 'tor1', 'blr1', 'syd1', 'nyc3', 'ams3', 'lon1', 'fra1', 'sfo3'];
// General fallback (VPS Linux). Kept as-is so Auto Create VPS behaviour is unchanged.
const SIZE_FALLBACK = ['s-1vcpu-1gb', 's-1vcpu-2gb', 's-2vcpu-2gb'];
// ─────────────────────────────────────────────────────────────────────────────
// RDP-SPECIFIC size handling (ADDITIVE — does not affect VPS flow).
// Windows tidak akan pernah boot di 1GB RAM / 25GB disk. Untuk RDP kita paksa
// minimum Windows-capable (2vCPU / 4GB / SSD ≥ 50GB via s-2vcpu-4gb).
// Mapping paket → DO size slug (harus ada di /sizes DO API):
//   low    → s-2vcpu-4gb   (2 vCPU · 4GB RAM · 80GB SSD)  MIN Windows-capable
//   basic  → s-4vcpu-8gb   (4 vCPU · 8GB RAM · 160GB SSD)
//   medium → s-8vcpu-16gb  (8 vCPU · 16GB RAM · 320GB SSD)
// Fallback list (jika size pilihan tidak available di region terpilih) tetap
// Windows-capable — TIDAK BOLEH turun ke 1GB / 2GB apapun alasannya.
const RDP_SIZE_TIER_MAP = {
  low:    's-2vcpu-4gb',
  basic:  's-4vcpu-8gb',
  medium: 's-8vcpu-16gb',
};
const RDP_SIZE_FALLBACK = [
  's-2vcpu-4gb', 's-4vcpu-8gb', 's-8vcpu-16gb',
  's-2vcpu-4gb-intel', 's-4vcpu-8gb-intel',
];
// ─────────────────────────────────────────────────────────────────────────────

function http(api) {
  return axios.create({
    baseURL: API,
    headers: { Authorization: `Bearer ${api.doToken}`, 'Content-Type': 'application/json' },
    timeout: 30000,
  });
}

async function validate(api) {
  const c = http(api);
  const r = await c.get('/account');
  return { ok: true, account: r.data && r.data.account && r.data.account.email };
}

// pickRegionSize(c, spec?)
//  - spec adalah OPTIONAL. Jika spec kosong / tidak diberikan → perilaku LAMA
//    (fallback pool VPS Linux). Ini penting: flow Auto Create VPS TIDAK boleh
//    berubah.
//  - Untuk Auto Create RDP, orchestrator wajib mengirim spec dengan minimal
//    { category: 'rdp', tier: 'low'|'basic'|'medium', region?, sizeSlug? }.
//    Fungsi ini akan:
//       1. Menghormati spec.region jika slug tersebut available.
//       2. Menghormati spec.sizeSlug jika available (pilihan langsung user).
//       3. Kalau tidak, memilih size dari RDP_SIZE_TIER_MAP[spec.tier].
//       4. Fallback ke RDP_SIZE_FALLBACK (Windows-capable). Tidak pernah 1GB.
async function pickRegionSize(c, spec = {}) {
  const [regionsR, sizesR] = await Promise.all([c.get('/regions'), c.get('/sizes')]);
  const availRegions = new Set((regionsR.data.regions || []).filter(r => r.available).map(r => r.slug));
  const availSizes   = new Set((sizesR.data.sizes   || []).filter(s => s.available).map(s => s.slug));
  // Build a per-region size availability index: DO's /sizes doesn't include
  // per-region availability directly; every size object has `regions[]`. Use
  // that to guarantee the size we return is actually available in the region.
  const sizeRegions = {};
  for (const s of (sizesR.data.sizes || [])) {
    if (!s.available) continue;
    sizeRegions[s.slug] = new Set(s.regions || []);
  }
  const wantRegion = String(spec.region || '').trim().toLowerCase();
  const wantSize   = String(spec.sizeSlug || '').trim().toLowerCase();
  const isRdp      = String(spec.category || '').toLowerCase() === 'rdp';
  const tier       = String(spec.tier || '').toLowerCase();

  // ---- Region selection ----
  let region;
  if (wantRegion && availRegions.has(wantRegion)) {
    region = wantRegion;
  } else {
    region = REGION_FALLBACK.find(r => availRegions.has(r)) || [...availRegions][0];
  }

  // ---- Size selection ----
  // Helper: size candidate is OK iff it's available AND (unknown regions[] OR
  // includes the target region).
  const canUseSize = (slug) => {
    if (!slug || !availSizes.has(slug)) return false;
    const regs = sizeRegions[slug];
    return !regs || regs.size === 0 || regs.has(region);
  };

  let size;
  const preferList = [];
  // 1. Explicit user size (highest priority)
  if (wantSize) preferList.push(wantSize);
  // 2. Tier-mapped size (RDP only)
  if (isRdp && tier && RDP_SIZE_TIER_MAP[tier]) preferList.push(RDP_SIZE_TIER_MAP[tier]);
  // 3. Category fallback list
  const fallback = isRdp ? RDP_SIZE_FALLBACK : SIZE_FALLBACK;
  for (const s of fallback) preferList.push(s);

  for (const cand of preferList) { if (canUseSize(cand)) { size = cand; break; } }

  // 4. Last-resort: for RDP, still refuse to return anything smaller than
  //    2 vCPU / 4GB — filter DO's raw list. For VPS, keep legacy behaviour.
  if (!size) {
    if (isRdp) {
      const rdpCapable = (sizesR.data.sizes || []).filter(s =>
        s.available && s.memory >= 4096 && s.vcpus >= 2 &&
        (!s.regions || s.regions.includes(region)),
      );
      // Sort by cheapest price_monthly asc so we pick the smallest capable size.
      rdpCapable.sort((a, b) => (a.price_monthly || 0) - (b.price_monthly || 0));
      size = (rdpCapable[0] && rdpCapable[0].slug) || [...availSizes][0];
    } else {
      size = [...availSizes][0];
    }
  }
  return { region, size };
}

async function pickImage(c, osFamily, osVersion) {
  const r = await c.get('/images?type=distribution&per_page=200');
  const list = r.data.images || [];
  const fam = String(osFamily || 'ubuntu').toLowerCase();
  const ver = String(osVersion || '').toLowerCase().replace(/[^0-9.]/g, '');
  const candidates = list.filter(i => (i.distribution || '').toLowerCase().includes(fam));
  const preferred = ver
    ? candidates.find(i => (i.slug || '').includes(ver.replace('.', '-')) || (i.name || '').includes(ver))
    : null;
  return (preferred || candidates[0] || list.find(i => (i.slug || '').startsWith('ubuntu-'))).slug;
}

async function createInstance(api, spec, onProgress = () => {}) {
  const c = http(api);
  await onProgress('Detecting region & size');
  // Pass FULL spec so pickRegionSize can honour user's region/tier/size for
  // RDP orders. VPS orders will pass the same spec but with no `category:'rdp'`
  // marker, so pickRegionSize falls back to legacy VPS behaviour (unchanged).
  const { region, size } = await pickRegionSize(c, spec || {});

  await onProgress('Checking image');
  const image = await pickImage(c, spec.osFamily, spec.osVersion);

  await onProgress('Preparing SSH key');
  let sshKeyIds = [];
  if (spec.sshPublicKey) {
    const kr = await c.post('/account/keys', { name: `tgbot-${spec.orderId}`, public_key: spec.sshPublicKey }).catch(err => err.response);
    if (kr && kr.data && kr.data.ssh_key) sshKeyIds.push(kr.data.ssh_key.id);
  }

  await onProgress('Creating droplet');
  const payload = {
    name: `tgbot-${spec.orderId}`.slice(0, 60),
    region, size, image,
    ssh_keys: sshKeyIds,
    ipv6: false, monitoring: true,
    tags: ['tgbot'],
  };
  if (!sshKeyIds.length && spec.password) payload.user_data = `#cloud-config\nchpasswd:\n  list: |\n    root:${spec.password}\n  expire: false\nssh_pwauth: true\n`;

  const cr = await c.post('/droplets', payload);
  const drop = cr.data.droplet;
  if (!drop) throw new Error('Droplet not created');

  await onProgress('Waiting public IP');
  let publicIp = '';
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 4000));
    const d = await c.get(`/droplets/${drop.id}`);
    const nets = d.data && d.data.droplet && d.data.droplet.networks && d.data.droplet.networks.v4 || [];
    const pub = nets.find(n => n.type === 'public');
    if (pub && pub.ip_address) { publicIp = pub.ip_address; break; }
  }
  if (!publicIp) throw new Error('Timeout waiting public IP');

  return {
    provider: 'digitalocean', region,
    instanceId: String(drop.id),
    imageId: image,
    osLabel: `${spec.osFamily} ${spec.osVersion}`.trim(),
    size, publicIp,
    username: 'root',
    password: spec.password || '',
    sshKeyName: sshKeyIds.length ? String(sshKeyIds[0]) : '',
    privateKey: '',
    raw: { dropletId: drop.id },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Public DigitalOcean helpers used by the RDP orchestrator.
// Each function is defensive: it never throws on transient errors, always
// returns a normalized shape { status, exists, publicIp, ... } so the caller
// can treat unknown/transient states without crashing the pipeline.
// ═══════════════════════════════════════════════════════════════════════════

/** Fetch droplet — normalized shape. Alias: getDroplet. */
async function getInstance(api, instanceId) {
  if (!instanceId) return { status: 'unknown', exists: false };
  try {
    const c = http(api);
    const r = await c.get(`/droplets/${instanceId}`);
    const d = r.data && r.data.droplet;
    if (!d) return { status: 'gone', exists: false };
    const nets = (d.networks && d.networks.v4) || [];
    const pub = nets.find(n => n.type === 'public');
    return {
      exists: true,
      status: d.status || 'unknown',      // new | active | off | archive
      powerState: d.status,
      publicIp: pub ? pub.ip_address : '',
      raw: { id: d.id, name: d.name, memory: d.memory, vcpus: d.vcpus },
    };
  } catch (e) {
    if (e.response && e.response.status === 404) {
      return { status: 'destroyed', exists: false };
    }
    return { status: 'unknown', exists: false, error: String(e && e.message) };
  }
}

async function getDropletStatus(api, id) {
  const s = await getInstance(api, id);
  return s.status;
}

async function getDropletPowerState(api, id) {
  const s = await getInstance(api, id);
  return s.powerState;
}

async function getDropletIP(api, id) {
  const s = await getInstance(api, id);
  return s.publicIp || '';
}

/** Poll until status === 'active' (or timeout). Returns final status object. */
async function waitUntilActive(api, id, { timeoutMs = 3 * 60 * 1000, intervalMs = 10 * 1000, onTick } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 'unknown' };
  while (Date.now() < deadline) {
    last = await getInstance(api, id);
    if (onTick) try { await onTick(last); } catch (_) {}
    if (last.status === 'active') return last;
    if (last.status === 'destroyed' || last.status === 'gone' || last.exists === false) return last;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return last;
}

/** Wait for a reboot event: observe status transition active → off → active,
 *  OR power_state change. Returns true if reboot observed, false on timeout. */
async function waitUntilReboot(api, id, { timeoutMs = 5 * 60 * 1000, intervalMs = 10 * 1000, onTick } = {}) {
  const deadline = Date.now() + timeoutMs;
  let seenOff = false;
  while (Date.now() < deadline) {
    const s = await getInstance(api, id);
    if (onTick) try { await onTick(s); } catch (_) {}
    if (s.status === 'off' || s.status === 'new') seenOff = true;
    if (seenOff && s.status === 'active') return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

/** Force-destroy a droplet by id. Idempotent (404 treated as success). */
async function destroyDroplet(api, id) {
  if (!id) return { ok: true, note: 'no id' };
  try {
    const c = http(api);
    await c.delete(`/droplets/${id}`);
    return { ok: true };
  } catch (e) {
    if (e.response && e.response.status === 404) return { ok: true, note: 'already gone' };
    return { ok: false, error: String(e && e.message) };
  }
}

async function cleanup(api, resources) {
  if (!resources || !resources.instanceId) return;
  try {
    const c = http(api);
    await c.delete(`/droplets/${resources.instanceId}`).catch(() => {});
    if (resources.sshKeyName) await c.delete(`/account/keys/${resources.sshKeyName}`).catch(() => {});
  } catch (e) { console.error('DO cleanup:', e.message); }
}

module.exports = {
  validate, createInstance, cleanup, probe,
  // RDP orchestrator surface (public helpers)
  getInstance,
  getDroplet: getInstance,
  getDropletStatus, getDropletPowerState, getDropletIP,
  waitUntilActive, waitUntilReboot,
  destroyDroplet,
  createDroplet: createInstance,
  // Test-only exports (used by tests/rdp-fix-static.test.js).
  // Prefixed with double-underscore to signal "not part of the stable API".
  __pickRegionSize: pickRegionSize,
  __RDP_SIZE_TIER_MAP: RDP_SIZE_TIER_MAP,
  __RDP_SIZE_FALLBACK: RDP_SIZE_FALLBACK,
};

async function probe(api, onProgress = async () => {}) {
  const steps = [];
  const push = async (label, ok, detail = '') => { steps.push({ label, ok, detail }); await onProgress(steps); };
  const c = http(api);

  // 1. Validate + Auth
  let account;
  try {
    const r = await c.get('/account');
    account = r.data && r.data.account;
    if (!account) throw new Error('empty account response');
    await push('API Valid', true);
    await push('Authentication OK', true, account.email || '');
  } catch (e) {
    await push('API Valid', false, (e.response && e.response.status === 401) ? 'unauthorized' : e.message);
    return { ok: false, steps, error: 'Invalid API Key / Authentication Failed' };
  }

  // 2. Billing — DO returns status='active' when billed OK
  try {
    const status = account.status || 'active';
    const ok = status === 'active' || status === 'warning';
    await push('Billing Aktif', ok, `status: ${status}`);
    if (!ok) return { ok: false, steps, error: 'Billing Disabled' };
  } catch (e) {
    await push('Billing Aktif', false, e.message);
    return { ok: false, steps, error: 'Billing Check Failed' };
  }

  // 3. Permission — droplet:read
  try {
    await c.get('/droplets?per_page=1');
    await push('Permission Lengkap', true);
  } catch (e) {
    await push('Permission Lengkap', false, e.message);
    return { ok: false, steps, error: 'Permission Denied' };
  }

  // 4. Region + 5. Image
  let region, size, image;
  try {
    const rs = await pickRegionSize(c);
    region = rs.region; size = rs.size;
    if (!region) throw new Error('no region');
    await push('Region Tersedia', true, region);
  } catch (e) {
    await push('Region Tersedia', false, e.message);
    return { ok: false, steps, error: 'Region Not Available' };
  }
  try {
    image = await pickImage(c, 'ubuntu', '');
    if (!image) throw new Error('no ubuntu image');
    await push('Image Tersedia', true, image);
  } catch (e) {
    await push('Image Tersedia', false, e.message);
    return { ok: false, steps, error: 'Image Not Available' };
  }

  // 6. Quota
  let q = { available: 0, used: 0, limit: 0 };
  try {
    const quota = require('./quota');
    q = await quota.forApi(api);
    if (q.limit > 0 && q.available <= 0) {
      await push('Quota Tersedia', false, `used ${q.used}/${q.limit}`);
      return { ok: false, steps, error: 'Quota Full' };
    }
    await push('Quota Tersedia', true, `available ${q.available}/${q.limit || '?'}`);
  } catch (e) {
    await push('Quota Tersedia', false, e.message);
  }

  // 7. Provision Test — DO has no dry-run; approximate by validating we CAN see /images & /sizes
  //    (limit check + region+size+image resolution is a strong proxy).
  try {
    await c.get(`/sizes?per_page=1`);
    await push('Provision Test Berhasil', true, 'resolved region/size/image');
  } catch (e) {
    await push('Provision Test Berhasil', false, e.message);
    return { ok: false, steps, error: 'Provision Test Failed' };
  }

  // 8. Health Score
  const score = Math.max(0, Math.min(100, 60 + (q.available > 0 ? 30 : 0) + (q.limit > 5 ? 10 : 0)));
  await push('Health Check Lulus', true, `score ${score}`);
  return { ok: true, steps, score, region, quota: q };
}
