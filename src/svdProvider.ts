import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as https from 'https';
import { XMLParser } from 'fast-xml-parser';
import { DebugMemoryBackend, MemoryReadRequest, MemoryEndianness } from './debugBackend';

export type SvdTreeItemKind = 'device' | 'peripheral' | 'register' | 'field';

export interface SvdTreeItem {
    id: string;
    label: string;
    kind: SvdTreeItemKind;
    address?: string;
    description?: string;
    resetValue?: string;
    access?: string;
    readAction?: string;
    modifiedWriteValues?: string;
    alternateRegister?: string;
    arrayIndex?: string;
    arrayCount?: number;
    endianness?: MemoryEndianness;
    volatile?: boolean;
    bitOffset?: number;
    bitWidth?: number;
    size?: number;
    children: SvdTreeItem[];
    tooltip?: string;
    liveValue?: bigint;
    previousValue?: bigint;
    enumValues?: Array<{ name: string; value: bigint }>;
    favorite?: boolean;
    sourceUrl?: string;
    licenseUrl?: string;
}

export interface SvdSnapshot {
    id: string;
    name: string;
    time: number;
    values: Record<string, string>;
}

export interface SvdSnapshotChange {
    register: SvdTreeItem;
    before: bigint;
    current: bigint;
    changedMask: bigint;
}

export interface SvdCatalogEntry {
    vendor: string;
    fileName: string;
    path: string;
    downloadUrl: string;
    sourceUrl: string;
    licensePath: string;
    licenseUrl: string;
    licenseDownloadUrl: string;
}

interface SvdSourceInfo {
    sourceUrl: string;
    licenseUrl?: string;
    licenseCopyPath?: string;
}

interface SvdCatalogTree {
    tree: Array<{ path: string; type: string }>;
    truncated: boolean;
}

const CMSIS_SVD_CATALOG_COMMIT = 'c65f8551e57c770344d229dcaa0bf838fa29aff4';
const SVD_ARRAY_TAGS = new Set([
    'peripheral', 'register', 'cluster', 'field', 'enumeratedValues', 'enumeratedValue'
]);

interface SvdRegister {
    name: string;
    address: bigint;
    resetValue?: string;
    access?: string;
    readAction?: string;
    modifiedWriteValues?: string;
    alternateRegister?: string;
    arrayIndex?: string;
    arrayCount?: number;
    endianness: MemoryEndianness;
    volatile: boolean;
    description?: string;
    size: number;
    fields: SvdField[];
}

interface SvdField {
    name: string;
    description?: string;
    bitOffset: number;
    bitWidth: number;
    access?: string;
    readAction?: string;
    modifiedWriteValues?: string;
    enumValues: Array<{ name: string; value: bigint }>;
}

interface SvdPeripheral {
    name: string;
    baseAddress: bigint;
    description?: string;
    registers: SvdRegister[];
}

interface SvdDevice {
    name: string;
    description?: string;
    endianness: MemoryEndianness;
    peripherals: SvdPeripheral[];
}

export class SvdTreeProvider implements vscode.TreeDataProvider<SvdTreeItem>, vscode.Disposable {
    private readonly emitter = new vscode.EventEmitter<SvdTreeItem | undefined | void>();
    readonly onDidChangeTreeData = this.emitter.event;
    private devices: SvdTreeItem[] = [];
    private initialization: Promise<void>;
    private backend: DebugMemoryBackend | undefined;
    private readonly favoritesKey = 'embeddedRegisterTool.favorites';
    private readonly historyKey = 'embeddedRegisterTool.history';
    private readonly recentKey = 'embeddedRegisterTool.recent';
    private readonly snapshotsKey = 'embeddedRegisterTool.snapshots';
    private readonly loadedFilesKey = 'embeddedRegisterTool.loadedSvdFiles';
    private readonly sourceInfoKey = 'embeddedRegisterTool.svdSourceInfo';
    private catalogCache: SvdCatalogEntry[] | undefined;
    private filter: { deviceId?: string; peripheralId?: string; query?: string } = {};

    constructor(private readonly context: vscode.ExtensionContext) {
        this.initialization = this.loadBundledSvds();
    }

    dispose(): void {
        this.backend?.dispose();
        this.emitter.dispose();
    }

    setBackend(backend: DebugMemoryBackend): void {
        this.backend?.dispose();
        this.backend = backend;
    }

    refresh(): void {
        this.emitter.fire();
    }

    getTreeItem(element: SvdTreeItem): vscode.TreeItem {
        const hasChildren = element.children.length > 0;
        const state = hasChildren
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None;
        const item = new vscode.TreeItem(element.label, state);
        item.id = element.id;
        item.tooltip = element.tooltip ?? element.description ?? element.label;
        item.description = element.address;
        if (element.liveValue !== undefined) {
            item.description = `${element.address} = 0x${element.liveValue.toString(16).toUpperCase()}`;
        }
        item.contextValue = element.kind;
        if (element.favorite) {
            item.iconPath = new vscode.ThemeIcon('star-full');
        }
        if (element.kind === 'register' && element.liveValue !== undefined) {
            const changed = element.previousValue !== undefined &&
                element.previousValue !== element.liveValue;
            const resetValue = this.getResetValue(element);
            item.description = `${element.address} = 0x${element.liveValue.toString(16).toUpperCase()}${changed ? ' (changed)' : ''}`;
            item.tooltip = [
                element.tooltip,
                `Current: 0x${element.liveValue.toString(16).toUpperCase()}`,
                element.resetValue ? `Reset: ${element.resetValue}` : undefined,
                element.readAction ? `Read side effect: ${element.readAction}` : undefined,
                element.modifiedWriteValues
                    ? `Modified-write behavior: ${element.modifiedWriteValues}`
                    : undefined,
                element.volatile ? 'Volatile' : undefined,
                resetValue !== undefined
                    ? (resetValue === element.liveValue ? 'Matches SVD reset value' : 'Differs from SVD reset value')
                    : undefined,
                changed ? `Previous: 0x${element.previousValue!.toString(16).toUpperCase()}` : undefined
            ].filter(Boolean).join('\n');
        }
        if (element.kind === 'field' && element.liveValue !== undefined) {
            const valueName = element.enumValues?.find(entry => entry.value === element.liveValue)?.name;
            item.description = `= 0x${element.liveValue.toString(16).toUpperCase()}${valueName ? ` (${valueName})` : ''}`;
            if (element.previousValue !== undefined && element.previousValue !== element.liveValue) {
                item.description += ' (changed)';
                item.tooltip = [
                    item.tooltip,
                    `Previous: 0x${element.previousValue.toString(16).toUpperCase()}`
                ].filter(Boolean).join('\n');
            }
        }
        if (element.kind === 'register' || element.kind === 'field') {
            item.command = {
                command: 'embeddedRegisterTool.select',
                title: 'Select register',
                arguments: [element]
            };
        }
        return item;
    }

    async getChildren(element?: SvdTreeItem): Promise<SvdTreeItem[]> {
        await this.initialization;
        const children = element ? element.children : this.devices;
        if (!element) {
            return children.filter(item =>
                (!this.filter.deviceId || item.id === this.filter.deviceId) && this.matchesFilter(item));
        }
        if (element.kind === 'device' && this.filter.peripheralId) {
            return children.filter(item =>
                item.id === this.filter.peripheralId &&
                (this.matchesQuery(element) || this.matchesFilter(item)));
        }
        if (element && this.matchesQuery(element)) {
            return children;
        }
        return children.filter(item => this.matchesFilter(item));
    }

    setFilter(filter: { deviceId?: string; peripheralId?: string; query?: string }): void {
        this.filter = filter;
        this.refresh();
    }

    clearFilter(): void {
        this.filter = {};
        this.refresh();
    }

    getItemById(id: string): SvdTreeItem | undefined {
        const visit = (item: SvdTreeItem): SvdTreeItem | undefined => {
            if (item.id === id) {
                return item;
            }
            for (const child of item.children) {
                const match = visit(child);
                if (match) {
                    return match;
                }
            }
            return undefined;
        };
        return this.devices.map(visit).find((item): item is SvdTreeItem => !!item);
    }

    async getRegisterFor(item: SvdTreeItem): Promise<SvdTreeItem | undefined> {
        await this.initialization;
        if (item.kind === 'register') {
            return item;
        }
        if (item.kind !== 'field') {
            return undefined;
        }
        const registerId = `register:${item.id.slice('field:'.length).split('/').slice(0, -1).join('/')}`;
        return this.getItemById(registerId);
    }

    async loadSvdFile(
        filePath: string,
        sourceInfo?: SvdSourceInfo
    ): Promise<void> {
        const parsedDevice = parseSvdFile(filePath);
        const tree = deviceToTreeItem(parsedDevice);
        const sourceInfoByPath = this.context.globalState.get<
            Record<string, SvdSourceInfo>
        >(this.sourceInfoKey, {});
        const persistedSourceInfo = sourceInfo ?? sourceInfoByPath[filePath];
        if (persistedSourceInfo) {
            tree.sourceUrl = persistedSourceInfo.sourceUrl;
            tree.licenseUrl = persistedSourceInfo.licenseUrl;
            tree.tooltip = [
                tree.tooltip,
                `Source: ${tree.sourceUrl}`,
                    tree.licenseUrl ? `License: ${tree.licenseUrl}` : undefined,
                    persistedSourceInfo.licenseCopyPath
                        ? `License copy: ${persistedSourceInfo.licenseCopyPath}`
                        : undefined
            ].filter(Boolean).join('\n');
        }
        this.applyFavorites(tree);
        this.devices = [...this.devices.filter(device => device.id !== tree.id), tree];
        const loadedFiles = this.context.globalState.get<string[]>(this.loadedFilesKey, []);
        if (!loadedFiles.includes(filePath)) {
            loadedFiles.push(filePath);
            await this.context.globalState.update(this.loadedFilesKey, loadedFiles);
        }
        if (sourceInfo) {
            sourceInfoByPath[filePath] = sourceInfo;
            await this.context.globalState.update(this.sourceInfoKey, sourceInfoByPath);
        }
        this.refresh();
        vscode.window.showInformationMessage(`Loaded SVD: ${parsedDevice.name}`);
    }

    async downloadSvdFromUrl(
        rawUrl: string,
        fileName = 'download.svd',
        sourceInfo?: SvdSourceInfo
    ): Promise<void> {
        const content = await downloadHttpsBuffer(rawUrl, 20 * 1024 * 1024);

        const storagePath = this.context.globalStorageUri.fsPath;
        fs.mkdirSync(storagePath, { recursive: true });
        const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.svd$/i, '') || 'device';
        const filePath = path.join(storagePath, `${safeName}-${Date.now()}.svd`);
        fs.writeFileSync(filePath, content);
        try {
            await this.loadSvdFile(filePath, sourceInfo ?? { sourceUrl: rawUrl });
        } catch (error) {
            fs.unlinkSync(filePath);
            throw error;
        }
    }

    async downloadCatalogSvd(entry: SvdCatalogEntry): Promise<void> {
        const [svdContent, licenseContent] = await Promise.all([
            downloadHttpsBuffer(entry.downloadUrl, 20 * 1024 * 1024),
            downloadHttpsBuffer(entry.licenseDownloadUrl, 1024 * 1024)
        ]);
        const storagePath = this.context.globalStorageUri.fsPath;
        fs.mkdirSync(storagePath, { recursive: true });
        const safeVendor = entry.vendor.replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeName = entry.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.svd$/i, '');
        const suffix = Date.now();
        const svdPath = path.join(storagePath, `${safeVendor}-${safeName}-${suffix}.svd`);
        const licensePath = path.join(
            storagePath,
            `${safeVendor}-${suffix}-${path.basename(entry.licensePath)}`
        );
        fs.writeFileSync(svdPath, svdContent);
        fs.writeFileSync(licensePath, licenseContent);
        try {
            await this.loadSvdFile(svdPath, {
                sourceUrl: entry.sourceUrl,
                licenseUrl: entry.licenseUrl,
                licenseCopyPath: licensePath
            });
        } catch (error) {
            fs.unlinkSync(svdPath);
            fs.unlinkSync(licensePath);
            throw error;
        }
    }

    async getLicensedCatalog(): Promise<SvdCatalogEntry[]> {
        if (this.catalogCache) {
            return this.catalogCache;
        }
        const response = await new Promise<SvdCatalogTree>((resolve, reject) => {
            const request = https.get(
                `https://api.github.com/repos/cmsis-svd/cmsis-svd-data/git/trees/${CMSIS_SVD_CATALOG_COMMIT}?recursive=1`,
                {
                    headers: {
                        'Accept': 'application/vnd.github+json',
                        'User-Agent': 'regmap-mcu'
                    }
                },
                result => {
                    if (result.statusCode !== 200) {
                        result.resume();
                        reject(new Error(`SVD catalog request failed with HTTP ${result.statusCode}.`));
                        return;
                    }
                    const chunks: Buffer[] = [];
                    let size = 0;
                    result.on('data', (chunk: Buffer) => {
                        size += chunk.length;
                        if (size > 8 * 1024 * 1024) {
                            request.destroy(new Error('SVD catalog index exceeds the 8 MB limit.'));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    result.on('end', () => {
                        try {
                            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as SvdCatalogTree);
                        } catch (error) {
                            reject(error);
                        }
                    });
                    result.on('error', reject);
                }
            );
            request.setTimeout(15000, () => request.destroy(new Error('SVD catalog request timed out.')));
            request.on('error', reject);
        });
        if (response.truncated) {
            throw new Error('The upstream SVD catalog is too large to index safely.');
        }

        const licenseByDirectory = new Map<string, string>();
        for (const entry of response.tree) {
            const parts = entry.path.split('/');
            if (parts[0] === 'data' && parts.length > 2 &&
                /^(license|copying|notice)(?:[._-].*)?$/i.test(parts[parts.length - 1])) {
                licenseByDirectory.set(parts.slice(0, -1).join('/'), entry.path);
            }
        }
        this.catalogCache = response.tree
            .filter(entry => entry.type === 'blob' && /^data\/[^/]+\/.*\.svd$/i.test(entry.path))
            .flatMap(entry => {
                const parts = entry.path.split('/');
                const vendor = parts[1];
                let licensePath: string | undefined;
                for (let depth = parts.length - 1; depth >= 2 && !licensePath; depth--) {
                    licensePath = licenseByDirectory.get(parts.slice(0, depth).join('/'));
                }
                if (!licensePath) {
                    return [];
                }
                return [{
                    vendor,
                    fileName: parts[parts.length - 1],
                    path: entry.path,
                    downloadUrl: `https://raw.githubusercontent.com/cmsis-svd/cmsis-svd-data/${CMSIS_SVD_CATALOG_COMMIT}/${entry.path}`,
                    sourceUrl: `https://github.com/cmsis-svd/cmsis-svd-data/blob/${CMSIS_SVD_CATALOG_COMMIT}/${entry.path}`,
                    licensePath,
                    licenseUrl: `https://github.com/cmsis-svd/cmsis-svd-data/blob/${CMSIS_SVD_CATALOG_COMMIT}/${licensePath}`,
                    licenseDownloadUrl: `https://raw.githubusercontent.com/cmsis-svd/cmsis-svd-data/${CMSIS_SVD_CATALOG_COMMIT}/${licensePath}`
                }];
            });
        if (this.catalogCache.length === 0) {
            throw new Error('No SVD files with vendor-level license files were found in the catalog.');
        }
        return this.catalogCache;
    }

    async findRegisters(): Promise<SvdTreeItem[]> {
        await this.initialization;
        const registers: SvdTreeItem[] = [];
        const visit = (item: SvdTreeItem): void => {
            if (item.kind === 'register') {
                registers.push(item);
            }
            item.children.forEach(visit);
        };
        this.devices.forEach(visit);
        return registers;
    }

    async readRegisterValues(registers?: readonly SvdTreeItem[]): Promise<void> {
        if (!this.backend) {
            throw new Error('No debugger backend is configured.');
        }
        await this.initialization;
        const allRegisters = await this.findRegisters();
        const selected = registers ?? allRegisters;
        const valid = selected.filter(register => register.kind === 'register' && register.address);
        const requests: MemoryReadRequest[] = valid.map(register => ({
            address: BigInt(register.address!),
            width: Math.ceil((register.size ?? 32) / 8),
            endianness: register.endianness ?? 'little'
        }));
        const values = this.backend.readMany
            ? await this.backend.readMany(requests)
            : await Promise.all(requests.map(request =>
                this.backend!.read(request.address, request.width, request.endianness)));
        const history = this.context.globalState.get<Record<string, Array<{ time: number; value: string }>>>(this.historyKey, {});
        for (let index = 0; index < valid.length; index++) {
            const register = valid[index];
            const value = values[index];
            if (value === undefined) {
                throw new Error(`The debugger returned no value for ${register.label}.`);
            }
            if (register.liveValue !== undefined && register.liveValue !== value) {
                register.previousValue = register.liveValue;
            }
            register.liveValue = value;
            const recent = history[register.id] ?? [];
            recent.push({ time: Date.now(), value: `0x${value.toString(16).toUpperCase()}` });
            history[register.id] = recent.slice(-100);
            for (const field of register.children) {
                const mask = (1n << BigInt(field.bitWidth ?? 1)) - 1n;
                const nextFieldValue = (value >> BigInt(field.bitOffset ?? 0)) & mask;
                if (field.liveValue !== undefined && field.liveValue !== nextFieldValue) {
                    field.previousValue = field.liveValue;
                }
                field.liveValue = nextFieldValue;
                const fieldHistory = history[field.id] ?? [];
                fieldHistory.push({
                    time: Date.now(),
                    value: `0x${field.liveValue.toString(16).toUpperCase()}`
                });
                history[field.id] = fieldHistory.slice(-100);
            }
        }
        await this.context.globalState.update(this.historyKey, history);
        const recentlyRead = new Set(valid.map(register => register.id));
        const recentIds = [
            ...valid.map(register => register.id).reverse(),
            ...this.context.globalState.get<string[]>(this.recentKey, [])
                .filter(id => !recentlyRead.has(id))
        ].slice(0, 100);
        await this.context.globalState.update(this.recentKey, recentIds);
        this.refresh();
    }

    async getFavoriteRegisters(): Promise<SvdTreeItem[]> {
        await this.initialization;
        const favorites = new Set(this.context.globalState.get<string[]>(this.favoritesKey, []));
        return (await this.findRegisters()).filter(register => favorites.has(register.id));
    }

    async getRecentRegisters(limit = 100): Promise<SvdTreeItem[]> {
        const registers = await this.findRegisters();
        const byId = new Map(registers.map(register => [register.id, register]));
        let ids = this.context.globalState.get<string[]>(this.recentKey, []);
        if (ids.length === 0) {
            const history = this.context.globalState.get<
                Record<string, Array<{ time: number; value: string }>>
            >(this.historyKey, {});
            ids = Object.entries(history)
                .filter(([id, entries]) => id.startsWith('register:') && entries.length > 0)
                .sort((left, right) =>
                    right[1][right[1].length - 1].time - left[1][left[1].length - 1].time)
                .map(([id]) => id);
        }
        return ids.slice(0, limit).map(id => byId.get(id)).filter((item): item is SvdTreeItem => !!item);
    }

    async getSnapshots(): Promise<SvdSnapshot[]> {
        return this.context.globalState.get<SvdSnapshot[]>(this.snapshotsKey, []);
    }

    async exportSnapshot(snapshotId: string, uri: vscode.Uri): Promise<void> {
        const snapshot = (await this.getSnapshots()).find(item => item.id === snapshotId);
        if (!snapshot) {
            throw new Error('The selected snapshot is no longer available.');
        }
        const payload = JSON.stringify({ version: 1, snapshot }, null, 2);
        await vscode.workspace.fs.writeFile(uri, Buffer.from(payload, 'utf8'));
    }

    async importSnapshot(uri: vscode.Uri): Promise<SvdSnapshot> {
        const bytes = await vscode.workspace.fs.readFile(uri);
        if (bytes.byteLength > 10 * 1024 * 1024) {
            throw new Error('Snapshot file exceeds the 10 MB limit.');
        }
        let payload: any;
        try {
            payload = JSON.parse(Buffer.from(bytes).toString('utf8'));
        } catch (error) {
            throw new Error(`Snapshot file is not valid JSON: ${errorMessage(error)}`);
        }
        if (!payload || payload.version !== 1 || !isRecord(payload.snapshot)) {
            throw new Error('Snapshot file must use the supported version 1 format.');
        }
        const input = payload.snapshot;
        if (typeof input.name !== 'string' || input.name.length > 200 ||
            typeof input.time !== 'number' || !Number.isSafeInteger(input.time) ||
            input.time <= 0 ||
            !isRecord(input.values)) {
            throw new Error('Snapshot file has invalid name, timestamp, or values.');
        }
        await this.initialization;
        const widths = new Map((await this.findRegisters()).map(register =>
            [register.id, register.size ?? 32]));
        const entries = Object.entries(input.values);
        if (entries.length > 200000) {
            throw new Error('Snapshot contains too many register values.');
        }
        const values: Record<string, string> = {};
        for (const [id, rawValue] of entries) {
            if (!id.startsWith('register:') || typeof rawValue !== 'string' ||
                rawValue.length > 80 || !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(rawValue)) {
                throw new Error(`Snapshot contains an invalid register value for ${id}.`);
            }
            try {
                const value = BigInt(rawValue);
                const width = widths.get(id);
                if (width !== undefined && value >= (1n << BigInt(width))) {
                    throw new Error(`Value does not fit the ${width}-bit register.`);
                }
                values[id] = value.toString(10);
            } catch {
                throw new Error(`Snapshot contains an invalid or out-of-range integer for ${id}.`);
            }
        }
        const snapshot: SvdSnapshot = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: input.name,
            time: input.time,
            values
        };
        await this.context.globalState.update(
            this.snapshotsKey,
            [snapshot, ...(await this.getSnapshots())].slice(0, 20)
        );
        return snapshot;
    }

    async captureSnapshot(name: string): Promise<SvdSnapshot> {
        const registers = await this.getAutoReadRegisters(await this.findRegisters());
        await this.readRegisterValues(registers);
        const snapshot: SvdSnapshot = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name,
            time: Date.now(),
            values: Object.fromEntries(
                registers.map(register => [register.id, register.liveValue?.toString(10)])
                    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
            )
        };
        const snapshots = [snapshot, ...(await this.getSnapshots())].slice(0, 20);
        await this.context.globalState.update(this.snapshotsKey, snapshots);
        return snapshot;
    }

    async compareSnapshot(snapshotId: string): Promise<SvdSnapshotChange[]> {
        const snapshot = (await this.getSnapshots()).find(item => item.id === snapshotId);
        if (!snapshot) {
            throw new Error('The selected snapshot is no longer available.');
        }
        const changes: SvdSnapshotChange[] = [];
        for (const register of await this.findRegisters()) {
            const previous = snapshot.values[register.id];
            if (previous === undefined || register.liveValue === undefined) {
                continue;
            }
            const before = BigInt(previous);
            const changedMask = before ^ register.liveValue;
            if (changedMask !== 0n) {
                changes.push({ register, before, current: register.liveValue, changedMask });
            }
        }
        return changes;
    }

    async compareSnapshots(beforeId: string, afterId: string): Promise<SvdSnapshotChange[]> {
        const snapshots = await this.getSnapshots();
        const before = snapshots.find(item => item.id === beforeId);
        const after = snapshots.find(item => item.id === afterId);
        if (!before || !after) {
            throw new Error('One of the selected snapshots is no longer available.');
        }
        const changes: SvdSnapshotChange[] = [];
        for (const register of await this.findRegisters()) {
            const beforeValue = before.values[register.id];
            const afterValue = after.values[register.id];
            if (beforeValue === undefined || afterValue === undefined) {
                continue;
            }
            const previous = BigInt(beforeValue);
            const current = BigInt(afterValue);
            const changedMask = previous ^ current;
            if (changedMask !== 0n) {
                changes.push({ register, before: previous, current, changedMask });
            }
        }
        return changes;
    }

    async getAutoReadRegisters(registers: readonly SvdTreeItem[]): Promise<SvdTreeItem[]> {
        return registers.filter(register => this.isSafeToAutoRead(register));
    }

    isSafeToAutoRead(register: SvdTreeItem): boolean {
        const access = (register.access ?? '').toLowerCase().replace(/[-_ ]/g, '');
        return register.kind === 'register' &&
            access !== 'writeonly' && access !== 'write' &&
            !register.readAction &&
            !register.children.some(field => field.readAction);
    }

    async getDevices(): Promise<SvdTreeItem[]> {
        await this.initialization;
        return this.devices;
    }

    async toggleFavorite(item: SvdTreeItem): Promise<void> {
        if (item.kind !== 'register') {
            return;
        }
        const favorites = new Set(this.context.globalState.get<string[]>(this.favoritesKey, []));
        if (favorites.has(item.id)) {
            favorites.delete(item.id);
            item.favorite = false;
        } else {
            favorites.add(item.id);
            item.favorite = true;
        }
        await this.context.globalState.update(this.favoritesKey, [...favorites]);
        this.refresh();
    }

    async exportSvd(format: 'json' | 'csv', uri: vscode.Uri): Promise<void> {
        const rows = (await this.findRegisters()).map(register => {
            const device = this.devices.find(item =>
                register.id.startsWith(`register:${item.label}/`));
            return {
                device: register.id.split('/')[0]?.replace('register:', ''),
                peripheral: register.id.split('/')[1],
                register: register.label,
                address: register.address,
                access: register.access ?? '',
                resetValue: register.resetValue ?? '',
                liveValue: register.liveValue?.toString(10) ?? '',
                sourceUrl: device?.sourceUrl ?? '',
                licenseUrl: device?.licenseUrl ?? '',
                description: register.description ?? '',
                fields: register.children.map(field => ({
                    name: field.label,
                    bitOffset: field.bitOffset,
                    bitWidth: field.bitWidth,
                    access: field.access ?? '',
                    liveValue: field.liveValue?.toString(10) ?? '',
                    enumerations: field.enumValues?.map(entry => ({
                        name: entry.name,
                        value: entry.value.toString(10)
                    })) ?? []
                }))
            };
        });
        const content = format === 'json'
            ? JSON.stringify(rows, null, 2)
            : [
                ['Device', 'Peripheral', 'Register', 'Address', 'Access', 'Reset', 'Live', 'Source URL', 'License URL', 'Description'].join(','),
                ...rows.map(row => [
                    row.device, row.peripheral, row.register, row.address, row.access,
                    row.resetValue, row.liveValue, row.sourceUrl, row.licenseUrl, row.description
                ].map(csvCell).join(','))
            ].join('\r\n');
        await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
    }

    async getHistory(item: SvdTreeItem): Promise<Array<{ time: number; value: string }>> {
        const history = this.context.globalState.get<Record<string, Array<{ time: number; value: string }>>>(this.historyKey, {});
        return history[item.id] ?? [];
    }

    getResetValue(item: SvdTreeItem): bigint | undefined {
        if (!item.resetValue) {
            return undefined;
        }
        try {
            return parseAddress(item.resetValue);
        } catch {
            return undefined;
        }
    }

    private matchesFilter(item: SvdTreeItem): boolean {
        if (this.filter.peripheralId && item.kind === 'peripheral' &&
            item.id !== this.filter.peripheralId) {
            return false;
        }
        return this.matchesQuery(item) || item.children.some(child => this.matchesFilter(child));
    }

    private matchesQuery(item: SvdTreeItem): boolean {
        const query = this.filter.query?.trim().toLowerCase();
        if (!query) {
            return true;
        }
        return `${item.label} ${item.description ?? ''} ${item.address ?? ''}`.toLowerCase().includes(query);
    }

    private async loadBundledSvds(): Promise<void> {
        const resourcesPath = path.join(this.context.extensionUri.fsPath, 'resources');
        const names = fs.existsSync(resourcesPath)
            ? fs.readdirSync(resourcesPath).filter(name => /\.(svd|xml)$/i.test(name))
            : [];

        const devices = new Map<string, SvdDevice>();
        for (const name of names) {
            try {
                const device = parseSvdFile(path.join(resourcesPath, name));
                devices.set(device.name, device);
            } catch (error) {
                console.warn(`Could not parse bundled SVD ${name}:`, error);
            }
        }
        this.devices = [...devices.values()].map(deviceToTreeItem);
        for (const filePath of this.context.globalState.get<string[]>(this.loadedFilesKey, [])) {
            try {
                const device = parseSvdFile(filePath);
                const tree = deviceToTreeItem(device);
                const sourceInfoByPath = this.context.globalState.get<
                    Record<string, SvdSourceInfo>
                >(this.sourceInfoKey, {});
                const sourceInfo = sourceInfoByPath[filePath];
                if (sourceInfo) {
                    tree.sourceUrl = sourceInfo.sourceUrl;
                    tree.licenseUrl = sourceInfo.licenseUrl;
                    tree.tooltip = [
                        tree.tooltip,
                        `Source: ${tree.sourceUrl}`,
                        tree.licenseUrl ? `License: ${tree.licenseUrl}` : undefined,
                        sourceInfo.licenseCopyPath
                            ? `License copy: ${sourceInfo.licenseCopyPath}`
                            : undefined
                    ].filter(Boolean).join('\n');
                }
                devices.set(device.name, device);
                this.devices = [...this.devices.filter(existing => existing.id !== tree.id), tree];
            } catch (error) {
                console.warn(`Could not load saved SVD ${filePath}:`, error);
            }
        }
        this.devices.forEach(device => this.applyFavorites(device));
    }

    private applyFavorites(item: SvdTreeItem): void {
        const favorites = new Set(this.context.globalState.get<string[]>(this.favoritesKey, []));
        const visit = (node: SvdTreeItem): void => {
            if (node.kind === 'register') {
                node.favorite = favorites.has(node.id);
            }
            node.children.forEach(visit);
        };
        visit(item);
    }
}

function parseSvdFile(filePath: string): SvdDevice {
    const xml = fs.readFileSync(filePath, 'utf8');
    const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        trimValues: true,
        parseTagValue: false
    });
    const parsed = parser.parse(xml);
    const customDevice = parsed.Device ?? parsed.deviceSchema?.device;
    if (customDevice) {
        return parseDeviceObject(customDevice);
    }
    const cmsisDevice = parsed.device;
    if (cmsisDevice) {
        return parseCmsisDevice(cmsisDevice);
    }
    throw new Error(`Unsupported SVD structure in ${path.basename(filePath)}.`);
}

function parseDeviceObject(raw: any): SvdDevice {
    const name = text(raw.Name ?? raw.name) ?? 'Unknown device';
    const defaultAccess = text(raw.Access ?? raw.access);
    const endianness = parseEndianness(raw.Endian ?? raw.cpu?.endian);
    const peripherals = asArray(raw.Peripheral ?? raw.peripherals?.peripheral).map((peripheral: any) =>
        parseCustomPeripheral(peripheral, defaultAccess, endianness));
    return { name, description: text(raw.description), endianness, peripherals };
}

function parseCustomPeripheral(
    raw: any,
    inheritedAccess?: string,
    endianness: MemoryEndianness = 'little'
): SvdPeripheral {
    const baseAddress = parseAddress(raw.Address ?? raw.baseAddress);
    const peripheralAccess = text(raw.Access ?? raw.access) ?? inheritedAccess;
    const registersRaw = asArray(raw.Register ?? raw.registers?.register);
    const registers = registersRaw.map((register: any) => {
        const offset = parseAddress(register.Address ?? register.addressOffset);
        const absoluteAddress = register.Address
            ? offset
            : baseAddress + (offset ?? 0n);
        return parseRegister(register, absoluteAddress, peripheralAccess, endianness);
    });
    return {
        name: text(raw.Name ?? raw.name) ?? 'Unnamed peripheral',
        baseAddress,
        description: text(raw.description),
        registers
    };
}

function parseCmsisDevice(raw: any): SvdDevice {
    const name = text(raw.name) ?? text(raw.Name) ?? 'Unknown device';
    const peripheralsRaw = resolveDerivedCollection(
        asArray(raw.peripherals?.peripheral).flatMap(item => expandSvdDimension(item, 'baseAddress'))
    );
    const defaultAccess = text(raw.access);
    const endianness = parseEndianness(raw.cpu?.endian);
    const derivedLookup = buildCmsisDerivedLookup(peripheralsRaw);
    return {
        name,
        description: text(raw.description),
        endianness,
        peripherals: peripheralsRaw.map((peripheral: any) =>
            parseCmsisPeripheral(peripheral, defaultAccess, endianness, derivedLookup))
    };
}

function buildCmsisDerivedLookup(peripherals: any[]): Map<string, any> {
    const lookup = new Map<string, any>();
    for (const peripheral of peripherals) {
        const peripheralName = text(peripheral.name ?? peripheral.Name);
        const registers = peripheral.registers;
        if (!peripheralName || !registers) {
            continue;
        }
        const visit = (container: any, path: string): void => {
            for (const register of asArray(container.register)
                .flatMap(item => expandSvdDimension(item, 'addressOffset'))) {
                const registerName = text(register.name ?? register.Name);
                if (!registerName) {
                    continue;
                }
                const registerPath = `${path}.${registerName}`;
                lookup.set(registerPath, register);
                if (path === peripheralName) {
                    lookup.set(`${peripheralName}.${registerName}`, register);
                }
                for (const field of asArray(register.fields?.field)
                    .flatMap(item => expandSvdDimension(item, 'bitOffset'))) {
                    const fieldName = text(field.name ?? field.Name);
                    if (fieldName) {
                        lookup.set(`${registerPath}.${fieldName}`, field);
                    }
                }
            }
            for (const cluster of asArray(container.cluster)
                .flatMap(item => expandSvdDimension(item, 'addressOffset'))) {
                const clusterName = text(cluster.name ?? cluster.Name);
                if (clusterName) {
                    const clusterPath = `${path}.${clusterName}`;
                    lookup.set(clusterPath, cluster);
                    visit(cluster, clusterPath);
                }
            }
        };
        visit(registers, peripheralName);
    }
    return lookup;
}

function parseCmsisPeripheral(
    raw: any,
    inheritedAccess?: string,
    endianness: MemoryEndianness = 'little',
    derivedLookup: Map<string, any> = new Map()
): SvdPeripheral {
    const baseAddress = parseAddress(raw.baseAddress);
    const peripheralAccess = text(raw.access) ?? inheritedAccess;
    const registerContainer = raw.registers;
    const registers: SvdRegister[] = [];
    if (registerContainer) {
        collectCmsisRegisters(
            registerContainer.register, baseAddress, 0n, peripheralAccess, endianness, registers, derivedLookup
        );
        collectCmsisClusters(
            registerContainer.cluster, baseAddress, 0n, peripheralAccess, endianness, registers, derivedLookup
        );
    }
    return {
        name: text(raw.name) ?? 'Unnamed peripheral',
        baseAddress,
        description: text(raw.description),
        registers
    };
}

function collectCmsisRegisters(
    rawRegisters: any,
    peripheralBase: bigint,
    inheritedOffset: bigint,
    inheritedAccess: string | undefined,
    endianness: MemoryEndianness,
    output: SvdRegister[],
    derivedLookup: Map<string, any>
): void {
    const expanded = resolveDerivedCollection(
        asArray(rawRegisters).flatMap(raw => expandSvdDimension(raw, 'addressOffset')),
        derivedLookup
    );
    expanded.forEach((raw: any) => {
        const offset = inheritedOffset + (parseAddress(raw.addressOffset) ?? 0n);
        output.push(parseRegister(raw, peripheralBase + offset, inheritedAccess, endianness, derivedLookup));
    });
}

function collectCmsisClusters(
    rawClusters: any,
    peripheralBase: bigint,
    inheritedOffset: bigint,
    inheritedAccess: string | undefined,
    endianness: MemoryEndianness,
    output: SvdRegister[],
    derivedLookup: Map<string, any>
): void {
    const expanded = resolveDerivedCollection(
        asArray(rawClusters).flatMap(cluster => expandSvdDimension(cluster, 'addressOffset')),
        derivedLookup
    );
    expanded.forEach((cluster: any) => {
        const clusterOffset = inheritedOffset + (parseAddress(cluster.addressOffset) ?? 0n);
        const clusterAccess = text(cluster.access) ?? inheritedAccess;
        collectCmsisRegisters(
            cluster.register, peripheralBase, clusterOffset, clusterAccess, endianness, output, derivedLookup
        );
        collectCmsisClusters(
            cluster.cluster, peripheralBase, clusterOffset, clusterAccess, endianness, output, derivedLookup
        );
    });
}

function parseRegister(
    raw: any,
    address: bigint,
    inheritedAccess?: string,
    endianness: MemoryEndianness = 'little',
    derivedLookup: Map<string, any> = new Map()
): SvdRegister {
    const registerAccess = text(raw.access ?? raw.Access) ?? inheritedAccess;
    const registerReadAction = text(raw.readAction ?? raw.ReadAction);
    const registerModifiedWrite = text(raw.modifiedWriteValues ?? raw.ModifiedWriteValues);
    const fieldsRaw = resolveDerivedCollection(
        asArray(raw.fields?.field ?? raw.Bits?.Bit)
            .flatMap(field => expandSvdDimension(field, 'bitOffset')),
        derivedLookup
    );
    const fields: SvdField[] = fieldsRaw.map((field: any) => {
        if (typeof field === 'string') {
            const match = /^([0-9]+)\.\.([0-9]+)$/.exec(field);
            if (match) {
                const lsb = Number(match[1]);
                const msb = Number(match[2]);
                return {
                    name: `BITS_${lsb}_${msb}`,
                    bitOffset: lsb,
                    bitWidth: msb - lsb + 1,
                    enumValues: []
                };
            }
            return { name: field, bitOffset: 0, bitWidth: 1, enumValues: [] };
        }
        const range = typeof field.bitRange === 'string'
            ? /^\[(\d+):(\d+)\]$/.exec(field.bitRange)
            : undefined;
        const lsb = numberValue(field.bitOffset ?? field.lsb) ??
            (range ? Number(range[2]) : undefined);
        const msb = numberValue(field.msb);
        const width = numberValue(field.bitWidth);
        const enumerations = asArray(field.enumeratedValues?.enumeratedValue)
            .flatMap((enumerated: any) => asArray(enumerated.enumeratedValue ?? enumerated))
            .map((enumerated: any) => ({
                name: text(enumerated.name) ?? 'Unnamed',
                value: parseAddress(enumerated.value)
            }));
        return {
            name: text(field.name) ?? 'Unnamed field',
            description: text(field.description),
            bitOffset: lsb ?? 0,
            bitWidth: width ?? (msb !== undefined ? msb - (lsb ?? 0) + 1 :
                range ? Number(range[1]) - Number(range[2]) + 1 : 1),
            access: text(field.access ?? field.Access) ?? registerAccess,
            readAction: text(field.readAction ?? field.ReadAction) ?? registerReadAction,
            modifiedWriteValues: text(field.modifiedWriteValues ?? field.ModifiedWriteValues) ??
                registerModifiedWrite,
            enumValues: enumerations
        };
    });
    return {
        name: text(raw.name ?? raw.Name) ?? 'Unnamed register',
        address,
        size: numberValue(raw.size ?? raw.Size) ?? 32,
        resetValue: text(raw.resetValue ?? raw.Reset),
        access: registerAccess,
        readAction: registerReadAction,
        modifiedWriteValues: registerModifiedWrite,
        alternateRegister: text(raw.alternateRegister ?? raw.AlternateRegister),
        arrayIndex: text(raw.__svdArrayIndex),
        arrayCount: numberValue(raw.__svdArrayCount),
        endianness,
        volatile: text(raw.volatile ?? raw.Volatile)?.toLowerCase() === 'true',
        description: text(raw.description ?? raw.Description),
        fields
    };
}

function deviceToTreeItem(device: SvdDevice): SvdTreeItem {
    const peripherals = device.peripherals.map(peripheral => {
        const registers = peripheral.registers.map(register => {
        const registerAddress = `0x${register.address.toString(16).toUpperCase()}`;
            const fields = register.fields.map(field => {
                const fieldId = `${device.name}/${peripheral.name}/${register.name}/${field.name}`;
                return {
                    id: `field:${fieldId}`,
                    label: field.name,
                    kind: 'field' as const,
                    description: field.description,
                    bitOffset: field.bitOffset,
                    bitWidth: field.bitWidth,
                    address: registerAddress,
                    size: register.size,
                    enumValues: field.enumValues,
                    access: field.access,
                    readAction: field.readAction,
                    modifiedWriteValues: field.modifiedWriteValues,
                    endianness: register.endianness,
                    children: [],
                    tooltip: [
                        field.description,
                        `Bits: ${field.bitOffset}..${field.bitOffset + field.bitWidth - 1}`,
                        field.access ? `Access: ${field.access}` : undefined,
                        field.readAction ? `Read side effect: ${field.readAction}` : undefined,
                        field.modifiedWriteValues
                            ? `Modified-write behavior: ${field.modifiedWriteValues}`
                            : undefined,
                        field.enumValues.length > 0
                            ? `Values: ${field.enumValues.map(entry => `${entry.name}=${entry.value}`).join(', ')}`
                            : undefined
                    ].filter(Boolean).join('\n')
                };
            });
            const registerId = `${device.name}/${peripheral.name}/${register.name}`;
            return {
                id: `register:${registerId}`,
                label: register.name,
                kind: 'register' as const,
                address: registerAddress,
                description: register.description,
                resetValue: register.resetValue,
                access: register.access,
                readAction: register.readAction,
                modifiedWriteValues: register.modifiedWriteValues,
                alternateRegister: register.alternateRegister,
                arrayIndex: register.arrayIndex,
                arrayCount: register.arrayCount,
                endianness: register.endianness,
                volatile: register.volatile,
                size: register.size,
                children: fields,
                tooltip: [
                    register.description,
                    `Address: ${registerAddress}`,
                    register.resetValue ? `Reset: ${register.resetValue}` : undefined,
                    register.access ? `Access: ${register.access}` : undefined,
                    register.readAction ? `Read side effect: ${register.readAction}` : undefined,
                    register.modifiedWriteValues
                        ? `Modified-write behavior: ${register.modifiedWriteValues}`
                        : undefined,
                    register.alternateRegister
                        ? `Alternate register: ${register.alternateRegister}`
                        : undefined,
                    register.arrayIndex ? `Array index: ${register.arrayIndex}` : undefined,
                    register.arrayCount ? `Array size: ${register.arrayCount}` : undefined,
                    register.volatile ? 'Volatile' : undefined,
                    `Endianness: ${register.endianness}`
                ].filter(Boolean).join('\n')
            };
        });
        const baseAddress = `0x${peripheral.baseAddress.toString(16).toUpperCase()}`;
        return {
            id: `peripheral:${device.name}/${peripheral.name}`,
            label: peripheral.name,
            kind: 'peripheral' as const,
            address: baseAddress,
            description: peripheral.description,
            children: registers,
            tooltip: [peripheral.description, `Base address: ${baseAddress}`].filter(Boolean).join('\n')
        };
    });
    return {
        id: `device:${device.name}`,
        label: device.name,
        kind: 'device',
        description: device.description,
        children: peripherals
    };
}

function asArray<T>(value: T | T[] | undefined): T[] {
    if (value === undefined || value === null) {
        return [];
    }
    return Array.isArray(value) ? value : [value];
}

function expandSvdDimension(raw: any, offsetKey: 'baseAddress' | 'addressOffset' | 'bitOffset'): any[] {
    const dimValue = raw.dim ?? raw.Dim;
    if (dimValue === undefined) {
        return [raw];
    }
    const count = numberValue(dimValue);
    if (!count || count < 1 || count > 4096) {
        throw new Error(`SVD array ${text(raw.name) ?? 'unnamed'} has an invalid dimension.`);
    }
    const rawIncrement = raw.dimIncrement ?? raw.DimIncrement;
    if (rawIncrement === undefined) {
        throw new Error(`SVD array ${text(raw.name) ?? 'unnamed'} is missing dimIncrement.`);
    }
    const increment = parseAddress(rawIncrement);
    const indices = parseDimensionIndices(
        text(raw.dimIndex ?? raw.dimArrayIndex ?? raw.DimIndex ?? raw.DimArrayIndex),
        count
    );
    const baseOffset = parseAddress(raw[offsetKey]);
    return Array.from({ length: count }, (_value, index) => {
        const clone = JSON.parse(JSON.stringify(raw));
        const arrayIndex = indices[index];
        const originalName = text(clone.name ?? clone.Name) ?? 'Unnamed';
        const expandedName = originalName.includes('%s')
            ? originalName.replace(/%s/g, arrayIndex)
            : `${originalName}${arrayIndex}`;
        if (clone.name !== undefined) {
            clone.name = expandedName;
        } else {
            clone.Name = expandedName;
        }
        if (baseOffset !== undefined) {
            clone[offsetKey] = `0x${(baseOffset + BigInt(index) * increment).toString(16)}`;
        }
        clone.__svdArrayIndex = arrayIndex;
        clone.__svdArrayCount = count;
        delete clone.dim;
        delete clone.Dim;
        delete clone.dimIncrement;
        delete clone.DimIncrement;
        delete clone.dimIndex;
        delete clone.DimIndex;
        delete clone.dimArrayIndex;
        delete clone.DimArrayIndex;
        return clone;
    });
}

function parseDimensionIndices(value: string | undefined, count: number): string[] {
    if (!value) {
        return Array.from({ length: count }, (_entry, index) => String(index));
    }
    const indices: string[] = [];
    for (const part of value.split(',').map(entry => entry.trim()).filter(Boolean)) {
        const range = /^(-?\d+)\s*-\s*(-?\d+)$/.exec(part);
        if (range) {
            const start = Number(range[1]);
            const end = Number(range[2]);
            const step = start <= end ? 1 : -1;
            for (let index = start; step > 0 ? index <= end : index >= end; index += step) {
                indices.push(String(index));
            }
        } else {
            indices.push(part);
        }
    }
    if (indices.length !== count) {
        throw new Error(`SVD dimIndex contains ${indices.length} values, but dim declares ${count}.`);
    }
    return indices;
}

function resolveDerivedCollection(items: any[], externalLookup = new Map<string, any>()): any[] {
    const byName = new Map<string, any>();
    for (const item of items) {
        const name = text(item.name ?? item.Name);
        if (name) {
            byName.set(name, item);
        }
    }
    const resolve = (item: any, chain: Set<any>): any => {
        if (!item || typeof item !== 'object') {
            return item;
        }
        if (chain.has(item)) {
            throw new Error(`Circular SVD derivedFrom reference for ${text(item?.name) ?? 'unnamed item'}.`);
        }
        const reference = text(item['@_derivedFrom'] ?? item.derivedFrom ?? item.DerivedFrom);
        const clone = JSON.parse(JSON.stringify(item));
        delete clone['@_derivedFrom'];
        delete clone.derivedFrom;
        delete clone.DerivedFrom;
        if (!reference) {
            return clone;
        }
        const parent = byName.get(reference) ??
            externalLookup.get(reference) ??
            (!reference.includes('.') ? byName.get(reference) : undefined);
        if (!parent) {
            return clone;
        }
        const nextChain = new Set(chain);
        nextChain.add(item);
        return mergeSvdObjects(resolve(parent, nextChain), clone);
    };
    return items.map(item => resolve(item, new Set<any>()));
}

function mergeSvdObjects(base: any, override: any): any {
    if (Array.isArray(base) && Array.isArray(override)) {
        const result = base.map(item => JSON.parse(JSON.stringify(item)));
        for (const item of override) {
            const name = text(item?.name ?? item?.Name);
            const index = name
                ? result.findIndex(existing => text(existing?.name ?? existing?.Name) === name)
                : -1;
            if (index >= 0) {
                result[index] = mergeSvdObjects(result[index], item);
            } else {
                result.push(JSON.parse(JSON.stringify(item)));
            }
        }
        return result;
    }
    if (base && override && typeof base === 'object' && typeof override === 'object') {
        const result = { ...base };
        for (const [key, value] of Object.entries(override)) {
            if (key in result) {
                result[key] = SVD_ARRAY_TAGS.has(key)
                    ? mergeSvdObjects(asArray(result[key]), asArray(value))
                    : mergeSvdObjects(result[key], value);
            } else {
                result[key] = value;
            }
        }
        return result;
    }
    return override;
}

function text(value: any): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    const result = typeof value === 'object' ? value['#text'] : value;
    const normalized = String(result).trim();
    return normalized.length > 0 ? normalized : undefined;
}

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function numberValue(value: any): number | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    const parsed = parseAddress(value);
    return parsed === undefined ? undefined : Number(parsed);
}

function parseAddress(value: any): bigint {
    const raw = text(value);
    if (!raw) {
        return 0n;
    }
    if (/^0x[0-9a-f]+$/i.test(raw)) {
        return BigInt(raw);
    }
    if (/^[0-9]+$/.test(raw)) {
        return BigInt(raw);
    }
    throw new Error(`Invalid address value: ${raw}`);
}

function parseEndianness(value: any): MemoryEndianness {
    return text(value)?.toLowerCase() === 'big' ? 'big' : 'little';
}

function csvCell(value: string | undefined): string {
    const text = value ?? '';
    return `"${text.replace(/"/g, '""')}"`;
}

function downloadHttpsBuffer(rawUrl: string, maximumBytes: number): Promise<Buffer> {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        return Promise.reject(new Error('Enter a valid HTTPS URL.'));
    }
    if (url.protocol !== 'https:') {
        return Promise.reject(new Error('Downloads must use HTTPS.'));
    }
    return new Promise((resolve, reject) => {
        const request = https.get(url, response => {
            if (response.statusCode !== 200) {
                response.resume();
                reject(new Error(`HTTPS download failed with HTTP ${response.statusCode}.`));
                return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > maximumBytes) {
                    request.destroy(new Error(`Download exceeds the ${maximumBytes} byte limit.`));
                    return;
                }
                chunks.push(chunk);
            });
            response.on('end', () => {
                if (!response.complete) {
                    reject(new Error('HTTPS download ended before the response was complete.'));
                } else {
                    resolve(Buffer.concat(chunks));
                }
            });
            response.on('error', reject);
        });
        request.setTimeout(15000, () => request.destroy(new Error('HTTPS download timed out.')));
        request.on('error', reject);
    });
}
