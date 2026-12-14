const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

class EventEmitter {
    constructor() {
        this.event = () => ({ dispose() {} });
    }

    fire() {}
    dispose() {}
}

const vscodeMock = {
    EventEmitter,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    TreeItem: class TreeItem {},
    ThemeIcon: class ThemeIcon {},
    workspace: {
        fs: {
            readFile: uri => fs.promises.readFile(uri.fsPath),
            writeFile: (uri, content) => fs.promises.writeFile(uri.fsPath, content)
        }
    },
    window: { showInformationMessage() {} }
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
        return vscodeMock;
    }
    return originalLoad.call(this, request, parent, isMain);
};
const { SvdTreeProvider } = require('../out/svdProvider');
Module._load = originalLoad;

function createContext(storagePath = path.join(__dirname, 'storage')) {
    const values = new Map();
    return {
        extensionUri: { fsPath: path.join(__dirname, '..') },
        globalStorageUri: { fsPath: storagePath },
        globalState: {
            get: (key, fallback) => values.has(key) ? values.get(key) : fallback,
            update: async (key, value) => values.set(key, value)
        }
    };
}

async function getAllRegisters(provider) {
    const devices = await provider.getChildren();
    const registers = [];
    for (const device of devices) {
        for (const peripheral of await provider.getChildren(device)) {
            registers.push(...await provider.getChildren(peripheral));
        }
    }
    return registers;
}

test('loads bundled CMSIS-SVD and custom XML with absolute register addresses', async () => {
    const provider = new SvdTreeProvider(createContext());
    const devices = await provider.getChildren();
    assert.deepEqual(
        devices.map(device => device.label).sort(),
        ['HeavyMCU', 'STM32F401', 'TESTMCU']
    );

    const registers = await getAllRegisters(provider);
    const outputData = registers.find(register => register.id === 'register:STM32F401/GPIOA/ODR');
    const inputData = registers.find(register => register.id === 'register:STM32F401/GPIOA/IDR');
    assert.equal(outputData.address, '0x48000014');
    assert.equal(inputData.address, '0x48000010');

    const cmsisRegister = registers.find(register => register.id === 'register:TESTMCU/GPIOA/ODR');
    assert.equal(cmsisRegister.address, '0x40020000');
    assert.equal(cmsisRegister.children[0].label, 'OD0');
    provider.dispose();
});

test('flattens CMSIS-SVD clusters while applying both cluster and register offsets', async () => {
    const provider = new SvdTreeProvider(createContext());
    const registers = await getAllRegisters(provider);
    const clustered = registers.find(register => register.id === 'register:HeavyMCU/GPIOA/REG_4_0');
    assert.equal(clustered.address, '0x40000200');
    assert.equal(clustered.size, 32);
    const mode = registers.find(register => register.id === 'register:HeavyMCU/GPIOA/REG_0')
        .children.find(field => field.label === 'MODE');
    assert.deepEqual(mode.enumValues.map(entry => [entry.name, entry.value]), [
        ['OFF', 0n],
        ['ON', 1n]
    ]);
    provider.dispose();
});

test('expands CMSIS-SVD dimensions and inherits peripheral and register derivedFrom definitions', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-register-derived-'));
    try {
        const file = path.join(directory, 'derived.svd');
        fs.writeFileSync(file, `<?xml version="1.0"?>
<device>
  <name>ARRAY_DEVICE</name>
  <peripherals>
    <peripheral><name>BASE</name><baseAddress>0x40000000</baseAddress>
      <registers>
        <register><name>CHANNEL%s</name><dim>3</dim><dimIncrement>0x4</dimIncrement>
          <dimIndex>1-3</dimIndex><addressOffset>0x0</addressOffset><size>32</size>
          <access>read-write</access>
          <fields><field><name>BIT%s</name><dim>2</dim><dimIncrement>1</dimIncrement>
            <dimIndex>A,B</dimIndex><bitOffset>0</bitOffset><bitWidth>1</bitWidth>
          </field></fields>
        </register>
        <register derivedFrom="CHANNEL1"><name>ALIAS</name><addressOffset>0x20</addressOffset>
          <alternateRegister>CHANNEL2</alternateRegister>
        </register>
      </registers>
    </peripheral>
    <peripheral derivedFrom="BASE"><name>CLONE</name><baseAddress>0x50000000</baseAddress></peripheral>
    <peripheral><name>OTHER</name><baseAddress>0x60000000</baseAddress>
      <registers><register><name>REGX</name><addressOffset>0x0</addressOffset><size>16</size>
        <fields><field><name>ENABLE</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
      </register></registers>
    </peripheral>
    <peripheral><name>LOCAL</name><baseAddress>0x70000000</baseAddress>
      <registers><register derivedFrom="OTHER.REGX"><name>INHERITED</name><addressOffset>0x4</addressOffset>
        <fields><field derivedFrom="OTHER.REGX.ENABLE"><name>COPY</name></field></fields>
      </register></registers>
    </peripheral>
  </peripherals>
</device>`);
        const provider = new SvdTreeProvider(createContext());
        await provider.loadSvdFile(file);
        const registers = await getAllRegisters(provider);
        const channel3 = registers.find(item => item.id === 'register:ARRAY_DEVICE/BASE/CHANNEL3');
        assert.equal(channel3.address, '0x40000008');
        assert.deepEqual(channel3.children.map(field => [field.label, field.bitOffset]), [
            ['BITA', 0],
            ['BITB', 1]
        ]);
        const alias = registers.find(item => item.id === 'register:ARRAY_DEVICE/BASE/ALIAS');
        assert.equal(alias.address, '0x40000020');
        assert.equal(alias.children.length, 2);
        assert.equal(alias.alternateRegister, 'CHANNEL2');
        const inherited = registers.find(item => item.id === 'register:ARRAY_DEVICE/CLONE/CHANNEL2');
        assert.equal(inherited.address, '0x50000004');
        assert.equal(inherited.children.length, 2);
        const external = registers.find(item => item.id === 'register:ARRAY_DEVICE/LOCAL/INHERITED');
        assert.equal(external.address, '0x70000004');
        assert.equal(external.size, 16);
        assert.deepEqual(external.children.map(field => [field.label, field.bitOffset, field.bitWidth]), [
            ['ENABLE', 0, 1],
            ['COPY', 0, 1]
        ]);
        provider.dispose();
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('reads registers at their byte width and records field values and favorites', async () => {
    const context = createContext();
    const provider = new SvdTreeProvider(context);
    const registers = await getAllRegisters(provider);
    const register = registers.find(item => item.id === 'register:HeavyMCU/GPIOA/REG_0');
    const enable = register.children.find(field => field.label === 'ENABLE');
    let readWidth;
    provider.setBackend({
        name: 'test',
        read: async (_address, width) => {
            readWidth = width;
            return 1n;
        },
        write: async () => {},
        dispose: () => {}
    });

    await provider.readRegisterValues([register]);
    assert.equal(readWidth, 4);
    assert.equal(register.liveValue, 1n);
    assert.equal(enable.liveValue, 1n);
    assert.equal((await provider.getHistory(enable)).length, 1);

    await provider.toggleFavorite(register);
    assert.deepEqual(await provider.getFavoriteRegisters(), [register]);
    provider.dispose();
});

test('filters the tree, tracks recent registers, and compares snapshots by changed bits', async () => {
    const provider = new SvdTreeProvider(createContext());
    let value = 1n;
    provider.setBackend({
        name: 'test',
        read: async () => value,
        write: async () => {},
        dispose: () => {}
    });

    provider.setFilter({
        deviceId: 'device:HeavyMCU',
        peripheralId: 'peripheral:HeavyMCU/GPIOA',
        query: 'REG_0'
    });
    const devices = await provider.getChildren();
    assert.deepEqual(devices.map(item => item.label), ['HeavyMCU']);
    const peripherals = await provider.getChildren(devices[0]);
    assert.deepEqual(peripherals.map(item => item.label), ['GPIOA']);
    const filteredRegisters = await provider.getChildren(peripherals[0]);
    assert.deepEqual(filteredRegisters.map(item => item.label), ['REG_0']);
    provider.clearFilter();

    const register = (await provider.findRegisters())
        .find(item => item.id === 'register:HeavyMCU/GPIOA/REG_0');
    await provider.captureSnapshot('before');
    value = 3n;
    await provider.readRegisterValues([register]);
    assert.ok((await provider.getRecentRegisters()).some(item => item.id === register.id));
    const snapshots = await provider.getSnapshots();
    const changes = await provider.compareSnapshot(snapshots[0].id);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].register.id, register.id);
    assert.equal(changes[0].changedMask, 2n);
    provider.dispose();
});

test('compares, exports, and imports saved snapshots', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-register-snapshots-'));
    const provider = new SvdTreeProvider(createContext());
    const importedProvider = new SvdTreeProvider(createContext());
    let value = 5n;
    provider.setBackend({
        name: 'test',
        read: async () => value,
        write: async () => {},
        dispose: () => {}
    });
    try {
        const before = await provider.captureSnapshot('baseline');
        value = 9n;
        const after = await provider.captureSnapshot('after');
        const changes = await provider.compareSnapshots(before.id, after.id);
        assert.ok(changes.length > 0);
        assert.ok(changes.every(change => change.changedMask === 12n));

        const uri = { fsPath: path.join(directory, 'snapshot.json') };
        await provider.exportSnapshot(before.id, uri);
        const imported = await importedProvider.importSnapshot(uri);
        assert.equal(imported.name, before.name);
        assert.deepEqual(imported.values, before.values);
    } finally {
        provider.dispose();
        importedProvider.dispose();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('inherits read-only SVD access through device, peripheral, register, and field levels', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-register-test-'));
    try {
        const file = path.join(directory, 'readonly.svd');
        fs.writeFileSync(file, `<?xml version="1.0"?>
<device>
  <name>ReadOnlyDevice</name><access>read-only</access>
  <cpu><endian>big</endian></cpu>
  <peripherals><peripheral><name>PERIPH</name><baseAddress>0x1000</baseAddress>
    <registers><register><name>REG</name><addressOffset>0</addressOffset>
      <readAction>clear</readAction><modifiedWriteValues>oneToClear</modifiedWriteValues>
      <fields><field><name>FIELD</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields>
    </register>
    <register><name>SAFE</name><addressOffset>4</addressOffset></register>
    <register><name>WRITE_ONLY</name><addressOffset>8</addressOffset><access>write-only</access></register>
    </registers>
  </peripheral></peripherals>
</device>`);
        const provider = new SvdTreeProvider(createContext());
        await provider.loadSvdFile(file);
        const register = (await getAllRegisters(provider))
            .find(item => item.id === 'register:ReadOnlyDevice/PERIPH/REG');
        assert.equal(register.access, 'read-only');
        assert.equal(register.endianness, 'big');
        assert.equal(register.readAction, 'clear');
        assert.equal(register.modifiedWriteValues, 'oneToClear');
        assert.equal(register.children[0].access, 'read-only');
        assert.equal(register.children[0].readAction, 'clear');
        assert.equal(provider.isSafeToAutoRead(register), false);
        const safeRegister = (await getAllRegisters(provider))
            .find(item => item.id === 'register:ReadOnlyDevice/PERIPH/SAFE');
        assert.equal(provider.isSafeToAutoRead(safeRegister), true);
        const writeOnly = (await getAllRegisters(provider))
            .find(item => item.id === 'register:ReadOnlyDevice/PERIPH/WRITE_ONLY');
        assert.equal(provider.isSafeToAutoRead(writeOnly), false);
        provider.dispose();
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

if (process.env.TEST_SVD_FILE) {
    test('parses an external vendor SVD fixture', async () => {
        const provider = new SvdTreeProvider(createContext());
        await provider.loadSvdFile(process.env.TEST_SVD_FILE);
        assert.ok((await provider.findRegisters()).length > 0);
        provider.dispose();
    });
}

if (process.env.TEST_LIVE_SVD_CATALOG === '1') {
    test('catalog includes source and per-vendor license metadata', async () => {
        const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-register-catalog-'));
        const provider = new SvdTreeProvider(createContext(storagePath));
        try {
            const catalog = await provider.getLicensedCatalog();
            const stm32f401 = catalog.find(entry =>
                entry.vendor === 'STMicro' && entry.fileName === 'STM32F401.svd');
            assert.ok(stm32f401);
            assert.match(stm32f401.licenseUrl, /License\.html$/i);
            assert.match(stm32f401.sourceUrl, /c65f8551e57c770344d229dcaa0bf838fa29aff4/);
            assert.match(stm32f401.downloadUrl, /^https:\/\/raw\.githubusercontent\.com\//);
            await provider.downloadCatalogSvd(stm32f401);
            const device = (await provider.getDevices()).find(item => item.label === 'STM32F401');
            assert.match(device.tooltip, /License copy:/);
            assert.ok(fs.readdirSync(storagePath).some(file => file.endsWith('.svd')));
            assert.ok(fs.readdirSync(storagePath).some(file => file.endsWith('.html')));
        } finally {
            provider.dispose();
            fs.rmSync(storagePath, { recursive: true, force: true });
        }
    });
}
