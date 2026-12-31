# Xeda Ads — WhatsApp Broadcaster

```
npm install   # first time only
npm start     # open http://localhost:6789
```

Production: https://xeda-ads.apparatus.solutions (Jenkins, host port 6042). See [deploy/JENKINS.md](deploy/JENKINS.md).

## Meta setup (one time)
1. In Meta Business Suite → WhatsApp Manager, note your **WhatsApp Business Account ID** and **Phone number ID**.
2. Create a **permanent access token**: Business Settings → System users → add an admin system user → assign your WhatsApp app + WABA → Generate token with `whatsapp_business_messaging` and `whatsapp_business_management`. (The temporary token from the developer dashboard expires in 24h.)
3. Create a **Marketing template** with an **Image header** and wait for approval. The body can include `{{1}}` variables you fill in from the app.

## Flow
Settings → pick template → upload photo → upload CSV/Excel → send test → set batch size and wait time → Start now, or pick a date/time and Schedule.

- Pause / Resume / Stop / "Send next batch now" / Retry failed / Download results CSV.
- Progress is saved under the data directory. If the app restarts during a live send, the broadcast comes back **paused**; press Resume.
- A **scheduled** send is restored after a restart if the time is still in the future. If the time passed while the app was down, press **Send now**.
- The broadcast pauses itself on errors that would fail every message (bad token, template problem, spam limit).
- Your daily limit of unique contacts is set by your number's messaging tier (shown under "Check connection").

## Schedule for tomorrow
1. Finish the usual prep.
2. In **Broadcast**, set **Schedule start** to tomorrow’s date and time.
3. Click **Schedule**.
4. Leave the server running. Closing the browser does not cancel the send.
