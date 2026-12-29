# Flasher

One web page that puts firmware on every ESP32 device in this family, from Chrome or Edge on a
computer, over Web Serial with Espressif's esptool-js (pinned to 0.7.0 on jsDelivr):

- **Shift light**, for every car: the R53 (C3 board, or the S3 SuperMini board that drives a dash
  screen), 86 / BRZ / FR-S, BMW E8x, BMW E9x, Haltech, MINI F55 / F56 / F57
- **R53 dash screens**: the Waveshare 2.1 and 2.8C round LCDs (wired and Bluetooth builds), the
  1.75 round AMOLED, the 2.41 AMOLED (V2 and V1), the square 2.16 AMOLED
  (wired or Bluetooth on ESP32-S3, wired on ESP32-C6), and the Guition 4.0 square LCD (Bluetooth;
  its CH340 USB can't carry the wired link yet)
- **R53 K-line + CAN board** (XIAO ESP32-S3), plain and dash screen builds
- **Pressure CAN node** (ESP32-S3-WROOM-1-N4), plain and LCD builds shared by Rev H and Rev I
- **F56 methanol controller** and its round display
- **Student IMSA Adaptor** (ESP32-WROVER-IE), over USB or with a file to download for a phone
- **Instructor Hub** ([two gateways](https://mrblahhhh.github.io/flasher/#instructor-hub/gateway) and [one screen](https://mrblahhhh.github.io/flasher/#instructor-hub/screen)), bench use only

Live at **https://mrblahhhh.github.io/flasher/**. It replaced the R53 flasher at
https://mrblahhhh.github.io/esp32-shift-light-R53-mini/ (and its per-car pages such as `86/`) on
2026-12-10; those addresses forward here, and their `releases.json` and `firmware/` stay where
they were for anything still pointing at them.

## The repo

```
docs/                 GitHub Pages output on main, including firmware and Android downloads
site/                 the page: index.html, flasher.js, style.css, devices.json and SVG artwork
publish/              the publishers (Linux, Python 3)
  flashsite.py          what they share: image checks, partition tables, signing, prune, verify
  publish_r53.py        R53 K-line + CAN board and dash screens
  publish_shiftlight.py a shift light, one car at a time
  publish_pressure.py   the pressure CAN node
  publish_methanol.py   the F56 methanol controller and its round screen
  publish_student_imsa.py  the Student IMSA Adaptor
  publish_instructor_hub.py  both Instructor Hub USB targets from the same release
  prune.py              keep each device's newest build
  check_site.py         check every file the manifest names, and the Bluetooth signatures
  migrate_legacy.py     one-off: what the old site had, copied in unchanged (2026-12-10)
```

**Hosting.** GitHub Pages serves `/docs` from `main` at the original flasher URL.
Pull `main` before publishing. The publishers copy the page from `site/` and update the
manifest, changelog and firmware in `docs/`. Keep versioned Android downloads under
`docs/downloads/` so firmware pruning leaves them available. Use `--site` for a scratch copy.
The public firmware files share the flasher’s origin so the browser can fetch them directly.

## What the page does

**Pick or detect.** Choose **Connect via USB** or browse the illustrated device library.
The larger pickers let you search by model, module or chip. Selecting hardware shows the
firmware version, release notes, available variants and installation options. Help and setup
guides stay available below the library. The theme switch saves your preference in this browser.

Connect reads the chip name, its flash size and its PSRAM, and keeps the devices whose
`chip`, `flashMB` and `psramMB` in `devices.json` match exactly. Nothing assumes a chip family:
an ESP32-C6 device is just one whose `chip` says so. Then it reads the partition table md5 at
`0x8000` and the md5 of the app region of each of those devices' published build (the site keeps
one build per device, see Publishing), so a board running the published build is recognised by its
firmware. A board running an older build isn't. If nothing is recognised:

- exactly one device fits: it's that one;
- several fit (every car's C3 board, every 16 MB screen, or the variants of one board such as the
  pressure node's plain and LCD builds): the picker opens with just those, every variant listed,
  because nothing on the board says which variant it runs;
- none fit: "Not a board this page knows", or for a chip with only `comingSoon` devices, that its
  firmware isn't published yet. Nothing is flashed.

A device picked before Connect (from the picker or a link) is kept if the chip fits it exactly;
if not, the page says so and goes by the board. **Advanced picker** opens every device for a
hand pick, which is trusted except that the chip family must match and the image must fit the
flash (an unknown flash size refuses).

**Variants.** Devices sharing a `variantGroup` are the same hardware with more than one build
(bridge plain or with screen, a screen wired or Bluetooth, the 2.41 V2 or V1, the pressure node
plain or LCD). Choose between them under Hardware variant in the Firmware panel.

Set `pickVariants: true` on a family in `site/devices.json` to show its individual builds in the
family picker as well. The pressure node uses this so both USB roles are clear before selection.
Both builds appear in the R53 library. Link directly to `#pressure-node/plain` or `#pressure-node/lcd`.
The K-line + CAN board does too, since 2026-12-20: its picker asks "Is a dash screen plugged into
its USB-C?" (the family's `pickPrompt`, with `pickNote` under it) and each build's blurb starts
with the answer. Before, the family card went straight to the plain build, and a customer's fresh
install put it over the screen build, so the screen said No bridge.

A board picked by hand that runs its group's other build gets a warning, not a note, with a
button to keep the build it runs.

**Review & flash** offers two options.

- **Update** writes the manifest's `update` list: the app, then otadata at `0xe000` (boot_app0,
  so the bootloader runs app0) on boards that have otadata, and a screen's boot clip. Never NVS,
  which holds the saved settings; the publishers refuse a build whose Update would touch an NVS
  partition. It's offered only when the partition table on the board is this build's (checked at
  Connect, and again right before writing), and refused when the board runs a published build of
  a device in another `updateGroup`. Every car's shift light, and every dash screen, has the same
  layout, so the table check alone can't tell them apart; this is what keeps an 86 board from
  being Updated with the R53's firmware. Fresh install may switch cars. Within one `updateGroup`
  (a device's variants) Update can switch builds and keeps the settings.
- **Fresh install** erases the chip and writes the `fresh` list: bootloader, partition table,
  otadata if any, app, boot clip if any.

Every file is checked against the manifest's size and sha256 after download and before anything
is written, and against its md5 on the flash after writing.

**Reset and the port.** Reading the chip puts it in the ROM bootloader. The page resets it back
into its firmware and closes the port after the chip is read, after a flash (good or failed),
when the flash dialog closes, and on leaving the page (never mid-write). The reset is a
`CustomReset` with `D0|R1|W200|R0|W200`: EN pulsed with the boot strap high. esptool-js 0.7.0's
`after("hard_reset")` only drops RTS, which is already low, so it resets nothing.

**Unplugging and swapping boards.** Every C3, C6 and S3 on its own USB is `303a:1001`, so the
flash finds the port picked at Connect again by USB IDs and doesn't ask twice. It checks the MAC
it reads against the one read at Connect and refuses a different board ("press Connect again").
The page also listens for `navigator.serial` disconnects: unplugging the board it read clears the
chip and a device that was detected rather than chosen (a disconnect within 5 s of the page's own
reset is the board re-enumerating, and is ignored). A board unplugged mid-flash with a detected
device has to be read again with Connect before the next try.

**A phone download.** A device with a `wifi` block (the Student IMSA Adaptor) takes new firmware
over a Wi-Fi page of its own. The page then shows the steps and a download button for the app in
the manifest's `update` list, the same file USB Update writes. It works in every browser, and
where there's no Web Serial it comes first.

**A batch.** After a good flash, "Flash the next board" asks for the port again, reads the chip
(it has to fit the same device; it's a new board, so there's no MAC to match) and flashes in the
same mode.

**Also:** a red banner for a bench build; each build's source commit (the firmware repos are
private, so no link); a warning for a build or device not yet verified on the car; a yellow
banner and a Browse devices button on browsers without Web Serial (Firefox, Safari, phones). esptool-js is only loaded on Connect.

**Links.** `#family/model` picks a device (`#shiftlight/86`, `#r53-screen/lcd28c`,
`#r53-bridge/screen`, `#pressure-node/plain`), `#family` opens that family's picker
(`#shiftlight`), and `#r53` narrows the pickers to the R53's devices (the old R53 page's
forward). The address follows the device picked, so it can be copied and sent. Old addresses:

| Old | New |
|---|---|
| https://mrblahhhh.github.io/esp32-shift-light-R53-mini/ | https://mrblahhhh.github.io/flasher/#r53 |
| https://mrblahhhh.github.io/esp32-shift-light-R53-mini/86/ | https://mrblahhhh.github.io/flasher/#shiftlight/86 |

## devices.json

The catalog, in `site/` and copied to the site on every publish. Families (in the order the page
shows them) and devices keyed by `family/model`, which is also the deep link.

```json
{
  "schema": 1,
  "tags": { "r53": "MINI R53" },
  "families": [{ "id": "shiftlight", "name": "Shift light", "pickPrompt": "Which car?",
                 "art": { "kind": "strip" }, "versionLabel": "Firmware",
                 "about": "<strong>Shift light.</strong> ...", "after": ["...", "..."],
                 "link": { "text": "...", "href": "..." } }],
  "devices": {
    "shiftlight/86": {
      "family": "shiftlight", "series": "86",
      "source": "esp32-shift-light-twins", "env": "c3-86",
      "name": "86 / BRZ Shift Light C3 board", "short": "86 / BRZ / FR-S",
      "module": "ESP32-C3 SuperMini", "chip": "ESP32-C3", "flashMB": 4, "psramMB": 0,
      "spec": "ESP32-C3 · 4 MB flash", "blurb": "...",
      "art": { "kind": "module", "label": "C3", "color": "#1b3a8a" },
      "updateGroup": "shiftlight/86",
      "variantGroup": null, "variantLabel": null, "variantDefault": false,
      "verified": true, "verifiedNote": null, "comingSoon": false, "tags": [],
      "ledText": "...", "keepsText": "...", "freshText": "...", "afterText": null
    }
  }
}
```

- `chip`, `flashMB`, `psramMB`: what Connect matches (`psramMB` null: any). `chip` is
  esptool-js's `CHIP_NAME`: `ESP32-C3`, `ESP32-S3`, `ESP32-C6`, ...
- `series`: whose build numbers the device's builds take (below). `source` and `env`: the repo
  and PlatformIO env the publishers build it from; each publisher takes the devices whose
  `source` is its repo, so a new screen or car is published once it's in here.
- `updateGroup`: Update is refused onto a board running a published build of a device in another
  group. `variantGroup`, `variantLabel`, `variantDefault`: the build switch.
- `verified: false` with `verifiedNote`: the page warns, and publish_shiftlight.py wants
  `--unverified` (the E9x and F56, whose RPM frames haven't been read off the car).
- `comingSoon`: listed, not flashable, no builds (the C6 2.16 AMOLED). To bring it in: give it
  its `env`, `flashMB` and `psramMB`, drop `comingSoon`, and publish it with publish_r53.py
  (a `projectDir` field overrides where in the R53 repo its PlatformIO project is).
- `art.kind`: `module`, `screen` (`shape` round or rect), `node`, `strip`. Plain drawings.
- `wifi`: `{ title, button, steps }`, for a device that installs its app over its own Wi-Fi page
  (above). `readyText` replaces "Away from the car" plus `ledText` after a flash, and `benchText`
  replaces "Disconnect the board from the car before flashing."
- Text fields are plain text, except a family's `about` and `after`, which are HTML.

## releases.json

Every published build, one entry per release. A release belongs to a **series**, which numbers
its builds: `r53` (the R53 shift light boards, the K-line + CAN board and the dash screens, carried
on from the old R53 page: builds 9, 17, 18, 19), one per other car (`86`, `e8x`, ...: the 86's
carried on from its old page, build 5), and `pressure-node`. A release can carry any set of that
series' devices; each device is offered its newest build.

```json
{
  "schema": 2,
  "releases": [{
    "series": "r53",
    "build": 19,
    "date": "2026-11-30",
    "bench": false,
    "notes": "What changed, one line",
    "boards": {
      "r53-screen/lcd28c": {
        "env": "screen-lcd28c",
        "source": "R53_Mini_Kline_Canbus_Logger_Shiftlight",
        "sourceRepo": null,
        "sourceCommit": "<commit>",
        "version": "0.1.1",
        "verified": true,
        "verifiedNote": "only when verified is false",
        "partitionTable": { "offset": "0x8000", "size": 3072, "md5": "..." },
        "partitions": { "nvs": "0x9000", "factory": "0x10000", "bootclip": "0x710000" },
        "update": [
          { "what": "app", "path": "firmware/r53/19/screen-lcd28c/screen-lcd28c-build19.bin", "offset": "0x10000", "size": 1241456, "md5": "...", "sha256": "..." },
          { "what": "bootclip", "path": "...", "offset": "0x710000", "...": "..." }
        ],
        "fresh": [
          { "what": "bootloader", "offset": "0x0", "...": "..." },
          { "what": "partitions", "offset": "0x8000", "...": "..." },
          { "what": "app", "offset": "0x10000", "...": "..." },
          { "what": "bootclip", "offset": "0x710000", "...": "..." }
        ],
        "ota": null
      }
    }
  }]
}
```

- Keys of `boards` are device ids. Images live at `firmware/<series>/<build>/<env>/`.
- `update` and `fresh` are written in list order. `what` is `app`, `otadata`, `bootloader`,
  `partitions` or `bootclip`; offsets come from the image's own partition table (the bootloader
  from the chip: `0x0` on the C3, S3 and C6, `0x1000` on the ESP32 and S2).
- `sourceRepo` is a URL when the source is public (the page links it), else null and the page
  names `source@commit`. `sourceCommit` null means a bench build.
- `version`: what the firmware calls itself (the bridge's `CAPS_FIRMWARE_BUILD`, a screen's app
  version, the pressure node's `kFirmwareVersion`), shown with the family's `versionLabel`. The
  bridge also keeps `firmwareBuild`, a screen `screenVersion` and `bootClip`.
- `ota`: on the shift light boards, the app image signed for Bluetooth updates from the Shift
  Light app: `{ path, size, sha256, imageDigest, signature }`, the signature ECDSA P-256 over the
  file's SHA-256 with the release key, `imageDigest` the SHA-256 esptool appends (what a running
  board reports). See esp32-shift-light-twins' README, "Updating over Bluetooth".
- `migratedFrom` marks the builds copied in from the old site.

## changelog.json

Prune drops replaced builds from `releases.json`, so the history lives in its own file. Each
publish adds its release here (bench builds don't), and nothing removes it. The page lists a
device's entries, newest first, under **Changelog** below the release notes.

```json
{ "schema": 1, "entries": [
  { "series": "r53", "build": 30, "date": "2026-12-19", "notes": "Screen 0.1.13: ...",
    "boards": { "r53-screen/amoled175": "0.1.13", "r53-screen/lcd21": "0.1.13" } }
]}
```

`boards` maps each device the build carried to its `version` (null when it has none).
`python3 publish/changelog.py` rebuilds the file from the site's git history, every
`releases.json` ever committed; it ran once on 2026-12-19 to fill in the builds from before.

## Publishing

Each publisher refuses uncommitted changes in the source that goes into the image (and warns if
HEAD isn't pushed), records HEAD as each device's `sourceCommit`, runs `pio run` for the envs
(`--no-build` uses what's built, if it's newer than the last source commit), checks each image's
chip id against the device's chip and reads its partition table (app, otadata, NVS, boot clip;
the table has to fit the device's flash and the app its partition), copies the images, adds the
release (next number in the series, or `--build N` to replace one), copies the page, **prunes to
each device's newest build** (git keeps the old images in the site's history), and checks every
file in the manifest. It refuses to publish into a site that's behind its remote. Then:

```sh
cd ~/work/flasher
git status --short
git add -- docs
git commit -m "Publish R53 build 33"
git push origin main
```

**R53 K-line + CAN board and dash screens**, from the private R53 repo (default
`~/work/R53_Mini_Kline_Canbus_Logger_Shiftlight`):

```sh
python3 ~/work/flasher/publish/publish_r53.py --notes "What changed, one line"
python3 ~/work/flasher/publish/publish_r53.py --no-screens --notes "..."            # the bridge alone
python3 ~/work/flasher/publish/publish_r53.py --only screen-lcd28c screen-lcd28c-ble --notes "..."
```

**A shift light**, from esp32-shift-light-twins (default `~/work/esp32-shift-light-twins`), one
car per run (`r53`, `r53-s3`, `86`, `e8x`, `e9x`, `haltech`, `f56`; the R53's two boards can go
together). The app is signed for Bluetooth updates with the release key at
`~/.config/methanol-keys/shiftlight-ota-signing.pem` (`--key`; never in a repo, never printed),
and the signature is checked against the firmware's `src/ota_key.h` before it's published:

```sh
python3 ~/work/flasher/publish/publish_shiftlight.py --car 86 --notes "What changed, one line"
python3 ~/work/flasher/publish/publish_shiftlight.py --car r53 r53-s3 --notes "..."
python3 ~/work/flasher/publish/publish_shiftlight.py --car e9x --unverified --notes "..."
```

**The pressure CAN node**, both builds, from its firmware repo: `--repo`, else
`$PRESSURE_NODE_REPO`, else a checkout named after the devices' `source` beside this repo. Marked
not yet verified on the car until `--verified`:

```sh
python3 ~/work/flasher/publish/publish_pressure.py --notes "What changed, one line"
```

**The methanol controller** (F56), from PWM_Controller_Canbus (default `~/work/PWM_Controller_Canbus`):
the Rev E controller (`xiao-s3-ptcan`, the PT-CAN car build) and its round screen (`screen-lcd21`).
Marked verified, since 0.5.43-ptcan runs on several cars (Matt, 2026-12-10), unless `--unverified`.
The controller and the shift lights use platform 55.03.37 and the R53 screens 55.03.312-1, and
building both in one `~/.platformio` swaps the toolchain out from under the other. Give the 55.03.37
builds their own core dir:

```sh
PLATFORMIO_CORE_DIR=~/.platformio-methanol python3 ~/work/flasher/publish/publish_methanol.py --notes "..."
PLATFORMIO_CORE_DIR=~/.platformio-methanol python3 ~/work/flasher/publish/publish_shiftlight.py --car 86 --notes "..."
```

**The Student IMSA Adaptor**, from the release that `firmware/package.sh` built and signed in
student-imsa-adaptor (default `~/work/student-imsa-adaptor`). It builds nothing. It checks that the
release is no older than its source and that the app's signature matches the adaptor's public key,
because adaptors refuse anything else over Wi-Fi. Its otadata is the project's own blank one, not
Arduino's. Marked not yet run on a real adaptor until `--verified`:

```sh
python3 ~/work/flasher/publish/publish_student_imsa.py --notes "What changed, one line"
```

**Instructor Hub**, for bench use only. Open [the gateway installer](https://mrblahhhh.github.io/flasher/#instructor-hub/gateway) in desktop Chrome or Edge. Disconnect every jumper with power off. Back up each board first with the private bench kit if needed. The public installer makes no backup. Connect one board by USB, then use **Review & flash**. Choose **Update** on an existing compatible layout to retain NVS. **Fresh install** erases the entire chip. The second gateway uses the same mode, so use Connect separately if the two boards need different modes.

After the first success, use **Flash the next board** for the other gateway. The gateway requires a dual-core original ESP32 with Bluetooth and 4 MB flash. The batch counts distinct MACs. After two successes, **Select hub screen** switches to the [separate screen installer](https://mrblahhhh.github.io/flasher/#instructor-hub/screen). Confirm the Waveshare ESP32-C6-Touch-AMOLED-2.16-EN marking yourself. The R53 display has the same chip and flash size. Disconnect the entire harness, leave BAT empty and use the screen's own USB socket alone. Power off before wiring. Check the running release on the hub after reconnecting. USB verification reads back the written files, not the active OTA slot.

```sh
python3 publish/publish_instructor_hub.py --repo ~/work/track-intercom --notes "Bench use only. Install both gateways and the matching screen."
python3 publish/check_site.py
```

The publisher verifies the pair against the source manifest and embedded gateway, then splits the two release images. It retains the original bootloader offsets, partition sectors, and erased 8 KiB OTA selectors at `0x9000`. Update writes slot zero in place, checks it, then resets the selector. Keep power stable. No helmet, update-test page or saved settings are included. The public release carries its source commit and `benchOnly` on both plans. The separate `--bench` switch remains for local scratch output.

The USB workflow test uses Node 22, jsdom and simulated chips. It exercises the installed page, including an interrupted write, wrong hardware and the two-gateway sequence.

```sh
deps=$(mktemp -d)
npm install --prefix "$deps" --ignore-scripts jsdom@26
NODE_PATH="$deps/node_modules" node publish/test_instructor_hub.cjs docs
```

**A bench test** from a working tree: `--bench --site /tmp/flasher` (never the live site). No
commit is recorded and the page shows a red banner. Web Serial works on localhost without HTTPS:

```sh
cd /tmp/flasher && python3 -m http.server 8000      # then http://localhost:8000 in Chrome
```

**Checks:**

```sh
python3 ~/work/flasher/publish/check_site.py --twins ~/work/esp32-shift-light-twins
python3 ~/work/flasher/publish/prune.py
```

## Adding a device

Add it to `site/devices.json` (family, series, source, env, chip, flash, PSRAM, the words), and
for a new source repo, a publisher in `publish/` built on `flashsite.py`. Include the page source and the generated `docs/` files in the same commit on `main`.
Nothing in `flasher.js` names a device.
