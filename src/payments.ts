/**
 * Dual-rail x402 v2 paywall: pay in USDC on **Base (EVM)** or **Solana**.
 * The client picks the rail; the 402 challenge advertises both.
 *
 * How it works
 * ------------
 * 1. No `PAYMENT-SIGNATURE` header → 402 with the x402 v2 `PaymentRequired`
 *    object in the `PAYMENT-REQUIRED` header (base64) and as the JSON body.
 *    `accepts` lists one `exact` USDC requirement per rail (CAIP-2 networks).
 * 2. `PAYMENT-SIGNATURE` present → decode the v2 `PaymentPayload`, match its
 *    `accepted` requirement, run the route's `validate` hook (a request that
 *    could never be served is rejected before any money moves), verify the
 *    payment with the facilitator, then run the route.
 * 3. The payment is settled only if the route answered below 400, so a buyer is
 *    never charged for an error. The receipt goes back in `PAYMENT-RESPONSE`.
 * 4. A rail whose config is missing, or that the facilitator cannot settle, is
 *    left out of `accepts` (logged once) rather than crashing the server.
 *
 * The protocol details (headers, CAIP-2, asset addresses, Solana fee payer,
 * Bazaar extension) live in `./x402.ts`, built on the official `@x402/*` packages.
 */
import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import * as x402 from "./x402.js";

export {
  DEFAULT_EVM_PAY_TO,
  DEFAULT_SOLANA_PAY_TO,
  facilitatorUrl,
  rails,
  usdToBaseUnits,
} from "./x402.js";
export type { Rail as RailInfo } from "./x402.js";

export const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface PaywallConfig {
  /** Human name of the service, used in challenge descriptions. */
  service: string;
  /** Absolute base URL used to build the `resource` field. */
  baseUrl?: string;
}

export interface RouteSpec {
  /** Price like `"$0.01"`. */
  price: string;
  /** Shown to the payer in the wallet / modal. */
  description: string;
  /**
   * Route schema `{ input, output }`, published as the x402 v2 Bazaar
   * discovery extension. Supplied from `src/schemas.ts`, which is generated
   * from `openapi.json` so runtime and spec cannot drift.
   */
  outputSchema?: Record<string, unknown>;
  /**
   * Runs once a payment header is present and before it is verified or settled.
   * Return a response to reject a request that could never be served, so the
   * buyer is not charged for it (and the facilitator is not even asked to verify).
   */
  validate?: (req: Request) => { status: number; body: unknown } | null;
}

export type RoutePrices = Record<string, RouteSpec | string>;

/** Settlement receipt kept on `res.locals.x402` for the route handler. */
export interface PaymentReceipt {
  success: true;
  rail: "evm" | "solana";
  network: string;
  /** Empty until settlement: this paywall settles after the route succeeds. */
  transaction: string;
  payer: string | null;
  amount: string;
  asset: "USDC";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeSpec(spec: RouteSpec | string): RouteSpec {
  return typeof spec === "string" ? { price: spec, description: "" } : spec;
}

/**
 * Match `"POST /pools/:id/pay"` / `"POST /pools/*​/pay"` route keys against a
 * live `METHOD /path`. `*` and `:param` both match a single path segment;
 * a trailing `**` matches the rest.
 */
function routeMatches(pattern: string, method: string, path: string): boolean {
  const [patMethod, ...rest] = pattern.trim().split(/\s+/);
  const patPath = rest.join(" ") || "/";
  if (patMethod !== "*" && patMethod.toUpperCase() !== method.toUpperCase()) return false;
  const p = patPath.split("/").filter(Boolean);
  const a = path.split("/").filter(Boolean);
  for (let i = 0; i < p.length; i++) {
    const seg = p[i];
    if (seg === "**") return true;
    if (i >= a.length) return false;
    if (seg === "*" || seg.startsWith(":")) continue;
    if (seg !== a[i]) return false;
  }
  return p.length === a.length;
}

function absoluteResource(req: Request, cfg: PaywallConfig): string {
  const base = (cfg.baseUrl ?? process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
  if (base) return `${base}${req.path}`;
  return `${req.protocol}://${req.get("host") ?? "localhost"}${req.path}`;
}

/** Build the payment requirements for one price (one per active rail). */
export function buildAccepts(args: { price: string }): Promise<x402.PaymentRequirements[]> {
  return x402.buildAccepts({ price: args.price });
}

/** True when the operator has not set their own receive addresses. */
export function usingSuiteDefaultPayTo(): boolean {
  return x402.usingDefaultPayTo();
}

// ---------------------------------------------------------------------------
// The middleware
// ---------------------------------------------------------------------------

const HINT =
  "Pay in USDC on Base or Solana with any x402 v2 client; your client picks the rail. See /.well-known/x402";

/**
 * Express middleware enforcing x402 payment on the given routes.
 * Routes not in the map are free and pass straight through.
 */
export function paywall(routePrices: RoutePrices, cfg: PaywallConfig): RequestHandler {
  const entries = Object.entries(routePrices).map(([k, v]) => [k, normalizeSpec(v)] as const);

  return async function x402Paywall(req: Request, res: Response, next: NextFunction) {
    const match = entries.find(([pattern]) => routeMatches(pattern, req.method, req.path));
    if (!match) return next();

    const [pattern, spec] = match;
    const resource: x402.ResourceDescription = {
      url: absoluteResource(req, cfg),
      description: spec.description || `${cfg.service}: ${pattern}`,
      mimeType: "application/json",
      serviceName: cfg.service,
    };

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await x402.buildAccepts({ price: spec.price });
    } catch (err) {
      res.status(503).json({
        error: "facilitator_unavailable",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (accepts.length === 0) {
      res.status(503).json({ error: "no_payment_rail_configured" });
      return;
    }

    const extensions = x402.bazaarExtension(spec.outputSchema as Parameters<typeof x402.bazaarExtension>[0]);
    const challenge = async (error: string) =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions), {
        hint: HINT,
      });

    const payment = x402.readPayment(req);
    if (payment.status === "none") return challenge("PAYMENT-SIGNATURE header is required");
    if (payment.status === "invalid") return challenge(payment.error);

    const requirement = x402.matchRequirement(accepts, payment.payload);
    if (!requirement) {
      return challenge(
        `payment does not match any accepted requirement (network ${payment.payload.accepted.network}); see accepts[]`,
      );
    }

    // ---- reject requests the handler would refuse, before any money moves ----
    const rejection = spec.validate?.(req);
    if (rejection) {
      res.status(rejection.status).json(rejection.body);
      return;
    }

    try {
      const verification = await x402.verifyPayment(payment.payload, requirement);
      if (!verification.isValid) {
        return challenge(verification.invalidReason ?? "payment verification failed");
      }

      const receipt: PaymentReceipt = {
        success: true,
        rail: x402.isSolana(requirement.network) ? "solana" : "evm",
        network: requirement.network,
        transaction: "",
        payer: verification.payer ?? null,
        amount: requirement.amount,
        asset: "USDC",
      };
      res.locals.x402 = receipt;
      x402.settleOnSuccess(res, payment.payload, requirement, {
        onSettled: (s) => {
          receipt.transaction = s.transaction;
          receipt.payer = s.payer ?? receipt.payer;
        },
      });
      next();
    } catch (err) {
      return challenge(`facilitator error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

/** The payment for the current request, if any (payer known; settles after the route). */
export function paymentReceipt(res: Response): PaymentReceipt | null {
  return (res.locals?.x402 as PaymentReceipt | undefined) ?? null;
}

/**
 * Optional: mount the browser Solana checkout helper from the payment modal.
 * Needs `@solana/web3.js` + `@solana/spl-token`; returns null when absent so
 * the server still boots. Agent clients never need this; it exists for the
 * Phantom flow in the human checkout page.
 */
export async function solanaCheckoutRouter(): Promise<Router | null> {
  try {
    // Indirect specifier: the package is an optional dependency, so it must not
    // become a hard compile-time or load-time requirement.
    const specifier = "@three-ws/x402-payment-modal/server/express";
    const mod = (await import(specifier)) as {
      x402CheckoutRouter: (opts: { rpcUrl?: string }) => Router;
    };
    return mod.x402CheckoutRouter({ rpcUrl: SOLANA_RPC_URL });
  } catch {
    console.warn(
      "[x402] Solana browser checkout not mounted: install @three-ws/x402-payment-modal, @solana/web3.js and @solana/spl-token to enable Phantom checkout",
    );
    return null;
  }
}
