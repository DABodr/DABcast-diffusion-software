// Addresses shown by the interface (pure functions, no I/O).

// '::ffff:192.168.1.5' (IPv4 seen through an IPv6 socket) -> '192.168.1.5'
export const plainIp = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');

// Interface holding the default route (text of /proc/net/route), lowest metric first; '' = none
export function defaultRouteIface(routeText) {
  let best = null;
  for (const line of String(routeText || '').split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || f[1] !== '00000000' || f[7] !== '00000000') continue;
    const metric = Number(f[6]) || 0;
    if (!best || metric < best.metric) best = { iface: f[0], metric };
  }
  return best?.iface || '';
}

// This machine's address: the card of the default route, not the first card listed (it may be the one
// wired to an EasyDAB). No default route: first external IPv4, as before.
export function pickLocalIp(interfaces, routeText) {
  const ip4 = (list) => (list || []).find((a) => !a.internal && a.family === 'IPv4')?.address;
  const main = ip4(interfaces[defaultRouteIface(routeText)]);
  if (main) return main;
  for (const list of Object.values(interfaces)) {
    const ip = ip4(list);
    if (ip) return ip;
  }
  return '127.0.0.1';
}
