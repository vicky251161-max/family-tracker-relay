# Deploy the relay always-on, free (Koyeb)

Koyeb's free "nano" instance runs one web service continuously — and **no card is
required**. The easiest route builds the `Dockerfile` in this folder straight from a
GitHub repo.

## Route A — GitHub + Koyeb web UI (recommended)

### 1. Put the relay on GitHub
Create a free, empty repo at https://github.com/new (e.g. `family-tracker-relay`,
no README). Then, from the `relay` folder:

    cd family-tracker\relay
    git init
    git add .
    git commit -m "Family Tracker relay"
    git branch -M main
    git remote add origin https://github.com/YOURNAME/family-tracker-relay.git
    git push -u origin main

(`node_modules` is already git-ignored, so only the small source goes up.)

### 2. Create the service on Koyeb
1. Sign up at https://app.koyeb.com (GitHub login is fine — no card).
2. **Create Web Service → GitHub →** authorize, pick `family-tracker-relay`, branch `main`.
3. **Builder:** Dockerfile (Koyeb detects it automatically).
4. **Instance:** Free.
5. **Exposed port:** `8099`, protocol HTTP.
6. **Health check:** HTTP, path `/health`, port `8099`.
7. **Deploy.**

Koyeb gives you an address like:

    https://family-tracker-relay-YOURORG.koyeb.app

Enter that in the parent app's "Relay server address" — it becomes encrypted `wss://`
automatically.

### Updating later
Push to `main` and Koyeb rebuilds automatically:

    git add . && git commit -m "update" && git push

## Route B — Koyeb CLI (no GitHub)
If you'd rather not use GitHub, install the Koyeb CLI from
https://github.com/koyeb/koyeb-cli/releases (Windows `koyeb.exe`), run `koyeb login`,
then from the `relay` folder deploy the local directory:

    koyeb deploy . family-tracker/relay --instance-type free --port 8099:http --checks 8099:http:/health

Check exact flags with `koyeb deploy --help` (the CLI evolves). The resulting URL works
the same way.

## Notes
- WebSockets are supported on Koyeb, so live tracking works over the `.koyeb.app` address.
- Plan A: no history is stored; a redeploy/restart ends active sessions — pair again after.
