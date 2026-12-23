# פריסה לענן 24/7 + התחברות Google ל-2 מיילים + סנכרון מהמחשב הביתי

## איך הארכיטקטורה עובדת
1. **אתר הענן (24/7):** רץ עם `CLOUD_MODE=1` מאחורי התחברות Google OAuth 2.0. רק המיילים שרשומים ב-`ALLOWED_EMAILS` יכולים להיכנס (כל מייל אחר נחסם עם 403).
2. **הסלולר (iPhone / Android):** פותחים את כתובת האתר ולוחצים **הוסף למסך הבית** (PWA) — נפתח במסך מלא כמו אפליקציה עם סרגל תחתון נוח.
3. **המחשב הביתי (Windows):** שומר מקומית את `accounts.json` (פרטי הבנק **לעולם לא עולים לענן**). הפקודה `npm run sync` סורקת את הבנקים וכרטיסי האשראי מה-IP הביתי ושולחת רק את התנועות ב-HTTPS לשרת הענן.

---

## שלב 1 — יצירת Google OAuth (חינמי, 3 דקות)
1. היכנס ל-[Google Cloud Console](https://console.cloud.google.com/) וצור פרויקט חדש (למשל `FamilyCashflow`).
2. בתפריט: **APIs & Services → OAuth consent screen** (או Google Auth Platform):
   - בחר **External** (או Testing) והוסף ב-**Test users** את **שני המיילים שלכם** (שלך ושל אשתך).
3. בתפריט: **Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized redirect URIs:
     `https://<הכתובת-שלך>/auth/google/callback`
4. שמור את ה-**Client ID** וה-**Client Secret**.

---

## שלב 2 — יצירת מפתחות סודיים
הרץ ב-PowerShell פעמיים כדי לייצר `SESSION_SECRET` ו-`SYNC_TOKEN`:
```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## שלב 3 — העלאה לענן (דוגמה עם Fly.io — כולל דיסק קבוע ל-SQLite)
1. התקן `flyctl` והתחבר (`fly auth login`).
2. ערוך את שם האפליקציה ב-`fly.toml` לשם ייחודי.
3. צור אפליקציה ודיסק קבוע (`1GB`):
   ```powershell
   fly apps create <app-name>
   fly volumes create familycfo_data --region fra --size 1 --app <app-name>
   ```
4. הגדר את הסודות (החלף בערכים שלך):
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
5. פרוס:
   ```powershell
   fly deploy
   ```

*(אפשר לפרוס את אותו `Dockerfile` גם ל-Railway, Render עם Persistent Disk, או שרת Oracle Free Tier.)*

---

## שלב 4 — הגדרת סנכרון מהמחשב הביתי
1. העתק את `accounts.example.json` אל `accounts.json` ומלא את פרטי הבנקים/כרטיסים שלך.
2. העתק את `.env.sync.example` אל `.env.sync` ומלא `CLOUD_URL` ו-`SYNC_TOKEN`.
3. הרץ בדיקת סנכרון ראשונה:
   ```powershell
   npm run sync
   ```
4. *(אופציונלי)* לסנכרון אוטומטי כל בוקר ב-07:30 ב-Windows:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/install-sync-task.ps1 -Time "07:30"
   ```
