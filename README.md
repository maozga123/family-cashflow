# Family Cashflow (הכספים של הבית)

אפליקציית Web חינמית ופרטית לניהול תזרים, תחזית יתרה, תקציב חודשי ומעקב אשראי בסגנון **RiseUp** — בנויה על בסיס [nmazuz/familycfo](https://github.com/nmazuz/familycfo) ומותאמת לגישה 24/7 מהמחשב ומהסלולר (PWA), מאובטחת ב-Google Login **ל-2 מיילים בלבד**, עם סנכרון מקומי מהמחשב הביתי.

---

## סטטוס נוכחי — מה כבר בנוי ומוכן ✅

- **תצוגה מאוחדת לבית** (ללא הפרדה בין בני זוג) בממשק עברי מלא (RTL).
- **דופק תזרים בסגנון רייזאפ במסך הראשי (`/`):**
  - כמה פנוי להוצאות שוטפות עד סוף המחזור + **קצב יומי מותר (₪ ליום)** + כמה ימים נשארו.
  - פירוט הכנסות מול קבועות/תשלומים + התראת ירידה למינוס / מתחת לכרית הביטחון.
- **עמוד תנועות מסודר לפי קטגוריות (`/transactions`):**
  - כרטיסייה לכל קטגוריה (למשל `סופרמרקט`, `דלק וחשמל`, `חשמל`, `ארנונה`, `מסעדות`) עם אחוז מסך ההוצאות ומספר חיובים.
  - לחיצה על קטגוריה פותחת את כל החיובים שבתוכה, כולל **שם הכרטיס ו-4 הספרות האחרונות (`•••• 6703`)** ושינוי קטגוריה בלחיצה.
  - כולל מתג למעבר בין תצוגת **לפי קטגוריות** לתצוגת **רשימה רגילה**.
- **מובייל + PWA:**
  - סרגל ניווט תחתון לסלולר (`סקירה · תזרים · תנועות · תקציב · עוד`).
  - קובצי PWA מוכנים (`web/public/manifest.webmanifest`, `web/public/sw.js`, אייקונים) להוספה למסך הבית באייפון ובאנדרואיד.
- **מצב ענן מאובטח (`CLOUD_MODE=1`) + Google OAuth ל-2 מיילים בלבד:**
  - ממומש ב-`src/server/cloudAuth.ts` עם רשימה לבנה קשיחה (`ALLOWED_EMAILS`), עוגיית סשן חתומה (`HttpOnly`, `Secure`, `SameSite=Lax`) ל-30 יום, וחסימת 403 לכל מייל אחר.
  - חוסם אוטומטית נקודות קצה מקומיות (`POST /api/scrape`, `/api/mobile`, `/api/browser`, `/api/agent`) בזמן ריצה בענן.
- **סנכרון מאובטח מהמחשב הביתי לענן (`npm run sync`):**
  - ממומש ב-`src/sync.ts` ו-`src/server/routes/sync.ts` (`POST /api/sync/push` מאומת ב-`Bearer SYNC_TOKEN`).
  - פרטי ההתחברות לבנקים (`accounts.json`) ו-Chrome נשארים **רק על המחשב הביתי** — לעולם לא עולים לענן.
  - סנכרון חוזר לעולם לא דורס קטגוריות, תקציבים או הערות שערכתם מהטלפון.
- **תשתית פריסה לענן + בדיקות:**
  - `Dockerfile` קל (מדלג על Chromium ו-Electron בענן), `fly.toml`, `.env.cloud.example`, `.env.sync.example`, וסקריפט תזמון יומי ל-Windows (`scripts/install-sync-task.ps1`).
  - **83/83 בדיקות אוטומטיות עוברות** (כולל `tests/cloud-auth.test.ts`).

---

## איך ממשיכים בבית (צ׳קליסט המשך) 🚀

### שלב 0 — משיכת הפרויקט במחשב הביתי
```powershell
git clone https://github.com/maozga123/family-cashflow.git
cd family-cashflow
npm install
```

*(כדי לבדוק דמו מקומי בכל רגע:)*
```powershell
npm run demo
npm --prefix web run build
$env:BANK_DB='demo.db'; $env:HOUSEHOLD_WEB_DIST='web/dist'; npx tsx src/server/index.ts
```
ואז לפתוח: `http://127.0.0.1:4310`

---

### שלב 1 — יצירת Google OAuth ל-2 המיילים (חינמי, ~3 דקות)
1. היכנס ל-[Google Cloud Console](https://console.cloud.google.com/) וצור פרויקט חדש (למשל `FamilyCashflow`).
2. בתפריט: **APIs & Services → OAuth consent screen** (או Google Auth Platform):
   - בחר **External** (מצב Testing מספיק לגמרי ל-2 משתמשים) והוסף ב-**Test users** את **שני המיילים שלכם** (שלך ושל אשתך).
3. בתפריט: **Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized redirect URIs:
     `https://<your-app-domain>/auth/google/callback`
4. שמור את ה-**Client ID** וה-**Client Secret**.

---

### שלב 2 — יצירת שני מפתחות סודיים
הרץ פעמיים ב-PowerShell (אחד ל-`SESSION_SECRET` ואחד ל-`SYNC_TOKEN`):
```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

### שלב 3 — העלאה לענן 24/7 (דוגמה עם Fly.io + דיסק קבוע ל-SQLite)
1. התקן `flyctl` והתחבר (`fly auth login`).
2. שנה את `app = "family-cashflow-app"` ב-`fly.toml` לשם ייחודי משלך.
3. צור אפליקציה ודיסק קבוע (`1GB` ל-`bank.db`):
   ```powershell
   fly apps create <app-name>
   fly volumes create familycfo_data --region fra --size 1 --app <app-name>
   ```
4. הגדר את המשתנים הסודיים בענן (ראה גם `.env.cloud.example`):
   ```powershell
   fly secrets set `
     PUBLIC_URL="https://<app-name>.fly.dev" `
     ALLOWED_EMAILS="you@gmail.com,wife@gmail.com" `
     GOOGLE_CLIENT_ID="..." `
     GOOGLE_CLIENT_SECRET="..." `
     SESSION_SECRET="..." `
     SYNC_TOKEN="..." `
     --app <app-name>
   ```
5. פרוס לאוויר:
   ```powershell
   fly deploy
   ```
6. פתח `https://<app-name>.fly.dev` בסלולר, התחבר עם Google, ולחץ **הוסף למסך הבית** (Add to Home Screen).

*(אפשר לפרוס את אותו `Dockerfile` גם ל-Railway, Render עם Persistent Disk, או Oracle Cloud Free Tier — פירוט נוסף ב-`docs/cloud-deploy.md`.)*

---

### שלב 4 — חיבור הבנקים וכרטיסי האשראי מהמחשב הביתי
> **אבטחה:** הקבצים `accounts.json`, `.env.sync`, ו-`*.db` מוחרגים ב-`.gitignore` ולעולם לא נכנסים ל-Git.

1. העתק את תבנית החשבונות ומלא את פרטי ההתחברות שלך לבנקים/כרטיסים:
   ```powershell
   Copy-Item accounts.example.json accounts.json
   ```
   מזהי חברות נתמכים (`israeli-bank-scrapers`):
   - בנקים: `hapoalim`, `leumi`, `discount`, `mizrahi`, `beinleumi`, `mercantile`, `otsarHahayal`, `yahav`, `massad`, `union`, `oneZero`
   - כרטיסי אשראי: `isracard`, `amex`, `max`, `visaCal`
2. העתק את תבנית הסנכרון ומלא את `CLOUD_URL` ו-`SYNC_TOKEN` (הזהה לזה שהוגדר בענן):
   ```powershell
   Copy-Item .env.sync.example .env.sync
   ```
3. הרץ סנכרון ראשון מהמחשב הביתי (למשיכת היסטוריה רחבה יותר, למשל מתחילת השנה: `$env:SCRAPE_FROM='2026-01-01'; npm run sync`):
   ```powershell
   npm run sync
   ```
4. *(אופציונלי)* תזמון סנכרון אוטומטי כל בוקר ב-07:30 ב-Windows Task Scheduler:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/install-sync-task.ps1 -Time "07:30"
   ```

---

## מבנה הפרויקט והקבצים העיקריים

```text
src/
  server/
    cloudAuth.ts          # Google OAuth 2.0 + רשימה לבנה של 2 מיילים + Signed Cookie
    routes/sync.ts        # POST /api/sync/push & GET /api/sync/health (Bearer SYNC_TOKEN)
    app.ts / index.ts     # שרת Fastify (מקומי על 127.0.0.1 או ענן על 0.0.0.0 ב-CLOUD_MODE=1)
  sync.ts                 # סקריפט סנכרון מהמחשב הביתי לענן (`npm run sync`)
  scraper.ts              # מנוע משיכה מ-israeli-bank-scrapers (כולל תמיכה ב-OTP)
  pipeline.ts             # סיווג, זיהוי קבועות, התאמת חיובי כרטיס, העברות והתראות
  db/                     # SQLite (better-sqlite3), מיגרציות ועץ קטגוריות עברי
  analytics/              # תזרים, תחזית יומית, תקציב, תשלומים והון נקי
web/
  public/                 # manifest.webmanifest, sw.js, icon.png, icon.svg, apple-touch-icon.png
  src/
    App.tsx               # מעטפת RTL, סרגל ניווט תחתון למובייל, חיבור Google/התנתקות
    pages/Dashboard.tsx   # דופק תזרים (רייזאפ), תחזית יתרה, חיובי כרטיסים, תקציב וקטגוריות
    pages/Transactions.tsx# תנועות מסודרות לפי קטגוריות + 4 ספרות אחרונות לכל כרטיס
    pages/Cashflow.tsx    # לוח תזרים יומי, תחזית ופירוט תשלומים עתידיים
    pages/Budgets.tsx     # תקציב חודשי לפי קטגוריה
    pages/Fixed.tsx       # הוצאות קבועות החודש (אינטרנט, חשמל, ארנונה, מנויים וכו')
    components/ScrapeButton.tsx # כפתור סריקה מקומי / סטטוס סנכרון בענן
scripts/
  install-sync-task.ps1   # התקנת משימת סנכרון יומית ב-Windows
docs/
  cloud-deploy.md         # מדריך פריסה מלא בעברית
Dockerfile / fly.toml     # פריסה לענן 24/7
tests/
  cloud-auth.test.ts      # בדיקות אימות Google, חסימת מיילים וסנכרון
```

---

## פקודות שימושיות

| פקודה | מה היא עושה |
|---|---|
| `npm run demo` | יוצר בסיס נתוני דמו (`demo.db`) עם תנועות לדוגמה |
| `npm run dev` | מריץ שרת API + Vite dev מקומית |
| `npm --prefix web run build` | בונה את גרסת הפרודקשן של האתר (`web/dist`) |
| `npm run sync` | סורק בנקים/אשראי מהמחשב הביתי ושולח לשרת הענן |
| `npm run scrape` | סורק בנקים/אשראי לבסיס הנתונים המקומי (`bank.db`) |
| `npm run pipeline` | מריץ מחדש סיווג, זיהוי קבועות והתראות בלי סריקה |
| `npm test` | מריץ את כל הבדיקות האוטומטיות (`vitest`) |
| `npm run typecheck` | בדיקת טיפוסי TypeScript לשרת |
| `npm --prefix web run typecheck` | בדיקת טיפוסי TypeScript לפרונטאנד |

---

## משיכת עדכונים עתידיים מהריפו המקורי (אופציונלי)
הריפו המקורי מוגדר כ-`upstream` (אם משכת במחשב חדש, הוסף: `git remote add upstream https://github.com/nmazuz/familycfo.git`):
```powershell
git fetch upstream
git merge upstream/main
```

---

## קרדיט ורישיון
מבוסס על [nmazuz/familycfo](https://github.com/nmazuz/familycfo) (MIT License) ו-[israeli-bank-scrapers](https://github.com/eshaham/israeli-bank-scrapers).
