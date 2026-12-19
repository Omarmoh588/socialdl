"""Social video/audio downloader - small FastAPI service around yt-dlp + ffmpeg."""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from collections import defaultdict, deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

import json
import urllib.error
import urllib.parse
import urllib.request

import yt_dlp
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from starlette.background import BackgroundTask
from pydantic import BaseModel

# ---------------------------------------------------------------- config
MAX_DURATION_SECONDS = int(os.environ.get("MAX_DURATION_SECONDS", 1800))       # 30 min
MAX_FILESIZE_MB = int(os.environ.get("MAX_FILESIZE_MB", 500))                  # 500 MB
MAX_JOB_SECONDS = int(os.environ.get("MAX_JOB_SECONDS", 420))                  # wall clock per job
MAX_CONCURRENT_JOBS = int(os.environ.get("MAX_CONCURRENT_JOBS", 2))
MAX_QUEUE = int(os.environ.get("MAX_QUEUE", 12))
RATE_LIMIT_PER_HOUR = int(os.environ.get("RATE_LIMIT_PER_HOUR", 30))
JOB_TTL_SECONDS = int(os.environ.get("JOB_TTL_SECONDS", 900))
INFO_TIMEOUT_SECONDS = int(os.environ.get("INFO_TIMEOUT_SECONDS", 45))
COOKIES_FILE = os.environ.get("YTDLP_COOKIES_FILE", "").strip()  # optional, never committed

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TIKWM_API = os.environ.get("TIKWM_API", "https://www.tikwm.com/api/")

TMP_ROOT = Path(os.environ.get("TMP_ROOT", tempfile.gettempdir())) / "socialdl"
TMP_ROOT.mkdir(parents=True, exist_ok=True)

ALLOWED_HOSTS = {
    "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "music.youtube.com",
    "tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com",
    "instagram.com", "www.instagram.com", "instagr.am", "ddinstagram.com",
    "x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com",
    "facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch", "fb.com", "web.facebook.com",
    "threads.net", "www.threads.net", "vimeo.com", "www.vimeo.com",
}

PLATFORM_LABELS = {
    "youtube": "يوتيوب", "tiktok": "تيك توك", "instagram": "إنستجرام",
    "twitter": "X", "facebook": "فيسبوك", "threads": "ثريدز", "vimeo": "فيميو",
}

app = FastAPI(title="Social Downloader", docs_url=None, redoc_url=None)


# ---------------------------------------------------------------- helpers
def normalize_url(raw: str) -> str:
    raw = (raw or "").strip()
    if not raw:
        raise ValueError("empty")
    if not re.match(r"^https?://", raw, re.I):
        raw = "https://" + raw
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("scheme")
    host = (parsed.hostname or "").lower()
    if host not in ALLOWED_HOSTS:
        raise ValueError("host")
    return raw


def human_size(num: Optional[float]) -> Optional[str]:
    if not num:
        return None
    mb = float(num) / (1024 * 1024)
    if mb >= 1024:
        return f"{mb / 1024:.1f} جيجا"
    if mb >= 10:
        return f"{mb:.0f} ميجا"
    return f"{mb:.1f} ميجا"


def human_duration(seconds: Optional[float]) -> Optional[str]:
    if not seconds:
        return None
    seconds = int(seconds)
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


class UserError(Exception):
    """Error with a message that is safe to show to the visitor."""


def friendly_error(err: Exception) -> str:
    text = str(err)
    low = text.lower()
    if "sign in to confirm" in low or "not a bot" in low or "cookies" in low:
        return "المنصة رفضت الطلب من سيرفر الموقع (حماية من البوتات). جرّب لينك تاني أو منصة تانية."
    if "larger than max-filesize" in low or "file is larger" in low:
        return f"الملف أكبر من الحد المسموح ({MAX_FILESIZE_MB} ميجا). جرّب فيديو أقصر."
    if "duration" in low and "max" in low:
        return "الفيديو أطول من الحد المسموح."
    if "private" in low or "unavailable" in low or "removed" in low or "not available" in low:
        return "الفيديو مش متاح: ممكن يكون خاص أو محذوف أو محتاج تسجيل دخول."
    if "unsupported url" in low:
        return "اللينك ده مش مدعوم. جرّب لينك فيديو مباشر من تيك توك أو إنستجرام أو يوتيوب أو X أو فيسبوك."
    if "429" in low or "too many requests" in low:
        return "المنصة عاملة حد أقصى للطلبات. استنى شوية وجرّب تاني."
    if "403" in low or "forbidden" in low or "unexpected response" in low:
        return "المنصة رفضت الطلب من سيرفر الموقع. جرّب تاني بعد شوية."
    if "timed out" in low or "timeout" in low:
        return "الطلب خد وقت أطول من المسموح. جرّب تاني."
    if "http error 404" in low or "not found" in low:
        return "مش لاقي الفيديو على اللينك ده. اتأكد إن اللينك صح."
    if "geo" in low or "not available in your country" in low:
        return "الفيديو محجوب جغرافيًا عن سيرفر الموقع."
    return "حصلت مشكلة أثناء التجهيز. جرّب تاني، ولو اتكررت جرّب لينك تاني."



_FFMPEG_CACHE: dict = {}


def ffmpeg_exe() -> Optional[str]:
    """System ffmpeg if present, else the static binary shipped by imageio-ffmpeg."""
    if "path" in _FFMPEG_CACHE:
        return _FFMPEG_CACHE["path"]
    exe = shutil.which("ffmpeg")
    if not exe:
        try:
            import imageio_ffmpeg  # type: ignore

            exe = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:  # noqa: BLE001
            exe = None
    _FFMPEG_CACHE["path"] = exe
    return exe


def base_opts() -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "socket_timeout": 20,
        "retries": 2,
        "fragment_retries": 2,
        "nocheckcertificate": False,
        "cachedir": str(Path(os.environ.get("XDG_CACHE_HOME", "/tmp/cache")) / "yt-dlp"),
        "max_filesize": MAX_FILESIZE_MB * 1024 * 1024,
        "restrictfilenames": False,
        "consoletitle": False,
        "call_home": False,
        "writethumbnail": False,
        "noplaylist": True,
        "progress_hooks": [],
        "logger": _SilentLogger(),
    }
    if COOKIES_FILE and Path(COOKIES_FILE).exists():
        opts["cookiefile"] = COOKIES_FILE
    ffmpeg = ffmpeg_exe()
    if ffmpeg:
        opts["ffmpeg_location"] = ffmpeg
    return opts


class _SilentLogger:
    def debug(self, msg): pass
    def info(self, msg): pass
    def warning(self, msg): pass
    def error(self, msg): pass


# ---------------------------------------------------------------- jobs
@dataclass
class Job:
    id: str
    url: str
    mode: str
    status: str = "queued"          # queued | working | done | error
    progress: float = 0.0
    stage: str = "في الانتظار..."
    filename: str = ""
    title: str = ""
    path: Optional[str] = None
    error: str = ""
    workdir: Optional[str] = None
    created: float = field(default_factory=time.time)
    started: Optional[float] = None
    finished: Optional[float] = None
    lock: threading.Lock = field(default_factory=threading.Lock)


JOBS: dict[str, Job] = {}
JOBS_LOCK = threading.Lock()
_semaphore = asyncio.Semaphore(MAX_CONCURRENT_JOBS)
_rr_lock = asyncio.Lock()


def _job_snapshot(job: Job) -> dict:
    with job.lock:
        return {
            "id": job.id,
            "status": job.status,
            "progress": round(job.progress, 1),
            "stage": job.stage,
            "filename": job.filename,
            "error": job.error,
            "mode": job.mode,
        }


def _cleanup_stale_jobs() -> None:
    now = time.time()
    with JOBS_LOCK:
        for jid, job in list(JOBS.items()):
            if job.finished and now - job.finished > JOB_TTL_SECONDS:
                _delete_job_files(job)
                JOBS.pop(jid, None)


def _delete_job_files(job: Job) -> None:
    if job.path:
        try:
            Path(job.path).unlink(missing_ok=True)
        except OSError:
            pass
    if job.workdir:
        shutil.rmtree(job.workdir, ignore_errors=True)


def _safe_name(title: str, ext: str) -> str:
    title = re.sub(r"[\r\n\t]+", " ", title or "video").strip()
    title = re.sub(r'[\\/:*?"<>|#]+', "", title)
    title = re.sub(r"\s+", " ", title)[:80].strip() or "video"
    return f"{title}.{ext}"


# ---------------------------------------------------------------- extraction
def _extract_info(url: str) -> dict:
    opts = base_opts()
    opts["skip_download"] = True
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False)


def _pick_best_video(info: dict) -> dict:
    formats = [f for f in (info.get("formats") or []) if f.get("vcodec") not in (None, "none")]
    if not formats:
        return {}
    def score(f):
        return (
            (f.get("height") or 0),
            (f.get("tbr") or 0),
            (f.get("filesize") or f.get("filesize_approx") or 0),
        )
    best = max(formats, key=score)
    size = best.get("filesize") or best.get("filesize_approx")
    if not size:
        # merge estimate: video + best audio
        audios = [f for f in (info.get("formats") or []) if f.get("acodec") not in (None, "none") and f.get("vcodec") in (None, "none")]
        if audios:
            size = (size or 0) + max((a.get("filesize") or a.get("filesize_approx") or 0) for a in audios)
    return {
        "height": best.get("height"),
        "ext": best.get("ext") or "mp4",
        "size_bytes": size or None,
        "size_text": human_size(size),
        "label": f"{best.get('height')}p" if best.get("height") else "أعلى دقة",
    }


def _pick_audio(info: dict) -> dict:
    audios = [f for f in (info.get("formats") or []) if f.get("acodec") not in (None, "none") and f.get("vcodec") in (None, "none")]
    size = None
    if audios:
        best = max(audios, key=lambda f: (f.get("abr") or 0, f.get("tbr") or 0))
        size = best.get("filesize") or best.get("filesize_approx")
    duration = info.get("duration") or 0
    if not size and duration:
        size = duration * 192 * 1000 / 8  # 192 kbps mp3 estimate
    return {"ext": "mp3", "size_bytes": size or None, "size_text": human_size(size), "label": "MP3 · 192k"}


def _build_info_ytdlp(url: str) -> dict:
    try:
        info = _extract_info(url)
    except Exception as exc:  # noqa: BLE001
        raise UserError(friendly_error(exc)) from exc

    if info.get("_type") == "playlist":
        entries = [e for e in (info.get("entries") or []) if e]
        if not entries:
            raise UserError("مش لاقي فيديو على اللينك ده.")
        info = entries[0]

    duration = info.get("duration") or 0
    if duration and duration > MAX_DURATION_SECONDS:
        raise UserError(
            f"الفيديو مدته {human_duration(duration)}، والحد الأقصى {human_duration(MAX_DURATION_SECONDS)}. جرّب فيديو أقصر."
        )

    extractor = (info.get("extractor_key") or info.get("extractor") or "").lower()
    platform = next((label for key, label in PLATFORM_LABELS.items() if key in extractor), "فيديو")

    video = _pick_best_video(info)
    if video.get("size_bytes") and video["size_bytes"] > MAX_FILESIZE_MB * 1024 * 1024:
        video["too_big"] = True

    return {
        "source": "yt-dlp",
        "title": (info.get("title") or "فيديو").strip()[:160],
        "uploader": (info.get("uploader") or info.get("channel") or "").strip()[:80],
        "duration": duration,
        "duration_text": human_duration(duration),
        "thumbnail": info.get("thumbnail") or "",
        "platform": platform,
        "video": video,
        "audio": _pick_audio(info),
        "limits": {"max_duration_text": human_duration(MAX_DURATION_SECONDS), "max_size_mb": MAX_FILESIZE_MB},
    }


# ---------------------------------------------------------------- tiktok fallback
def _is_tiktok(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return host.endswith("tiktok.com")


def _http_get_json(url: str, timeout: int = 30) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Referer": "https://www.tikwm.com/"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def _tikwm_lookup(url: str) -> dict:
    query = urllib.parse.urlencode({"url": url, "hd": "1"})
    try:
        payload = _http_get_json(f"{TIKWM_API}?{query}")
    except Exception as exc:  # noqa: BLE001
        raise UserError("تيك توك مش بيرد على سيرفر الموقع دلوقتي. جرّب تاني بعد شوية.") from exc
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(payload, dict) or payload.get("code") != 0 or not data:
        raise UserError("تيك توك مش راضي يدّي الفيديو ده من سيرفر الموقع. جرّب لينك تاني أو جرّب بعد شوية.")
    return data


def _tikwm_stream(src: str, dest: Path, job: Optional["Job"], deadline: float, stage: str) -> None:
    req = urllib.request.Request(src, headers={"User-Agent": UA, "Referer": "https://www.tikwm.com/"})
    with urllib.request.urlopen(req, timeout=30) as resp, open(dest, "wb") as out:
        total = int(resp.headers.get("Content-Length") or 0)
        done = 0
        while True:
            chunk = resp.read(262144)
            if not chunk:
                break
            out.write(chunk)
            done += len(chunk)
            if done > MAX_FILESIZE_MB * 1024 * 1024:
                raise UserError(f"الملف أكبر من الحد المسموح ({MAX_FILESIZE_MB} ميجا). جرّب فيديو أقصر.")
            if time.time() > deadline:
                raise UserError("الطلب خد وقت أطول من المسموح. جرّب فيديو أقصر أو جرّب تاني.")
            if job is not None:
                with job.lock:
                    job.stage = stage
                    if total:
                        job.progress = max(0.0, min(95.0, done / total * 90.0))


def _ffmpeg_to_mp3(src: Path, dest: Path, deadline: float) -> None:
    exe = ffmpeg_exe()
    if not exe:
        raise UserError("تحويل الصوت مش متاح على السيرفر ده. جرّب تنزّل الفيديو بدل الصوت.")
    timeout = max(20, int(deadline - time.time()))
    proc = subprocess.run(
        [exe, "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
         "-vn", "-acodec", "libmp3lame", "-b:a", "192k", str(dest)],
        capture_output=True, timeout=timeout,
    )
    if proc.returncode != 0 or not dest.exists():
        raise UserError("مش عارفين نحول الصوت MP3 للفيديو ده. جرّب تنزّل الفيديو بدل الصوت.")


def build_info_tikwm(url: str) -> dict:
    data = _tikwm_lookup(url)
    duration = 0
    try:
        duration = int(float(data.get("duration") or 0))
    except (TypeError, ValueError):
        duration = 0
    if duration and duration > MAX_DURATION_SECONDS:
        raise UserError(
            f"الفيديو مدته {human_duration(duration)}، والحد الأقصى {human_duration(MAX_DURATION_SECONDS)}. جرّب فيديو أقصر."
        )
    size = None
    for key in ("hd_size", "size", "wm_size"):
        try:
            if data.get(key):
                size = int(data[key])
                break
        except (TypeError, ValueError):
            continue
    author = data.get("author") or {}
    uploader = author.get("nickname") if isinstance(author, dict) else ""
    audio_size = duration * 192 * 1000 / 8 if duration else None
    return {
        "source": "tikwm",
        "title": (data.get("title") or "فيديو تيك توك").strip()[:160],
        "uploader": (uploader or "").strip()[:80],
        "duration": duration,
        "duration_text": human_duration(duration),
        "thumbnail": data.get("cover") or data.get("origin_cover") or "",
        "platform": "تيك توك",
        "video": {
            "height": None,
            "ext": "mp4",
            "size_bytes": size,
            "size_text": human_size(size),
            "label": "HD · من غير علامة مائية",
            "too_big": bool(size and size > MAX_FILESIZE_MB * 1024 * 1024),
        },
        "audio": {"ext": "mp3", "size_bytes": audio_size, "size_text": human_size(audio_size), "label": "MP3 · 192k"},
        "limits": {"max_duration_text": human_duration(MAX_DURATION_SECONDS), "max_size_mb": MAX_FILESIZE_MB},
    }


def build_info(url: str) -> dict:
    if _is_tiktok(url):
        try:
            return _build_info_ytdlp(url)
        except UserError:
            pass
        except Exception:  # noqa: BLE001
            pass
        return build_info_tikwm(url)
    return _build_info_ytdlp(url)


# ---------------------------------------------------------------- download
def _run_job(job: Job) -> None:
    workdir = Path(tempfile.mkdtemp(prefix=f"{job.id}-", dir=str(TMP_ROOT)))
    job.workdir = str(workdir)
    deadline = time.time() + MAX_JOB_SECONDS
    try:
        try:
            _download_ytdlp(job, workdir, deadline)
        except Exception:
            if not _is_tiktok(job.url):
                raise
            # TikTok blocked the datacenter IP: retry through the public API fallback
            for leftover in workdir.iterdir():
                if leftover.is_file():
                    leftover.unlink(missing_ok=True)
            with job.lock:
                job.progress = 0.0
                job.stage = "بنجرب مسار تاني..."
            _download_tikwm(job, workdir, deadline)
        _finalize(job, workdir)
    except UserError as exc:
        _fail(job, str(exc))
    except Exception as exc:  # noqa: BLE001
        _fail(job, friendly_error(exc))


def _download_ytdlp(job: Job, workdir: Path, deadline: float) -> None:
    def hook(d):
        if time.time() > deadline:
            raise UserError("الطلب خد وقت أطول من المسموح. جرّب فيديو أقصر أو جرّب تاني.")
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            with job.lock:
                job.stage = "بننزّل من المنصة..."
                if total:
                    job.progress = max(0.0, min(95.0, done / total * 90.0))
        elif d.get("status") == "finished":
            with job.lock:
                job.stage = "بنجهّز الملف (دمج/تحويل)..."
                job.progress = 92.0

    opts = base_opts()
    opts["progress_hooks"] = [hook]
    opts["outtmpl"] = str(workdir / "%(title).80s.%(ext)s")
    if job.mode == "audio":
        opts["format"] = "bestaudio/best"
        opts["postprocessors"] = [{
            "key": "FFmpegExtractAudio",
            "preferredcodec": "mp3",
            "preferredquality": "192",
        }]
    else:
        opts["format"] = "bv*+ba/b"
        opts["merge_output_format"] = "mp4"

    with job.lock:
        job.status = "working"
        job.started = time.time()
        job.stage = "بنقرأ بيانات الفيديو..."

    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(job.url, download=True)
        if info.get("_type") == "playlist":
            entries = [e for e in (info.get("entries") or []) if e]
            info = entries[0] if entries else info
    job.title = (info or {}).get("title") or ""


def _download_tikwm(job: Job, workdir: Path, deadline: float) -> None:
    data = _tikwm_lookup(job.url)
    src = data.get("hdplay") or data.get("play") or data.get("wmplay")
    if not src:
        raise UserError("مش لاقيين نسخة قابلة للتنزيل من الفيديو ده.")
    raw = workdir / "tiktok.mp4"
    with job.lock:
        job.status = "working"
        job.stage = "بننزّل من تيك توك..."
    _tikwm_stream(src, raw, job, deadline, "بننزّل من تيك توك...")
    with job.lock:
        job.stage = "بنجهّز الملف..."
        job.progress = 92.0
    if job.mode == "audio":
        mp3 = workdir / "tiktok_audio.mp3"
        _ffmpeg_to_mp3(raw, mp3, deadline)
        raw.unlink(missing_ok=True)
    job.title = (data.get("title") or "tiktok").strip()[:120]


def _finalize(job: Job, workdir: Path) -> None:
    files = [p for p in workdir.iterdir() if p.is_file()]
    media = [p for p in files if p.suffix.lower() in (".mp4", ".mkv", ".webm", ".mp3", ".m4a", ".opus")]
    if not media:
        raise UserError("الملف مخرجش صح. جرّب تاني.")
    media.sort(key=lambda p: p.stat().st_size, reverse=True)
    out = media[0]
    if out.stat().st_size > MAX_FILESIZE_MB * 1024 * 1024:
        raise UserError(f"الملف أكبر من الحد المسموح ({MAX_FILESIZE_MB} ميجا).")
    title = job.title or out.stem
    final = workdir / _safe_name(title, out.suffix.lstrip("."))
    if out != final:
        out.rename(final)
    with job.lock:
        job.path = str(final)
        job.filename = final.name
        job.progress = 100.0
        job.stage = "جاهز"
        job.status = "done"
        job.finished = time.time()


def _fail(job: Job, message: str) -> None:
    with job.lock:
        job.status = "error"
        job.error = message
        job.stage = "فشل"
        job.finished = time.time()
    if job.workdir:
        shutil.rmtree(job.workdir, ignore_errors=True)


# ---------------------------------------------------------------- rate limit
_hits: dict[str, deque] = defaultdict(deque)
_hits_lock = threading.Lock()


def _rate_limited(ip: str) -> bool:
    now = time.time()
    with _hits_lock:
        q = _hits[ip]
        while q and now - q[0] > 3600:
            q.popleft()
        if len(q) >= RATE_LIMIT_PER_HOUR:
            return True
        q.append(now)
        return False


def _client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


# ---------------------------------------------------------------- routes
class InfoRequest(BaseModel):
    url: str


class DownloadRequest(BaseModel):
    url: str
    mode: str = "video"


@app.get("/", response_class=HTMLResponse)
async def index():
    return HTMLResponse((Path(__file__).parent / "index.html").read_text(encoding="utf-8"))


@app.get("/healthz")
async def healthz():
    return {"ok": True}


@app.post("/api/info")
async def api_info(payload: InfoRequest, request: Request):
    _cleanup_stale_jobs()
    if _rate_limited(_client_ip(request)):
        return JSONResponse({"error": "عدد كبير من الطلبات. استنى شوية وجرّب تاني."}, status_code=429)
    try:
        url = normalize_url(payload.url)
    except ValueError:
        return JSONResponse(
            {"error": "اللينك مش مدعوم. الصق لينك فيديو من تيك توك أو إنستجرام أو يوتيوب أو X أو فيسبوك."},
            status_code=400,
        )
    try:
        info = await asyncio.wait_for(asyncio.to_thread(build_info, url), timeout=INFO_TIMEOUT_SECONDS + 10)
    except asyncio.TimeoutError:
        return JSONResponse({"error": "المنصة اتأخرت في الرد. جرّب تاني."}, status_code=504)
    except UserError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    except Exception:  # noqa: BLE001
        return JSONResponse({"error": "حصلت مشكلة في قراءة اللينك. جرّب تاني."}, status_code=500)
    return info


@app.post("/api/download")
async def api_download(payload: DownloadRequest, request: Request):
    _cleanup_stale_jobs()
    try:
        url = normalize_url(payload.url)
    except ValueError:
        return JSONResponse({"error": "اللينك مش موافق للشكل المتوقع."}, status_code=400)
    if payload.mode not in ("video", "audio"):
        return JSONResponse({"error": "اختيار غير معروف."}, status_code=400)

    with JOBS_LOCK:
        active = sum(1 for j in JOBS.values() if j.status in ("queued", "working"))
        if active >= MAX_QUEUE:
            return JSONResponse({"error": "الموقع مشغول شوية دلوقتي. جرّب بعد دقيقة."}, status_code=429)

    job = Job(id=uuid.uuid4().hex[:12], url=url, mode=payload.mode)
    with JOBS_LOCK:
        JOBS[job.id] = job

    async def runner():
        async with _semaphore:
            await asyncio.to_thread(_run_job, job)

    asyncio.create_task(runner())
    return {"job_id": job.id}


@app.get("/api/job/{job_id}")
async def api_job(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        return JSONResponse({"error": "الطلب مش موجود أو انتهت صلاحيته."}, status_code=404)
    return _job_snapshot(job)


@app.get("/api/file/{job_id}")
async def api_file(job_id: str):
    job = JOBS.get(job_id)
    if not job or job.status != "done" or not job.path or not Path(job.path).exists():
        raise HTTPException(status_code=404, detail="الملف مش جاهز")
    path = Path(job.path)
    media_type = "audio/mpeg" if path.suffix.lower() == ".mp3" else "video/mp4"
    def cleanup():
        # runs after the response body is fully sent
        _delete_job_files(job)
        with JOBS_LOCK:
            JOBS.pop(job.id, None)

    return FileResponse(
        path,
        media_type=media_type,
        filename=job.filename,
        background=BackgroundTask(cleanup),
    )


@app.get("/api/config")
async def api_config():
    return {
        "max_duration_text": human_duration(MAX_DURATION_SECONDS),
        "max_size_mb": MAX_FILESIZE_MB,
    }
