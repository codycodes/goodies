# Goodies

**Open it:** https://cody.codes/goodies/ (in Safari, Share › Add to Home Screen)

A Safari home-screen web app for punch cards, gift card balances, points and
membership cards. It scans barcodes and QR codes with the camera, saves photos
of each card, shows the barcode full screen at the register, and reminds you
about a card when you arrive at the shop.

## Features

- **Scanner**: live camera barcode reading (QR, Code 128, EAN/UPC, PDF417,
  Aztec, DataMatrix and more, via vendored [zxing-wasm](https://github.com/Sec-ant/zxing-wasm)
  so it works offline). The shutter crops a front and back photo to the card
  outline. You can also upload a photo or type the number.
- **Card types**: punch card (tap to punch, redeem when full, extras carry
  over), gift card balance (spend or add), points with an optional goal, and
  membership.
- **Apple Wallet passes**: import a `.pkpass` (or a `.pkpasses` bundle) and
  Goodies fills in the name, barcode, color, balance or points, expiry and up
  to 10 shop locations. Importing a newer copy of the same pass updates the
  card. Everything is read on the device; the pass's update token is not kept.
- **Register mode**: a full-screen barcode that keeps the screen awake.
- **Places**: add the current location, search an address (OpenStreetMap
  Nominatim), or paste coordinates or an Apple/Google Maps link.
- **Reminders**:
  - *While the app is open*: with "Check location" on, Goodies shows the
    cards for the place you're at and sends a local notification (at most
    once every 4 hours per place).
  - *In the background*: Home Assistant does it (below). Safari can't watch
    your location in the background, and web push needs a server, so HA does
    both jobs.
- **Apple Reminders (no server)**: the [Goodies Sync](shortcuts/Goodies%20Sync.shortcut)
  shortcut keeps one reminder per place in a **Goodies** Reminders list, with
  a "When I Arrive" alert, your punches or balance in the notes, and a link
  back to the card. Create the "Goodies" list in Reminders first (iPhone
  Shortcuts can't create lists). Goodies shows an **Update** banner when
  reminders are out of date; it opens the shortcut through a
  `shortcuts://run-shortcut` URL with only the places that changed.
- **Backup**: export or import JSON, photos included. Data lives in
  IndexedDB on the device. iOS keeps Home Screen apps and Safari tabs in
  separate storage.

## Background reminders with Home Assistant

1. Copy `ha/goodies.yaml` to `/config/packages/goodies.yaml` (or run
   `./deploy.sh --with-package` to also serve the app from HA at
   `/local/goodies/`).
2. In HA go to Developer tools › YAML and reload **Template entities** and
   **Automations**.
3. In Goodies › Settings, enter your Home Assistant URL, paste a long-lived access token from an admin user (HA Profile ›
   Security), then tap **Connect**. Choose who to remind and which phone to
   notify.

On each sync the app:

- creates, updates or deletes one HA **zone** per place name (icon
  `mdi:ticket-percent`; zones with other icons are never touched, and names
  that clash with them are skipped);
- fires a `goodies_sync` event with card summaries, places and notify
  targets. `sensor.goodies` stores them and restores them after a restart;
- pulls cards that other devices pushed, so the household can share cards.
  Photos stay on the device that took them.

The automation `Goodies: remind on arrival` fires when a selected person's
state changes to one of those zones. It pushes a notification such as
"☕ Blue Bottle: 6/8 punches · 2 to Free latte" through the companion app.

Notes:

- iPhones monitor at most **20 regions**. HA zones count toward that limit,
  and the app warns when you go over it.
- Arriving at a Goodies zone changes `person.*` state to that zone's name,
  just like any other zone.
- Edit the automation's trigger to list your own `person.*` entities.
- `sensor.goodies` attributes can exceed the recorder's 16 KB attribute limit
  once you have many cards. HA then only logs a warning; the sensor still
  works.

## Develop

```sh
python3 -m http.server 8765   # http://localhost:8765 (camera works on localhost)
```
