const fs = require("node:fs");
const path = require("node:path");

const dir = process.env.FAKE_CF_DIR;
const countFile = path.join(dir, "count");
const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
fs.writeFileSync(countFile, String(n));
const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
const step = plan[Math.min(n - 1, plan.length - 1)];

if (step === "fail") {
  process.stderr.write('ERR failed to request quick Tunnel error="test"\n');
  process.exit(1);
}
if (step === "ratelimit") {
  process.stderr.write('ERR Error unmarshaling QuickTunnel response: error code: 1015 status_code="429 Too Many Requests"\n');
  process.stderr.write('failed to request quick Tunnel: 429 Too Many Requests\n');
  process.exit(1);
}
if (step === "ok") {
  process.stderr.write(`INF |  https://fake-${n}.trycloudflare.com  |\n`);
  process.stderr.write("INF Registered tunnel connection connIndex=0 location=test\n");
}
setInterval(() => undefined, 1000);
