# Backryds Lista

Familjens inköpslista. Den är delad i realtid, fungerar offline och sorterar varorna i den ordning du går i butiken. Appen körs gratis på Cloudflare och läggs på hemskärmen på iPhone.

## Det här finns nu

- **Inloggning med Face ID** (passkeys). Inga lösenord.
- **Hushåll och inbjudningar.** Du skapar hushållet och skickar en länk till familjen. Varje länk gäller i 7 dagar och räcker till 10 personer. Samma konto kan vara med i flera hushåll, till exempel stugan.
- **Delad lista i realtid.** Alla telefoner är anslutna till hushållets Durable Object via WebSocket, så ändringar syns direkt.
- **Offline.** Ändringar köas i telefonen och skickas när nätet är tillbaka.
- **Snabbsök.** Det räcker med två bokstäver: ”mj” ger mjölk. Sökningen tål att å, ä och ö saknas, så ”mjol” hittar mjöl. Antal kan skrivas direkt: ”2 mjölk” eller ”500 g köttfärs”. Det ni brukar köpa hamnar överst.
- **Butiksordning som lär sig.** Ordningen du bockar av i blir butikens gångordning. Den kan också ställas in för hand: tryck på avdelningarna i den ordning du går, eller flytta med pilarna.
- **Historik och påfyllnad.** Under ”Dags att fylla på?” visas varor ni köpt minst 3 gånger och som borde ha tagit slut.
- **Avbockning med ångra**, en sektion för det som ligger i korgen och knappen ”Klar med handlingen”.
- **Okända varor:** appen frågar vilken avdelning varan hör till och visar ett förslag från AI. Svaret sparas för hela hushållet. Gruppen ”Övrigt” har en knapp, ”Välj avdelning”, för att sortera in flera varor på en gång.
- **Favoriter:** markera varor med en stjärna, så visas de överst när du börjar skriva.
- **Foto av kyl, frys, skafferi eller en tom förpackning:** Workers AI (Llama 4 Scout) föreslår vad som saknas, och du bockar själv i vad som ska läggas till. Bilden sparas inte.
- **Prisjämförelse** mellan Willys och Hemköp med erbjudanden, totalsumma och billigaste butik, plus söklänkar till Coop och ICA.
- **AI-agent (Claude):** en MCP-server på `/mcp/<nyckel>` med verktygen `get_shopping_list`, `add_items`, `check_off_items`, `compare_prices` och `get_usual_items`. Nyckeln skapas och återkallas i menyn. Med Claude i Chrome kan agenten fylla varukorgen på Willys. Betalningen gör du alltid själv.

Hemmabutiken från start är **Willys Uppsala Björkgatan**. Den ställs in i `wrangler.jsonc` under `DEFAULT_STORE`.

## Arkitektur

| Del | Var | Vad |
|---|---|---|
| Appen (PWA) | `public/` | Vanilla JS utan beroenden, service worker för offline |
| API | `src/worker.js` | Passkeys, sessioner, hushåll, inbjudningar |
| Passkeys | `src/webauthn.js` | Egen WebAuthn-verifiering (ES256/RS256), inga bibliotek |
| Realtid | `src/room.js` | En Durable Object per hushåll: lista, historik, butiker, gångordning (SQLite) |
| Konton | D1 (`schema.sql`) | Användare, nycklar, sessioner, hushåll, inbjudningar, agentnycklar |
| AI | `src/ai.js` | Förslag på avdelning (Llama 3.1 8B) och bildtolkning (Llama 4 Scout) via Workers AI |
| Priser | `src/prices.js` | Willys/Hemköp-sökning (samma JSON som deras sökfält), val av billigaste rimliga vara |
| Agent | `src/agent.js` | MCP-server (Streamable HTTP, JSON) + REST på `/api/agent/<nyckel>/…` |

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

## Driftsättning

Repot är kopplat till Cloudflare Workers Builds. Varje push till `main` byggs och driftsätts automatiskt. Nya tabeller läggs till med `npm run db:init`, eftersom schemat bara använder `CREATE … IF NOT EXISTS`.

## Kända begränsningar

- Prisjämförelsen bygger på Willys och Hemköps öppna sökning. Ändrar de den slutar jämförelsen att fungera, men appen i övrigt påverkas inte.
- Coop och ICA har ingen öppen prisdata, så där finns bara söklänkar.
- Workers AI har en daglig gratiskvot. Den räcker till några tiotal foton per dag.
