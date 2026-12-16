# راصد ألفا (Rasid Alpha) — منصة التحليل الجيولوجي والجيوفيزيائي والاستشعار عن بُعد

منصة متكاملة لتحليل التضاريس، الجاذبية الدقيقة لكشف التجاويف، تداخل الرادار التقديري (InSAR)، وأرشيف الأقمار الصناعية، مبنية بـ **React + Vite + TypeScript + Express + Firebase + Python**.

---

## 1. المتطلبات الأساسية (Prerequisites)

- **Node.js**: الإصدار `20+` أو `22+` (يُفضَّل `22 LTS`).
- **مدير الحزم**: `npm` (مدعوم رسمياً) أو `bun`.
- **Python**: الإصدار `3.10+` (لتشغيل محرك التضاريس `python_earth_studio` واختباراته).
- **مفتاح Gemini API**: مطلوب لمسارات التحليل التركيبي بالذكاء الاصطناعي (`GEMINI_API_KEY`).

---

## 2. متغيرات البيئة (Environment Variables)

انسخ `.env.example` إلى `.env` واضبط القيم التالية:

| المتغير | الوصف | افتراضي |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | مفتاح Google Gemini API (يُستخدم على الخادم فقط — لا يُكشف للمتصفح) | مطلوب |
| `PORT` | منفذ تشغيل الخادم (في بيئة التطوير 3000) | `3000` |
| `CACHE_DIR` | مسار التخزين المؤقت المستمر (خارج `/tmp`) | `./.data/cache` |
| `LLM_RATE_LIMIT_PER_HOUR` | الحد الأقصى لطلبات الذكاء الاصطناعي لكل IP في الساعة | `20` |
| `APP_CHECK_ENFORCE` | تفعيل التحقق الإلزامي من `X-Firebase-AppCheck` على الخادم (`true`/`false`) | `false` |

---

## 3. أوامر التشغيل والبناء والتحقق (Scripts)

```bash
# تثبيت الحزم
npm install

# تشغيل بيئة التطوير (Express + Vite middlewares على المنفذ 3000)
npm run dev

# فحص الأنواع والأخطاء البرمجية (TypeScript)
npm run lint

# بناء النسخة الإنتاجية
npm run build

# تشغيل النسخة الإنتاجية (متوافق مع Node 20+ عبر tsx)
npm start
```

### أوامر التحقق العلمي والاختبارات الآلية:

```bash
# 1. التحقق الآلي لخط الجاذبية الدقيقة (النماذج الأمامية + التصحيحات + العكس + اختبار Non-Inverse-Crime)
npm run verify:gravity

# 2. تشغيل Benchmark الجاذبية الكامل (SPEC 6.2/6.3: 200 كشف / 500 Null + تعميم خارج النموذج)
#    يحفظ النتائج في docs/gravity-benchmark-results.json
npm run benchmark:gravity

# 3. التحقق الآلي من الصدق العلمي وفصل المصادر ومنع الهلوسة والسقوط الصامت
#    يحفظ التقرير في docs/truthfulness-verification-report.json
npm run verify:truthfulness

# 4. اختبارات محرك بايثون (التحقق من اتجاه الشمال للأعلى + الاختبار الآلي للواجهة والتصدير)
python3 python_earth_studio/verify_orientation.py
python3 python_earth_studio/test_gui_headless.py
```

---

## 4. تصنيف موثوقية البيانات (Truthfulness & Provenance Classification)

يفصل النظام بشكل صريح ومرئي في الردود والواجهة بين **3 مستويات من الموثوقية**:

| المستوى | الوسم في الواجهة | المصادر والوحدات التابعة | ملاحظات علمية ملزمة |
| :--- | :--- | :--- | :--- |
| **1. بيانات حقيقية / حتمية** | `بيانات حقيقية / حتمية` | - **استوديو الأرض الحقيقي** (Copernicus GLO-30 / SRTM DEM بدقة أصلية 30–90م، رطوبة التربة والطقس من Open-Meteo، صور Esri/CORONA، تصريف D8، انحدار وتظليل).<br>- **خط الجاذبية الدقيقة** (Longman Earth Tide، Bouguer، Free-Air، Variable Projection + MCMC 90% CI، معايرة عتبة ΔChi² خارج العينة). | لا يُعاد أي رقم افتراضي صامت عند فشل المصدر الخارجي؛ يُرجع الخادم `503 UPSTREAM_DATA_UNAVAILABLE`. |
| **2. نماذج استشعار تقديرية** | `نموذج استشعار تقديري (Modeled)` | - **نموذج InSAR التقديري** (محسوب من DEM + سجل زلازل USGS ComCat).<br>- **الطبقات الحرارية TIR والمغناطيسية النموذجية**.<br>- **مؤشرات NDVI / NDMI المشتقة من رطوبة التربة**.<br>- **المقاطع الطبوغرافية ومؤشرات عروق الذهب والتطور التكتوني**. | حسابات مستقلة تماماً دون حقن مخرجات AI في الشبكات الفيزيائية. مؤشرا NDVI/NDMI مُعلَّمان صراحةً كـ **«تقدير من الرطوبة (غير طيفي — ليس Sentinel-2 L2A)»**. |
| **3. تقديرات غير مُعايَرة بالذكاء الاصطناعي** | `تقدير غير مُعايَر (LLM)` | - **تفسير الطبقات العميقة والاحتمالات تحت السطحية** في `/api/analyze-site`.<br>- **المجسم 3D للأجسام تحت السطح**.<br>- **التحليل الأثري والأرشيفي التركيبي**. | كل احتمال مرتبط بأرقام أدلة حقيقية (`EV-*`) من بيانات الموقع؛ يُرفض أي ادعاء بلا دليل وتُزال ألفاظ اليقين غير المُعايَر («بؤرة» / «هدف»). يتطلب تحققاً ميدانياً بأجهزة GPR / ERT / جاذبية دقيقة. |

---

## 5. قائمة التحقق الأمني قبل النشر (Pre-Deployment Security Checklist)

1. **قفل المالك الوحيد (Firebase Auth + Admin Verification)**: جميع مسارات `/api/*` تتطلب رمز Firebase ID Token سارٍ للبريد الموثّق للمالك فقط، وجميع مجموعات Firestore (`/savedSites`, `/analysisHistory`) محمية بقواعد `firestore.rules` مع قاعدة رفض افتراضي شاملة (`allow read, write: if false`).
2. **حماية من استنزاف الحصة (Rate Limiting)**: مسارات الذكاء الاصطناعي (`/api/analyze-site`, `/api/timelapse-analysis`, `/api/archaeology-suite`) محمية بـ `express-rate-limit` قابلة للضبط عبر `LLM_RATE_LIMIT_PER_HOUR`.
3. **حماية Firebase App Check (اختياري للإنتاج)**: اضبط `APP_CHECK_ENFORCE=true` على الخادم بعد تفعيل reCAPTCHA Enterprise في لوحة Firebase لمنع الطلبات الآلية غير المصرح بها.
4. **سقف ميزانية Google Cloud Billing**: يُوصى بضبط تنبيه وحدّ إنفاق يومي (Daily Budget Cap) على مشروع Google Cloud المرتبط بمفتاح `GEMINI_API_KEY` قبل الإطلاق الإنتاجي.
