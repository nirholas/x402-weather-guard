import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

/**
 * A paid request that the handler would reject with a 400 must never reach the
 * facilitator's /settle. The server runs as a child process against a local
 * x402 v2 facilitator that approves every payment and counts settlements.
 */

let facilitator: Server;
let child: ChildProcess;
let base = "";
let settled = 0;
let verified = 0;

/** x402 v2 PaymentPayload for the EVM requirement the server advertises for `path`. */
async function paymentFor(path: string, init: RequestInit): Promise<string> {
  const res = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json" } });
  const header = res.headers.get("payment-required");
  assert.ok(header, "402 must carry PAYMENT-REQUIRED");
  const required = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as {
    x402Version: number;
    resource: unknown;
    accepts: Array<{ network: string }>;
  };
  assert.equal(required.x402Version, 2);
  const accepted = required.accepts.find((a) => a.network === "eip155:84532");
  assert.ok(accepted, "the Base Sepolia rail is offered");
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: required.resource,
      accepted,
      payload: PAYLOAD,
    }),
  ).toString("base64");
}

/** A signed-looking EIP-3009 authorization; the local facilitator approves anything. */
const PAYLOAD = {
  signature: `0x${"11".repeat(65)}`,
  authorization: {
    from: "0x1111111111111111111111111111111111111111",
    to: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
    value: "1000",
    validAfter: "0",
    validBefore: "99999999999",
    nonce: `0x${"22".repeat(32)}`,
  },
};

before(async () => {
  facilitator = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/supported")) {
        res.end(
          JSON.stringify({
            kinds: [
              { x402Version: 2, scheme: "exact", network: "eip155:84532" },
              {
                x402Version: 2,
                scheme: "exact",
                network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
                extra: { feePayer: "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5" },
              },
            ],
            extensions: [],
            signers: {},
          }),
        );
      } else if (req.url?.endsWith("/verify")) {
        verified++;
        res.end(JSON.stringify({ isValid: true, payer: "0x1111111111111111111111111111111111111111" }));
      } else if (req.url?.endsWith("/settle")) {
        settled++;
        res.end(
          JSON.stringify({
            success: true,
            network: "eip155:84532",
            transaction: `0x${"33".repeat(32)}`,
            payer: "0x1111111111111111111111111111111111111111",
          }),
        );
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  await new Promise<void>((r) => facilitator.listen(0, "127.0.0.1", r));
  const facilitatorPort = (facilitator.address() as AddressInfo).port;

  const port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      FACILITATOR_URL: `http://127.0.0.1:${facilitatorPort}`,
      NETWORK: "base-sepolia",
      PAY_TO_ADDRESS: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // server not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start");
});

after(async () => {
  child.kill();
  await new Promise<void>((r) => facilitator.close(() => r()));
});

async function paid(path: string, init: RequestInit = {}) {
  const payment = await paymentFor(path, init);
  verified = 0;
  settled = 0;
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { "payment-signature": payment, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return {
    status: res.status,
    receipt: res.headers.get("payment-response"),
    body: (await res.json()) as Record<string, unknown>,
  };
}

const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });

test("unpaid requests still get the 402 challenge, even with no parameters", async () => {
  const res = await fetch(`${base}/forecast`);
  assert.equal(res.status, 402);
  assert.ok(res.headers.get("payment-required"), "x402 v2 challenge header");
  const body = (await res.json()) as { x402Version: number; accepts: unknown[] };
  assert.equal(body.x402Version, 2);
  assert.ok(body.accepts.length > 0);
});

test("a v1 X-PAYMENT header gets a 402 asking for PAYMENT-SIGNATURE", async () => {
  const res = await fetch(`${base}/forecast?lat=1&lon=1`, { headers: { "x-payment": "e30=" } });
  assert.equal(res.status, 402);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /PAYMENT-SIGNATURE/);
});

const bad: Array<[string, string, RequestInit, string]> = [
  ["forecast with latitude out of range", "/forecast?lat=999&lon=0", {}, "invalid_latitude"],
  ["forecast with no coordinates", "/forecast", {}, "invalid_latitude"],
  ["forecast with hours out of range", "/forecast?lat=1&lon=1&hours=0", {}, "invalid_hours"],
  ["forecast with an unparseable start", "/forecast?lat=1&lon=1&start=soon", {}, "invalid_start"],
  ["decision with longitude out of range", "/decision", post({ lat: 1, lon: 500 }), "invalid_longitude"],
  ["decision with an unknown activity", "/decision", post({ lat: 1, lon: 1, activity: "skydiving" }), "unknown_activity"],
  [
    "decision whose end is before its start",
    "/decision",
    post({ lat: 1, lon: 1, start: "2030-01-02T00:00:00Z", end: "2030-01-01T00:00:00Z" }),
    "invalid_window",
  ],
  [
    "decision with a non-numeric threshold",
    "/decision",
    post({ lat: 1, lon: 1, thresholds: { maxWindKph: "windy" } }),
    "invalid_thresholds",
  ],
  [
    "decision with a threshold that does not exist",
    "/decision",
    post({ lat: 1, lon: 1, thresholds: { maxSnowCm: 3 } }),
    "invalid_thresholds",
  ],
  ["decision with a non-numeric lookahead", "/decision", post({ lat: 1, lon: 1, lookaheadHours: "later" }), "invalid_lookahead"],
  [
    "decision window over 72 hours",
    "/decision",
    post({ lat: 1, lon: 1, start: "2030-01-01T00:00:00Z", end: "2030-01-09T00:00:00Z" }),
    "window_too_long",
  ],
];

for (const [name, path, init, code] of bad) {
  test(`a paid ${name} is answered 400 and never settled`, async () => {
    const { status, body } = await paid(path, init);
    assert.equal(status, 400);
    assert.equal(body.error, code);
    assert.equal(settled, 0, "the payment was settled for a request that could not be served");
  });
}

test("a valid paid request settles only if it is answered", async () => {
  const { status, receipt } = await paid("/forecast?lat=47.6&lon=-122.3&hours=1");
  assert.ok(status === 200 || status === 502, `unexpected status ${status}`);
  if (status === 200) {
    // Answered: settled once, receipt in PAYMENT-RESPONSE.
    assert.equal(settled, 1);
    assert.ok(receipt, "a paid 200 carries PAYMENT-RESPONSE");
  } else {
    // Upstream unreachable (502): the buyer is not charged.
    assert.equal(settled, 0, "an upstream failure must not be settled");
    assert.equal(receipt, null);
  }
  assert.equal(verified, 1);
});
