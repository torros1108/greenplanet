# Greenplanet Admin 2.0 – arbejdsliste

## Leverance 1 – lokal implementering (4. december 2026)

- Dashboard med datoperiode, registrerede betalte ordrebeløb, opgaver og lageradvarsler.
- Ordre- og produktfiltre viser det valgte resultat. Betalingslinks er knyttet til den relevante ordre.
- Ordrestatus følger et afgrænset flow; betaling registreres via Stripe, direkte sletning erstattes af annullering af ubetalte ordrer. Betalte ordrer bevares.
- Lager-, pris- og variantredigering har eksplicit Gem / Fortryd, validering og versionskontrol mod samtidige lagerændringer. Variantdata bevares ved ændringer.
- Kundens ordrebeløb beregnes kun ud fra registrerede betalte, pakkede og sendte ordrer. Dashboardet afstemmes endnu ikke mod Stripe.
- Stripe-administrationsruten afviser ikke-betalbare ordrer, kontrollerer beløb og genbruger en idempotensnøgle for gentagne oprettelser fra admin. Dette er ikke fuld livscyklusstyring af alle Stripe-sessioner.
- Opdateret SQL-funktion i `supabase/security-hardening.sql` behandler pakkede og afsendte ordrer som allerede betalte. Ændringen er separat fra appens schema-kompatible dashboard, lager- og ordre-UI. Den skal verificeres i en testdatabase og installeres i Supabase, før forbedret database-idempotens kan betragtes som frigivet. Ingen live-migration er udført.

## Før fuld frigivelse af betaling og database

- Afklar produktionsbranch: main eller Cloudflare migrationsbranch.
- Test betalings- og lagerforløb i isoleret Stripe-testmiljø og test-Supabase, herunder annullering, dobbeltbetaling, faktisk lagertræk og ordre-e-mails.
- Kør `node --experimental-strip-types --test tests/*.test.ts`, TypeScript og produktionsbuild. Test på mobil og desktop.
- Verificér opdaterings-triggeren for `products.updated_at` i målbasen.
- Aftal regler for annullering af igangværende betalinger, refunderinger og databevaring. Admin sletter ikke ordrer direkte, men eksisterende kundesletteflow er særskilt og skal gennemgås.

## Næste leverancer

1. Separat betalingsstatus, forsendelsesstatus, refundering og lagermodtagelse; Stripe-sessioner, betalingsafstemning, ændringslog og sikkert arkiv. Historiske ordrer skal afstemmes før migration.
2. Produkt- og gaveæskeredigering (billeder, tekster, kategorier, varianter), genbestilling, indkøbs- og lagerhistorik.
3. Pakkelister, fragt/tracking, ordrenoter, CSV-eksport, dækningsbidrag med validerede kostpriser og moms.
4. Kundenoter og marketing (samtykke, nyhedsbrev, rabatter), SEO, individuelle adminroller og ledelsesoverblik over systemintegrationer.
5. Server-side pagination og korrekt afgrænsning af statistik (besøgsdata er i dag begrænset til seneste 200 sessioner).
