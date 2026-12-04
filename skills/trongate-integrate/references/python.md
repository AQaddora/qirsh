# Python (Django, Flask, FastAPI)

```python
import hashlib, hmac, json, os, time
import requests

TRONGATE_URL = os.environ["TRONGATE_URL"].rstrip("/")

def create_invoice(**params) -> dict:
    r = requests.post(f"{TRONGATE_URL}/api/v1/invoices", json=params, timeout=15,
                      headers={"Authorization": f"Bearer {os.environ['TRONGATE_API_KEY']}"})
    data = r.json()
    if r.status_code >= 400:
        raise RuntimeError(data.get("error", {}).get("message", f"HTTP {r.status_code}"))
    return data

def verify_webhook(raw: bytes, header: str | None, secret: str, tolerance: int = 300) -> dict:
    if not header:
        raise ValueError("missing signature")
    parts = dict(p.strip().split("=", 1) for p in header.split(","))
    t = int(parts.get("t", "0"))
    if abs(time.time() - t) > tolerance:
        raise ValueError("stale signature")
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, parts.get("v1", "")):
        raise ValueError("bad signature")
    return json.loads(raw)
```

Checkout: `invoice = create_invoice(amount=str(order.total), order_id=str(order.id), success_url=..., cancel_url=...)` then redirect to `invoice["checkout_url"]`. Pass `amount` as a string (`Decimal` → `str`), never a float.

Raw body per framework:
- **Django**: `request.body`, header `request.headers.get("TronGate-Signature")`; decorate the view with `@csrf_exempt`.
- **Flask**: `request.get_data()`.
- **FastAPI**: `await request.body()` (take `request: Request`, not a Pydantic model).

Fulfil only on `event["type"] == "invoice.paid"`, only if the amount received covers the order, and idempotently:

```python
from decimal import Decimal

inv = event["data"]["invoice"]
order = Order.objects.filter(pk=inv["order_id"]).first()
if order and order.status != "paid":
    received = Decimal(inv["amount_paid"] or inv["amount"])   # Decimal, never float
    status = "paid" if received >= order.total else "needs_review"
    Order.objects.filter(pk=order.pk).exclude(status__in=["paid", "needs_review"]).update(status=status, tx_id=inv["tx_id"])
```
