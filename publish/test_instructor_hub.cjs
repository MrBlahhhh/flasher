// Exercise the real page and downloads with fake Web Serial and memory-backed chips.
// npm install --prefix /tmp/hub-test jsdom@26
// NODE_PATH=/tmp/hub-test/node_modules node publish/test_instructor_hub.cjs docs
const { JSDOM } = require("jsdom");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createHash, webcrypto } = require("node:crypto");
const path = require("node:path");
const dir = path.resolve(process.argv[2] || "docs");
const read = name => readFileSync(path.join(dir, name));
const gateway = "instructor-hub/gateway", screen = "instructor-hub/screen";
const md5 = data => createHash("md5").update(data).digest("hex");
const site = new JSDOM(read("index.html").toString(), {
  url: "https://example.test/flasher/#" + gateway, runScripts: "outside-only"
});
const {window:w} = site;
const $ = id => w.document.getElementById(id);
w.scrollTo = () => {};
w.HTMLDialogElement.prototype.showModal = function() {this.open=true;};
w.HTMLDialogElement.prototype.close = function() {this.open=false;};
w.confirm = () => true;
Object.defineProperty(w, "crypto", { value:webcrypto });
let corrupt = false;
w.fetch = async filename => {
  const data = read(filename);
  if (corrupt && filename.endsWith(".bin")) data[0] ^= 1;
  return { ok:true, json:async()=>JSON.parse(data), arrayBuffer:async()=>Uint8Array.from(data).buffer };
};
const manifest = JSON.parse(read("releases.json"));
const hub = manifest.releases.find(r => r.series === "instructor-hub");
assert.deepEqual(Object.keys(hub.boards).sort(), [gateway, screen]);
for(const entry of Object.values(hub.boards)) {
  assert.equal(entry.verified, false);
  assert.equal(entry.benchOnly, true);
  assert.equal(entry.version, String(hub.build));
}
let active;
function port(name, mb, mac, features = [" BT", " Dual Core"]) {
  const flash = Buffer.alloc(mb * 1024 * 1024, 255);
  const writes = [];
  return {
    flash, writes, erased: false, mac, name, features,
    getInfo: () => ({usbVendorId:0x10c4, usbProductId:0xea60}),
    addEventListener(){}, removeEventListener(){},
    seed(id) {
      const entry = manifest.releases.find(r=>r.boards[id]).boards[id];
      for(const f of entry.fresh) read(f.path).copy(flash, Number(f.offset));
      return this;
    }
  };
}
w.navigator.serial = {addEventListener(){},getPorts:async()=>[active],requestPort:async()=>active};
w.fakeSerial = {
  CustomReset:class {async reset(){}},
  Transport:class {constructor(port){this.port=port;} async disconnect(){}},
  ESPLoader:class {
    constructor({transport}) {
      const board=this.board=transport.port;
      this.chip={ CHIP_NAME:board.name,readMac:async()=>board.mac,getChipFeatures:async()=>board.features };
    }
    async main(){}
    async detectFlashSize(){return (this.board.flash.length>>20)+"MB";}
    async flashMd5sum(start,size){return md5(this.board.flash.subarray(start,start+size));}
    async eraseFlash(){this.board.erased=true;this.board.flash.fill(255);}
    async writeFlash({fileArray, calculateMD5Hash, reportProgress}){
      for(const [i, {address,data}] of fileArray.entries()) {
        this.board.writes.push(address);
        this.board.flash.set(data,address);
        if(this.board.damage && address===0x10000) this.board.flash[address] ^= 1;
        reportProgress(i,data.length,data.length);
        if(calculateMD5Hash) assert.equal(await this.flashMd5sum(address,data.length),calculateMD5Hash(data));
      }
    }
  }
};
// Keep all device selection, download, flashing, checks and state transitions from the deployed page.
w.eval(read("flasher.js").toString().replace(/init\(\);\s*$/, `
  esptoolModule=window.fakeSerial;
  window.api={state,choose,connectAndDetect,startFlash,openFlashDialog,init};
`));
const api=w.api;
const esp = mac => port("ESP32",4,mac);
const c6 = mac => port("ESP32-C6",16,mac,[]);
const show = id => api.choose(id,"link");
async function connect(board){active=board; await api.connectAndDetect();}
async function run(){
  await api.init();
  assert.equal(api.state.deviceId,gateway);
  assert.equal($("bench-banner").hidden,false);
  assert.match($("bench-banner").textContent,/Bench use only/);
  assert.equal($("btn-flash").disabled,true);
  assert.ok(w.document.querySelector('[data-family="instructor-hub"]'));
  for(const board of [port("ESP32",4,"solo",[" BT"," Single Core"]),port("ESP32",4,"wifi",[" Dual Core"]),port("ESP32",16,"imsa"),port("ESP32",2,"small"),c6("wrong")]){
    await connect(board);
    api.choose(gateway,"hand");
    assert.equal($("btn-flash").disabled,true);
    await api.startFlash();
    assert.equal(board.erased,false);
    assert.deepEqual(board.writes,[]);
    if($("device-dialog").open) $("device-dialog").close();
  }
  show(gateway);
  const first=esp("a");
  await connect(first);
  assert.equal($("btn-flash").disabled,false);
  api.openFlashDialog();
  assert.equal(w.document.querySelector("input:checked").value,"fresh");
  corrupt=true;
  await api.startFlash();
  assert.equal(first.erased,false);
  assert.match($("result").textContent,/checksum/);
  corrupt=false;
  active=esp("swapped");
  await api.startFlash();
  assert.equal(active.erased,false);
  assert.match($("result").textContent,/isn't the one/);
  $("flash-dialog").close();
  await connect(first);
  api.openFlashDialog();
  await api.startFlash();
  assert.equal(first.erased,true);
  assert.deepEqual(first.writes,[0x1000,0x8000,0x9000,0x10000]);
  assert.equal($("btn-next").hidden,false);
  await api.startFlash(true);
  assert.match($("result").textContent,/already verified/);
  assert.equal(first.writes.length,4);
  const second=active=esp("b");
  w.confirm=()=>false;
  await api.startFlash(true);
  assert.equal(second.erased,false);
  w.confirm=()=>true;
  await api.startFlash(true);
  assert.deepEqual(second.writes,first.writes);
  assert.equal($("btn-hub-screen").hidden,false);
  assert.equal($("btn-next").hidden,true);
  $("btn-hub-screen").click();
  assert.equal(api.state.deviceId,screen);
  assert.equal($("btn-flash").disabled,true);
  const panel=c6("c");
  await connect(panel);
  api.openFlashDialog();
  await api.startFlash();
  assert.deepEqual(panel.writes,[0,0x8000,0x9000,0x10000]);
  assert.equal($("btn-next").hidden,true);
  $("flash-dialog").close();
  for(const [id,board] of [[gateway,first],[screen,panel]]){
    board.erased=false;
    board.writes.length=0;
    const nvs=Number(hub.boards[id].partitions.nvs);
    board.flash[nvs]=42;
    board.flash[0x9000]=1;
    show(id);
    await connect(board);
    api.openFlashDialog();
    assert.equal(w.document.querySelector("input:checked").value,"update");
    board.damage=true;
    await api.startFlash();
    assert.deepEqual(board.writes,[0x10000]);
    assert.equal(board.flash[0x9000],1);
    board.damage=false;
    board.writes.length=0;
    await api.startFlash();
    assert.deepEqual(board.writes,[0x10000,0x9000]);
    assert.equal(board.erased,false);
    assert.equal(board.flash[nvs],42);
    assert.equal(board.flash[0x9000],255);
    $("flash-dialog").close();
  }
  show(null);
  await connect(c6("unknown"));
  assert.equal(api.state.deviceId,null);
  assert.equal($("device-dialog").open,true);
  assert.match($("device-groups").textContent,/R53/);
  assert.match($("device-groups").textContent,/Hub screen/);
  $("device-dialog").close();
  show(null);
  await connect(esp("generic"));
  assert.equal(api.state.deviceId,null);
  assert.equal($("device-dialog").open,true);
  $("device-dialog").close();
  const r53="r53-screen/amoled216c6";
  show(screen);
  await connect(c6("dash").seed(r53));
  assert.equal(api.state.chip.running.deviceId,r53);
  api.openFlashDialog();
  assert.equal(w.document.querySelector("input[value=update]").disabled,true);
  $("flash-dialog").close();
  show(r53);
  assert.equal($("bench-banner").hidden,true);
  console.log("Passed: hub picker, bench badge, incompatible chips, corruption, swaps, duplicate gateway, cancellation, two gateways then screen, selector ordering, NVS, R53 separation.");
}
run().catch(err=>{console.error(err);console.error($("result").textContent);process.exitCode=1;}).finally(()=>w.close());
