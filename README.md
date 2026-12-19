# نزّل فيديو — تنزيل فيديو/صوت من لينك سوشيال

خدمة صغيرة (FastAPI + yt-dlp + ffmpeg) بتاخد لينك فيديو من تيك توك / إنستجرام / يوتيوب / X / فيسبوك،
وترجّع الفيديو بأعلى دقة (MP4) أو الصوت لوحده (MP3). الواجهة عربي RTL، موبايل أولًا.

## الحالة الحالية — نسختين

1. **نسخة شغالة على Cloudflare Workers (مجانية ١٠٠٪، بدون كارت):**
   https://socialdl.elzorex4.workers.dev — تيك توك بس (فيديو HD من غير علامة مائية + MP3)،
   عن طريق tikwm API. الملفات: `index-worker.html` (الواجهة) و`worker.js` (الـWorker).
2. **نسخة Docker كاملة (yt-dlp + ffmpeg):** تيك توك + إنستجرام + X + فيسبوك (ويوتيوب لو الـIP نضيف).
   محتاجة أي استضافة بتشغّل Docker.

## إيه اللي جوه

```
worker/worker.js       Worker كلاودفلير (تيك توك فقط)
index-worker.html      واجهة نسخة Cloudflare
flat/main.py           الباكند (FastAPI)
app/static/index.html  الواجهة (صفحة واحدة، عربي RTL)
Dockerfile             الصورة (python + ffmpeg)
render.yaml            إعداد النشر على Render (خطة Free)
requirements.txt
```

## الـ API

| المسار | الوظيفة |
| --- | --- |
| `POST /api/info` | `{"url": "..."}` → العنوان، المدة، أعلى دقة فيديو، حجم MP3 التقريبي |
| `POST /api/download` | `{"url": "...", "mode": "video"\|"audio"}` → `{"job_id": "..."}` |
| `GET /api/job/{id}` | حالة المهمة + نسبة التقدم |
| `GET /api/file/{id}` | بينزّل الملف (stream من الديسك، ويتحذف بعد ما يتبعت) |
| `GET /healthz` | فحص صحة الخدمة |

## الحدود الافتراضية (متغيّرات بيئة)

| المتغيّر | الافتراضي | المعنى |
| --- | --- | --- |
| `MAX_DURATION_SECONDS` | `1800` | أقصى مدة للفيديو (٣٠ دقيقة) |
| `MAX_FILESIZE_MB` | `500` | أقصى حجم للملف |
| `MAX_JOB_SECONDS` | `420` | أقصى وقت للمهمة الواحدة |
| `MAX_CONCURRENT_JOBS` | `2` | عدد المهام المتزامنة |
| `MAX_QUEUE` | `12` | أقصى عدد مهام في الطابور |
| `RATE_LIMIT_PER_HOUR` | `30` | أقصى طلبات لكل IP في الساعة |
| `JOB_TTL_SECONDS` | `900` | مدة الاحتفاظ بالملف الجاهز |
| `YTDLP_COOKIES_FILE` | فاضي | مسار ملف كوكيز اختياري (مش موجود في الكود) |

## التشغيل المحلي بـ Docker

```bash
docker build -t socialdl .
docker run --rm -p 8000:8000 socialdl
# افتح http://localhost:8000
```

## التشغيل من غير Docker

محتاج `python3.11+` و `ffmpeg` في الـ PATH:

```bash
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

## النشر على Render (Free، من غير كارت)

1. ارفع المجلد ده على ريبو GitHub (public).
2. Render → **New → Web Service** → **Public Git repository** → الصق لينك الريبو.
3. Runtime: **Docker** (بيتقرأ الـ Dockerfile لوحده). Instance type: **Free**. Region: **Frankfurt**.
4. Health check path: `/healthz`. اضغط **Create Web Service**.

أو من Blueprint: **New → Blueprint** واختار الريبو، `render.yaml` هيعمل الباقي.

### حدود خطة Free في Render

- الخدمة بتنام بعد ١٥ دقيقة من غير زيارات، وأول زيارة بعد كده بتاخد حوالي دقيقة تصحى.
- ٥١٢ ميجا رام، وباندويدث محدود شهريًا.
- الملفات المؤقتة بتتمسح مع أي إعادة نشر.

## ملاحظة مهمة عن حجب المنصات

يوتيوب وتيك توك بيحجبوا IP السيرفرات (داتا سنتر). من سيرفر عادي:
إنستجرام و X وفيسبوك بيشتغلوا، ويوتيوب بيرجّع «Sign in to confirm you're not a bot»،
وتيك توك بيرجّع «Your IP address is blocked». ده حجب من المنصة نفسها مش عيب في الكود،
والحل الوحيد إن السيرفر يشتغل من IP منزلي/ريسيدنشال أو بكوكيز حساب حقيقي.

## الخصوصية

اللينكات مش بتتسجل في أي لوج، والملفات المؤقتة بتتحذف بعد التنزيل. مفيش مفاتيح أو أسرار في الكود.


## نشر نسخة Cloudflare Workers (بدون داشبورد)

```bash
ACCOUNT_ID=<account id>
CF_TOKEN=<API token بصلاحية Workers Scripts:Edit>
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/socialdl" \
  -H "Authorization: Bearer $CF_TOKEN" \
  --form 'metadata={"main_module":"worker.js","compatibility_date":"2026-01-01"};type=application/json' \
  --form 'worker.js=@worker/deploy.js;type=application/javascript+module'

curl -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/socialdl/subdomain" \
  -H "Authorization: Bearer $CF_TOKEN" -H "content-type: application/json" \
  --data '{"enabled":true,"previews_enabled":false}'
```

`worker/deploy.js` هو نفس `worker.js` بس بالـHTML مضمّن جواه (مولّد من `index-worker.html`).
الـWorker بيخزّن نتيجة كل لينك في cache دقيقتين، لأن tikwm المجاني مسموح له طلب واحد في الثانية.
