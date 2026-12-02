# Deploying The Laterbase

The Laterbase runs as one Docker container on the VPS. Caddy, which already
serves the website, passes `https://laterbase.pstrong.co.uk` through to it and
looks after the certificate. The container is only reachable from the server
itself, and your tasks live in one file, `/opt/laterbase/data/laterbase.db`.

It needs its own subdomain rather than a path such as `pstrong.co.uk/laterbase`:
the app and Claude's connector both expect to sit at the root of a domain.

The code comes from your GitHub repository; your tasks, password and settings
never go into it (`data/` and `.env` are in `.gitignore`), so they are copied
to the server separately.

Commands marked **laptop** run in this project folder on your own machine;
everything else runs on the VPS. Replace `you@pstrong.co.uk` with how you SSH
in, and `YOUR-GITHUB-NAME` with your GitHub username.

## 1. Point the subdomain at the VPS

At your DNS provider, add an `A` record for `laterbase` pointing at the VPS's
IPv4 address (and an `AAAA` record for its IPv6 address, if it has one). Check
it has spread before step 10, because Caddy needs it to get the certificate:

```bash
dig +short laterbase.pstrong.co.uk
```

## 2. Check Docker and git are installed

```bash
docker compose version && git --version
```

If Docker is missing, install Docker Engine for your Linux version following
https://docs.docker.com/engine/install/, then let your user run it (log out and
back in afterwards):

```bash
sudo usermod -aG docker $USER
```

## 3. Put the code on GitHub

On github.com, create a new **private** repository called `the-laterbase`,
with no README, licence or .gitignore (or, in GitHub Desktop, use "Publish
repository" with "Keep this code private" ticked, and skip the commands below).

**Laptop:**

```bash
git remote add origin git@github.com:YOUR-GITHUB-NAME/the-laterbase.git
```

```bash
git push -u origin main
```

## 4. Let the VPS read the repository

The VPS gets its own key that can only read this one repository. Make it:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/laterbase_deploy -N "" -C "laterbase VPS"
```

```bash
cat ~/.ssh/laterbase_deploy.pub
```

On GitHub, open the repository → Settings → Deploy keys → Add deploy key.
Title it "VPS", paste the line, and leave "Allow write access" **unticked**.

Tell SSH to use that key for the repository:

```bash
printf '\nHost github-laterbase\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/laterbase_deploy\n  IdentitiesOnly yes\n' >> ~/.ssh/config
```

(If you made the repository public, skip this step and clone with
`https://github.com/YOUR-GITHUB-NAME/the-laterbase.git` below.)

## 5. Clone it

```bash
sudo mkdir -p /opt/laterbase && sudo chown $USER: /opt/laterbase
```

```bash
git clone github-laterbase:YOUR-GITHUB-NAME/the-laterbase.git /opt/laterbase
```

The first time, SSH asks whether to trust github.com: compare the fingerprint
with the ones listed on GitHub's "GitHub's SSH key fingerprints" page before
typing `yes`.

## 6. Settings

```bash
cd /opt/laterbase
```

```bash
printf 'LATERBASE_PUBLIC_URL=https://laterbase.pstrong.co.uk\nLATERBASE_API_TOKEN=\n' > .env && chmod 600 .env
```

`LATERBASE_PUBLIC_URL` must be exactly the address you'll open, with no
trailing slash. Leave `LATERBASE_API_TOKEN` empty unless you want scripts to
call the API; to set one, make it with `openssl rand -hex 32` and keep it in
your password manager. The other settings (port, database path, proxy) are
fixed in `compose.yaml`.

## 7. Your existing list

```bash
mkdir -p /opt/laterbase/data
```

**Laptop** — copy the database the Obsidian import already made (stop any
local server using it first):

```bash
scp data/laterbase.db you@pstrong.co.uk:/opt/laterbase/data/
```

Then hand the folder to the container's user (uid 1000):

```bash
sudo chown -R 1000:1000 /opt/laterbase/data
```

To start empty instead, skip the `scp` and just run the `chown`. To import
from the Markdown file on the server instead, copy `obsidian-list.md` into
`data/`, start the container (step 8), then run
`docker compose exec laterbase node src/cli/import-obsidian.ts /data/obsidian-list.md`.

## 8. Build and start it

```bash
cd /opt/laterbase && docker compose up -d --build
```

After a few seconds it should say `healthy`:

```bash
docker compose ps
```

```bash
curl -s http://127.0.0.1:8787/api/health
```

It restarts by itself if it crashes or the server reboots.

## 9. Set your password

```bash
docker compose exec laterbase node src/cli/set-password.ts
```

At least 10 characters. Running it again later changes the password and signs
every device and connected app out.

## 10. Add it to Caddy

Add this to your Caddyfile (usually `/etc/caddy/Caddyfile`), next to the
website's block:

```
laterbase.pstrong.co.uk {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8787
}
```

Check it, then reload Caddy (the website stays up):

```bash
caddy validate --config /etc/caddy/Caddyfile
```

```bash
sudo systemctl reload caddy
```

**If Caddy itself runs in Docker**, `127.0.0.1` means Caddy's own container.
Put both on one network instead, in a file `compose.override.yaml` next to
`compose.yaml` (it's in `.gitignore`, so updates won't touch it):

```yaml
networks:
  default:
    name: caddy
    external: true
```

(using the name of Caddy's network, from `docker network ls`), run
`docker compose up -d`, and use `reverse_proxy laterbase:8787` in the
Caddyfile.

## 11. Check it from outside

- Open https://laterbase.pstrong.co.uk and sign in. Your tasks should be there.
- On your phone, open the same address and use "Add to Home Screen".
- This should name `https://laterbase.pstrong.co.uk/mcp`; if it says `http://`
  or another address, recheck step 6:

```bash
curl -s https://laterbase.pstrong.co.uk/.well-known/oauth-protected-resource
```

## 12. Connect Claude

**Claude app / claude.ai**: Settings → Connectors → Add custom connector.
Name it "Laterbase" and use the URL `https://laterbase.pstrong.co.uk/mcp`.
Click Connect; a Laterbase page asks you to allow it (sign in there if asked).
Connectors added on claude.ai also work in the phone app. Turn it on for a
chat from the tools menu, then try "What's on my laterbase?" or the
`weekly_review` prompt.

**Claude Code**:

```bash
claude mcp add --transport http laterbase https://laterbase.pstrong.co.uk/mcp
```

then run `/mcp` inside Claude Code to sign in.

Connected apps are listed at the bottom of the History tab, with Disconnect.

## 13. Backups

A copy every night at 3am, keeping the newest 30, in `data/backups/`:

```bash
crontab -e
```

and add:

```
0 3 * * * cd /opt/laterbase && docker compose exec -T laterbase node src/cli/backup.ts >/dev/null
```

A backup on the same server won't survive losing the server, so now and then
pull them to your laptop (**laptop**):

```bash
rsync -av you@pstrong.co.uk:/opt/laterbase/data/backups/ ~/laterbase-backups/
```

**To restore** a backup:

```bash
cd /opt/laterbase && docker compose stop
```

```bash
sudo cp data/backups/laterbase-2026-12-02T030000.db data/laterbase.db && sudo rm -f data/laterbase.db-wal data/laterbase.db-shm && sudo chown 1000:1000 data/laterbase.db
```

```bash
docker compose start
```

## Updating

**Laptop** — commit your changes and push them:

```bash
git push
```

Then on the VPS, fetch them, rebuild and restart (a few seconds of downtime;
your data and settings are untouched):

```bash
cd /opt/laterbase && git pull --ff-only && docker compose up -d --build && docker image prune -f
```

## When something's wrong

| Symptom | Look at |
|---|---|
| Caddy shows a 502 error | `docker compose ps` and `docker compose logs --tail 50`: the container isn't running |
| Container keeps restarting with "permission denied" or "unable to open database" | `sudo chown -R 1000:1000 /opt/laterbase/data` |
| Caddy can't get a certificate | The DNS record from step 1; `journalctl -u caddy --since "10 min ago"` |
| Claude's connector won't connect | The check in step 11; `LATERBASE_PUBLIC_URL` in `.env` (then `docker compose up -d`) |
| "Too many attempts" when signing in | Wait 15 minutes; it allows 10 wrong passwords per 15 minutes per address |
| Forgotten password | Step 9 again |

Logs as they happen:

```bash
docker compose logs -f
```
