# QR Print Shop platform on Cloudflare Workers

Same features as the Python platform in `../cloud` (permanent QR links, shop sync, billing,
super admin panel at `/super`), using the same Supabase database.

## Test on this PC
```powershell
npm install
npm test          # platform tests on a real Postgres engine (PGlite)
npm run dev       # http://localhost:8702/super   (dev password is in dev-server.js)
```

## Deploy
1. `npx wrangler login` (opens your browser; approve with your own Cloudflare account).
2. `npx wrangler deploy` -> prints the address, e.g. `https://qr-print-platform.<name>.workers.dev`.
3. Cloudflare dashboard -> Workers & Pages -> qr-print-platform -> Settings -> Variables and Secrets,
   add as **Secret**: `DATABASE_URL` (Supabase transaction pooler, port 6543) and `SUPERADMIN_PASSWORD`.
4. Check `/healthz` shows `"host":"cloudflare"`, then sign in at `/super`.

## Switching shops over
Shop apps built from this branch contact the platform every **5 minutes**. The Cloudflare version
keeps a shop's QR link for 15 minutes. The older Vercel deployment keeps it for only 3 minutes, so
do **not** give shops a 5-minute build until their app points at Cloudflare (or Vercel is updated).
