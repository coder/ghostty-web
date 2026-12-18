# Manual regression checklist

Run the dev demo from this checkout, not the published npm demo. It opens a real
shell on your machine. Keep it on loopback and stop it with Ctrl+C when done.

```sh
bun install --frozen-lockfile
(cd demo && bun install --frozen-lockfile)
bun run build:wasm
bun run demo:dev
```

Open <http://127.0.0.1:8000/demo/>. Wait for **Connected**, then click the canvas.
These commands assume Bash or Zsh. Use a fresh tab if you need a clean session.

## 1. Links and synchronized output

Run this as one block. For about five seconds an application updates a hidden link
under `READY`. While `READY` is visible, hover it, Ctrl/Cmd-click and double-click it.

```sh
printf '\033[2J\033[HREADY'
for i in 1 2 3 4 5 6 7 8 9 10; do
  printf '\033[?2026h\033[H\033]8;;https://example.org/hidden\007HIDDEN\033]8;;\007'
  sleep 0.5
  printf '\033[H\033[2KREADY\033[?2026l'
done
printf '\033[H\033[2K\033]8;;https://example.org/visible\007OPEN\033]8;;\007\n'
```

- [ ] `HIDDEN` never flashes, opens a tab or ends up on the clipboard.
- [ ] Once `OPEN` appears, Ctrl/Cmd-click opens `https://example.org/visible` once.

## 2. History, wrapping and selection

```sh
printf '  key=value 日本語 café\n'
printf '/src/'; printf 'long-path/%.0s' {1..25}; printf 'file.ts\n'
```

- [ ] Double-click `key` to select `key=value`. Double-click in the middle of the
      path and paste into a text editor. The whole path is on one line.
- [ ] Double-click `日本語`, hold the second press and drag into `café`. Release.
      The clipboard contains `日本語 café`, not just the last word.
- [ ] Triple-click the indented line. Both leading spaces are included.
- [ ] Run `seq 1 500; for i in {501..550}; do echo "$i"; sleep 0.1; done`.
      Scroll up while it prints. Your reading position stays put. Drag above the
      canvas to select older lines. Release outside. Scrolling stops. Resize the
      window and check the selection still refers to the same text.
- [ ] Type `echo back` and press Enter. The viewport follows the prompt again.

## 3. Editor, alternate screen and keyboard

- [ ] Run `vim -Nu NONE -n -i NONE`, type `i`, enter some Unicode text, then use
      Escape, arrows, `u`, Ctrl+R and `:q!`. No duplicate characters, stale editor
      rows or missing shell history. Try the IME or dead keys you normally use.
- [ ] Run `tmux -L ghostty-check -f /dev/null new-session`, then `stty size`.
      Resize the browser and run it again. The dimensions change. Split the pane
      with Ctrl+B then `%`. Run `exit` in each pane to return to the original shell.
- [ ] Switch to another tab while `sleep 2; echo visible-again` runs. On return,
      the output appears without a keypress or a resize.

## 4. Optional: binary mouse reports

Use a terminal at least 110 columns wide (`stty size` prints rows, then columns).
Run the block below. After `Drag now`, press near the left edge and release near
column 103, away from the scrollbar. The probe times out after ten seconds.

```sh
python3 -c '
import os, select, termios, tty
saved = termios.tcgetattr(0)
data = b""
try:
    tty.setraw(0)
    os.write(1, b"\x1b[?1006l\x1b[?1000hDrag now\r\n")
    while len(data) < 12 and select.select([0], [], [], 10)[0]:
        data += os.read(0, 12 - len(data))
finally:
    os.write(1, b"\x1b[?1000l")
    termios.tcsetattr(0, termios.TCSADRAIN, saved)
print(data.hex(" "))'
```

- [ ] Two six-byte reports arrive. A drag from column 13 to 103 on row 5 gives
      `1b 5b 4d 20 2d 25 1b 5b 4d 23 87 25`. The coordinates vary. The release
      starts with `1b 5b 4d 23` and its column is **one** byte above `7f`.

## 5. Optional: change the scrollback budget in place

In the demo tab's browser console, create a separate terminal without a PTY:

```js
const { Terminal } = await import('/lib/index.ts');
const t = new Terminal({ cols: 80, rows: 24 });
t.open(document.createElement('div'));
t.write('history\r\n'.repeat(2000) + 'tail');
t.scrollToTop();
for (const limit of [100, 0, Infinity]) {
  t.options.scrollback = limit;
  console.log(limit, t.getScrollbackLength(), t.getViewportY());
}
t.write('\r\nmore'.repeat(100));
console.log(t.getScrollbackLength());
t.dispose();
```

- [ ] The first change prunes history in whole pages, not necessarily to 100 rows.
      Zero clears history and returns the viewport to the bottom. `Infinity` doesn't
      resurrect old rows, but new output builds history again.
