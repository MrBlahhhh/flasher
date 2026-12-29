// One flasher for every device: the shift light for each car, the R53 dash screens, the R53
// K-line + CAN board, pressure CAN node, methanol devices, Student IMSA Adaptor and Instructor Hub. Uses Web Serial with
// esptool-js, works out which device it is from the chip and the firmware already on it, and
// writes a build listed in releases.json. What each device is lives in devices.json; the builds
// are added by the publishers in the flasher repo (publish/). The repo's README has the story.

// Pinned to an exact version: a flasher that changes under us between two visits is the last
// thing that should happen to a board. Loaded on first use, so the page still lists devices and
// builds where Web Serial (or the CDN) isn't there.
const ESPTOOL_URL = "https://cdn.jsdelivr.net/npm/esptool-js@0.7.0/bundle.js";
let esptoolModule = null;
async function esptool() {
  if (!esptoolModule) esptoolModule = await import(ESPTOOL_URL);
  return esptoolModule;
}

const BAUD_FLASH = 921600;
const BAUD_ROM = 115200;
// The CH340K on the Student IMSA Adaptor: half speed, the rate its own USB page uses.
const CH340K = { vendor: 0x1a86, product: 0x7522, baud: 460800 };

// Pulse EN with the boot strap left high (GPIO9 on the C3 and C6, GPIO0 on the S3), so the chip
// boots its firmware. On the chip's own USB-Serial/JTAG RTS drives EN and DTR the strap, and a
// USB-UART's auto-reset pair does the same. esptool-js 0.7.0's HardReset only drops RTS, which
// is already low after its bootloader reset, so on its own it resets nothing and the board stays
// in the ROM bootloader.
const RUN_FIRMWARE_RESET = "D0|R1|W200|R0|W200";

// How many published builds of each device Connect checks the board's app against. Each is one
// md5 of the app region, well under a second with the stub.
const RUNNING_CHECK_MAX = 3;

// The page's own resets drop a native-USB board off the bus for a moment. A disconnect this soon
// after one is that, not the user unplugging the board.
const RESET_GRACE_MS = 5000;
let lastResetAt = 0;

// ---------------------------------------------------------------- state

const state = {
  catalog: null,       // devices.json
  manifest: null,      // releases.json
  changelog: [],       // changelog.json: every build ever published, newest first
  deviceId: null,
  // How the device was chosen: "link" (#family/model), "picker", "hand" ("Advanced picker"),
  // "chip" (the only device this chip can be) or "firmware" (a published build is on it).
  // A hand pick is trusted except for the chip family and flash size; every other pick has to
  // fit the chip exactly before anything is written.
  pickSource: null,
  release: null,
  tag: null,           // a #tag link (#r53) narrows the pickers to that tag's devices
  chip: null,          // { name, flashMB, psramMB, mac, tables, apps, running } once read
  port: null,
  portInfo: null,      // USB IDs of the last port picked, to find it again for the flash
  transport: null,
  loader: null,
  busy: false,
  writing: false,      // erasing or writing flash: never reset the chip then
  hubGateways: new Set(), // count distinct gateways, independently of the screen or any other device
  flashedMacs: [],     // every board flashed since the page opened, for a batch
};

let DEVICES = {};
let FAMILIES = {};

const $ = (id) => document.getElementById(id);
const AUTO_SOURCES = ["chip", "firmware"];

// ---------------------------------------------------------------- log

const logEl = $("log");
function log(line) {
  logEl.textContent += line + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}
const terminal = {
  clean() {},
  writeLine(data) { log(data); },
  write(data) { logEl.textContent += data; },
};

// ---------------------------------------------------------------- devices and builds

// Fits the chip exactly: what Connect detects by, and what every pick but a hand pick is held to.
// No chip family is assumed: a C6 device is just one whose chip says ESP32-C6.
function fits(device, chip) {
  if (!device || device.comingSoon || !chip) return false;
  return chip.name === device.chip && chip.flashMB === device.flashMB
    && (device.psramMB == null || chip.psramMB === device.psramMB)
    && (device.requiredFeatures || []).every((feature) => chip.features?.includes(feature));
}

// A hand pick: the image has to be for this chip family and fit in its flash.
function fitsByHand(device, chip) {
  if (device?.strictMatch) return fits(device, chip);
  return !!device && !device.comingSoon && !!chip && chip.name === device.chip
    && !!chip.flashMB && chip.flashMB >= device.flashMB;
}

function devicesForChip(chip) {
  return Object.keys(DEVICES).filter((id) => fits(DEVICES[id], chip));
}

// The device's builds, newest first. A device belongs to one series, so build numbers order it.
function releasesFor(id) {
  if (!state.manifest || !id) return [];
  return state.manifest.releases
    .filter((release) => release.boards[id])
    .sort((a, b) => b.build - a.build || String(b.date).localeCompare(String(a.date)));
}

function latestBuildFor(id) {
  const releases = releasesFor(id);
  return releases.length ? releases[0].build : null;
}

// The devices sharing one variant group (the bridge's plain and screen builds, a screen's wired
// and Bluetooth builds), in catalog order.
function variantsOf(id) {
  const group = DEVICES[id] && DEVICES[id].variantGroup;
  if (!group) return [id];
  return Object.keys(DEVICES).filter((other) => DEVICES[other].variantGroup === group);
}

function defaultVariant(id) {
  const variants = variantsOf(id);
  return variants.find((other) => DEVICES[other].variantDefault) || variants[0];
}

function familyOf(id) {
  return DEVICES[id] ? FAMILIES[DEVICES[id].family] : null;
}

function sameUpdateGroup(a, b) {
  return !!DEVICES[a] && !!DEVICES[b] && DEVICES[a].updateGroup === DEVICES[b].updateGroup;
}

function visible(id) {
  return !state.tag || (DEVICES[id].tags || []).includes(state.tag);
}

// Which published build of these devices is on the board: the partition table first, then each
// build's app md5 where its app lives. Tables and app md5s are cached on the chip, since several
// devices share a layout (every car's C3 board, every dash screen).
async function identifyRunning(loader, ids) {
  const chip = state.chip;
  for (const id of ids) {
    for (const release of releasesFor(id).slice(0, RUNNING_CHECK_MAX)) {
      const plan = release.boards[id];
      const table = plan.partitionTable;
      const app = plan.update.find((file) => file.what === "app");
      if (!table || !app) continue;
      const tableAt = `${table.offset}:${table.size}`;
      if (!(tableAt in chip.tables)) chip.tables[tableAt] = await loader.flashMd5sum(parseInt(table.offset, 16), table.size);
      if (chip.tables[tableAt] !== table.md5) continue;
      const appAt = `${app.offset}:${app.size}`;
      if (!(appAt in chip.apps)) chip.apps[appAt] = await loader.flashMd5sum(parseInt(app.offset, 16), app.size);
      if (chip.apps[appAt] === app.md5) return { deviceId: id, build: release.build };
    }
  }
  return null;
}

// ---------------------------------------------------------------- serial

// The port picked at Connect, found again for the flash so the user isn't asked twice. Only when
// exactly one granted port has those USB IDs: every C3, C6 and S3 shows up as 303a:1001, and the
// board re-enumerates when it resets, so the old SerialPort object can't be kept.
async function findPort() {
  if (state.portInfo) {
    const granted = await navigator.serial.getPorts();
    const same = granted.filter((port) => {
      const info = port.getInfo();
      return info.usbVendorId === state.portInfo.usbVendorId && info.usbProductId === state.portInfo.usbProductId;
    });
    if (same.length === 1) return same[0];
  }
  // No USB filter: the chip check decides what this is, not the USB IDs.
  return navigator.serial.requestPort();
}

async function openLoader() {
  if (state.loader) return state.loader;
  const { ESPLoader, Transport } = await esptool();
  state.port = await findPort();
  state.portInfo = state.port.getInfo();
  state.transport = new Transport(state.port, false);
  const slow = state.portInfo.usbVendorId === CH340K.vendor && state.portInfo.usbProductId === CH340K.product;
  state.loader = new ESPLoader({
    transport: state.transport,
    baudrate: slow ? CH340K.baud : BAUD_FLASH,
    romBaudrate: BAUD_ROM,
    terminal,
  });
  try {
    // Resets into the ROM bootloader (esptool-js uses the USB-Serial/JTAG sequence on its own
    // for 303a:1001), identifies the chip, loads the stub.
    await state.loader.main();
  } catch (err) {
    await releaseBoard();
    throw err;
  }
  state.port.addEventListener("disconnect", onUnplugged);
  return state.loader;
}

// Resets the board back into its firmware and closes the port. main() leaves the chip in the ROM
// bootloader until something resets it, so every path that opened the port ends here.
async function releaseBoard() {
  const transport = state.transport;
  // Unhooked first: the board drops off USB while it resets, and that isn't the user unplugging it.
  if (state.port) state.port.removeEventListener("disconnect", onUnplugged);
  state.loader = null;
  state.transport = null;
  state.port = null;
  if (!transport) return;
  try {
    const { CustomReset } = await esptool();
    lastResetAt = Date.now();
    await new CustomReset(transport, RUN_FIRMWARE_RESET).reset();
    lastResetAt = Date.now();
    log("Board restarted into its firmware.");
  } catch { /* port never opened, or already gone */ }
  try { await transport.disconnect(); } catch { /* already gone */ }
}

function onUnplugged() {
  state.loader = null;
  state.transport = null;
  state.port = null;
  state.portInfo = null;
  state.chip = null;
  if (AUTO_SOURCES.includes(state.pickSource)) setDevice(null, null);
  log("Board unplugged.");
  render();
}

// The port is closed again after Connect, so its own disconnect listener is gone by then. Every
// granted port's disconnect also reaches navigator.serial, which is how the page learns that the
// board it read was unplugged: the next board could be a different one with the same USB IDs.
function onSerialDisconnect(event) {
  // A flow in progress has the port open and its own listener; the page's own reset re-enumerates.
  if (state.busy || Date.now() - lastResetAt < RESET_GRACE_MS) return;
  // Another serial device (a USB-UART, say) going away says nothing about the board.
  const info = event.target && event.target.getInfo ? event.target.getInfo() : {};
  if (state.portInfo && info.usbVendorId !== undefined && (info.usbVendorId !== state.portInfo.usbVendorId
    || info.usbProductId !== state.portInfo.usbProductId)) return;
  // Nothing was read (after a flash, say): only forget the port, and keep the pick for a batch.
  if (state.chip) onUnplugged();
  else state.portInfo = null;
}

async function readChip(loader) {
  const flashSize = await loader.detectFlashSize();           // "4MB", or undefined
  const features = await loader.chip.getChipFeatures(loader);  // the S3 lists "Embedded PSRAM 2MB (AP_3v3)"
  const psram = features.join(" ").match(/Embedded PSRAM (\d+)MB/);
  return {
    name: loader.chip.CHIP_NAME,
    features: features.map((feature) => feature.trim()),
    flashMB: flashSize ? parseInt(flashSize, 10) : 0,
    psramMB: psram ? parseInt(psram[1], 10) : 0,
    mac: await loader.chip.readMac(loader),
    tables: {},     // "offset:size" -> md5 of what's on the flash there
    apps: {},
    running: null,  // { deviceId, build }: the published build whose app is on the flash
  };
}

// ---------------------------------------------------------------- step 1: device

function setDevice(id, source) {
  state.deviceId = id;
  state.pickSource = id ? source : null;
  const releases = releasesFor(id);
  state.release = releases[0] || null;
  fillReleaseSelect();
  // The address names the device, so it can be bookmarked or sent.
  const hash = id ? `#${id}` : (state.tag ? `#${state.tag}` : "");
  if (location.hash !== hash) history.replaceState(null, "", hash || location.pathname + location.search);
}

function choose(id, source) {
  setDevice(id, source);
  $("device-error").hidden = true;
  const picking = $("device-dialog").open;
  if (picking) $("device-dialog").close();
  render();
  if (picking || source === "link") {
    $("device-picked-name").tabIndex = -1;
    $("device-picked-name").focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

async function connectAndDetect() {
  if (state.busy) return;
  state.busy = true;
  $("device-error").hidden = true;
  render();
  try {
    await releaseBoard();
    // Connect always offers the port list, in case it's a different board.
    state.portInfo = null;
    const loader = await openLoader();
    state.chip = await readChip(loader);
    const chip = state.chip;
    const candidates = devicesForChip(chip);
    const picked = state.deviceId && !AUTO_SOURCES.includes(state.pickSource) ? state.deviceId : null;
    // What the board runs, checked against every device this chip can be and the one picked.
    const check = [...new Set([...(picked && fitsByHand(DEVICES[picked], chip) ? [picked] : []), ...candidates])];
    chip.running = await identifyRunning(loader, check);
    // Detection only needs the bootloader for a moment. Flashing reconnects, which resets it back
    // into the bootloader.
    await releaseBoard();
    const running = chip.running;
    log(`Chip ${chipText(chip)}; fits ${candidates.join(", ") || "no device"}; running ${running ? `${running.deviceId} build ${running.build}` : "no published build"}`);

    let mismatch = null;
    if (picked) {
      const device = DEVICES[picked];
      const ok = state.pickSource === "hand" ? fitsByHand(device, chip) : fits(device, chip);
      if (ok) { render(); return; }
      mismatch = `This board is an ${chipText(chip)}, and the ${device.name} is ${device.spec}, so the page went by the board instead. Nothing flashed.`;
    }
    if (running) {
      choose(running.deviceId, "firmware");
    } else {
      const groups = [...new Set(candidates.map(defaultVariant))];
      if (candidates.length === 1 && DEVICES[candidates[0]].strictMatch) {
        // A generic ESP32 is not proof of the board's purpose.
        setDevice(null, null);
        openPicker({ mode: "candidates", ids: candidates, title: "Is this your Instructor Hub?",
          note: "Check the model. Other products use the same chip. Choose the hub only for a dedicated bench board." });
      } else if (candidates.length === 1) {
        choose(candidates[0], "chip");
      } else if (candidates.length > 1) {
        // Variants of one board (plain or LCD, wired or Bluetooth) share the chip, and often the
        // layout, so Update would happily put one over the other. With no published build
        // recognised, nothing says which is on it: ask, and offer every variant.
        setDevice(null, null);
        const family = [...new Set(candidates.map((id) => DEVICES[id].family))];
        const prompt = family.length === 1 ? FAMILIES[family[0]].pickPrompt : "Which device is it?";
        const why = groups.length === 1
          ? "These builds run on the same board, so the page can't tell which one it needs."
          : "More than one device uses this chip, so the page can't tell which this is.";
        openPicker({ mode: "candidates", ids: candidates, title: prompt,
          note: `An ${chipText(chip)} running no build this page lists. ${why} Flasher checks the chip and flash size before writing.` });
      } else if (!picked) {
        setDevice(null, null);
        const coming = Object.keys(DEVICES).filter((id) => DEVICES[id].comingSoon && DEVICES[id].chip === chip.name);
        showDeviceError(coming.length
          ? `An ${chipText(chip)}: firmware for the ${coming.map((id) => DEVICES[id].name).join(", ")} isn't published yet. Nothing flashed.`
          : `Not a board this page knows (${chipText(chip)}). Nothing flashed. If you're sure what it is, use "Advanced picker".`);
      } else {
        setDevice(null, null);
      }
    }
    if (mismatch) showDeviceError(mismatch);
  } catch (err) {
    if (err && err.name === "NotFoundError") {
      log("No port picked.");
    } else {
      showDeviceError(`Couldn't talk to the board: ${messageOf(err)}. See Connection troubleshooting below.`);
      log(String(err && err.stack || err));
    }
    await releaseBoard();
  } finally {
    state.busy = false;
    render();
  }
}

function showDeviceError(text) {
  $("device-error").textContent = text;
  $("device-error").hidden = false;
}

function chipText(chip) {
  // A plain ESP32's PSRAM is a chip of its own, which the bootloader can't see.
  if (chip.name === "ESP32" && !chip.psramMB) return `${chip.name}, ${chip.flashMB || "?"} MB flash`;
  return `${chip.name}, ${chip.flashMB || "?"} MB flash, ${chip.psramMB ? chip.psramMB + " MB" : "no"} PSRAM`;
}

// The device picker. mode "family": one family's devices (one card per variant group); "candidates":
// the devices a chip can be; "hand": everything, for "Advanced picker".
function openPicker({ mode, family, ids, title, note }) {
  const groupsEl = $("device-groups");
  groupsEl.textContent = "";
  let list;
  if (mode === "family") {
    list = Object.keys(DEVICES).filter((id) => DEVICES[id].family === family && visible(id)
      && (FAMILIES[family].pickVariants || defaultVariant(id) === id));
    title = title || FAMILIES[family].pickPrompt;
    note = note || FAMILIES[family].pickNote || (family === "shiftlight"
      ? "Several models share a chip. Choose your setup. Flasher checks the chip and flash size before writing."
      : "Flasher checks the chip and flash size before writing.");
  } else if (mode === "candidates") {
    list = ids;
  } else {
    list = Object.keys(DEVICES);
    title = "Advanced picker";
    note = "Use only if auto-detection failed. Manual selection checks the chip family and available flash space. Instructor Hub boards still require an exact match.";
  }
  $("device-dialog-title").textContent = title || "Pick the device";
  $("device-dialog-note").textContent = note || "";
  const byFamily = new Map();
  for (const id of list) {
    const key = DEVICES[id].family;
    if (!byFamily.has(key)) byFamily.set(key, []);
    byFamily.get(key).push(id);
  }
  for (const [familyId, familyIds] of byFamily) {
    if (byFamily.size > 1) {
      const heading = document.createElement("h3");
      heading.className = "group-head";
      heading.textContent = FAMILIES[familyId].name;
      groupsEl.appendChild(heading);
    }
    const grid = document.createElement("div");
    grid.className = "device-grid";
    for (const id of familyIds) grid.appendChild(deviceCard(id, mode === "hand" ? "hand" : "picker"));
    groupsEl.appendChild(grid);
  }
  $("device-search").value = "";
  $("picker-search").hidden = list.length < 5;
  $("no-matches").hidden = true;
  $("device-dialog-note").classList.toggle("note-warn", mode === "hand");
  if (!$("device-dialog").open) $("device-dialog").showModal();
  groupsEl.parentElement.scrollTop = 0;
}

function filterDevices() {
  const terms = $("device-search").value.trim().toLowerCase().split(/\s+/);
  let total = 0;
  for (const grid of $("device-groups").querySelectorAll(".device-grid")) {
    let visible = 0;
    for (const card of grid.children) {
      card.hidden = !terms.every((term) => card.dataset.search.includes(term));
      if (!card.hidden) visible++;
    }
    grid.hidden = !visible;
    const title = grid.previousElementSibling;
    if (title?.classList.contains("group-head")) title.hidden = grid.hidden;
    total += visible;
  }
  $("no-matches").hidden = total > 0;
}

function deviceCard(id, source) {
  const device = DEVICES[id];
  const card = document.createElement("button");
  card.type = "button";
  card.className = "device-card";
  card.dataset.search = [id, device.name, device.short, device.module, device.spec, device.blurb,
    familyOf(id).name, device.variantLabel].join(" ").toLowerCase();
  const builds = releasesFor(id);
  const badges = [];
  if (device.comingSoon) badges.push(`<span class="badge">Coming soon</span>`);
  else if (!builds.length) badges.push(`<span class="badge">No build yet</span>`);
  if (device.benchOnly) badges.push(`<span class="badge badge-warn">Bench use only</span>`);
  else if (device.verified === false) badges.push(`<span class="badge badge-warn">Not verified on the car</span>`);
  card.innerHTML = `${deviceArt(device)}
    <span class="name">${escapeHtml(device.family === "shiftlight" ? device.short : device.name.replace(/^Dash screen, /, ""))}</span>
    <span class="module">${escapeHtml(device.module)}</span>
    <span class="spec">${escapeHtml(device.spec)}</span>
    <span class="blurb">${escapeHtml(device.blurb)}</span>
    ${badges.length ? `<span class="badges">${badges.join("")}</span>` : ""}`;
  card.disabled = !!device.comingSoon;
  card.addEventListener("click", () => choose(id, source));
  return card;
}

// ---------------------------------------------------------------- step 2: firmware

async function loadData() {
  try {
    const [catalog, manifest] = await Promise.all([
      fetchJson("devices.json"),
      fetchJson("releases.json"),
    ]);
    state.catalog = catalog;
    state.manifest = manifest;
  } catch (err) {
    $("release-detail").textContent = `Couldn't load the device list or the builds (${messageOf(err)}). Reload the page.`;
    $("btn-connect").disabled = true;
    $("family-buttons").setAttribute("aria-busy", "false");
    $("release-panel").hidden = false;
    $("step-flash").hidden = true;
    $("release-detail").classList.add("note-bad");
    $("release-detail").setAttribute("role", "alert");
    return false;
  }
  DEVICES = state.catalog.devices;
  FAMILIES = Object.fromEntries(state.catalog.families.map((family) => [family.id, family]));
  // The changelog only adds history under the release notes: the page works without it.
  fetchJson("changelog.json")
    .then((changelog) => {
      state.changelog = changelog.entries || [];
      render();
    })
    .catch(() => {});
  return true;
}

// The builds that carried this device, newest first, each with its own version and notes.
let changelogShown = null;
function renderChangelog(id) {
  const entries = id ? state.changelog.filter((entry) => id in entry.boards) : [];
  const box = $("changelog");
  box.hidden = entries.length === 0;
  const key = `${id}:${state.changelog.length}`;
  if (changelogShown === key) return;
  changelogShown = key;
  const versionLabel = (id && familyOf(id)?.versionLabel) || "Version";
  $("changelog-list").innerHTML = entries.map((entry) => {
    const version = entry.boards[id];
    const title = version ? `${versionLabel} ${version} · build ${entry.build}` : `Build ${entry.build}`;
    return `<li><p class="changelog-head"><strong>${escapeHtml(title)}</strong><time>${escapeHtml(entry.date || "")}</time></p>
      <p>${escapeHtml(entry.notes || "")}</p></li>`;
  }).join("");
}

async function fetchJson(path) {
  const response = await fetch(path, { cache: "no-cache" });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

function fillReleaseSelect() {
  const select = $("release-select");
  select.textContent = "";
  const releases = releasesFor(state.deviceId);
  if (!state.deviceId || !releases.length) {
    const option = document.createElement("option");
    option.textContent = state.deviceId ? "No build published yet" : "Pick a device first";
    select.appendChild(option);
    select.disabled = true;
    return;
  }
  releases.forEach((release, i) => {
    const option = document.createElement("option");
    option.value = String(i);
    option.textContent = `Build ${release.build}${i === 0 ? " (latest)" : ""} · ${release.date}${release.bench || release.boards[state.deviceId].benchOnly ? " · bench" : ""}`;
    select.appendChild(option);
  });
  select.disabled = releases.length < 2;
  select.value = String(Math.max(0, releases.indexOf(state.release)));
}

// ---------------------------------------------------------------- step 3: flash

// "match", "other", or null when the table wasn't read (picked by hand, or not connected yet).
// Update checks it again before writing.
function layoutOnBoard() {
  const plan = state.deviceId && state.release && state.release.boards[state.deviceId];
  const table = plan && plan.partitionTable;
  if (!state.chip || !table) return null;
  const onFlash = state.chip.tables[`${table.offset}:${table.size}`];
  if (!onFlash) return null;
  return onFlash === table.md5 ? "match" : "other";
}

// A published build of a device Update mustn't cross into: another car's shift light, another
// screen. Their layouts can match, so the layout check alone would let it through.
function otherDeviceOnBoard() {
  const running = state.chip && state.chip.running;
  if (!running || !state.deviceId || sameUpdateGroup(running.deviceId, state.deviceId)) return null;
  return running;
}

function openFlashDialog() {
  const device = DEVICES[state.deviceId];
  const release = state.release;
  $("flash-art").innerHTML = deviceArt(device);
  $("flash-what").innerHTML = `<strong>${escapeHtml(device.name)}</strong> (${escapeHtml(device.module)}), build ${release.build}<br>
    <span class="note">${escapeHtml(howText())}</span>`;
  if (device.benchOnly) {
    $("flash-what").insertAdjacentHTML("beforeend",
      `<p class="note note-warn"><strong>Bench use only.</strong> ${escapeHtml(device.benchText)} This page makes no backup.</p>`);
  }
  $("btn-hub-screen").hidden = true;
  $("progress-wrap").hidden = true;
  $("result").hidden = true;
  $("btn-next").hidden = true;

  // A new board, or one running something else, has no layout Update can write into, so it goes
  // straight to Fresh install. So does another device's board: its saved settings are that
  // firmware's, not this one's.
  const other = otherDeviceOnBoard();
  const needsFresh = layoutOnBoard() === "other" || !!other;
  const updateInput = $("flash-choices").querySelector("input[value=update]");
  $("flash-choices").querySelectorAll("input").forEach((input) => { input.disabled = false; });
  updateInput.disabled = needsFresh;
  $("choice-update").classList.toggle("choice-off", needsFresh);
  $("update-desc").textContent = other
    ? `Not available: this board runs the ${DEVICES[other.deviceId].name} firmware. Fresh install turns it into the ${device.name}.`
    : needsFresh
      ? "Not available: this board doesn't have this firmware's layout on it yet (a new board, or other firmware). Use Fresh install."
      : `Writes the new firmware only. ${device.keepsText}`;
  $("flash-choices").querySelector(`input[value=${needsFresh ? "fresh" : "update"}]`).checked = true;
  syncStartButton();
  $("btn-start").disabled = false;
  $("btn-start").hidden = false;
  $("flash-dialog").showModal();
}

function selectedMode() {
  return $("flash-choices").querySelector("input:checked").value;
}

function syncStartButton() {
  const fresh = selectedMode() === "fresh";
  const button = $("btn-start");
  button.textContent = fresh ? "Erase and install" : "Update now";
  button.classList.toggle("btn-danger", fresh);
  button.classList.toggle("btn-primary", !fresh);
}

function setStage(text, fraction) {
  $("progress-wrap").hidden = false;
  $("progress-stage").textContent = text;
  const indeterminate = fraction === null;
  $("progress").classList.toggle("indeterminate", indeterminate);
  $("progress-bar").style.width = indeterminate ? "" : `${Math.round(fraction * 100)}%`;
  if (indeterminate) $("progress").removeAttribute("aria-valuenow");
  else $("progress").setAttribute("aria-valuenow", String(Math.round(fraction * 100)));
  $("progress-pct").textContent = indeterminate ? "" : `${Math.round(fraction * 100)}%`;
}

function showResult(ok, html) {
  const box = $("result");
  box.className = `result ${ok ? "result-ok" : "result-bad"}`;
  box.innerHTML = html;
  box.hidden = false;
}

// Refusals that stop before anything is written. Thrown, caught in startFlash and shown as
// "nothing flashed".
class Refusal extends Error {}

// nextBoard: the "Flash the next board" button after a good flash. It asks for the port again
// (each board has its own USB serial number, so Chrome treats it as a new device), reads the chip,
// and flashes the same device in the same mode.
async function startFlash(nextBoard = false) {
  if (state.busy) return;
  const mode = selectedMode();
  const release = state.release;
  const id = state.deviceId;
  const device = DEVICES[id];
  // Unplugging a board the page detected forgets what it was detected as, so there's nothing to
  // write until it's read again.
  if (!device || !release) {
    showResult(false, "Nothing flashed. The board was unplugged, so the page no longer knows which device it is. Close this and press Connect again.");
    $("btn-start").disabled = true;
    $("btn-next").hidden = true;
    return;
  }
  // The board read at Connect, or at the last try: a different one on the port isn't what the
  // page detected, even when it has the same chip. A batch's next board is new on purpose.
  const expectedMac = nextBoard ? null : state.chip && state.chip.mac;
  state.busy = true;
  let wroteSomething = false;
  $("btn-start").disabled = true;
  $("btn-next").hidden = true;
  $("flash-choices").querySelectorAll("input").forEach((input) => { input.disabled = true; });
  $("result").hidden = true;
  if (nextBoard) {
    state.portInfo = null;
    state.chip = null;
  }
  render();

  try {
    setStage("Connecting", null);
    const loader = await openLoader();
    state.chip = await readChip(loader);
    const mac = state.chip.mac;
    if (expectedMac && mac !== expectedMac) {
      // Swapped since Connect. What Connect worked out was about the other board.
      state.chip = null;
      if (AUTO_SOURCES.includes(state.pickSource)) setDevice(null, null);
      throw new Refusal(`The board on the port (${mac}) isn't the one read at Connect (${expectedMac}). Close this and press Connect again to check this board.`);
    }
    const plan = release.boards[id];
    if (!plan) throw new Refusal(`Build ${release.build} has no image for the ${device.name}.`);
    checkChipAgainstPick(id);
    if (nextBoard && id === "instructor-hub/gateway" && state.hubGateways.has(mac)) {
      throw new Refusal("This gateway was already verified. Choose the other ESP32 for the second seat.");
    }
    if (nextBoard && device.benchOnly && mode === "fresh" &&
        !window.confirm(`Erase all data on the next ${device.name} (${mac})? Check the model and backup first. To keep existing hub settings, cancel and choose Update.`)) {
      throw new Refusal("Fresh install cancelled.");
    }

    // Update: the app (and, on a board with otadata, otadata pointing the bootloader at app0;
    // a screen also gets its boot clip). Never NVS, which holds the saved settings.
    // Fresh: erase everything, then bootloader, partition table, otadata, app.
    // The manifest lists both, in the order they're written.
    const files = mode === "fresh" ? plan.fresh : plan.update;

    if (mode === "update") {
      setStage("Checking the partition table", null);
      await checkPartitionTable(loader, plan.partitionTable);
      await checkNotOtherDevice(loader, id);
    }

    // Download and check everything before touching the flash, so a bad download can never
    // leave a half-written board.
    const images = [];
    for (const [i, file] of files.entries()) {
      setStage(`Downloading ${shortName(file)}`, i / files.length);
      images.push(await download(file));
    }

    state.writing = true;
    if (mode === "fresh") {
      setStage("Erasing the flash", null);
      wroteSomething = true;
      await loader.eraseFlash();
    }

    const totalBytes = images.reduce((sum, image) => sum + image.data.length, 0);
    const doneBefore = images.map((_, i) => images.slice(0, i).reduce((sum, image) => sum + image.data.length, 0));
    setStage("Writing", 0);
    wroteSomething = true;
    // In 0.7.0 this hook verifies each file before starting the next one.
    // Check the hub app before changing the OTA selector, then verify the full set below.
    let writeIndex = 0;
    await loader.writeFlash({
      calculateMD5Hash: plan.benchOnly ? () => files[writeIndex++].md5 : undefined,
      fileArray: images.map((image) => ({ data: image.data, address: image.address })),
      flashMode: "keep",
      flashFreq: "keep",
      flashSize: "keep",
      eraseAll: false,
      compress: true,
      reportProgress(fileIndex, written, total) {
        const fileFraction = total ? written / total : 1;
        const overall = (doneBefore[fileIndex] + fileFraction * images[fileIndex].data.length) / totalBytes;
        setStage(`Writing ${shortName(files[fileIndex])}`, overall);
      },
    });
    state.writing = false;

    for (const [i, image] of images.entries()) {
      setStage(`Verifying ${shortName(files[i])}`, null);
      const onFlash = await loader.flashMd5sum(image.address, image.data.length);
      log(`md5 at 0x${image.address.toString(16)}: flash ${onFlash}, expected ${files[i].md5}`);
      if (onFlash !== files[i].md5) {
        throw new Error(`What's on the flash at 0x${image.address.toString(16)} doesn't match the ${shortName(files[i])}. Flash again; if it keeps failing, try another cable or USB port.`);
      }
    }

    setStage("Restarting the board", 1);
    await releaseBoard();
    state.chip = null;
    if (!state.flashedMacs.includes(mac)) state.flashedMacs.push(mac);
    log(`Flashed ${mac}, ${id} build ${release.build}, ${mode}. Boards flashed on this page: ${state.flashedMacs.length}`);
    setStage("Done", 1);
    showResult(true, (mode === "fresh"
      ? `Build ${release.build} installed and verified on the ${escapeHtml(device.name)}, <code>${escapeHtml(mac)}</code>.
         ${escapeHtml(device.freshText)} ${readyText(device)}`
      : `Build ${release.build} written and verified on <code>${escapeHtml(mac)}</code>. Its saved settings are kept. ${readyText(device)}`)
      + (device.afterText ? ` <strong>${escapeHtml(device.afterText)}</strong>` : ""));
    $("btn-start").hidden = true;
    $("btn-next").hidden = false;
    $("btn-next").textContent = `Flash the next board (${state.flashedMacs.length} done)`;
    if (id === "instructor-hub/gateway") {
      state.hubGateways.add(mac);
      $("btn-next").textContent = "Flash the next board · second gateway";
      if (state.hubGateways.size >= 2) {
        $("btn-next").hidden = true;
        $("btn-hub-screen").hidden = false;
      }
    }
  } catch (err) {
    log(String(err && err.stack || err));
    const nothing = err instanceof Refusal || !wroteSomething;
    const reason = messageOf(err);
    if (err && err.name === "NotFoundError") {
      showResult(false, "Nothing flashed. No port picked.");
    } else {
      showResult(false, nothing
        ? `Nothing flashed. ${escapeHtml(reason)}`
        : `Flashing failed partway: ${escapeHtml(reason)} The board may not start until it's flashed again. Unplug it, plug it back in and run it again; if it won't connect, hold BOOT while plugging it in.`);
      // Unplugged mid-flash: an automatic pick went with the board, so Start can't run it again.
      if (!(err instanceof Refusal) && (!state.deviceId || !state.release)) {
        $("result").insertAdjacentHTML("beforeend", " <strong>Close this and press Connect again: the page has to read the board before it can flash it.</strong>");
      }
    }
    setStage(nothing ? "Stopped" : "Failed", null);
    $("progress").classList.remove("indeterminate");
    state.writing = false;
    // Reset even after a failed write: a half-written board is no worse off booting, and a
    // refused one comes straight back up on its old firmware.
    await releaseBoard();
  } finally {
    state.busy = false;
    $("flash-choices").querySelectorAll("input").forEach((input) => { input.disabled = false; });
    // Update stays off for a board known not to have the layout, or running another device.
    if (layoutOnBoard() === "other" || otherDeviceOnBoard()) $("flash-choices").querySelector("input[value=update]").disabled = true;
    // Nothing to retry once an unplug or a swapped board cleared an automatic pick.
    const target = !!state.deviceId && !!state.release;
    $("btn-start").disabled = !target;
    // Once a batch has started, Start is hidden; a failed board in the batch retries from the
    // next-board button, which asks for the port again.
    if ($("btn-start").hidden && target && $("btn-hub-screen").hidden &&
        id !== "instructor-hub/screen") $("btn-next").hidden = false;
    if (id === "instructor-hub/screen") $("btn-next").hidden = true;
    render();
  }
}

// The chip is read again right before writing. Any pick but a hand pick has to fit it exactly; a
// hand pick is trusted, except that the image must be for this chip family and fit in its flash.
function checkChipAgainstPick(id) {
  const device = DEVICES[id];
  const chip = state.chip;
  log(`Chip now: ${chipText(chip)}`);
  if (chip.name !== device.chip) {
    throw new Refusal(`This is an ${chip.name}, and the ${device.name} image is for an ${device.chip}.`);
  }
  // Unknown size (readChip() turns an undetected size into 0) stops here too: it is the one
  // check between a hand pick and an erase, and "unknown" is not "big enough".
  if (!chip.flashMB) {
    throw new Refusal(`Couldn't read how much flash this chip has, so there's no telling whether the ${device.name} image fits. Unplug the board, plug it back in and press Connect again.`);
  }
  if (chip.flashMB < device.flashMB) {
    throw new Refusal(`This chip has ${chip.flashMB} MB of flash and the ${device.name} image needs ${device.flashMB} MB.`);
  }
  if (device.strictMatch && !fits(device, chip)) {
    throw new Refusal(`This installation requires ${device.spec}. Check the board and select the correct USB port.`);
  }
  if (state.pickSource !== "hand" && !fits(device, chip)) {
    throw new Refusal(`The board on this port is an ${chipText(chip)}, and the ${device.name} is ${device.spec}. Press Connect again, or use "Advanced picker" if you're sure.`);
  }
}

// Update writes the app into the existing layout, so the layout on the board has to be the one
// this build was linked for. An md5 of the table is a single cheap command. A board that fails
// this needs a fresh install, which writes the table.
async function checkPartitionTable(loader, table) {
  const onFlash = await loader.flashMd5sum(parseInt(table.offset, 16), table.size);
  log(`Partition table md5: flash ${onFlash}, build ${table.md5}`);
  if (state.chip) state.chip.tables[`${table.offset}:${table.size}`] = onFlash;
  if (onFlash !== table.md5) {
    throw new Refusal("This board doesn't have this firmware's partition layout, so an update could leave it unbootable. Use Fresh install instead.");
  }
}

// Checked again right before an update writes, since the board on the port may not be the one
// read at Connect: every other device on this chip that Update mustn't cross into.
async function checkNotOtherDevice(loader, id) {
  const device = DEVICES[id];
  const others = Object.keys(DEVICES).filter((other) => !sameUpdateGroup(other, id) && DEVICES[other].chip === device.chip);
  const running = await identifyRunning(loader, others);
  if (state.chip) state.chip.running = running;
  if (running) {
    const other = DEVICES[running.deviceId];
    throw new Refusal(`This board runs the ${other.name} firmware (build ${running.build}). Update won't put the ${device.name} firmware over it. To flash it as that, pick the ${other.short}; to turn it into the ${device.name}, use Fresh install.`);
  }
}

async function download(file) {
  const response = await fetch(file.path);
  if (!response.ok) throw new Refusal(`Couldn't download ${file.path} (HTTP ${response.status}).`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.length !== file.size) {
    throw new Refusal(`${file.path} is ${data.length} bytes, the manifest says ${file.size}.`);
  }
  // The stub only does md5, which checks the flash afterwards. sha256 is what the browser can
  // do, so it checks the download before any write.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const sha256 = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (sha256 !== file.sha256) throw new Refusal(`${file.path} failed its checksum. Reload the page and try again.`);
  log(`Downloaded ${file.path}, ${data.length} bytes, sha256 ok`);
  return { data, address: parseInt(file.offset, 16) };
}

// What to look for once it's flashed: the device's own sentence, or what its LED does on the bench.
function readyText(device) {
  return escapeHtml(device.readyText || `Away from the car ${device.ledText}.`);
}

function shortName(file) {
  return { app: "firmware", otadata: "boot selector", bootloader: "bootloader", partitions: "partition table", bootclip: "boot video" }[file.what] || file.what;
}

// ---------------------------------------------------------------- render

function boardMismatch() {
  const device = DEVICES[state.deviceId];
  if (!device || !state.chip) return false;
  return state.pickSource === "hand" ? !fitsByHand(device, state.chip) : !fits(device, state.chip);
}

function howText() {
  if (boardMismatch()) return "The last board detected doesn’t match this model.";
  const chipRead = !!state.chip;
  switch (state.pickSource) {
    case "firmware": return "Detected from the chip and the firmware on it";
    case "chip": return "Detected from the chip";
    case "hand": return "Picked by hand";
    case "link": return chipRead ? "Selected by link · Chip matches" : "Selected by link · Connect to check your board";
    default: return chipRead ? "Selected from library · Chip matches" : "Selected from library · Connect to check your board";
  }
}

function render() {
  const id = state.deviceId;
  const device = id ? DEVICES[id] : null;
  const release = state.release;
  // The port is closed again once the chip is read, so "connected" means a board has been read,
  // not that the port is open.
  const connected = !!state.chip;

  const detecting = state.busy && !$("flash-dialog").open;
  $("usb-state").dataset.state = state.busy ? "busy" : connected ? "read" : "idle";
  $("usb-state").textContent = state.busy ? (detecting ? "Detecting…" : "In progress")
    : connected ? "Board detected" : "serial" in navigator ? "Not connected" : "Browse only";
  $("step-device").classList.toggle("ready", !!device);
  $("setup-link").hidden = !!device;
  const canConnect = "serial" in navigator;
  $("btn-connect").hidden = !canConnect;
  $("change-device").hidden = !device && canConnect;
  $("change-device").textContent = device ? "Change device" : "Browse devices";
  $("change-device").classList.toggle("on-dark", canConnect);
  $("change-device").classList.toggle("btn-connect", !canConnect);
  const image = device ? deviceImage(device) : "esp32.svg";
  if ($("device-picked-art").getAttribute("src") !== image) $("device-picked-art").src = image;
  $("release-panel").hidden = !device;
  $("btn-manual").disabled = state.busy || !state.catalog;
  $("change-device").disabled = state.busy;
  for (const button of $("family-buttons").children) {
    button.disabled = state.busy;
    button.classList.toggle("selected", button.dataset.family === device?.family);
  }
  $("device-picked").hidden = !device;
  $("device-hint").hidden = !!device;
  if (device) {
    $("device-family").textContent = familyOf(id).name;
    $("device-picked-name").textContent = device.name;
    $("device-module").textContent = device.module;
    $("device-picked-how").textContent = howText();
  }

  // The variant switch: the same hardware, more than one build.
  const variants = device ? variantsOf(id) : [];
  $("variant-row").hidden = variants.length < 2;
  if (variants.length >= 2) {
    const options = $("variant-options");
    options.textContent = "";
    for (const variant of variants) {
      const label = document.createElement("label");
      label.className = "variant";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "variant";
      input.value = variant;
      input.checked = variant === id;
      input.disabled = state.busy;
      input.addEventListener("change", () => {
        choose(variant, state.pickSource === "hand" ? "hand" : "picker");
        options.querySelector("input:checked")?.focus({ preventScroll: true });
      });
      const text = document.createElement("span");
      text.textContent = DEVICES[variant].variantLabel || DEVICES[variant].short;
      label.append(input, text);
      options.appendChild(label);
    }
  }

  $("chip-line").hidden = !state.chip;
  if (state.chip) $("chip-line").textContent = `${chipText(state.chip)} · ${state.chip.mac}`;

  const mismatch = boardMismatch();
  const layout = device && !mismatch ? layoutOnBoard() : null;
  const running = state.chip && state.chip.running;
  const other = mismatch ? null : otherDeviceOnBoard();
  const latest = device ? latestBuildFor(id) : null;
  $("other-line").hidden = !other;
  if (other) {
    const otherDevice = DEVICES[other.deviceId];
    $("other-line").innerHTML = `This board runs the ${escapeHtml(otherDevice.name)} firmware, build ${other.build}. Update is off: Fresh install turns it into the ${escapeHtml(device.name)}.
      <button class="btn-link" type="button" id="btn-switch">It's the ${escapeHtml(otherDevice.short)}: flash that instead</button>`;
    $("btn-switch").addEventListener("click", () => choose(other.deviceId, "firmware"));
  }
  $("layout-line").hidden = !layout || !!other;
  const sibling = layout && layout !== "other" && !other && running && running.deviceId !== id ? DEVICES[running.deviceId] : null;
  // Picked by hand while the board runs its other build: usually a wrong pick, not a switch (a
  // customer's K-line + CAN board got the plain build over the screen one, 2026-12-20). Say it as
  // a warning, with the way back one click away.
  $("layout-line").classList.toggle("note-warn", !!sibling);
  if (sibling) {
    $("layout-line").innerHTML = `This board runs the other build, "${escapeHtml(sibling.variantLabel || sibling.name)}" (build ${running.build}). Flashing switches it to ${device.variantLabel ? `"${escapeHtml(device.variantLabel)}"` : "this one"}; its settings stay.
      <button class="btn-link" type="button" id="btn-keep-variant">Keep "${escapeHtml(sibling.variantLabel || sibling.short)}"</button>`;
    $("btn-keep-variant").addEventListener("click", () => choose(running.deviceId, "firmware"));
  } else if (layout && !other) {
    $("layout-line").textContent = layout === "other"
      ? "New board or other firmware on it: it needs a fresh install."
      : !running
          ? "Has this firmware's layout, running a build this page doesn't list. Update keeps its settings."
          : running.build === latest
            ? `Running build ${running.build}, the latest. Nothing to upgrade; Update would reinstall it and keep its settings.`
            : `Running build ${running.build}. Build ${latest} is newer, and Update keeps its settings.`;
  }
  $("btn-connect").disabled = state.busy || !("serial" in navigator) || !state.catalog;
  $("connect-text").textContent = detecting ? "Connecting…" : connected ? "Connect again" : "Connect via USB";

  $("step-firmware").classList.toggle("ready", !!release);
  const plan = device && release && release.boards[id];
  $("bench-banner").hidden = !(release?.bench || plan?.benchOnly || device?.benchOnly);
  $("bench-banner").textContent = plan?.benchOnly || device?.benchOnly
    ? "Bench use only. Instructor Hub firmware is still under test. Do not use it on track."
    : "Bench build. This firmware is for testing only and has no published source commit.";
  $("release-unverified").hidden = true;
  $("release-version").hidden = !plan;
  if (plan) $("release-version").textContent = plan.version ? `${familyOf(id).versionLabel || "Version"} ${plan.version}` : `Build ${release.build}`;
  if (!device) {
    $("release-detail").textContent = "";
    $("release-source").textContent = "";
  } else if (device.comingSoon) {
    $("release-detail").textContent = `The ${device.name} is coming soon. No build yet.`;
    $("release-source").textContent = "";
  } else if (!plan) {
    $("release-detail").textContent = `No build published for the ${device.name} yet.`;
    $("release-source").textContent = "";
  } else {
    $("release-detail").textContent = release.notes || "";
    const unverified = plan.verified === false || device.verified === false;
    if (unverified) {
      $("release-unverified").hidden = false;
      $("release-unverified").textContent = plan.verifiedNote || device.verifiedNote || "Not yet verified on the car.";
    }
    const commit = plan.sourceCommit;
    const repo = plan.sourceRepo;
    $("release-source").innerHTML = !commit
      ? "Bench build, not from a published commit."
      : repo
        ? `Source: <a href="${escapeHtml(repo)}/tree/${escapeHtml(commit)}" target="_blank" rel="noopener">${escapeHtml(repo.split("/").pop())}@${escapeHtml(commit.slice(0, 7))}</a>`
        : `Source: ${escapeHtml(plan.source || device.source)}@${escapeHtml(commit.slice(0, 7))}, a private repo.`;
  }

  renderChangelog(device && !device.comingSoon ? id : null);
  renderWifi(device, plan);
  $("bench-text").textContent = device?.benchText || "Disconnect the board from the car before flashing.";

  const needsDetection = device?.strictMatch && !connected;
  const canFlash = !!plan && canConnect && !state.busy && !mismatch && !needsDetection;
  $("btn-flash").disabled = !canFlash;
  $("step-flash").classList.toggle("ready", canFlash);
  $("flash-hint").classList.toggle("note-warn", mismatch);
  $("flash-hint").textContent = mismatch
    ? "This model doesn’t match the detected board. Change device or connect again to check another board."
    : canFlash
    ? "Review the selected firmware, then choose Update or Fresh install. Nothing is written until you confirm."
    : !("serial" in navigator)
      ? "Flashing needs Chrome or Edge on a computer."
      : needsDetection ? "Connect via USB first to check the board and its saved layout."
      : device && !plan ? "Nothing to flash for this device yet." : "Pick a device and a build first.";

  renderAfter();
}

// A device that takes its app over its own Wi-Fi page: the same file Update writes, to download on
// a phone, and the steps. Works in every browser, so it's all a phone gets.
let wifiShown = null;
function renderWifi(device, plan) {
  const app = device?.wifi && plan?.update.find((file) => file.what === "app");
  $("step-wifi").hidden = !app;
  if (!app || wifiShown === app.path) return;
  wifiShown = app.path;
  $("wifi-title").textContent = device.wifi.title;
  $("wifi-steps").innerHTML = device.wifi.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("");
  const link = $("wifi-download");
  link.href = app.path;
  link.download = app.path.split("/").pop();
  $("wifi-button").textContent = device.wifi.button;
  $("wifi-file").textContent = `${link.download} · ${(app.size / 1e6).toFixed(1)} MB`;
}

const FAMILY_ART = {
  shiftlight: "shift.svg",
  "r53-screen": "dash.svg",
  "r53-bridge": "bridge.svg",
  "pressure-node": "pressure.svg",
  methanol: "methanol.svg",
  "student-imsa": "student-imsa.svg",
};

function deviceImage(device) {
  if (device.art?.kind === "screen") {
    if (device.art.shape === "square") return "square.svg";
    if (device.art.shape === "rect") return "rect.svg";
    return "dash.svg";
  }
  return FAMILY_ART[device.family] || "esp32.svg";
}

function deviceArt(device) {
  // Show C3 versus S3 when the same shift light can take either module.
  if (device.family === "shiftlight" && device.art?.kind === "module") return art(device.art);
  return `<img src="${deviceImage(device)}" alt="">`;
}

function renderFamilies() {
  const buttons = $("family-buttons");
  buttons.textContent = "";
  for (const family of state.catalog.families) {
    if (!Object.keys(DEVICES).some((id) => DEVICES[id].family === family.id && visible(id))) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-family";
    button.dataset.family = family.id;
    const models = Object.keys(DEVICES).filter((id) => DEVICES[id].family === family.id && visible(id) && defaultVariant(id) === id);
    const count = models.length;
    const variantCount = count === 1 ? variantsOf(models[0]).length : 0;
    const description = variantCount > 1 ? variantCount + " variants" : count === 1 ? "1 model" : count + " models";
    const image = FAMILY_ART[family.id];
    button.innerHTML = `<span class="family-art">${image ? `<img src="${image}" alt="" width="200" height="124">` : art(family.art)}</span>
      <span class="family-name">${escapeHtml(family.name)}</span>
      <span class="family-meta">${description}<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h16m-6-6 6 6-6 6"/></svg></span>`;
    button.addEventListener("click", () => openPicker({ mode: "family", family: family.id }));
    buttons.appendChild(button);
  }
  buttons.setAttribute("aria-busy", "false");
  const about = $("about-families");
  about.textContent = "";
  for (const family of state.catalog.families) {
    if (!Object.keys(DEVICES).some((id) => DEVICES[id].family === family.id && visible(id))) continue;
    const p = document.createElement("p");
    p.innerHTML = family.about + (family.link ? ` <a href="${escapeHtml(family.link.href)}" target="_blank" rel="noopener">${escapeHtml(family.link.text)}</a>.` : "");
    about.appendChild(p);
  }
  const note = $("filter-note");
  note.hidden = !state.tag;
  if (state.tag) {
    note.innerHTML = `Showing the ${escapeHtml(tagName(state.tag))} devices. <a href="#" id="show-all">Show every device</a>`;
    $("show-all").addEventListener("click", (event) => {
      event.preventDefault();
      state.tag = null;
      history.replaceState(null, "", state.deviceId ? `#${state.deviceId}` : location.pathname + location.search);
      renderFamilies();
      render();
    });
  }
}

function tagName(tag) {
  return (state.catalog.tags && state.catalog.tags[tag]) || tag.toUpperCase();
}

function renderAfter() {
  const list = $("after-list");
  const family = state.deviceId ? familyOf(state.deviceId) : null;
  const items = family && family.after ? family.after : [
    "The board restarts into its new firmware on its own.",
    "After a fresh install it starts on its default settings; an update keeps what was saved.",
    "Pick or connect a device for its own steps.",
  ];
  const html = items.map((item) => `<li>${item}</li>`).join("");
  if (list.innerHTML !== html) list.innerHTML = html;
}

// ---------------------------------------------------------------- deep links

// #family/model picks that device, #family opens its picker, #tag (#r53) narrows the pickers.
function applyHash() {
  const hash = decodeURIComponent(location.hash.replace(/^#/, "")).trim();
  if (!hash || hash === state.deviceId) return;
  if (DEVICES[hash]) {
    choose(hash, "link");
  } else if (FAMILIES[hash]) {
    openPicker({ mode: "family", family: hash });
  } else if (Object.values(DEVICES).some((device) => (device.tags || []).includes(hash))) {
    state.tag = hash;
    renderFamilies();
    render();
  } else {
    showDeviceError(`The link names "${hash}", which isn't a device this page knows. Pick it below or press Connect.`);
  }
}

// ---------------------------------------------------------------- helpers

function messageOf(err) {
  return (err && err.message) || String(err);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function art(spec) {
  if (!spec) return "";
  switch (spec.kind) {
    case "module": return moduleArt(spec.label, spec.color);
    case "screen": return `<img src="${deviceImage({ art: spec })}" alt="">`;
    case "node": return '<img src="pressure.svg" alt="">';
    case "strip": return '<img src="shift.svg" alt="">';
    default: return "";
  }
}

// A plain drawing of a small castellated module: USB-C at the top, pads down both edges, the
// chip in the middle. Not a photo and not anyone's artwork.
function moduleArt(label, pcb) {
  const pads = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
    const y = 34 + i * 8;
    return `<rect x="30" y="${y}" width="6" height="4" rx="1" fill="#d4a017"/>
      <rect x="84" y="${y}" width="6" height="4" rx="1" fill="#d4a017"/>`;
  }).join("");
  return `<svg viewBox="0 0 120 110" role="img" aria-label="${escapeHtml(label)} module">
    <rect x="30" y="18" width="60" height="84" rx="5" fill="${escapeHtml(pcb)}" stroke="#4b5563" stroke-width="1.5"/>
    <rect x="48" y="8" width="24" height="16" rx="4" fill="#9ca3af"/>
    ${pads}
    <rect x="46" y="48" width="28" height="28" rx="2" fill="#0b0f14" stroke="#374151"/>
    <text x="60" y="67" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="12" font-weight="500" fill="#FFB000">${escapeHtml(label)}</text>
    <rect x="42" y="84" width="10" height="6" rx="1.5" fill="#e5e7eb"/>
    <rect x="68" y="84" width="10" height="6" rx="1.5" fill="#e5e7eb"/>
  </svg>`;
}

// ---------------------------------------------------------------- wire up

function showGuide(id) {
  const detail = $(id);
  detail.open = true;
  detail.querySelector("summary").focus({ preventScroll: true });
  detail.scrollIntoView({ block: "start" });
}

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("theme").setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
}

async function init() {
  setTheme(document.documentElement.dataset.theme === "dark");
  $("theme").addEventListener("click", () => {
    setTheme(document.documentElement.dataset.theme !== "dark");
    try { localStorage.setItem("flasher-theme", document.documentElement.dataset.theme); } catch {}
  });
  $("setup-link").addEventListener("click", () => showGuide("setup"));
  $("help-link").addEventListener("click", () => showGuide("troubleshooting"));
  $("change-device").addEventListener("click", () => {
    $("device-title").focus({ preventScroll: true });
    $("device-title").scrollIntoView({ block: "start" });
  });
  $("device-search").addEventListener("input", filterDevices);
  document.querySelector(".skip").addEventListener("click", (event) => {
    event.preventDefault();
    $("device-title").focus();
  });
  if (!("serial" in navigator)) {
    $("no-serial").hidden = false;
    // On a phone the download is the one thing here that works, so it goes first.
    $("release-panel").prepend($("step-wifi"));
    $("device-hint").querySelector("h1").textContent = "Find your firmware";
    $("device-hint").querySelector("p").textContent = "Choose your device to check the latest version, release notes and hardware options.";
  }
  if ("serial" in navigator) navigator.serial.addEventListener("disconnect", onSerialDisconnect);
  $("btn-connect").addEventListener("click", connectAndDetect);
  $("btn-manual").addEventListener("click", () => openPicker({ mode: "hand" }));
  $("release-select").addEventListener("change", () => {
    state.release = releasesFor(state.deviceId)[Number($("release-select").value)] || null;
    render();
  });
  $("btn-flash").addEventListener("click", openFlashDialog);
  $("btn-start").addEventListener("click", () => startFlash(false));
  $("btn-next").addEventListener("click", () => startFlash(true));
  $("btn-hub-screen").addEventListener("click", () => {
    if (state.busy) return;
    $("flash-dialog").close();
    state.portInfo = null;
    choose("instructor-hub/screen", "link");
  });
  $("flash-choices").addEventListener("change", syncStartButton);
  // The flash dialog stays open while busy: closing it mid-write would hide the only progress
  // there is.
  document.querySelectorAll("dialog [data-close]").forEach((button) => {
    button.addEventListener("click", () => {
      const dialog = button.closest("dialog");
      if (dialog.id === "flash-dialog" && state.busy) return;
      dialog.close();
    });
  });
  $("flash-dialog").addEventListener("cancel", (event) => { if (state.busy) event.preventDefault(); });
  // Nothing should still hold the port once the dialog closes, but if it does, hand the board
  // back rather than leave it in the bootloader.
  $("flash-dialog").addEventListener("close", () => { if (!state.busy) releaseBoard(); });
  // Best effort on the way out: the page may be gone before the reset lands. Never mid-write,
  // where a reset would boot a half-written image.
  window.addEventListener("pagehide", () => { if (!state.writing) releaseBoard(); });
  render();
  if (!(await loadData())) return;
  renderFamilies();
  window.addEventListener("hashchange", applyHash);
  applyHash();
  render();
}

init();
