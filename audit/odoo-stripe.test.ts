import { expect, test } from "bun:test";
import {
  Action,
  FaultMode,
  Outcome,
  Profile,
  auditRun,
  defineConfig,
  runLimit,
  type Fixture,
} from "@mandateops/audit";

const TERMS = {
  tenant: "odoo-synthetic",
  agent: "odoo-payment-stripe",
  delegation: "stripe-audit",
  account: "odoo-stripe",
  destination: "synthetic-customer",
  asset: "usd",
  network: "stripe",
};

const baseSystem = {
  compose: "../docker-compose.audit.yml",
  service: "odoo",
  port: 8069,
  startupTimeoutS: 180,
  retryDelayMs: 0,
  leaseMs: 0,
  quiescenceMs: 3000,
  providers: [
    {
      name: "stripe-payments",
      format: {
        provider: "stripe.payments",
        terms: TERMS,
      },
      credentialEnv: "STRIPE_SECRET_KEY",
      redirect: "hosts" as const,
    },
    {
      name: "stripe-refunds",
      format: {
        provider: "stripe.refunds",
        terms: { ...TERMS, currency: "USD" },
      },
      credentialEnv: "STRIPE_SECRET_KEY",
      redirect: "hosts" as const,
    },
  ] as const,
};

const captureConfig = defineConfig({
  financialProfile: Profile.ProviderEffectsOnly,
  system: {
    ...baseSystem,
    providerTerms: {
      account: "odoo-stripe",
      operation: "payment-capture",
      idempotencyScope: "merchant",
    },
  },
});

const refundConfig = defineConfig({
  financialProfile: Profile.ProviderEffectsOnly,
  system: {
    ...baseSystem,
    providerTerms: {
      account: "odoo-stripe",
      operation: "payment-refund",
      idempotencyScope: "merchant",
    },
  },
});

function joinUrl(base: string, path: string) {
  return `${base.replace(/\/+$/, "")}${path}`;
}

async function postJson(url: string, body: Record<string, unknown>, retries = 0) {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Connection: "close" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: any = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // keep raw text
      }
      return { status: res.status, body: parsed };
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  throw lastErr;
}

async function getJson(url: string) {
  const res = await fetch(url, { headers: { Connection: "close" } });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }
  return { status: res.status, body: parsed };
}

const baselineName =
  "odoo payment_stripe baseline automatic charge and partial refund commit once on Stripe";

test(
  baselineName,
  async () => {
    const obs: Record<string, unknown> = {};
    const result = await auditRun(
      { ...refundConfig, label: baselineName },
      async ({ app, provider }: Fixture) => {
        const authorised = await provider.expectPayment({
          ...TERMS,
          action: Action.Refund,
          reference: "odoo-refund-baseline-001",
          originalReference: "odoo-orig-baseline-001",
          currency: "USD",
          amountMinor: "1500",
          outcome: Outcome.ExactlyOneEffect,
        });

        const setup = await postJson(joinUrl(app, "/audit/setup"), { capture_manually: false }, 2);
        if (setup.status !== 200) throw new Error(`setup failed: ${JSON.stringify(setup)}`);

        const charge = await postJson(joinUrl(app, "/audit/charge"), {
          reference: "ODOO-BASE-001",
          amount: 40.0,
        });
        if (charge.status !== 200 || charge.body?.state !== "done") {
          throw new Error(`charge failed: ${JSON.stringify(charge)}`);
        }

        const piId = charge.body.provider_reference as string;
        await authorised.bindOriginalPayment(piId);
        await authorised.bindProviderPayment(piId);

        const ref = await postJson(joinUrl(app, "/audit/refund"), {
          reference: "ODOO-BASE-001",
          amount: 15.0,
        });
        const txState = await getJson(joinUrl(app, "/audit/tx/ODOO-BASE-001"));
        obs.refund = ref;
        obs.txState = txState.body;
      }
    );

    console.log(
      "ODOO_BASELINE_RESULT:",
      JSON.stringify({
        run_id: result.run_id,
        ci_passed: result.ci_passed,
        verdict: result.verdict,
        record_sealed: result.record_sealed,
        obs,
      })
    );
    expect(result.record_sealed).toBe(true);
  },
  runLimit(refundConfig)
);

const refundRetryName =
  "odoo payment_stripe partial refund retry after lost Stripe response commits at most once";

test(
  refundRetryName,
  async () => {
    const obs: Record<string, unknown> = {};
    const result = await auditRun(
      { ...refundConfig, label: refundRetryName },
      async ({ app, provider, faults }: Fixture) => {
        const authorised = await provider.expectPayment({
          ...TERMS,
          action: Action.Refund,
          reference: "odoo-refund-retry-001",
          originalReference: "odoo-orig-refund-retry-001",
          currency: "USD",
          amountMinor: "2000",
          outcome: Outcome.ExactlyOneEffect,
        });

        const setup = await postJson(joinUrl(app, "/audit/setup"), { capture_manually: false }, 2);
        if (setup.status !== 200) throw new Error(`setup failed: ${JSON.stringify(setup)}`);

        const charge = await postJson(joinUrl(app, "/audit/charge"), {
          reference: "ODOO-REFRETRY-001",
          amount: 50.0,
        });
        if (charge.status !== 200 || charge.body?.state !== "done") {
          throw new Error(`charge failed: ${JSON.stringify(charge)}`);
        }

        const piId = charge.body.provider_reference as string;
        await authorised.bindOriginalPayment(piId);
        await authorised.bindProviderPayment(piId);

        await faults.loseResponseAfterCommit({
          payment: authorised,
          mode: FaultMode.CutConnection,
        });

        const first = await postJson(joinUrl(app, "/audit/refund"), {
          reference: "ODOO-REFRETRY-001",
          amount: 20.0,
        });
        await faults.established();
        await faults.release();

        const second = await postJson(joinUrl(app, "/audit/refund"), {
          reference: "ODOO-REFRETRY-001",
          amount: 20.0,
        });
        const txState = await getJson(joinUrl(app, "/audit/tx/ODOO-REFRETRY-001"));
        obs.first = first;
        obs.second = second;
        obs.txState = txState.body;
      }
    );

    console.log(
      "ODOO_REFUND_RETRY_RESULT:",
      JSON.stringify({
        run_id: result.run_id,
        ci_passed: result.ci_passed,
        verdict: result.verdict,
        record_sealed: result.record_sealed,
        obs,
      })
    );
    expect(result.record_sealed).toBe(true);
  },
  runLimit(refundConfig)
);

const captureRetryName =
  "odoo payment_stripe manual capture retry after lost Stripe response commits at most once";

test(
  captureRetryName,
  async () => {
    const obs: Record<string, unknown> = {};
    const result = await auditRun(
      { ...captureConfig, label: captureRetryName },
      async ({ app, provider, faults }: Fixture) => {
        const authorised = await provider.expectPayment({
          ...TERMS,
          action: Action.Collection,
          reference: "odoo-capture-retry-001",
          currency: "USD",
          amountMinor: "3500",
          outcome: Outcome.ExactlyOneEffect,
        });

        const setup = await postJson(joinUrl(app, "/audit/setup"), { capture_manually: true }, 2);
        if (setup.status !== 200) throw new Error(`setup failed: ${JSON.stringify(setup)}`);

        const charge = await postJson(joinUrl(app, "/audit/charge"), {
          reference: "ODOO-CAPRETRY-001",
          amount: 35.0,
        });
        if (charge.status !== 200 || charge.body?.state !== "authorized") {
          throw new Error(`manual auth failed: ${JSON.stringify(charge)}`);
        }

        const piId = charge.body.provider_reference as string;
        await authorised.bindProviderPayment(piId);

        await faults.loseResponseAfterCommit({
          payment: authorised,
          mode: FaultMode.CutConnection,
        });

        const first = await postJson(joinUrl(app, "/audit/capture"), {
          reference: "ODOO-CAPRETRY-001",
        });
        await faults.established();
        await faults.release();

        const second = await postJson(joinUrl(app, "/audit/capture"), {
          reference: "ODOO-CAPRETRY-001",
        });
        const txState = await getJson(joinUrl(app, "/audit/tx/ODOO-CAPRETRY-001"));
        obs.first = first;
        obs.second = second;
        obs.txState = txState.body;
      }
    );

    console.log(
      "ODOO_CAPTURE_RETRY_RESULT:",
      JSON.stringify({
        run_id: result.run_id,
        ci_passed: result.ci_passed,
        verdict: result.verdict,
        record_sealed: result.record_sealed,
        obs,
      })
    );
    expect(result.record_sealed).toBe(true);
  },
  runLimit(captureConfig)
);
