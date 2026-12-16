# kindr-push

Schickt die Erinnerungen der App **Kindr** als Push aufs Handy, auch wenn Kindr geschlossen ist
(Schlafenszeit, Aufwachen, Hunger, Windel, vergessene Medikamente).

So funktioniert es:
- Die App berechnet nach jedem Eintrag die nächsten Erinnerungen eines Kindes und speichert sie in Firestore (`children/{id}/push/plan`).
- Jedes Handy, auf dem Push eingeschaltet ist, meldet sich in `pushTokens` an (welches Kind, welche Erinnerungen, Nachtruhe).
- Dieser GitHub-Ablauf läuft alle 5 Minuten, liest beides und schickt fällige Erinnerungen über Firebase Cloud Messaging.
  Erinnerungen der nächsten 6 Minuten wartet er ab und schickt sie auf die Minute genau.

In diesem Repository liegen **keine Kinderdaten** und keine Schlüssel. Der Schlüssel steckt nur im Repository-Secret.
Das Repository ist öffentlich, weil GitHub-Abläufe dann kostenlos und ohne Minutengrenze laufen.

## Einrichtung (einmalig)

### 1. Firebase-Konsole (Projekt kindr-117d2)
1. **Web-Push-Schlüssel:** Projekteinstellungen → Cloud Messaging → ganz unten „Web-Push-Zertifikate“ → **Schlüsselpaar generieren**.
   Den angezeigten Schlüssel (beginnt meist mit „B…“) in `public/sync.js` bei `FCM_VAPID_KEY` eintragen. Er ist öffentlich und darf im Code stehen.
2. Auf derselben Seite prüfen, dass **Firebase Cloud Messaging API (V1)** „Aktiviert“ ist.
3. **Dienstkonto-Schlüssel:** Projekteinstellungen → Dienstkonten → **Neuen privaten Schlüssel generieren** → JSON-Datei speichern.
   Diese Datei ist geheim: nicht weitergeben, nicht ins Repository legen.

### 2. GitHub
1. Secret setzen (Pfad zur JSON-Datei anpassen):
   ```
   gh secret set FIREBASE_SERVICE_ACCOUNT -R <Konto>/kindr-push < "C:\Users\<Name>\Downloads\kindr-117d2-firebase-adminsdk-xxxx.json"
   ```
   Danach die JSON-Datei löschen.
2. Zugangs-Token für cron-job.org: GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens**.
   Entweder den vorhandenen Token von Good Wood bearbeiten und unter „Repository access“ zusätzlich `kindr-push` auswählen,
   oder einen neuen anlegen: nur Repository `kindr-push`, Berechtigung **Actions: Read and write**.

### 3. cron-job.org
Neuer Cronjob:
- URL: `https://api.github.com/repos/<Konto>/kindr-push/actions/workflows/push.yml/dispatches`
- Zeitplan: alle 5 Minuten
- Erweitert → Anfragemethode **POST**
- Header: `Authorization: Bearer <Token>` und `Accept: application/vnd.github+json`
- Body: `{"ref":"main"}`

### 4. Prüfen
- GitHub → Actions → „Kindr Push“ → **Run workflow**. Im Protokoll steht „… Gerät(e) angemeldet“.
- In Kindr: Einstellungen → Erinnerungen & Benachrichtigungen → **Push einschalten**.
  iPhone: nur in der App vom Home-Bildschirm (ab iOS 16.4).

## Lokal testen
Mit dem Firestore-Emulator (sendet nichts, zeigt nur an):
```
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_PROJECT=demo-kindr node send.js --vorlauf 1
```
