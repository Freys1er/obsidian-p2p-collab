# P2P Collab (Obsidian Plugin)

Decentralized, peer-to-peer note collaboration for Obsidian. Share a note, a folder, or your whole vault and edit together in real time with live cursors and mouse pointers — no central document server. Collaboration state is synced directly between peers over WebRTC data channels.

## Features

- **Real-time collaborative editing** (CRDT-based, powered by Yjs) with live cursors and mouse pointers.
- **Share types:** a single note, a folder, or the entire vault.
- **Key-based identity & contacts:** each user has a local cryptographic identity (signing + ECDH key pair). You share your public key to connect; no accounts.
- **Explicit sharing & permissions:** you choose who to share with and can manage/revoke shares.
- **End-to-end peer connections:** document updates flow over WebRTC data channels between peers.

## How to use

1. **Install** the plugin (see below) and enable it in Obsidian.
2. **Set your display name & copy your key:** open *Settings → P2P Collab* (or the "Open P2P Shares Manager" command / ribbon icon). Your public key identifies you — copy it and send it to your collaborator (out of band).
3. **Add a contact:** paste your collaborator's public key into the Contacts section and save it. Your collaborator does the same with yours.
4. **Share something:** right-click a file/folder (or use the share manager) and choose **"Share via P2P..."**. Pick a name, the share type (note / folder / vault), and the contact(s) to invite.
5. **Accept an incoming share:** the recipient sees an incoming share offer, reviews it, and accepts. Once accepted, peers connect and edits sync live.
6. **Collaborate:** open the shared note/folder. Edits, cursors, and mouse pointers sync in real time. You can stop/revoke a share from the share manager.

> Notes: both peers must be online to sync. The plugin is desktop-and-mobile compatible (`isDesktopOnly: false`), but network conditions/NATs may affect connectivity.

## Install via BRAT (recommended while not in Community Plugins)

1. Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin from Obsidian Community Plugins.
2. In BRAT, choose **Add Beta plugin** and paste this repository's URL.
3. Enable **P2P Collab** in *Settings → Community plugins*.

You can also install manually by copying `main.js`, `manifest.json`, and `styles.css` from a release into your vault at `.obsidian/plugins/p2p-collab/`.

## Network & privacy disclosure

This plugin makes **external network connections** (it is peer-to-peer, but it needs signaling/STUN to establish connections):

- **Cloudflare Workers WebSocket signaling (relay):** `wss://obsidian-p2p-signaling.freyster-dev.workers.dev` (configurable in settings). Used to exchange WebRTC signaling messages (offers/answers/ICE) and deliver share offers between peers. Document content is synced over WebRTC data channels between peers, not stored on this server; signaling messages pass through it.
- **STUN server:** `stun:stun.cloudflare.com:3478`. Used for NAT traversal to establish direct peer-to-peer WebRTC connections.
- **No analytics / no accounts.** Your identity keys are generated and stored locally in the plugin's data. Only the data needed to establish and maintain a P2P session is transmitted.

## Development

```bash
npm install
npm run build   # type-check + production bundle -> main.js
```

## License

MIT
