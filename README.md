# kindr-push

Schickt die Erinnerungen der App **Kindr** als Push aufs Handy, auch wenn Kindr geschlossen ist
(Schlafenszeit, Aufwachen, Hunger, Windel, vergessene Medikamente).

Der Versand ist **eigenständig**: eigenes Repository, eigenes Geheimnis, eigener GitHub-Token, eigener Auftrag bei cron-job.org.
Nichts davon wird mit anderen Projekten geteilt. Fällt ein anderes Projekt weg oder wird ein Token dort gelöscht, läuft Kindr weiter.

So funktioniert es:
- Die App berechnet nach jedem Eintrag die nächsten Erinnerungen eines Kindes und speichert sie in Firestore (`children/{id}/push/plan`).
- Jedes Handy, auf dem Push eingeschaltet ist, meldet sich in `pushTokens` an (welches Kind, welche Erinnerungen, Nachtruhe).
- Trägt jemand etwas ein, legt sein Handy dazu eine Mitteilung ab (`children/{id}/push/ev_…`). Sie geht an alle anderen Konten mit Zugriff.
- Hunger, Windel und Beikost werden nicht gesendet, solange der Schlaf-Timer läuft; die App plant sie kurz nach dem Aufwachen neu.
- Im Protokoll steht nur die Art der Mitteilung, nie Name oder Inhalt (die Protokolle sind öffentlich).
- Dieser GitHub-Ablauf läuft alle 5 Minuten, liest beides und schickt fällige Erinnerungen über Firebase Cloud Messaging.
  Erinnerungen der nächsten 6 Minuten wartet er ab und schickt sie auf die Minute genau.

In diesem Repository liegen **keine Kinderdaten** und keine Schlüssel. Der Schlüssel steckt nur im Repository-Secret.
Das Repository ist öffentlich, weil GitHub-Abläufe dann kostenlos und ohne Minutengrenze laufen.

## Einrichtung (einmalig)

### 1. Firebase-Konsole (Projekt kindr-117d2)
1. **Web-Push-Schlüssel** (erledigt, steht in `public/sync.js` bei `FCM_VAPID_KEY`):
   Projekteinstellungen → Cloud Messaging → „Web-Push-Zertifikate“ → Schlüsselpaar generieren.
2. Auf derselben Seite prüfen, dass **Firebase Cloud Messaging API (V1)** „Aktiviert“ ist.
3. **Dienstkonto-Schlüssel:** Projekteinstellungen → Dienstkonten → **Neuen privaten Schlüssel generieren** → JSON-Datei speichern.
   Diese Datei ist geheim: nicht weitergeben, nirgends hineinkopieren, nicht ins Repository legen.

### 2. Geheimnis bei GitHub hinterlegen
Pfad zur JSON-Datei anpassen:
```
gh secret set FIREBASE_SERVICE_ACCOUNT -R Halbmenschtier/kindr-push < "C:\Users\<Name>\Downloads\kindr-117d2-firebase-adminsdk-xxxx.json"
```
Danach die JSON-Datei löschen. (Alternativ im Browser: Repository → Settings → Secrets and variables → Actions → New repository secret,
Name `FIREBASE_SERVICE_ACCOUNT`, Inhalt der Datei einfügen.)

### 3. Eigener GitHub-Token nur für Kindr
Damit cron-job.org den Ablauf anstoßen darf, braucht es einen Token, der **nur** dieses Repository betrifft:
1. GitHub → oben rechts Profilbild → **Settings** → ganz unten **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Token name: `kindr-push cron`. Expiration: so lang wie möglich (z. B. 1 Jahr) und Ablaufdatum im Kalender notieren.
3. Repository access: **Only select repositories** → `Halbmenschtier/kindr-push`.
4. Permissions → Repository permissions → **Actions: Read and write**. Sonst nichts.
5. **Generate token** und den Token (beginnt mit `github_pat_`) direkt in Schritt 4 einfügen. Er wird nur einmal angezeigt.

### 4. Eigener Auftrag bei cron-job.org
cron-job.org → **Create cronjob**:
- Title: `Kindr Push`
- URL: `https://api.github.com/repos/Halbmenschtier/kindr-push/actions/workflows/push.yml/dispatches`
- Execution schedule: **Every 5 minutes**
- Reiter **Advanced**:
  - Request method: **POST**
  - Headers (zwei Einträge):
    - `Authorization` = `Bearer github_pat_…` (der Token aus Schritt 3)
    - `Accept` = `application/vnd.github+json`
  - Request body: `{"ref":"main"}`
- Speichern. Mit **Test run** prüfen: Antwort **204** heißt „angestoßen“.

Läuft das Token ab, kommt bei cron-job.org ein Fehler (401). Dann in Schritt 3 neuen Token erzeugen und im Header ersetzen.
Fällt cron-job.org einmal aus, springt GitHubs eigener Zeitplan zweimal pro Stunde ein (gröber, aber es geht nichts ganz verloren).

### 5. Prüfen
- GitHub → Repository → Actions → „Kindr Push“ → **Run workflow**. Im Protokoll steht „… Gerät(e) angemeldet“.
- In Kindr: Einstellungen → Erinnerungen & Benachrichtigungen → **Push einschalten** (auf jedem Handy einzeln).
  iPhone: nur in der App vom Home-Bildschirm (ab iOS 16.4).

## Lokal testen
Mit dem Firestore-Emulator (sendet nichts, zeigt nur an):
```
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_PROJECT=demo-kindr node send.js --vorlauf 1
```
