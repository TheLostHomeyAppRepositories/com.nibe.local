// Run in a separate process against an isolated, compiled Homey package.
// Only the Homey host and the inventory response are simulated.
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

assert.ok(process.argv[2], 'Supply the directory containing the isolated Homey package');
const root = fs.realpathSync(process.argv[2]);
const load = Module.createRequire(path.join(root, 'app.js'));
const manifest = load('./app.json');
const pkg = load('./package.json');
assert.equal(manifest.version, pkg.version);
assert.equal(manifest.id, pkg.name);
for (const name of ['dev', 'test', 'tasks', '.github', '.git', 'env.json', 'app.ts'])
    assert.ok(!fs.existsSync(path.join(root, name)), 'Unexpected package entry ' + name);
for (const dep of Object.keys(pkg.dependencies))
    assert.ok(load.resolve(dep).startsWith(path.join(root, 'node_modules') + path.sep),
        'Runtime dependency must come from the isolated package: ' + dep);

// A pump or cloud connection during startup with no devices and no consent is a failure.
require('node:net').Socket.prototype.connect = () => assert.fail('Unexpected network request');
const {HomeyAPI} = load('homey-api');
assert.equal(typeof HomeyAPI.createAppAPI, 'function');
HomeyAPI.createAppAPI = async () => ({
    devices: {getDevices: async () => ({})},
    apps: {getApp: async () => ({origin: 'store'})}
});

const settings = new EventEmitter();
const store = new Map();
settings.get = key => store.get(key);
settings.set = (key, value) => { store.set(key, value); settings.emit('set', key); };
const registered = new Set();
const card = kind => id => {
    const spec = manifest.flow[kind].find(entry => entry.id === id);
    assert.ok(spec, 'Unknown ' + kind + ' card ' + id);
    return {
        registerArgumentAutocompleteListener(name, fn) {
            assert.ok(spec.args?.some(arg => arg.name === name), 'Unknown argument ' + id + '.' + name);
            assert.equal(typeof fn, 'function');
            return this;
        },
        registerRunListener(fn) {
            assert.equal(typeof fn, 'function');
            const key = kind + '/' + id;
            assert.ok(!registered.has(key), 'Duplicate listener for ' + key);
            registered.add(key);
            return this;
        }
    };
};
const widgets = new Set();
const started = {};
let allStarted;
const ready = new Promise(resolve => { allStarted = resolve; });
const homey = {ready: () => ready, dashboards: {getWidget(id) {
    return {registerSettingAutocompleteListener(name, fn) {
        assert.equal(name, 'device');
        assert.equal(typeof fn, 'function');
        assert.ok(!widgets.has(id));
        widgets.add(id);
    }};
}}, settings, manifest, drivers: {getDrivers: () => started},
    setInterval: () => Symbol(), clearInterval() {}, setTimeout: () => Symbol(), clearTimeout() {},
    clock: {getTimezone: () => 'Europe/Stockholm'}, __: key => key,
    i18n: {getLanguage: () => 'en'}, flow: {
    createToken: async () => ({setValue: async () => {}}),
    getActionCard: card('actions'), getConditionCard: card('conditions'), getDeviceTriggerCard: card('triggers')
}};
const errors = [];
class Host {
    constructor() { this.homey = homey; }
    log() {}
    error(...args) { errors.push(args.map(String).join(' ')); }
}
const sdk = {App: class extends Host {}, Device: class extends Host {},
    Driver: class extends Host { getDevices() { return []; } async ready() {} }};
const original = Module._load;
Module._load = function (id, ...args) {
    return id === 'homey' ? sdk : original.call(this, id, ...args);
};

async function smoke() {
    const App = load('./app.js');
    const app = new App();
    assert.ok(app instanceof sdk.App);
    await app.onInit();
    assert.deepEqual([...widgets], Object.keys(manifest.widgets));
    const drivers = [];
    for (const {id} of manifest.drivers) {
        const Driver = load('./drivers/' + id + '/driver.js');
        const Device = load('./drivers/' + id + '/device.js');
        const driver = new Driver();
        assert.ok(driver instanceof sdk.Driver);
        assert.ok(new Device() instanceof sdk.Device);
        drivers.push(driver);
        await driver.onInit?.();
        started[id] = driver;
    }
    allStarted();
    // Triggers without filters can fire without a run listener.
    for (const kind of ['actions', 'conditions'])
        for (const spec of manifest.flow[kind])
            assert.ok(registered.has(kind + '/' + spec.id), 'Missing listener for ' + spec.id);
    await new Promise(resolve => setImmediate(resolve));
    // With no device the release announcement is used up without a message.
    const {CURRENT_ANNOUNCEMENT} = load('./lib/release-announcements.js');
    if (CURRENT_ANNOUNCEMENT) assert.ok(store.get('releaseAnnouncementsHandled')?.includes(CURRENT_ANNOUNCEMENT.id));
    for (const driver of drivers) await driver.onUninit?.();
    await app.onUninit();
    assert.deepEqual(errors, []);
    console.log('Compiled app started and stopped on', process.version, 'with', drivers.length,
        'drivers and', registered.size, 'Flow listeners');
}

smoke().catch(error => { console.error(error); process.exitCode = 1; });
