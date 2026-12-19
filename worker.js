// socialdl — TikTok video / MP3 downloader on Cloudflare Workers.
// Serves the Arabic RTL frontend and proxies tikwm's public API.
// No keys, no logging of user links.

const HTML_URL = "https://raw.githubusercontent.com/Omarmoh588/socialdl/main/index-worker.html";
const TIKWM = "https://www.tikwm.com/api/";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_HOSTS = [
  "tiktok.com",
  "www.tiktok.com",
  "m.tiktok.com",
  "vm.tiktok.com",
  "vt.tiktok.com",
];

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function normalize(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : "https://" + value);
  } catch (e) {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (!ALLOWED_HOSTS.includes(url.hostname.toLowerCase())) return null;
  return url.toString();
}

function humanSize(bytes) {
  const n = Number(bytes);
  if (!n) return null;
  const mb = n / (1024 * 1024);
  if (mb >= 1024) return (mb / 1024).toFixed(1) + " جيجا";
  if (mb >= 10) return Math.round(mb) + " ميجا";
  return mb.toFixed(1) + " ميجا";
}

function humanDuration(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (!s) return null;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m + ":" + String(r).padStart(2, "0");
}

async function lookup(url) {
  const target = TIKWM + "?url=" + encodeURIComponent(url) + "&hd=1";
  const res = await fetch(target, {
    headers: { "User-Agent": UA, Referer: "https://www.tikwm.com/" },
    cf: { cacheTtl: 0 },
  });
  if (!res.ok) throw new Error("api");
  const payload = await res.json();
  if (!payload || payload.code !== 0 || !payload.data) throw new Error("nofile");
  return payload.data;
}

async function serveHtml(env, ctx) {
  const cache = caches.default;
  const key = new Request(HTML_URL, { method: "GET" });
  let cached = await cache.match(key);
  if (!cached) {
    const res = await fetch(HTML_URL, { cf: { cacheTtl: 300 } });
    if (!res.ok) {
      return new Response("الموقع بيتجهز، جرّب بعد دقيقة.", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    cached = new Response(res.body, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
    ctx.waitUntil(cache.put(key, cached.clone()));
  }
  return new Response(cached.body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*" } });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return serveHtml(env, ctx);
    }

    if (url.pathname === "/healthz") {
      return json({ ok: true });
    }

    if (url.pathname === "/api/info") {
      const link = normalize(url.searchParams.get("url"));
      if (!link) {
        return json(
          { error: "اللينك مش مدعوم. الصق لينك فيديو من تيك توك (tiktok.com)." },
          400
        );
      }
      let data;
      try {
        data = await lookup(link);
      } catch (e) {
        return json(
          { error: "تيك توك مش راضي يدّي الفيديو ده دلوقتي. جرّب تاني أو جرّب لينك تاني." },
          502
        );
      }
      const duration = Number(data.duration) || 0;
      const size = Number(data.hd_size || data.size || 0) || null;
      return json({
        title: String(data.title || "فيديو تيك توك").slice(0, 160),
        uploader: (data.author && data.author.nickname ? String(data.author.nickname) : "").slice(0, 80),
        duration,
        duration_text: humanDuration(duration),
        thumbnail: data.cover || data.origin_cover || "",
        platform: "تيك توك",
        video: {
          label: "HD · من غير علامة مائية",
          size_text: humanSize(size),
        },
        audio: {
          label: "MP3 · 192k",
          size_text: duration ? humanSize((duration * 192 * 1000) / 8) : null,
        },
      });
    }

    if (url.pathname === "/dl") {
      const link = normalize(url.searchParams.get("url"));
      const mode = url.searchParams.get("mode") === "audio" ? "audio" : "video";
      if (!link) return new Response("اللينك مش مدعوم", { status: 400 });
      let data;
      try {
        data = await lookup(link);
      } catch (e) {
        return new Response("مش قادرين نجيب الفيديو ده دلوقتي. جرّب تاني.", { status: 502 });
      }
      const target =
        mode === "audio"
          ? data.music || data.play || data.hdplay || data.wmplay
          : data.hdplay || data.play || data.wmplay || data.music;
      if (!target) return new Response("مفيش ملف متاح للفيديو ده", { status: 404 });
      return Response.redirect(target, 302);
    }

    return new Response("Not found", { status: 404 });
  },
};
