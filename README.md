<img src="docs/icon.png" width="72" alt="">

# Tunnel Manager

Tunnel Manager is a Windows app that opens SSH tunnels from this PC to a server. Each tunnel shows whether it is connecting, up, reconnecting or failed, and why it failed.

![Four tunnels to one server: three up, one failed because its port is taken](docs/screenshot.png)

## Install

Download `TunnelManager-Setup-<version>.exe` from the [latest release](https://github.com/botisgoat/tunnel-manager/releases/latest) and run it. It installs for your Windows user only, so it needs no admin rights, and it adds a Start menu shortcut and a desktop shortcut.

To run it without installing, download `TunnelManager-<version>-win-x64.zip` from the same release, unzip it and start `Tunnel Manager.exe`.

The app needs Windows 10 or 11 with the OpenSSH client, which Windows includes by default. It uses `C:\WINDOWS\System32\OpenSSH\ssh.exe`.

The exe is not code signed. The first time you run the installer, Windows SmartScreen may warn about an unknown publisher. Click "More info", then "Run anyway".

## Run from source

You need Node.js 20 or newer. Clone the repository and install the dependencies once:

```powershell
git clone https://github.com/botisgoat/tunnel-manager; cd tunnel-manager; npm install
```

Start the app:

```powershell
npm start
```

## Servers

A tunnel connects to a server. The app lists two kinds of server:

- Each `Host` alias in `~/.ssh/config` appears on its own, so if you already use `ssh myserver` in a terminal, there is nothing to set up.
- A server you add in the app with "Add a server". It has a name, an address, an SSH port, a user and a private key file.

If you have no `~/.ssh/config`, the app starts with "Add a server". You can add more servers later from the server list in the tunnel editor, with "+ Add a server…".

When you add a server, you can tick "Also save it in ~/.ssh/config". The app then adds a `Host` entry for it at the end of that file, so `ssh <name>` works in a terminal too. Before it writes, it copies the file to `config.bak-tunnel-manager`, and it never changes the entries already in it.

The app saves the key file's path. It never opens the key file.

![The "Add a server" form](docs/add-server.png)

## Tunnels

A tunnel has a name, a server and one or more port forwards. There are two kinds of forward:

- A local forward, `-L`, makes a port on this PC reach a port on the server.
- A remote forward, `-R`, makes a port on the server reach a port on this PC.

Each tunnel runs its own copy of `C:\WINDOWS\System32\OpenSSH\ssh.exe`, so you can start and stop each tunnel on its own. Every ssh.exe gets these options:

```
-N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ConnectTimeout=10
```

When a connection drops, the app reconnects after 2, 4, 8 and 15 seconds, then every 30 seconds. Some errors stop the tunnel with a message instead, because a retry cannot fix them. These are a rejected key, a changed host key and a port that is already in use.

The app checks each local port before it starts a tunnel. It does this because the Windows ssh.exe can bind a port that another program already uses.

Tunnels and the servers you add are saved in `%APPDATA%\TunnelManager\profiles.json` and load when the app opens. You can set a tunnel to start when the app opens.

## Using a tunnel

A local forward has two port fields:

- The server port is the port the app listens on, on the server. You cannot choose it. It has to match the app.
- The PC port is the port the tunnel opens on this PC. You can pick any free number.

To open the app, wait until the tunnel says "up", then type the PC port in your browser:

```
http://localhost:<PC port>
```

Example: a web app runs on port 20199 on the server. Set the PC port to 1234 and the server port to 20199. Then `http://localhost:1234` on this PC opens that app.

Use the port that the server publishes, not the port inside a Docker container. If `docker ps` on the server shows `127.0.0.1:20199->20128/tcp`, the server port is 20199.

If the PC port is already in use on this PC, the tunnel turns red and says so. Pick another PC port.

Some web apps put their own port in links and redirects. If a link takes you to the server port and fails, set the PC port to the same number as the server port.

"Target host on the server" tells the server where to send the connection. Keep `127.0.0.1` to reach an app on the server itself.

To find the ports your apps use, run `docker ps` or `ss -ltn` on the server.

## Tray icon

The tray icon is grey when no tunnel is up. It turns green when tunnels are up, yellow while a tunnel connects and red when a tunnel fails. Right-click it to start or stop each tunnel, show the window or quit.

When a tunnel drops or fails while the window is hidden or in the background, Windows shows a notification.

## Closing the app

By default, closing the window quits the app and stops every ssh.exe it started.

Turn on "Keep running in tray" in the bottom bar to keep tunnels open after you close the window. To stop them, choose "Quit and stop all tunnels" from the tray menu.

Each ssh.exe the app starts carries `SetEnv=TUNNEL_MANAGER_RUN=<id>` on its command line. If the app was killed before it could stop its tunnels, the next launch finds ssh.exe processes with that tag and stops them. Your own ssh sessions have no tag, so the app leaves them alone.

Only one copy of the app runs at a time. The app adds no scheduled tasks and does not start with Windows.

## Build the exe

```powershell
npm run dist
```

This writes the installer and the zip to `dist\`. Pushing a tag such as `v1.0.1` makes GitHub Actions build both and attach them to a release. To redraw the app icon and the tray icons, run `npm run icons`, which needs Python with Pillow.

## Tests

Both tests connect to a real server through a `Host` alias in `~/.ssh/config`. Set `TM_ALIAS` to the alias name. Without it, the tests use the first alias in the file. The tests forward to the server's own sshd on `127.0.0.1`, so they change nothing on the server.

The backend test runs the tunnel code without the window. It checks two tunnels at once, a remote forward, a port clash, reconnecting and the cleanup of leftover ssh.exe processes.

```powershell
npm run test:backend
```

The end-to-end test drives the app window with Playwright. It uses a temporary `APPDATA` folder, so your saved tunnels are not touched. It saves screenshots to `test\screens`.

```powershell
npm run test:e2e
```

To run the end-to-end test against the built exe, set `TM_EXE` first:

```powershell
$env:TM_EXE = "$PWD\dist\win-unpacked\Tunnel Manager.exe"; npm run test:e2e
```

## Files

| File | What it does |
| --- | --- |
| `src/main.js` | Opens the window and the tray, handles requests from the window and stops tunnels on quit |
| `src/tunnels.js` | Starts and watches ssh.exe, reconnects and stops leftover tunnels |
| `src/sshconfig.js` | Reads host aliases from `~/.ssh/config` and adds new ones |
| `src/store.js` | Loads and saves tunnels, servers and settings |
| `src/renderer/` | The window's HTML, CSS and JavaScript |
| `scripts/make-icons.py` | Draws the app icon and the tray icons |

## License

MIT
