# خدمة إرسال واتساب لجمعية (Baileys)

خدمة Node صغيرة: الويب يبعتها صورة (إيصال/كشف) + رقم العضو + كابشن، وهي تبعتهم على واتساب العضو من رقم المستخدم نفسه (`+201023116355`) كجهاز مرتبط، من غير ما تفتح واتساب ولا تختار محادثة.

الرقم بيفضل على تليفونه زي ما هو؛ الخدمة بتتضاف كـ«جهاز مرتبط» زي واتساب ويب.

## المسارات

| المسار | التوكن | الوظيفة |
| --- | --- | --- |
| `GET /health` | لا | حالة سريعة (للمراقبة والـkeep-alive) |
| `GET /qr?k=SETUP` | SETUP | صفحة الربط: QR + زرار «اطلب كود ربط» |
| `POST /pair?k=SETUP` | SETUP | يطلب كود ربط 8 حروف للرقم المضبوط |
| `GET /api/state?k=SETUP` | SETUP | حالة JSON كاملة (الحالة، الكود، عدد المرسل) |
| `POST /send` | API | `{ to, imageBase64 \| imageUrl, caption }` |
| `POST /logout?k=SETUP` | SETUP | يفصل الجهاز (نادرًا) |

`POST /send` بيقبل التوكن في `Authorization: Bearer <token>` أو `x-api-token`.

الردود: `200 {ok:true,id}` · `401` توكن غلط · `400` صورة/رقم غلط · `429` تعديت الحد (فيه `retryAfterSeconds`) · `503` الواتساب مش متصل.

## المتغيرات

شوف `.env.example`. الأهم: `WA_API_TOKEN` (إجباري)، `WA_SETUP_TOKEN`، `WA_PHONE`، `WA_ALLOW_ORIGINS`.

حدود الإرسال الافتراضية للحماية من الحظر: **30 في الساعة، 120 في اليوم، 8 ثواني على الأقل بين رسالة ورسالة**، والإرسال بيتنفذ واحد ورا التاني (مش متوازي).

## التشغيل محليًا

```bash
npm install
cp .env.example .env   # املأ التوكنات
node --env-file=.env src/index.js
# افتح http://localhost:8080/qr?k=<WA_SETUP_TOKEN>
```

## النشر

### أ) أي VPS / كمبيوتر شغال دايم
```bash
docker build -t jam3iya-wa .
docker run -d --restart=always -p 8080:8080 --env-file .env jam3iya-wa
```
هنا `WA_AUTH_STORE=file` كفاية، بس لازم قرص ثابت (volume) على `/tmp/jam3iya-wa-auth` أو غيّر `WA_AUTH_DIR` لمكان ثابت.

### ب) استضافة مجانية بتصحي من النوم (Render)
1. ارفع المجلد على ريبو (أو استخدم `render.yaml` كـBlueprint).
2. نوع الخدمة: Docker، الخطة Free، Health check: `/health`.
3. حط المتغيرات من `.env.example`، وخلي `WA_AUTH_STORE=supabase`.
4. نفّذ `supabase.sql` مرة واحدة في Supabase (مش D1) وخد `SUPABASE_URL` و`SUPABASE_SERVICE_KEY` من Project Settings ← API.
5. الخطة المجانية بتنام بعد 15 دقيقة سكون، فلازم ping لـ`/health` كل 10 دقايق (cron-job.org أو من الويب نفسه). لو نامت، أول طلب بيدفع ثمن الصحيان (30–60 ثانية) والجلسة بترجع لوحدها من Supabase، مش محتاج مسح QR تاني.

### ج) Hugging Face Space (Docker) — من غير Git
Space جديد نوع Docker، ارفع ملفات المجلد من الواجهة (بدون `node_modules`)، وحط التوكنات في Settings ← Secrets.
محتاج في أول `README.md` بتاع الـSpace (ملف مختلف عن ده) واجهة كده:

```yaml
---
title: jam3iya-wa
sdk: docker
app_port: 8080
---
```

الكود بيبقى عام، فمتخلّيش أي سر في الملفات — التوكنات في Secrets بس.

## خطوة المستخدم (الربط)

1. افتح `https://<الخدمة>/qr?k=<WA_SETUP_TOKEN>` من أي متصفح (تليفونه أو الكمبيوتر).
2. من واتساب على تليفونه: **الإعدادات ← الأجهزة المرتبطة ← ربط جهاز**.
3. يمسح الـQR، أو يدوس «الربط برقم الهاتف بدلًا من ذلك» ويكتب الكود اللي في الصفحة (صلاحيته دقيقتين).
4. الصفحة تتحول لـ«مربوط». خلاص، الجهاز يفضل مربوط.

الكود اللي في الصفحة مرة واحدة بس ومش بيتخزن؛ لو ضاع اطلب واحد جديد.

## من الويب (مثال)

```js
async function sendReceipt(to, dataUrl, caption) {
  const res = await fetch('https://<الخدمة>/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-token': WA_TOKEN },
    body: JSON.stringify({ to, imageBase64: dataUrl, caption }),
  });
  return res.json(); // { ok, id } أو { ok:false, error, retryAfterSeconds }
}
```

`WA_TOKEN` يتخزن مرة واحدة في إعدادات التطبيق (localStorage) — **متتحطش في كود الويب العام**، لأن أي حد يفتح الموقع يقدر يقراه ويبعت من رقم المستخدم.

## ملاحظات أمان

- Baileys مش واتساب رسمي. الإرسال من رقم شخصي بمعدل عالي ممكن يعرضه للحظر، والحدود فوق هي خط الدفاع.
- الخدمة مش بتقرا الرسائل الجاية ولا بترد؛ بتستخدمها للإرسال بس.
- `POST /send` بيقبل `imageUrl` كمان لو الصورة على استضافة (أخف من base64).
