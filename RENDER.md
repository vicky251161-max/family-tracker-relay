# Deploy the relay always-on, free (Render) — no card needed

Render builds the Dockerfile in this folder from your GitHub repo and gives you a
permanent `https://...onrender.com` address with WebSocket support.

> Free note: a Render free service sleeps after ~15 min with **no** connections. In this
> app the parent/child keep a live WebSocket open, which counts as traffic and keeps it
> awake while anyone is using it. After everyone disconnects it sleeps, and the next
> connection wakes it (~30 s cold start). For true 24/7 with no cold starts, use Fly.io
> (see DEPLOY.md) or Render's paid Starter plan.

## Steps

### 1. Push the relay to GitHub
(Already set up locally. Create an empty **private** repo at https://github.com/new named
`family-tracker-relay`, then from the `relay` folder — replace YOURNAME:)

    git remote set-url origin https://github.com/YOURNAME/family-tracker-relay.git
    git push -u origin main

### 2. Create the service on Render
1. Sign up / log in at https://render.com (log in with GitHub — no card).
2. **New + → Web Service**.
3. Connect your GitHub and pick `family-tracker-relay`.
4. Render detects the **Dockerfile** automatically. Settings:
   - Instance type: **Free**
   - Health Check Path: **/health**
   - (Leave the port alone — Render sets it and the app follows it.)
   - **Environment Variables → Add:** key `SECRET`, value = a long random string
     (keep it secret and NEVER change it, or every phone would have to re-pair).
5. **Create Web Service** and wait ~2–3 min.

Your address appears at the top, e.g.:

    https://family-tracker-relay.onrender.com

Enter that in the parent app's "Relay server address" (it becomes `wss://` automatically).

### Updating later
Push to `main`; Render redeploys automatically (autoDeploy is on).

## Notes
- **SECRET** makes pairings survive restarts and free-tier spin-down — set it once and leave it.
- Plan A: no location history is stored. Thanks to signed tokens, phones reconnect on their
  own after the relay wakes or redeploys — no re-pairing needed.
