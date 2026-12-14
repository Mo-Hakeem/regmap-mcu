import * as vscode from 'vscode';
import { SvdSnapshot, SvdSnapshotChange, SvdTreeItem, SvdTreeProvider } from './svdProvider';

export class RegisterInspector implements vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;
    private selected: SvdTreeItem | undefined;

    constructor(
        private readonly provider: SvdTreeProvider,
        private readonly onAction: (command: string, item: SvdTreeItem, value?: string) => void
    ) {}

    dispose(): void {
        this.panel?.dispose();
    }

    get isOpen(): boolean {
        return !!this.panel;
    }

    async open(item: SvdTreeItem): Promise<void> {
        this.selected = item;
        this.ensurePanel('Register Inspector');
        await this.render(item);
    }

    async showComparison(
        snapshot: SvdSnapshot,
        changes: SvdSnapshotChange[],
        against?: SvdSnapshot
    ): Promise<void> {
        this.selected = undefined;
        const panel = this.ensurePanel(
            against ? `${snapshot.name} vs ${against.name}` : `Snapshot: ${snapshot.name}`
        );
        const rows = changes.map(change => {
            const bits: number[] = [];
            for (let bit = 0; bit < (change.register.size ?? 32); bit++) {
                if (((change.changedMask >> BigInt(bit)) & 1n) !== 0n) {
                    bits.push(bit);
                }
            }
            return `<tr>
                <td>${escapeHtml(change.register.id.replace(/^register:/, ''))}</td>
                <td>${escapeHtml(change.register.address ?? '')}</td>
                <td>0x${change.before.toString(16).toUpperCase()}</td>
                <td>0x${change.current.toString(16).toUpperCase()}</td>
                <td>0x${change.changedMask.toString(16).toUpperCase()}</td>
                <td>${bits.map(bit => `<span class="bit">${bit}</span>`).join(' ')}</td>
            </tr>`;
        }).join('');
        panel.webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:16px}
h1{font-size:20px}.muted{color:var(--vscode-descriptionForeground);font-size:12px}
table{width:100%;border-collapse:collapse;font-size:12px;margin-top:16px}
th,td{text-align:left;padding:8px;border-bottom:1px solid var(--vscode-panel-border)}
td:nth-child(n+3){font-family:var(--vscode-editor-font-family)}
.bit{display:inline-block;padding:2px 5px;margin:1px;background:var(--vscode-inputValidation-warningBackground);border-radius:3px}
.empty{padding:20px;border:1px solid var(--vscode-panel-border);color:var(--vscode-testing-iconPassed)}
</style></head><body>
<h1>Snapshot comparison</h1>
<p class="muted">${escapeHtml(snapshot.name)}${against
                ? ` → ${escapeHtml(against.name)} • ${escapeHtml(new Date(against.time).toLocaleString())}`
                : ` • ${escapeHtml(new Date(snapshot.time).toLocaleString())} → current`}</p>
<p>${changes.length} changed register${changes.length === 1 ? '' : 's'}; changed bit positions are highlighted.</p>
${changes.length === 0
                ? '<div class="empty">No changes in the sampled registers.</div>'
                : `<table><thead><tr><th>Register</th><th>Address</th><th>Snapshot</th><th>Current</th><th>Changed mask</th><th>Changed bits</th></tr></thead><tbody>${rows}</tbody></table>`}
</body></html>`;
    }

    async refresh(): Promise<void> {
        if (this.panel && this.selected) {
            await this.render(this.selected);
        }
    }

    private async render(item: SvdTreeItem): Promise<void> {
        const panel = this.panel;
        if (!panel) {
            return;
        }
        const register = await this.provider.getRegisterFor(item);
        if (!register) {
            panel.webview.html = '<!doctype html><html><body><p>Select a register or field.</p></body></html>';
            return;
        }
        const history = await this.provider.getHistory(register);
        const bits = Math.max(1, Math.min(register.size ?? 32, 256));
        const bitRows: string[] = [];
        for (let high = bits - 1; high >= 0; high -= 32) {
            const low = Math.max(0, high - 31);
            const cells = [];
            for (let bit = high; bit >= low; bit--) {
                const isSet = register.liveValue !== undefined &&
                    ((register.liveValue >> BigInt(bit)) & 1n) === 1n;
                const changed = register.liveValue !== undefined && register.previousValue !== undefined &&
                    (((register.liveValue ^ register.previousValue) >> BigInt(bit)) & 1n) === 1n;
                cells.push(`<div class="bit ${isSet ? 'set' : ''} ${changed ? 'changed' : ''}"><span>${bit}</span><b>${isSet ? '1' : '0'}</b></div>`);
            }
            bitRows.push(`<div class="bit-row">${cells.join('')}</div>`);
        }
        const fields = register.children.map(field => {
            const enumName = field.enumValues?.find(entry => entry.value === field.liveValue)?.name;
            const access = field.access ? `<span class="badge">${escapeHtml(field.access)}</span>` : '';
            const action = field.readAction
                ? `<span class="badge warning">Read: ${escapeHtml(field.readAction)}</span>`
                : '';
            const enumControl = field.enumValues?.length
                ? `<select aria-label="Enumerated value for ${escapeAttribute(field.label)}">
                    <option value="">Choose value…</option>
                    ${field.enumValues.map(entry =>
                        `<option value="${entry.value.toString(10)}" ${entry.value === field.liveValue ? 'selected' : ''}>${escapeHtml(entry.name)} (${entry.value.toString(10)})</option>`
                    ).join('')}
                  </select>`
                : '';
            const writeButton = `<button data-command="edit" data-id="${escapeAttribute(field.id)}"${enumControl ? ' data-enum="true"' : ''}>${enumControl ? 'Set' : 'Edit'}</button>`;
            return `<tr>
                <td>${escapeHtml(field.label)}</td>
                <td>${field.bitOffset ?? 0}..${(field.bitOffset ?? 0) + (field.bitWidth ?? 1) - 1}</td>
                <td>${field.liveValue === undefined ? '—' : `0x${field.liveValue.toString(16).toUpperCase()}${enumName ? ` (${escapeHtml(enumName)})` : ''}`}</td>
                <td>${access} ${action}</td><td>${writeButton}</td>
            </tr>`;
        }).join('');
        const historyValues = history.slice(-40).map(entry => {
            try { return BigInt(entry.value); } catch { return 0n; }
        });
        const maximum = historyValues.reduce((value, sample) => sample > value ? sample : value, 0n) || 1n;
        const chart = historyValues.map((value, index) => {
            const height = Math.max(3, Number((value * 100n) / maximum));
            const sample = history[history.length - historyValues.length + index];
            return `<span title="${escapeAttribute(`${sample.value} • ${new Date(sample.time).toLocaleString()}`)}" style="height:${height}%"></span>`;
        }).join('');
        const nonce = createNonce();
        const reset = register.resetValue ? escapeHtml(register.resetValue) : 'Not specified';
        const current = register.liveValue === undefined
            ? 'Not read'
            : `0x${register.liveValue.toString(16).toUpperCase()}`;
        const changedMask = register.liveValue !== undefined && register.previousValue !== undefined
            ? register.liveValue ^ register.previousValue
            : undefined;
        const changed = changedMask ? `<p class="muted">Changed bits mask: 0x${changedMask.toString(16).toUpperCase()}</p>` : '';
        const content = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Register Inspector</title>
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:16px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin-top:22px}
.muted{color:var(--vscode-descriptionForeground);font-size:12px}
.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:16px 0}
.card{padding:10px;border:1px solid var(--vscode-panel-border);border-radius:4px}.value{font-family:var(--vscode-editor-font-family);font-size:16px}
.toolbar{display:flex;gap:8px;flex-wrap:wrap}
button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;border-radius:2px;padding:5px 10px;cursor:pointer}
button:hover{background:var(--vscode-button-hoverBackground)}
select{color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);padding:4px}
.bit-row{display:flex;overflow-x:auto;margin:4px 0}.bit{min-width:30px;text-align:center;border:1px solid var(--vscode-panel-border);font-size:10px}
.bit span,.bit b{display:block;padding:3px}.bit b{font-family:var(--vscode-editor-font-family);font-size:12px}
.bit.set b{background:var(--vscode-charts-blue);color:var(--vscode-editor-background)}
.bit.changed{outline:2px solid var(--vscode-editorWarning-foreground);outline-offset:-2px}
table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:7px;border-bottom:1px solid var(--vscode-panel-border)}
.badge{font-size:10px;padding:2px 4px;border:1px solid var(--vscode-panel-border);border-radius:3px}.warning{color:var(--vscode-editorWarning-foreground)}
.chart{height:56px;display:flex;align-items:end;gap:2px;border-bottom:1px solid var(--vscode-panel-border);padding-top:8px}
.chart span{flex:1;min-width:2px;background:var(--vscode-charts-blue);opacity:.8}
</style></head><body>
<h1>${escapeHtml(register.label)}</h1>
<div class="muted">${escapeHtml(register.id.replace(/^register:/, ''))}${register.description ? ` • ${escapeHtml(register.description)}` : ''}</div>
<div class="summary">
<div class="card"><div class="muted">Address</div><div class="value">${escapeHtml(register.address ?? 'Unknown')}</div></div>
<div class="card"><div class="muted">Current value</div><div class="value">${current}</div></div>
<div class="card"><div class="muted">Reset value</div><div class="value">${reset}</div></div>
<div class="card"><div class="muted">Access / width</div><div class="value">${escapeHtml(register.access ?? 'Unspecified')} / ${register.size ?? 32} bit</div></div>
</div>
${changed}
<div class="toolbar">
<button data-command="read" data-id="${escapeAttribute(register.id)}">Read now</button>
<button data-command="edit" data-id="${escapeAttribute(register.id)}">Edit register</button>
<button data-command="toggleFavorite" data-id="${escapeAttribute(register.id)}">${register.favorite ? 'Remove favorite' : 'Add favorite'}</button>
<button data-command="history" data-id="${escapeAttribute(register.id)}">Value history</button>
</div>
<h2>Bit view</h2>${bitRows.join('')}
${bits < (register.size ?? 32) ? '<p class="muted">Bit display limited to the lower 256 bits.</p>' : ''}
<h2>Fields</h2>
<table><thead><tr><th>Field</th><th>Bits</th><th>Value</th><th>Access / side effects</th><th></th></tr></thead>
<tbody>${fields || '<tr><td colspan="5" class="muted">No field definitions.</td></tr>'}</tbody></table>
<h2>Recent samples</h2>
<div class="chart">${chart || '<span style="height:3%"></span>'}</div>
<p class="muted">${history.length} samples retained; register reads may have hardware side effects when indicated above.</p>
${register.readAction ? `<p class="muted">SVD read action: ${escapeHtml(register.readAction)}</p>` : ''}
${register.modifiedWriteValues ? `<p class="muted">SVD modified-write behavior: ${escapeHtml(register.modifiedWriteValues)}</p>` : ''}
${register.alternateRegister ? `<p class="muted">Alternate register: ${escapeHtml(register.alternateRegister)}</p>` : ''}
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
document.addEventListener('click', event => {
 const button = event.target.closest('button[data-command]');
 if (button) {
   const value = button.dataset.enum === 'true'
     ? button.closest('tr').querySelector('select').value
     : undefined;
   if (button.dataset.enum === 'true' && !value) return;
   vscode.postMessage({command:button.dataset.command,id:button.dataset.id,value});
 }
});
</script></body></html>`;
        panel.webview.html = content;
    }

    private ensurePanel(title: string): vscode.WebviewPanel {
        if (!this.panel) {
            this.panel = vscode.window.createWebviewPanel(
                'embeddedRegisterInspector',
                title,
                vscode.ViewColumn.Beside,
                { enableScripts: true, retainContextWhenHidden: true }
            );
            this.panel.onDidDispose(() => {
                this.panel = undefined;
                this.selected = undefined;
            });
            this.panel.webview.onDidReceiveMessage(message => {
                if (typeof message?.command !== 'string' || typeof message?.id !== 'string') {
                    return;
                }
                const target = this.provider.getItemById(message.id);
                if (target) {
                    this.onAction(
                        message.command,
                        target,
                        typeof message.value === 'string' ? message.value : undefined
                    );
                }
            });
        } else {
            this.panel.title = title;
            this.panel.reveal(vscode.ViewColumn.Beside, true);
        }
        return this.panel;
    }
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]!);
}

function escapeAttribute(value: string): string {
    return escapeHtml(value);
}

function createNonce(): string {
    const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from({ length: 32 }, () => characters[Math.floor(Math.random() * characters.length)]).join('');
}
