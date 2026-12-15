# Parallax

Read-only Hyperliquid perpetual market scanner. The Python process keeps scanning while the browser is closed. All studies and simulated results are public to anyone who can access the site. No trading account, wallet connection or private data is needed.

## Deployment

Use Python 3.10+ and install server/requirements.txt with pip. Run python -B server/main.py with HOST, PORT and DATA_DIR supplied by the host. All SQLite files live in DATA_DIR. Serve the application behind a reverse proxy that strips the mount prefix, retains the trailing slash on the public home page and passes through WebSocket upgrades. The browser resolves its requests relative to the page URL. No frontend build is required. Logs go to stdout.

GET health returns 200 when the process is serving. Check stream, priced, studied, failed, evaluated and coverage for data health. Coverage is [native, xyz] with an independent count on each venue. Times are Unix milliseconds. Lag samples measure core trade timestamps to backend receipt, subject to clock differences. The browser receives mark updates in half-second batches and falls back to periodic snapshots if the socket is unavailable.

Market discovery covers listed perps across available venues. History loads gradually, starting with BTC, ETH, SOL and HYPE. The app subscribes to live candles for up to 850 markets and shares a paced REST queue across catalogs, missing history and read-only leaderboard sampling. Expect a cold start to take tens of minutes for candles and longer for the full sample. Counts show actual coverage. The 90-minute sample is best effort. Addresses stay in memory only and are never included in the served data.

## Reading the desk

Waiting shows eligible pending paper plans. Watching tracks recent hourly breaks. Open shows simulated fills. All plans includes pending and open records even when quotes are stale. Markets covers the full discovered list. Filters combine with AND and saved filters stay on the browser. Wallet percentages use holder counts for public leaderboard groups with matching signs of weekly and monthly P&L. Coverage is limited to native and xyz. The groups can include hedged positions.

The guide explains seven studies, thresholds and scoring. One-hour boundaries are UTC aggregates of consecutive 15-minute candles. A limit, stop and target freeze at detection. Only subsequent complete candles can simulate a fill. Results assume 6.5 basis points per side and omit funding. The paper ledger starts with this deployment. Results are correlated observations and provide no guarantee of future performance.

## Testing

Run python -B -m unittest discover -s tests -v after installing dependencies. Tests use synthetic data and temporary local storage.
