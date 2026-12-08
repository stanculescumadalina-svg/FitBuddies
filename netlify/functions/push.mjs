// Fit Buddies – trimite notificari push (Web Push, fara librarii externe)
// Cheile VAPID se pun in Netlify: Environment variables -> VAPID_PUBLIC si VAPID_PRIVATE
import crypto from "node:crypto";

const FB = "https://fit-buddies-c2d65-default-rtdb.europe-west1.firebasedatabase.app";
const SUBJECT = "https://admirable-pony-616736.netlify.app";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => Buffer.from(s, "base64url");

function vapidHeader(endpoint, pub, priv) {
  const P = unb64u(pub);
  let d = unb64u(priv);
  if (d.length < 32) d = Buffer.concat([Buffer.alloc(32 - d.length), d]);
  const key = crypto.createPrivateKey({
    format: "jwk",
    key: { kty: "EC", crv: "P-256", d: b64u(d), x: b64u(P.subarray(1, 33)), y: b64u(P.subarray(33, 65)) },
  });
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: SUBJECT,
  }));
  const sig = crypto.sign("sha256", Buffer.from(head + "." + body), { key, dsaEncoding: "ieee-p1363" });
  return "vapid t=" + head + "." + body + "." + b64u(sig) + ", k=" + pub;
}

// Criptare RFC 8291 (aes128gcm)
export function encrypt(sub, text) {
  const uaPub = unb64u(sub.keys.p256dh);
  const auth = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH("prime256v1");
  const asPub = ecdh.generateKeys();
  const secret = ecdh.computeSecret(uaPub);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", secret, auth, info, 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}

async function sendOne(sub, payload, pub, priv) {
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "high",
      Authorization: vapidHeader(sub.endpoint, pub, priv),
    },
    body: encrypt(sub, payload),
  });
  return r.status;
}

export default async (req) => {
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const pub = process.env.VAPID_PUBLIC, priv = process.env.VAPID_PRIVATE;
  if (!pub || !priv) return json({ error: "Lipsesc cheile VAPID in Netlify" }, 500);
  let data;
  try { data = await req.json(); } catch { return json({ error: "JSON invalid" }, 400); }
  const to = Array.isArray(data.to) ? data.to.filter((x) => /^[a-z0-9_-]{1,30}$/.test(x)).slice(0, 20) : [];
  const payload = JSON.stringify({
    title: String(data.title || "Fit Buddies").slice(0, 60),
    body: String(data.body || "").slice(0, 200),
  });
  const sent = [];
  await Promise.all(to.map(async (id) => {
    const r = await fetch(FB + "/push/" + id + ".json");
    const subs = r.ok ? await r.json() : null;
    if (!subs) return;
    let ok = false;
    await Promise.all(Object.entries(subs).map(async ([k, sub]) => {
      try {
        const s = await sendOne(sub, payload, pub, priv);
        if (s >= 200 && s < 300) ok = true;
        else if (s === 404 || s === 410) await fetch(FB + "/push/" + id + "/" + k + ".json", { method: "DELETE" });
      } catch (e) {}
    }));
    if (ok) sent.push(id);
  }));
  return json({ sent });
};

export const config = { path: "/api/push" };
