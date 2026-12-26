# Deploy the relay always-on, free (Fly.io)

This gives you a permanent address like `https://yourname-tracker.fly.dev` that runs
24/7 — no PC needed. Fly's free allowance covers one tiny always-on machine. (Fly asks
for a card to verify the account; the free tier isn't charged for this usage.)

## One-time setup

1. Install the Fly CLI (PowerShell), then restart your terminal:

       iwr https://fly.io/install.ps1 -useb | iex

2. Create / sign in to a Fly account:

       fly auth signup     # or: fly auth login

## Deploy

From the `relay` folder, pick a globally-unique app name:

    cd family-tracker\relay
    fly launch --name yourname-tracker --region sin --copy-config --yes
    # set a permanent secret so pairings survive restarts (run once):
    fly secrets set SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
    fly deploy

- Change `yourname-tracker` to something unique.
- Change `sin` to your nearest region: `iad` (US East), `lhr` (London), `fra` (Frankfurt),
  `sin` (Singapore), `syd` (Sydney), `bom` (Mumbai).

When it finishes, your relay is at:

    https://yourname-tracker.fly.dev

Enter that in the parent app's "Relay server address". The app turns it into `wss://`
automatically (encrypted).

## Handy commands

    fly status        # is it running?
    fly logs          # live logs
    fly deploy        # push an update after editing server.js

## Notes

- `min_machines_running = 1` in `fly.toml` keeps it always-on (no cold-start pause).
- Plan A: the relay stores no history; a redeploy/restart ends active sessions, so pair
  the phones again afterwards.

## If you'd rather not add a card

- **Koyeb** free tier also runs one always-on service from this same Dockerfile.
- **Oracle Cloud Free Tier** gives a genuinely free VM (more setup: run `npm start` behind
  a reverse proxy with HTTPS).
