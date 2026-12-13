PATHAAN COLLECTION - PERFORMANCE FIX

Replace these 4 files in your project:

1. backend/routes/products.js
2. backend/server.js
3. frontend/shop.html
4. frontend/product-details.html

What this fixes:
- Caches the small product catalog for 60 seconds on warm Vercel instances.
- Adds short public CDN caching for product/category/related-product responses.
- Removes the repeated Vercel startup catalog seed/check unless SEED_MENSWEAR_CATALOG=true.
- Makes category/search filtering much faster.
- Adds a dedicated related-products endpoint so product details does not request the full catalog twice.
- Loads product images lazily.
- Cancels stale product requests during fast category/search changes.
- Loads non-critical profile/wishlist/social data after the main catalog/product content.
- Runs profile + cart requests in parallel on product details.

After replacing:
1. Save files.
2. git add .
3. git commit -m "Optimize product and category loading"
4. git push origin main
5. Wait for Vercel deployment to become Ready.
6. Test Home, category buttons, product details, login, cart and wishlist.

IMPORTANT:
- Do not change MONGO_URI.
- Existing MongoDB products are not deleted.
- If you intentionally need the startup menswear seed/check on Vercel, add:
  SEED_MENSWEAR_CATALOG=true
  to Vercel Environment Variables. Normally leave it unset.
