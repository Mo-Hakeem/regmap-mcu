import * as vscode from 'vscode';
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import * as net from 'net';

export interface DebugMemoryBackend {
    readonly name: string;
    read(address: bigint, width: number, endianness?: MemoryEndianness): Promise<bigint>;
    readMany?(requests: readonly MemoryReadRequest[]): Promise<bigint[]>;
    write(address: bigint, value: bigint, width: number, endianness?: MemoryEndianness): Promise<void>;
    getExecutionContexts?(): Promise<DebugExecutionContext[]>;
    selectExecutionContext?(id: string): Promise<void>;
    dispose(): void;
}

export interface DebugExecutionContext {
    id: string;
    name: string;
}

export type MemoryEndianness = 'little' | 'big';

export interface MemoryReadRequest {
    address: bigint;
    width: number;
    endianness?: MemoryEndianness;
}

export class DapMemoryBackend implements DebugMemoryBackend {
    readonly name = 'Debug Adapter Protocol';

    async read(address: bigint, width: number, endianness: MemoryEndianness = 'little'): Promise<bigint> {
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            throw new Error('Start and pause a debug session before reading registers.');
        }
        const response = await session.customRequest('readMemory', {
            memoryReference: `0x${address.toString(16)}`,
            count: width
        }) as { address?: string; data?: string };
        if (!response.data) {
            throw new Error('The active debug adapter did not return memory data.');
        }
        const bytes = Buffer.from(response.data, 'base64');
        if (bytes.length < width) {
            throw new Error(`The debug adapter returned ${bytes.length} of ${width} requested bytes.`);
        }
        return bytesToValue(bytes.subarray(0, width), endianness);
    }

    async readMany(requests: readonly MemoryReadRequest[]): Promise<bigint[]> {
        return Promise.all(requests.map(request =>
            this.read(request.address, request.width, request.endianness)));
    }

    async write(
        address: bigint,
        value: bigint,
        width: number,
        endianness: MemoryEndianness = 'little'
    ): Promise<void> {
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            throw new Error('Start and pause a debug session before writing registers.');
        }
        const bytes = valueToBytes(value, width, endianness);
        await session.customRequest('writeMemory', {
            memoryReference: `0x${address.toString(16)}`,
            data: bytes.toString('base64')
        });
    }

    dispose(): void {}
}

export class GdbMiClient {
    private child: ChildProcessWithoutNullStreams | undefined;
    private startPromise: Promise<void> | undefined;
    private connectionPromise: Promise<void> | undefined;
    private inputBuffer = '';
    private outputTail = '';
    private nextToken = 1;
    private readonly pending = new Map<number, {
        resolve: (result: string) => void;
        reject: (error: Error) => void;
        timer: NodeJS.Timeout;
    }>();
    private disposed = false;

    constructor(
        private readonly executable: string,
        private readonly host: string,
        private readonly port: number
    ) {}

    async connect(): Promise<void> {
        if (!this.connectionPromise) {
            this.connectionPromise = this.connectRemote().catch(error => {
                this.connectionPromise = undefined;
                throw error;
            });
        }
        await this.connectionPromise;
    }

    async read(
        address: bigint,
        width: number,
        endianness: MemoryEndianness = 'little'
    ): Promise<bigint> {
        await this.connect();
        const result = await this.execute(
            `-data-read-memory-bytes 0x${address.toString(16)} ${width}`
        );
        const match = /contents="([0-9a-f]+)"/i.exec(result);
        if (!match) {
            throw new Error(`GDB/MI returned no memory contents for 0x${address.toString(16)}.`);
        }
        const bytes = Buffer.from(match[1], 'hex');
        if (bytes.length < width) {
            throw new Error(`GDB/MI returned ${bytes.length} of ${width} requested bytes.`);
        }
        return bytesToValue(bytes.subarray(0, width), endianness);
    }

    async readMany(requests: readonly MemoryReadRequest[]): Promise<bigint[]> {
        await this.connect();
        return Promise.all(requests.map(request =>
            this.read(request.address, request.width, request.endianness)));
    }

    async write(
        address: bigint,
        value: bigint,
        width: number,
        endianness: MemoryEndianness = 'little'
    ): Promise<void> {
        await this.connect();
        const bytes = valueToBytes(value, width, endianness).toString('hex');
        await this.execute(`-data-write-memory-bytes 0x${address.toString(16)} ${bytes}`);
    }

    async getThreads(): Promise<DebugExecutionContext[]> {
        await this.connect();
        const result = await this.execute('-thread-info');
        return parseGdbMiThreads(result);
    }

    async selectThread(id: string): Promise<void> {
        if (!/^[0-9.]+$/.test(id)) {
            throw new Error('GDB returned an invalid thread identifier.');
        }
        await this.connect();
        await this.execute(`-thread-select ${id}`);
    }

    dispose(): void {
        this.disposed = true;
        this.child?.kill();
        this.child = undefined;
        this.failPending(new Error('GDB/MI connection was closed.'));
    }

    private async connectRemote(): Promise<void> {
        await this.start();
        await this.execute(`-target-select remote ${this.host}:${this.port}`);
    }

    private async start(): Promise<void> {
        if (this.startPromise) {
            await this.startPromise;
            return;
        }
        if (this.disposed) {
            throw new Error('GDB/MI connection has been disposed.');
        }
        const child = spawn(this.executable, ['--quiet', '--nx', '--interpreter=mi2'], {
            windowsHide: true,
            shell: false
        });
        this.child = child;
        child.stdout.on('data', data => this.onOutput(data.toString()));
        child.stderr.on('data', data => this.appendOutput(data.toString()));
        child.on('error', error => this.failPending(new Error(
            `Could not launch GDB (${error.message}). ${this.outputTail}`
        )));
        child.on('exit', code => {
            if (this.child === child) {
                this.child = undefined;
                this.startPromise = undefined;
                this.connectionPromise = undefined;
            }
            if (!this.disposed && code !== 0) {
                this.failPending(new Error(`GDB exited with code ${code}. ${this.outputTail}`));
            } else {
                this.failPending(new Error(`GDB exited with code ${code}.`));
            }
        });
        this.startPromise = new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
        try {
            await this.startPromise;
        } catch (error) {
            this.startPromise = undefined;
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not start GDB/MI: ${message}`);
        }
    }

    private execute(command: string): Promise<string> {
        const child = this.child;
        if (!child || this.disposed) {
            return Promise.reject(new Error('GDB/MI process is not running.'));
        }
        const token = this.nextToken++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(token);
                reject(new Error(`GDB/MI command timed out: ${command}`));
            }, 10000);
            this.pending.set(token, { resolve, reject, timer });
            child.stdin.write(`${token}${command}\n`, error => {
                if (error) {
                    const pending = this.pending.get(token);
                    if (pending) {
                        clearTimeout(pending.timer);
                        this.pending.delete(token);
                        reject(error);
                    }
                }
            });
        });
    }

    private onOutput(chunk: string): void {
        this.inputBuffer += chunk;
        let newline = this.inputBuffer.indexOf('\n');
        while (newline >= 0) {
            const line = this.inputBuffer.slice(0, newline).replace(/\r$/, '');
            this.inputBuffer = this.inputBuffer.slice(newline + 1);
            this.onLine(line);
            newline = this.inputBuffer.indexOf('\n');
        }
    }

    private onLine(line: string): void {
        const match = /^(\d+)\^(done|connected|error)(?:,(.*))?$/.exec(line);
        if (!match) {
            if (line.startsWith('&') || line.startsWith('~')) {
                this.appendOutput(line);
            }
            return;
        }
        const token = Number(match[1]);
        const pending = this.pending.get(token);
        if (!pending) {
            return;
        }
        clearTimeout(pending.timer);
        this.pending.delete(token);
        if (match[2] === 'error') {
            const message = /msg="((?:\\.|[^"])*)"/.exec(match[3] ?? '')?.[1]
                ?.replace(/\\"/g, '"').replace(/\\n/g, '\n') ?? 'GDB/MI command failed.';
            pending.reject(new Error(message));
        } else {
            pending.resolve(match[3] ?? '');
        }
    }

    private appendOutput(value: string): void {
        this.outputTail = `${this.outputTail}${value}`.slice(-4000);
    }

    private failPending(error: Error): void {
        for (const [token, pending] of this.pending) {
            clearTimeout(pending.timer);
            this.pending.delete(token);
            pending.reject(error);
        }
    }
}

export function parseGdbMiThreads(result: string): DebugExecutionContext[] {
    const threadsBlock = extractMiList(result, 'threads');
    return extractMiObjects(threadsBlock).flatMap(fields => {
        const id = /(?:^|,)id="([^"]+)"/.exec(fields)?.[1];
        if (!id) {
            return [];
        }
        const name = /(?:^|,)(?:name|details|target-id)="((?:\\.|[^"])*)"/.exec(fields)?.[1]
            ?.replace(/\\"/g, '"').replace(/\\n/g, ' ') ?? `Thread ${id}`;
        return [{ id, name }];
    });
}

function extractMiList(result: string, key: string): string {
    const marker = `${key}=[`;
    const start = result.indexOf(marker);
    if (start < 0) {
        return '';
    }
    let depth = 1;
    let inString = false;
    let escaped = false;
    const contentStart = start + marker.length;
    for (let index = contentStart; index < result.length; index++) {
        const character = result[index];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (character === '\\') {
                escaped = true;
            } else if (character === '"') {
                inString = false;
            }
            continue;
        }
        if (character === '"') {
            inString = true;
        } else if (character === '[') {
            depth++;
        } else if (character === ']' && --depth === 0) {
            return result.slice(contentStart, index);
        }
    }
    return '';
}

function extractMiObjects(list: string): string[] {
    const objects: string[] = [];
    let start = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = 0; index < list.length; index++) {
        const character = list[index];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (character === '\\') {
                escaped = true;
            } else if (character === '"') {
                inString = false;
            }
            continue;
        }
        if (character === '"') {
            inString = true;
        } else if (character === '{') {
            if (depth === 0) {
                start = index + 1;
            }
            depth++;
        } else if (character === '}' && depth > 0) {
            depth--;
            if (depth === 0 && start >= 0) {
                objects.push(list.slice(start, index));
                start = -1;
            }
        }
    }
    return objects;
}

export class OpenOcdGdbBackend implements DebugMemoryBackend {
    readonly name: string;
    private openOcd: ChildProcessWithoutNullStreams | undefined;
    private serverReady: Promise<void> | undefined;
    private gdb: GdbMiClient | undefined;
    private openOcdOutput = '';

    constructor(
        private readonly startOpenOcd = true,
        private readonly beforeConnect?: () => Promise<void>
    ) {
        this.name = startOpenOcd ? 'OpenOCD GDB (SWD/JTAG)' : 'GDB remote';
    }

    async read(
        address: bigint,
        width: number,
        endianness: MemoryEndianness = 'little'
    ): Promise<bigint> {
        await this.ensureConnected();
        return this.gdb!.read(address, width, endianness);
    }

    async readMany(requests: readonly MemoryReadRequest[]): Promise<bigint[]> {
        await this.ensureConnected();
        return this.gdb!.readMany(requests);
    }

    async write(
        address: bigint,
        value: bigint,
        width: number,
        endianness: MemoryEndianness = 'little'
    ): Promise<void> {
        await this.ensureConnected();
        await this.gdb!.write(address, value, width, endianness);
    }

    async getExecutionContexts(): Promise<DebugExecutionContext[]> {
        await this.ensureConnected();
        return this.gdb!.getThreads();
    }

    async selectExecutionContext(id: string): Promise<void> {
        await this.ensureConnected();
        await this.gdb!.selectThread(id);
    }

    dispose(): void {
        this.gdb?.dispose();
        this.gdb = undefined;
        this.openOcd?.kill();
        this.openOcd = undefined;
    }

    private get gdbExecutable(): string {
        return vscode.workspace.getConfiguration('embeddedRegisterTool')
            .get<string>('gdbExecutable', 'gdb');
    }

    private get gdbPort(): number {
        return vscode.workspace.getConfiguration('embeddedRegisterTool')
            .get<number>('gdbPort', 3333);
    }

    private get gdbHost(): string {
        return vscode.workspace.getConfiguration('embeddedRegisterTool')
            .get<string>('gdbHost', '127.0.0.1');
    }

    private get openOcdExecutable(): string {
        return vscode.workspace.getConfiguration('embeddedRegisterTool')
            .get<string>('openOcdExecutable', 'openocd');
    }

    private async ensureOpenOcd(): Promise<void> {
        if (this.serverReady) {
            try {
                await this.serverReady;
            } catch (error) {
                this.serverReady = undefined;
                throw error;
            }
            return;
        }
        if (!this.startOpenOcd) {
            this.serverReady = Promise.resolve();
            return;
        }
        const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
        const interfaceConfig = config.get<string>('openOcdInterfaceConfig', '');
        const targetConfig = config.get<string>('openOcdTargetConfig', '');
        const transport = config.get<'swd' | 'jtag'>('openOcdTransport', 'swd');
        const extraArguments = config.get<string[]>('openOcdArguments', []);
        const args: string[] = [];
        if (interfaceConfig) {
            args.push('-f', interfaceConfig);
        }
        if (targetConfig) {
            args.push('-f', targetConfig);
        }
        args.push('-c', `transport select ${transport}`, '-c', `gdb_port ${this.gdbPort}`, ...extraArguments);

        this.openOcd = spawn(this.openOcdExecutable, args, {
            windowsHide: true,
            shell: false
        });
        const openOcd = this.openOcd;
        const startupError = new Promise<void>((_resolve, reject) => {
            openOcd.stdout.on('data', data => this.appendOpenOcdOutput(data));
            openOcd.stderr.on('data', data => this.appendOpenOcdOutput(data));
            openOcd.once('error', error => reject(new Error(
                `Could not launch OpenOCD (${error.message}). ${this.openOcdOutput}`
            )));
            openOcd.once('exit', code => {
                reject(new Error(
                    `OpenOCD exited before starting its GDB server (exit code ${code}). ${this.openOcdOutput}`
                ));
            });
        });
        this.serverReady = Promise.race([
            this.waitForPort('127.0.0.1', this.gdbPort, 10000),
            startupError
        ]);
        try {
            await this.serverReady;
        } catch (error) {
            this.openOcd?.kill();
            this.openOcd = undefined;
            this.serverReady = undefined;
            throw error;
        }
    }

    private async ensureConnected(): Promise<void> {
        await this.beforeConnect?.();
        await this.ensureOpenOcd();
        if (!this.gdb) {
            const host = this.startOpenOcd ? '127.0.0.1' : this.gdbHost;
            this.gdb = new GdbMiClient(this.gdbExecutable, host, this.gdbPort);
        }
        try {
            await this.gdb.connect();
        } catch (error) {
            this.gdb.dispose();
            this.gdb = undefined;
            throw error;
        }
    }

    private appendOpenOcdOutput(data: Buffer): void {
        this.openOcdOutput = `${this.openOcdOutput}${data.toString()}`.slice(-4000);
    }

    private waitForPort(host: string, port: number, timeoutMs: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const started = Date.now();
            const attempt = () => {
                const socket = net.createConnection({ host, port });
                socket.once('connect', () => {
                    socket.destroy();
                    resolve();
                });
                socket.once('error', () => {
                    socket.destroy();
                    if (Date.now() - started >= timeoutMs) {
                        reject(new Error(
                            `GDB server ${host}:${port} did not become available. ` +
                            'Check the GDB host/port, OpenOCD interface/target settings, and server logs.'
                        ));
                    } else {
                        setTimeout(attempt, 100);
                    }
                });
            };
            attempt();
        });
    }

}

export function createDebugBackend(beforeConnect?: () => Promise<void>): DebugMemoryBackend {
    const backend = vscode.workspace.getConfiguration('embeddedRegisterTool')
        .get<'dap' | 'openocd-gdb' | 'gdb-remote'>('debugBackend', 'dap');
    if (backend === 'dap') {
        return new DapMemoryBackend();
    }
    return new OpenOcdGdbBackend(backend === 'openocd-gdb', beforeConnect);
}

function bytesToValue(bytes: Buffer, endianness: MemoryEndianness): bigint {
    let value = 0n;
    if (endianness === 'little') {
        for (let index = 0; index < bytes.length; index++) {
            value |= BigInt(bytes[index]) << BigInt(index * 8);
        }
        return value;
    }
    for (const byte of bytes) {
        value = (value << 8n) | BigInt(byte);
    }
    return value;
}

function valueToBytes(value: bigint, width: number, endianness: MemoryEndianness): Buffer {
    const bytes = Buffer.alloc(width);
    for (let index = 0; index < width; index++) {
        const destination = endianness === 'little' ? index : width - index - 1;
        bytes[destination] = Number((value >> BigInt(index * 8)) & 0xffn);
    }
    return bytes;
}
