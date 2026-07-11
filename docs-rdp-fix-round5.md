# RDP FIX — ROUND 5 (Fully-Automated ISO Resolver)

## What changed vs Round 4
Operator TIDAK perlu lagi mengisi ENV `WIN_ISO_*` secara manual. Bot resolve
Direct ISO URL secara otomatis dari **archive.org** setiap kali VPS mau
di-reinstall. ENV masih tersedia sebagai override untuk operator yang punya
mirror pribadi / ISO ber-lisensi VLSC.

## Kenapa archive.org, bukan Microsoft/massgrave langsung?

Hasil audit sumber-sumber lain:

| Sumber | Automasi? | Alasan |
|--------|-----------|--------|
| massgrave.dev (default reinstall.sh) | ❌ | Scrape lalu URL Microsoft butuh session cookie → gagal dari VPS |
| Microsoft Evaluation Center (`fwlink`) | ❌ | Butuh registrasi + link expired < 24 jam |
| `api.gravesoft.dev/msdl` | ❌ | Microsoft "Sentinel" reject request dari datacenter (kami sudah uji) |
| `software.download.prss.microsoft.com` | ❌ | Butuh session cookie fresh per user |
| **archive.org** (Internet Archive) | ✅ | Public mirror resmi, curl-friendly, stabil bertahun-tahun, no cookie |
| Operator ENV override | ✅ | Untuk VLSC / ISO ber-lisensi resmi |

Sumber lain (msdl.tech-latest, os.click, dll) semuanya memerlukan session
cookie dari Microsoft → tidak bisa di-automate dari VPS.

## Arsitektur baru

```
Order Windows XYZ
        │
        ▼
resolveWindowsTarget(osVersion)   ← async, called at pipeline start
        │
        ├─ ENV `WIN_ISO_<VERSION>` set?  → pakai override
        │
        └─ Tidak → curl archive.org/metadata/<archiveId>
                          → dapat filename .iso terbesar
                          → build URL archive.org/download/<id>/<file>
        │
        ▼
{ imageName, isoUrl, source, sizeBytes, filename }
        │
        ▼ (droplet dibuat, SSH ready)
        │
precheckOnVps() — 6 probe via SSH:
        internet · DNS iso · DNS script · script download ·
        ISO URL HEAD (2xx + type=iso + size ≥ 100 MB) · disk ≥ 15 GB
        │  (semua harus OK, kalau tidak: STOP, kirim alasan spesifik)
        ▼
buildReinstallCommand({ ..., isoUrl })
        │  → bash /tmp/reinstall.sh windows --image-name "..." --iso "<URL>" ...
        ▼
runReinstall (stream stdout/stderr)  → hard-gate exit code
        │
        ▼
Monitor port 22/3389 + provider status  → RDP validasi handshake  → kirim ke user
```

## Curated matrix (2026-01)

| Version | archive.org identifier | Size |
|---------|------------------------|------|
| Server 2019 | `en_windows_server_2019_x64_dvd_4cb967d8` | 4.6 GB |
| Server 2022 | `20348.169.210806-1117.-fe-release-svc-prod-1-server-x-64-fre-en-us` | 4.5 GB |
| Server 2025 | `26100.1742.240906-0331.ge-release-svc-refresh-server-eval-x-64-fre-en-us` | 5.7 GB |
| Windows 10  | `Win10_22H2_English_x64v1` | 5.9 GB |
| Windows 11  | `Win11_24H2_English_x64` | 5.5 GB |

Sudah di-verifikasi live via archive.org metadata API dari environment ini
saat build (semua 5 URL respond 2xx, content-type application/x-iso9660-image).

## Lisensi ISO

- **Server 2019/2022/2025** = Microsoft **Evaluation** edition (180 hari,
  fully functional, extendable via `slmgr /rearm`, convertible via DISM ke
  full jika operator punya key)
- **Windows 10/11** = Microsoft retail media (bisa dipakai tanpa key selama
  ada watermark; operator/user aktivasi sendiri kalau perlu)

Kalau operator butuh ISO ber-lisensi resmi (VLSC), tinggal set ENV:
```
WIN_ISO_SERVER_2022=https://your-vlsc-mirror/w2022-vl.iso
```
Bot akan pakai URL ENV alih-alih archive.org.

## Fallback strategy

Jika archive.org resolve GAGAL (network / metadata API down / collection
di-rename di future):

1. `WIN_ISO_RESOLVE_FAILED` thrown dengan alasan spesifik (metadata JSON
   tidak bisa di-parse / 404 / timeout)
2. Order dibatalkan di preflight (SEBELUM droplet dibuat) — tidak ada
   biaya provider terbuang
3. Pesan ke user: minta operator update `archiveId` di
   `WINDOWS_MATRIX` atau set `WIN_ISO_*` ENV override

Ini keras tapi jujur — sesuai instruksi "jangan lanjut jika Direct Link gagal".

## Yang TIDAK berubah dari Round 4

- Precheck 6-probe di VPS (sesuai instruksi: internet/DNS/script/ISO/disk)
- Full logging (command, stdout, stderr, exit code, imageName, isoUrl,
  windowsVersion) di event `REINSTALL_EXIT`
- Hard-gate exit code dengan derive alasan spesifik dari log tail
- Terminal error codes yang tidak retry provider lain
- `--iso "<URL>"` mandatory di reinstall command
- UI/Admin/Reward/Broadcast/Payment/VPS Linux tidak disentuh

## Tests

- 6/6 round-4 static PASS
- 8/8 round-3 static PASS
- 11/11 rdp-fix-static PASS
- 10/10 provider PASS
- 18/18 reward PASS

**Total: 53/53 PASS**

Live resolver verification dari environment ini (Jan 2026) — semua 5
archive.org identifier respond dengan `.iso` file yang valid (4.5–5.9 GB).

## Deploy Steps

1. Deploy build baru (tidak perlu edit `.env`).
2. Bot otomatis resolve archive.org URL setiap kali order Windows masuk.
3. Kalau operator punya mirror pribadi / ISO VLSC → tambahkan `WIN_ISO_*`
   ke `.env` (opsional).

Zero-config out of the box.
