# RegMap — MCU Register Explorer

Browse MCU register definitions in VS Code, read values through a compatible
debugger, and write register or field values with confirmation.

> **Important:** The SVD describes the register map; the debugger backend
> provides target access. A matching SVD and a working debug connection are
> both required for meaningful live values. Incorrect SVD data or register
> writes can affect hardware.

## Why use it?

- **See what a value means.** Navigate device → peripheral → register → field;
  inspect addresses, access permissions, reset values, bit ranges, and
  enumerated values.
- **Keep the debugger in context.** Read and inspect register values next to
  your source code in VS Code, rather than switching tools to look up bit
  definitions.
- **Use the debugger you already have.** Read/write through a compatible active
  VS Code Debug Adapter Protocol (DAP) session, OpenOCD plus GDB, or an
  existing GDB remote endpoint.
- **Reduce risky reads and writes.** Automatic reads skip SVD-marked
  read-side-effect registers; manual reads and writes explain the risk and ask
  before proceeding. Field-level read/modify/write is blocked when the SVD
  reports unsafe write semantics.
- **Compare behavior over time.** Keep favorites and history, capture/import
  snapshots, and review changed registers and bit positions.
- **Switch setups faster.** Save workspace target profiles for different
  boards, probes, debugger endpoints, transports, and SVD devices.

## Quick start

### Run from this source checkout

1. Open this folder in VS Code and run `npm install`.
2. Press **F5** and choose **Run RegMap — MCU Register Explorer** if prompted. This
   opens an Extension Development Host with the extension loaded.
3. Open **RegMap** from the Activity Bar.
4. The bundled example SVDs load automatically. Expand a device and peripheral,
   then select a register.
5. To see live values, configure and start one of the debugger backends below.
   Without a target connection, the tree still shows SVD metadata and reset
   values where present; it cannot provide live target state.

For an already installed extension, open its Activity Bar view. Use the
**Load SVD File**, **Download SVD from HTTPS URL**, or **Browse Licensed SVD
Catalog** command to load the definition for your device.

### Connect a target

Choose the backend in **Settings → Extensions → RegMap — MCU Register Explorer**:

| Backend | Use it when | Requirements |
| --- | --- | --- |
| `dap` (default) | A VS Code debug session is already running | The active adapter must implement DAP `readMemory` and `writeMemory`. Adapter support varies. |
| `openocd-gdb` | Connecting to supported physical hardware | Install OpenOCD and GDB; configure an interface/probe, target, and `swd` or `jtag` transport. |
| `gdb-remote` | A GDB server is already running, including a compatible emulator | Configure host, port, and GDB executable. Start the server/emulator separately; this extension does not launch it. |

For OpenOCD, run **RegMap — MCU Register Explorer: Configure OpenOCD Probe and
Target** from the Command Palette, or set the paths and transport in Settings.
The quick-pick presets include ST-Link, J-Link, and CMSIS-DAP interface
configurations, plus custom interface/target paths. Preset files must exist in
your OpenOCD installation. SWD/JTAG availability depends on the probe,
OpenOCD build, target configuration, wiring, and MCU.

For QEMU, Renode, or another emulator, select `gdb-remote` and point it at the
emulator's GDB server. Compatibility depends on that emulator exposing memory
access through GDB. The extension supports emulator-backed sessions; it is not
limited to connected hardware.

After configuration, use **RegMap — MCU Register Explorer: Run Backend Diagnostics**
to check configured executables and server reachability. If the backend
supports a safe register read, the diagnostic may ask you to select and approve
one; it does not scan arbitrary addresses.

### Build before connecting

RegMap detects common embedded project files for CMake, GNU Make, PlatformIO,
Zephyr west, Keil MDK, IAR EWARM, and Eclipse CDT. Detection is a hint; RegMap
does not guess or silently execute a build command. Create a VS Code task in
your project with `"group": "build"`, then run **RegMap: Select Firmware Build
Task**. The selected task is saved with the current workspace and target
profile.

Run **RegMap: Run Firmware Build Task** to build explicitly, or enable
`embeddedRegisterTool.buildBeforeConnect` to be prompted to run the selected
task before the first OpenOCD/GDB memory connection. Task commands can execute
arbitrary project commands, so inspect the task before approving it. RegMap
does not add a flash step itself; a user-selected task may include one, so
review the task definition before approving it.

With DAP, the debug session is already running before RegMap accesses it. Use
`preLaunchTask` in your project's debugger launch configuration to build before
starting that session. CompileDB is not required: its `compile_commands.json`
helps tools such as clangd understand compiler flags, but does not define a
reliable full-project build step.

### Read and inspect registers

1. Expand the loaded device and peripheral tree.
2. Select a register, then use its **Read** action or run **Read Register
   Values**. Some targets only allow memory access while paused.
3. Open the register's context menu and choose **Open Register Inspector**.
   The inspector shows current/reset values, address, width/access, bit view,
   decoded fields, recent samples, and changed bits when prior values exist.
4. Right-click a register to add it to **Register Favorites** or inspect
   **Recent Registers** from the Explorer.
5. Use **Filter Devices and Peripherals** to narrow the tree by device,
   peripheral, or register name.

The read mode is controlled by `embeddedRegisterTool.valueMode`:

| Mode | Behavior |
| --- | --- |
| `paused` (default) | Refresh safe favorite registers after a reported pause/breakpoint; manually read selected registers as needed. |
| `manual` | Read only when you explicitly request it. |
| `live` | Poll safe favorite registers at `pollIntervalMs`; live polling is still blocked unless `allowLivePolling` is enabled. |

Automatic polling excludes registers marked with SVD read side effects.
Explicitly requesting a read of a side-effect or write-only register prompts
for confirmation. The debugger may halt the target or have other effects while
servicing reads; check your adapter/server documentation.

### Edit a register or field

Use **Edit Register Value** on a register or field. Register writes accept a
value; field writes update the selected bit range when safe. The tool shows the
affected bits and SVD write semantics before confirmation. If the SVD provides
enumerated values, the Register Inspector offers those choices.

Writes are target operations, not edits to the SVD. Confirm that the selected
device, address, access permissions, and SVD are correct before proceeding.
`confirmWrites` and `verifyWrites` are enabled by default. Safe writes are read
back for verification when possible; the value comparison is skipped when the
SVD declares modified-write behavior. **Write SVD Reset Value** writes the
metadata's reset value; it does not reset the device.

## Features

- **SVD loading:** bundled examples, local `.svd`/`.xml` files, HTTPS URLs, and
  an on-demand licensed catalog based on a pinned
  [cmsis-svd-data](https://github.com/cmsis-svd/cmsis-svd-data) snapshot.
  Catalog entries are offered only when a license file is found; review the
  specific upstream license before downloading. SVD files are not redistributed
  with this extension.
- **SVD browsing:** device/peripheral/register/field tree; register addresses,
  reset values, access, bit ranges, enumerations, arrays, `derivedFrom`, and
  alternate-register relationships.
- **Debug access:** DAP memory requests, OpenOCD/GDB with SWD or JTAG, and
  existing GDB remote servers.
- **Register workflows:** live/paused/manual read modes, field/register edits,
  reset-value write, previous-value restore, history, favorites, recents,
  filtering, JSON/CSV export, and memory-range reads.
- **Snapshots:** capture safe register values, import/export versioned snapshot
  JSON, compare a snapshot to current values, or compare two snapshots with
  changed masks and bit positions.
- **Target profiles:** save and switch workspace-specific backend, probe,
  transport, GDB, and SVD-device settings.
- **Multi-core targets:** select a reported GDB/MI core or thread when the
  server exposes selectable contexts. DAP and GDB servers vary; this is not
  universal.
- **Build task integration:** detect common project files, select an existing
  VS Code Build task, run it explicitly, or opt into a confirmation before
  connecting through OpenOCD/GDB.

## Screenshots and video

The images below are **illustrative UI mockups**, not captures of a running
debug session. Values and device names are examples; live presentation depends
on the SVD and target.

![Illustration of the register tree and Register Inspector](docs/media/register-inspector.png)

![Illustration of target profiles and backend diagnostics](docs/media/profile-diagnostics.png)

![Illustration of a register snapshot comparison](docs/media/snapshot-comparison.png)

A recorded product video is not included yet. The [video walkthrough
storyboard](docs/VIDEO_WALKTHROUGH.md) has a short narration, shot list, and
capture checklist for recording the actual extension with your own target (or
an emulator).

## MCU, vendor, and emulator support

The extension is **vendor-agnostic**, but it does not certify or guarantee every
MCU family. It can display a device when a compatible SVD is loaded; live
access also requires a debugger backend that supports that target. The bundled
`resources/*.svd` files are examples, not a comprehensive production MCU
catalog. They include an STMicroelectronics STM32F401 sample plus the
non-production TESTMCU and ExampleSemi HeavyMCU examples. For devices not
included, load a vendor-provided SVD or choose an appropriately licensed
catalog entry.

For hardware, the practical compatibility matrix is the intersection of:

1. The target's SVD/register map.
2. The probe and MCU support in the installed OpenOCD/debug adapter.
3. The selected transport (SWD or JTAG), target config, and physical setup.

DAP or GDB remote can also be used with compatible emulators. There is no
separate native extension dependency: DAP uses the active VS Code adapter;
OpenOCD/GDB backends use external executables.

## Settings

Open **Settings** and search for `RegMap`.

| Setting | Default | Purpose |
| --- | --- | --- |
| `embeddedRegisterTool.debugBackend` | `dap` | `dap`, `openocd-gdb`, or `gdb-remote`. |
| `embeddedRegisterTool.valueMode` | `paused` | `live`, `paused`, or `manual` reads. |
| `embeddedRegisterTool.allowLivePolling` | `false` | Allow automatic reads while the target is running or its state is unknown. |
| `embeddedRegisterTool.pollIntervalMs` | `500` | Live polling interval; minimum 100 ms. |
| `embeddedRegisterTool.autoRefreshOnBreakpoint` | `true` | Refresh safe favorites on breakpoint stops. |
| `embeddedRegisterTool.autoRefreshOnPause` | `true` | Refresh safe favorites on pause events. |
| `embeddedRegisterTool.confirmWrites` | `true` | Ask before register/field writes. |
| `embeddedRegisterTool.verifyWrites` | `true` | Read back and verify a write when safe and supported. |
| `embeddedRegisterTool.buildBeforeConnect` | `false` | Ask to run the selected Build task before the first OpenOCD/GDB memory connection. DAP users should configure `preLaunchTask`. |
| `embeddedRegisterTool.openOcdExecutable` | `openocd` | OpenOCD executable path/name. |
| `embeddedRegisterTool.openOcdInterfaceConfig` | empty | Probe interface config, e.g. `interface/stlink.cfg`. |
| `embeddedRegisterTool.openOcdTargetConfig` | empty | Target config, e.g. `target/stm32f4x.cfg`. |
| `embeddedRegisterTool.openOcdTransport` | `swd` | OpenOCD transport: `swd` or `jtag`. |
| `embeddedRegisterTool.gdbExecutable` | `gdb` | GDB executable path/name. |
| `embeddedRegisterTool.gdbHost` / `gdbPort` | `127.0.0.1` / `3333` | Existing GDB server endpoint. |

## Troubleshooting

- **No devices or registers:** confirm the tree view is open and an SVD loaded.
  Try **Load SVD File** or **Browse Licensed SVD Catalog**.
- **No live values:** confirm a debug session/server is active, the backend is
  correct, and the SVD register address matches the target. For DAP, verify the
  adapter supports memory requests. For OpenOCD/GDB, verify executable paths,
  target/interface configs, and the selected server endpoint.
- **Reads fail while running:** pause the target or switch to manual/paused
  reading. Some adapters permit memory access only while stopped.
- **Live polling does not start:** `allowLivePolling` is `false` by default.
  Enable it only if the selected debugger can safely read while running.
- **Read/write is blocked or prompts:** check the SVD's access and side-effect
  metadata. The safety checks are intentional; do not override them unless you
  understand the target-specific consequences.
- **OpenOCD preset not found:** install the interface/target config files or
  use the custom configuration paths. Presets do not install OpenOCD or its
  config files.
- **Multi-core selection unavailable:** the backend must report selectable
  contexts; many adapters/targets do not.
- **No build task available:** create a workspace task in `.vscode/tasks.json`
  and set its group to `"build"`, then run **RegMap: Select Firmware Build
  Task**. RegMap detects project files but does not infer a potentially
  incorrect build command.

Run **Run Backend Diagnostics** and inspect the **RegMap**
Output panel for additional details.

## Developer guide

### Build, test, and launch

```sh
npm install
npm test
```

In VS Code, press **F5** to launch the Extension Development Host. The launch
configuration compiles the extension before starting it.

When `QEMU_SYSTEM_ARM` and `GDB_EXECUTABLE` are set, `npm test` also exercises
memory access against QEMU MPS2-AN385 and thread selection against a two-CPU
QEMU `virt` target. Set `TEST_LIVE_SVD_CATALOG=1` to exercise the pinned catalog
index, or `TEST_SVD_FILE` to include an external vendor SVD in parser tests.
Physical hardware validation requires a connected probe and target.

### Code map

- [src/extension.ts](src/extension.ts) — activation, VS Code commands/views,
  configuration, profile management, diagnostics, and read/write orchestration.
- [src/svdProvider.ts](src/svdProvider.ts) — SVD parsing and tree data,
  register values, safety rules, history, and snapshots.
- [src/debugBackend.ts](src/debugBackend.ts) — DAP, OpenOCD/GDB, and GDB remote
  memory backends.
- [src/registerInspector.ts](src/registerInspector.ts) — Inspector and snapshot
  comparison webviews.
- [src/registerListProvider.ts](src/registerListProvider.ts) — Favorites and
  Recent Registers views.
- [src/projectBuild.ts](src/projectBuild.ts) — embedded project build-file
  detection used to guide task selection.
- [tests/](tests) — parser/provider tests and GDB/MI/QEMU integration tests.

When adding an SVD file, confirm its accuracy and license. Do not describe a
target as hardware-supported based on SVD parsing alone; verify it with the
intended debug adapter/probe and, where possible, a real or emulated target.
