# Jenkins deploy — Xeda Ads

| Item | Value |
|------|--------|
| Public URL | https://xeda-ads.apparatus.solutions |
| Host port | `6042` (bound to `127.0.0.1`) |
| Jenkins | https://jenkins.aspune2.cloud |
| Job | `6042_xeda-ads` |
| GitHub | `sivakrishna1252/xeda-ads` |
| GitHub credential | `harsh-apparatus` |
| Secret file ID | `xeda-ads-env` |
| Data volume | `xeda-ads-data` → `/data` in the container |

The server process stays running, so a broadcast scheduled for tomorrow starts at that time even if the browser is closed. A Jenkins redeploy keeps the schedule because it lives on the named volume. If the container is down at the scheduled time, the job is marked missed and waits for **Send now**.

## DNS, Nginx, HTTPS

1. Add an **A** record: `xeda-ads.apparatus.solutions` → `187.127.139.247`.
2. Install the sample site config, then issue a certificate:

```bash
sudo cp deploy/nginx/xeda-ads.apparatus.solutions.conf /etc/nginx/sites-available/xeda-ads
sudo ln -sf /etc/nginx/sites-available/xeda-ads /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx --redirect -d xeda-ads.apparatus.solutions
```

Open ports **80** and **443**. Port **6042** stays on loopback.

## Jenkins credential

**Manage Jenkins → Credentials → Secret file**

| Setting | Value |
|---------|--------|
| Kind | Secret file |
| ID | `xeda-ads-env` |
| File | production env (see `.env.example`) |

Required keys: `APP_USER`, `APP_PASSWORD`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`.

Do **not** enable discard-after-1-day.

## Ship the code

Direct pushes to `main` are blocked. Push a feature branch, open a PR, merge into `main`, then let the Jenkins job build `main`.
