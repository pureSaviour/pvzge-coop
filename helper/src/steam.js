// Placeholder for the Steam transport (Steamworks lobbies + P2P networking).
// It must expose the same surface as LanTransport so the mod never changes:
//   startDiscovery(), listRooms(), host({ name, hostName, meta }), stopHosting(),
//   join({ address /* lobby id */ }), send(text), leave(), close()
//   events: 'rooms', 'peer-open', 'peer-message', 'peer-close', 'error'
// Planned implementation: steamworks.js (native addon) — ISteamMatchmaking lobbies for
// discovery and ISteamNetworkingMessages for the peer link.

export class SteamTransport {
  static available() {
    return false;
  }
}
