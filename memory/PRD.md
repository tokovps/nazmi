# Auto Create RDP — Root Cause Audit & Fix (Round 5, Zero-Config)

## Original problem
Bot Telegram Auto Create RDP (DO). Modul reinstall Windows gagal:
"iso url is not set / Attempting to find it automatically / ISO Link is empty
/ script exit=1". Windows tidak pernah mulai install.

## Root cause (audit reinstall.sh v2026 line 1514–1552)
Script upstream tanpa `--iso` → scrape massgrave.dev → dapat URL Microsoft
yang butuh session cookie → `test_url_grace` FAIL → fallback prompt
interaktif `read` → SSH non-interactive stdin = EOF → `error_and_exit`.

## Fix (Round 5 — fully-automated, no operator config)

### Sumber ISO otomatis
Bot resolve Direct ISO URL dari **archive.org** setiap kali order masuk.
Archive.org identifier per versi Windows di-curated dalam `WINDOWS_MATRIX`
(Server 2019/2022/2025 + Windows 10/11).

Semua 5 URL diverifikasi live (2026-01): 4.5–5.9 GB, content-type
application/x-iso9660-image, direct-downloadable via curl tanpa cookie.

### Kenapa bukan Microsoft langsung?
Semua sumber Microsoft (fwlink, gravesoft.dev/msdl, os.click,
software.download.prss.microsoft.com) memerlukan session cookie fresh dan
akan ditolak oleh Microsoft's "Sentinel" dari IP datacenter. Sudah diuji.

### Operator override
ENV `WIN_ISO_<VERSION>` masih tersedia (opsional). Kalau di-set, bot pakai
URL itu. Kalau tidak di-set, bot pakai archive.org otomatis.

### File yang diubah (5 file, sesuai instruksi user)
- `src/provision/rdp/windowsInstaller.js` (BARU) — resolver async +
  precheck 6-probe via SSH
- `src/provision/rdp/rdpConfig.js` — `buildReinstallCommand` wajib `isoUrl`,
  pass `--iso "<URL>"`, log lengkap parameter
- `src/provision/rdp/rdpOrchestrator.js` — await resolver di preflight +
  await resolver + precheck sebelum reinstall + derive alasan spesifik
- `src/provision/rdp/rdpSSH.js` — expose stdout/stderr terpisah di
  runReinstall
- `src/providers/digitalocean.js` — TIDAK disentuh

### Yang TIDAK disentuh
UI Telegram, admin panel, reward, broadcast, payment, flow VPS Linux.

## What's implemented (2026-01)
- ✅ archive.org auto-resolver (5/5 versi live-verified)
- ✅ ENV override tetap tersedia (opsional)
- ✅ `--iso "<URL>"` mandatory di reinstall command
- ✅ Precheck SSH 6-probe (internet, DNS iso, DNS script, script download,
  ISO HEAD ≥ 100 MB, disk ≥ 15 GB)
- ✅ Fail-fast di preflight (sebelum droplet dibuat) kalau versi tidak
  dikenal / URL tidak reachable
- ✅ Full logging (command, stdout, stderr, exit code, imageName, isoUrl,
  windowsVersion, isoSource, isoSizeMb, archiveId)
- ✅ Hard-gate exit code + derive alasan teknis spesifik dari log tail
- ✅ Terminal error codes tidak retry provider lain
- ✅ 53/53 tests PASS (6 round-4 + 8 round-3 + 11 static + 10 provider + 18 reward)

## Prioritized backlog
- **P1:** Live E2E test dengan DO token asli → verifikasi flow full sampai
  user menerima IP/user/pass/port
- **P2:** Auto-rotation antar archive.org identifiers kalau satu dihapus di
  future (fallback ke identifier lain untuk versi yang sama)
- **P2:** Support ARM64 Windows (butuh archiveId ARM64)

## Next Action Items
1. Deploy build baru → tidak perlu edit `.env` (zero-config)
2. Test order 1x Windows Server 2022 → verifikasi resolver +
  precheck + reinstall + monitor + kirim akun
3. Kalau perlu ISO ber-lisensi VLSC → set `WIN_ISO_*` di `.env`
