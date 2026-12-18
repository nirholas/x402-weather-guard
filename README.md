# x402-weather-guard

x402-weather-guard is a TypeScript Express service that answers "can I do this outdoors, here, then?" for AI agents, paid per request with x402 micropayments in USDC on Base or Solana. `GET /forecast` ($0.001) returns an hourly forecast from Open-Meteo with any active NWS alerts. `POST /decision` ($0.002) returns a `go`, `risky` or `no-go` verdict for a plan at a point and time window, the threshold breaches behind it, the worst hour, and up to five alternative windows that would clear the same bar. Both upstreams are keyless and called live on every request; there is no fixture mode.

## Quickstart

```bash
git clone https://github.com/nirholas/x402-weather-guard
cd x402-weather-guard
npm install
npm run dev            # http://localhost:4024, no configuration needed

# unpaid: a 402 listing both payment rails
curl -s "http://localhost:4024/forecast?lat=47.6062&lon=-122.3321&hours=6" | jq

# paid, from an agent wallet funded with Base Sepolia USDC (https://faucet.circle.com)
PRIVATE_KEY=0xYourTestKey npm run client
```

Requires Node `^22.20.0 || >=24.5.0`. `npm test` runs the suite.

## API

| Route | Price | What you get back |
|---|---|---|
| `GET /forecast?lat=&lon=&hours=&start=` | $0.001 | Hour by hour temperature, feels-like, humidity, precipitation probability and amount, wind, gusts, cloud cover, visibility and a plain-English condition, plus active NWS alerts. `hours` is 1 to 168 (default 24), `start` is ISO-8601 (default now) |
| `POST /decision` | $0.002 | JSON body `{ lat, lon, start?, end?, activity?, thresholds?, lookaheadHours? }`. Returns `verdict`, `summary`, `confidence`, `reasoning[]` (each breach with observed value, limit and severity), `worstHour`, `alerts`, `alternativeWindows[]` and the hourly data it judged. Window defaults to 3 hours from now and may not exceed 72 hours |
| `GET /`, `GET /health` | free | Service descriptor, liveness |
| `GET /profiles` | free | The built-in activity threshold profiles, so you can see the bar before paying |
| `GET /.well-known/x402`, `/skill.md`, `/openapi.json` | free | Discovery manifest, agent skill card, OpenAPI 3.1 spec |

`activity` is one of `outdoor-event` (default), `drone-flight`, `cycling`, `construction`, `photography` or `generic`. `thresholds` overrides any single field of the profile (`maxPrecipProbabilityPct`, `maxPrecipMm`, `maxWindKph`, `maxGustKph`, `minTempC`, `maxTempC`, `minVisibilityM`). A verdict is `no-go` when any breach is blocking or a Severe or Extreme NWS alert is active, `risky` for any other breach or alert, and `go` otherwise. Full reference: [docs/api.md](docs/api.md), [openapi.json](openapi.json), [skill.md](skill.md).

## What the 402 asks for

The service speaks x402 v2. An unpaid request returns `402` with the `PaymentRequired` object in the `PAYMENT-REQUIRED` header (base64) and as the JSON body. Its `accepts` array covers both rails: scheme `exact`, CAIP-2 network ids, USDC with 6 decimals in `amount` (so $0.001 is `1000` and $0.002 is `2000` atomic units), `maxTimeoutSeconds` 120. The route's input and output schema travel in `extensions.bazaar`. A request with no parameters still gets the 402, so a catalog crawler can read the price. Pay by retrying with a `PAYMENT-SIGNATURE` header; the receipt comes back in `PAYMENT-RESPONSE`. A v1 `X-PAYMENT` header is refused with a 402 that says so.

| Rail | Network (default) | How to change |
|---|---|---|
| EVM | `eip155:84532` (Base Sepolia) | `NETWORK=base` (or `eip155:8453`) for Base mainnet |
| Solana | follows `NETWORK`: `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (Devnet) with Base Sepolia, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (mainnet) with Base | `SOLANA_NETWORK=devnet` or `mainnet-beta` (or a CAIP-2 id) |

Both rails default to testnets and share one facilitator, `FACILITATOR_URL`: `https://x402.org/facilitator` when both rails are testnets (it settles only Base Sepolia and Solana Devnet), `https://facilitator.payai.network` otherwise (free, no key). At startup the server reads the facilitator's `/supported` list and leaves out any rail it cannot settle. The Solana fee payer comes from that list too, so a payer needs USDC but no SOL.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `PAY_TO_ADDRESS`, `SOLANA_PAY_TO_ADDRESS` | suite demo addresses | Where USDC goes. Set your own to receive it. A rail whose address is invalid is switched off |
| `NETWORK`, `SOLANA_NETWORK` | `base-sepolia`; Solana follows `NETWORK` (Devnet) | See above |
| `FACILITATOR_URL` | x402.org on testnets, PayAI on mainnet | One facilitator for both rails |
| `SOLANA_RPC_URL` | public mainnet RPC | RPC for the optional browser Solana checkout |
| `CONTACT_EMAIL` | the author's address | Sent in the User-Agent to NWS, which asks automated callers to identify themselves. Set your own before deploying |
| `PUBLIC_BASE_URL`, `PORT` | derived from the request, `4024` | Base URL in the 402 `resource` field, listen port |

## Known limitations

- **You pay only for an answer.** Missing or out-of-range coordinates, a bad `hours`, `start`, `end`, `activity`, `thresholds` or `lookaheadHours`, and an over-long window are answered 400 before the payment is even verified. A valid request is verified, answered, and settled only if the answer is below 400, so an Open-Meteo outage or timeout (502) is not charged either. If settlement itself fails you get a 402 instead of the forecast.
- **Alerts are US only.** NWS covers US jurisdictions. Elsewhere `alerts` is empty and `alertStatus` says so; a NWS failure never fails the request, it is reported in `alertStatus` and the verdict text says alerts were not checked.
- **Thresholds are defaults, not guarantees.** The six profiles are the author's reasonable starting points. Override them with `thresholds` for anything safety critical, and treat `confidence` as a heuristic that falls with lead time, not a calibrated probability.
- **Upstream terms apply.** Open-Meteo and NWS are free and keyless; check their terms of use before running this commercially.
- **Time is UTC.** All hours in responses are UTC at the top of the hour.

## FAQ

### What does x402-weather-guard sell?
Two things: an hourly forecast with active alerts ($0.001) and a go, risky or no-go verdict for a plan with reasons and alternative windows ($0.002). The answer is in the 200 body; nothing is deferred.

### Where does the weather data come from?
Open-Meteo for the global hourly forecast, and the US National Weather Service for active watches and warnings. Both are called live without keys. If Open-Meteo fails you get a 502, not made-up data.

### Do I need an API key?
No. The only optional setting for data is `CONTACT_EMAIL`, which NWS asks every automated client to put in its User-Agent.

### How is a verdict decided?
Each hour of your window is compared with the activity's thresholds. Any blocking breach (for example a gust far over the limit) or a Severe or Extreme NWS alert gives `no-go`; any other breach or alert gives `risky`; none gives `go`. `GET /profiles` shows every threshold for free.

### What if my request is invalid, do I still pay?
No. Input errors are rejected with a 400 before the payment is verified, and an Open-Meteo failure (502) is not settled: the server settles only after it has answered below 400.

### Which payment networks work?
USDC on Base (Base Sepolia by default, `eip155:84532`) and USDC on Solana (Devnet by default; both move to mainnet with `NETWORK=base`), chosen by the client from `accepts`. Any x402 v2 client works, for example `@x402/fetch`. v1 clients (`x402-fetch` 1.x) are refused with a 402 that asks for `PAYMENT-SIGNATURE`.

### How does an AI agent use it?
Read [skill.md](skill.md) or `GET /.well-known/x402`, then call the routes with an x402 client. [examples/agent-client.ts](examples/agent-client.ts) does a paid call, [examples/mcp-tool.md](examples/mcp-tool.md) wraps both routes as MCP tools, and the repo ships a Claude Code plugin under `plugins/x402-weather-guard`.

## Docs

Site: **https://nirholas.github.io/x402-weather-guard/** ([tutorial](docs/tutorial.md), [API](docs/api.md), [agents](docs/agents.md)). Part of the [x402 Suite](https://github.com/nirholas/x402-suite).

Support: nichxbt@gmail.com, or [open an issue](https://github.com/nirholas/x402-weather-guard/issues).

## License

Apache-2.0, see [LICENSE](LICENSE).

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-weather-guard&type=Date)](https://www.star-history.com/#nirholas/x402-weather-guard&Date)

<!-- three.ws:growth -->
## Support the project

If x402-weather-guard saves you time, **[star it on GitHub](https://github.com/nirholas/x402-weather-guard)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-weather-guard%3A%20Go%2Fno-go%20weather%20decisions%20for%20plans%3A%20hourly%20forecasts%20and%20verdicts%20from%20Open-Meteo%20and%20NWS&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-weather-guard) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-weather-guard%3A%20Go%2Fno-go%20weather%20decisions%20for%20plans%3A%20hourly%20forecasts%20and%20verdicts%20from%20Open-Meteo%20and%20NWS%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-weather-guard) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-weather-guard) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-weather-guard&t=x402-weather-guard%3A%20Go%2Fno-go%20weather%20decisions%20for%20plans%3A%20hourly%20forecasts%20and%20verdicts%20from%20Open-Meteo%20and%20NWS) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-weather-guard&title=x402-weather-guard%3A%20Go%2Fno-go%20weather%20decisions%20for%20plans%3A%20hourly%20forecasts%20and%20verdicts%20from%20Open-Meteo%20and%20NWS)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-weather-guard` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-weather-guard/issues) or [start a discussion](https://github.com/nirholas/x402-weather-guard/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-weather-guard)](https://github.com/nirholas/x402-weather-guard/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->
