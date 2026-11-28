"""QR Print Shop platform (served by Vercel from this file).

- /s/<shop-id>     permanent QR link -> the shop PC's current tunnel address
- /api/shop/sync   shop apps report usage every minute and get their licence status
- /super           super admin panel: every shop, usage, plans, bills

Vercel -> Settings -> Environment Variables:
  DATABASE_URL         Supabase Postgres connection string (pooler, port 6543)
  SUPERADMIN_PASSWORD  your password for /super
"""

from cloud.api import create_app

app = create_app()
