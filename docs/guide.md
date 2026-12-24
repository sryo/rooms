# Using rooms

More than the README covers. `rooms` on its own lists every command.

## Install

`install.sh` installs Apple's `container` with Homebrew if it's missing, clones rooms to `~/.rooms/src` (`ROOMS_DIR` moves it), builds the room image and runs `npm link`. Run it again to update; `ROOMS_REBUILD=1` rebuilds the image. By hand, from a clone: `container system start`, `container build --no-cache -t rooms-chrome:latest -f image/Dockerfile .`, `container builder delete --force`, `npm link`.

## How many rooms

A running room holds on to the memory it has used, so stop the ones you aren't using. Their sign-ins are kept for next time.

Keep it to two or three rooms, one per kind of job (say `jobs`, `figma` and `general`), and seed each from Chrome, so you sign in as little as possible. Start and stop a new room once, add its sites, then:

```bash
rooms signin work --from chrome github.com linear.app
```

That copies those sites' cookies (only cookies: passwords and other site data stay in Chrome), starts the room, checks its sites and names any that still need `rooms signin work <url>`. `--from` also takes `canary` or an absolute Chrome profile path. macOS asks to let rooms read Chrome's key; allow it.

Signed in to a site in one room? Copy it to another with `rooms signin other --from room:work figma.com`. The room you copy from can stay up, and no Keychain prompt appears.

## Settings

Set a room up while it's down, and before signing in, since a new user agent can sign sites out:
- `rooms set work memory=6G` gives a heavy room more memory (3G by default). When a room runs out, it closes the page using the most memory so the rest keep working; that tab shows a crashed page until it is reloaded, and `rooms status work` counts how often it happened. If it keeps happening, give the room more memory, or let it grow by itself: `rooms set work grow=6G` makes a room that ran out start with 1G more the next time, up to 6G.
- `rooms set mobile device=phone` makes a room look like a phone; `device=desktop` undoes it. `rooms set work size=2560x1440` sizes its screen, window and viewer, from 640x480 to 5120x2880 as loft takes it (1440x900 by default), from its next start. `rooms flags set` takes your own user agent, touch, scale and window size flags instead.
- A room nobody has used for an hour stops while any room has `autostart` on, or when another room needs its memory to start. `rooms set work idle=30m` changes how long, and `idle=off` keeps it up. Its tabs come back when it starts again, as they do after any restart.

## Also

- A room starts in your Mac's light or dark appearance, so sites look there as they do for you. If you switch while it is up, it follows the next time it starts.
- `rooms status work --deep` runs a room's checks and says how to fix each one that fails, including when the room needs a rebuilt image after you update rooms.
- `rooms logs work` shows what happened to a room: up, down, crashes, idle stops, checks, imports and sign-in handoffs. `--follow --until handoff.ended` waits for the next one, which is how an agent waits for you to finish signing in. `--up-ms` prints the median time the last ten ups took to answer CDP.
- `rooms rotate work` gives a room a new token without restarting it, so nothing signs out.
- `rooms autostart work on` starts a room at every login, and restarts it when its browser stops answering. A room that stops, or that you `rooms down`, stays down. `off` undoes it. It also starts Apple's container service, which a reboot leaves off, and keeps the room patched: once a day it looks for a newer Chromium, and when there is one it builds the image again and the room moves to it the next time nothing has used it for an hour, behind a snapshot it goes back to if a site signs out. `rooms update` builds now.
- `rooms snapshot save work <name>` snapshots a stopped room's profile. `rooms snapshot restore work <name>` brings it back after damage and keeps the profile it replaces; `snapshot list` shows both, and `snapshot delete` removes one.
- Output is for people in a terminal, and JSON when piped or with `--json`, errors too (`{ok:false, code, error, remedy}`): `code` is stable, and `remedy` is the next command to run, or starts with `none:` when there isn't one. `rooms status <name>` exits 3 when the room isn't up, as `loft status` does.
- Older names (`list`, `doctor`, `checkpoint`, `restore`, `prune`, `view --signin`) still work.

## With perch

`list_tabs {app:"room"}` lists the tabs in your rooms and `new_tab {app:"room:work"}` opens one, in its own window so it keeps drawing. Every other tool takes that tab as `target: {tabId}`; without a target, perch drives your own browser, not the room. A room that is down, say one that can't start because the rooms already use the memory they may, still takes `new_tab {url, app:"room:work"}`: perch opens the page in a room that is up and signed in to its site, at `work`'s screen size, and says which. Anything else that speaks CDP connects through `rooms endpoint work --ws`.

While you watch a room in `rooms view` or `rooms signin`, you hold the tab it shows, and agents get `tab_held` until you close it. Both run in the background and give the terminal back at once. `signin` opens a tab of its own and ends by itself once the site is signed in; either ends a minute after you close its page.

Tools that read rooms' files directly can rely on what [AGENTS.md](../AGENTS.md) lists.
