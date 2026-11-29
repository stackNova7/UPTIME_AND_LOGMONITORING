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
