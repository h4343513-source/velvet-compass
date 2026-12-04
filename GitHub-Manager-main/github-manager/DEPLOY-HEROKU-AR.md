# نشر GitHub-Manager على Heroku (مع قاعدة بيانات JawsDB MySQL)

اسم التطبيق على Heroku: **githubmanager**
قاعدة البيانات: **JawsDB MySQL — Kitefin Shared – Free**

## 0. ماذا تحتاجين؟

- مجلد المشروع `github-manager/` (أو الملف المضغوط `github-manager.zip`).
- حساب على Heroku، وأداة Heroku CLI، ومستودع git.
- رمز بوت تلغرام (من @BotFather) — راجعي `TELEGRAM-MINIAPP-AR.md`.
  أنتِ **لا تحتاجين** رمز GitHub للنشر نفسه: كل مستخدم يكتب رمز GitHub
  الخاص به على جهازه، والرمز لا يصل إلى الخادم أبداً.

## 1. إرسال نموذج طلب JawsDB (افعلي هذا أولاً)

لقد فتحتِ هذه الشاشة من قبل (dashboard.heroku.com/apps/githubmanager):

1. في لوحة تحكم Heroku، افتحي تطبيق **githubmanager** ← **Resources**.
2. ابحثي عن إضافة **JawsDB MySQL**، الخطة **Kitefin Shared – Free**.
3. اضغطي **Submit Order Form**.
4. انتظري حتى تظهر الإضافة متصلة. بعدها يضبط Heroku متغير
   `JAWSDB_URL` تلقائياً — **لا تكتبيه بيدك**، ولا تشاركيه مع أحد:
   فهو يحتوي على كلمة مرور قاعدة البيانات.

الخطة المجانية Kitefin هي قاعدة بيانات MySQL مشتركة. وهي كافية
للتفضيلات وسجل الرفع (صفوف صغيرة، وبدون محتوى الملفات). وإذا امتلأت
يوماً ما، يستمر التطبيق في العمل — يسجل الخادم تحذيراً فقط،
وتبقى التفضيلات محفوظة على الجهاز.

## 2. تجهيز المشروع

```bash
unzip github-manager.zip
cd github-manager
git init
git add .
git commit -m "GitHub-Manager v1.0.0"
```

تأكدي من وجود هذه الملفات (النشر يفشل بدونها):

- `Procfile` — يجب أن يحتوي بالضبط على: `web: npm start`
- `package.json` — يحتوي على `start` و`postinstall` (أي `npm run build`)
- `.node-version` — `20.19.0`
- `server.js` و`db/schema.sql` و`src/App.jsx` و`index.html`

## 3. إنشاء تطبيق Heroku أو ربطه

```bash
heroku login
heroku git:remote -a githubmanager
# إذا كان التطبيق غير موجود بعد:
#   heroku create githubmanager
```

## 4. ضبط متغيرات البيئة

```bash
heroku config:set BOT_TOKEN=<token-from-BotFather>
heroku config:set NODE_ENV=production
```

- `BOT_TOKEN` — رمز بوت تلغرام. **على الخادم فقط.**
- `JAWSDB_URL` — تضبطه إضافة JawsDB تلقائياً. تأكدي من وجوده:
  `heroku config:get JAWSDB_URL` (يطبع رابطاً يبدأ بـ `mysql://…`).
- **لا يوجد** متغير لرمز GitHub. لا تنشئي واحداً.

## 5. النشر

```bash
git push heroku main
```

يقوم Heroku بتشغيل `npm install`، ثم `npm run build` (يبني تطبيق React
بواسطة Vite داخل مجلد `dist/`)، ثم يشغّل خادم الويب بالأمر `npm start`.

راقبي النشر:

```bash
heroku logs --tail
```

يجب أن تري:

```
Database schema ready.
github-manager listening on port <PORT>
```

وإذا رأيتِ `JAWSDB_URL not set — running without database persistence`،
فالإضافة غير متصلة بعد — عودي إلى الخطوة 1.

## 6. التأكد من أن التطبيق يعمل

```bash
curl https://githubmanager.herokuapp.com/api/health
# {"ok":true,"app":"github-manager","time":"..."}
```

افتحي `https://githubmanager.herokuapp.com/` في المتصفح: يجب أن تري
شبكة تطبيقات الهاتف أولاً، ثم شاشة الدخول الزجاجية عند الضغط
على GitHub Manager.

## 7. إذا فشل النشر

| المشكلة | الحل |
| --- | --- |
| `Procfile` / لا توجد عملية ويب | تأكدي من أن `Procfile` محفوظ في جذر المشروع. |
| فشل البناء في `npm run build` | شغّلي `npm run build` على جهازك أولاً؛ رسالة الخطأ تحدد الملف. |
| توقف التطبيق عند التشغيل | شغّلي `heroku logs --tail` — غالباً يكون `BOT_TOKEN` مفقوداً (الخادم يعمل مع ذلك؛ فقط تحقق تلغرام يرجع 401) أو `JAWSDB_URL` غير صحيح. |
| صفحة بيضاء | افحصي وحدة تحكم المتصفح و`heroku logs`. التطبيق يحتاج ناتج البناء في `dist/`؛ لا تنشري مجلد `src/` وحده أبداً. |
| خطأ HTTP 409 عند الرفع | هذا تعارض من جهة GitHub (الملف تغيّر على GitHub منذ قراءته). حدّثي المستودع وانشري مجدداً — راجعي `TEST-REPORT-AR.md`. |

## 8. التحديث لاحقاً

```bash
git add .
git commit -m "Describe the change"
git push heroku main
```

قاعدة البيانات **لا تُمسح** عند إعادة النشر: ملف `db/schema.sql`
يستخدم `CREATE TABLE IF NOT EXISTS` و`INSERT IGNORE`، فتبقى
الصفوف الموجودة كما هي.
