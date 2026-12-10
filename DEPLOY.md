# Deploying to a VPS

Tested target: Ubuntu 24.04, 2 GB RAM, Docker Engine with the Compose plugin. Images come from GHCR (built by CI on every push to main).

1. **DNS.** Point an A record for your domain at the server's IP.
2. **Firewall.** Allow only 22, 80 and 443 (`ufw allow OpenSSH && ufw allow 80,443/tcp && ufw enable`).
3. **Get the files.** `git clone https://github.com/stackNova7/UPTIME_AND_LOGMONITORING.git && cd UPTIME_AND_LOGMONITORING`
4. **Configure.** `cp .env.prod.example .env.prod`, then set `DOMAIN`, a long `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` (`openssl rand -hex 32` for each).
5. **Start.** `docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.prod up -d`
   Caddy gets a TLS certificate on first request. The API runs migrations on boot.
6. **Check.** Open `https://<domain>`, sign up, add a monitor. `docker compose ... logs -f worker` shows checks running.
7. **Update.** `docker compose ... pull && docker compose ... up -d`
8. **Back up.** `docker compose ... exec postgres pg_dump -U upm upm | gzip > upm-$(date +%F).sql.gz`

## Notes
- Package visibility: if GHCR images are private, run `docker login ghcr.io` with a token that has `read:packages`, or make the packages public.
- Only Caddy publishes ports. Postgres and Redis are not exposed.
- Single server, single Postgres, no replicas: a reboot means a short gap in checks, not data loss.

# Running it on your own computer (no server, no domain)

`docker-compose.home.yml` runs the whole stack on your own computer, and [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) gives it a permanent public address like `https://my-pc.tail1234.ts.net` with HTTPS, without a domain, a server or an open router port. Tested on Windows 11 with Docker Desktop.

Only the web app is published, and only on `127.0.0.1:8080`, so nothing on your network can reach it directly; Funnel forwards the public address to it. Postgres, Redis and the API stay on the private Docker network, and only the first account can sign up. It runs as the Docker project `upm-home`, with its own data, apart from a development stack started from the same folder.

1. **Tailscale.** Install it from https://tailscale.com/download/windows and sign in (the free Personal plan is enough). In the admin console under **DNS**, turn on **MagicDNS** and **HTTPS Certificates**.
2. **Configure.** From the repository root:
   ```powershell
   powershell -ExecutionPolicy Bypass -File deploy\home-setup.ps1
   ```
   It writes `.env.home` with this computer's Tailscale address and newly generated secrets, and never overwrites an existing one.
3. **Start.** The first build takes a few minutes. Migrations run when the API starts.
   ```powershell
   docker compose -p upm-home -f docker-compose.yml -f docker-compose.home.yml --env-file .env.home up -d --build
   ```
   Check it locally at http://127.0.0.1:8080/login. Signing in there will not work: sign-in only accepts the public address.
4. **Publish.** `--bg` keeps it on across restarts. If Tailscale says Funnel is not enabled for your tailnet, open the link it prints, approve, and run it again.
   ```powershell
   tailscale funnel --bg 8080
   ```
   If PowerShell says `tailscale` is not recognized, the window was opened before Tailscale was installed: open a new one, or call it by its full path, `& "C:\Program Files\Tailscale\tailscale.exe" funnel --bg 8080`.
5. **Sign up.** Open your `https://….ts.net` address and create your account. It is the only one: later sign-ups are refused (`ALLOW_SIGNUP=false` in `.env.home`).
6. **Keep it running.** Every outage this deployment has had came from these settings: once the laptop went to sleep, twice Docker did not come back after a restart.
   - Never sleep or hibernate while plugged in (battery behaviour is unchanged):
     ```powershell
     powercfg /change standby-timeout-ac 0; powercfg /change hibernate-timeout-ac 0
     ```
   - Start Docker at sign-in: in Docker Desktop, **Settings → General → Start Docker Desktop when you sign in**. Then check **Task Manager → Startup apps**: *Docker Desktop* must say **Enabled**. Windows can keep it disabled there even when Docker's own setting is on, and then Docker does not start.
   - Check that Windows can run that startup entry. Docker's per-user install can save it without quotes (`C:\Users\…\DockerDesktop\Docker Desktop.exe`). Windows then reads the path only up to the space, finds nothing, and skips Docker at every sign-in without an error, even with *Enabled* above. This prints the entry, and adds the quotes if they are missing:
     ```powershell
     $k = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'; $v = (Get-ItemProperty $k).'Docker Desktop'; if ($v -and $v -notlike '"*') { Set-ItemProperty $k 'Docker Desktop' ('"' + $v + '"') }; (Get-ItemProperty $k).'Docker Desktop'
     ```
   - Closing the lid can still put it to sleep. To keep serving with the lid closed: **Control Panel → Power Options → Choose what closing the lid does → When plugged in: Do nothing**.
   - Tailscale runs as a Windows service and remembers the Funnel setting, and the containers restart by themselves once Docker is up.

Everyday commands, from the repository root. This defines `upm` for the current PowerShell window, so you don't retype the compose options:
```powershell
function upm { docker compose -p upm-home -f docker-compose.yml -f docker-compose.home.yml --env-file .env.home @args }
```
- **Status and logs:** `upm ps` and `upm logs -f worker`
- **Update** after `git pull`: `upm up -d --build`
- **Stop:** `upm down` (data is kept). `tailscale funnel --bg 8080 off` takes the public address down.
- **Back up:** the dump is written inside the container and copied out, because PowerShell's `>` would save it as UTF-16, which cannot be restored. pg_dump warns about circular foreign keys in TimescaleDB's own tables; that is expected, and the restore below handles it.
  ```powershell
  upm exec -T postgres pg_dump -U upm -Fc -f /tmp/upm.dump upm; upm cp postgres:/tmp/upm.dump .\upm-backup.dump
  ```
- **Restore** a backup over the current data (it replaces everything). TimescaleDB needs `timescaledb_pre_restore()` before and `timescaledb_post_restore()` after:
  ```powershell
  upm stop api worker
  upm cp .\upm-backup.dump postgres:/tmp/upm.dump
  upm exec -T postgres psql -U upm -d postgres -c "DROP DATABASE upm WITH (FORCE)" -c "CREATE DATABASE upm"
  upm exec -T postgres psql -U upm -d upm -c "CREATE EXTENSION IF NOT EXISTS timescaledb" -c "SELECT timescaledb_pre_restore()"
  upm exec -T postgres pg_restore -U upm -d upm /tmp/upm.dump
  upm exec -T postgres psql -U upm -d upm -c "SELECT timescaledb_post_restore()"
  upm start api worker
  ```

## Get told when it goes down

The monitor cannot report its own outage, so something outside has to watch it. Point it at `https://<your address>/api/health`. That endpoint answers 200 only when the whole path works: Funnel, the web app, the API and the database. It answers 503 if the database is unreachable, or if the worker has stopped scheduling checks (an active monitor more than 5 minutes overdue). When the app or the computer is down, Funnel answers 502 or nothing at all.

**Main alarm: a hosted uptime service.** A free [Better Stack](https://betterstack.com/uptime) account checks every 3 minutes and emails you; free [UptimeRobot](https://uptimerobot.com) checks every 5 minutes. In Better Stack:
1. Sign up and choose **Uptime**, then **Create monitor**.
2. URL: your `https://….ts.net/api/health` address. Alert when the URL becomes unavailable. Check frequency: 3 minutes. Notify by email.
3. Stop the web app for a few minutes (`upm stop web`, then `upm start web`) to see the down and recovered emails arrive. On this deployment the down email arrived under 3 minutes after the web app stopped.

**Backup: the GitHub workflow.** `.github/workflows/home-watch.yml` asks the same address from GitHub, trying three times 20 s apart, and keeps one issue labelled `home-down` open and assigned to you while it fails: GitHub emails you when it opens and when it closes, and the issues keep a history of outages (they never contain your address). It is free and needs no account beyond GitHub, but it is not a timely alarm: its schedule says every 5 minutes, yet on this repository GitHub ran it twice in its first 16 hours. To turn it on:
1. In the repository on GitHub, open **Settings → Secrets and variables → Actions → New repository secret**. Name it `HOME_MONITOR_URL`, with your `https://….ts.net` address (nothing after it) as the value. A secret keeps the address out of the public code and the logs.
2. Under **Actions → Watch home server**, click **Run workflow** once, and check that the run says `Health check: HTTP 200`.
3. Make sure GitHub can email you: **Settings → Notifications** (your account) with email on for *Participating*.

Without the secret the workflow does nothing, so forks and copies stay quiet; deleting the secret turns it off. In a public repository GitHub also pauses scheduled workflows after 60 days without commits (it emails you first; re-enable it under Actions).

## Notes
- **Checks only run while this computer is on and online.** If it sleeps or loses its connection, nothing checks your sites. The outside alarm above tells you when that happens; a VPS avoids it.
- **Checks come from your home connection**, so a problem with your internet looks like every monitor going down at once.
- **The public address names this computer and your tailnet.** Funnel addresses get public HTTPS certificates, and certificate logs are public. Anyone who finds the address sees the sign-in page, and sign-ups stay closed after yours.
- **Monitors can reach your home network.** A monitor can check addresses on your home network (a router page, say), which is useful, and is one more reason the closed sign-up matters.
