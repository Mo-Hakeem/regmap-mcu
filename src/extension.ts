import * as vscode from 'vscode';
import { spawn } from 'child_process';
import * as net from 'net';
import { SvdTreeItem, SvdTreeProvider } from './svdProvider';
import { createDebugBackend, DebugMemoryBackend } from './debugBackend';
import { RegisterInspector } from './registerInspector';
import { RegisterListProvider } from './registerListProvider';
import { detectBuildProjects } from './projectBuild';

interface SavedTargetProfile {
    name: string;
    deviceId?: string;
    buildTaskId?: string;
    settings: Record<string, string | number | boolean | string[]>;
    savedAt: number;
}

const targetProfileSettings = [
    'debugBackend',
    'openOcdExecutable',
    'openOcdInterfaceConfig',
    'openOcdTargetConfig',
    'openOcdTransport',
    'openOcdArguments',
    'gdbHost',
    'gdbPort',
    'gdbExecutable',
    'buildBeforeConnect'
] as const;

const buildTaskStateKey = 'embeddedRegisterTool.buildTask';
const selectBuildTaskCommand = 'embeddedRegisterTool.selectBuildTask';

class BuildTaskCancelledError extends Error {}

function getBuildTaskId(task: vscode.Task): string {
    return JSON.stringify([task.source, task.name, task.definition]);
}

export function activate(context: vscode.ExtensionContext): void {
    const provider = new SvdTreeProvider(context);
    let backend: DebugMemoryBackend;
    let completedBuildBackend: DebugMemoryBackend | undefined;
    let completedBuildTaskId: string | undefined;
    let pendingBuild: Promise<void> | undefined;
    let polling: NodeJS.Timeout | undefined;
    let reading = false;
    let activeProfileName = context.workspaceState.get<string>('embeddedRegisterTool.activeTargetProfile');
    let configurationTimer: NodeJS.Timeout | undefined;
    let reconfigureBackend = false;
    let restartPolling = false;
    let targetState: 'unknown' | 'running' | 'stopped' | 'disconnected' = 'unknown';
    const output = vscode.window.createOutputChannel('RegMap');
    const resolveBuildTask = async (): Promise<vscode.Task | undefined> => {
        const selectedId = context.workspaceState.get<string>(buildTaskStateKey);
        if (!selectedId) {
            return undefined;
        }
        const tasks = await vscode.tasks.fetchTasks();
        return tasks.find(task =>
            !task.isBackground &&
            task.group?.id === vscode.TaskGroup.Build.id &&
            getBuildTaskId(task) === selectedId
        );
    };
    const executeBuildTask = async (task: vscode.Task): Promise<void> => {
        if (task.isBackground) {
            throw new Error('Background/watch tasks cannot be used as pre-connect build tasks.');
        }
        let execution: vscode.TaskExecution | undefined;
        let settled = false;
        const subscriptions: vscode.Disposable[] = [];
        let resolveCompletion!: () => void;
        let rejectCompletion!: (error: Error) => void;
        const completion = new Promise<void>((resolve, reject) => {
            resolveCompletion = resolve;
            rejectCompletion = reject;
        });
        const completionResult = completion.then(
            () => undefined,
            error => error instanceof Error ? error : new Error(String(error))
        );
        const settle = (error?: Error): void => {
            if (settled) {
                return;
            }
            settled = true;
            subscriptions.forEach(subscription => subscription.dispose());
            if (error) {
                rejectCompletion(error);
            } else {
                resolveCompletion();
            }
        };
        const matchesTask = (candidate: vscode.TaskExecution): boolean =>
            execution ? candidate === execution : candidate.task === task;

        subscriptions.push(
            vscode.tasks.onDidEndTaskProcess(event => {
                if (!matchesTask(event.execution)) {
                    return;
                }
                if (event.exitCode === 0) {
                    settle();
                } else {
                    settle(new Error(
                        `Build task "${task.name}" failed` +
                        (event.exitCode === undefined ? ' or was terminated.' : ` with exit code ${event.exitCode}.`)
                    ));
                }
            }),
            vscode.tasks.onDidEndTask(event => {
                if (matchesTask(event.execution)) {
                    settle(new Error(
                        `Build task "${task.name}" ended without a process exit code; success could not be verified.`
                    ));
                }
            })
        );

        try {
            execution = await vscode.tasks.executeTask(task);
        } catch (error) {
            subscriptions.forEach(subscription => subscription.dispose());
            throw error;
        }
        const completionError = await completionResult;
        subscriptions.forEach(subscription => subscription.dispose());
        if (completionError) {
            throw completionError;
        }
    };
    const detectWorkspaceBuildProjects = async () => {
        const files = await vscode.workspace.findFiles(
            '**/{CMakeLists.txt,Makefile,makefile,GNUmakefile,platformio.ini,west.yml,*.uvprojx,*.ewp,.cproject}',
            '**/{node_modules,.git,out,build,dist}/**',
            100
        );
        return detectBuildProjects(files.map(file => vscode.workspace.asRelativePath(file, false)));
    };
    const chooseBuildTask = async (): Promise<vscode.Task | undefined> => {
        const [tasks, projects] = await Promise.all([
            vscode.tasks.fetchTasks(),
            detectWorkspaceBuildProjects()
        ]);
        const buildTasks = tasks.filter(task =>
            !task.isBackground && task.group?.id === vscode.TaskGroup.Build.id);
        const detectedSystems = projects.map(project => project.system);
        if (buildTasks.length === 0) {
            const detected = detectedSystems.length > 0
                ? `Detected ${detectedSystems.join(', ')} project files, but no VS Code tasks are marked as Build.`
                : 'No recognized C/C++ project build files or VS Code Build tasks were detected.';
            vscode.window.showWarningMessage(
                `${detected} Create or mark a task with the "build" group in .vscode/tasks.json, then select it here.`
            );
            return undefined;
        }
        const hint = detectedSystems.length > 0
            ? `Detected: ${detectedSystems.join(', ')}.`
            : 'No supported project build files detected.';
        const selected = await vscode.window.showQuickPick(
            buildTasks.map(task => ({
                label: task.name,
                description: task.source,
                detail: `${task.group?.isDefault ? 'Default build task' : 'Build task'} · ${task.definition.type}`,
                task
            })),
            { placeHolder: `${hint} Select a workspace Build task.` }
        );
        return selected?.task;
    };
    const runTaskWithConfirmation = async (
        task: vscode.Task,
        confirmLabel: string
    ): Promise<boolean> => {
        const choice = await vscode.window.showWarningMessage(
            `Run workspace task "${task.name}" from ${task.source}? Review the task definition; workspace tasks can execute arbitrary commands.`,
            { modal: true },
            confirmLabel
        );
        if (choice !== confirmLabel) {
            return false;
        }
        output.appendLine(`Starting workspace build task: ${task.name} (${task.source})`);
        output.show(true);
        try {
            await executeBuildTask(task);
        } catch (error) {
            const message = errorMessage(error);
            output.appendLine(`Build task failed: ${message}`);
            vscode.window.showErrorMessage(`RegMap build task failed: ${message}`);
            throw error;
        }
        output.appendLine(`Build task succeeded: ${task.name}`);
        if (context.workspaceState.get<string>(buildTaskStateKey) === getBuildTaskId(task)) {
            completedBuildBackend = backend;
            completedBuildTaskId = getBuildTaskId(task);
        }
        return true;
    };
    const beforeBackendConnect = async (): Promise<void> => {
        const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
        if (config.get<'dap' | 'openocd-gdb' | 'gdb-remote'>('debugBackend', 'dap') === 'dap' ||
            !config.get<boolean>('buildBeforeConnect', false) ||
            (completedBuildBackend === backend &&
                completedBuildTaskId === context.workspaceState.get<string>(buildTaskStateKey))) {
            return;
        }
        if (pendingBuild) {
            await pendingBuild;
            return;
        }
        pendingBuild = (async () => {
            let task = await resolveBuildTask();
            if (!task) {
                const action = await vscode.window.showWarningMessage(
                    'Select a VS Code Build task before connecting to the target.',
                    'Select Build Task'
                );
                if (action) {
                    await vscode.commands.executeCommand(selectBuildTaskCommand);
                    task = await resolveBuildTask();
                }
            }
            if (!task) {
                throw new BuildTaskCancelledError('No build task selected.');
            }
            const completed = await runTaskWithConfirmation(task, 'Build and Connect');
            if (!completed) {
                throw new BuildTaskCancelledError('Build before connect was cancelled.');
            }
        })();
        try {
            await pendingBuild;
        } finally {
            pendingBuild = undefined;
        }
    };
    backend = createDebugBackend(beforeBackendConnect);
    provider.setBackend(backend);
    const targetStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    targetStatus.text = '$(debug-start) Register target: unknown';
    targetStatus.show();
    const treeView = vscode.window.createTreeView<SvdTreeItem>('embeddedRegisterToolView', {
        treeDataProvider: provider,
        showCollapseAll: true
    });
    const favoritesProvider = new RegisterListProvider(provider, 'favorites');
    const recentProvider = new RegisterListProvider(provider, 'recent');
    const favoritesView = vscode.window.createTreeView<SvdTreeItem>('embeddedRegisterFavoritesView', {
        treeDataProvider: favoritesProvider
    });
    const recentView = vscode.window.createTreeView<SvdTreeItem>('embeddedRegisterRecentView', {
        treeDataProvider: recentProvider
    });
    const inspector = new RegisterInspector(
        provider,
        (command, item, value) => {
            void vscode.commands.executeCommand(`embeddedRegisterTool.${command}`, item, value);
        }
    );
    targetStatus.command = 'embeddedRegisterTool.showConnectionDetails';
    context.subscriptions.push(
        treeView, favoritesView, recentView, favoritesProvider, recentProvider, inspector,
        provider, output, targetStatus
    );

    const readRegisters = async (
        registers: readonly SvdTreeItem[],
        automatic: boolean
    ): Promise<void> => {
        if (reading || registers.length === 0) {
            return;
        }
        const unsafe = registers.filter(register => !provider.isSafeToAutoRead(register));
        const readSideEffects = registers.filter(register =>
            !!register.readAction || register.children.some(field => !!field.readAction));
        const writeOnly = registers.filter(register =>
            ['writeonly', 'write'].includes((register.access ?? '').toLowerCase().replace(/[-_ ]/g, '')));
        if (automatic && unsafe.length > 0) {
            const safe = registers.filter(register => provider.isSafeToAutoRead(register));
            targetStatus.text =
                `$(warning) Skipped ${unsafe.length} unsafe register(s) ` +
                `(${readSideEffects.length} read side effects, ${writeOnly.length} write-only)`;
            registers = safe;
            if (registers.length === 0) {
                return;
            }
        } else if (!automatic && (readSideEffects.length > 0 || writeOnly.length > 0)) {
            const choice = await vscode.window.showWarningMessage(
                `Reading ${registers.length} selected register(s) may be unsafe: ${readSideEffects.length} declare SVD read side effects and ${writeOnly.length} are marked write-only. Continue once?`,
                { modal: true },
                'Read once'
            );
            if (choice !== 'Read once') {
                return;
            }
        }
        reading = true;
        try {
            await provider.readRegisterValues(registers);
            targetStatus.text = targetState === 'unknown'
                ? `$(debug-start) ${backend.name}: run state unknown`
                : `$(debug-start) ${backend.name}: ${targetState}`;
            targetStatus.tooltip = targetState === 'unknown'
                ? 'Memory access succeeded, but the backend cannot report whether the target is running.'
                : `Debugger-reported state: ${targetState}`;
            void inspector.refresh();
        } catch (error) {
            if (error instanceof BuildTaskCancelledError) {
                targetStatus.text = '$(debug-pause) Build cancelled; no target connection attempted';
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            targetStatus.text = `$(warning) Register read failed`;
            targetStatus.tooltip = message;
            vscode.window.setStatusBarMessage(`RegMap: ${message}`, 5000);
        } finally {
            reading = false;
        }
    };

    const resolveRegisters = async (items: readonly SvdTreeItem[]): Promise<SvdTreeItem[]> => {
        const registers = await Promise.all(items.map(item => provider.getRegisterFor(item)));
        return registers.filter((item): item is SvdTreeItem => !!item);
    };

    const readSelection = async (): Promise<void> => {
        const registers = await resolveRegisters(treeView.selection);
        await readRegisters(registers, false);
    };

    const readFavorites = async (): Promise<void> => {
        const favorites = await provider.getFavoriteRegisters();
        await readRegisters(await provider.getAutoReadRegisters(favorites), true);
    };

    const refreshAfterWrite = async (
        register: SvdTreeItem,
        expectedValue?: bigint
    ): Promise<void> => {
        const verifyWrites = vscode.workspace.getConfiguration('embeddedRegisterTool')
            .get<boolean>('verifyWrites', true);
        if (provider.isSafeToAutoRead(register) && verifyWrites) {
            try {
                await provider.readRegisterValues([register]);
                if (expectedValue !== undefined && register.liveValue !== expectedValue) {
                    vscode.window.showWarningMessage(
                        `Write was sent, but read-back verification differs: expected 0x${expectedValue.toString(16).toUpperCase()}, received 0x${register.liveValue?.toString(16).toUpperCase() ?? 'unknown'}.`
                    );
                }
            } catch (error) {
                register.liveValue = undefined;
                register.children.forEach(field => { field.liveValue = undefined; });
                provider.refresh();
                vscode.window.showWarningMessage(
                    `Write was sent, but read-back verification failed: ${errorMessage(error)}`
                );
            }
            void inspector.refresh();
            return;
        }
        register.liveValue = undefined;
        register.children.forEach(field => { field.liveValue = undefined; });
        provider.refresh();
        void inspector.refresh();
        targetStatus.text = provider.isSafeToAutoRead(register)
            ? '$(warning) Write sent; read-back verification disabled'
            : '$(warning) Write sent; readback skipped due to SVD restrictions';
    };

    const startPolling = (): void => {
        if (polling) {
            clearInterval(polling);
            polling = undefined;
        }
        const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
        if (config.get<'live' | 'paused' | 'manual'>('valueMode', 'paused') === 'live') {
            targetStatus.tooltip = config.get<boolean>('allowLivePolling', false)
                ? 'Live polling is permitted while running/unknown; the debugger may halt or affect the target.'
                : 'Automatic polling is limited to a reported stopped state. Enable allowLivePolling to override.';
            polling = setInterval(() => {
                const allowRunningReads = config.get<boolean>('allowLivePolling', false);
                if (targetState === 'stopped' || allowRunningReads) {
                    void readFavorites();
                }
            }, config.get<number>('pollIntervalMs', 500));
        }
    };

    startPolling();
    context.subscriptions.push(
        vscode.debug.onDidStartDebugSession(() => {
            targetState = 'running';
            targetStatus.text = '$(debug-start) Register target: running';
        }),
        vscode.debug.onDidTerminateDebugSession(() => {
            targetState = 'disconnected';
            targetStatus.text = '$(debug-disconnect) Register target: disconnected';
        }),
        vscode.debug.registerDebugAdapterTrackerFactory('*', {
            createDebugAdapterTracker: () => ({
                onDidSendMessage: message => {
                    if (message.type === 'event' && message.event === 'stopped') {
                        targetState = 'stopped';
                        targetStatus.text = '$(debug-pause) Register target: stopped';
                        const mode = vscode.workspace.getConfiguration('embeddedRegisterTool')
                            .get<'live' | 'paused' | 'manual'>('valueMode', 'paused');
                        const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
                        const reason = message.body?.reason;
                        const refreshBreakpoint = reason === 'breakpoint' &&
                            config.get<boolean>('autoRefreshOnBreakpoint', true);
                        const refreshPause = reason === 'pause' &&
                            config.get<boolean>('autoRefreshOnPause', true);
                        if ((mode === 'paused' || mode === 'live') &&
                            (refreshBreakpoint || refreshPause)) {
                            void readFavorites();
                        }
                    } else if (message.type === 'event' && message.event === 'continued') {
                        targetState = 'running';
                        targetStatus.text = '$(debug-start) Register target: running';
                    }
                }
            })
        }),
        treeView.onDidChangeSelection(event => {
            const selected = event.selection[0];
            if (selected) {
                void inspector.open(selected);
            }
            if (vscode.workspace.getConfiguration('embeddedRegisterTool')
                .get<'live' | 'paused' | 'manual'>('valueMode', 'paused') === 'paused') {
                void resolveRegisters(event.selection).then(registers => readRegisters(
                    registers,
                    true
                ));
            }
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('embeddedRegisterTool')) {
                const backendSettings = [
                    'debugBackend',
                    'gdbExecutable',
                    'gdbHost',
                    'gdbPort',
                    'openOcdExecutable',
                    'openOcdInterfaceConfig',
                    'openOcdTargetConfig',
                    'openOcdTransport',
                    'openOcdArguments'
                ];
                if (event.affectsConfiguration('embeddedRegisterTool.buildBeforeConnect')) {
                    completedBuildBackend = undefined;
                    completedBuildTaskId = undefined;
                }
                reconfigureBackend ||= backendSettings.some(setting =>
                    event.affectsConfiguration(`embeddedRegisterTool.${setting}`));
                if ([
                    'valueMode',
                    'allowLivePolling',
                    'pollIntervalMs'
                ].some(setting => event.affectsConfiguration(`embeddedRegisterTool.${setting}`))) {
                    restartPolling = true;
                }
                if (configurationTimer) {
                    clearTimeout(configurationTimer);
                }
                configurationTimer = setTimeout(() => {
                    if (reconfigureBackend) {
                        backend = createDebugBackend(beforeBackendConnect);
                        provider.setBackend(backend);
                        completedBuildBackend = undefined;
                        completedBuildTaskId = undefined;
                        targetState = 'unknown';
                        targetStatus.text = activeProfileName
                            ? `$(debug-start) ${backend.name}: profile ${activeProfileName}`
                            : `$(debug-start) Register target: ${targetState}`;
                        reconfigureBackend = false;
                    }
                    if (restartPolling) {
                        startPolling();
                        restartPolling = false;
                    }
                    configurationTimer = undefined;
                }, 100);
            }
        }),
        { dispose: () => {
            if (polling) {
                clearInterval(polling);
            }
            if (configurationTimer) {
                clearTimeout(configurationTimer);
            }
        } }
    );

    context.subscriptions.push(
        vscode.commands.registerCommand(selectBuildTaskCommand, async () => {
            const selected = await chooseBuildTask();
            if (!selected) {
                return undefined;
            }
            await context.workspaceState.update(buildTaskStateKey, getBuildTaskId(selected));
            completedBuildBackend = undefined;
            completedBuildTaskId = undefined;
            vscode.window.showInformationMessage(
                `Selected firmware build task "${selected.name}" (${selected.source}).`
            );
            return selected;
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.runBuildTask', async () => {
            let task = await resolveBuildTask();
            if (!task) {
                const action = await vscode.window.showWarningMessage(
                    'Select a VS Code Build task before running the firmware build.',
                    'Select Build Task'
                );
                if (action) {
                    task = await vscode.commands.executeCommand<vscode.Task | undefined>(
                        selectBuildTaskCommand
                    );
                }
            }
            if (!task) {
                return;
            }
            try {
                const completed = await runTaskWithConfirmation(task, 'Run Build Task');
                if (completed) {
                    vscode.window.showInformationMessage(`Build task succeeded: ${task.name}.`);
                }
            } catch (error) {
                output.appendLine(`Build task failed: ${errorMessage(error)}`);
                output.show(true);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.select', (item?: SvdTreeItem) => {
            const selected = item ?? treeView.selection[0];
            if (selected) {
                void inspector.open(selected);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.openInspector', (item?: SvdTreeItem) => {
            const selected = item ?? treeView.selection[0];
            if (selected) {
                void inspector.open(selected);
            } else {
                vscode.window.showInformationMessage('Select a register or field to inspect.');
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.edit', async (
            item?: SvdTreeItem,
            requestedValue?: string
        ) => {
            const selected = item ?? treeView.selection[0];
            if (!selected || (selected.kind !== 'register' && selected.kind !== 'field')) {
                vscode.window.showInformationMessage('Select a register or field first.');
                return;
            }
            const register = (await resolveRegisters([selected]))[0];
            if (!register) {
                vscode.window.showErrorMessage('Could not resolve the selected register.');
                return;
            }
            const readHasSideEffect = !!register.readAction || !!selected.readAction ||
                register.children.some(field => !!field.readAction);
            if (selected.kind === 'field' &&
                (readHasSideEffect || !!register.modifiedWriteValues || !!selected.modifiedWriteValues)) {
                vscode.window.showErrorMessage(
                    'Field-level read-modify-write is disabled for this register because its SVD declares read or write side effects. Write the full register value explicitly instead.'
                );
                return;
            }
            const access = (selected.access ?? register.access ?? '').toLowerCase().replace(/[-_ ]/g, '');
            if (access === 'readonly' || access === 'read') {
                vscode.window.showWarningMessage(`${selected.label} is read-only according to its SVD.`);
                return;
            }
            if (selected.kind === 'field' && (access === 'writeonly' || access === 'write')) {
                vscode.window.showErrorMessage(
                    'Field writes require reading the existing register value; this field is write-only.'
                );
                return;
            }
            const initialValue = selected.kind === 'field'
                ? selected.liveValue?.toString(10)
                : register.liveValue?.toString(10) ?? register.resetValue;
            let response = requestedValue;
            if (response !== undefined) {
                try {
                    parseEditValue(response, selected);
                } catch (error) {
                    vscode.window.showErrorMessage(`Invalid enumerated value: ${errorMessage(error)}`);
                    return;
                }
            } else {
                response = await vscode.window.showInputBox({
                    prompt: `Enter ${selected.kind === 'field' ? 'field' : 'register'} value for ${selected.label}:`,
                    value: initialValue,
                    placeHolder: 'Example: 0x1A2B or 123',
                    validateInput: value => {
                        try {
                            parseEditValue(value, selected);
                            return undefined;
                        } catch (error) {
                            return error instanceof Error ? error.message : 'Invalid value';
                        }
                    }
                });
            }
            if (response === undefined) {
                return;
            }
            const confirmWrites = vscode.workspace.getConfiguration('embeddedRegisterTool')
                .get<boolean>('confirmWrites', true);
            const writeSemantics = selected.modifiedWriteValues ?? register.modifiedWriteValues;
            const registerSize = register.size ?? 32;
            const fieldOffset = selected.bitOffset ?? 0;
            const fieldWidth = selected.bitWidth ?? 1;
            const affectedMask = selected.kind === 'field'
                ? ((1n << BigInt(fieldWidth)) - 1n) << BigInt(fieldOffset)
                : (1n << BigInt(registerSize)) - 1n;
            const affectedBits = selected.kind === 'field'
                ? `bits ${fieldOffset}..${fieldOffset + fieldWidth - 1}`
                : `all register bits 0..${registerSize - 1}`;
            const safetyDetails = [
                `Affected ${affectedBits} (mask 0x${affectedMask.toString(16).toUpperCase()}).`,
                `SVD access: ${access || 'unspecified'}.`,
                register.readAction ? `Read action: ${register.readAction}.` : undefined,
                writeSemantics ? `Modified-write behavior: ${writeSemantics}.` : undefined
            ].filter(Boolean).join(' ');
            if (confirmWrites || writeSemantics) {
                const choice = await vscode.window.showWarningMessage(
                    `Write ${response} to ${selected.label} at ${register.address}? ${safetyDetails}`,
                    { modal: true },
                    'Write'
                );
                if (choice !== 'Write') {
                    return;
                }
            }
            try {
                const width = Math.ceil((register.size ?? 32) / 8);
                const address = BigInt(register.address!);
                let value = parseEditValue(response, selected);
                const readable = access !== 'writeonly' && access !== 'write';
                const canReadCurrentValue = readable && !readHasSideEffect;
                const oldValue = canReadCurrentValue
                    ? await backend.read(address, width, register.endianness)
                    : register.liveValue;
                if (selected.kind === 'field' && oldValue === undefined) {
                    throw new Error('Cannot safely edit a field without the current register value.');
                }
                if (selected.kind === 'field') {
                    value = (oldValue! & ~affectedMask) | (value << BigInt(fieldOffset));
                }
                if (value >= (1n << BigInt(width * 8))) {
                    throw new Error(`Value does not fit in ${width * 8} bits.`);
                }
                if (oldValue !== undefined) {
                    register.previousValue = oldValue;
                }
                await backend.write(address, value, width, register.endianness);
                await refreshAfterWrite(register, writeSemantics ? undefined : value);
                vscode.window.showInformationMessage(`Updated ${selected.label}.`);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`Could not update ${selected.label}: ${message}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.restoreResetValue', async (item?: SvdTreeItem) => {
            const selected = item ?? treeView.selection[0];
            if (!selected || selected.kind !== 'register' || !selected.resetValue) {
                vscode.window.showInformationMessage('Select a register with an SVD reset value.');
                return;
            }
            const access = (selected.access ?? '').toLowerCase().replace(/[-_ ]/g, '');
            if (access === 'readonly' || access === 'read') {
                vscode.window.showWarningMessage(`${selected.label} is read-only according to its SVD.`);
                return;
            }
            const size = selected.size ?? 32;
            const writeDetails = [
                `Affected all register bits 0..${size - 1}.`,
                selected.access ? `SVD access: ${selected.access}.` : undefined,
                selected.readAction ? `Read action: ${selected.readAction}.` : undefined,
                selected.modifiedWriteValues
                    ? `Modified-write behavior: ${selected.modifiedWriteValues}.`
                    : undefined
            ].filter(Boolean).join(' ');
            const choice = await vscode.window.showWarningMessage(
                `Write reset value ${selected.resetValue} to ${selected.label} at ${selected.address}? ${writeDetails}`,
                { modal: true },
                'Write reset value'
            );
            if (choice !== 'Write reset value') {
                return;
            }
            try {
                const width = Math.ceil((selected.size ?? 32) / 8);
                const value = parseUserValue(selected.resetValue);
                const readHasSideEffect = !!selected.readAction ||
                    selected.children.some(field => !!field.readAction);
                const previous = access === 'writeonly' || access === 'write' || readHasSideEffect
                    ? selected.liveValue
                    : await backend.read(BigInt(selected.address!), width, selected.endianness);
                if (previous !== undefined) {
                    selected.previousValue = previous;
                }
                await backend.write(BigInt(selected.address!), value, width, selected.endianness);
                await refreshAfterWrite(
                    selected,
                    selected.modifiedWriteValues ? undefined : value
                );
            } catch (error) {
                vscode.window.showErrorMessage(`Could not restore ${selected.label}: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.undoWrite', async (item?: SvdTreeItem) => {
            const selected = item ?? treeView.selection[0];
            if (!selected || selected.kind !== 'register' || selected.previousValue === undefined) {
                vscode.window.showInformationMessage('No previous register value is available to restore.');
                return;
            }
            const access = (selected.access ?? '').toLowerCase().replace(/[-_ ]/g, '');
            if (access === 'readonly' || access === 'read') {
                vscode.window.showWarningMessage(`${selected.label} is read-only according to its SVD.`);
                return;
            }
            const size = selected.size ?? 32;
            const choice = await vscode.window.showWarningMessage(
                `Restore previous value 0x${selected.previousValue.toString(16).toUpperCase()} to ${selected.label}? Affected all register bits 0..${size - 1}.${selected.modifiedWriteValues ? ` Modified-write behavior: ${selected.modifiedWriteValues}.` : ''}`,
                { modal: true },
                'Restore'
            );
            if (choice !== 'Restore') {
                return;
            }
            try {
                await backend.write(
                    BigInt(selected.address!),
                    selected.previousValue,
                    Math.ceil((selected.size ?? 32) / 8),
                    selected.endianness
                );
                await refreshAfterWrite(
                    selected,
                    selected.modifiedWriteValues ? undefined : selected.previousValue
                );
            } catch (error) {
                vscode.window.showErrorMessage(`Could not restore ${selected.label}: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.loadSvd', async () => {
            const result = await vscode.window.showOpenDialog({
                canSelectMany: false,
                canSelectFolders: false,
                canSelectFiles: true,
                filters: { 'SVD/XML files': ['svd', 'xml'] }
            });
            if (result?.[0]) {
                try {
                    await provider.loadSvdFile(result[0].fsPath);
                } catch (error) {
                    vscode.window.showErrorMessage(`Could not load SVD: ${errorMessage(error)}`);
                }
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.downloadSvd', async () => {
            const url = await vscode.window.showInputBox({
                prompt: 'HTTPS URL of a vendor SVD file',
                placeHolder: 'https://.../device.svd',
                validateInput: value => /^https:\/\//i.test(value) ? undefined : 'Only HTTPS URLs are allowed.'
            });
            if (url) {
                try {
                    await provider.downloadSvdFromUrl(url);
                } catch (error) {
                    vscode.window.showErrorMessage(`Could not download SVD: ${errorMessage(error)}`);
                }
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.browseSvdCatalog', async () => {
            let catalog;
            try {
                catalog = await provider.getLicensedCatalog();
            } catch (error) {
                vscode.window.showErrorMessage(`Could not load SVD catalog: ${errorMessage(error)}`);
                return;
            }
            const selected = await vscode.window.showQuickPick(
                catalog.map(entry => ({
                    label: `${entry.vendor}: ${entry.fileName}`,
                    description: `Vendor license: ${entry.licensePath}`,
                    detail: entry.path,
                    entry
                })),
                { placeHolder: 'Search MCU or vendor in the licensed CMSIS-SVD catalog' }
            );
            if (!selected) {
                return;
            }
            const review = await vscode.window.showWarningMessage(
                `Review the vendor license before importing ${selected.entry.fileName}.\n${selected.entry.licenseUrl}`,
                { modal: true },
                'Open license'
            );
            if (review !== 'Open license') {
                return;
            }
            await vscode.env.openExternal(vscode.Uri.parse(selected.entry.licenseUrl));
            const consent = await vscode.window.showWarningMessage(
                `Confirm that you reviewed the vendor terms and are permitted to use ${selected.entry.fileName}.`,
                { modal: true },
                'I reviewed the license'
            );
            if (consent !== 'I reviewed the license') {
                return;
            }
            try {
                await provider.downloadCatalogSvd(selected.entry);
            } catch (error) {
                vscode.window.showErrorMessage(`Could not import catalog SVD: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.search', async () => {
            const matches = await provider.findRegisters();
            const selected = await vscode.window.showQuickPick(
                matches.map(match => ({
                    label: `${match.favorite ? '[FAVORITE] ' : ''}${match.id.replace(/^register:/, '')}`,
                    description: `${match.address}${match.liveValue === undefined ? '' : ` = 0x${match.liveValue.toString(16).toUpperCase()}`}`,
                    item: match
                })),
                { placeHolder: 'Search register...' }
            );
            if (selected) {
                provider.clearFilter();
                await treeView.reveal(selected.item, { select: true, focus: true, expand: true });
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.filter', async () => {
            const devices = await provider.getDevices();
            const deviceChoice = await vscode.window.showQuickPick([
                { label: 'All devices', id: undefined },
                ...devices.map(device => ({ label: device.label, id: device.id }))
            ], { placeHolder: 'Filter by SVD device' });
            if (!deviceChoice) {
                return;
            }
            let peripheralId: string | undefined;
            if (deviceChoice.id) {
                const device = devices.find(item => item.id === deviceChoice.id)!;
                const peripheralChoice = await vscode.window.showQuickPick([
                    { label: 'All peripherals', id: undefined },
                    ...device.children.map(peripheral => ({
                        label: peripheral.label,
                        description: peripheral.address,
                        id: peripheral.id
                    }))
                ], { placeHolder: `Filter ${device.label} by peripheral` });
                if (!peripheralChoice) {
                    return;
                }
                peripheralId = peripheralChoice.id;
            }
            const query = await vscode.window.showInputBox({
                prompt: 'Optional name/address filter (leave empty for all)',
                placeHolder: 'e.g. GPIO or 0x4002'
            });
            if (query === undefined) {
                return;
            }
            provider.setFilter({
                deviceId: deviceChoice.id,
                peripheralId,
                query: query.trim() || undefined
            });
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.clearFilter', () => provider.clearFilter()),
        vscode.commands.registerCommand('embeddedRegisterTool.browseDevices', async () => {
            const devices = await provider.getDevices();
            const selected = await vscode.window.showQuickPick(
                devices.map(device => ({
                    label: device.label,
                    description: `${device.children.length} peripherals`,
                    item: device
                })),
                { placeHolder: 'Browse loaded SVD device definitions' }
            );
            if (selected) {
                provider.clearFilter();
                await treeView.reveal(selected.item, { focus: true, expand: true });
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.showFavorites', async () => {
            const favorites = await provider.getFavoriteRegisters();
            if (favorites.length === 0) {
                vscode.window.showInformationMessage('No favorite registers yet. Use a register context menu to add one.');
                return;
            }
            const selected = await vscode.window.showQuickPick(
                favorites.map(register => ({
                    label: register.id.replace(/^register:/, ''),
                    description: register.address,
                    item: register
                })),
                { placeHolder: 'Favorite registers' }
            );
            if (selected) {
                provider.clearFilter();
                await treeView.reveal(selected.item, { select: true, focus: true, expand: true });
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.toggleFavorite', async (item?: SvdTreeItem) => {
            const selected = item ?? treeView.selection[0];
            if (selected?.kind === 'register') {
                await provider.toggleFavorite(selected);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.read', async (item?: SvdTreeItem) => {
            const selected = item ? [item] : treeView.selection;
            await readRegisters(await resolveRegisters(selected), false);
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.refresh', async () => {
            await readSelection();
            provider.refresh();
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.export', async () => {
            const format = await vscode.window.showQuickPick(['JSON', 'CSV'], {
                placeHolder: 'Export register definitions and current values'
            });
            if (!format) {
                return;
            }
            const uri = await vscode.window.showSaveDialog({
                filters: format === 'JSON' ? { JSON: ['json'] } : { CSV: ['csv'] }
            });
            if (uri) {
                try {
                    await provider.exportSvd(format.toLowerCase() as 'json' | 'csv', uri);
                    vscode.window.showInformationMessage(`Exported register data to ${uri.fsPath}`);
                } catch (error) {
                    vscode.window.showErrorMessage(`Export failed: ${errorMessage(error)}`);
                }
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.history', async (item?: SvdTreeItem) => {
            const selected = item ?? treeView.selection[0];
            if (!selected || (selected.kind !== 'register' && selected.kind !== 'field')) {
                vscode.window.showInformationMessage('Select a register or field to view its read history.');
                return;
            }
            const history = await provider.getHistory(selected);
            if (history.length === 0) {
                vscode.window.showInformationMessage('No register samples have been recorded yet.');
                return;
            }
            const choice = await vscode.window.showQuickPick(
                history.slice().reverse().map(entry => ({
                    label: entry.value,
                    description: new Date(entry.time).toLocaleString()
                })),
                { placeHolder: `Recent values for ${selected.label}` }
            );
            if (choice) {
                output.appendLine(`${selected.id}\t${choice.description}\t${choice.label}`);
                output.show(true);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.captureSnapshot', async () => {
            const name = await vscode.window.showInputBox({
                prompt: 'Name this register snapshot',
                value: new Date().toLocaleString()
            });
            if (name === undefined) {
                return;
            }
            try {
                const snapshot = await provider.captureSnapshot(name.trim() || 'Snapshot');
                vscode.window.showInformationMessage(
                    `Captured "${snapshot.name}" with ${Object.keys(snapshot.values).length} safe register values.`
                );
            } catch (error) {
                vscode.window.showErrorMessage(`Snapshot failed: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.compareSnapshot', async () => {
            const snapshots = await provider.getSnapshots();
            if (snapshots.length === 0) {
                vscode.window.showInformationMessage('Capture a snapshot before comparing values.');
                return;
            }
            const selected = await vscode.window.showQuickPick(
                snapshots.map(snapshot => ({
                    label: snapshot.name,
                    description: new Date(snapshot.time).toLocaleString(),
                    detail: `${Object.keys(snapshot.values).length} register values`,
                    snapshot
                })),
                { placeHolder: 'Choose a saved snapshot to compare with current target values' }
            );
            if (!selected) {
                return;
            }
            const safe = await provider.getAutoReadRegisters(await provider.findRegisters());
            if (safe.length > 500) {
                const consent = await vscode.window.showWarningMessage(
                    `Read ${safe.length} registers to compare the snapshot?`,
                    { modal: true },
                    'Read and compare'
                );
                if (consent !== 'Read and compare') {
                    return;
                }
            }
            try {
                await provider.readRegisterValues(safe);
                const changes = await provider.compareSnapshot(selected.snapshot.id);
                output.clear();
                output.appendLine(`Snapshot comparison: ${selected.snapshot.name}`);
                output.appendLine(`Changed registers: ${changes.length}`);
                output.appendLine('Register\tAddress\tSnapshot\tCurrent\tChanged bits');
                for (const change of changes) {
                    const changedBits: number[] = [];
                    for (let bit = 0; bit < (change.register.size ?? 32); bit++) {
                        if (((change.changedMask >> BigInt(bit)) & 1n) !== 0n) {
                            changedBits.push(bit);
                        }
                    }
                    output.appendLine([
                        change.register.id.replace(/^register:/, ''),
                        change.register.address ?? '',
                        `0x${change.before.toString(16).toUpperCase()}`,
                        `0x${change.current.toString(16).toUpperCase()}`,
                        changedBits.join(',')
                    ].join('\t'));
                }
                await inspector.showComparison(selected.snapshot, changes);
            } catch (error) {
                vscode.window.showErrorMessage(`Snapshot comparison failed: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.compareSnapshots', async () => {
            const snapshots = await provider.getSnapshots();
            if (snapshots.length < 2) {
                vscode.window.showInformationMessage('Capture or import at least two snapshots to compare them.');
                return;
            }
            const picks = snapshots.map(snapshot => ({
                label: snapshot.name,
                description: new Date(snapshot.time).toLocaleString(),
                detail: `${Object.keys(snapshot.values).length} register values`,
                snapshot
            }));
            const before = await vscode.window.showQuickPick(picks, {
                placeHolder: 'Choose the baseline snapshot'
            });
            if (!before) {
                return;
            }
            const after = await vscode.window.showQuickPick(
                picks.filter(item => item.snapshot.id !== before.snapshot.id),
                { placeHolder: 'Choose the snapshot to compare against the baseline' }
            );
            if (!after) {
                return;
            }
            try {
                const changes = await provider.compareSnapshots(
                    before.snapshot.id,
                    after.snapshot.id
                );
                await inspector.showComparison(before.snapshot, changes, after.snapshot);
            } catch (error) {
                vscode.window.showErrorMessage(`Snapshot comparison failed: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.exportSnapshot', async () => {
            const snapshots = await provider.getSnapshots();
            if (snapshots.length === 0) {
                vscode.window.showInformationMessage('There are no snapshots to export.');
                return;
            }
            const selected = await vscode.window.showQuickPick(
                snapshots.map(snapshot => ({
                    label: snapshot.name,
                    description: new Date(snapshot.time).toLocaleString(),
                    snapshot
                })),
                { placeHolder: 'Select a snapshot to export' }
            );
            if (!selected) {
                return;
            }
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.file(`${selected.snapshot.name.replace(/[^a-zA-Z0-9._-]/g, '_')}.register-snapshot.json`),
                filters: { 'Register snapshots': ['json'] }
            });
            if (!uri) {
                return;
            }
            try {
                await provider.exportSnapshot(selected.snapshot.id, uri);
                vscode.window.showInformationMessage(`Exported snapshot to ${uri.fsPath}`);
            } catch (error) {
                vscode.window.showErrorMessage(`Snapshot export failed: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.importSnapshot', async () => {
            const uris = await vscode.window.showOpenDialog({
                canSelectMany: false,
                canSelectFiles: true,
                canSelectFolders: false,
                filters: { 'Register snapshots': ['json'] }
            });
            if (!uris?.[0]) {
                return;
            }
            try {
                const snapshot = await provider.importSnapshot(uris[0]);
                vscode.window.showInformationMessage(
                    `Imported "${snapshot.name}" with ${Object.keys(snapshot.values).length} register values.`
                );
            } catch (error) {
                vscode.window.showErrorMessage(`Snapshot import failed: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.readMemory', async () => {
            const addressText = await vscode.window.showInputBox({
                prompt: 'Start address (hexadecimal or decimal)',
                placeHolder: '0x40020000',
                validateInput: value => {
                    try { parseUserValue(value); return undefined; }
                    catch (error) { return errorMessage(error); }
                }
            });
            if (!addressText) {
                return;
            }
            const lengthText = await vscode.window.showInputBox({
                prompt: 'Number of bytes to read (maximum 256)',
                value: '64',
                validateInput: value => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 256
                    ? undefined : 'Enter a length from 1 to 256.'
            });
            if (!lengthText) {
                return;
            }
            const address = parseUserValue(addressText);
            const length = Number(lengthText);
            const readChoice = await vscode.window.showWarningMessage(
                'Raw memory reads may access memory-mapped registers with read side effects. Continue?',
                { modal: true },
                'Read memory'
            );
            if (readChoice !== 'Read memory') {
                return;
            }
            try {
                output.clear();
                output.appendLine(`Memory at 0x${address.toString(16).toUpperCase()}`);
                for (let offset = 0; offset < length; offset += 16) {
                    const bytes: string[] = [];
                    const rowLength = Math.min(16, length - offset);
                    for (let column = 0; column < rowLength;) {
                        const remaining = rowLength - column;
                        const width = remaining >= 4 ? 4 : remaining >= 2 ? 2 : 1;
                        const value = await backend.read(address + BigInt(offset + column), width);
                        for (let index = 0; index < width; index++) {
                            bytes.push(Number((value >> BigInt(index * 8)) & 0xffn)
                                .toString(16).padStart(2, '0'));
                        }
                        column += width;
                    }
                    output.appendLine(`0x${(address + BigInt(offset)).toString(16).padStart(8, '0')}: ${bytes.join(' ')}`);
                }
                output.show(true);
            } catch (error) {
                vscode.window.showErrorMessage(`Memory read failed: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.selectCore', async () => {
            if (!backend.getExecutionContexts || !backend.selectExecutionContext) {
                vscode.window.showInformationMessage(
                    `${backend.name} does not expose selectable cores/threads.`
                );
                return;
            }
            try {
                const contexts = await backend.getExecutionContexts();
                if (contexts.length === 0) {
                    vscode.window.showInformationMessage('The debugger did not report any selectable cores/threads.');
                    return;
                }
                const selected = await vscode.window.showQuickPick(
                    contexts.map(context => ({
                        label: context.name,
                        description: `Thread/core ID ${context.id}`,
                        id: context.id
                    })),
                    { placeHolder: 'Select the GDB thread/core used for subsequent memory access' }
                );
                if (!selected) {
                    return;
                }
                await backend.selectExecutionContext(selected.id);
                vscode.window.showInformationMessage(`Selected debugger context ${selected.label}.`);
            } catch (error) {
                vscode.window.showErrorMessage(`Could not select debugger context: ${errorMessage(error)}`);
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.showConnectionDetails', async () => {
            const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
            const session = vscode.debug.activeDebugSession;
            const details = [
                `Backend: ${backend.name}`,
                `Target state: ${targetState}`,
                activeProfileName ? `Profile: ${activeProfileName}` : undefined,
                session ? `VS Code session: ${session.name} (${session.type})` : undefined,
                `GDB endpoint: ${config.get<string>('gdbHost', '127.0.0.1')}:${config.get<number>('gdbPort', 3333)}`,
                config.get<string>('debugBackend', 'dap') === 'openocd-gdb'
                    ? `OpenOCD transport: ${config.get<string>('openOcdTransport', 'swd').toUpperCase()}`
                    : undefined,
                config.get<string>('openOcdInterfaceConfig')
                    ? `Probe config: ${config.get<string>('openOcdInterfaceConfig')}`
                    : undefined,
                config.get<string>('openOcdTargetConfig')
                    ? `Target config: ${config.get<string>('openOcdTargetConfig')}`
                    : undefined
            ].filter(Boolean).join('\n');
            const action = await vscode.window.showInformationMessage(details, 'Open Settings');
            if (action) {
                await vscode.commands.executeCommand(
                    'workbench.action.openSettings',
                    'embeddedRegisterTool'
                );
            }
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.saveTargetProfile', async () => {
            const name = await vscode.window.showInputBox({
                prompt: 'Name this debugger and SVD profile',
                placeHolder: 'e.g. STM32F4 on ST-Link'
            });
            if (!name?.trim()) {
                return;
            }
            const devices = await provider.getDevices();
            const deviceChoice = await vscode.window.showQuickPick([
                { label: 'No device filter', deviceId: undefined },
                ...devices.map(device => ({ label: device.label, deviceId: device.id }))
            ], { placeHolder: 'Associate an SVD device with this profile (optional)' });
            if (!deviceChoice) {
                return;
            }
            const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
            const settings: Record<string, string | number | boolean | string[]> = {};
            for (const setting of targetProfileSettings) {
                if (setting === 'gdbPort') {
                    settings[setting] = config.get<number>(setting, 3333);
                } else if (setting === 'openOcdArguments') {
                    settings[setting] = config.get<string[]>(setting, []);
                } else if (setting === 'buildBeforeConnect') {
                    settings[setting] = config.get<boolean>(setting, false);
                } else {
                    settings[setting] = config.get<string>(setting, '');
                }
            }
            const profile: SavedTargetProfile = {
                name: name.trim(),
                deviceId: deviceChoice.deviceId,
                buildTaskId: context.workspaceState.get<string>(buildTaskStateKey),
                settings,
                savedAt: Date.now()
            };
            const profiles = context.workspaceState.get<SavedTargetProfile[]>(
                'embeddedRegisterTool.targetProfiles',
                []
            );
            const normalizedName = profile.name.toLowerCase();
            const updated = [
                profile,
                ...profiles.filter(entry => entry.name.toLowerCase() !== normalizedName)
            ];
            await context.workspaceState.update('embeddedRegisterTool.targetProfiles', updated);
            activeProfileName = profile.name;
            await context.workspaceState.update('embeddedRegisterTool.activeTargetProfile', profile.name);
            vscode.window.showInformationMessage(`Saved target profile "${profile.name}".`);
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.switchTargetProfile', async () => {
            const profiles = context.workspaceState.get<SavedTargetProfile[]>(
                'embeddedRegisterTool.targetProfiles',
                []
            );
            if (profiles.length === 0) {
                vscode.window.showInformationMessage('No target profiles are saved for this workspace.');
                return;
            }
            const selected = await vscode.window.showQuickPick(
                profiles.map(profile => ({
                    label: profile.name,
                    description: profile.deviceId ? `SVD: ${profile.deviceId.replace(/^device:/, '')}` : 'All loaded SVDs',
                    profile
                })),
                { placeHolder: 'Switch debugger, probe, target, endpoint, and SVD profile' }
            );
            if (!selected) {
                return;
            }
            const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
            await Promise.all(targetProfileSettings.map(async setting => {
                const value = selected.profile.settings[setting];
                if (value !== undefined) {
                    await config.update(setting, value, vscode.ConfigurationTarget.Workspace);
                }
            }));
            await context.workspaceState.update(buildTaskStateKey, selected.profile.buildTaskId);
            completedBuildBackend = undefined;
            completedBuildTaskId = undefined;
            activeProfileName = selected.profile.name;
            await context.workspaceState.update('embeddedRegisterTool.activeTargetProfile', activeProfileName);
            targetState = 'unknown';
            const deviceExists = !selected.profile.deviceId ||
                (await provider.getDevices()).some(device => device.id === selected.profile.deviceId);
            if (!deviceExists) {
                provider.clearFilter();
                vscode.window.showWarningMessage(
                    `Profile "${selected.profile.name}" was applied, but its saved SVD device is not currently loaded.`
                );
            } else {
                provider.setFilter(selected.profile.deviceId
                    ? { deviceId: selected.profile.deviceId }
                    : {});
            }
            targetStatus.text = `$(debug-start) ${backend.name}: profile ${activeProfileName}`;
            vscode.window.showInformationMessage(`Applied target profile "${activeProfileName}".`);
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.deleteTargetProfile', async () => {
            const profiles = context.workspaceState.get<SavedTargetProfile[]>(
                'embeddedRegisterTool.targetProfiles',
                []
            );
            if (profiles.length === 0) {
                vscode.window.showInformationMessage('No target profiles are saved for this workspace.');
                return;
            }
            const selected = await vscode.window.showQuickPick(
                profiles.map(profile => ({ label: profile.name, profile })),
                { placeHolder: 'Select a saved target profile to delete' }
            );
            if (!selected) {
                return;
            }
            const confirmation = await vscode.window.showWarningMessage(
                `Delete target profile "${selected.profile.name}"?`,
                { modal: true },
                'Delete'
            );
            if (confirmation !== 'Delete') {
                return;
            }
            await context.workspaceState.update(
                'embeddedRegisterTool.targetProfiles',
                profiles.filter(profile => profile.name !== selected.profile.name)
            );
            if (activeProfileName === selected.profile.name) {
                activeProfileName = undefined;
                await context.workspaceState.update('embeddedRegisterTool.activeTargetProfile', undefined);
            }
            vscode.window.showInformationMessage(`Deleted target profile "${selected.profile.name}".`);
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.diagnoseBackend', async () => {
            const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
            const backendKind = config.get<'dap' | 'openocd-gdb' | 'gdb-remote'>('debugBackend', 'dap');
            output.clear();
            output.appendLine(`Debugger diagnostics — ${new Date().toLocaleString()}`);
            output.appendLine(`Backend: ${backend.name}`);
            if (backendKind !== 'dap') {
                const gdbPath = config.get<string>('gdbExecutable', 'gdb');
                const gdbProbe = await probeExecutableVersion(gdbPath);
                output.appendLine(`${gdbProbe.ok ? 'OK' : 'FAILED'} GDB (${gdbPath}): ${gdbProbe.output}`);
                if (backendKind === 'openocd-gdb') {
                    const openOcdPath = config.get<string>('openOcdExecutable', 'openocd');
                    const openOcdProbe = await probeExecutableVersion(openOcdPath);
                    output.appendLine(
                        `${openOcdProbe.ok ? 'OK' : 'FAILED'} OpenOCD (${openOcdPath}): ${openOcdProbe.output}`
                    );
                    output.appendLine(
                        config.get<string>('openOcdInterfaceConfig', '')
                            ? `Configured probe: ${config.get<string>('openOcdInterfaceConfig')}`
                            : 'MISSING probe config: run Configure OpenOCD Probe and Target.'
                    );
                    output.appendLine(
                        config.get<string>('openOcdTargetConfig', '')
                            ? `Configured target: ${config.get<string>('openOcdTargetConfig')}`
                            : 'MISSING target config: run Configure OpenOCD Probe and Target.'
                    );
                } else {
                    const host = config.get<string>('gdbHost', '127.0.0.1');
                    const port = config.get<number>('gdbPort', 3333);
                    const reachable = await probeTcpEndpoint(host, port);
                    output.appendLine(
                        `${reachable ? 'OK' : 'FAILED'} GDB server ${host}:${port} ${reachable ? 'accepts TCP connections' : 'is unreachable; start the server and verify host/port/firewall settings'}.`
                    );
                }
            } else {
                const session = vscode.debug.activeDebugSession;
                output.appendLine(session
                    ? `OK active VS Code debug session: ${session.name} (${session.type})`
                    : 'FAILED no active VS Code debug session; start a compatible debugger first.');
            }

            const safeRegisters = await provider.getAutoReadRegisters(await provider.findRegisters());
            if (backendKind === 'dap' && !vscode.debug.activeDebugSession) {
                output.appendLine('Memory capability test skipped because no DAP session is active.');
            } else if (safeRegisters.length === 0) {
                output.appendLine('Memory capability test skipped: load an SVD with a safe register first.');
            } else {
                const selected = await vscode.window.showQuickPick(
                    safeRegisters.map(register => ({
                        label: register.id.replace(/^register:/, ''),
                        description: register.address,
                        register
                    })),
                    { placeHolder: 'Select a safe SVD register for a one-time backend read test' }
                );
                if (selected) {
                    const proceed = await vscode.window.showWarningMessage(
                        `Read ${selected.register.label} at ${selected.register.address} once? The SVD reports no read side effect; incorrect SVD data can still cause target-specific effects.`,
                        { modal: true },
                        'Test read'
                    );
                    if (proceed === 'Test read') {
                        try {
                            const value = await backend.read(
                                BigInt(selected.register.address!),
                                Math.ceil((selected.register.size ?? 32) / 8),
                                selected.register.endianness
                            );
                            output.appendLine(
                                `OK memory read: ${selected.register.label} = 0x${value.toString(16).toUpperCase()}`
                            );
                        } catch (error) {
                            output.appendLine(`FAILED memory read: ${errorMessage(error)}`);
                        }
                    } else {
                        output.appendLine('Memory capability test cancelled by the user.');
                    }
                } else {
                    output.appendLine('Memory capability test skipped by the user.');
                }
            }
            output.show(true);
        }),
        vscode.commands.registerCommand('embeddedRegisterTool.setupOpenOcd', async () => {
            const interfaces = [
                { label: 'ST-Link', path: 'interface/stlink.cfg' },
                { label: 'J-Link', path: 'interface/jlink.cfg' },
                { label: 'CMSIS-DAP', path: 'interface/cmsis-dap.cfg' },
                { label: 'Custom interface configuration…', path: '' }
            ];
            let selectedInterface = await vscode.window.showQuickPick(interfaces, {
                placeHolder: 'Select debug probe'
            });
            if (!selectedInterface) {
                return;
            }
            if (!selectedInterface.path) {
                const customInterface = await vscode.window.showInputBox({
                    prompt: 'OpenOCD interface configuration path',
                    placeHolder: 'interface/vendor-probe.cfg'
                });
                if (!customInterface) {
                    return;
                }
                selectedInterface = { label: customInterface, path: customInterface };
            }
            const targetOptions = [
                { label: 'STM32F0/F1', path: 'target/stm32f1x.cfg' },
                { label: 'STM32F4', path: 'target/stm32f4x.cfg' },
                { label: 'STM32F7', path: 'target/stm32f7x.cfg' },
                { label: 'STM32H7', path: 'target/stm32h7x.cfg' },
                { label: 'Nordic nRF52', path: 'target/nrf52.cfg' },
                { label: 'NXP LPC17xx', path: 'target/lpc17xx.cfg' },
                { label: 'Custom target configuration…', path: '' }
            ];
            let targetChoice = await vscode.window.showQuickPick(targetOptions, {
                placeHolder: 'Select an installed OpenOCD target config (or enter a custom path)'
            });
            if (!targetChoice) {
                return;
            }
            if (!targetChoice.path) {
                const customTarget = await vscode.window.showInputBox({
                    prompt: 'OpenOCD target configuration path',
                    placeHolder: 'target/vendor-mcu.cfg'
                });
                if (!customTarget) {
                    return;
                }
                targetChoice = { label: customTarget, path: customTarget };
            }
            if (!targetChoice.path.trim()) {
                return;
            }
            const transport = await vscode.window.showQuickPick(['swd', 'jtag'], {
                placeHolder: 'Select physical debug transport'
            });
            if (!transport) {
                return;
            }
            const config = vscode.workspace.getConfiguration('embeddedRegisterTool');
            await config.update('openOcdInterfaceConfig', selectedInterface.path, vscode.ConfigurationTarget.Workspace);
            await config.update('openOcdTargetConfig', targetChoice.path, vscode.ConfigurationTarget.Workspace);
            await config.update('openOcdTransport', transport, vscode.ConfigurationTarget.Workspace);
            await config.update('debugBackend', 'openocd-gdb', vscode.ConfigurationTarget.Workspace);
            vscode.window.showInformationMessage(
                `OpenOCD configured for ${selectedInterface.label} and ${targetChoice.label} over ${transport.toUpperCase()}. Verify both config files exist in your OpenOCD installation.`
            );
        })
    );
}

export function deactivate(): void {}

function parseEditValue(value: string, item: SvdTreeItem): bigint {
    const enumeration = item.kind === 'field'
        ? item.enumValues?.find(entry => entry.name.toLowerCase() === value.trim().toLowerCase())
        : undefined;
    const parsed = enumeration?.value ?? parseUserValue(value);
    if (item.kind === 'field' && parsed >= (1n << BigInt(item.bitWidth ?? 1))) {
        throw new Error(`Value is wider than the ${item.bitWidth ?? 1}-bit ${item.label} field.`);
    }
    return parsed;
}

function parseUserValue(value: string): bigint {
    const trimmed = value.trim();
    if (/^0x[0-9a-f]+$/i.test(trimmed)) {
        return BigInt(trimmed);
    }
    if (/^[0-9]+$/.test(trimmed)) {
        return BigInt(trimmed);
    }
    throw new Error('Use a decimal value or hexadecimal value beginning with 0x.');
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function probeExecutableVersion(executable: string): Promise<{ ok: boolean; output: string }> {
    return new Promise(resolve => {
        let output = '';
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (ok: boolean, message: string): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            resolve({ ok, output: (output || message).trim().slice(-2000) });
        };
        let child;
        try {
            child = spawn(executable, ['--version'], { windowsHide: true, shell: false });
        } catch (error) {
            finish(false, errorMessage(error));
            return;
        }
        child.stdout.on('data', data => { output = `${output}${data.toString()}`.slice(-2000); });
        child.stderr.on('data', data => { output = `${output}${data.toString()}`.slice(-2000); });
        child.once('error', error => finish(false, error.message));
        child.once('close', code => finish(code === 0, `Process exited with code ${code}.`));
        timer = setTimeout(() => {
            child.kill();
            finish(false, 'Version check timed out after 5 seconds.');
        }, 5000);
    });
}

function probeTcpEndpoint(host: string, port: number): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        const socket = net.createConnection({ host, port });
        const finish = (reachable: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            socket.destroy();
            resolve(reachable);
        };
        socket.setTimeout(1500, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}
