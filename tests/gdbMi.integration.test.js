const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const Module = require('node:module');
const net = require('node:net');
const { test } = require('node:test');

const vscodeMock = {
    workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    debug: {}
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
        return vscodeMock;
    }
    return originalLoad.call(this, request, parent, isMain);
};
const { GdbMiClient, parseGdbMiThreads } = require('../out/debugBackend');
Module._load = originalLoad;

const qemuPath = process.env.QEMU_SYSTEM_ARM;
const gdbPath = process.env.GDB_EXECUTABLE;

test('parses multiple execution contexts reported by GDB/MI', () => {
    assert.deepEqual(
        parseGdbMiThreads(
            '7^done,threads=[{id="1",target-id="Core 0",frame={level="0",args=[]}},{id="2",target-id="Core 1"}],current-thread-id="1"'
        ),
        [
            { id: '1', name: 'Core 0' },
            { id: '2', name: 'Core 1' }
        ]
    );
});

test('QEMU GDB remote supports persistent, batched and endian-aware memory access', {
    skip: !qemuPath || !gdbPath
}, async () => {
    const portServer = net.createServer();
    await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
    const port = portServer.address().port;
    await new Promise(resolve => portServer.close(resolve));

    const qemu = spawn(qemuPath, [
        '-M', 'mps2-an385',
        '-S',
        '-gdb', `tcp:127.0.0.1:${port}`,
        '-display', 'none',
        '-monitor', 'none',
        '-serial', 'none'
    ], { windowsHide: true, shell: false });
    let qemuError = '';
    qemu.stdout.on('data', data => qemuError += data.toString());
    qemu.stderr.on('data', data => qemuError += data.toString());
    const client = new GdbMiClient(gdbPath, '127.0.0.1', port);

    try {
        await waitForPort(port, qemu, () => qemuError);
        await client.connect();
        const threads = await client.getThreads();
        if (threads.length > 0) {
            await client.selectThread(threads[0].id);
        }
        await client.write(0x20000000n, 0x1234ABCDn, 4, 'little');
        await client.write(0x20000004n, 0xA1B2C3D4n, 4, 'big');

        assert.deepEqual(await client.readMany([
            { address: 0x20000000n, width: 4, endianness: 'little' },
            { address: 0x20000004n, width: 4, endianness: 'big' }
        ]), [0x1234ABCDn, 0xA1B2C3D4n]);
    } finally {
        client.dispose();
        qemu.kill();
        await new Promise(resolve => {
            if (qemu.exitCode !== null) {
                resolve();
            } else {
                qemu.once('exit', resolve);
                setTimeout(resolve, 2000);
            }
        });
    }
});

test('selects execution contexts exposed by a two-CPU QEMU target', {
    skip: !qemuPath || !gdbPath
}, async () => {
    const portServer = net.createServer();
    await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve));
    const port = portServer.address().port;
    await new Promise(resolve => portServer.close(resolve));

    const qemu = spawn(qemuPath, [
        '-M', 'virt',
        '-cpu', 'cortex-a15',
        '-smp', '2',
        '-S',
        '-gdb', `tcp:127.0.0.1:${port}`,
        '-display', 'none',
        '-monitor', 'none',
        '-serial', 'none'
    ], { windowsHide: true, shell: false });
    let qemuError = '';
    qemu.stdout.on('data', data => qemuError += data.toString());
    qemu.stderr.on('data', data => qemuError += data.toString());
    const client = new GdbMiClient(gdbPath, '127.0.0.1', port);

    try {
        await waitForPort(port, qemu, () => qemuError);
        await client.connect();
        const contexts = await client.getThreads();
        assert.ok(contexts.length >= 2, 'QEMU should report both CPU contexts');
        await client.selectThread(contexts.find(context => context.id !== contexts[0].id).id);
        await client.selectThread(contexts[0].id);
    } finally {
        client.dispose();
        qemu.kill();
        await new Promise(resolve => {
            if (qemu.exitCode !== null) {
                resolve();
            } else {
                qemu.once('exit', resolve);
                setTimeout(resolve, 2000);
            }
        });
    }
});

function waitForPort(port, child, getOutput) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const attempt = () => {
            if (child.exitCode !== null) {
                reject(new Error(`QEMU exited early: ${getOutput()}`));
                return;
            }
            const socket = net.createConnection({ host: '127.0.0.1', port });
            socket.once('connect', () => {
                socket.destroy();
                resolve();
            });
            socket.once('error', () => {
                socket.destroy();
                if (Date.now() - startedAt > 10000) {
                    reject(new Error(`QEMU GDB server did not start: ${getOutput()}`));
                } else {
                    setTimeout(attempt, 100);
                }
            });
        };
        attempt();
    });
}
