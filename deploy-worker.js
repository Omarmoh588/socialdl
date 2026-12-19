// socialdl — TikTok video / MP3 downloader on Cloudflare Workers.
// Serves the Arabic RTL frontend and proxies tikwm's public API.
// No keys, no logging of user links.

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

async function lookupRaw(url) {
  const target = TIKWM + "?url=" + encodeURIComponent(url) + "&hd=1";
  const res = await fetch(target, {
    headers: { "User-Agent": UA, Referer: "https://www.tikwm.com/", Accept: "application/json, text/plain, */*" },
  });
  if (!res.ok) throw new Error("api");
  const payload = await res.json();
  if (!payload || payload.code !== 0 || !payload.data) {
    const msg = payload && payload.msg ? String(payload.msg) : "";
    if (/limit/i.test(msg)) throw new Error("ratelimit");
    throw new Error("nofile");
  }
  return payload.data;
}

async function lookup(url) {
  // One upstream call per link per minute: /api/info and /dl reuse the same result.
  const cache = caches.default;
  const key = new Request("https://socialdl.internal/lookup?u=" + encodeURIComponent(url));
  const hit = await cache.match(key);
  if (hit) return await hit.json();
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = await lookupRaw(url);
      await cache.put(
        key,
        new Response(JSON.stringify(data), {
          headers: { "content-type": "application/json", "cache-control": "max-age=120" },
        })
      );
      return data;
    } catch (e) {
      lastErr = e;
      if (String(e.message) !== "ratelimit") break;
      await new Promise((r) => setTimeout(r, 1100));
    }
  }
  throw lastErr || new Error("api");
}

const HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0f3d3e">
<title>نزّل فيديو تيك توك</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;800&display=swap" rel="stylesheet">
<style>
  :root{
    --ink:#12211f;
    --muted:#5f7370;
    --line:#e3e8e6;
    --card:#ffffff;
    --bg:#f4f6f5;
    --accent:#0f766e;
    --accent-strong:#0b5d57;
    --accent-soft:#e6f2f0;
    --danger:#b42318;
    --danger-soft:#fdecea;
    --radius:18px;
    --shadow:0 1px 2px rgba(16,32,30,.05), 0 8px 24px -12px rgba(16,32,30,.18);
  }
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  html,body{margin:0;padding:0}
  body{
    font-family:"Tajawal","SF Arabic","Segoe UI",Tahoma,"Noto Sans Arabic",system-ui,sans-serif;
    background:
      radial-gradient(120% 60% at 100% 0%, #dcece9 0%, rgba(220,236,233,0) 55%),
      radial-gradient(90% 50% at 0% 0%, #eef3e8 0%, rgba(238,243,232,0) 50%),
      var(--bg);
    color:var(--ink);
    min-height:100dvh;
    padding:max(18px, env(safe-area-inset-top)) 16px calc(28px + env(safe-area-inset-bottom));
    display:flex;
    justify-content:center;
  }
  .wrap{width:100%;max-width:520px;display:flex;flex-direction:column;min-height:calc(100dvh - 46px)}

  header{margin:6px 4px 18px}
  .brand{display:flex;align-items:center;gap:10px;margin-bottom:14px}
  .mark{
    width:38px;height:38px;border-radius:12px;display:grid;place-items:center;
    background:linear-gradient(145deg,var(--accent),#14988d);color:#fff;font-weight:800;font-size:19px;
    box-shadow:0 6px 16px -8px rgba(15,118,110,.9);
  }
  .brand span{font-weight:700;font-size:15px;color:var(--muted);letter-spacing:.2px}
  h1{font-size:clamp(24px,7vw,31px);line-height:1.25;margin:0 0 8px;font-weight:800;letter-spacing:-.3px}
  .sub{margin:0;color:var(--muted);font-size:14.5px;line-height:1.7}
  .platforms{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
  .platforms b{
    font-weight:500;font-size:12px;color:#3c5450;background:#fff;border:1px solid var(--line);
    padding:5px 10px;border-radius:999px;
  }

  .card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow)}

  .input-card{padding:14px}
  .field{display:flex;align-items:center;gap:8px;background:#fbfcfc;border:1.5px solid var(--line);border-radius:14px;padding:4px 4px 4px 12px;transition:border-color .15s, box-shadow .15s}
  .field:focus-within{border-color:var(--accent);box-shadow:0 0 0 4px var(--accent-soft)}
  .field svg{flex:0 0 auto;color:#8ea5a1}
  #url{
    flex:1;min-width:0;border:0;background:transparent;outline:0;
    font:inherit;font-size:16px;padding:12px 4px;color:var(--ink);
    direction:ltr;text-align:left;
  }
  #url::placeholder{color:#9aacaa;direction:rtl;text-align:right}
  .paste{
    border:0;background:#eef2f1;color:#4b6360;font:inherit;font-size:13px;font-weight:700;
    padding:9px 12px;border-radius:10px;cursor:pointer;white-space:nowrap
  }
  .paste:active{background:#e2e8e7}

  .btn{
    display:flex;align-items:center;justify-content:center;gap:8px;
    width:100%;border:0;border-radius:14px;font:inherit;font-weight:700;font-size:16.5px;
    padding:15px 18px;cursor:pointer;transition:transform .06s, background .15s, opacity .15s;
  }
  .btn:active{transform:scale(.985)}
  .btn-primary{background:var(--accent);color:#fff;margin-top:10px;box-shadow:0 10px 22px -14px rgba(15,118,110,1)}
  .btn-primary:disabled{background:#a9c3bf;box-shadow:none;cursor:default}
  .btn-ghost{background:#f1f4f3;color:#314844}
  .btn-ghost:disabled{opacity:.55;cursor:default}

  .hint{margin:10px 2px 0;font-size:12.5px;color:var(--muted);text-align:center;line-height:1.6}

  .result{margin-top:14px;overflow:hidden;animation:rise .22s ease-out}
  @keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .thumb{position:relative;aspect-ratio:16/9;background:#e9eeed;overflow:hidden}
  .thumb img{width:100%;height:100%;object-fit:cover;display:block}
  .thumb .ph{position:absolute;inset:0;display:grid;place-items:center;color:#9fb2af;font-size:13px}
  .badge{
    position:absolute;bottom:10px;inset-inline-start:10px;
    background:rgba(10,25,23,.78);color:#fff;font-size:12px;font-weight:700;
    padding:5px 9px;border-radius:8px;backdrop-filter:blur(4px)
  }
  .meta{padding:14px 14px 4px}
  .meta h2{font-size:16px;line-height:1.5;margin:0 0 8px;font-weight:700;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .chips{display:flex;flex-wrap:wrap;gap:6px}
  .chip{font-size:12px;color:#45605c;background:#f1f5f4;border-radius:999px;padding:4px 9px;font-weight:500}

  .choices{display:grid;gap:10px;padding:12px 14px 14px}
  .choice{
    display:flex;align-items:center;gap:12px;width:100%;text-align:start;
    background:#fff;border:1.5px solid var(--line);border-radius:14px;padding:13px 14px;
    font:inherit;cursor:pointer;transition:border-color .15s, background .15s, transform .06s;
  }
  .choice:active{transform:scale(.99)}
  .choice:hover:not(:disabled){border-color:#bfd8d4;background:#fbfdfd}
  .choice:disabled{opacity:.55;cursor:default}
  .choice .ico{
    width:40px;height:40px;border-radius:11px;display:grid;place-items:center;flex:0 0 auto;
    background:var(--accent-soft);color:var(--accent-strong)
  }
  .choice.audio .ico{background:#fdf1e6;color:#a85f16}
  .choice .txt{flex:1;min-width:0}
  .choice .t{display:block;font-weight:700;font-size:15px;margin-bottom:2px}
  .choice .d{display:block;font-size:12.5px;color:var(--muted)}
  .choice .go{color:#9db0ad;font-size:18px;font-weight:700}

  .progress-wrap{padding:14px}
  .ptop{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:9px}
  .ptop .stage{font-size:13.5px;color:#425854;font-weight:500}
  .ptop .pct{font-size:13.5px;font-weight:800;color:var(--accent-strong);font-variant-numeric:tabular-nums}
  .bar{height:8px;border-radius:999px;background:#e9efee;overflow:hidden}
  .bar i{display:block;height:100%;width:0%;border-radius:999px;background:linear-gradient(90deg,#14988d,var(--accent));transition:width .35s ease}
  .bar.indet i{width:38%;animation:slide 1.1s ease-in-out infinite}
  @keyframes slide{0%{transform:translateX(110%)}100%{transform:translateX(-260%)}}

  .done{padding:16px 14px}
  .done .ok{display:flex;align-items:center;gap:10px;margin-bottom:12px}
  .done .ok .circle{width:34px;height:34px;border-radius:50%;background:var(--accent-soft);color:var(--accent-strong);display:grid;place-items:center;flex:0 0 auto}
  .done .ok strong{font-size:15px}
  .done .ok small{display:block;color:var(--muted);font-size:12.5px;margin-top:2px;word-break:break-all}

  .error{padding:14px;background:var(--danger-soft);border:1px solid #f6d5d1;border-radius:var(--radius);margin-top:14px;display:flex;gap:10px}
  .error svg{flex:0 0 auto;color:var(--danger);margin-top:1px}
  .error p{margin:0;font-size:14px;line-height:1.65;color:#7a1c14}
  .error .again{margin-top:9px;background:#fff;border:1px solid #f0c9c4;color:#8c2419;font:inherit;font-size:13px;font-weight:700;padding:8px 12px;border-radius:10px;cursor:pointer}

  footer{margin:22px 6px 0;margin-top:auto;padding-top:18px;color:#8b9c99;font-size:12px;line-height:1.8;text-align:center}
  footer b{color:#6c807c;font-weight:700}
  .spin{width:16px;height:16px;border:2px solid rgba(255,255,255,.45);border-top-color:#fff;border-radius:50%;animation:sp .7s linear infinite;display:inline-block}
  @keyframes sp{to{transform:rotate(360deg)}}
  [hidden]{display:none !important}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="mark">ن</div>
      <span>تنزيل فيديو</span>
    </div>
    <h1>نزّل فيديو تيك توك<br>بأعلى دقة أو صوت MP3</h1>
    <p class="sub">الصق لينك الفيديو وهنجهزه لك في لحظة. من غير تطبيق ولا تسجيل دخول.</p>
    <div class="platforms">
      <b>تيك توك</b><b>من غير علامة مائية</b>
    </div>
  </header>

  <form class="card input-card" id="form" autocomplete="off">
    <div class="field">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>
      <input id="url" type="url" inputmode="url" dir="ltr" placeholder="الصق لينك فيديو تيك توك هنا" spellcheck="false" autocapitalize="off" autocomplete="off">
      <button type="button" class="paste" id="paste">لصق</button>
    </div>
    <button class="btn btn-primary" id="go" type="submit">تحميل</button>
    <p class="hint" id="limits">بيدعم لينكات تيك توك دلوقتي</p>
  </form>

  <div id="slot"></div>

  <footer>
    الموقع مش بيحفظ اللينكات اللي بتلصقها.<br>
    حمّل بس المحتوى اللي ليك حق فيه.
  </footer>
</div>

<script>
(function () {
  const form = document.getElementById('form');
  const input = document.getElementById('url');
  const goBtn = document.getElementById('go');
  const pasteBtn = document.getElementById('paste');
  const slot = document.getElementById('slot');
  let info = null;
  let busy = false;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
  const clear = () => { slot.innerHTML = ''; };

  pasteBtn.addEventListener('click', async () => {
    try { const t = await navigator.clipboard.readText(); if (t) { input.value = t.trim(); input.focus(); } }
    catch (e) { input.focus(); }
  });

  function setBusy(on, label) {
    busy = on; goBtn.disabled = on;
    goBtn.innerHTML = on ? '<span class="spin"></span>' + (label || 'بنجهّز...') : 'تحميل';
  }

  function showError(msg) {
    clear();
    const box = document.createElement('div');
    box.className = 'error';
    box.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5h.01"/></svg><div><p>' + esc(msg) + '</p></div>';
    slot.appendChild(box);
  }

  function spinnerCard(text) {
    clear();
    const card = document.createElement('div');
    card.className = 'card result';
    card.innerHTML = '<div class="progress-wrap"><div class="ptop"><span class="stage">' + esc(text) + '</span><span class="pct"></span></div><div class="bar indet"><i></i></div></div>';
    slot.appendChild(card);
  }

  function renderInfo(data) {
    clear();
    const card = document.createElement('div');
    card.className = 'card result';
    const thumb = data.thumbnail ? '<img src="' + esc(data.thumbnail) + '" alt="" referrerpolicy="no-referrer" onerror="this.style.display=\\'none\\'">' : '<div class="ph">مفيش صورة معاينة</div>';
    const q = encodeURIComponent(data.url);
    const vDesc = [data.video.label, data.video.size_text ? 'حوالي ' + data.video.size_text : ''].filter(Boolean).join(' · ');
    const aDesc = [data.audio.label, data.audio.size_text ? 'حوالي ' + data.audio.size_text : ''].filter(Boolean).join(' · ');
    card.innerHTML =
      '<div class="thumb">' + thumb + (data.duration_text ? '<span class="badge">' + esc(data.duration_text) + '</span>' : '') + '</div>' +
      '<div class="meta"><h2>' + esc(data.title) + '</h2><div class="chips"><span class="chip">تيك توك</span>' +
        (data.uploader ? '<span class="chip">' + esc(data.uploader) + '</span>' : '') + '</div></div>' +
      '<div class="choices">' +
        '<a class="choice video" href="/dl?mode=video&url=' + q + '" download style="text-decoration:none;color:inherit">' +
          '<span class="ico"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6" width="14" height="12" rx="2.5"/><path d="m16.5 10.5 4.5-2.5v8l-4.5-2.5"/></svg></span>' +
          '<span class="txt"><span class="t">فيديو بأعلى دقة</span><span class="d">' + esc(vDesc) + '</span></span><span class="go">›</span></a>' +
        '<a class="choice audio" href="/dl?mode=audio&url=' + q + '" download style="text-decoration:none;color:inherit">' +
          '<span class="ico"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg></span>' +
          '<span class="txt"><span class="t">صوت MP3</span><span class="d">' + esc(aDesc) + '</span></span><span class="go">›</span></a>' +
      '</div>';
    slot.appendChild(card);
  }

  async function submit() {
    const url = input.value.trim();
    if (!url || busy) return;
    setBusy(true, 'بنجيب البيانات...');
    spinnerCard('بنجيب بيانات الفيديو...');
    try {
      const res = await fetch('/api/info?url=' + encodeURIComponent(url), { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'حصلت مشكلة في قراءة اللينك.');
      data.url = url;
      info = data;
      setBusy(false);
      renderInfo(data);
    } catch (e) {
      setBusy(false);
      showError(e.message || 'حصلت مشكلة. جرّب تاني.');
    }
  }

  form.addEventListener('submit', (ev) => { ev.preventDefault(); submit(); });
  input.addEventListener('input', () => { if (!input.value.trim()) clear(); });
})();
</script>
</body>
</html>
`;

function serveHtml() {
  return new Response(HTML, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=600",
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
      return serveHtml();
    }

    if (url.pathname === "/healthz") {
      return json({ ok: true });
    }

    if (url.pathname === "/debug") {
      const link = normalize(url.searchParams.get("url")) || "https://www.tiktok.com/@bnsk07/video/7271130906838994222";
      const target = TIKWM + "?url=" + encodeURIComponent(link) + "&hd=1";
      try {
        const r = await fetch(target, {
          headers: { "User-Agent": UA, Referer: "https://www.tikwm.com/", Accept: "application/json, text/plain, */*" },
        });
        const body = await r.text();
        return json({ status: r.status, ct: r.headers.get("content-type"), len: body.length, head: body.slice(0, 300) });
      } catch (e) {
        return json({ error: String(e) }, 500);
      }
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
