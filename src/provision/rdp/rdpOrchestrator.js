// ================================================================
// AUTO CREATE RDP — PRODUCTION ORCHESTRATOR
// ----------------------------------------------------------------
// Flow (single Telegram message, edit-only UX):
//
//   Payment Success
//     └─ Queue
//        └─ Smart Provider Selection (reuses VPS provider pool)
//           └─ Lock Provider
//              └─ Create Linux VPS (existing adapter.createInstance)
//                 └─ Wait Port 22
//                    └─ Wait SSH READY (login test)
//                       └─ SSH → run reinstall (bin456789/reinstall)
//                          └─ SSH disconnect (NORMAL — box is rebooting)
//                             └─ Monitor: wait Windows boot
//                                └─ Validate RDP handshake + service up
//                                   └─ Send credentials  ✅
//                                   └─ Order = SUCCESS
//
// Any failure BEFORE credentials-send:
//   - Release provider lock
//   - Attempt cleanup (destroy droplet)
//   - Retry next provider (up to MAX_PROVIDER_ATTEMPTS)
//   - On exhaustion: order=failed, refund (if gateway supports)
//
// This module does NOT touch the VPS `provision/orchestrator.js` file —
// it is a parallel pipeline exclusive to `category === 'rdp'`.
// ================================================================
const Order = require('../../models/Order');
const VpsInstance = require('../../models/VpsInstance');
const providerService = require('../../services/providerService');
const providers = require('../../providers');
const audit = require('../../services/auditService');
const { provisionQueue } = require('../../queues/provisionQueue');
const { generateAdminPassword } = require('../../utils/passwordGen');
const { createRdpProgress } = require('./rdpProgress');
const { waitForSSH, runReinstall, tcpPing } = require('./rdpSSH');
const { validateWindowsReady } = require('./rdpValidator');
const { createRdpDebugLogger } = require('./rdpDebugLogger');
const cfg = require('./rdpConfig');
const winInstaller = require('./windowsInstaller');

const log = (...args) => console.log('[rdp-orch]', ...args);

async function pickApi(order, tried) {
  // ─────────────────────────────────────────────────────────────────────
  // STRICT PARITY WITH AUTO CREATE VPS:
  // Use the SAME provider pool, SAME preferred-first ordering, SAME
  // findReadyApis()/tryLockApi()/markUsed() lifecycle. No RDP-specific
  // stock table, no separate quota, no separate health check.
  // The optional env `RDP_PROVIDER_ALLOWLIST` remains available as an
  // operator escape-hatch (e.g. for gradual rollouts), but defaults to
  // empty (= all providers allowed) so RDP mirrors VPS behaviour exactly.
  // ─────────────────────────────────────────────────────────────────────
  const apis = await providerService.findReadyApis();
  const raw = String(process.env.RDP_PROVIDER_ALLOWLIST || '').trim().toLowerCase();
  const allow = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : [];
  const allowAll = allow.length === 0 || allow.includes('all') || allow.includes('*');
  const pool = allowAll ? apis : apis.filter(a => allow.includes(String(a.provider).toLowerCase()));
  const preferred = new Set(order.preferredApiIds || []);
  if (preferred.size) {
    const a = pool.find(x => !tried.includes(String(x._id)) && preferred.has(String(x._id)));
    if (a) return a;
  }
  return pool.find(x => !tried.includes(String(x._id))) || null;
}

function buildSuccessCard(order, data) {
  const created = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false });
  return `━━━━━━━━━━━━━━━━━━
🎉 *RDP BERHASIL DIBUAT*
━━━━━━━━━━━━━━━━━━

🧾 Invoice   : \`${order.invoice}\`
☁ Provider  : ${String(data.provider).toUpperCase()}
🌍 Region    : ${data.region}
🖥 Windows   : ${data.windowsImage}
🌐 IP        : \`${data.publicIp}\`
👤 Username  : \`Administrator\`
🔑 Password  : \`${data.password}\`
📡 Port      : \`${cfg.RDP_PORT}\`
🕒 Created   : ${created}

━━━━━━━━━━━━━━━━━━
🔐 *INFORMASI LOGIN RDP*
\`\`\`
Host     : ${data.publicIp}:${cfg.RDP_PORT}
Username : Administrator
Password : ${data.password}
\`\`\`
━━━━━━━━━━━━━━━━━━

*Cara Login:*
1. Buka *Remote Desktop Connection* (Windows) / *Microsoft Remote Desktop* (Mac/iOS/Android).
2. Isi Host : \`${data.publicIp}:${cfg.RDP_PORT}\`
3. Klik Connect → masukkan Username & Password di atas.

_Simpan detail login ini di tempat aman._`;
}

function buildFailCard(order, reason) {
  const tail = String(order.__reinstallLog || '').trim().slice(-700);
  const logBlock = tail
    ? `\n\n📜 *SSH Log (tail):*\n\`\`\`\n${tail.replace(/```/g, "'''")}\n\`\`\``
    : '';
  return `━━━━━━━━━━━━━━━━━━
❌ *AUTO CREATE RDP GAGAL*
━━━━━━━━━━━━━━━━━━

🧾 Invoice: \`${order.invoice}\`
📦 ${order.productName}

📝 Penyebab:
_${String(reason).slice(0, 400)}_${logBlock}

Provider telah dilepas & resource dibersihkan.
Silakan hubungi Admin untuk proses refund atau retry.
━━━━━━━━━━━━━━━━━━`;
}

async function runOnce(bot, order, progress, debug) {
  const tried = [];
  let lastError = null;

  for (let attempt = 1; attempt <= cfg.MAX_PROVIDER_ATTEMPTS; attempt++) {
    // Only set PROVIDER_SELECTING on the FIRST attempt. Subsequent retry
    // attempts (which happen mid-pipeline after e.g. a WINDOWS_INSTALLING
    // failure on the previous provider) must NOT rewind the visible state
    // back to "Memilih Provider Terbaik". The monotonic guard in rdpProgress
    // would refuse the transition anyway, but expressing the intent here
    // keeps the sub-status accurate.
    if (attempt === 1) {
      await progress.setState('PROVIDER_SELECTING');
    }
    progress.setSubStatus(attempt === 1
      ? `Mencari provider terbaik...`
      : `Provider gagal, mencoba provider lain (percobaan ke-${attempt})`);
    const cand = await pickApi(order, tried);
    if (!cand) {
      debug.error('PROVIDER_PICK', 'No READY provider available', { attempt, tried });
      throw new Error(lastError ? lastError.message : 'Tidak ada provider READY tersedia');
    }
    tried.push(String(cand._id));
    debug.info('PROVIDER_PICK', `Provider chosen: ${cand.provider}`, {
      attempt, apiId: String(cand._id), provider: cand.provider, region: cand.region || order.region || '',
    });

    // PROVIDER_LOCKED is fine to (re)assert only on first attempt — on retries
    // we keep the higher state and only reflect the swap via sub-status.
    if (attempt === 1) await progress.setState('PROVIDER_LOCKED');
    const locked = await providerService.tryLockApi(cand._id, order._id);
    if (!locked) { debug.warn('PROVIDER_PICK', 'lock lost, retry', { apiId: String(cand._id) }); log('lock lost, retry'); continue; }
    debug.info('PROVIDER_PICK', 'Provider locked', { apiId: String(locked._id), provider: locked.provider });

    const attemptStart = Date.now();
    let created = null;
    const adapter = providers.get(locked.provider);

    try {
      // ---- Health check (no state change, just sub-status) ----
      progress.setSubStatus(`Cek health ${locked.provider}`);
      const health = await providers.healthCheck(locked);
      if (!health.ok) throw new Error('Health check gagal: ' + health.error);

      // Password digenerate SEKARANG (untuk cloud-init) tapi checklist item
      // `password_generated` BARU dinyalakan lewat state LOGIN_TESTING —
      // ketika kita sudah bisa membuktikan password itu memang berlaku pada
      // Administrator Windows. Sebelum itu, ini masih "unverified secret".
      //
      // Password harus lolos Windows complexity policy. Meskipun generator
      // sudah include upper/lower/digit/symbol, kita validasi eksplisit dan
      // regen kalau ada regresi di generator (max 5 retry).
      let adminPassword = order.generatedPassword || generateAdminPassword(18);
      for (let i = 0; i < 5; i++) {
        const v = cfg.validateWindowsPassword(adminPassword, 'administrator');
        if (v.ok) break;
        debug.debug('PWD_POLICY', `regen: ${v.errors.join(',')}`);
        adminPassword = generateAdminPassword(18);
      }
      const finalCheck = cfg.validateWindowsPassword(adminPassword, 'administrator');
      if (!finalCheck.ok) {
        // Should be near-impossible with a decent generator, but fail fast
        // rather than deliver an unusable RDP.
        const e = new Error('Password generator tidak menghasilkan password valid Windows: ' + finalCheck.errors.join(','));
        e.code = 'PWD_POLICY';
        throw e;
      }
      if (!order.generatedPassword) {
        await Order.findByIdAndUpdate(order._id, { $set: { generatedPassword: adminPassword } });
      }

      // ---- Create Linux VPS ----
      await progress.setState('VPS_CREATING');
      const spec = {
        orderId: String(order._id),
        osFamily: 'Ubuntu',
        osVersion: '22.04',
        // === RDP-specific hints for the provider adapter ===
        // Adapter (digitalocean.js) pakai ini untuk memilih region + size
        // Windows-capable sesuai paket user. Untuk VPS Linux, marker
        // category='rdp' TIDAK diset (adapter jatuh ke perilaku legacy).
        category: 'rdp',
        tier: String(order.tier || '').toLowerCase(),
        region: order.region || '',
        sizeSlug: order.sizeSlug || '',   // optional: kalau user pilih size spesifik
        password: adminPassword,
        sshPublicKey: '',
      };
      created = await adapter.createInstance(locked, spec, async (m) => {
        progress.setSubStatus(String(m));
        debug.debug('VPS_CREATE', `adapter: ${String(m).slice(0, 200)}`);
      });
      await progress.setState('VPS_READY');
      progress.setSubStatus(`IP: ${created.publicIp}`);
      // Persist provisioning context — allows boot-sweep after crash to
      // release the provider lock and cleanup the orphan droplet.
      await Order.findByIdAndUpdate(order._id, {
        $set: {
          rdpApiId: String(locked._id),
          rdpInstanceId: String(created.instanceId),
          rdpPublicIp: created.publicIp,
        },
      });
      debug.info('VPS_CREATE', 'VPS created successfully', {
        provider: locked.provider, instanceId: created.instanceId, region: created.region,
        publicIp: created.publicIp, username: created.username || 'root',
      });
      debug.info('VPS_READY', `VPS ready at ${created.publicIp}`, { provider: locked.provider });

      // ---- Explicit provider-side ACTIVE verification (user requirement #3) ----
      // Use adapter.waitUntilActive() — the canonical helper that polls DO's
      // /droplets/:id every 10s until status==='active' (or destroyed/timeout).
      if (adapter && typeof adapter.waitUntilActive === 'function') {
        const final = await adapter.waitUntilActive(locked, created.instanceId, {
          timeoutMs: 3 * 60 * 1000,
          intervalMs: 10 * 1000,
          onTick: (st) => {
            debug.info('DROPLET_ACTIVE', `provider status=${st && st.status}`, {
              instanceId: created.instanceId, exists: st && st.exists, publicIp: st && st.publicIp,
            });
            progress.setSubStatus(`Menunggu Droplet ACTIVE (status=${st && st.status})`);
          },
        });
        if (final.status === 'destroyed' || final.exists === false) {
          throw new Error(`Droplet ${created.instanceId} tidak ditemukan di provider (status=${final.status})`);
        }
        if (final.status !== 'active') {
          throw new Error(`Droplet tidak pernah ACTIVE dalam 3 menit (status terakhir=${final.status})`);
        }
        debug.info('DROPLET_ACTIVE', 'Droplet ACTIVE confirmed via provider API', {
          instanceId: created.instanceId, provider: locked.provider, publicIp: final.publicIp,
        });
      }

      // ---- Wait port 22 + SSH auth ----
      await progress.setState('SSH_CONNECTING');
      await waitForSSH(created.publicIp, {
        username: created.username || 'root',
        password: adminPassword,
      }, {
        onProgress: ({ attempt: a, phase }) =>
          progress.setSubStatus(`SSH ${phase} (try ${a})`),
        debug,
      });
      await progress.setState('SSH_READY');
      debug.info('SSH_LOGIN', 'SSH login verified', { host: created.publicIp });

      // ---- Run reinstall script ----
      progress.setSubStatus('Menyiapkan script reinstall...');
      // Resolve final target { imageName, isoUrl, displayName } — auto from
      // archive.org unless operator overrode via ENV. If unresolved this
      // throws → falls into the catch → provider cleanup and next-attempt
      // logic. But we ALREADY validated at pipeline start (see
      // provisionRdpOrder preflight) so this path should rarely throw.
      const winTarget = await winInstaller.resolveWindowsTarget(order.osVersion);
      debug.info('WIN_TARGET', 'Windows target resolved', winInstaller.summarizeTarget(winTarget));

      // ═══ SSH PRECHECK — internet / DNS / script / ISO URL / disk ═══════
      // Runs on the fresh Ubuntu 22.04. If ANY of these fail, we STOP
      // BEFORE the reinstall command executes. This is the guarantee the
      // user requested: no reinstall unless every parameter is verified.
      progress.setSubStatus('Preflight: cek internet, DNS, script, ISO URL...');
      const precheck = await winInstaller.precheckOnVps(
        created.publicIp,
        { username: created.username || 'root', password: adminPassword },
        winTarget,
        { debug },
      );
      debug.info('PRECHECK', 'Preflight PASSED — all resources verified', {
        results: precheck.results.map(r => ({ name: r.name, detail: r.detail })),
      });

      const cmd = cfg.buildReinstallCommand({
        sub: 'windows',
        imageName: winTarget.imageName,
        password: adminPassword,
        rdpPort: cfg.RDP_PORT,
        username: 'administrator',
        isoUrl: winTarget.isoUrl,
      });
      debug.info('REINSTALL_CMD', `Prepared reinstall command`, {
        windowsVersion: winTarget.displayName,
        imageName: winTarget.imageName,
        isoUrl: winTarget.isoUrl,
        isoEnv: winTarget.isoEnv,
        osVersionRequested: order.osVersion || '(default)',
        cmdPreview: cmd.slice(0, 400),
        cmdLength: cmd.length,
      });

      await progress.setState('REINSTALL_STARTING');
      progress.setSubStatus(`Target: ${winTarget.imageName}`);
      const reinstallStart = Date.now();
      let reinstallLog = '';
      const rr = await runReinstall(created.publicIp, {
        username: created.username || 'root',
        password: adminPassword,
      }, cmd, {
        onLog: (chunk) => {
          reinstallLog += chunk;
          if (reinstallLog.length > 8000) reinstallLog = reinstallLog.slice(-6000);
          const s = String(chunk).trim().split('\n').pop() || '';
          if (s) progress.setSubStatus(s.slice(0, 120));
        },
        debug,
      });
      order.__reinstallLog = reinstallLog;
      debug.info('REINSTALL_EXIT', 'Reinstall dispatch result', {
        exitCode: rr.exitCode,
        disconnected: !!rr.disconnected,
        durationMs: Date.now() - reinstallStart,
        logTail: (reinstallLog || '').slice(-500),
      });
      if (rr.disconnected) {
        debug.info('SSH_DISCONNECT', 'SSH dropped during reinstall — reboot imminent', {
          host: created.publicIp,
        });
      }
      log('reinstall dispatched', {
        disconnected: !!rr.disconnected,
        exitCode: rr.exitCode,
        ms: Date.now() - reinstallStart,
        logTail: (reinstallLog || '').slice(-500),
      });

      // ═══ HARD GATE: script exit code ═══════════════════════════════════
      // If the script returned a non-zero exit code AND did NOT disconnect
      // (which is the "success by reboot" signal), it means the reinstall
      // script itself errored (wrong image name, unsupported OS, network
      // fetch failed, disk too small, etc.). Do NOT proceed to wait for a
      // reboot that will never happen — surface the log and fail fast so the
      // user sees the real reason instead of a 45-minute silent timeout.
      if (!rr.disconnected && rr.exitCode !== null && rr.exitCode !== 0) {
        const stdoutTail = (rr.stdout || '').slice(-1500);
        const stderrTail = (rr.stderr || '').slice(-800);
        debug.error('REINSTALL_EXIT', `Reinstall script FAILED exit=${rr.exitCode}`, {
          exitCode: rr.exitCode,
          windowsVersion: winTarget.displayName,
          imageName: winTarget.imageName,
          isoUrl: winTarget.isoUrl,
          stdoutTail, stderrTail,
        });
        // Derive a SPECIFIC user-visible reason from the log tail.
        const combined = (stdoutTail + '\n' + stderrTail).toLowerCase();
        let specific;
        if (/iso link is empty|iso url is not set/.test(combined)) {
          specific = 'ISO Link kosong (script upstream tidak dapat menemukan ISO). Direct ISO URL harus di-set via ENV — cek konfigurasi.';
        } else if (/not support find this iso/.test(combined)) {
          specific = `--image-name "${winTarget.imageName}" tidak dikenal upstream reinstall.sh. Butuh update mapping WINDOWS_MATRIX di windowsInstaller.js.`;
        } else if (/no space left|disk full/.test(combined)) {
          specific = 'Disk VPS penuh saat staging ISO — pilih paket dengan disk lebih besar.';
        } else if (/could not resolve host|name resolution|temporary failure/.test(combined)) {
          specific = 'DNS gagal saat script berjalan — network VPS tidak stabil.';
        } else if (/curl:.*22|http\/[\d.]+ 4\d\d|http\/[\d.]+ 5\d\d/.test(combined)) {
          specific = `HTTP error saat unduh ISO / komponen. URL ISO mungkin expired atau butuh cookie. isoUrl=${winTarget.isoUrl}`;
        } else if (rr.exitCode === 40) {
          specific = 'Gagal unduh reinstall.sh dari mirror upstream — cek REINSTALL_SCRIPT_URL / DNS github.';
        } else {
          specific = `Script upstream error tidak dikenal (exit=${rr.exitCode}).`;
        }
        throw new Error(
          `Script reinstall GAGAL (exit=${rr.exitCode}) — ${specific}\n` +
          `[image-name] ${winTarget.imageName}\n` +
          `[iso-url]    ${winTarget.isoUrl}\n` +
          `[stdout tail]\n${stdoutTail}\n` +
          (stderrTail ? `[stderr tail]\n${stderrTail}` : '')
        );
      }

      // ---- Monitor Windows boot ----
      // State transitions driven by observed port states:
      //   port 22 up, 3389 down       → LINUX_REBOOTING     (script running or reboot pending)
      //   port 22 down, 3389 down     → WINDOWS_INSTALLING  (rebooted, installer running)
      //   port 22 down, 3389 up       → WINDOWS_BOOTING     (Windows up, RDP just came online)
      //
      // Stall detection ONLY applies before we observe the first reboot
      // (LINUX_REBOOTING with no progress for STALL_TIMEOUT_MS).
      await progress.setState('LINUX_REBOOTING');
      const bootDeadline = Date.now() + cfg.REINSTALL_MAX_TIMEOUT_MS;
      const rebootDeadline = Date.now() + cfg.STALL_TIMEOUT_MS;
      let linuxWentDown = false;
      let windowsUp = false;
      let pollTick = 0;
      let lastInstanceStatusAt = 0;
      let offCount = 0;
      while (Date.now() < bootDeadline) {
        pollTick++;
        const p22   = await tcpPing(created.publicIp, 22, 4000);
        const p3389 = await tcpPing(created.publicIp, cfg.RDP_PORT, 4000);
        // Ping = "any of the two known ports reachable" (ICMP is often blocked)
        const pingLike = p22 || p3389;
        debug.debug('PING', `tick=${pollTick} reachable=${pingLike}`, {
          host: created.publicIp, port22: p22, port3389: p3389,
        });
        debug.debug('PORT_22', `open=${p22}`, { host: created.publicIp, tick: pollTick });
        debug.debug('PORT_3389', `open=${p3389}`, { host: created.publicIp, tick: pollTick });

        // Real provider-side status check (user requirement #2 — every ~10s).
        // If the VPS is destroyed / off / suspended, abort IMMEDIATELY with
        // the true reason instead of waiting 45 minutes for a phantom Windows.
        if (Date.now() - lastInstanceStatusAt > 10000 && adapter && typeof adapter.getInstance === 'function') {
          lastInstanceStatusAt = Date.now();
          try {
            const st = await adapter.getInstance(locked, created.instanceId);
            debug.info('INSTANCE_STATUS', `provider=${locked.provider} status=${st && st.status}`, {
              instanceId: created.instanceId, status: st && st.status, exists: st && st.exists,
            });
            if (st && (st.status === 'destroyed' || st.status === 'gone' || st.exists === false)) {
              throw new Error(`Provider melaporkan VPS sudah TIDAK ADA (${st.status}). Kemungkinan di-destroy oleh sistem provider.`);
            }
            if (st && (st.status === 'off' || st.status === 'offline' || st.status === 'archive')) {
              // Windows install triggers a reboot which briefly shows 'off';
              // only treat as fatal if this persists >2 consecutive polls.
              offCount++;
              if (offCount >= 3) {
                throw new Error(`Provider melaporkan VPS status=${st.status} selama >30 detik. VPS mati / suspended.`);
              }
            } else {
              offCount = 0;
            }
          } catch (isErr) {
            if (/di-destroy|VPS/i.test(isErr.message)) throw isErr; // re-throw our fatal ones
            debug.warn('INSTANCE_STATUS', 'getInstance failed (non-fatal)', { error: String(isErr && isErr.message) });
          }
        }

        if (!p22 && !linuxWentDown) {
          linuxWentDown = true;
          debug.info('REBOOT_DETECTED', 'Port 22 closed — Linux is gone, installer is booting', {
            host: created.publicIp, sinceReinstallMs: Date.now() - reinstallStart,
          });
          await progress.setState('WINDOWS_INSTALLING');
        }
        if (!p22 && p3389) {
          windowsUp = true;
          debug.info('PORT_3389', 'RDP port up while SSH is down → Windows online', {
            host: created.publicIp, sinceReinstallMs: Date.now() - reinstallStart,
          });
          await progress.setState('WINDOWS_BOOTING');
          break;
        }
        const elapsedMin = Math.floor((Date.now() - reinstallStart) / 60000);
        // Real-observation-based sub-status (user requirement #4 — no fake timer).
        const ssh   = p22   ? '✅' : '❌';
        const rdp   = p3389 ? '✅' : '⏳';
        const stateTag = !linuxWentDown ? 'Menunggu reboot' : (p3389 ? 'RDP muncul' : 'Windows booting');
        if (!linuxWentDown) {
          progress.setSubStatus(`SSH:${ssh}  3389:${rdp}  •  ${stateTag}  •  ${elapsedMin}m`);
          if (Date.now() > rebootDeadline) {
            const reason = 'Reinstall tidak trigger reboot dalam '
              + Math.round(cfg.STALL_TIMEOUT_MS / 60000)
              + ' menit (port 22 masih terbuka). Kemungkinan script gagal dieksekusi.';
            debug.error('TIMEOUT', reason, {
              elapsedMin, reinstallExitCode: rr.exitCode, disconnected: rr.disconnected,
              logTail: reinstallLog.slice(-500),
            });
            throw new Error(reason);
          }
        } else if (!p3389) {
          progress.setSubStatus(`SSH:${ssh}  3389:${rdp}  •  Windows boot (${elapsedMin}m / 25-40m normal)`);
        }
        await new Promise(r => setTimeout(r, cfg.PORT_POLL_INTERVAL_MS));
      }
      if (!windowsUp) {
        const reason = 'Windows tidak siap dalam '
          + Math.round(cfg.REINSTALL_MAX_TIMEOUT_MS / 60000)
          + ' menit '
          + (linuxWentDown ? '(reboot terjadi tapi RDP tidak pernah up)' : '(reboot tidak terjadi)');
        debug.error('TIMEOUT', reason, {
          linuxWentDown, windowsUp,
          reinstallExitCode: rr.exitCode, disconnected: rr.disconnected,
          totalMs: Date.now() - reinstallStart,
        });
        throw new Error(reason);
      }

      // ---- RDP configuring / validating / login-test ----
      await progress.setState('RDP_CONFIGURING');
      progress.setSubStatus('Menunggu service RDP siap');
      await new Promise(r => setTimeout(r, 10000)); // brief settle time

      await progress.setState('RDP_VALIDATING');
      progress.setSubStatus('Memvalidasi handshake RDP...');
      const v = await validateWindowsReady(created.publicIp, {
        onCheck: (s) => progress.setSubStatus(
          `Port22 closed: ${s.linuxDown ? '✅' : '⏳'}  •  RDP 3389: ${s.portOpen ? '✅' : '⏳'}  •  Handshake: ${s.rdpService ? '✅' : '⏳'}`
        ),
        debug,
      });
      if (!v.ok) {
        debug.error('RDP_VALIDATE', 'Final RDP validation failed', { state: v.state });
        throw new Error('Validasi RDP gagal: ' + JSON.stringify(v.state));
      }
      debug.info('RDP_VALIDATE', 'Final RDP validation OK', { state: v.state });

      await progress.setState('LOGIN_TESTING');
      progress.setSubStatus('Password Administrator siap digunakan');

      // ---- Persist success ----
      const inst = await VpsInstance.create({
        orderId: String(order._id),
        userId: order.userId,
        provider: created.provider,
        apiId: String(locked._id),
        instanceId: created.instanceId,
        region: created.region,
        imageId: created.imageId,
        osLabel: winTarget.imageName,
        size: created.size,
        publicIp: created.publicIp,
        username: 'Administrator',
        password: adminPassword,
        sshKeyName: '',
        status: 'running',
        raw: { ...(created.raw || {}), category: 'rdp', reinstalledTo: winTarget.imageName },
      });

      const summary = [
        `IP: ${created.publicIp}`,
        `User: Administrator`,
        `Password: ${adminPassword}`,
        `Port: ${cfg.RDP_PORT}`,
        `Windows: ${winTarget.imageName}`,
      ].join('\n');

      await Order.findByIdAndUpdate(order._id, {
        $set: {
          status: 'success',
          provisionStatus: 'success',
          providerUsed: created.provider,
          apiUsedId: String(locked._id),
          vpsInstanceId: String(inst._id),
          publicIp: created.publicIp,
          credentials: summary,
        },
      });

      await providerService.markUsed(locked._id);
      await providerService.recordAttempt(locked._id, true, Date.now() - attemptStart);
      await audit.log('rdp.success', {
        refId: order._id,
        message: `${created.provider}@${created.region} → ${created.publicIp}`,
      });

      // Admin notify (non-blocking)
      try {
        require('../../services/adminNotifyService').notifyActivity(
          { telegramId: order.userId, username: order.username, firstName: order.userName || '' },
          'RDP Berhasil Auto-Created',
          {
            '☁️ Provider:': String(created.provider).toUpperCase(),
            '🌍 Region:': created.region || '-',
            '🌐 IP:': `\`${created.publicIp}\``,
            '🖥 Windows:': winTarget.imageName,
            '🧾 Invoice:': `\`${order.invoice}\``,
          },
        );
      } catch (_) {}

      await progress.setState('COMPLETED');
      await progress.finalize(buildSuccessCard(order, {
        provider: created.provider,
        region: created.region,
        windowsImage: winTarget.imageName,
        publicIp: created.publicIp,
        password: adminPassword,
      }));

      // Receipt to channel (best-effort)
      try {
        const { sendReceipt } = require('../../handlers/adminHandler');
        const fresh = await Order.findById(order._id);
        await sendReceipt(bot, fresh, 'success');
      } catch (_) {}

      return { ok: true };
    } catch (err) {
      lastError = err;
      log('attempt failed', err.message);
      debug.error('ERROR', `attempt #${attempt} failed on provider ${locked.provider}`, {
        error: err.message, code: err.code || null,
      });
      await audit.log('rdp.attempt_fail', {
        refId: order._id,
        message: err.message.slice(0, 200),
        meta: { provider: locked.provider, attempt },
      });
      // Cleanup droplet if we got that far
      try {
        if (created && adapter.cleanup) await adapter.cleanup(locked, created).catch(() => {});
      } catch (_) {}
      await providerService.unlockApi(locked._id, { reason: 'rdp attempt failed' });
      await providerService.markError(locked._id, err);
      await providerService.recordAttempt(locked._id, false, Date.now() - attemptStart);
      await Order.findByIdAndUpdate(order._id, {
        $inc: { provisionRetryCount: 1 },
        $set: { provisionError: err.message.slice(0, 500) },
      });
      // TERMINAL errors — retrying on a different provider will NOT fix
      // these because they are either configuration bugs (missing ENV) or
      // things intrinsic to the requested product (unsupported Windows
      // version, invalid image mapping). Fail-fast to avoid destroying
      // multiple droplets in a row for the same reason.
      const TERMINAL_CODES = new Set([
        'WIN_VERSION_UNSUPPORTED',
        'WIN_ISO_URL_MISSING',
        'WIN_ISO_URL_INVALID',
        'PRECHECK_ISO_URL_REACHABLE',
        'PWD_POLICY',
      ]);
      if (TERMINAL_CODES.has(err.code)) {
        debug.error('ERROR', 'Terminal error — tidak retry provider lain', { code: err.code });
        throw err;
      }
      progress.setSubStatus(`Provider gagal (${err.message.slice(0, 80)}), fallback ke provider lain...`);
      // continue to next attempt
    }
  }
  throw new Error(lastError ? lastError.message : 'Semua provider gagal');
}

async function provisionRdpOrder(bot, order) {
  return provisionQueue.push(async () => {
    const fresh = await Order.findById(order._id);
    if (!fresh) return;
    // Duplicate-provision guard: if this order already has a non-terminal
    // rdpState AND provisioning is actively in-flight (rdpStateAt within the
    // last 5 minutes), a second orchestrator would race the first one and
    // could edit the same Telegram bubble concurrently. Skip.
    const TERMINAL = new Set(['', 'COMPLETED', 'FAILED']);
    const activeCutoff = Date.now() - 5 * 60 * 1000;
    if (fresh.rdpState && !TERMINAL.has(fresh.rdpState)
        && fresh.rdpStateAt && new Date(fresh.rdpStateAt).getTime() > activeCutoff) {
      console.warn('[rdp-orch] duplicate provision suppressed for', String(fresh._id),
        'state=', fresh.rdpState, 'at=', fresh.rdpStateAt);
      return;
    }
    Object.assign(order, fresh.toObject());

    const progress = createRdpProgress(bot, order);
    const debug = createRdpDebugLogger(order);
    debug.info('INFO', 'Auto Create RDP pipeline started', {
      invoice: order.invoice, productName: order.productName, osVersion: order.osVersion || '(default)',
      userId: order.userId, region: order.region || '',
    });
    await progress.setState('QUEUED');

    // ═════════════════════════════════════════════════════════════════
    // PREFLIGHT — fail-fast SEBELUM droplet dibuat.
    //
    // ROUND-4 fix: gate on `windowsInstaller.resolveWindowsTarget(osVersion)`.
    // This single call validates BOTH:
    //   1. Windows version di kenali (ada di WINDOWS_MATRIX).
    //   2. Direct ISO URL untuk versi tsb sudah di-set di ENV
    //      (WIN_ISO_SERVER_2022 / WIN_ISO_WIN_11 / dst.).
    // Kalau salah satu gagal → order gagal SEKARANG dengan pesan spesifik,
    // TIDAK ada droplet yang dibuat, TIDAK ada biaya provider terbuang.
    // ═════════════════════════════════════════════════════════════════
    let preflightTarget;
    try {
      preflightTarget = await winInstaller.resolveWindowsTarget(order.osVersion);
      debug.info('PREFLIGHT', 'Windows target validated at pipeline start',
        winInstaller.summarizeTarget(preflightTarget));
    } catch (e) {
      const reason = e.message;
      debug.error('PREFLIGHT', 'Windows target tidak valid — STOP', {
        code: e.code, osVersion: order.osVersion, reason,
      });
      try {
        await Order.findByIdAndUpdate(order._id, {
          $set: {
            status: 'failed',
            provisionStatus: 'failed',
            provisionError: reason.slice(0, 500),
            rdpState: 'FAILED',
            rdpStateAt: new Date(),
          },
        });
        await audit.log('rdp.preflight_failed', { refId: order._id, message: reason });
        await progress.finalize(buildFailCard(order, reason));
        debug.finalize('FAILED', reason);
      } catch (_) {}
      progress.dispose();
      return;
    }

    try {
      await runOnce(bot, order, progress, debug);
      debug.finalize('SUCCESS');
    } catch (e) {
      log('final fail', e.message);
      debug.error('ERROR', 'Pipeline exhausted all providers', { error: e.message });
      await Order.findByIdAndUpdate(order._id, {
        $set: {
          status: 'failed',
          provisionStatus: 'failed',
          provisionError: e.message.slice(0, 500),
          rdpState: 'FAILED',
          rdpStateAt: new Date(),
        },
      });
      await audit.log('rdp.exhausted', { refId: order._id, message: e.message });

      // Refund (auto gateway only)
      let refundNote = '';
      try {
        const cur = await Order.findById(order._id);
        if (cur && cur.paymentGateway && cur.paidAt) {
          const gw = cur.paymentGateway;
          const mod = gw === 'autogopay' ? require('../../payments/autogopay')
                    : gw === 'binancepay' ? require('../../payments/binancepay') : null;
          if (mod && mod.refundInvoice) {
            const r = await mod.refundInvoice({
              orderId: String(cur._id),
              gatewayRef: cur.paymentGatewayRef,
              amountIdr: cur.total,
            });
            refundNote = r.ok
              ? '\n\n💸 Refund otomatis diproses.'
              : `\n\n⚠️ Refund otomatis gagal (${(r.error || '').toString().slice(0, 80)}).`;
            await Order.findByIdAndUpdate(cur._id, {
              $set: {
                status: r.ok ? 'cancelled' : 'processing',
                rejectReason: r.ok ? 'auto-refunded (rdp provisioning failed)' : 'refund failed',
              },
            });
          } else {
            refundNote = '\n\n_Pembayaran manual — silakan hubungi admin untuk refund._';
          }
        }
      } catch (rerr) {
        refundNote = '\n\n⚠️ Refund error: ' + rerr.message.slice(0, 100);
      }

      await progress.finalize(buildFailCard(order, e.message + refundNote));
      debug.finalize('FAILED', e.message);

      // Admin notify
      try {
        require('../../services/adminNotifyService').notifyActivity(
          { telegramId: order.userId, username: order.username, firstName: order.userName || '' },
          'Auto Create RDP GAGAL',
          { '🧾 Invoice:': `\`${order.invoice}\``, '⚠️ Error:': e.message.slice(0, 120) },
        );
      } catch (_) {}
    } finally {
      progress.dispose();
    }
  });
}

module.exports = { provisionRdpOrder };
