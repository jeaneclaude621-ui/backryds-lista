# Backryds Lista

Familjens inköpslista. Den är delad i realtid, fungerar offline och sorterar varorna i den ordning du går i butiken. Appen körs gratis på Cloudflare och läggs på hemskärmen på iPhone.

## Fas 1 – det här finns nu

- **Inloggning med Face ID** (passkeys). Inga lösenord.
- **Hushåll och inbjudningar.** Du skapar hushållet och skickar en länk till familjen. Varje länk gäller i 7 dagar och räcker till 10 personer. Samma konto kan vara med i flera hushåll, till exempel stugan.
- **Delad lista i realtid.** Alla telefoner är anslutna till hushållets Durable Object via WebSocket, så ändringar syns direkt.
- **Offline.** Ändringar köas i telefonen och skickas när nätet är tillbaka.
- **Snabbsök.** Det räcker med två bokstäver: ”mj” ger mjölk. Sökningen tål att å, ä och ö saknas, så ”mjol” hittar mjöl. Antal kan skrivas direkt: ”2 mjölk” eller ”500 g köttfärs”. Det ni brukar köpa hamnar överst.
- **Butiksordning som lär sig.** Ordningen du bockar av i blir butikens gångordning. Den kan också ställas in för hand: tryck på avdelningarna i den ordning du går, eller flytta med pilarna.
- **Historik och påfyllnad.** Under ”Dags att fylla på?” visas varor ni köpt minst 3 gånger och som borde ha tagit slut.
- **Avbockning med ångra**, en sektion för det som ligger i korgen och knappen ”Klar med handlingen”.

Hemmabutiken från start är **Willys Uppsala Björkgatan**. Den ställs in i `wrangler.jsonc` under `DEFAULT_STORE`.

## Arkitektur

| Del | Var | Vad |
|---|---|---|
| Appen (PWA) | `public/` | Vanilla JS utan beroenden, service worker för offline |
| API | `src/worker.js` | Passkeys, sessioner, hushåll, inbjudningar |
| Passkeys | `src/webauthn.js` | Egen WebAuthn-verifiering (ES256/RS256), inga bibliotek |
| Realtid | `src/room.js` | En Durable Object per hushåll: lista, historik, butiker, gångordning (SQLite) |
| Konton | D1 (`schema.sql`) | Användare, nycklar, sessioner, hushåll, inbjudningar |

## Driftsätta (en gång)

```bash
npm install
npx wrangler login
npx wrangler d1 create backryds-lista      # kopiera database_id till wrangler.jsonc
npm run db:init                            # skapar tabellerna i D1
npm run deploy
```

Öppna sedan adressen som `wrangler deploy` skriver ut (`https://backryds-lista.<ditt-konto>.workers.dev`) i Safari på iPhone:

1. **Skapa konto** med ditt namn. Bara den allra första användaren kan registrera sig utan inbjudan, så gör det direkt efter första deployen.
2. Skapa hushållet.
3. Gå till **Meny → Bjud in familjen** och skicka länken.
4. Välj **Dela → Lägg till på hemskärmen**.

> **Viktigt om domänen:** En passkey hör till domänen den skapades på. Om ni senare vill byta till en egen domän behöver alla registrera sig igen där. Bestäm därför domän innan familjen registrerar sig.

## Utveckla lokalt

```bash
npm run db:init:local
npm run dev        # http://localhost:8787 (passkeys fungerar på localhost)
npm test           # tester för passkeys, sök, sortering och rummet
```

## Nästa faser

- **Fas 2:** fler butiker, favoriter, bättre påfyllnadsförslag och veckovy.
- **Fas 3:** fota kyl, skafferi eller en förpackning och få förslag via Workers AI.
- **Fas 4:** en AI-agent som jämför priser och erbjudanden hos Willys, Hemköp, Coop och ICA och fyller varukorgen efter ditt godkännande.
