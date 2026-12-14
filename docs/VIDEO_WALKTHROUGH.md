# Video walkthrough storyboard

This is a recording plan, not a recorded video. Record the extension in VS Code
with a working target or emulator; do not present the illustrative SVGs in the
README as captured product footage.

## Suggested 90-second walkthrough

| Time | Show | Narration |
| --- | --- | --- |
| 0:00–0:08 | VS Code with the RegMap Activity Bar icon | “RegMap lets you browse MCU register definitions, inspect values, and compare changes without leaving VS Code.” |
| 0:08–0:20 | Expand a loaded SVD device and peripheral; point out register/field metadata | “The SVD supplies addresses, access permissions, reset values, fields, and enumerated values. Load a local SVD or browse the licensed catalog if your device is not included.” |
| 0:20–0:33 | Show a selected project Build task or the OpenOCD setup command | “RegMap can detect common embedded project files and run a VS Code Build task before a GDB connection, after your confirmation.” |
| 0:33–0:47 | Show the backend and connected debugger status, then read a safe register | “Choose DAP, OpenOCD with SWD/JTAG, or an existing GDB server. DAP projects should use their launch configuration's preLaunchTask.” |
| 0:47–1:00 | Open Register Inspector, show a field edit and affected bits | “The Inspector decodes fields and shows recent samples. Writes require confirmation; verify the target and SVD first.” |
| 1:00–1:13 | Capture two named snapshots and compare | “Snapshots capture safe registers and report changed values and bit positions. They can also be exported or compared offline.” |
| 1:13–1:24 | Show target profile switch and backend diagnostics | “Save profiles for board/debugger combinations, and run diagnostics when a tool or server connection is not working.” |
| 1:24–1:30 | End card with repository/extension name | “Use the README for setup, settings, and troubleshooting.” |

## Recording checklist

1. Start from the repository's Extension Development Host (**F5**) or an
   installed build.
2. Use a known, safe target or emulator and a matching SVD. Avoid exposing
   private workspace paths, serial numbers, credentials, or customer data.
3. Keep the target and SVD identifiable enough to explain the example, but
   avoid implying support for unrelated MCU vendors or hardware.
4. For a write demonstration, choose a harmless register/field on a
   development target. Show the confirmation and resulting read-back; do not
   write reset or control registers on a production device.
5. Record a 1080p screen capture with readable VS Code text. Add captions for
   the backend and target; explain any emulator/remote-server setup.
6. Save the finished recording as
   `docs/media/regmap-mcu-walkthrough.mp4`, then update the
   **Screenshots and video** section in `README.md` with a link to the committed
   video or a stable hosted copy.
7. Capture genuine screenshots from the same real session and replace or
   supplement the README illustrations. Label target/model details accurately.
