# Written-confirmation requests (prepared; **not sent**: sending them is an owner action)

Each request asks for a written answer per row of `spr20-provider-rights-matrix.md`. Do not include customer data or credentials.

## Common questions (all providers)

For each venue (Binance, Bybit, OKX) × product (Spot, USDⓈ-M/linear perpetual) × dataset (tick trades, aggregate trades, OHLCV, L2 snapshot+delta, funding, open interest, mark/index, liquidations) × channel:

1. Is automated ingestion by a SaaS backend permitted? What are the rate and subscription limits?
2. May we store the data? For how long, and in what form (raw, aggregated)?
3. May we compute **derived** outputs and show them to our end customers? The outputs are quote-turnover anomalies, cross-exchange comparisons, CVD/imbalance, alerts and strategy predicates. Must raw prices be hidden or delayed?
4. May we run historical replays and event studies for customers, using retained data?
5. Is export, screenshot or sharing by customers permitted? What attribution is required?
6. What are the territory and customer-eligibility limits (e.g. US, UK/EU, sanctioned regions)?
7. What are the deletion, termination and post-termination obligations?
8. Is the upstream venue's licence included for **this exact venue and product**, not only at exchange-group level?
9. What is the price at roughly 200 instruments across 2–3 venues, at 1m/5m research resolution with 7-day rolling baselines?

## Provider-specific

- **Kaiko:**
  - Confirm that Kaiko Stream gRPC fields carry trade IDs, aggressor side and L2 sequence for each venue/product, and describe the replay/backfill and reconnect semantics.
  - Confirm that the licence expressly covers backend calculation and customer-facing derived products, not display only.
- **CoinAPI:** clarify the conflict between the commercial-use blog post and the Usage Policy for a customer-facing dashboard that shows derived analytics. Quote the redistribution/derived-product agreement.
- **Tardis:**
  - Can Derived Data, as defined in your terms, include the outputs in question 3?
  - Are event studies shown to customers permitted?
  - Is any realtime hosted feed available?
- **Binance / Bybit / OKX (direct):** a written commercial licence for the exact public endpoints and the purposes in questions 1–7.
