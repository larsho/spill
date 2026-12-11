# Spill

- **Trykk først** (`index.html`): reaksjonsspill, én telefon er vert.
- **Shutterbluff** (`shutterbluff/`): fotospill. En storskjerm (`shutterbluff/host.html`) er vert og kjører spillet; telefonene skanner QR-koden eller skriver inn koden. Ingen server: alt går direkte mellom enhetene.

## Trykk først

Et lite flerspillerspill i nettleseren. Én telefon er vert og eier spilltilstanden; de andre skanner vertens QR-kode og kobler seg direkte til den med WebRTC (PeerJS). Reaksjonsspill og bildedeling.

- Spill: https://larsho.github.io/spill/
- Lokalt: `python3 -m http.server 8000`, åpne `http://<maskinens-ip>:8000` på telefonene (samme wifi).
- Egen koblingsserver: `npx peer --port 9000`, åpne siden med `?server=<ip>:9000`.

Uten TURN-server kan koblingen feile mellom forskjellige nett, oftest på mobilnett.
