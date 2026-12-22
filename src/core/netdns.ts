import dns from "node:dns";
import type { LookupFunction } from "node:net";

const resolver = new dns.Resolver({ timeout: 4000, tries: 2 });
resolver.setServers(["1.1.1.1", "8.8.8.8", "1.0.0.1"]);

export const resilientLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, options, (err, address, family) => {
    if (!err) return (callback as (e: null, a: unknown, f?: number) => void)(null, address, family);
    if (err.code !== "ENOTFOUND" && err.code !== "EAI_AGAIN") return callback(err, "", 0);
    resolver.resolve4(hostname, (e4, v4) => {
      if (!e4 && v4.length) return finish(v4.map((a) => ({ address: a, family: 4 })));
      resolver.resolve6(hostname, (e6, v6) => {
        if (!e6 && v6.length) return finish(v6.map((a) => ({ address: a, family: 6 })));
        callback(err, "", 0);
      });
    });
    function finish(list: Array<{ address: string; family: number }>) {
      const opts = options as dns.LookupOptions;
      if (opts && opts.all) (callback as unknown as (e: null, l: typeof list) => void)(null, list);
      else (callback as (e: null, a: string, f: number) => void)(null, list[0]!.address, list[0]!.family);
    }
  });
};
