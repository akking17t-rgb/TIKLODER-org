import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";

// Helper: Extract valid HTTP/HTTPS URL from any input text (helps when users paste share descriptions)
function extractUrl(text: string): string {
  const urlRegex = /(https?:\/\/[^\s]+)/gi;
  const match = text.match(urlRegex);
  return match ? match[0] : text;
}

// Helper: Resolve shortened redirects (e.g. vm.tiktok.com, vt.tiktok.com, v.douyin.com) to their full canonical URL
async function resolveRedirects(inputUrl: string): Promise<string> {
  const trimmedUrl = inputUrl.trim();
  
  // Only follow redirects for known shortened domain structures
  if (!/tiktok\.com|douyin\.com/i.test(trimmedUrl) || !/vm\.|vt\.|v\./i.test(trimmedUrl)) {
    return trimmedUrl;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000); // Strict 3 second limit for link resolution

  try {
    console.log(`[Redirect Resolver] Resolving short URL: "${trimmedUrl}"`);
    // Try lightweight HEAD request first for fast redirect discovery
    let resp = await fetch(trimmedUrl, {
      method: "HEAD",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "*/*"
      },
      signal: controller.signal
    });
    
    // Fall back to minimal GET if HEAD failed or returned non-redirect status
    if (!resp.ok || resp.url === trimmedUrl) {
      resp = await fetch(trimmedUrl, {
        method: "GET",
        redirect: "follow",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9"
        },
        signal: controller.signal
      });
    }
    
    clearTimeout(timeoutId);
    if (resp.url) {
      console.log(`[Redirect Resolver] Successfully expanded -> "${resp.url}"`);
      return resp.url;
    }
  } catch (err: any) {
    clearTimeout(timeoutId);
    console.warn(`[Redirect Resolver] Redirection follow failed for "${trimmedUrl}". Error:`, err.message);
  }
  return trimmedUrl;
}

// Helper: Clean query parameter clutter from canonicalized video and note paths
function cleanUrlParams(resolvedUrl: string): string {
  try {
    const urlObj = new URL(resolvedUrl);
    if (
      urlObj.hostname.includes("tiktok.com") || 
      urlObj.hostname.includes("douyin.com")
    ) {
      // Clear UTM and sharing tracking tags specifically for video and slide/note posts
      if (urlObj.pathname.includes("/video/") || urlObj.pathname.includes("/note/")) {
        urlObj.search = ""; // remove all tracing search params
        return urlObj.toString();
      }
    }
  } catch (e) {
    // Return unchanged if URL construction throws
  }
  return resolvedUrl;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Middleware to parse JSON body
  app.use(express.json());

  // SEO routes for search engines
  app.get("/robots.txt", (req, res) => {
    res.type("text/plain");
    res.send(
      "User-agent: *\n" +
      "Allow: /\n" +
      "Disallow: /api/\n" +
      "Disallow: /tiktok/api.php\n\n" +
      "Sitemap: https://tikloder.app/sitemap.xml"
    );
  });

  app.get("/sitemap.xml", (req, res) => {
    res.type("application/xml");
    res.send(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      '  <url>\n' +
      '    <loc>https://tikloder.app/</loc>\n' +
      '    <lastmod>2026-05-22</lastmod>\n' +
      '    <changefreq>daily</changefreq>\n' +
      '    <priority>1.0</priority>\n' +
      '  </url>\n' +
      '</urlset>'
    );
  });

  // Health check endpoint for host controllers (e.g., Render)
  app.get("/healthz", (req, res) => {
    res.status(200).json({ status: "healthy", timestamp: new Date().toISOString() });
  });

  // 1. TikTok fetch info endpoint - proxies calls to Evil0ctal API (Douyin_TikTok_Download_API), falling back to TikWM
  app.get("/api/fetch", async (req, res) => {
    try {
      const { url } = req.query;
      if (!url || typeof url !== "string") {
        return res.status(400).json({ status: "error", message: "TikTok URL is required" });
      }

      // Pre-process and clean url for downstream engines
      const extractedUrl = extractUrl(url);
      const expandedUrl = await resolveRedirects(extractedUrl);
      const cleanUrl = cleanUrlParams(expandedUrl);

      console.log(`[API Fetch] Target sanitization: "${url.trim()}" -> "${cleanUrl}"`);
      
      // Declare abort controllers for each pathway to terminate hanging HTTP queries as some as one finishes
      const tikwmController = new AbortController();
      const evilController = new AbortController();

      // Automatically abort the heavier Evil0ctal scraper if it doesn't return under 1850ms
      const evilTimeoutId = setTimeout(() => {
        try {
          evilController.abort("Timeout");
        } catch (e) {}
      }, 1850);

      // 1. Kick off concurrent parallel retrieval to achieve super-short response latency
      const tikwmPromise = (async () => {
        try {
          console.log(`[Concurrent Pipeline] Dispatching query to TikWM stabilizer for: "${cleanUrl}"`);
          const requestUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(cleanUrl)}&hd=1`;
          const response = await fetch(requestUrl, {
            method: "GET",
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              "Accept": "application/json"
            },
            signal: tikwmController.signal
          });

          if (!response.ok) return null;
          const resObj = await response.json();
          
          if (resObj && resObj.code === 0 && resObj.data) {
            resObj.engine = "TikWM_Standard";
            const d = resObj.data;
            const sanitizeLink = (link: string) => {
              if (!link) return "";
              if (link.startsWith("http://") || link.startsWith("https://")) {
                return link;
              }
              return `https://www.tikwm.com${link.startsWith("/") ? "" : "/"}${link}`;
            };
            if (d.play) d.play = sanitizeLink(d.play);
            if (d.hdplay) d.hdplay = sanitizeLink(d.hdplay);
            if (d.wmplay) d.wmplay = sanitizeLink(d.wmplay);
            if (d.music) d.music = sanitizeLink(d.music);
            if (d.cover) d.cover = sanitizeLink(d.cover);
            if (d.images) d.images = d.images.map(sanitizeLink);
            if (d.music_info && d.music_info.play) d.music_info.play = sanitizeLink(d.music_info.play);
            console.log("[Concurrent Pipeline] TikWM stabilizer finished successfully!");
            // Terminate outstanding Evil0ctal queries as they are no longer required
            clearTimeout(evilTimeoutId);
            evilController.abort("SuccessCompleted");
            return resObj;
          }
        } catch (e: any) {
          if (e.name !== "AbortError") {
            console.warn("[Concurrent Pipeline] TikWM stabilizer promise failure:", e.message);
          }
        }
        return null;
      })();

      const evilPromise = (async () => {
        try {
          console.log(`[Concurrent Pipeline] Dispatching query to Evil0ctal (Douyin_TikTok_Download_API) for: "${cleanUrl}"`);
          const evilResponse = await fetch(`https://api.douyin.wtf/api/hybrid/video_data?url=${encodeURIComponent(cleanUrl)}&minimal=false`, {
            method: "GET",
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              "Accept": "application/json"
            },
            signal: evilController.signal
          });

          if (evilResponse.ok) {
            const evilData = await evilResponse.json();
            if (evilData && (evilData.status === "success" || evilData.code === 200 || evilData.video_data)) {
              console.log("[Concurrent Pipeline] Evil0ctal extraction resolved within timeout threshold!");
              const rawV = evilData.video_data || {};
              const rawA = evilData.author || {};
              const rawS = evilData.statistics || {};
              const rawM = evilData.music_data || evilData.music || {};
              
              const playUrl = rawV.nwm_video_url || rawV.nwm_video_url_HQ || (rawV.nwm_video_url_list && rawV.nwm_video_url_list[0]) || "";
              const hdPlayUrl = rawV.nwm_video_url_HQ || rawV.nwm_video_url || playUrl;
              const wmPlayUrl = rawV.wm_video_url || (rawV.wm_video_url_list && rawV.wm_video_url_list[0]) || "";
              
              let imageList: string[] = [];
              if (rawV.image_list && Array.isArray(rawV.image_list)) {
                imageList = rawV.image_list.map((img: any) => img.url_list?.[0] || img.url || img).filter(Boolean);
              } else if (evilData.image_data?.no_watermark_image_list && Array.isArray(evilData.image_data.no_watermark_image_list)) {
                imageList = evilData.image_data.no_watermark_image_list.map((img: any) => img.url_list?.[0] || img).filter(Boolean);
              }

              const musicPlayUrl = rawM.play_url?.url_list?.[0] || rawM.play_url || rawM.play_url_list?.[0] || rawM.url || "";

              // Terminate outstanding TikWM stabilizer queries as they are no longer required
              clearTimeout(evilTimeoutId);
              tikwmController.abort("SuccessCompleted");

              return {
                code: 0,
                msg: "success",
                processed_time: Date.now(),
                engine: "Evil0ctal_HQ",
                data: {
                  id: evilData.item_id || evilData.id || "unknown",
                  region: evilData.region || "US",
                  title: evilData.desc || evilData.title || "TikTok Video",
                  cover: evilData.cover_data?.cover || evilData.cover_data?.origin_cover || rawV.cover || "",
                  origin_cover: evilData.cover_data?.origin_cover || evilData.cover_data?.cover || rawV.origin_cover || "",
                  duration: rawV.video_duration || 0,
                  play: playUrl,
                  wmplay: wmPlayUrl,
                  hdplay: hdPlayUrl,
                  size: rawV.video_size || rawV.size || 0,
                  wm_size: rawV.wm_video_size || 0,
                  hd_size: rawV.video_size_HQ || rawV.video_size || 0,
                  music: musicPlayUrl,
                  music_info: {
                    id: rawM.id_str || rawM.id || "music_id",
                    title: rawM.title || "Soundtrack",
                    play: musicPlayUrl,
                    author: rawM.author || "TikTok Sound",
                    cover: rawM.cover_hd?.url_list?.[0] || rawM.cover_large?.url_list?.[0] || rawM.cover || ""
                  },
                  author: {
                    id: rawA.id_str || rawA.id || "author",
                    unique_id: rawA.unique_id || rawA.short_id || "username",
                    nickname: rawA.nickname || "TikTok Creator",
                    avatar: rawA.avatar_thumb?.url_list?.[0] || rawA.avatar || ""
                  },
                  digg_count: rawS.digg_count || 0,
                  play_count: rawS.play_count || 0,
                  comment_count: rawS.comment_count || 0,
                  share_count: rawS.share_count || 0,
                  download_count: rawS.download_count || 0,
                  images: imageList.length > 0 ? imageList : undefined
                }
              };
            }
          }
        } catch (err: any) {
          clearTimeout(evilTimeoutId);
          if (err.name !== "AbortError") {
            console.warn("[Concurrent Pipeline] Evil0ctal extraction failure:", err.message);
          }
        }
        return null;
      })();

      // Race aggregation: resolve with first successful non-null parser outcome
      const result = await new Promise<any>((resolve) => {
        let resolvedCount = 0;
        let answered = false;

        const checkResponse = (res: any) => {
          resolvedCount++;
          if (answered) return;
          if (res) {
            answered = true;
            resolve(res);
          } else if (resolvedCount === 2) {
            resolve(null);
          }
        };

        tikwmPromise.then(checkResponse);
        evilPromise.then(checkResponse);
      });

      if (!result) {
        throw new Error("Both high-speed extraction nodes failed to resolve valid data for this video URL.");
      }

      return res.json(result);
    } catch (error: any) {
      console.error("Fetch API error:", error);
      return res.status(500).json({
        status: "error",
        message: error.message || "Failed to process TikTok URL"
      });
    }
  });

  // 1.2 Compatible /tiktok/api.php endpoint as described in botcahx / tiktokdl-api documentation
  app.get("/tiktok/api.php", async (req, res) => {
    try {
      const { url } = req.query;
      if (!url || typeof url !== "string") {
        return res.status(400).json({ status: false, message: "TikTok URL is required" });
      }

      // Pre-process and clean url for compatibility API
      const extractedUrl = extractUrl(url);
      const expandedUrl = await resolveRedirects(extractedUrl);
      const cleanUrl = cleanUrlParams(expandedUrl);

      console.log(`[Compatibility API] Target sanitization: "${url.trim()}" -> "${cleanUrl}"`);
      const requestUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(cleanUrl)}&hd=1`;

      const response = await fetch(requestUrl, {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept": "application/json"
        }
      });

      if (!response.ok) {
        throw new Error(`Alternative solver responded with status ${response.status}`);
      }

      const result = await response.json();
      if (result.code !== 0 || !result.data) {
        return res.status(404).json({
          status: false,
          message: result.msg || "The video could not be found or processed"
        });
      }

      const d = result.data;
      
      // Clean prefix resolution just in case links are relative
      const sanitizeLink = (link: string) => {
        if (!link) return "";
        if (link.startsWith("http://") || link.startsWith("https://")) {
          return link;
        }
        return `https://www.tikwm.com${link.startsWith("/") ? "" : "/"}${link}`;
      };

      // Map to the requested output structure
      const audioUrls: string[] = [];
      if (d.music) audioUrls.push(sanitizeLink(d.music));
      if (d.music_info?.play) audioUrls.push(sanitizeLink(d.music_info.play));

      const videoUrls: string[] = [];
      if (d.hdplay) videoUrls.push(sanitizeLink(d.hdplay));
      if (d.play) videoUrls.push(sanitizeLink(d.play));
      if (d.wmplay) videoUrls.push(sanitizeLink(d.wmplay));

      return res.json({
        status: true,
        title: d.title || "TikTok Video",
        author: d.author?.nickname || "TikTok Creator",
        username: d.author?.unique_id || "username",
        cover: sanitizeLink(d.cover),
        video: videoUrls,
        audio: audioUrls,
        images: d.images ? d.images.map(sanitizeLink) : []
      });

    } catch (error: any) {
      console.error("Compatibility API error:", error);
      return res.status(500).json({
        status: false,
        message: error.message || "Failed to process TikTok URL"
      });
    }
  });

  // 2. Download proxy endpoint - forces browser attachment download instead of inline tab playback
  app.get("/api/proxy", async (req, res) => {
    const { url, filename } = req.query;
    if (!url || typeof url !== "string") {
      return res.status(400).send("Media download URL is required");
    }

    try {
      console.log(`Proxying download for: ${url}`);
      let mediaResponse;

      try {
        mediaResponse = await fetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Referer": "https://www.tiktok.com/"
          }
        });
      } catch (fetchErr) {
        console.warn(`Direct proxy fetch failed. Redirecting browser directly to raw CDN/Source. Error:`, fetchErr);
        return res.redirect(url);
      }

      if (!mediaResponse || !mediaResponse.ok) {
        console.warn(`Proxy fetch returned non-200 level status (${mediaResponse?.status}). Redirecting browser directly to raw CDN.`);
        return res.redirect(url);
      }

      const contentType = mediaResponse.headers.get("content-type") || "application/octet-stream";
      const contentLength = mediaResponse.headers.get("content-length");

      res.setHeader("Content-Type", contentType);
      if (contentLength) {
        res.setHeader("Content-Length", contentLength);
      }

      // Determine correct filename extension
      let ext = "mp4";
      if (contentType.includes("audio") || contentType.includes("mpeg") || url.includes(".mp3")) {
        ext = "mp3";
      } else if (contentType.includes("image/jpeg") || url.includes(".jpg") || url.includes(".jpeg")) {
        ext = "jpg";
      } else if (contentType.includes("image/png") || url.includes(".png")) {
        ext = "png";
      }

      const baseName = filename && typeof filename === "string" 
        ? filename.replace(/[^a-zA-Z0-9_-]/g, "_")
        : `tiktok_media_${Date.now()}`;

      const finalFilename = baseName.endsWith(`.${ext}`) ? baseName : `${baseName}.${ext}`;

      res.setHeader("Content-Disposition", `attachment; filename="${finalFilename}"`);

      // Stream media response stream to Express response client
      if (mediaResponse.body) {
        const { Readable } = await import("stream");
        Readable.fromWeb(mediaResponse.body as any).pipe(res);
      } else {
        console.warn("Media response body is empty. Redirecting browser directly to raw CDN.");
        res.redirect(url);
      }
    } catch (err: any) {
      console.error("Proxy streaming error:", err);
      try {
        res.redirect(url);
      } catch (redirectErr) {
        res.status(500).send(`Error downloading file: ${err.message}`);
      }
    }
  });

  // 3. Vite development server middleware setup
  if (process.env.NODE_ENV !== "production") {
    console.log("Starting in development mode with Vite HMR middleware...");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    // Production static serving
    console.log("Starting in production mode...");
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`TikTok Downloader Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
