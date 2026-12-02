// Fail CI when a credential-shaped string is committed anywhere in the repo.
// Covers Meta tokens, Resend keys, Google keys, private key blocks and the
// Crom answering-line auth shapes. Values are never printed, only file:line.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const SKIP = new Set(["node_modules", "dist", ".git", "package-lock.json"]);
const PATTERNS = [
  ["meta access token", /\bEAA[A-Za-z0-9]{40,}/],
  ["resend api key", /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/],
  ["google api key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["private key block", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["service account key id", /"private_key_id"\s*:\s*"[0-9a-f]{40}"/],
  ["openai key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["twilio auth", /\bSK[0-9a-f]{32}\b/],
];

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

let hits = 0;
for (const file of walk(root, [])) {
  const rel = path.relative(root, file);
  if (rel === "scripts/check-secrets.mjs") continue;
  const text = readFileSync(file, "utf8");
  if (text.includes("\u0000")) continue;
  text.split("\n").forEach((line, i) => {
    for (const [label, re] of PATTERNS) {
      if (re.test(line)) {
        hits += 1;
        console.error(`${rel}:${i + 1}: looks like a ${label}`);
      }
    }
  });
}
if (hits > 0) {
  console.error(`secret check failed: ${hits} hit${hits === 1 ? "" : "s"}`);
  process.exit(1);
}
console.log("secret check passed");
