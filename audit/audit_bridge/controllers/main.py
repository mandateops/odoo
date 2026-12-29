import json
import os
import traceback

from odoo import http
from odoo.http import Response, request


def _json_resp(payload, status=200):
    return Response(
        json.dumps(payload),
        status=status,
        content_type="application/json",
    )


class AuditBridgeController(http.Controller):
    @http.route("/audit/health", type="http", auth="none", csrf=False, methods=["GET"])
    def health(self):
        return _json_resp({"ok": True})

    @http.route("/audit/setup", type="http", auth="public", csrf=False, methods=["POST"])
    def setup(self):
        body = json.loads(request.httprequest.get_data(as_text=True) or "{}")
        capture_manually = bool(body.get("capture_manually", False))
        env = request.env(su=True)
        secret_key = os.environ.get("STRIPE_SECRET_KEY", "sk_test_audit_odoo")

        provider = env["payment.provider"].search([("code", "=", "stripe")], limit=1)
        if not provider:
            return _json_resp({"error": "stripe provider missing"}, status=500)

        provider.write({
            "state": "test",
            "is_published": True,
            "stripe_publishable_key": "pk_test_audit_odoo",
            "stripe_secret_key": secret_key,
            "capture_manually": capture_manually,
            "allow_tokenization": True,
        })

        pm = env["payment.method"].search([("code", "=", "card")], limit=1)
        if pm and pm not in provider.payment_method_ids:
            provider.write({"payment_method_ids": [(4, pm.id)]})

        partner = env["res.partner"].search([("email", "=", "audit-customer@example.com")], limit=1)
        if not partner:
            partner = env["res.partner"].create({
                "name": "Audit Customer",
                "email": "audit-customer@example.com",
            })

        token = env["payment.token"].search([
            ("provider_id", "=", provider.id),
            ("partner_id", "=", partner.id),
            ("stripe_payment_method", "=", "pm_card_visa"),
        ], limit=1)
        if not token:
            customer = provider._send_api_request(
                "POST",
                "customers",
                data={"name": partner.name, "email": partner.email},
            )
            token = env["payment.token"].create({
                "provider_id": provider.id,
                "payment_method_id": pm.id,
                "partner_id": partner.id,
                "payment_details": "4242",
                "provider_ref": customer["id"],
                "stripe_payment_method": "pm_card_visa",
            })

        env.cr.commit()
        return _json_resp({
            "provider_id": provider.id,
            "partner_id": partner.id,
            "token_id": token.id,
            "capture_manually": provider.capture_manually,
        })

    @http.route("/audit/charge", type="http", auth="public", csrf=False, methods=["POST"])
    def charge(self):
        body = json.loads(request.httprequest.get_data(as_text=True) or "{}")
        env = request.env(su=True)
        provider = env["payment.provider"].search([("code", "=", "stripe")], limit=1)
        pm = env["payment.method"].search([("code", "=", "card")], limit=1)
        partner = env["res.partner"].search([("email", "=", "audit-customer@example.com")], limit=1)
        token = env["payment.token"].search([
            ("provider_id", "=", provider.id),
            ("partner_id", "=", partner.id),
        ], limit=1)
        usd = env["res.currency"].search([("name", "=", "USD")], limit=1)

        tx = env["payment.transaction"].create({
            "provider_id": provider.id,
            "payment_method_id": pm.id,
            "partner_id": partner.id,
            "token_id": token.id,
            "currency_id": usd.id,
            "amount": float(body["amount"]),
            "reference": body["reference"],
            "operation": "online_token",
        })
        env.cr.commit()

        try:
            tx._send_payment_request()
            if tx.state == "draft" and tx.provider_reference:
                confirmed = provider._send_api_request(
                    "POST",
                    f"payment_intents/{tx.provider_reference}/confirm",
                    data={"payment_method": token.stripe_payment_method},
                )
                from odoo.addons.payment_stripe.controllers.main import StripeController
                payment_data = {"reference": tx.reference}
                StripeController._include_payment_intent_in_payment_data(confirmed, payment_data)
                if hasattr(tx, "_record"):
                    tx._record(payment_data)
                else:
                    tx._process("stripe", payment_data)
            env.cr.commit()
            return _json_resp({
                "id": tx.id,
                "reference": tx.reference,
                "state": tx.state,
                "provider_reference": tx.provider_reference,
                "state_message": tx.state_message,
            })
        except Exception as exc:
            env.cr.rollback()
            tx = env["payment.transaction"].browse(tx.id)
            return _json_resp({
                "id": tx.id,
                "reference": tx.reference,
                "state": tx.state,
                "provider_reference": tx.provider_reference,
                "error": str(exc),
                "trace": traceback.format_exc()[-500:],
            }, status=500)

    @http.route("/audit/capture", type="http", auth="public", csrf=False, methods=["POST"])
    def capture(self):
        body = json.loads(request.httprequest.get_data(as_text=True) or "{}")
        env = request.env(su=True)
        tx = env["payment.transaction"].search([("reference", "=", body["reference"])], limit=1)
        if not tx:
            return _json_resp({"error": "transaction not found"}, status=404)
        try:
            child = tx._capture(amount_to_capture=body.get("amount"))
            env.cr.commit()
            return _json_resp({
                "reference": tx.reference,
                "state": tx.state,
                "child_reference": child.reference if child else None,
                "child_state": child.state if child else None,
                "provider_reference": tx.provider_reference,
            })
        except Exception as exc:
            env.cr.rollback()
            return _json_resp({
                "reference": tx.reference,
                "error": str(exc),
                "trace": traceback.format_exc()[-500:],
            }, status=500)

    @http.route("/audit/refund", type="http", auth="public", csrf=False, methods=["POST"])
    def refund(self):
        body = json.loads(request.httprequest.get_data(as_text=True) or "{}")
        env = request.env(su=True)
        tx = env["payment.transaction"].search([("reference", "=", body["reference"])], limit=1)
        if not tx:
            return _json_resp({"error": "transaction not found"}, status=404)
        try:
            child = tx._refund(amount_to_refund=float(body["amount"]))
            env.cr.commit()
            return _json_resp({
                "reference": tx.reference,
                "refund_reference": child.reference if child else None,
                "refund_state": child.state if child else None,
                "refund_provider_reference": child.provider_reference if child else None,
            })
        except Exception as exc:
            env.cr.rollback()
            return _json_resp({
                "reference": tx.reference,
                "error": str(exc),
                "trace": traceback.format_exc()[-500:],
            }, status=500)

    @http.route("/audit/tx/<string:reference>", type="http", auth="public", csrf=False, methods=["GET"])
    def tx_state(self, reference):
        env = request.env(su=True)
        tx = env["payment.transaction"].search([("reference", "=", reference)], limit=1)
        if not tx:
            return _json_resp({"error": "not found"}, status=404)
        children = env["payment.transaction"].search([("source_transaction_id", "=", tx.id)])
        return _json_resp({
            "reference": tx.reference,
            "state": tx.state,
            "amount": tx.amount,
            "provider_reference": tx.provider_reference,
            "children": [
                {
                    "reference": c.reference,
                    "operation": c.operation,
                    "state": c.state,
                    "amount": c.amount,
                    "provider_reference": c.provider_reference,
                }
                for c in children
            ],
        })
