# Deploy Global TV Web App to Vercel

`GlobalTV-Web` is configured for **Vercel** (`public/` static PWA + `api/*.py` serverless Python functions + browser `localStorage` so every user/device gets its own independent MAC ID, playlists, and favorites).

## Option 1: Deploy via GitHub + Vercel Dashboard (Recommended)
1. Push your repository to GitHub (make sure `GlobalTV-Web/` is included).
2. Go to [vercel.com/new](https://vercel.com/new) and import your GitHub repository.
3. Under **Root Directory**, click **Edit** and select **`GlobalTV-Web`**.
4. Leave Build & Output settings at their defaults and click **Deploy**.
5. Once deployed, open your `https://<your-project>.vercel.app` URL on PC or iPhone Safari (**Share → Add to Home Screen**).

## Option 2: Deploy from Terminal with Vercel CLI
```bash
cd "c:\Users\tecco\Desktop\vip dl\GlobalTV-Web"
npx vercel
```
Follow the prompts to link your Vercel account and deploy. Use `npx vercel --prod` for production.

## Note on Stream Playback on Vercel
- **Xtream / M3U / MAC playlists** are fetched cleanly by Vercel's `/api/playlist` Python function (no browser CORS block).
- **Live video streams:** Vercel serverless functions have a 30-second execution limit and ~4.5 MB buffered response cap. **Global TV** tries your stream's direct HTTPS URL when compatible and uses `/api/stream` for HLS `.m3u8` manifests and small segments. For streams that only work over `http://` (Mixed Content) or very long non-chunked MP4s, running `python server.py` locally or on a VPS avoids Vercel's serverless limits.
