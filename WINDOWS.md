# Run MarketPilot on your Windows laptop (and use it from your phone)

Your laptop runs MarketPilot. Your phone gets Telegram alerts and the dashboard as an app, from anywhere, through Tailscale. There are no monthly costs.

**The laptop must stay on, awake and online from 09:15 to 23:15 IST** (or only until 15:30 if you trade just Nifty/Sensex).

---

## 1. Install Node.js (one time)

1. Open https://nodejs.org and download the **LTS** version (22 or newer). Install it with all the defaults.
2. Check it: press **Windows key**, type `cmd`, press Enter, then type `node -v`. You should see `v22...` or higher.

## 2. Download MarketPilot

1. Open https://github.com/WOLVERINE1994/MarketPilot → green **Code** button → **Download ZIP**.
2. Right-click the ZIP → **Extract All** → choose `C:\MarketPilot` → **Extract**.
   Make sure `C:\MarketPilot` directly contains `package.json`. If you see a folder like `MarketPilot-main` inside, move its contents up one level.

## 3. Put in your details

1. Open `C:\MarketPilot`. Copy `.env.example` and paste it in the same folder, then rename the copy to `.env`. If Windows hides the `.env.example` file, run `copy .env.example .env` in `cmd` inside that folder.
2. Right-click `.env` → **Open with → Notepad** and fill in:
   ```
   ANGEL_API_KEY=your API key
   ANGEL_CLIENT_CODE=your client ID
   ANGEL_PIN=your PIN
   ANGEL_TOTP_SECRET=your TOTP secret
   TELEGRAM_BOT_TOKEN=your bot token
   TELEGRAM_CHAT_ID=your chat id
   DASHBOARD_PASSWORD=choose one, 8+ characters
   DAILY_RESTART=08:45
   ```
   Leave everything else as it is. Save and close.

## 4. Test the login

In `cmd`:
```
cd C:\MarketPilot
npm run login-test
```
You should see `✅ Angel One login OK` and the contracts it will watch (Crude, Silver, Nifty, Bank Nifty, Sensex), with their last prices.

## 5. Start it

Double-click **`start-marketpilot.bat`**. A black window opens and stays open. That *is* MarketPilot running.

- Dashboard on the laptop: http://127.0.0.1:3100
- If it crashes, or after the 08:45 daily restart, it starts again by itself.
- To stop it, close the window.

**Start automatically when Windows starts:** press **Windows key + R**, type `shell:startup`, press Enter. Right-click `start-marketpilot.bat` → **Create shortcut**, then move the shortcut into that Startup folder.

## 6. Keep the laptop awake

- **Settings → System → Power** → *Screen and sleep*: set **"When plugged in, put my device to sleep after" → Never**. The screen may still turn off; that's fine.
- If you close the lid: **Control Panel → Power Options → Choose what closing the lid does** → *When plugged in* → **Do nothing**.
- Keep it plugged in and on Wi-Fi.

## 7. Open it on your phone (Tailscale)

1. Install Tailscale on the laptop from https://tailscale.com/download/windows and sign in with the **same account as on your phone**.
2. Open `cmd` and run:
   ```
   tailscale serve --bg 3100
   ```
   The first time, it may print a link to **enable HTTPS**. Open it, click **Enable**, and run the command again. It prints an address like `https://your-laptop.tailxxxx.ts.net`.
3. On your phone (Tailscale switched on), open that address in **Chrome**, sign in with your dashboard password, then tap **⬇ Install app** (or ⋮ → *Add to Home screen*).

Telegram alerts work anywhere, even without Tailscale.

## 8. Before using real money

In `cmd`:
```
cd C:\MarketPilot
npm run backtest -- --product NIFTY --days 120
npm run backtest -- --product SENSEX --days 120
npm run backtest -- --product CRUDEOILM --days 60
```
Look at the win rate, net result and worst losing streak. Then watch the paper results on the dashboard for 1–2 weeks before trading real money.

## Updating later

Download the new ZIP and extract it over `C:\MarketPilot`. Your `.env` and the `data` folder (paper history) are kept, because the ZIP doesn't contain them.
